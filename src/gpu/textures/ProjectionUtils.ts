import * as THREE from 'three'

export function sampleCRS(tex: THREE.DataTexture, u: number, v: number): [THREE.Vector2, boolean] {
    // Linearly interpolates a remap UV texture with texel-center alignment and antimeridian seam guard
    const { data, width, height } = tex.image;
    if (!data || !width || !height) return [new THREE.Vector2(u, v), true];

    const maxX = width - 1;
    const maxY = height - 1;

    // Texel i center is at (i + 0.5) / width
    const facX = u * width - 0.5;
    const facY = v * height - 0.5;

    const x0 = Math.floor(facX);
    const y0 = Math.floor(facY);

    // Interpolation weights [0-1]
    const wx = facX - x0;
    const wy = facY - y0;

    // Clamp each corner to the texture bounds
    const cx0 = x0 < 0 ? 0 : x0 > maxX ? maxX : x0;
    const x1 = x0 + 1;
    const cx1 = x1 < 0 ? 0 : x1 > maxX ? maxX : x1;
    const cy0 = y0 < 0 ? 0 : y0 > maxY ? maxY : y0;
    const y1 = y0 + 1;
    const cy1 = y1 < 0 ? 0 : y1 > maxY ? maxY : y1;

    const fromHalf = THREE.DataUtils.fromHalfFloat;

    const row0 = cy0 * width;
    const row1 = cy1 * width;
    const idx00 = (row0 + cx0) * 4;
    const idx10 = (row0 + cx1) * 4;
    const idx01 = (row1 + cx0) * 4;
    const idx11 = (row1 + cx1) * 4;

    const u00 = fromHalf(data[idx00]);
    const v00 = fromHalf(data[idx00 + 1]);
    const val00 = fromHalf(data[idx00 + 2]);

    const u10 = fromHalf(data[idx10]);
    const v10 = fromHalf(data[idx10 + 1]);
    const val10 = fromHalf(data[idx10 + 2]);

    const u01 = fromHalf(data[idx01]);
    const v01 = fromHalf(data[idx01 + 1]);
    const val01 = fromHalf(data[idx01 + 2]);

    const u11 = fromHalf(data[idx11]);
    const v11 = fromHalf(data[idx11 + 1]);
    const val11 = fromHalf(data[idx11 + 2]);

    const allValid = val00 > 0 && val10 > 0 && val01 > 0 && val11 > 0;
    // Guard against UV seam wrap jumps (e.g. u=0.999 -> u=0.001 across 180°/0° on Pacific-centered FlatMap)
    // where bilinear interpolation would synthesize u≈0.5 (opposite hemisphere!).
    const hasSeamJump =
        Math.abs(u10 - u00) > 0.4 ||
        Math.abs(u01 - u00) > 0.4 ||
        Math.abs(u11 - u00) > 0.4 ||
        Math.abs(u11 - u10) > 0.4 ||
        Math.abs(u11 - u01) > 0.4 ||
        Math.abs(v10 - v00) > 0.4 ||
        Math.abs(v01 - v00) > 0.4 ||
        Math.abs(v11 - v00) > 0.4;

    if (hasSeamJump || !allValid) {
        const nxRaw = Math.floor(u * width);
        const nyRaw = Math.floor(v * height);
        const nx = nxRaw < 0 ? 0 : nxRaw > maxX ? maxX : nxRaw;
        const ny = nyRaw < 0 ? 0 : nyRaw > maxY ? maxY : nyRaw;
        const nIdx = (ny * width + nx) * 4;
        return [
            new THREE.Vector2(fromHalf(data[nIdx]), fromHalf(data[nIdx + 1])),
            fromHalf(data[nIdx + 2]) > 0,
        ];
    }

    const uTop = u00 + (u10 - u00) * wx;
    const uBot = u01 + (u11 - u01) * wx;
    const newU = uTop + (uBot - uTop) * wy;

    const vTop = v00 + (v10 - v00) * wx;
    const vBot = v01 + (v11 - v01) * wx;
    const newV = vTop + (vBot - vTop) * wy;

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