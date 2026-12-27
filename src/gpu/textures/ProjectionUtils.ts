import * as THREE from 'three'

export function sampleCRS(tex: THREE.DataTexture, u: number, v: number): [THREE.Vector2, boolean] {
    // Linearly interpolates a remap UV texture with texel-center alignment and antimeridian seam guard
    const { data, width, height } = tex.image;
    if (!data || !width || !height) return [new THREE.Vector2(u, v), true];

    // Texel i center is at (i + 0.5) / width
    const facX = u * width - 0.5;
    const facY = v * height - 0.5;

    const x0 = Math.floor(facX);
    const y0 = Math.floor(facY);
    const x1 = x0 + 1;
    const y1 = y0 + 1;

    // Interpolation weights [0-1]
    const wx = facX - x0;
    const wy = facY - y0;

    // Clamp each corner to the texture bounds
    const clampX = (x: number) => Math.min(Math.max(x, 0), width - 1);
    const clampY = (y: number) => Math.min(Math.max(y, 0), height - 1);

    const cx0 = clampX(x0);
    const cx1 = clampX(x1);
    const cy0 = clampY(y0);
    const cy1 = clampY(y1);

    const getValues = (x: number, y: number) => {
        const idx = (y * width + x) * 4;
        return {
            u: THREE.DataUtils.fromHalfFloat(data[idx]),
            v: THREE.DataUtils.fromHalfFloat(data[idx + 1]),
            valid: THREE.DataUtils.fromHalfFloat(data[idx + 2]),
        };
    };

    const t00 = getValues(cx0, cy0);
    const t10 = getValues(cx1, cy0);
    const t01 = getValues(cx0, cy1);
    const t11 = getValues(cx1, cy1);

    const allValid = t00.valid > 0 && t10.valid > 0 && t01.valid > 0 && t11.valid > 0;
    // Guard against UV seam wrap jumps (e.g. u=0.999 -> u=0.001 across 180°/0° on Pacific-centered FlatMap)
    // where bilinear interpolation would synthesize u≈0.5 (opposite hemisphere!).
    const hasSeamJump =
        Math.abs(t10.u - t00.u) > 0.4 ||
        Math.abs(t01.u - t00.u) > 0.4 ||
        Math.abs(t11.u - t00.u) > 0.4 ||
        Math.abs(t11.u - t10.u) > 0.4 ||
        Math.abs(t11.u - t01.u) > 0.4 ||
        Math.abs(t10.v - t00.v) > 0.4 ||
        Math.abs(t01.v - t00.v) > 0.4 ||
        Math.abs(t11.v - t00.v) > 0.4;

    if (hasSeamJump || !allValid) {
        const nearest = getValues(clampX(Math.floor(u * width)), clampY(Math.floor(v * height)));
        return [new THREE.Vector2(nearest.u, nearest.v), nearest.valid > 0];
    }

    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

    const newU = lerp(lerp(t00.u, t10.u, wx), lerp(t01.u, t11.u, wx), wy);
    const newV = lerp(lerp(t00.v, t10.v, wx), lerp(t01.v, t11.v, wx), wy);

    return [new THREE.Vector2(newU, newV), true];
}

export function getCRSStrip(tex: THREE.DataTexture, fac: number, row: boolean): [number, number][] {
    const { data, width, height } = tex.image;
    if (!data || !width || !height) return [];
    const stripLength = row ? width : height;
    const fixedDim = row ? height : width;

    const facIdx = Math.max(0, Math.min(Math.floor(fixedDim * fac), fixedDim - 1));
    const initialOffset = row ? facIdx * width : facIdx;
    const offset = row ? 1 : width;
    const uvs: [number, number][] = []
    for (let i = 0; i < stripLength; i++){
        const idx = (initialOffset + offset * i) * 4; // RGBA
        const u = THREE.DataUtils.fromHalfFloat(data[idx]);
        const v = THREE.DataUtils.fromHalfFloat(data[idx + 1]);
        const valid = THREE.DataUtils.fromHalfFloat(data[idx + 2]);
        if (valid > 0) uvs.push([u,v]);
        else uvs.push([-1, -1]);
    }
    return uvs
}