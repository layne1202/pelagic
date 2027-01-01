import { clamp, float, Fn, instanceIndex, mix, varying, vec2, vec4 } from 'three/tsl';
import * as h from './commonHelpers';
import * as u from './uniforms';

// Center UV of this instance's cell in the displacement grid
export const instanceUV = Fn(() => {
    const resolution = u.displacementResolution;
    const px = instanceIndex.mod(resolution.x);
    const py = instanceIndex.div(resolution.x).mod(resolution.y);
    return vec2(
        px.toFloat().add(0.5),
        py.toFloat().add(0.5)
    ).div(resolution)
})

// Vertex-stage sample for a block. Returns both pre-stretch `rawNorm` (for consistent valueRange clipping)
// and colorbar-stretched `strength` (for colormap lookup), preventing double-clipping when Fit Colorbar is active.
export const sampleBlockStrength = (localCoord: any, textureIdx: any) => {
    if (u.bivariate.value){
        const raw = h.sample2(localCoord, textureIdx);
        const rawStrength = mix(raw.r, raw.g, u.bivariateSelection); // For some reason select and Ifs don't work as expected on vertex/varying. Mix works though
        return {
            isNan: h.isNanVal(raw.r).or(h.isNanVal(raw.g)),
            rawNorm: rawStrength,
            strength: rawStrength,
            colorIn: varying(raw, 'vBivar'),
        };
    }
    const rawNorm = h.rescaler(h.sample1(localCoord, textureIdx).toVar()).toVar();
    const strength = clamp(rawNorm.mul(u.cScale).add(u.cOffset), 0.0, 0.995);
    return {
        isNan: h.isNanVal(rawNorm),
        rawNorm,
        strength,
        colorIn: vec2(varying(strength, 'vStrength'), float(0)),
    };
}

export const instanceColor = Fn(([strengths] : [any])=>{
   if (u.bivariate.value){
        const biCol = h.colorMixer( strengths.x, strengths.y ).toVar();
        return vec4(biCol.rgb, 1)
    } else{
        const color = u.cmap.sample(vec2(strengths.x, 0.5))
        return vec4(color.rgb, 1)
    }
})
