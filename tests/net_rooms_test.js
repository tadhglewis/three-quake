// Added 2026-12-29 for tadhglewis/three-quake.
await import( '../src/gl_rsurf.js' );

const { net_message, set_net_driverlevel, set_net_freeSockets, qsocket_t } = await import( '../src/net.js' );
const { SZ_Alloc, COM_SetNetMessage } = await import( '../src/common.js' );
const { Cbuf_Init, Cbuf_Execute, Cmd_Init, Cmd_AddCommand, Cmd_Argv } = await import( '../src/cmd.js' );
const { svs, sv, client_t } = await import( '../src/server.js' );
const rooms = await import( '../src/net_rooms.js' );

Cbuf_Init();
Cmd_Init();
SZ_Alloc( net_message, 8192 );
COM_SetNetMessage( net_message );
set_net_driverlevel( 1 );

function assertEqual( actual, expected, message ) {

	if ( actual !== expected )
		throw new Error( `${message}: expected ${expected}, got ${actual}` );

}

function socket() {

	return { sendSequence: 0, receiveSequence: - 1, ackSequence: - 1 };

}

/** A room where the test plays the other side. */
function fakeRoom( isHost ) {

	const handlers = {};
	const ann = { id: 'ann', name: 'Ann', isHost: true };
	const bob = { id: 'bob', name: 'Bob', isHost: false };
	const sent = [];
	return {
		isHost, maxPlayers: 4, sent, shared: {}, me: isHost ? ann : bob, host: ann, players: [ ann, bob ],
		on( name, run ) { handlers[ name ] = run; return () => delete handlers[ name ]; },
		send( name, data, to ) { sent.push( { name, data, to } ); },
		sendNewest( name, data, to ) { sent.push( { name, data, to, isNewest: true } ); },
		share( values ) { Object.assign( this.shared, values ); },
		find( id ) { return this.players.find( ( player ) => player.id === id ); },
		leave() {}, makePublic() {},
		get( name, data ) { handlers[ name ]( data, isHost ? bob : ann ); },
	};

}

function sockets( count ) {

	let first = null;
	for ( let i = 0; i < count; i ++ ) { const sock = new qsocket_t(); sock.next = first; first = sock; }
	set_net_freeSockets( first );

}

const message = ( ...bytes ) => ( { data: new Uint8Array( bytes ), cursize: bytes.length } );

Deno.test( 'packets carry the sequences that the prediction reads', () => {

	const client = socket(), server = socket();
	for ( let i = 0; i < 3; i ++ ) rooms.Rooms_Unpack( server, rooms.Rooms_Pack( client, new Uint8Array( [ i ] ), 1, false ) );
	assertEqual( server.receiveSequence, 2, 'server receive sequence' );

	const packet = rooms.Rooms_Pack( server, new Uint8Array( [ 7, 8 ] ), 2, true );
	assertEqual( rooms.Rooms_Unpack( client, packet ).join(), '7,8', 'payload' );
	assertEqual( client.ackSequence, 2, 'acknowledged' );
	assertEqual( rooms.Rooms_Unpack( client, packet ), null, 'the same packet again' );
	assertEqual( rooms.Rooms_Unpack( client, new Uint8Array( [ 1, 2 ] ) ), null, 'a packet that is too short' );

} );

Deno.test( 'a host accepts a player, reads their packets and notices that they left', async () => {

	const room = fakeRoom( true );
	sockets( 5 );
	svs.maxclients = 4;
	svs.clients = Array.from( { length: 4 }, () => new client_t() );
	sv.name = 'rapture1';
	rooms.Rooms_Use( room );

	assertEqual( rooms.Rooms_CheckNewConnections(), null, 'nobody yet' );
	room.get( 'connect', 'c1' );
	const sock = rooms.Rooms_CheckNewConnections();
	assertEqual( sock.address, 'Bob', 'socket of the player' );
	assertEqual( JSON.stringify( room.sent.at( - 1 ) ), '{"name":"accept","data":"c1","to":"bob"}', 'answer' );
	assertEqual( room.shared.map, 'rapture1', 'map for the next host' );

	room.get( 'packets', [ 'old', new Uint8Array( 12 ) ] );
	assertEqual( rooms.Rooms_GetMessage( sock ), 0, 'packets of an older connection' );
	const packet = rooms.Rooms_Pack( socket(), new Uint8Array( [ 5 ] ), 1, false );
	room.get( 'packets', [ 'c1', 'no bytes', packet ] );
	assertEqual( rooms.Rooms_GetMessage( sock ), 2, 'an unreliable message' );
	assertEqual( net_message.data[ 0 ], 5, 'its content' );

	room.sent.length = 0;
	rooms.Rooms_SendUnreliableMessage( sock, message( 1 ) );
	rooms.Rooms_SendMessage( sock, message( 2 ) );
	await null;
	assertEqual( room.sent.map( ( { name, data } ) => name + data.length ).join(), 'packets2,moves2', 'what must arrive goes first' );
	assertEqual( room.sent[ 1 ].isNewest, true, 'the rest may be skipped' );
	room.get( 'moves', [ 'c1', rooms.Rooms_Pack( { ...socket(), sendSequence: 7 }, new Uint8Array( [ 6 ] ), 1, false ) ] );
	assertEqual( rooms.Rooms_GetMessage( sock ), 2, 'a move' );

	room.get( 'leave', { id: 'bob' } );
	assertEqual( rooms.Rooms_GetMessage( sock ), - 1, 'they left' );
	rooms.Rooms_Leave();

} );

Deno.test( 'a player connects to the host', async () => {

	const room = fakeRoom( false );
	sockets( 2 );
	rooms.Rooms_Use( room );
	const connecting = rooms.Rooms_Connect( 'room' );
	const { data: id, to } = room.sent.at( - 1 );
	assertEqual( to, 'host', 'who gets the request' );
	room.get( 'accept', 'another' );
	room.get( 'accept', id );
	const sock = await connecting;
	assertEqual( rooms.Rooms_CanSendMessage( sock ), true, 'connected' );
	room.get( 'close', id );
	assertEqual( rooms.Rooms_GetMessage( sock ), - 1, 'the server let go' );
	rooms.Rooms_Leave();

} );

Deno.test( 'leaving while connecting gives no connection', async () => {

	const room = fakeRoom( false );
	rooms.Rooms_Use( room );
	const connecting = rooms.Rooms_Connect( 'room' );
	rooms.Rooms_Leave();
	assertEqual( await connecting, null, 'connection' );

} );

Deno.test( 'the name can come after joining', () => {

	const room = fakeRoom( false );
	room.me = { id: 'bob', name: 'Player', isMe: true };
	let used = '';
	Cmd_AddCommand( 'name', () => { used = Cmd_Argv( 1 ); } );
	rooms.Rooms_Use( room );
	Cbuf_Execute();
	assertEqual( used, 'Player', 'name at first' );
	room.me.name = 'Bob';
	room.get( 'change', room.me );
	Cbuf_Execute();
	assertEqual( used, 'Bob', 'name from the site' );
	rooms.Rooms_Leave();

} );

/** A room that a server hosts. */
function servedRoom( me ) {

	const room = fakeRoom( me === 'server' );
	const server = { id: 'server', name: 'Server', role: 'server', isHost: true };
	room.host = server;
	room.me = me === 'server' ? server : room.find( me );
	for ( const player of room.players ) player.isHost = false;
	const { find } = room;
	room.find = ( id ) => ( id === 'server' ? server : find.call( room, id ) );
	return room;

}

Deno.test( 'on a server, whoever has been here longest picks the map', () => {

	const room = servedRoom( 'ann' );
	rooms.Rooms_Use( room );
	rooms.Rooms_Start( { map: 'dm3', isPublic: true } );
	assertEqual( room.sent.find( ( { name } ) => name === 'start' )?.to, 'host', 'who hears it' );
	rooms.Rooms_Leave();

	const other = servedRoom( 'bob' );
	rooms.Rooms_Use( other );
	rooms.Rooms_Start( { map: 'dm3' } );
	assertEqual( other.sent.some( ( { name } ) => name === 'start' ), false, 'someone else' );
	rooms.Rooms_Leave();

	const maps = [];
	Cmd_AddCommand( 'map', () => maps.push( Cmd_Argv( 1 ) ) );
	const served = servedRoom( 'server' );
	rooms.Rooms_Use( served );
	// This is Bob.
	served.get( 'start', { map: 'dm3' } );
	Cbuf_Execute();
	assertEqual( maps.length, 0, 'the server doesn\'t listen to just anyone' );
	// Ann has lost her connection.
	served.players[ 0 ].away = true;
	served.get( 'start', { map: 'dm3; quit' } );
	served.get( 'start', { map: 'dm3', isPublic: true } );
	Cbuf_Execute();
	assertEqual( maps.join(), 'dm3', 'the map' );
	assertEqual( served.shared.public, true, 'anyone can join' );
	rooms.Rooms_Leave();

} );

Deno.test( 'a server that was started again tells who was connected to connect again', () => {

	const room = servedRoom( 'server' );
	rooms.Rooms_Use( room );
	room.get( 'moves', [ 'before', new Uint8Array( [ 2, 0, 0, 0, 0, 0, 0, 0, 0 ] ) ] );
	const { name, data, to } = room.sent.at( - 1 );
	assertEqual( [ name, data, to ].join(), 'close,before,bob', 'what this player hears' );
	rooms.Rooms_Leave();

} );
