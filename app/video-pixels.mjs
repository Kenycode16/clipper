// Convert canvas RGBA to limited-range BT.709 with one chroma sample per 2 × 2 block.
export function toI420(rgba, width, height, planes) {
  const stride = width * 4;
  const lumaSize = width * height;
  let chroma = lumaSize;
  const vOffset = lumaSize / 4;
  for (let y = 0; y < lumaSize; y += width * 2) {
    for (let x = y; x < y + width; x += 2) {
      const a = x * 4;
      const b = a + stride;
      const r0 = rgba[a], g0 = rgba[a + 1], b0 = rgba[a + 2];
      const r1 = rgba[a + 4], g1 = rgba[a + 5], b1 = rgba[a + 6];
      const r2 = rgba[b], g2 = rgba[b + 1], b2 = rgba[b + 2];
      const r3 = rgba[b + 4], g3 = rgba[b + 5], b3 = rgba[b + 6];
      planes[x] = luma(r0, g0, b0);
      planes[x + 1] = luma(r1, g1, b1);
      planes[x + width] = luma(r2, g2, b2);
      planes[x + width + 1] = luma(r3, g3, b3);
      const r = r0 + r1 + r2 + r3, g = g0 + g1 + g2 + g3, blue = b0 + b1 + b2 + b3;
      planes[chroma] = 128 + ((-26 * r - 87 * g + 113 * blue + 512) >> 10);
      planes[chroma + vOffset] = 128 + ((112 * r - 102 * g - 10 * blue + 512) >> 10);
      chroma++;
    }
  }
}

function luma(r, g, b) {
  return 16 + ((47 * r + 157 * g + 16 * b + 128) >> 8);
}
