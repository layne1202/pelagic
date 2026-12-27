import { abs, Discard, Fn, If, positionGeometry, uniform, vec2, vec4 } from 'three/tsl'
import * as THREE from 'three/webgpu'
import * as u from './utils/uniforms'

const clipOutOfDomain = (clipToPlane: boolean) => {
    if (clipToPlane) {
        const outOfPlane = abs(positionGeometry.x).greaterThan(1.0015)
            .or(abs(positionGeometry.y).greaterThan(0.5015));
        If(outOfPlane, () => {
            Discard();
        });
    }
    const p = positionGeometry.xy.mul(vec2(1, u.borderYScale));
    const outOfBounds = p.x.greaterThan(u.flatBounds.x.negate())
        .or(p.x.lessThan(u.flatBounds.y.negate()))
        .or(p.y.lessThan(u.borderVertBounds.x))
        .or(p.y.greaterThan(u.borderVertBounds.y));
    If(u.trim.and(outOfBounds), () => {
        Discard();
    });
}

const colorShader = (fixedColor?: THREE.Color, clipToPlane = false) => Fn(() => {
    clipOutOfDomain(clipToPlane);
    return vec4(fixedColor ? uniform(fixedColor) : u.borderColor, 1);
})

export function createBorderMaterial(colorHex?: string, clipToPlane = false) {
    const material = new THREE.NodeMaterial()
    const fixedColor = colorHex ? new THREE.Color(colorHex).convertLinearToSRGB() : undefined;
    material.colorNode = colorShader(fixedColor, clipToPlane)();
    return material
}

const lakeFillShader = (fillColor: THREE.Color, opacity: number, clipToPlane: boolean) => Fn(() => {
    clipOutOfDomain(clipToPlane);
    return vec4(uniform(fillColor), opacity);
})

/** Clipped vector lake polygon material so regional datasets never spill lakes outside the map bounds. */
export function createLakeFillMaterial(clipToPlane = false, colorHex = '#6bb0d6', opacity = 0.88) {
    const material = new THREE.NodeMaterial()
    material.transparent = true;
    material.side = THREE.DoubleSide;
    material.depthWrite = false;
    const fillColor = new THREE.Color(colorHex).convertLinearToSRGB();
    material.colorNode = lakeFillShader(fillColor, opacity, clipToPlane)();
    return material
}
