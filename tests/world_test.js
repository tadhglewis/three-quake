import { CONTENTS_EMPTY, CONTENTS_SOLID } from '../src/bspfile.js';
import { InsertLinkBefore, ClearLink } from '../src/common.js';
import * as progs from '../src/progs.js';
import { SV_RecursiveHullCheck, SV_TouchLinks, SV_UnlinkEdict, trace_t } from '../src/world.js';

function assertNear( actual, expected, epsilon, message ) {

	if ( Number.isFinite( actual ) !== true || Math.abs( actual - expected ) > epsilon )
		throw new Error( `${message}: expected ${expected}, got ${actual}` );

}

Deno.test( 'SV_RecursiveHullCheck supports hulls deeper than the scratch pool', () => {

	const nodeCount = 64;
	const planes = [];
	const clipnodes = [];

	for ( let i = 0; i < nodeCount; i ++ ) {

		planes.push( {
			type: 0,
			dist: 90 - i,
			normal: new Float32Array( [ 1, 0, 0 ] )
		} );
		clipnodes.push( {
			planenum: i,
			children: new Int16Array( [ CONTENTS_EMPTY, i === nodeCount - 1 ? CONTENTS_SOLID : i + 1 ] )
		} );

	}

	const hull = {
		firstclipnode: 0,
		lastclipnode: nodeCount - 1,
		clipnodes: clipnodes,
		planes: planes
	};
	const start = new Float32Array( [ 100, 0, 0 ] );
	const end = new Float32Array( [ - 100, 0, 0 ] );
	const trace = new trace_t();
	trace.fraction = 1;
	trace.allsolid = true;
	trace.endpos.set( end );

	const clear = SV_RecursiveHullCheck(
		hull,
		hull.firstclipnode,
		0,
		1,
		start,
		end,
		trace
	);

	if ( clear !== false )
		throw new Error( 'expected the trace to hit the final solid leaf' );
	if ( trace.allsolid !== false )
		throw new Error( 'expected the trace to pass through empty space' );
	if ( trace.inopen !== true || trace.startsolid !== false )
		throw new Error( 'expected an open-to-solid trace' );
	assertNear( trace.endpos[ 0 ], 27.03125, 0.00001, 'impact position' );
	assertNear( trace.fraction, 0.36484375, 0.00001, 'impact fraction' );
	assertNear( trace.plane.normal[ 0 ], 1, 0.00001, 'impact plane normal' );
	assertNear( trace.plane.dist, 27, 0.00001, 'impact plane distance' );

} );

Deno.test( 'a touch that takes the next trigger away doesn\'t go on for ever', () => {

	const box = { absmin: [ 0, 0, 0 ], absmax: [ 1, 1, 1 ] };
	const trigger = () => {

		const ent = { free: false, num: 0, area: {}, v: { ...box, touch: 1, solid: 1 } };
		ent.area._owner = ent;
		return ent;

	};
	const node = { axis: - 1, trigger_edicts: {} };
	ClearLink( node.trigger_edicts );
	const backpack = trigger(), other = trigger();
	for ( const { area } of [ backpack, other ] ) InsertLinkBefore( area, node.trigger_edicts );

	// Function 1 only calls the builtin, which is what the first touch does.
	let touches = 0;
	progs.PR_SetProgs( { numfunctions: 3 } );
	progs.PR_SetFunctions( [ null,
		{ first_statement: 1, locals: 0, numparms: 0, parm_start: 0, parm_size: [], profile: 0 },
		{ first_statement: - 1 }
	] );
	progs.PR_SetStatements( [ null, { op: 51, a: 10, b: 0, c: 0 }, { op: 0, a: 0, b: 0, c: 0 } ] );
	progs.PR_SetGlobalStruct( { self: 0, other: 0, time: 0 } );
	progs.PR_SetGlobalsFloat( new Float32Array( 32 ) );
	progs.PR_SetGlobalsInt( new Int32Array( 32 ).fill( 2, 10, 11 ) );
	progs.PR_SetBuiltins( [ null, () => {

		if ( ++ touches > 2 ) throw new Error( 'it goes on for ever' );
		other.v.solid = 0;
		SV_UnlinkEdict( other );

	} ], 2 );

	SV_TouchLinks( { free: false, v: box }, node );
	if ( touches !== 1 ) throw new Error( `expected one touch, got ${touches}` );

} );
