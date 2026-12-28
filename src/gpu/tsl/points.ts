import {
    abs, clamp, float, Fn, fract, If, instanceIndex, int,
    ivec3, max, min, select, texture, uint,
    userData, varying, vec2, vec3, vec4
} from 'three/tsl';
import * as THREE from 'three/webgpu';
import * as h from './utils/commonHelpers';
import * as u from './utils/uniforms';

const GLOBAL_SCALE = 1 / 500;

export function createPointMaterial(bivariate: boolean) {
    const depth = uint(u.pointShape.x);
    const height = uint(u.pointShape.y);
    const width = uint(u.pointShape.z).toVar();
    const aspect = height.toFloat().div(max(width.toFloat(), float(1.0)));
    const timeAspect = depth.toFloat().div(max(width.toFloat(), float(1.0)));
    const offset = userData('offset', 'int');
    const globalIndex = instanceIndex.add(offset);
    const voxel = ivec3(
        int(globalIndex.mod(width)),
        int(globalIndex.div(width).mod(height)),
        int(globalIndex.div(height.mul(width)))
    ).toVar();
    const normCoord = Fn(() => {
        const denomX = float(max(width.sub(1), uint(1)));
        const denomY = float(max(height.sub(1), uint(1)));
        const denomZ = float(max(depth.sub(1), uint(1)));
        const nx = float(voxel.x).div(denomX);
        const ny = float(voxel.y).div(denomY);
        // Prevent divide-by-zero when depth === 1 (2D slice sits centered at z = 0.5)
        const nz = select(depth.lessThanEqual(uint(1)), float(0.5), float(voxel.z).div(denomZ));
        return vec3(nx, ny, nz);
    })().toVar();
    const projected = Fn(() => {
        const xy = normCoord.xy.toVar();
        const valid = float(1.0).toVar();
        If(u.reproject, () => {
            const remapped = texture(u.remapTexture, normCoord.xy).rgb.toVar();
            xy.assign(remapped.rg);
            valid.assign(select(remapped.b.greaterThan(0.5), float(1.0), float(0.0)));
        }).Else(() => {
            // Single volumeLonShift on global grids (no realCoords corner collapse & no 0..360 double shift)
            If(u.volumeLonShift.greaterThan(0.0), () => {
                xy.x.assign(fract(xy.x.sub(u.volumeLonShift)));
            });
        });
        const zFlipped = select(u.flipDepthZ, float(1.0).sub(normCoord.z), normCoord.z);
        const zOut = select(u.animateProg.notEqual(0.0), fract(zFlipped.sub(u.animateProg)), zFlipped);
        return vec4(xy.x, xy.y, zOut, valid);
    })().toVar();
    const texCoord = projected.xyz;
    const validProj = projected.w.greaterThan(0.5);
    const positon = Fn(() => {
        const px = texCoord.x.sub(0.5).mul(2);
        const py = texCoord.y.sub(0.5).mul(2).mul(aspect);
        const pz = texCoord.z.sub(0.5).mul(2).mul(timeAspect);
        const scale = width.toFloat().mul(GLOBAL_SCALE);
        return vec3(px, py, pz).mul(scale);
    })();
    const texel = Fn(() => {
        const depths = ivec3(u.textureDepths);
        const chunkSize = max(ivec3(u.pointShape.zyx).div(depths), ivec3(1));
        const chunkIdx = min(voxel.div(chunkSize), depths.sub(1));
        const localCoord = voxel.sub(chunkIdx.mul(chunkSize));
        const textureIdx = chunkIdx.z.mul(depths.y.mul(depths.x)).add(chunkIdx.y.mul(depths.x)).add(chunkIdx.x);
        return h.loadMap(localCoord, textureIdx);
    })().toVar();

    const rawValue = (bivariate ? select(u.bivariateSelection.equal(0), texel.r, texel.g) : texel.r).toVar();
    const isNaN = (bivariate
        ? h.isNanVal(texel.r).or(h.isNanVal(texel.g))
        : h.isNanVal(rawValue).or(abs(rawValue.sub(u.fillValue)).lessThan(0.005))
    ).toVar();
    const biValues = varying(texel.rg);
    const rawNorm = (bivariate ? rawValue : h.rescaler(rawValue)).toVar('rawNorm');
    // Separate raw value cropping (u.threshold on pre-stretch rawNorm) from colorbar stretching/saturation
    const d = (bivariate
        ? rawValue
        : clamp(rawNorm.mul(u.cScale).add(u.cOffset), 0.0, 0.995)
    ).toVar('stretchedVal');
    const spriteValue = varying(d);
    const spriteCoord = texCoord.mul(2).sub(1); // [-1, 1] to match raw x/y/zRange
    const pointColor = Fn(() => {
        const color = vec3(0).toVar();
        If(u.bivariate, () => {
            const flipOrder = u.bivariateSelection.notEqual(0);
            color.assign(select(flipOrder, h.colorMixer(biValues.y, biValues.x), h.colorMixer(biValues.x, biValues.y)));
        }).Else(() => {
            color.assign(u.cmap.sample(vec2(spriteValue, 0.5)).rgb);
        });
        return color;
    })();

    const pointScaler = Fn(() => {
        const pointScale = u.pointSize.toVar();
        const p = spriteCoord;
        const multiplier = float(0.01);
        pointScale.mulAssign(multiplier);
        If(u.scaleByVal, () => {
            const strength = d.pow(u.scaleIntensity);
            pointScale.mulAssign(strength);
        });
        const pointMaskUV = h.reprojectMask(normCoord.xy);
        const masked = h.maskOut(pointMaskUV).or(h.isOutsideBasin(pointMaskUV));
        const clippedByValue = u.threshold.y.lessThan(1.0).and(rawNorm.greaterThan(u.threshold.y))
            .or(u.threshold.x.greaterThan(0.0).and(rawNorm.lessThan(u.threshold.x)));
        const outOfBounds = p.x.greaterThan(u.flatBounds.x.negate())
            .or(p.x.lessThan(u.flatBounds.y.negate()))
            .or(p.z.negate().greaterThan(u.flatBounds.z.negate()))
            .or(p.z.negate().lessThan(u.flatBounds.w.negate()))
            .or(p.y.lessThan(u.vertBounds.x))
            .or(p.y.greaterThan(u.vertBounds.y))
            .or(clippedByValue)
            .or(validProj.not())
            .or(masked)
            .or(isNaN);
        If(outOfBounds, () => {
            pointScale.assign(0);
        });
        return vec2(pointScale);
    });
    const material = new THREE.SpriteNodeMaterial();
    material.positionNode = positon.mul(vec3(1, 1, u.timeScale));
    material.scaleNode = pointScaler();
    material.colorNode = vec4(pointColor, 1);

    return material;
}
