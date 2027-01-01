import zlib from 'node:zlib';
import { lzmaDecompress, decompressZstd } from '@caixax/momtv';

export interface VmtInfo {
  baseTexture: string | null;
  isUnlit: boolean;
  isSelfIllum: boolean;
}

export interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/**
 * Parses a Source BSP Lump 40 (Pakfile) ZIP archive into a lazy entry map.
 * Supports Stored (0), Deflate (8), and Valve/Momentum Mod LZMA (14).
 */
export function parsePakfileZip(pak: Buffer): Map<string, () => Buffer> {
  const entries = new Map<string, () => Buffer>();
  if (pak.length < 22) return entries;

  const makeReader = (comp: number, dataStart: number, csz: number, usz: number) => () => {
    const slice = pak.subarray(dataStart, dataStart + csz);
    if (comp === 0) return Buffer.from(slice);
    if (comp === 8) return zlib.inflateRawSync(slice);
    if (comp === 14) {
      // ZIP LZMA format: [verLo, verHi, propSizeLo, propSizeHi, props..., lzmaStream...]
      if (slice.length < 9) throw new Error('Truncated ZIP LZMA entry');
      const propSize = slice.readUInt16LE(2);
      const props = slice.subarray(4, 4 + propSize);
      const stream = slice.subarray(4 + propSize);
      return Buffer.from(lzmaDecompress(props, stream, usz));
    }
    throw new Error(`Unsupported ZIP compression method ${comp}`);
  };

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  let eocdOff = -1;
  const searchStart = Math.max(0, pak.length - 65557);
  for (let i = pak.length - 22; i >= searchStart; i--) {
    if (pak.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }

  if (eocdOff >= 0) {
    const cdCount = pak.readUInt16LE(eocdOff + 10);
    const cdOffset = pak.readUInt32LE(eocdOff + 16);
    let p = cdOffset;
    for (let i = 0; i < cdCount && p + 46 <= pak.length; i++) {
      if (pak.readUInt32LE(p) !== 0x02014b50) break;
      const comp = pak.readUInt16LE(p + 10);
      const csz = pak.readUInt32LE(p + 20);
      const usz = pak.readUInt32LE(p + 24);
      const nlen = pak.readUInt16LE(p + 28);
      const elen = pak.readUInt16LE(p + 30);
      const clen = pak.readUInt16LE(p + 32);
      const lfhOff = pak.readUInt32LE(p + 42);
      const rawName = pak.toString('utf8', p + 46, p + 46 + nlen);
      p += 46 + nlen + elen + clen;

      if (lfhOff + 30 > pak.length || pak.readUInt32LE(lfhOff) !== 0x04034b50) continue;
      const lNlen = pak.readUInt16LE(lfhOff + 26);
      const lElen = pak.readUInt16LE(lfhOff + 28);
      const dataStart = lfhOff + 30 + lNlen + lElen;
      if (dataStart + csz > pak.length) continue;

      const norm = rawName.replace(/\\/g, '/').toLowerCase().replace(/^\/+/, '');
      entries.set(norm, makeReader(comp, dataStart, csz, usz));
    }
    if (entries.size > 0) return entries;
  }

  // Fallback: sequential local file header scan
  let p = 0;
  while (p + 30 <= pak.length && pak.readUInt32LE(p) === 0x04034b50) {
    const comp = pak.readUInt16LE(p + 8);
    const csz = pak.readUInt32LE(p + 18);
    const usz = pak.readUInt32LE(p + 22);
    const nlen = pak.readUInt16LE(p + 26);
    const elen = pak.readUInt16LE(p + 28);
    const rawName = pak.toString('utf8', p + 30, p + 30 + nlen);
    const dataStart = p + 30 + nlen + elen;
    if (dataStart + csz > pak.length) break;
    const norm = rawName.replace(/\\/g, '/').toLowerCase().replace(/^\/+/, '');
    entries.set(norm, makeReader(comp, dataStart, csz, usz));
    p = dataStart + csz;
  }

  return entries;
}

/**
 * Lightweight Source .vmt keyvalue parser for $basetexture / UnlitGeneric / $selfillum.
 */
export function parseVmt(text: string): VmtInfo {
  const cleaned = text.replace(/\/\/[^\r\n]*/g, '');
  const shaderMatch = cleaned.match(/^\s*"?([a-zA-Z0-9_]+)"?/);
  const shader = (shaderMatch?.[1] ?? '').toLowerCase();
  const isUnlit = shader === 'unlitgeneric' || shader === 'unlittwotexture';

  const baseMatch = cleaned.match(/\$basetexture\b\s*"?([^"\r\n\s}]+)"?/i);
  let baseTexture: string | null = null;
  if (baseMatch?.[1]) {
    baseTexture = baseMatch[1].replace(/\\/g, '/').toLowerCase().replace(/^\/+/, '').replace(/\.vtf$/i, '');
  }

  const selfIllumMatch = cleaned.match(/\$selfillum\b\s*"?([01])"?/i);
  const isSelfIllum = selfIllumMatch?.[1] === '1';

  return { baseTexture, isUnlit, isSelfIllum };
}

function vtfMipByteSize(w: number, h: number, format: number): number {
  const bw = Math.max(1, Math.ceil(w / 4));
  const bh = Math.max(1, Math.ceil(h / 4));
  switch (format) {
    case 0: // RGBA8888
    case 1: // ABGR8888
    case 12: // BGRA8888
    case 16: // BGRX8888
      return w * h * 4;
    case 2: // RGB888
    case 3: // BGR888
      return w * h * 3;
    case 4: // RGB565
    case 17: // BGR565
    case 19: // BGRA4444
    case 21: // BGRA5551
      return w * h * 2;
    case 5: // I8
    case 8: // A8
      return w * h;
    case 6: // IA88
      return w * h * 2;
    case 13: // DXT1
    case 20: // DXT1_ONEBITALPHA
      return bw * bh * 8;
    case 14: // DXT3
    case 15: // DXT5
      return bw * bh * 16;
    default:
      return -1;
  }
}

function decodeRgb565(c: number): [number, number, number] {
  const r = (((c >> 11) & 31) * 255 + 15) / 31;
  const g = (((c >> 5) & 63) * 255 + 31) / 63;
  const b = ((c & 31) * 255 + 15) / 31;
  return [r | 0, g | 0, b | 0];
}

function decodeDxtBlockColors(c0: number, c1: number, allowPunchAlpha: boolean): number[][] {
  const [r0, g0, b0] = decodeRgb565(c0);
  const [r1, g1, b1] = decodeRgb565(c1);
  if (c0 > c1 || !allowPunchAlpha) {
    return [
      [r0, g0, b0, 255],
      [r1, g1, b1, 255],
      [((2 * r0 + r1) / 3) | 0, ((2 * g0 + g1) / 3) | 0, ((2 * b0 + b1) / 3) | 0, 255],
      [((r0 + 2 * r1) / 3) | 0, ((g0 + 2 * g1) / 3) | 0, ((b0 + 2 * b1) / 3) | 0, 255],
    ];
  }
  return [
    [r0, g0, b0, 255],
    [r1, g1, b1, 255],
    [((r0 + r1) >> 1), ((g0 + g1) >> 1), ((b0 + b1) >> 1), 255],
    [0, 0, 0, 0],
  ];
}

function decodeDxt1(src: Buffer, w: number, h: number, oneBitAlpha: boolean): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const bw = Math.max(1, Math.ceil(w / 4));
  const bh = Math.max(1, Math.ceil(h / 4));
  let off = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + 8 > src.length) return out;
      const c0 = src.readUInt16LE(off);
      const c1 = src.readUInt16LE(off + 2);
      const bits = src.readUInt32LE(off + 4);
      off += 8;
      const pal = decodeDxtBlockColors(c0, c1, oneBitAlpha);

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= h) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= w) continue;
          const idx = (bits >>> ((py * 4 + px) * 2)) & 3;
          const col = pal[idx];
          const di = (y * w + x) * 4;
          out[di] = col[0];
          out[di + 1] = col[1];
          out[di + 2] = col[2];
          out[di + 3] = col[3];
        }
      }
    }
  }
  return out;
}

function decodeDxt3(src: Buffer, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const bw = Math.max(1, Math.ceil(w / 4));
  const bh = Math.max(1, Math.ceil(h / 4));
  let off = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + 16 > src.length) return out;
      const aLo = src.readUInt32LE(off);
      const aHi = src.readUInt32LE(off + 4);
      const c0 = src.readUInt16LE(off + 8);
      const c1 = src.readUInt16LE(off + 10);
      const bits = src.readUInt32LE(off + 12);
      off += 16;
      const pal = decodeDxtBlockColors(c0, c1, false);

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= h) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= w) continue;
          const pi = py * 4 + px;
          const cIdx = (bits >>> (pi * 2)) & 3;
          const a4 = pi < 8 ? (aLo >>> (pi * 4)) & 0xf : (aHi >>> ((pi - 8) * 4)) & 0xf;
          const col = pal[cIdx];
          const di = (y * w + x) * 4;
          out[di] = col[0];
          out[di + 1] = col[1];
          out[di + 2] = col[2];
          out[di + 3] = (a4 << 4) | a4;
        }
      }
    }
  }
  return out;
}

function decodeDxt5(src: Buffer, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const bw = Math.max(1, Math.ceil(w / 4));
  const bh = Math.max(1, Math.ceil(h / 4));
  let off = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (off + 16 > src.length) return out;
      const a0 = src[off];
      const a1 = src[off + 1];
      const aPal = [a0, a1, 0, 0, 0, 0, 0, 0];
      if (a0 > a1) {
        for (let k = 1; k <= 6; k++) aPal[k + 1] = (((7 - k) * a0 + k * a1) / 7) | 0;
      } else {
        for (let k = 1; k <= 4; k++) aPal[k + 1] = (((5 - k) * a0 + k * a1) / 5) | 0;
        aPal[6] = 0;
        aPal[7] = 255;
      }
      // 48-bit alpha index table in bytes off+2..off+7
      const ab0 = src[off + 2] | (src[off + 3] << 8) | (src[off + 4] << 16);
      const ab1 = src[off + 5] | (src[off + 6] << 8) | (src[off + 7] << 16);

      const c0 = src.readUInt16LE(off + 8);
      const c1 = src.readUInt16LE(off + 10);
      const bits = src.readUInt32LE(off + 12);
      off += 16;
      const pal = decodeDxtBlockColors(c0, c1, false);

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= h) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= w) continue;
          const pi = py * 4 + px;
          const cIdx = (bits >>> (pi * 2)) & 3;
          const aIdx = pi < 8 ? (ab0 >>> (pi * 3)) & 7 : (ab1 >>> ((pi - 8) * 3)) & 7;
          const col = pal[cIdx];
          const di = (y * w + x) * 4;
          out[di] = col[0];
          out[di + 1] = col[1];
          out[di + 2] = col[2];
          out[di + 3] = aPal[aIdx];
        }
      }
    }
  }
  return out;
}

/**
 * Decodes a Valve Texture Format (.vtf v7.0–7.6) buffer into RGBA8888 pixels.
 */
export function decodeVtfToRgba(vtf: Buffer): DecodedImage | null {
  if (vtf.length < 64 || vtf.toString('ascii', 0, 4) !== 'VTF\0') return null;

  const verMaj = vtf.readUInt32LE(4);
  const verMin = vtf.readUInt32LE(8);
  const headerSize = vtf.readUInt32LE(12);
  const width = vtf.readUInt16LE(16);
  const height = vtf.readUInt16LE(18);
  const flags = vtf.readUInt32LE(20);
  const frames = Math.max(1, vtf.readUInt16LE(24));
  const highResFormat = vtf.readInt32LE(52);
  const mipmapCount = Math.max(1, vtf.readUInt8(56));
  const lowResFormat = vtf.readInt32LE(57);
  const lowResW = vtf.readUInt8(61);
  const lowResH = vtf.readUInt8(62);
  const depth = verMaj > 7 || verMin >= 2 ? Math.max(1, vtf.readUInt16LE(63)) : 1;

  if (width === 0 || height === 0 || width > 4096 || height > 4096) return null;
  // Skip cubemaps (TEXTUREFLAGS_ENVMAP = 0x4000)
  if ((flags & 0x4000) !== 0) return null;

  let highResOffset = -1;
  let axcOffset = -1;
  if (verMaj > 7 || verMin >= 3) {
    const numResources = vtf.readUInt32LE(68);
    for (let i = 0; i < numResources; i++) {
      const ro = 80 + i * 8;
      if (ro + 8 > vtf.length) break;
      const tag0 = vtf[ro], tag1 = vtf[ro + 1], tag2 = vtf[ro + 2];
      const resOff = vtf.readUInt32LE(ro + 4);
      if (tag0 === 0x30 && tag1 === 0x00 && tag2 === 0x00) {
        highResOffset = resOff;
      } else if (tag0 === 0x41 && tag1 === 0x58 && tag2 === 0x43) {
        // Strata Source / Momentum Mod VTF v7.6 AXC (Zstd compressed mipmaps)
        axcOffset = resOff;
      }
    }
  }

  if (highResOffset < 0) {
    let lowResBytes = 0;
    if (lowResFormat >= 0 && lowResW > 0 && lowResH > 0) {
      const s = vtfMipByteSize(lowResW, lowResH, lowResFormat);
      if (s > 0) lowResBytes = s;
    }
    highResOffset = headerSize + lowResBytes;
  }

  // Pick mip level (cap at 1024px to keep Blender textures fast & crisp)
  let targetMip = 0;
  while (targetMip + 1 < mipmapCount && (width >> targetMip) > 1024 && (height >> targetMip) > 1024) {
    targetMip++;
  }

  const tw = Math.max(1, width >> targetMip);
  const th = Math.max(1, height >> targetMip);
  const mipBytes = vtfMipByteSize(tw, th, highResFormat);
  if (mipBytes <= 0) return null;

  let src: Buffer;
  // Check for Strata Source VTF v7.6 AXC Zstd-compressed mipmaps
  if (axcOffset >= 0 && axcOffset + 8 <= vtf.length) {
    const axcSize = vtf.readUInt32LE(axcOffset);
    const numEntries = Math.floor((axcSize - 4) / 4);
    const mipSizesOffset = axcOffset + 8;
    const targetIdxFromSmallest = (mipmapCount - 1) - targetMip;
    if (numEntries >= mipmapCount && mipSizesOffset + numEntries * 4 <= vtf.length) {
      let off = highResOffset;
      for (let m = 0; m < targetIdxFromSmallest; m++) {
        off += vtf.readUInt32LE(mipSizesOffset + m * 4);
      }
      const compLen = vtf.readUInt32LE(mipSizesOffset + targetIdxFromSmallest * 4);
      if (compLen <= 0 || off + compLen > vtf.length) return null;
      const chunk = vtf.subarray(off, off + compLen);
      if (compLen >= 4 && chunk[0] === 0x28 && chunk[1] === 0xb5 && chunk[2] === 0x2f && chunk[3] === 0xfd) {
        src = Buffer.from(decompressZstd(chunk, mipBytes));
      } else {
        src = chunk;
      }
    } else {
      return null;
    }
  } else {
    // Standard VTF stores uncompressed mipmaps from smallest (mipmapCount - 1) to largest (0)
    let off = highResOffset;
    for (let m = mipmapCount - 1; m > targetMip; m--) {
      const mw = Math.max(1, width >> m);
      const mh = Math.max(1, height >> m);
      const md = Math.max(1, depth >> m);
      const mBytes = vtfMipByteSize(mw, mh, highResFormat);
      if (mBytes < 0) return null;
      off += mBytes * frames * md;
    }
    if (off + mipBytes > vtf.length) return null;
    src = vtf.subarray(off, off + mipBytes);
  }
  if (src.length < mipBytes) return null;
  let rgba: Uint8Array;

  switch (highResFormat) {
    case 0: // RGBA8888
      rgba = new Uint8Array(src);
      break;
    case 1: { // ABGR8888
      rgba = new Uint8Array(tw * th * 4);
      for (let i = 0; i < tw * th * 4; i += 4) {
        rgba[i] = src[i + 3];
        rgba[i + 1] = src[i + 2];
        rgba[i + 2] = src[i + 1];
        rgba[i + 3] = src[i];
      }
      break;
    }
    case 2: { // RGB888
      rgba = new Uint8Array(tw * th * 4);
      for (let p = 0, s = 0; p < tw * th * 4; p += 4, s += 3) {
        rgba[p] = src[s];
        rgba[p + 1] = src[s + 1];
        rgba[p + 2] = src[s + 2];
        rgba[p + 3] = 255;
      }
      break;
    }
    case 3: { // BGR888
      rgba = new Uint8Array(tw * th * 4);
      for (let p = 0, s = 0; p < tw * th * 4; p += 4, s += 3) {
        rgba[p] = src[s + 2];
        rgba[p + 1] = src[s + 1];
        rgba[p + 2] = src[s];
        rgba[p + 3] = 255;
      }
      break;
    }
    case 12: // BGRA8888
    case 16: { // BGRX8888
      rgba = new Uint8Array(tw * th * 4);
      const forceOpaque = highResFormat === 16;
      for (let i = 0; i < tw * th * 4; i += 4) {
        rgba[i] = src[i + 2];
        rgba[i + 1] = src[i + 1];
        rgba[i + 2] = src[i];
        rgba[i + 3] = forceOpaque ? 255 : src[i + 3];
      }
      break;
    }
    case 13: // DXT1
      rgba = decodeDxt1(src, tw, th, false);
      break;
    case 20: // DXT1_ONEBITALPHA
      rgba = decodeDxt1(src, tw, th, true);
      break;
    case 14: // DXT3
      rgba = decodeDxt3(src, tw, th);
      break;
    case 15: // DXT5
      rgba = decodeDxt5(src, tw, th);
      break;
    default:
      return null;
  }

  return { width: tw, height: th, rgba };
}

// Precomputed CRC32 table for PNG encoding
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const body = Buffer.concat([tag, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * Zero-dependency RGBA8888 -> PNG encoder using Node's native zlib.
 */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}
