import {
  abs,
  asin,
  atan,
  bool,
  clamp,
  float,
  floatBitsToUint,
  Fn,
  fract,
  glslFn,
  If,
  ivec2, ivec3,
  max,
  min,
  mix,
  mul,
  normalize,
  PI,
  round,
  select,
  texture,
  uint,
  vec2, vec3,
  vec4,
  wgslFn
} from 'three/tsl';
import * as u from './uniforms';
import { usePlotStore } from '@/stores/PlotStore';


// --- TEXTURE SAMPLERS ---//
const sampleMap = Fn(([p, index]: [any, any]) => {
    const pv = p.toVar(); // This needs to be a variable for some reason
    const result = vec4(0).toVar();
    u.map.forEach( ( tex, i ) => {
        If( index.equal( i ), () => {
            result.assign( tex.sample( pv ) );
        } );
    } );
    return result;
  });

export const sample1 = Fn(([p, index]: [any, any]) => sampleMap(p, index).r);
export const sample2 = Fn(([p, index]: [any, any]) => sampleMap(p, index).rg);

// Exact texel fetch (no filtering). p is an integer texel coordinate inside chunk `index`
export const loadMap = Fn(([p, index]: [any, any]) => {
	const pv = p.toVar();
	const result = vec4(0).toVar();
	u.map.forEach( ( tex, i ) => {
		If( index.equal( i ), () => {
			result.assign( tex.load( pv ) );
		} );
	} );
	return result;
});

export const sample2ToOrder = Fn(([p, index, variable]: [any, any, any]) => {
  const biVar = sample2(p, index);
  return select(variable.equal(0), biVar, biVar.gr);
});

export const getLocalCoord = (thisUV : any) =>{
	const sampleCoord = thisUV.toVar();
	if (u.isFlat.value) {
		const idx = clamp(ivec2(sampleCoord.mul(u.textureDepths.xy)), ivec2(0), ivec2(u.textureDepths.xy).sub(1));
		const textureIdx = idx.y.mul(uint(u.textureDepths.x)).add(idx.x);
		const localCoord = fract(sampleCoord.mul(u.textureDepths.xy));
		return {localCoord, textureIdx}
	}
	return getLocalCoord3D(vec3(sampleCoord, u.animateProg))
}

export const getLocalCoord3D = (texCoord : any) =>{
	const zStepSize = uint(u.textureDepths.y).mul(uint(u.textureDepths.x));
	const yStepSize = uint(u.textureDepths.x);
	const idx = clamp(ivec3(texCoord.mul(u.textureDepths)), ivec3(0), ivec3(u.textureDepths).sub(1));
	const textureIdx = idx.z.mul(zStepSize).add(idx.y.mul(yStepSize)).add(idx.x);
	const localCoord = fract(texCoord.mul(u.textureDepths));
	return {localCoord, textureIdx}
}


// --- GEOHELPER --- //
export const realCoords = Fn(([uv]: [any]) => {
  // Radians -> fraction of a full turn. Longitudes in -180..180 need shifting by 0.5.
  const lonRange = u.lonBounds.div(2 * Math.PI);
  const normalizedLon = select(u.is360, lonRange, lonRange.add(0.5));

  // Latitude: -PI/2..PI/2 -> 0..1
  const normalizedLat = u.latBounds.div(Math.PI).add(0.5);

  const lonScale = normalizedLon.y.sub(normalizedLon.x);
  const latScale = normalizedLat.y.sub(normalizedLat.x);

  const thisU = uv.x.mul(lonScale).add(normalizedLon.x);
  const thisV = uv.y.mul(latScale).add(normalizedLat.x);

  return vec2(thisU, thisV);
});

// Sphere position -> global equirectangular UV (for mask/border textures)
export const giveMaskUV = Fn( ( [ position ] : [any] ) => {
	const n = normalize( position );
	const latitude = asin( n.y );
	const longitude = atan( n.z, n.x ).negate();
	latitude.divAssign( PI );
	longitude.divAssign( mul( 2., PI ) );
	return vec2( longitude.add( 0.5 ), latitude.add( 0.5 ) );
});


// --- BIVARIATE COLORS --- //
const lerpColors = Fn(([A, B, fac]: [any, any, any]) => {
  const steps = u.resolution.sub(1);
  const snapped = round(fac.mul(steps)).div(steps);
  return mix(A, B, snapped);
});

export const darkenColors = (A: any, B: any) => min(A, B);
export const lightenColors = (A: any, B: any) => max(A, B);
export const multiplyColors = (A: any, B: any) => clamp(A.mul(B), 0, 1);
export const differenceColors = (A: any, B: any) => abs(A.sub(B));

export const colorMixer = Fn(([A, B]: [any, any]) => {
  const bottomColor = lerpColors(u.bottomLeft, u.bottomRight, A);
  const leftColor = lerpColors(u.bottomLeft, u.topLeft, B);

  // Pick the blend mode (falls back to darken)
  return select(
    u.mixMode.equal(1), lightenColors(bottomColor, leftColor),
    select(
      u.mixMode.equal(2), multiplyColors(bottomColor, leftColor),
      select(
        u.mixMode.equal(3), differenceColors(bottomColor, leftColor),
        darkenColors(bottomColor, leftColor),
      ),
    ),
  );
});


// --- VALUE SCALING --- //
export const denorm = (x: any) => x.mul(u.valueRange.y.sub(u.valueRange.x)).add(u.valueRange.x);
export const norm = (x: any) => x.sub(u.valueRange.x).div(u.valueRange.y.sub(u.valueRange.x));


const makeColorScale = (expr: string) => {
  if ( u.isWebGPU.value ) return wgslFn(`
    fn applyColorScale( x: f32 ) -> f32 {
      return ${expr};
    }
  `)
  return glslFn(`
    float rescaler(float x){
    return ${expr};
    }
  `)
};

export const rescaler = Fn(([x]: [any]) => {
  const result = x.toVar();
  If(u.rescaleValues, () => {
    const applyColorScale = makeColorScale(usePlotStore.getState().colorScale?? "x");
    result.assign(norm(applyColorScale({ x: denorm(x) })));
  });
  return result;
});


// --- SURFACE COLORING --- //
// rescaleFirst: apply rescaler before the NaN check (flat) instead of only on the colormap path (sphere).
export const sampleSurfaceColor = (localCoord: any, textureIdx: any, maskUV?: any) => {
    const color = vec4( 0 ).toVar( 'color' );
    const strength = float( 0 ).toVar( 'strength' );
    const rawStrength = float( 0 ).toVar( 'rawStrength' );
    const rawNorm = float( 0 ).toVar( 'rawNorm' );
    const biVal = float( 0 ).toVar( 'biVal' );
    const biNaN = bool( false ).toVar( 'biNaN' );

    If( u.bivariate, () => {
        const bivar = sample2ToOrder( localCoord, textureIdx, u.bivariateSelection );
        strength.assign( bivar.r );
        rawStrength.assign( bivar.r );
        biVal.assign( bivar.g );
        biNaN.assign( isNaNBits( strength ).or( isNaNBits( biVal ) ) );
    } ).Else( () => {
        const rawSample = sample1( localCoord, textureIdx ).toVar( 'rawSample' );
        rawStrength.assign( rawSample );
        strength.assign( rescaler( rawSample ) );
        // Optional GPU-only temporary visual smoothing across the ±180° antimeridian ridge.
        // Never modifies source data files or probe/section/analytics values; preserves real island land masks.
        If( u.smoothSeam180, () => {
            const seamU = select( u.is360, float( 0.5 ), float( 0.0 ) );
            const halfW = u.smoothSeamHalfWidth;
            const dSeam = fract( localCoord.x.sub( seamU ).add( 0.5 ) ).sub( 0.5 );
            If( abs( dSeam ).lessThan( halfW ), () => {
                const uL = fract( seamU.sub( halfW ).add( 1.0 ) );
                const uR = fract( seamU.add( halfW ) );
                const cL = u.isFlat.value ? vec2( uL, localCoord.y ) : vec3( uL, localCoord.y, localCoord.z );
                const cR = u.isFlat.value ? vec2( uR, localCoord.y ) : vec3( uR, localCoord.y, localCoord.z );
                const rawL = sample1( cL, textureIdx ).toVar();
                const rawR = sample1( cR, textureIdx ).toVar();
                const sL = rescaler( rawL );
                const sR = rescaler( rawR );
                const lOk = isNanVal( sL ).not().and( abs( rawL.sub( u.fillValue ) ).lessThan( 0.005 ).not() );
                const rOk = isNanVal( sR ).not().and( abs( rawR.sub( u.fillValue ) ).lessThan( 0.005 ).not() );
                const tBlend = clamp( dSeam.div( halfW.mul( 2.0 ) ).add( 0.5 ), 0.0, 1.0 );
                const curIsNan = isNanVal( strength );
                // Only heal a 1-cell NaN crack right at ±180° when maskTexture confirms ocean (>= 0.5),
                // so real land islands crossing ±180° (Fiji, Wrangel, Aleutians) are never painted over.
                //@ts-ignore .level exists on TextureNode
                const canHealNan = maskUV ? u.maskTexture.sample( maskUV ).level(0).r.greaterThanEqual( 0.5 ) : bool( false );
                const allowBlend = curIsNan.not().or( canHealNan );
                If( lOk.and( rOk ).and( allowBlend ), () => {
                    strength.assign( mix( sL, sR, tBlend ) );
                    rawStrength.assign( mix( rawL, rawR, tBlend ) );
                } ).ElseIf( curIsNan.not(), () => {
                    If( lOk.and( tBlend.lessThanEqual( 0.5 ) ), () => {
                        strength.assign( sL );
                        rawStrength.assign( rawL );
                    } );
                    If( rOk.and( tBlend.greaterThan( 0.5 ) ), () => {
                        strength.assign( sR );
                        rawStrength.assign( rawR );
                    } );
                } );
            } );
        } );
    } );

    rawNorm.assign( strength );
    const isNan = isNanVal( rawNorm ).or( biNaN );
    If( isNan, () => {
        // When isolating an ocean basin, land is already drawn solid gray by land_mask.webp;
        // remaining NaN cells are other ocean basins, so render them blank/transparent.
        color.assign( select( u.basinIsolate, vec4( 0. ), vec4( u.nanColor, u.nanAlpha ) ) );
    } ).Else( () => {
        If( u.bivariate, () => {
            const flipOrder = u.bivariateSelection.notEqual( 0 );
            color.assign( vec4( select( flipOrder, colorMixer( biVal, rawNorm ), colorMixer( rawNorm, biVal ) ), 1. ) );
        } ).Else( () => {
            const d = clamp( rawNorm.mul( u.cScale ).add( u.cOffset ), 0.0, 0.995 );
            strength.assign( d );
            color.assign( vec4( u.cmap.sample( vec2( d, 0.5 ) ).rgb, 1. ) );
        } );
    } );

    // Separate raw value cropping (u.threshold on pre-stretch rawNorm) from colorbar stretching/saturation
    const passMin = u.threshold.x.lessThanEqual( 0.0 ).or( rawNorm.greaterThanEqual( u.threshold.x ) );
    const passMax = u.threshold.y.greaterThanEqual( 1.0 ).or( rawNorm.lessThanEqual( u.threshold.y ) );
    const valid = passMin.and( passMax );
    If( isNan.not().and( valid.not() ), () => {
        color.assign( vec4( 0. ) );
    } );
    return { color, strength, rawStrength, rawNorm, isNan };
}

// Mask/border overlay (alpha >= 0) wins over the base color. Must be called inside an Fn.
export const overlayOr = (overlay: any, base: () => any) => {
    const color = vec4( 0 ).toVar( 'FinalColor' );
    If( overlay.a.greaterThanEqual( 0 ), () => {
        color.assign( overlay );
    } ).Else( () => {
        color.assign( base() );
    } );
    return color;
}


// --- REPROJECTION --- //
// Shared core: optional remap texture lookup -> realCoords -> optional border remap -> 360 wrap.
// borderFromMaskUV: sample the border remap at the projected maskUV rather than the raw data UV.
const reprojectCore = (texCoord: any, opts: { borderFromMaskUV?: boolean, onRemap?: (remap: any) => void }) => {
  const valid = bool(true).toVar();
  const src = texCoord.xy.toVar();
  If(u.reproject, () => {
    // Each output pixel looks up where it comes from in the source data
    const remap = texture(u.remapTexture, texCoord.xy).rgb.toVar();
    opts.onRemap?.(remap);
    src.assign(remap.rg);
    valid.assign(remap.b.greaterThan(0.5));
  })
  const maskUV = realCoords(src).toVar();
  const wrap = () => { maskUV.x.assign(select(u.is360, fract(maskUV.x.add(0.5)), maskUV.x)); };
  const borders = If(u.remapBorders, () => {
      // createIrregularUV stores .ba directly in raw index order with flipY=false and canonical [-180,180] lon.
      const tempV = (opts.borderFromMaskUV ? maskUV : src).toVar();
      //@ts-ignore .level exists on TextureNode
      maskUV.assign(u.remapBorderTexture.sample(tempV).level(0).ba);
  });
  // For 0–360 regular data (when remapBorders is inactive), wrap longitude by half a turn
  borders.Else(wrap);
  return { maskUV, valid };
}

export const reprojector = Fn(([texCoord, maskUV] : [any, any]) => {
  const res = reprojectCore(texCoord, {
    onRemap: remap => { texCoord.assign(vec3(remap.rg, texCoord.z)); },
  });
  maskUV.assign(res.maskUV);
  return res.valid
})

export const reprojectMask = Fn(([texCoord] : [any]) => reprojectCore(texCoord, {}).maskUV)

export const reprojectUV = Fn(([thisUV] : [any]) => reprojectCore(thisUV, { borderFromMaskUV: false }).maskUV)

export const isBorder = Fn(([thisUV] : [any])=>{
    // Takes maskUV from reprojector or ___ Coords. Assumes already been transformed
    const isBorder = bool(false).toVar();
    If(u.useBorderTexture, ()=>{
        //@ts-ignore .level does exist
        const distance =  u.borderTexture.sample(thisUV).level(0).r;
        If(distance.lessThanEqual(u.borderWidth), () => {
            isBorder.assign(bool(true));
        });
    })
    return isBorder;
})

export const maskOut = Fn(([inUV] : [any])=>{
	const remove = bool(false).toVar();
	If(u.maskValue.notEqual(0), () => {
		//@ts-ignore .level exists on TextureNode
		const mask = u.maskTexture.sample(inUV).level(0).r.toVar();
		const masked = select(u.maskValue.equal(1), mask.lessThan(0.5), mask.greaterThanEqual(0.5));
		If(masked, () => { remove.assign(bool(true)); });
	});
	return remove
})

/** True when GPU ocean basin isolation is active and the given geographic UV (0..1 lon/lat) is outside the selected basin. */
export const isOutsideBasin = Fn(([inUV] : [any]) => {
    const out = bool(false).toVar('outsideBasin');
    If(u.basinIsolate, () => {
        //@ts-ignore .level does exist
        const bCode = round(u.basinMaskTexture.sample(inUV).level(0).r.mul(255.0).div(32.0));
        If(abs(bCode.sub(float(u.selectedBasinId))).greaterThan(0.25), () => {
            out.assign(bool(true));
        });
    });
    return out;
});

// --- NANNERS ---//
export const isNaNBits = Fn(([x]: [any]) => {
  const bits = floatBitsToUint(x);
  const exponent = bits.bitAnd(uint(0x7f800000));
  const mantissa = bits.bitAnd(uint(0x007fffff));
  return exponent.equal(uint(0x7f800000)).and(mantissa.notEqual(uint(0)));
});

// NaN, or the 1.0 sentinel used for missing values in non-F16 textures
export const isNanVal = (x: any) => isNaNBits(x).or(u.useF16.not().and(x.equal(1.0)));
