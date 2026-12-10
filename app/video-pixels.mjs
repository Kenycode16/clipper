// Convert canvas RGBA to limited-range BT.709 with one chroma sample per 2 × 2 block.
export function toI420(rgba, width, height, planes) {
  const words = new DataView(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const stride = width * 4;
  const lumaSize = width * height;
  let chroma = lumaSize;
  const vOffset = lumaSize / 4;
  for (let y = 0; y < lumaSize; y += width * 2) {
    for (let x = y; x < y + width; x += 2) {
      const offset = x * 4;
      const a = words.getUint32(offset, true);
      const b = words.getUint32(offset + 4, true);
      const c = words.getUint32(offset + stride, true);
      const d = words.getUint32(offset + stride + 4, true);
      planes[x] = luma(a);
      planes[x + 1] = luma(b);
      planes[x + width] = luma(c);
      planes[x + width + 1] = luma(d);
      // Four bytes sum to at most 1020, so the red sum cannot carry into blue.
      const rb = (a & 0xff00ff) + (b & 0xff00ff) + (c & 0xff00ff) + (d & 0xff00ff);
      const r = rb & 0xffff;
      const g = ((a & 0xff00) + (b & 0xff00) + (c & 0xff00) + (d & 0xff00)) >>> 8;
      const blue = rb >>> 16;
      planes[chroma] = 128 + ((-26 * r - 87 * g + 113 * blue + 512) >> 10);
      planes[chroma + vOffset] = 128 + ((112 * r - 102 * g - 10 * blue + 512) >> 10);
      chroma++;
    }
  }
}

function luma(rgba) {
  const r = rgba & 255, g = (rgba >>> 8) & 255, b = (rgba >>> 16) & 255;
  return 16 + ((47 * r + 157 * g + 16 * b + 128) >> 8);
}
