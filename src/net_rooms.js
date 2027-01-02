// Added 2026-12-29 for tadhglewis/three-quake: replaces net_webtransport.js, which needed a server.
//
// Network driver that carries Quake's packets over a Devs Listened room.
// Whoever hosts the room runs the server in their browser, as in the listen
// servers of 1996, and everyone else connects to them. When the host leaves,
// the room picks another one, who starts the same map again.
//
// With ?server-file in the address the game's server.js hosts the room instead,
// on a server of Devs Listened. Only for trying it out, and nothing links to it.

import { Con_DPrintf, SZ_Clear, SZ_Write } from './common.js';
import { COM_EnsureFile, COM_FindFile } from './pak.js';
import { Cbuf_AddText } from './cmd.js';
import { Cvar_SetValue } from './cvar.js';
import { NET_NewQSocket } from './net_main.js';
import { net_message, net_driverlevel } from './net.js';
import { sv, svs } from './server.js';
import { M_ConnectionError, M_Menu_GameOptions_f, M_RoomMessage } from './menu.js';
import { set_key_dest, key_menu } from './keys.js';

const MAP_NAME = /^[a-z0-9_]{1,32}$/;
const PACKET_HEADER_BYTES = 9; // [reliable:u8][sequence:u32][acknowledged:u32]

// The rooms take about 120 messages a second from one player. A client makes 72
// packets a second, so a few travel in one message.
const FLUSH_MS = 30;
const RETRY_MS = 1000;
const MAX_WAITING = 256;
const BEHIND = 4;

let room = null;
let unsubscribe = [];
let retryTimer = 0;
let clientSock = null; // to the host, when that's someone else
let connecting = null; // { id, settle }
let described = '';
const missing = new Set(); // maps that can't be loaded

const links = new Map(); // by the player's id, for a host
const arriving = new Map(); // the players who want to connect, with the id of their connection

const newId = () => Math.random().toString( 36 ).slice( 2, 10 );

export const Rooms_OnServer = new URLSearchParams( globalThis.location?.search ).has( 'server-file' );

export const Rooms_Available = () => room !== null || globalThis.DevsListened != null;
export const Rooms_Active = () => room !== null;

/** Strangers can be here, so nobody can chat. */
export const Rooms_IsPublic = () => room !== null && room.shared.public === true;

/** Whether this player picks the map: the host, or on a server whoever has been here longest. */
function _leads( player = room.me ) {

	return room.host?.role === 'server' ? room.players.find( ( { away } ) => ! away )?.id === player.id : player.isHost;

}

/*
==============================================================================

			PACKETS

==============================================================================
*/

function _isNewer( sequence, current ) {

	return ( ( sequence - current ) | 0 ) > 0;

}

// The client side prediction reads these sequences, so they travel with each packet.
export function Rooms_Pack( sock, data, length, reliable ) {

	const packet = new Uint8Array( PACKET_HEADER_BYTES + length );
	const view = new DataView( packet.buffer );
	packet[ 0 ] = reliable ? 1 : 2;
	view.setUint32( 1, sock.sendSequence >>> 0, true );
	view.setUint32( 5, sock.receiveSequence >>> 0, true );
	packet.set( data.subarray( 0, length ), PACKET_HEADER_BYTES );
	sock.sendSequence = ( sock.sendSequence + 1 ) | 0;
	return packet;

}

export function Rooms_Unpack( sock, packet ) {

	if ( packet.length < PACKET_HEADER_BYTES || ( packet[ 0 ] !== 1 && packet[ 0 ] !== 2 ) )
		return null;

	const view = new DataView( packet.buffer, packet.byteOffset, packet.byteLength );
	const sequence = view.getUint32( 1, true ) | 0;
	const acknowledged = view.getUint32( 5, true ) | 0;
	if ( _isNewer( acknowledged, sock.ackSequence ) ) sock.ackSequence = acknowledged;
	if ( _isNewer( sequence, sock.receiveSequence ) === false ) return null;
	sock.receiveSequence = sequence;
	return packet.subarray( PACKET_HEADER_BYTES );

}

function _openSocket( peer, id ) {

	const sock = NET_NewQSocket();
	if ( sock === null ) return null;
	sock.address = peer.name;
	sock.driver = net_driverlevel;
	sock.sendSequence = 0;
	sock.receiveSequence = - 1;
	sock.ackSequence = - 1;
	sock.driverdata = { peerId: peer.id, id, open: true, incoming: [], outgoing: [], sentAt: 0, timer: 0 };
	return sock;

}

function _flush( link ) {

	clearTimeout( link.timer );
	link.timer = 0;
	if ( link.open === false || room === null || link.outgoing.length === 0 ) return;
	link.sentAt = performance.now();
	const packets = link.outgoing.splice( 0 );
	const reliable = packets.filter( ( packet ) => packet[ 0 ] === 1 );
	const others = packets.filter( ( packet ) => packet[ 0 ] !== 1 );
	if ( reliable.length > 0 ) room.send( 'packets', [ link.id, ...reliable ], link.peerId );
	// On a slow connection the older ones of these are skipped, as they were over UDP.
	if ( others.length > 0 ) room.sendNewest( 'moves', [ link.id, ...others ], link.peerId );

}

function _receive( link, packets ) {

	if ( link === undefined || link === null || packets[ 0 ] !== link.id ) return;
	for ( let i = 1; i < packets.length; i ++ ) {

		if ( packets[ i ] instanceof Uint8Array === false ) continue;
		// A page that stood still for a while needs only what is newest.
		if ( link.incoming.length >= MAX_WAITING ) {

			const old = link.incoming.findIndex( ( packet ) => packet[ 0 ] === 2 );
			if ( old === - 1 ) { link.open = false; return; }
			link.incoming.splice( old, 1 );

		}

		link.incoming.push( packets[ i ] );

	}

}

/*
==============================================================================

			THE ROOM

==============================================================================
*/

function _forget() {

	for ( const stop of unsubscribe ) stop();
	unsubscribe = [];
	clearInterval( retryTimer );
	for ( const sock of links.values() ) if ( sock.driverdata ) sock.driverdata.open = false;
	links.clear();
	arriving.clear();
	if ( clientSock !== null && clientSock.driverdata ) clientSock.driverdata.open = false;
	clientSock = null;
	if ( connecting !== null ) connecting.settle( null );
	room = null;
	described = '';

}

/** Leave the room, because this player does something else now. */
export function Rooms_Leave() {

	if ( room === null ) return;
	const left = room;
	_forget();
	left.leave();

	// For the next game alone
	Cvar_SetValue( 'coop', 0 );
	Cvar_SetValue( 'teamplay', 0 );
	Cvar_SetValue( 'pausable', 1 );

}

/** Run the server for everyone in the room. */
export function Rooms_Start( { map, maxplayers = room.shared.maxplayers, rules = room.shared.rules, isPublic = false } ) {

	if ( room === null || MAP_NAME.test( map ) === false ) return;
	if ( room.isHost === false ) {

		if ( _leads() ) room.send( 'start', { map, maxplayers, rules, isPublic }, 'host' );
		return;

	}

	if ( isPublic === true ) room.share( { public: true } );
	const number = ( value, most ) => Math.min( most, Math.max( 0, Math.floor( Number( value ) || 0 ) ) );
	const max = Math.max( 2, number( maxplayers ?? 4, Math.min( 4, room.maxPlayers ) ) );
	const { coop = 0, teamplay = 0, skill = 1 } = rules || {};
	room.share( { map, maxplayers: max, rules: { coop, teamplay, skill } } );

	Cbuf_AddText( 'disconnect_game\nmaxplayers ' + max + '\nlisten 1\n' +
		'coop ' + number( coop, 1 ) + '\ndeathmatch ' + ( number( coop, 1 ) ? 0 : 1 ) +
		'\nteamplay ' + number( teamplay, 2 ) + '\nskill ' + number( skill, 3 ) +
		// One stranger shouldn't be able to stop the game for everyone.
		'\npausable ' + ( Rooms_IsPublic() ? 0 : 1 ) + '\nmap ' + map + '\n' );

}

function _wait() {

	set_key_dest( key_menu );
	M_RoomMessage( room.shared.map ? 'Joining the game...' : 'Waiting for the host...' );

}

function _keepConnected() {

	if ( room === null || room.isHost ) return;
	if ( connecting !== null ) {

		room.send( 'connect', connecting.id, 'host' );
		return;

	}

	const { map } = room.shared;
	if ( clientSock !== null || MAP_NAME.test( map ) === false ) return;

	// Load the map first, because the server doesn't wait for it.
	const file = 'maps/' + map + '.bsp';
	if ( COM_FindFile( file ) !== null || missing.has( map ) ) Cbuf_AddText( 'connect room\n' );
	else COM_EnsureFile( file ).then( ( found ) => {

		if ( found === false ) missing.add( map );
		else if ( room !== null && clientSock === null && connecting === null ) Cbuf_AddText( 'connect room\n' );

	} );


}

/** On a server, whoever leads the room picks the map from the same menu as a host. */
function _pickMap() {

	if ( room.shared.map === undefined && _leads() ) M_Menu_GameOptions_f();

}

/** Play in this room from now on. `isStarting` when a map comes right after this. */
export function Rooms_Use( next, isStarting = false ) {

	if ( room === next ) return;
	_forget();
	room = next;

	const take = ( packets, from ) => {

		if ( Array.isArray( packets ) === false ) return;
		if ( room.isHost ) {

			// A server that was started again doesn't know who was connected. Then they have to connect again.
			if ( links.has( from.id ) === false ) room.send( 'close', packets[ 0 ], from.id );
			_receive( links.get( from.id )?.driverdata, packets );

		} else if ( from.isHost ) _receive( clientSock?.driverdata, packets );

	};

	unsubscribe = [
		room.on( 'packets', take ),
		room.on( 'moves', take ),
		room.on( 'connect', ( id, from ) => {

			if ( room.isHost && typeof id === 'string' && links.get( from.id )?.driverdata?.id !== id )
				arriving.set( from.id, id );

		} ),
		room.on( 'accept', ( id, from ) => {

			if ( from.isHost && connecting !== null && connecting.id === id ) connecting.settle( from );

		} ),
		// The server let go of this player.
		room.on( 'close', ( id, from ) => {

			const link = room.isHost ? links.get( from.id )?.driverdata : clientSock?.driverdata;
			if ( link && link.id === id ) link.open = false;

		} ),
		room.on( 'leave', ( player ) => {

			arriving.delete( player.id );
			const link = links.get( player.id )?.driverdata;
			if ( link ) link.open = false;
			if ( room.isHost === false ) _pickMap();

		} ),
		room.on( 'away', () => { if ( room.isHost === false ) _pickMap(); } ),
		// Only a server hears this, from whoever picks the map.
		room.on( 'start', ( options, from ) => {

			if ( room.isHost && _leads( from ) ) Rooms_Start( options || {} );

		} ),
		room.on( 'host', () => {

			if ( clientSock?.driverdata ) clientSock.driverdata.open = false;
			if ( connecting !== null ) connecting.settle( null );
			if ( room.isHost === false ) return;
			if ( room.shared.map ) Rooms_Start( { map: room.shared.map } );
			else M_Menu_GameOptions_f();

		} ),
		room.on( 'end', ( reason ) => {

			_forget();
			if ( reason === 'left' ) return;
			Cbuf_AddText( 'disconnect_game\n' );
			set_key_dest( key_menu );
			M_ConnectionError( Rooms_Explain( reason ) );

		} ),
	];
	if ( room.me.role === 'server' ) return;
	retryTimer = setInterval( _keepConnected, RETRY_MS );

	// The site can send the player's name a moment after they join.
	let known = '';
	const useName = () => {

		const name = room.me.name.replace( /[^\x20-\x7e]|["\\;]/g, '' ).slice( 0, 15 ).trim();
		if ( name && name !== known ) Cbuf_AddText( 'name "' + name + '"\n' );
		known = name;

	};

	unsubscribe.push( room.on( 'change', ( player ) => { if ( player.isMe ) useName(); } ) );
	useName();

	if ( room.isHost === false ) {

		Cbuf_AddText( 'disconnect_game\n' );
		_wait();
		_keepConnected();
		if ( isStarting === false ) _pickMap();

	} else if ( room.returned && room.shared.map ) Rooms_Start( { map: room.shared.map } );
	else if ( room.shared.public !== true ) M_Menu_GameOptions_f();

}

export function Rooms_Explain( reason ) {

	return {
		'not-found': 'That game is over',
		full: 'That game is full',
		removed: 'The host removed you',
		moved: 'You play in another tab now',
		offline: 'Could not reach the server',
	}[ reason ] || 'The game ended';

}

/** A new game from the menu. In a room with friends it stays among them, and otherwise anyone can join. */
export async function Rooms_Create( options ) {

	const isPublic = room === null || _leads() === false;
	if ( isPublic ) {

		const opened = await DevsListened.join( { code: newCode(), create: 'only', maxPlayers: options.maxplayers, runHidden: true, server: Rooms_OnServer } );
		if ( opened.isHost ) opened.share( { public: true } );
		Rooms_Use( opened, true );

	}

	Rooms_Start( { ...options, isPublic } );

}

function newCode() {

	const letters = 'BCDFGHJKLMNPQRSTVWXZ';
	return Array.from( crypto.getRandomValues( new Uint8Array( 5 ) ), ( n ) => letters[ n % letters.length ] ).join( '' );

}

/** Join a game with a free place, or start one that others can join. */
export async function Rooms_PlayOnline() {

	const map = 'rapture1';
	const found = await DevsListened.playOnline( {
		maxPlayers: 4, runHidden: true, server: Rooms_OnServer, about: { map }, fits: ( { about } ) => MAP_NAME.test( about?.map )
	} );
	const isNew = found.shared.map === undefined && ( found.isHost || ( Rooms_OnServer && found.players.length === 1 ) );
	if ( found.isHost && isNew ) found.share( { public: true } );
	Rooms_Use( found, isNew );
	if ( isNew ) Rooms_Start( { map, maxplayers: 4, isPublic: true } );

}

/** The games that anyone can join: { code, host, map, playerCount, maxPlayers } */
export async function Rooms_List() {

	const found = await DevsListened.publicRooms( undefined, { server: Rooms_OnServer } );
	return found.filter( ( { about } ) => MAP_NAME.test( about?.map ) ).map( ( { code, host, players, maxPlayers, about } ) =>
		( { code, host, map: about.map, playerCount: players, maxPlayers } ) );

}

export async function Rooms_Join( code ) {

	Rooms_Use( await DevsListened.join( { code, runHidden: true, server: Rooms_OnServer } ) );

}

/*
==============================================================================

			THE DRIVER

==============================================================================
*/

export function Rooms_Init() { return Rooms_Available() ? 0 : - 1; }
export function Rooms_Shutdown() { Rooms_Leave(); }
export function Rooms_Listen() {}
export function Rooms_SearchForHosts() {}

/** Connect to whoever hosts the room. */
export function Rooms_Connect( host ) {

	if ( host !== 'room' || room === null || room.isHost ) return null;

	return new Promise( ( resolve ) => {

		connecting = {
			id: newId(),
			settle( peer ) {

				const { id } = connecting;
				connecting = null;
				clientSock = peer === null ? null : _openSocket( peer, id );
				resolve( clientSock );

			}
		};
		room.send( 'connect', connecting.id, 'host' );

	} );

}

/** Runs in every frame of a server that listens. */
export function Rooms_CheckNewConnections() {

	if ( room === null || room.isHost === false || svs.maxclients < 2 ) return null;

	if ( sv.name !== room.shared.map ) room.share( { map: sv.name } );
	if ( room.shared.public === true && described !== sv.name ) {

		described = sv.name;
		room.makePublic( { map: sv.name } );

	}

	for ( const [ peerId, id ] of arriving ) {

		const peer = room.find( peerId );
		if ( peer === undefined ) { arriving.delete( peerId ); continue; }

		// They come back, and the server hasn't noticed yet that they were gone.
		const before = links.get( peerId );
		if ( before?.driverdata ) { before.driverdata.open = false; continue; }

		if ( svs.clients.slice( 0, svs.maxclients ).every( ( client ) => client.active ) ) return null;
		const sock = _openSocket( peer, id );
		if ( sock === null ) return null;
		arriving.delete( peerId );
		links.set( peerId, sock );
		room.send( 'accept', id, peerId );
		return sock;

	}

	return null;

}

/** 0 when nothing waits, 1 for a reliable message, 2 for an unreliable one, and -1 when the connection is over. */
export function Rooms_GetMessage( sock ) {

	const link = sock.driverdata;
	if ( link === null ) return - 1;

	// What a player did before they left doesn't matter anymore.
	if ( link.open === false && room?.isHost !== false ) return - 1;

	while ( link.incoming.length > 0 ) {

		const packet = link.incoming.shift();
		const payload = Rooms_Unpack( sock, packet );
		if ( payload === null || payload.length > net_message.maxsize ) continue;
		SZ_Clear( net_message );
		SZ_Write( net_message, payload, payload.length );
		return packet[ 0 ];

	}

	return link.open ? 0 : - 1;

}

export function Rooms_IsBehind( sock ) {

	return sock?.driver === 1 && sock.driverdata?.incoming.length > BEHIND;

}

function _queue( sock, data, reliable ) {

	const link = sock.driverdata;
	if ( link === null || link.open === false || room === null ) return - 1;
	link.outgoing.push( Rooms_Pack( sock, data.data, data.cursize, reliable ) );

	// What a server sends is already timed, and all of one frame goes in one message.
	const left = FLUSH_MS - ( performance.now() - link.sentAt );
	if ( room.isHost ) {

		if ( link.outgoing.length === 1 ) queueMicrotask( () => _flush( link ) );

	} else if ( left <= 0 ) _flush( link );
	else if ( link.timer === 0 ) link.timer = setTimeout( _flush, left, link );
	return 1;

}

export function Rooms_SendMessage( sock, data ) { return _queue( sock, data, true ); }

export function Rooms_SendUnreliableMessage( sock, data ) {

	// The room keeps only a few messages for someone who is away, so those have to be the reliable ones.
	if ( sock.driverdata?.open && room?.find( sock.driverdata.peerId )?.away ) return 1;
	return _queue( sock, data, false );

}

export function Rooms_CanSendMessage( sock ) {

	const link = sock.driverdata;
	return link !== null && link.open && room !== null && ! room.find( link.peerId )?.away;

}

export const Rooms_CanSendUnreliableMessage = Rooms_CanSendMessage;

export function Rooms_Close( sock ) {

	const link = sock.driverdata;
	if ( link === null ) return;
	_flush( link );
	if ( room !== null && link.open ) room.send( 'close', link.id, link.peerId );
	link.open = false;
	clearTimeout( link.timer );
	sock.driverdata = null;
	if ( clientSock === sock ) {

		clientSock = null;
		if ( room !== null && room.isHost === false ) _wait();

	}

	if ( links.get( link.peerId ) === sock ) links.delete( link.peerId );
	Con_DPrintf( 'Rooms_Close: ' + sock.address + '\n' );

}
