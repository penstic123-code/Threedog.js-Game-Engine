// Embedded SM 6.6 HLSL kernels for multi-cascade clipmap DDGI (sample, trace, groupshared update).
// Separated from wheels/ddgi.js so shader code and JS cascade/pass orchestration evolve independently.

export function buildDdgiHlsl({ cascades: DDGI_CASCADES, grid: DDGI_GRID, spacings: DDGI_SPACINGS, probesPerCascade: DDGI_PROBES_PER_CASCADE, raysPerProbe: DDGI_RAYS_PER_PROBE, distN: DDGI_DIST_N, distTexels: DDGI_DIST_TEXELS }) {
const HLSL_DDGI_SAMPLE_SRC = `static const uint DDGI_CASCADES = ${DDGI_CASCADES}u;
static const int3 DDGI_DIMS = int3( ${DDGI_GRID[0]}, ${DDGI_GRID[1]}, ${DDGI_GRID[2]} );
static const uint DDGI_PPC = ${DDGI_PROBES_PER_CASCADE}u;
static const uint DDGI_RAYS = ${DDGI_RAYS_PER_PROBE}u;
static const uint DDGI_DIST_N = ${DDGI_DIST_N}u;
static const uint DDGI_DIST_TEX = ${DDGI_DIST_TEXELS}u;
static const float DDGI_PI = 3.14159265;

float2 _ddgiSignNotZero( float2 v ) { return float2( v.x >= 0.0 ? 1.0 : -1.0, v.y >= 0.0 ? 1.0 : -1.0 ); }
float2 _ddgiOctEnc( float3 v ) {
	float3 n = v / max( abs( v.x ) + abs( v.y ) + abs( v.z ), 1e-8 );
	float2 e = n.z < 0.0 ? ( 1.0 - abs( n.yx ) ) * _ddgiSignNotZero( n.xy ) : n.xy;
	return e;
}
float3 _ddgiOctDec( float2 e ) {
	float z = 1.0 - abs( e.x ) - abs( e.y );
	float2 xy = z < 0.0 ? ( 1.0 - abs( e.yx ) ) * _ddgiSignNotZero( e.xy ) : e;
	return normalize( float3( xy, z ) );
}

// Positive toroidal modulo mapping integer world cell to [0, DDGI_DIMS)
int3 _ddgiWrap( int3 c ) {
	int3 r = c % DDGI_DIMS;
	return int3( r.x < 0 ? r.x + DDGI_DIMS.x : r.x, r.y < 0 ? r.y + DDGI_DIMS.y : r.y, r.z < 0 ? r.z + DDGI_DIMS.z : r.z );
}
uint _ddgiSlot( uint cascade, int3 worldCell ) {
	int3 w = _ddgiWrap( worldCell );
	return cascade * DDGI_PPC + uint( w.x + w.y * DDGI_DIMS.x + w.z * DDGI_DIMS.x * DDGI_DIMS.y );
}

// Spherical Fibonacci direction on unit sphere rotated by orthonormal frame (rot0, rot1, rot2)
float3 _ddgiFibDir( uint idx, uint count, float3 rot0, float3 rot1, float3 rot2 ) {
	float golden = 3.14159265 * ( 3.0 - sqrt( 5.0 ) );
	float y = 1.0 - ( float( idx ) + 0.5 ) / float( count ) * 2.0;
	float r = sqrt( max( 0.0, 1.0 - y * y ) );
	float phi = golden * float( idx );
	float3 d = float3( cos( phi ) * r, y, sin( phi ) * r );
	return normalize( float3( dot( rot0, d ), dot( rot1, d ), dot( rot2, d ) ) );
}

// Matches Three.js getShIrradianceAt (Ramamoorthi & Hanrahan cosine convolution over orthonormal real L2 SH)
float3 _ddgiEvalSH( float3 n, StructuredBuffer<float4> shBuf, uint slot ) {
	uint b = slot * 7u;
	float4 s0 = shBuf[b + 0u], s1 = shBuf[b + 1u], s2 = shBuf[b + 2u];
	float4 s3 = shBuf[b + 3u], s4 = shBuf[b + 4u], s5 = shBuf[b + 5u], s6 = shBuf[b + 6u];
	float3 c0 = s0.xyz;
	float3 c1 = float3( s0.w, s1.xy );
	float3 c2 = float3( s1.zw, s2.x );
	float3 c3 = s2.yzw;
	float3 c4 = s3.xyz;
	float3 c5 = float3( s3.w, s4.xy );
	float3 c6 = float3( s4.zw, s5.x );
	float3 c7 = s5.yzw;
	float3 c8 = s6.xyz;
	float x = n.x, y = n.y, z = n.z;
	float3 E = c0 * 0.886227;
	E += c1 * ( 2.0 * 0.511664 * y );
	E += c2 * ( 2.0 * 0.511664 * z );
	E += c3 * ( 2.0 * 0.511664 * x );
	E += c4 * ( 2.0 * 0.429043 * x * y );
	E += c5 * ( 2.0 * 0.429043 * y * z );
	E += c6 * ( z * z * 0.743125 - 0.247708 );
	E += c7 * ( 2.0 * 0.429043 * x * z );
	E += c8 * ( 0.429043 * ( x * x - y * y ) );
	return max( E, 0.0 );
}

float2 _ddgiSampleDist( StructuredBuffer<float2> distBuf, uint slot, float3 dir ) {
	float2 u = ( _ddgiOctEnc( dir ) * 0.5 + 0.5 ) * float( DDGI_DIST_N ) - 0.5;
	int2 i0 = clamp( int2( floor( u ) ), 0, int( DDGI_DIST_N ) - 1 );
	int2 i1 = clamp( i0 + 1, 0, int( DDGI_DIST_N ) - 1 );
	float2 f = saturate( u - float2( i0 ) );
	uint base = slot * DDGI_DIST_TEX;
	float2 d00 = distBuf[base + uint( i0.y ) * DDGI_DIST_N + uint( i0.x )];
	float2 d10 = distBuf[base + uint( i0.y ) * DDGI_DIST_N + uint( i1.x )];
	float2 d01 = distBuf[base + uint( i1.y ) * DDGI_DIST_N + uint( i0.x )];
	float2 d11 = distBuf[base + uint( i1.y ) * DDGI_DIST_N + uint( i1.x )];
	return lerp( lerp( d00, d10, f.x ), lerp( d01, d11, f.x ), f.y );
}

struct _DDGISample { float3 diff; float3 spec; float skyVis; float conf; };

static const float DDGI_NORMAL_BIAS = 0.11;
static const float DDGI_RAY_BIAS = 0.31;

_DDGISample _ddgiReadCascade(
	uint cascade, float3 pos, float3 N, float3 shN, float3 reflDir, float eyeBias,
	uint shIdx, uint distIdx, uint metaIdx, uint keyIdx, float3 origF, float spacing
) {
	_DDGISample o;
	o.diff = float3( 0.0, 0.0, 0.0 );
	o.spec = float3( 0.0, 0.0, 0.0 );
	o.skyVis = 1.0;
	o.conf = 0.0;
	if ( shIdx == 0u || distIdx == 0u || metaIdx == 0u || keyIdx == 0u ) return o;

	// Keep the receiver inside concave corners. Limit camera travel to the
	// normal bias so a grazing view cannot pull visibility across nearby occluders.
	// Secondary hits retain their independent retreat along the probe ray.
	float3 V = reflect( -reflDir, N );
	float3 P = pos + ( DDGI_NORMAL_BIAS * N + eyeBias * V ) * spacing;
	float3 gc = P / spacing - 0.5;
	// Storage starts at floor(origF). The local coordinate in storage is g + frac(origF),
	// so 0 < g < DIMS - 2 guarantees both interpolation taps throughout the scroll.
	// Fade with the continuous eye position, never with the integer cell address.
	float3 g = gc - origF;
	float3 margin = min( g, float3( DDGI_DIMS - 2 ) - g );
	float edge = min( margin.x, min( margin.y, margin.z ) );
	if ( edge <= 0.0 ) return o;
	int3 base = int3( floor( gc ) );
	float3 alpha = saturate( gc - float3( base ) );

	StructuredBuffer<float4> shBuf = ResourceDescriptorHeap[shIdx];
	StructuredBuffer<float2> distBuf = ResourceDescriptorHeap[distIdx];
	StructuredBuffer<float4> metaBuf = ResourceDescriptorHeap[metaIdx];
	StructuredBuffer<uint4> keyBuf = ResourceDescriptorHeap[keyIdx];

	float3 sumD = float3( 0.0, 0.0, 0.0 ), sumS = float3( 0.0, 0.0, 0.0 );
	float3 invIrr = 0.0;
	float frontSum = 0.0;
	float wSum = 0.0, skySum = 0.0, covered = 0.0;

	for ( uint i = 0u; i < 8u; i++ ) {
		int3 off = int3( int( i & 1u ), int( ( i >> 1u ) & 1u ), int( ( i >> 2u ) & 1u ) );
		int3 wc = base + off;
		uint slot = _ddgiSlot( cascade, wc );
		uint4 k = keyBuf[slot];
		int3 kCell = asint( k.xyz );
		if ( any( kCell != wc ) || k.w == 0u ) continue;
		covered += 1.0;
		float4 meta = metaBuf[slot];
		if ( meta.w < 0.0 ) continue;   // inactive probe buried inside solid

		float3 tri = lerp( 1.0 - alpha, alpha, float3( off ) );
		float triW = tri.x * tri.y * tri.z;
		float3 pp = ( float3( wc ) + 0.5 ) * spacing + meta.xyz;

		float3 toP = pp - pos;
		float wb = ( dot( toP / max( length( toP ), 1e-4 ), N ) + 1.0 ) * 0.5;
		// Visibility moments near silhouettes can include sky. Don't interpolate
		// from probes on the far side of the receiving plane.
		float side = smoothstep( 0.0, 0.12 * spacing, dot( toP, N ) );
		if ( side <= 0.0 ) continue;
		float open = wb * wb + 0.2;
		float3 fromP = P - pp;
		float d = length( fromP );
		float2 mom = _ddgiSampleDist( distBuf, slot, fromP / max( d, 1e-4 ) );
		float w = open;
		float invD = rcp( max( d, 0.05 * spacing ) );
		if ( invD < mom.x ) {
			float var = clamp( mom.y - mom.x * mom.x, 0.0, 0.04 * mom.x * mom.x );
			float t = invD - mom.x;
			float cheb = var / max( var + t * t, 1e-6 );
			w *= cheb * cheb * cheb;
		}
		if ( w < 0.2 ) w *= w * w * 25.0;
		w *= triW * side;

		float3 irr = _ddgiEvalSH( shN, shBuf, slot );
		// Harmonic mean of front-facing neighbours limits the fallback
		// to local low energy. No fixed ambient or external sky source.
		float f = triW * side;
		invIrr += f / max( irr, 1e-6 );
		frontSum += f;
		sumD += irr * w;
		sumS += _ddgiEvalSH( reflDir, shBuf, slot ) * w;
		skySum += meta.w * w;
		wSum += w;
	}

	// A fully covered but occluded cell is dark, not missing. Normalizing
	// the last trace of visibility to 100% would project sky into corners.
	if ( covered < 8.0 ) return o;
	float missing = max( 0.01 - wSum, 0.0 );
	sumD += missing * 0.35 * frontSum / max( invIrr, 1e-6 );
	wSum += missing;
	o.diff = sumD / wSum;
	o.spec = ( sumS / wSum ) * ( 1.0 / DDGI_PI );
	o.skyVis = skySum / wSum;
	// Only the volume boundary fades. A fully occluded interior cell must still own the diffuse.
	o.conf = smoothstep( 0.0, 1.5, edge );
	return o;
}

void tsl_ddgiSample(
	float3 pos, float3 N, float3 shN, float3 reflDir, float eyeBias,
	uint shIdx, uint distIdx, uint metaIdx, uint keyIdx,
	float3 orig0, float3 orig1, float3 orig2,
	uint firstValid, out float3 outDiff, out float3 outSpec, out float2 outMeta
) {
	outDiff = float3( 0.0, 0.0, 0.0 );
	outSpec = float3( 0.0, 0.0, 0.0 );
	outMeta = float2( 0.0, 1.0 );   // x = confidence, y = skyVis
	if ( shIdx == 0u || firstValid >= DDGI_CASCADES ) return;

	_DDGISample s0; s0.diff = 0.0; s0.spec = 0.0; s0.skyVis = 1.0; s0.conf = 0.0;
	_DDGISample s1; s1.diff = 0.0; s1.spec = 0.0; s1.skyVis = 1.0; s1.conf = 0.0;
	_DDGISample s2; s2.diff = 0.0; s2.spec = 0.0; s2.skyVis = 1.0; s2.conf = 0.0;

	if ( firstValid == 0u ) s0 = _ddgiReadCascade( 0u, pos, N, shN, reflDir, eyeBias, shIdx, distIdx, metaIdx, keyIdx, orig0, ${DDGI_SPACINGS[0].toFixed(4)} );
	float w0 = s0.conf;
	// Any unclaimed weight reaches the environment, even in a sealed room. Keep
	// the full remainder until a valid coarser cascade claims it or we run out.
	float remaining = 1.0 - w0;
	if ( remaining > 0.0 && firstValid <= 1u ) s1 = _ddgiReadCascade( 1u, pos, N, shN, reflDir, eyeBias, shIdx, distIdx, metaIdx, keyIdx, orig1, ${DDGI_SPACINGS[1].toFixed(4)} );
	float w1 = remaining * s1.conf;
	remaining *= 1.0 - s1.conf;
	if ( remaining > 0.0 ) s2 = _ddgiReadCascade( 2u, pos, N, shN, reflDir, eyeBias, shIdx, distIdx, metaIdx, keyIdx, orig2, ${DDGI_SPACINGS[2].toFixed(4)} );
	float w2 = remaining * s2.conf;
	float tot = 1.0 - remaining * ( 1.0 - s2.conf );
	if ( tot <= 1e-6 ) return;
	outDiff = ( s0.diff * w0 + s1.diff * w1 + s2.diff * w2 ) / tot;
	outSpec = ( s0.spec * w0 + s1.spec * w1 + s2.spec * w2 ) / tot;
	outMeta = float2( saturate( tot ), ( s0.skyVis * w0 + s1.skyVis * w1 + s2.skyVis * w2 ) / tot );
}

float3 _ddgiCascadeOrig( uint c, float3 orig0, float3 orig1, float3 orig2 ) {
	return c == 0u ? orig0 : ( c == 1u ? orig1 : orig2 );
}
float _ddgiCascadeSpacing( uint c ) {
	return c == 0u ? ${DDGI_SPACINGS[0].toFixed(4)} : ( c == 1u ? ${DDGI_SPACINGS[1].toFixed(4)} : ${DDGI_SPACINGS[2].toFixed(4)} );
}

// Full cascades for the cold/refill passes. Steady batches assign 1/2, 1/4, 1/4 of the
// same dispatch to near, middle and far. All work in a probe group takes the same path.
uint _ddgiCascade( uint localProbe, uint batch ) {
	if ( batch < DDGI_CASCADES ) return batch;
	return localProbe < DDGI_PPC / 2u ? 0u : ( localProbe < 3u * DDGI_PPC / 4u ? 1u : 2u );
}
int3 _ddgiCell( uint probe, uint batch, uint cascade, int3 orig ) {
	uint stride = batch < DDGI_CASCADES ? 1u : ( cascade == 0u ? 2u : 4u );
	uint localProbe = ( probe * stride ) % DDGI_PPC;
	int3 cell = orig + int3(
		int( localProbe % uint( DDGI_DIMS.x ) ),
		int( ( localProbe / uint( DDGI_DIMS.x ) ) % uint( DDGI_DIMS.y ) ),
		int( localProbe / uint( DDGI_DIMS.x * DDGI_DIMS.y ) )
	);
	// One x per aligned run of 2 or 4 cells (grid width divisible by 4).
	// World-space parity keeps the assignment stable when the clipmap scrolls.
	int phase = int( batch ) - int( DDGI_CASCADES );
	cell.x += ( phase - cell.x - cell.y * ( cascade == 0u ? 1 : 2 ) - cell.z ) & int( stride - 1u );
	return cell;
}`;

// Trace and update must agree on world cell identity after every scroll.
const HLSL_DDGI_PROBE_ADDRESS = `	uint cascade = _ddgiCascade( localProbe, batch );
	float3 origF = _ddgiCascadeOrig( cascade, orig0, orig1, orig2 );
	float spacing = _ddgiCascadeSpacing( cascade );
	int3 worldCell = _ddgiCell( localProbe, batch, cascade, int3( floor( origF ) ) );
	uint slot = _ddgiSlot( cascade, worldCell );`;

const HLSL_DDGI_TRACE_SRC = `void tsl_ddgiTrace(
	_RTScene s, uint i, uint batch, uint frameSeed, uint clearFlag,
	float3 orig0, float3 orig1, float3 orig2,
	float3 rot0, float3 rot1, float3 rot2,
	uint shIdx, uint distIdx, uint metaIdx, uint keyIdx,
	RWStructuredBuffer<float4> rayBuf
) {
	const uint rc = DDGI_RAYS;
	if ( i >= DDGI_PPC * rc ) return;
	uint localProbe = i / rc;
	uint rayIdx = i - localProbe * rc;
	uint raySlot = localProbe * DDGI_RAYS + rayIdx;
${HLSL_DDGI_PROBE_ADDRESS}

	float3 probePos = ( float3( worldCell ) + 0.5 ) * spacing;
	if ( clearFlag != 1u && keyIdx != 0u && metaIdx != 0u ) {
		StructuredBuffer<uint4> keyBuf = ResourceDescriptorHeap[keyIdx];
		StructuredBuffer<float4> metaBuf = ResourceDescriptorHeap[metaIdx];
		uint4 k = keyBuf[slot];
		if ( all( asint( k.xyz ) == worldCell ) && k.w > 0u ) probePos += metaBuf[slot].xyz;
	}

	float3 dir = _ddgiFibDir( rayIdx, rc, rot0, rot1, rot2 );
	float tMax = cascade == 2u ? 200.0 : 80.0;
	_RTHit h;
	if ( ! _rtTraceHitEx( s, probePos, dir, 0.001, tMax, float2( 0.05 * spacing, 0.25 ), RT_SURF_PROBE, h ) ) {
		rayBuf[raySlot] = float4( _rtSky( s, dir ), 1e9 );
		return;
	}
	if ( ! h.front ) {
		rayBuf[raySlot] = float4( 0.0, 0.0, 0.0, -h.t );
		return;
	}
	uint seed = _rtPcg( i ^ _rtPcg( frameSeed * 747796405u + cascade * 1337u ) );
	float3 L = h.emissive + _rtDirectRadianceEx( s, h, seed, true );
	float3 bounce = 0.0;
	if ( clearFlag != 1u && shIdx != 0u ) {
		float3 prevDiff, prevSpec;
		float2 prevMeta;
		tsl_ddgiSample( h.pos, h.N, h.N, reflect( -h.V, h.N ), DDGI_RAY_BIAS, shIdx, distIdx, metaIdx, keyIdx, orig0, orig1, orig2, 0u, prevDiff, prevSpec, prevMeta );
		if ( prevMeta.x > 0.0 ) {
			bounce = ( min( h.albedo, 0.95 ) * ( 1.0 / DDGI_PI ) ) * ( prevDiff * prevMeta.x );
		}
	}
	// Clamp combined energy as before. Pair the two nonnegative RGB estimates
	// in the existing ray slot only for front hits. Misses retain full sky precision.
	float3 sum = L + bounce;
	if ( any( isnan( sum ) ) || any( isinf( sum ) ) ) { L = 0.0; bounce = 0.0; sum = 0.0; }
	float gain = 60.0 / max( _rtLum( sum ), 60.0 );
	rayBuf[raySlot] = float4( asfloat( f32tof16( gain * L ) | ( f32tof16( gain * bounce ) << 16u ) ), h.t );
}`;

const HLSL_DDGI_UPDATE_SRC = `groupshared float4 gsDdgiDirDist[DDGI_RAYS];
groupshared float4 gsDdgiRadRaw[2u * DDGI_RAYS];
groupshared float4 gsDdgiPartial[40];
groupshared float3 gsDdgiSH[10];

float _ddgiPow50( float x ) {
	float x2 = x * x;
	float x4 = x2 * x2;
	float x8 = x4 * x4;
	float x16 = x8 * x8;
	float x32 = x16 * x16;
	return x32 * x16 * x2;
}

void tsl_ddgiUpdate(
	uint localProbe, uint tid, uint batch, uint clearFlag,
	float3 orig0, float3 orig1, float3 orig2,
	float3 rot0, float3 rot1, float3 rot2,
	uint rayIdxSrv,
	RWStructuredBuffer<float4> shBuf,
	RWStructuredBuffer<float2> distBuf,
	RWStructuredBuffer<float4> metaBuf,
	RWStructuredBuffer<uint4> keyBuf
) {
	if ( localProbe >= DDGI_PPC || rayIdxSrv == 0u ) return;
	const uint rc = DDGI_RAYS;
	StructuredBuffer<float4> rayBuf = ResourceDescriptorHeap[rayIdxSrv];
${HLSL_DDGI_PROBE_ADDRESS}
	float maxDist = 1.5 * spacing * 1.7320508;
	uint baseRay = localProbe * DDGI_RAYS;

	// Phase 1: load up to 64 probe rays in parallel into groupshared LDS (zero per-thread register spill).
	if ( tid < rc ) {
		float4 rv = rayBuf[baseRay + tid];
		float3 d = _ddgiFibDir( tid, rc, rot0, rot1, rot2 );
		float dist = rv.w;
		float clampedD = dist < 0.0 ? 0.0 : ( dist > 1e8 ? maxDist : min( dist, maxDist ) );
		gsDdgiDirDist[tid] = float4( d, clampedD );
		float3 B = 0.0;
		if ( dist > 0.0 && dist <= 1e8 ) {
			uint3 pack = asuint( rv.xyz );
			B = f16tof32( pack >> 16u );
			rv.xyz = f16tof32( pack & 0xffffu ) + B;
		}
		gsDdgiRadRaw[tid] = rv;
		gsDdgiRadRaw[DDGI_RAYS + tid] = float4( B, dist );
	}
	GroupMemoryBarrierWithGroupSync();

	uint4 oldKey = keyBuf[slot];
	bool fresh = ( clearFlag == 1u ) || any( asint( oldKey.xyz ) != worldCell ) || ( oldKey.w == 0u );
	// The trace used the previous relocation even if it never yielded usable samples.
	// Keep that position, but start both radiance and visibility with the first valid result.
	const float noHistory = -2.0;
	bool resetHistory = fresh || metaBuf[slot].w == noHistory;
	uint oldAge = resetHistory ? 0u : oldKey.w;
	const float settledHistory = 0.94;
	float hyst = oldAge < 8u ? float( oldAge ) / float( oldAge + 1u ) : settledHistory;

	// Phase 2: all 64 threads update the 8x8 octahedral distance moments in parallel (1 thread per texel, 6-mul x^50).
	if ( tid < DDGI_DIST_TEX ) {
		uint tx = tid % DDGI_DIST_N;
		uint ty = tid / DDGI_DIST_N;
		float2 octUV = ( ( float2( tx, ty ) + 0.5 ) / float( DDGI_DIST_N ) ) * 2.0 - 1.0;
		float3 tDir = _ddgiOctDec( octUV );
		float sumM = 0.0, sumM2 = 0.0, wTot = 0.0;
		for ( uint r = 0u; r < rc; r++ ) {
			float4 dd = gsDdgiDirDist[r];
			float dp = max( dot( tDir, dd.xyz ), 0.0 );
			if ( dp <= 0.72 ) continue;   // 0.72^50 < 1e-7: skip far rays cheaply
			float w = _ddgiPow50( dp );
			// Reciprocal distance keeps near blockers dominant when
			// one angular footprint straddles a wall and the open sky.
			float rd = rcp( max( dd.w, 0.05 * spacing ) );
			sumM += rd * w;
			sumM2 += rd * rd * w;
			wTot += w;
		}
		float2 nm = wTot > 1e-6 ? float2( sumM / wTot, sumM2 / wTot ) : float2( rcp( maxDist ), rcp( maxDist * maxDist ) );
		uint dBase = slot * DDGI_DIST_TEX;
		distBuf[dBase + tid] = resetHistory ? nm : lerp( nm, distBuf[dBase + tid], hyst );
	}

	// Phase 3: four lanes per coefficient, including the bounce DC.
	if ( tid < 40u ) {
		uint band = tid % 10u;
		// Bands 0..8 use total radiance. Band 9 isolates the bounce mean.
		uint readOffset = band == 9u ? DDGI_RAYS : 0u;
		float3 acc = 0.0;
		uint validRays = 0u;
		for ( uint r = tid / 10u; r < rc; r += 4u ) {
			float4 rv = gsDdgiRadRaw[readOffset + r];
			if ( rv.w < 0.0 ) continue;
			validRays++;
			float3 L = rv.xyz;
			if ( any( isnan( L ) ) || any( isinf( L ) ) ) continue;
			float3 d = gsDdgiDirDist[r].xyz;
			float basis = 0.0;
			if ( band == 0u || band == 9u ) basis = 0.282095;
			else if ( band == 1u ) basis = 0.488603 * d.y;
			else if ( band == 2u ) basis = 0.488603 * d.z;
			else if ( band == 3u ) basis = 0.488603 * d.x;
			else if ( band == 4u ) basis = 1.092548 * d.x * d.y;
			else if ( band == 5u ) basis = 1.092548 * d.y * d.z;
			else if ( band == 6u ) basis = 0.315392 * ( 3.0 * d.z * d.z - 1.0 );
			else if ( band == 7u ) basis = 1.092548 * d.x * d.z;
			else basis = 0.546274 * ( d.x * d.x - d.y * d.y );
			acc += L * basis;
		}
		gsDdgiPartial[tid] = float4( acc, float( validRays ) );
	}
	GroupMemoryBarrierWithGroupSync();
	if ( tid < 10u ) {
		// Normalize once across all four subsets, including uneven backface rejection.
		float4 total = gsDdgiPartial[tid] + gsDdgiPartial[tid + 10u] + gsDdgiPartial[tid + 20u] + gsDdgiPartial[tid + 30u];
		gsDdgiSH[tid] = total.xyz * ( ( 4.0 * DDGI_PI ) / max( total.w, 1.0 ) );
	}
	GroupMemoryBarrierWithGroupSync();
	if ( tid == 0u ) {
		uint shBase = slot * 7u;
		float4 ns0 = float4( gsDdgiSH[0], gsDdgiSH[1].x );
		float4 ns1 = float4( gsDdgiSH[1].yz, gsDdgiSH[2].xy );
		float4 ns2 = float4( gsDdgiSH[2].z, gsDdgiSH[3] );
		float4 ns3 = float4( gsDdgiSH[4], gsDdgiSH[5].x );
		float4 ns4 = float4( gsDdgiSH[5].yz, gsDdgiSH[6].xy );
		float4 ns5 = float4( gsDdgiSH[6].z, gsDdgiSH[7] );
		// The last SH vector has one spare component. Keep the *unfiltered*
		// DC luminance there, including on reseed, so a single noisy estimate
		// cannot establish a trend by itself.
		const float3 luma = float3( 0.2126, 0.7152, 0.0722 );
		// Keep the seven-vector sample layout intact. Only this pass reads the tail.
		uint bBase = DDGI_CASCADES * DDGI_PPC * 7u + slot;
		float3 bounce = gsDdgiSH[9];
		float4 ns6 = float4( gsDdgiSH[8], dot( ns0.xyz, luma ) );
		// Keep the traced bounce and relocation across a local switch. Seed the
		// new lighting estimate without feeding pre-switch SH into the blend.
		bool reseed = resetHistory || clearFlag == 2u;
		if ( reseed ) {
			shBuf[bBase] = float4( bounce, 0.0 );
			shBuf[shBase + 0u] = ns0; shBuf[shBase + 1u] = ns1; shBuf[shBase + 2u] = ns2;
			shBuf[shBase + 3u] = ns3; shBuf[shBase + 4u] = ns4; shBuf[shBase + 5u] = ns5; shBuf[shBase + 6u] = ns6;
		} else {
			// Both terms see the same change in total energy. Testing raw direct
			// samples alone mistakes sparse light hits for light switches.
			float4 history = shBuf[shBase + 0u];
			float4 lastBand = shBuf[shBase + 6u];
			float3 oldB = shBuf[bBase].xyz;
			float old = dot( history.xyz, luma );
			float delta = ns6.w - old;
			float previous = lastBand.w - old;
			float common = delta * previous > 0.0 ? min( abs( delta ), abs( previous ) ) : 0.0;
			float largest = max( max( abs( delta ), abs( previous ) ), 1e-6 );
			float maturity = saturate( float( oldAge ) * ( 1.0 - settledHistory ) );
			float scale = max( largest, maturity * max( old, ns6.w ) );
			// Early recursive samples are biased towards an unlit room. Count
			// one new observation, plus the fraction corroborated by the last
			// sample. The remaining fraction stays with history. Once settled
			// this reduces to the same trend filter as before.
			float agreement = common / largest;
			float confidence = ( common / scale ) * agreement;
			float dcHistory = min( settledHistory, ( float( oldAge + 1u ) - agreement ) / float( oldAge + 2u ) );
			float weight = lerp( dcHistory, 1.0 - sqrt( 1.0 - dcHistory ), confidence );
			// Direct samples need corroboration at startup. The bounce already
			// reads filtered probes, so let it fill before retaining history.
			weight = lerp( 1.0, weight, max( maturity, agreement ) );
			// Rays escaping to the sky do not recurse. Retain the common
			// filter for that share to avoid amplifying an exposed wall on refill.
			float hb = lerp( maturity * lerp( settledHistory, 0.0, confidence ), weight, saturate( metaBuf[slot].w ) );
			// Correct just the bounce part of the DC blend. The packed first
			// directional coefficient in w keeps its original time constant.
			shBuf[shBase + 0u] = lerp( ns0, history, float4( weight, weight, weight, hyst ) ) + float4( ( weight - hb ) * ( bounce - oldB ), 0.0 );
			shBuf[bBase] = float4( lerp( bounce, oldB, hb ), 0.0 );
			shBuf[shBase + 1u] = lerp( ns1, shBuf[shBase + 1u], hyst );
			shBuf[shBase + 2u] = lerp( ns2, shBuf[shBase + 2u], hyst );
			shBuf[shBase + 3u] = lerp( ns3, shBuf[shBase + 3u], hyst );
			shBuf[shBase + 4u] = lerp( ns4, shBuf[shBase + 4u], hyst );
			shBuf[shBase + 5u] = lerp( ns5, shBuf[shBase + 5u], hyst );
			shBuf[shBase + 6u] = float4( lerp( ns6.xyz, lastBand.xyz, hyst ), ns6.w );
		}

		uint backfaces = 0u, skyHits = 0u;
		float3 closeBack = float3( 0.0, 0.0, 0.0 );
		float closeBackD = 1e9;
		float3 closeFront = float3( 0.0, 0.0, 0.0 );
		float closeFrontD = 1e9;
		for ( uint r = 0u; r < rc; r++ ) {
			float dist = gsDdgiRadRaw[r].w;
			float3 d = gsDdgiDirDist[r].xyz;
			if ( dist < 0.0 ) {
				backfaces++;
				float ad = -dist;
				if ( ad < closeBackD ) { closeBackD = ad; closeBack = d; }
			} else if ( dist > 1e8 ) {
				skyHits++;
			} else if ( dist < closeFrontD ) {
				closeFrontD = dist; closeFront = d;
			}
		}
		float3 offset = fresh ? float3( 0.0, 0.0, 0.0 ) : metaBuf[slot].xyz;
		float maxOff = 0.45 * spacing;
		if ( backfaces > rc / 4u ) {
			offset += closeBack * ( closeBackD + 0.12 * spacing );
		} else if ( closeFrontD < 0.15 * spacing ) {
			offset -= closeFront * ( 0.15 * spacing - closeFrontD );
		}
		float ol = length( offset );
		if ( ol > maxOff ) offset *= ( maxOff / ol );

		// A single partial classification can oscillate at an edge. Only complete
		// burial or a cell with no valid history invalidates its accumulated samples.
		float inactive = ( resetHistory || backfaces == rc ) ? noHistory : -1.0;
		float skyVis = backfaces > ( rc / 4u ) ? inactive : float( skyHits ) / float( rc );
		metaBuf[slot] = float4( offset, skyVis );
		keyBuf[slot] = uint4( asuint( worldCell ), reseed ? 1u : min( oldAge + 1u, 1000u ) );
	}
}`;
  return { sampleSrc: HLSL_DDGI_SAMPLE_SRC, traceSrc: HLSL_DDGI_TRACE_SRC, updateSrc: HLSL_DDGI_UPDATE_SRC };
}

export const DDGI_CASCADES = 3;
export const DDGI_GRID = [16, 8, 16];
export const DDGI_SPACINGS = [0.75, 1.5, 4.0];
export const DDGI_RAYS_PER_PROBE = 64;
export const DDGI_DIST_N = 8;
export const DDGI_DIST_TEXELS = DDGI_DIST_N * DDGI_DIST_N;
export const DDGI_PROBES_PER_CASCADE = DDGI_GRID[0] * DDGI_GRID[1] * DDGI_GRID[2];
export const DDGI_TOTAL_PROBES = DDGI_CASCADES * DDGI_PROBES_PER_CASCADE;

export const probeKernels = buildDdgiHlsl({
  cascades: DDGI_CASCADES, grid: DDGI_GRID, spacings: DDGI_SPACINGS, probesPerCascade: DDGI_PROBES_PER_CASCADE,
  raysPerProbe: DDGI_RAYS_PER_PROBE, distN: DDGI_DIST_N, distTexels: DDGI_DIST_TEXELS,
});
