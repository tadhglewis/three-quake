// Added 2026-12-29 for tadhglewis/three-quake.
await import( '../src/gl_rsurf.js' );

const { net_message, set_net_driverlevel, set_net_freeSockets, qsocket_t, net_drivers } = await import( '../src/net.js' );
const { SZ_Alloc, COM_SetNetMessage } = await import( '../src/common.js' );
const { Cbuf_Init, Cbuf_Execute, Cmd_Init, Cmd_AddCommand, Cmd_Argv } = await import( '../src/cmd.js' );
const { svs, sv, client_t } = await import( '../src/server.js' );
const { SV_SetState } = await import( '../src/sv_phys.js' );
const { clc_nop } = await import( '../src/protocol.js' );
const { SV_ReadClientMessage, SV_User_SetCallbacks } = await import( '../src/sv_user.js' );
const { CL_StoreCommand, CL_AcknowledgeTransportSequence, CL_GetIncomingSequence, CL_ResetPrediction } = await import( '../src/cl_pred.js' );
const { NET_GetMessage } = await import( '../src/net_main.js' );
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
	assertEqual( room.sent.length, 1, 'one message for a frame' );
	assertEqual( room.sent[ 0 ].data.length, 3, 'with both packets' );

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

Deno.test( 'a slow host catches up with a player in one frame', () => {

	const room = fakeRoom( true );
	sockets( 5 );
	svs.maxclients = 4;
	svs.clients = Array.from( { length: 4 }, () => new client_t() );
	rooms.Rooms_Use( room );
	room.get( 'connect', 'c1' );
	const sock = rooms.Rooms_CheckNewConnections();
	net_drivers[ 1 ].QGetMessage = rooms.Rooms_GetMessage;

	const client = socket();
	const nop = new Uint8Array( [ clc_nop ] );
	for ( let i = 0; i < 30; i ++ ) room.get( 'packets', [ 'c1', rooms.Rooms_Pack( client, nop, 1, false ) ] );
	SV_SetState( sv, svs, null );
	SV_User_SetCallbacks( { NET_GetMessage, host_client: Object.assign( svs.clients[ 1 ], { active: true, netconnection: sock } ) } );
	assertEqual( SV_ReadClientMessage(), true, 'the player stays' );
	assertEqual( rooms.Rooms_IsBehind( sock ), false, 'behind' );
	rooms.Rooms_Leave();

} );

Deno.test( 'the prediction follows a player whose moves take long to arrive', () => {

	CL_ResetPrediction();
	const cmd = { msec: 14, angles: new Float32Array( 3 ), forwardmove: 0, sidemove: 0, upmove: 0, buttons: 0 };
	for ( let i = 0; i < 150; i ++ ) CL_StoreCommand( cmd, i / 72, i );
	CL_AcknowledgeTransportSequence( 10 );
	assertEqual( CL_GetIncomingSequence(), 10, 'the last move that the host has' );
	CL_ResetPrediction();

} );
