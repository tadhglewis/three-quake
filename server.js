// Added 2027-01-01 for tadhglewis/three-quake.
//
// Hosts a room on a server of Devs Listened, so no player has to. It gets the
// same room as a browser does, and runs the same game without a screen.

import { Host_InitDedicated, Host_DedicatedFrame } from './src/host.js';
import { COM_AddPack, COM_FetchPak } from './src/pak.js';
import { Rooms_Start, Rooms_Use } from './src/net_rooms.js';

export const maxPlayers = 4;

// As often as a browser that hosts.
const FRAME_MS = 1000 / 60;

export default async function ( room ) {

	globalThis.__THREE_QUAKE_QUIET_LOGS = true;
	COM_AddPack( await COM_FetchPak( 'pak0.pak', 'pak0.pak' ) );
	Rooms_Use( room );
	Host_InitDedicated();
	// It was started again in the middle of a game.
	if ( room.returned && room.shared.map ) Rooms_Start( { map: room.shared.map } );

	let last = performance.now();
	setInterval( () => {

		const now = performance.now();
		const time = ( now - last ) / 1000;
		last = now;
		Host_DedicatedFrame( time );

	}, FRAME_MS );

}
