import fs from 'node:fs/promises';
import path from 'node:path';
import { lzmaDecompress, decompressZstd } from '@caixax/momtv';
import { decodeVtfToRgba, encodePng, parsePakfileZip, parseVmt } from './vtf.js';
import { getMountedSourceVpks } from './vpk.js';

const LUMP_ENTITIES = 0;
const LUMP_TEXDATA = 2;
const LUMP_VERTEXES = 3;
const LUMP_TEXINFO = 6;
const LUMP_FACES = 7;
const LUMP_EDGES = 12;
const LUMP_SURFEDGES = 13;
const LUMP_MODELS = 14;
const LUMP_DISPINFO = 26;
const LUMP_DISP_VERTS = 33;
const LUMP_PAKFILE = 40;
const LUMP_TEXDATA_STRING_DATA = 43;
const LUMP_TEXDATA_STRING_TABLE = 44;
const LUMP_FACES_HDR = 58;

// Source engine surface flags to skip (sky2d=0x2, sky=0x4, nodraw=0x80, hint=0x100, skip=0x200)
// Note: 0x400 is SURF_NOLIGHT (used by neons/unlit walls) -- do NOT skip it!
const SKIP_SURF_FLAGS = 0x0002 | 0x0004 | 0x0080 | 0x0100 | 0x0200;

const SKIP_TEX_SUBSTRINGS = [
  'tools/toolsnodraw',
  'tools/toolsclip',
  'tools/toolsplayerclip',
  'tools/toolsskybox',
  'tools/toolstrigger',
  'tools/toolsinvisible',
  'tools/toolshint',
  'tools/toolsskip',
  'tools/toolsareaportal',
  'tools/toolsoccluder',
  'tools/toolsblockbullets',
  'tools/toolsblocklight',
  'tools/toolsskyfog',
];

export interface BspMaterialEntry {
  name: string;
  rgb: [number, number, number];
  width: number;
  height: number;
  textureFile?: string;
  isUnlit?: boolean;
  isSelfIllum?: boolean;
}

export interface MapGeometryManifest {
  binaryFile: string;
  vertexCount: number;
  triangleCount: number;
  vertexOffset: number;
  indexOffset: number;
  uvOffset: number;
  matIndexOffset: number;
  materials: BspMaterialEntry[];
}

const INVISIBLE_BRUSH_PREFIXES = [
  'trigger_',
  'zone_',
  'func_clip',
  'func_playerclip',
  'func_areaportal',
  'func_occluder',
  'func_viscluster',
  'func_dust',
  'func_smoke',
  'func_precipitation',
  'func_nobuild',
  'func_respawnroom',
  'func_buyzone',
  'func_bomb_target',
  'func_hostage_rescue',
  'func_nav_',
  'func_ladder',
  'env_',
  'fog_',
];

function isVisibleBrushClass(cls: string): boolean {
  if (!cls) return false;
  return !INVISIBLE_BRUSH_PREFIXES.some((p) => cls.startsWith(p));
}

interface BrushModelInstance {
  modelIdx: number;
  origin: [number, number, number];
}

function parseVisibleBrushEntities(entText: string, numModels: number): BrushModelInstance[] {
  const out: BrushModelInstance[] = [];
  const blocks = entText.match(/\{[^}]*\}/g);
  if (!blocks) return out;
  for (const blk of blocks) {
    const modelMatch = blk.match(/"model"\s+"\*(\d+)"/i);
    if (!modelMatch) continue;
    const modelIdx = Number(modelMatch[1]);
    if (modelIdx <= 0 || modelIdx >= numModels) continue;

    const clsMatch = blk.match(/"classname"\s+"([^"]+)"/i);
    const cls = (clsMatch?.[1] ?? '').toLowerCase();
    if (!isVisibleBrushClass(cls)) continue;

    let ox = 0, oy = 0, oz = 0;
    const origMatch = blk.match(/"origin"\s+"([^"]+)"/i);
    if (origMatch) {
      const parts = origMatch[1].trim().split(/\s+/).map(Number);
      if (parts.length >= 3 && parts.every(Number.isFinite)) {
        ox = parts[0]; oy = parts[1]; oz = parts[2];
      }
    }
    out.push({ modelIdx, origin: [ox, oy, oz] });
  }
  return out;
}
interface LumpData {
  version: number;
  data: Buffer;
}

function readLump(buf: Buffer, idx: number): LumpData {
  const off = 8 + idx * 16;
  const fileofs = buf.readInt32LE(off);
  const filelen = buf.readInt32LE(off + 4);
  const version = buf.readInt32LE(off + 8);
  const fourCC = buf.readInt32LE(off + 12);

  if (filelen <= 0 || fileofs <= 0 || fileofs + filelen > buf.length) {
    return { version, data: Buffer.alloc(0) };
  }

  const raw = buf.subarray(fileofs, fileofs + filelen);

  if (filelen >= 17 && raw.toString('ascii', 0, 4) === 'LZMA') {
    const actualSize = raw.readUInt32LE(4);
    const lzmaSize = raw.readUInt32LE(8);
    const props = raw.subarray(12, 17);
    const src = raw.subarray(17, 17 + lzmaSize);
    return { version, data: Buffer.from(lzmaDecompress(props, src, actualSize)) };
  }

  if (filelen >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd) {
    return { version, data: Buffer.from(decompressZstd(raw, fourCC || undefined)) };
  }

  return { version, data: raw };
}

function readCString(buf: Buffer, start: number): string {
  if (start < 0 || start >= buf.length) return '';
  let end = buf.indexOf(0, start);
  if (end === -1) end = buf.length;
  return buf.toString('utf8', start, end);
}

/**
 * Extracts world geometry, per-face material indices, true Source UVs, and material
 * definitions directly from a Source / Strata Source (.bsp) into `map_geom.bin`.
 */
export async function exportBspGeometry(
  bspPath: string,
  outDir: string,
  scale: number
): Promise<MapGeometryManifest> {
  const buf = await fs.readFile(bspPath);
  if (buf.length < 1036 || buf.toString('ascii', 0, 4) !== 'VBSP') {
    throw new Error(`Not a valid VBSP file: ${bspPath}`);
  }

  const bspVersion = buf.readInt32LE(4);
  const entLump = readLump(buf, LUMP_ENTITIES);
  const vertsLump = readLump(buf, LUMP_VERTEXES);
  const edgesLump = readLump(buf, LUMP_EDGES);
  const surfEdgesLump = readLump(buf, LUMP_SURFEDGES);
  const modelsLump = readLump(buf, LUMP_MODELS);
  const texInfoLump = readLump(buf, LUMP_TEXINFO);
  const texDataLump = readLump(buf, LUMP_TEXDATA);
  const strDataLump = readLump(buf, LUMP_TEXDATA_STRING_DATA);
  const strTableLump = readLump(buf, LUMP_TEXDATA_STRING_TABLE);
  const dispInfoLump = readLump(buf, LUMP_DISPINFO);
  const dispVertsLump = readLump(buf, LUMP_DISP_VERTS);
  const numDispInfos = Math.floor(dispInfoLump.data.length / 176);
  const numDispVerts = Math.floor(dispVertsLump.data.length / 20);

  let facesLump = readLump(buf, LUMP_FACES);
  if (facesLump.data.length === 0) {
    facesLump = readLump(buf, LUMP_FACES_HDR);
  }

  const numVerts = Math.floor(vertsLump.data.length / 12);
  const numSurfEdges = Math.floor(surfEdgesLump.data.length / 4);
  const numTexInfo = Math.floor(texInfoLump.data.length / 72);
  const numTexData = Math.floor(texDataLump.data.length / 32);
  const numStrTable = Math.floor(strTableLump.data.length / 4);

  const edges32 = edgesLump.version >= 1 || bspVersion >= 25;
  const edgeStride = edges32 ? 8 : 4;
  const numEdges = Math.floor(edgesLump.data.length / edgeStride);

  const facesV2 = facesLump.version >= 2 || bspVersion >= 25;
  const faceStride = facesV2 ? 72 : 56;
  const numFaces = Math.floor(facesLump.data.length / faceStride);

  // Parse texdata catalog (material names, true RGB reflectivity, and texture dimensions)
  const texDataCatalog: BspMaterialEntry[] = [];
  for (let i = 0; i < numTexData; i++) {
    const o = i * 32;
    const r = Math.max(0, Math.min(1, texDataLump.data.readFloatLE(o)));
    const g = Math.max(0, Math.min(1, texDataLump.data.readFloatLE(o + 4)));
    const b = Math.max(0, Math.min(1, texDataLump.data.readFloatLE(o + 8)));
    const sid = texDataLump.data.readInt32LE(o + 12);
    const w = Math.max(1, texDataLump.data.readInt32LE(o + 16));
    const h = Math.max(1, texDataLump.data.readInt32LE(o + 20));
    let name = `mat_${i}`;
    if (sid >= 0 && sid < numStrTable) {
      const sOff = strTableLump.data.readInt32LE(sid * 4);
      const parsed = readCString(strDataLump.data, sOff);
      if (parsed) name = parsed;
    }
    texDataCatalog.push({
      name,
      rgb: [Math.round(r * 1000) / 1000, Math.round(g * 1000) / 1000, Math.round(b * 1000) / 1000],
      width: w,
      height: h,
    });
  }

  // Precompute which texinfo entries are invisible tool brushes
  const skipTexInfo = new Uint8Array(numTexInfo);
  for (let i = 0; i < numTexInfo; i++) {
    const base = i * 72;
    const flags = texInfoLump.data.readInt32LE(base + 64);
    const texdataIdx = texInfoLump.data.readInt32LE(base + 68);
    if ((flags & SKIP_SURF_FLAGS) !== 0) {
      skipTexInfo[i] = 1;
      continue;
    }
    if (texdataIdx >= 0 && texdataIdx < texDataCatalog.length) {
      const lower = texDataCatalog[texdataIdx].name.toLowerCase();
      if (SKIP_TEX_SUBSTRINGS.some((s) => lower.includes(s))) {
        skipTexInfo[i] = 1;
      }
    }
  }

  const numModels = Math.floor(modelsLump.data.length / 48);
  const modelInstances: BrushModelInstance[] = [{ modelIdx: 0, origin: [0, 0, 0] }];
  if (entLump.data.length > 0 && numModels > 1) {
    modelInstances.push(...parseVisibleBrushEntities(entLump.data.toString('utf8'), numModels));
  }

  // Keep raw Hammer positions for exact UV projection, and scaled positions for Blender.
  // Brush entities (models[1..N]) with non-zero origins append translated vertices.
  const outPositions: number[] = new Array<number>(numVerts * 3);
  const rawPos = new Float32Array(numVerts * 3);
  for (let i = 0; i < numVerts; i++) {
    const off = i * 12;
    const x = vertsLump.data.readFloatLE(off);
    const y = vertsLump.data.readFloatLE(off + 4);
    const z = vertsLump.data.readFloatLE(off + 8);
    rawPos[i * 3] = x;
    rawPos[i * 3 + 1] = y;
    rawPos[i * 3 + 2] = z;
    outPositions[i * 3] = x * scale;
    outPositions[i * 3 + 1] = y * scale;
    outPositions[i * 3 + 2] = z * scale;
  }

  // Compact list of actually-used materials
  const usedMatMap = new Map<number, number>();
  const materials: BspMaterialEntry[] = [];
  const getCompactMatIndex = (texdataIdx: number): number => {
    const existing = usedMatMap.get(texdataIdx);
    if (existing !== undefined) return existing;
    const entry = texDataCatalog[texdataIdx] ?? {
      name: 'default',
      rgb: [0.15, 0.15, 0.15] as [number, number, number],
      width: 512,
      height: 512,
    };
    const nextIdx = materials.length;
    materials.push(entry);
    usedMatMap.set(texdataIdx, nextIdx);
    return nextIdx;
  };

  const triIndices: number[] = [];
  const triUVs: number[] = [];
  const triMatIndices: number[] = [];
  let totalVertCount = numVerts;

  for (const inst of modelInstances) {
    let faceStart = 0;
    let faceEnd = numFaces;
    if (inst.modelIdx < numModels) {
      const mOff = inst.modelIdx * 48;
      faceStart = modelsLump.data.readInt32LE(mOff + 40);
      const mFaces = modelsLump.data.readInt32LE(mOff + 44);
      if (faceStart < 0 || mFaces <= 0 || faceStart + mFaces > numFaces) continue;
      faceEnd = faceStart + mFaces;
    } else if (inst.modelIdx > 0) {
      continue;
    }

    const [ox, oy, oz] = inst.origin;
    const hasOrigin = ox !== 0 || oy !== 0 || oz !== 0;
    const localVertMap = hasOrigin ? new Map<number, number>() : null;
    const mapVert = (vIdx: number): number => {
      if (!localVertMap) return vIdx;
      const existing = localVertMap.get(vIdx);
      if (existing !== undefined) return existing;
      const newIdx = totalVertCount++;
      outPositions.push(
        (rawPos[vIdx * 3] + ox) * scale,
        (rawPos[vIdx * 3 + 1] + oy) * scale,
        (rawPos[vIdx * 3 + 2] + oz) * scale
      );
      localVertMap.set(vIdx, newIdx);
      return newIdx;
    };

    for (let f = faceStart; f < faceEnd; f++) {
      const fOff = f * faceStride;
      let firstEdge: number;
      let numFaceEdges: number;
      let texInfoIdx: number;
      let dispInfoIdx: number;

      if (facesV2) {
        firstEdge = facesLump.data.readInt32LE(fOff + 8);
        numFaceEdges = facesLump.data.readInt32LE(fOff + 12);
        texInfoIdx = facesLump.data.readInt32LE(fOff + 16);
        dispInfoIdx = facesLump.data.readInt32LE(fOff + 20);
      } else {
        firstEdge = facesLump.data.readInt32LE(fOff + 4);
        numFaceEdges = facesLump.data.readInt16LE(fOff + 8);
        texInfoIdx = facesLump.data.readInt16LE(fOff + 10);
        dispInfoIdx = facesLump.data.readInt16LE(fOff + 12);
      }

      if (numFaceEdges < 3 || firstEdge < 0 || firstEdge + numFaceEdges > numSurfEdges) {
        continue;
      }
      if (texInfoIdx >= 0 && texInfoIdx < numTexInfo && skipTexInfo[texInfoIdx]) {
        continue;
      }

      // Read texinfo UV projection vectors + material index
      let sx = 1, sy = 0, sz = 0, so = 0;
      let tx = 0, ty = 1, tz = 0, to = 0;
      let texW = 512, texH = 512;
      let matSlot = 0;

      if (texInfoIdx >= 0 && texInfoIdx < numTexInfo) {
        const tiBase = texInfoIdx * 72;
        sx = texInfoLump.data.readFloatLE(tiBase);
        sy = texInfoLump.data.readFloatLE(tiBase + 4);
        sz = texInfoLump.data.readFloatLE(tiBase + 8);
        so = texInfoLump.data.readFloatLE(tiBase + 12);
        tx = texInfoLump.data.readFloatLE(tiBase + 16);
        ty = texInfoLump.data.readFloatLE(tiBase + 20);
        tz = texInfoLump.data.readFloatLE(tiBase + 24);
        to = texInfoLump.data.readFloatLE(tiBase + 28);
        const tdIdx = texInfoLump.data.readInt32LE(tiBase + 68);
        matSlot = getCompactMatIndex(tdIdx);
        texW = materials[matSlot].width;
        texH = materials[matSlot].height;
      }

      const poly: number[] = [];
      for (let e = 0; e < numFaceEdges; e++) {
        const se = surfEdgesLump.data.readInt32LE((firstEdge + e) * 4);
        const edgeIdx = Math.abs(se);
        if (edgeIdx >= numEdges) break;
        const eOff = edgeIdx * edgeStride;
        const v0 = edges32
          ? edgesLump.data.readUInt32LE(eOff)
          : edgesLump.data.readUInt16LE(eOff);
        const v1 = edges32
          ? edgesLump.data.readUInt32LE(eOff + 4)
          : edgesLump.data.readUInt16LE(eOff + 2);
        const v = se >= 0 ? v0 : v1;
        if (v < numVerts) poly.push(v);
      }

      if (poly.length < 3) continue;

      const pushUVRaw = (vx: number, vy: number, vz: number) => {
        const u = (vx * sx + vy * sy + vz * sz + so) / texW;
        const v = 1.0 - (vx * tx + vy * ty + vz * tz + to) / texH;
        triUVs.push(u, v);
      };

      const pushUV = (vIdx: number) => {
        pushUVRaw(rawPos[vIdx * 3], rawPos[vIdx * 3 + 1], rawPos[vIdx * 3 + 2]);
      };

      // Subdivide Source Displacement terrain faces (curved hills, snow, rock)
      if (dispInfoIdx >= 0 && dispInfoIdx < numDispInfos && poly.length === 4) {
        const diOff = dispInfoIdx * 176;
        const startX = dispInfoLump.data.readFloatLE(diOff);
        const startY = dispInfoLump.data.readFloatLE(diOff + 4);
        const startZ = dispInfoLump.data.readFloatLE(diOff + 8);
        const dvStart = dispInfoLump.data.readInt32LE(diOff + 12);
        const power = dispInfoLump.data.readInt32LE(diOff + 20);
        const side = (1 << power) + 1;
        if (power >= 2 && power <= 4 && dvStart >= 0 && dvStart + side * side <= numDispVerts) {
          // Rotate 4 face corners so corner[0] matches dispinfo.startPosition
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let c = 0; c < 4; c++) {
            const vi = poly[c];
            const d = Math.hypot(rawPos[vi * 3] - startX, rawPos[vi * 3 + 1] - startY, rawPos[vi * 3 + 2] - startZ);
            if (d < bestDist) { bestDist = d; bestIdx = c; }
          }
          const c0 = poly[bestIdx];
          const c1 = poly[(bestIdx + 1) & 3];
          const c2 = poly[(bestIdx + 2) & 3];
          const c3 = poly[(bestIdx + 3) & 3];

          const gridIdx = new Int32Array(side * side);
          const gridBase = new Float32Array(side * side * 3);
          const denom = side - 1;

          for (let row = 0; row < side; row++) {
            const tv = row / denom;
            const lx = rawPos[c0 * 3] + (rawPos[c1 * 3] - rawPos[c0 * 3]) * tv;
            const ly = rawPos[c0 * 3 + 1] + (rawPos[c1 * 3 + 1] - rawPos[c0 * 3 + 1]) * tv;
            const lz = rawPos[c0 * 3 + 2] + (rawPos[c1 * 3 + 2] - rawPos[c0 * 3 + 2]) * tv;
            const rx = rawPos[c3 * 3] + (rawPos[c2 * 3] - rawPos[c3 * 3]) * tv;
            const ry = rawPos[c3 * 3 + 1] + (rawPos[c2 * 3 + 1] - rawPos[c3 * 3 + 1]) * tv;
            const rz = rawPos[c3 * 3 + 2] + (rawPos[c2 * 3 + 2] - rawPos[c3 * 3 + 2]) * tv;

            for (let col = 0; col < side; col++) {
              const tu = col / denom;
              const bx = lx + (rx - lx) * tu;
              const by = ly + (ry - ly) * tu;
              const bz = lz + (rz - lz) * tu;
              const gi = row * side + col;
              gridBase[gi * 3] = bx;
              gridBase[gi * 3 + 1] = by;
              gridBase[gi * 3 + 2] = bz;

              const dvOff = (dvStart + gi) * 20;
              const dx = dispVertsLump.data.readFloatLE(dvOff);
              const dy = dispVertsLump.data.readFloatLE(dvOff + 4);
              const dz = dispVertsLump.data.readFloatLE(dvOff + 8);
              const dist = dispVertsLump.data.readFloatLE(dvOff + 12);

              const vNew = totalVertCount++;
              outPositions.push(
                (bx + dx * dist + ox) * scale,
                (by + dy * dist + oy) * scale,
                (bz + dz * dist + oz) * scale
              );
              gridIdx[gi] = vNew;
            }
          }

          for (let row = 0; row < denom; row++) {
            for (let col = 0; col < denom; col++) {
              const i00 = row * side + col;
              const i10 = (row + 1) * side + col;
              const i11 = (row + 1) * side + (col + 1);
              const i01 = row * side + (col + 1);

              triIndices.push(gridIdx[i00], gridIdx[i01], gridIdx[i10]);
              pushUVRaw(gridBase[i00 * 3], gridBase[i00 * 3 + 1], gridBase[i00 * 3 + 2]);
              pushUVRaw(gridBase[i01 * 3], gridBase[i01 * 3 + 1], gridBase[i01 * 3 + 2]);
              pushUVRaw(gridBase[i10 * 3], gridBase[i10 * 3 + 1], gridBase[i10 * 3 + 2]);
              triMatIndices.push(matSlot);

              triIndices.push(gridIdx[i01], gridIdx[i11], gridIdx[i10]);
              pushUVRaw(gridBase[i01 * 3], gridBase[i01 * 3 + 1], gridBase[i01 * 3 + 2]);
              pushUVRaw(gridBase[i11 * 3], gridBase[i11 * 3 + 1], gridBase[i11 * 3 + 2]);
              pushUVRaw(gridBase[i10 * 3], gridBase[i10 * 3 + 1], gridBase[i10 * 3 + 2]);
              triMatIndices.push(matSlot);
            }
          }
          continue;
        }
      }

      const vAnchor = poly[0];
      for (let k = 1; k + 1 < poly.length; k++) {
        const va = vAnchor;
        const vb = poly[k + 1];
        const vc = poly[k];
        triIndices.push(mapVert(va), mapVert(vb), mapVert(vc));
        pushUV(va);
        pushUV(vb);
        pushUV(vc);
        triMatIndices.push(matSlot);
      }
    }
  }

  const positions = new Float32Array(outPositions);
  const indices = new Uint32Array(triIndices);
  const uvs = new Float32Array(triUVs);
  const matIndices = new Int32Array(triMatIndices);

  const posBuf = Buffer.from(positions.buffer);
  const idxBuf = Buffer.from(indices.buffer);
  const uvBuf = Buffer.from(uvs.buffer);
  const matBuf = Buffer.from(matIndices.buffer);

  const binName = 'map_geom.bin';
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, binName), Buffer.concat([posBuf, idxBuf, uvBuf, matBuf]));

  // Extract real .vtf textures from BSP Lump 40 (Pakfile ZIP) + auto-mounted Momentum Mod / Source VPKs!
  let extractedTextures = 0;
  let vpkTextures = 0;
  const pakLump = readLump(buf, LUMP_PAKFILE);
  const pakEntries = pakLump.data.length > 0
    ? (() => { try { return parsePakfileZip(pakLump.data); } catch { return new Map<string, () => Buffer>(); } })()
    : new Map<string, () => Buffer>();
  const mountedVpks = getMountedSourceVpks();

  const readAsset = (relPath: string): { buf: Buffer; fromVpk: boolean } | null => {
    const pakReader = pakEntries.get(relPath);
    if (pakReader) {
      try { return { buf: pakReader(), fromVpk: false }; } catch {}
    }
    const vpkReader = mountedVpks.files.get(relPath);
    if (vpkReader) {
      try { return { buf: vpkReader(), fromVpk: true }; } catch {}
    }
    return null;
  };

  if (pakEntries.size > 0 || mountedVpks.files.size > 0) {
    const texOutDir = path.join(outDir, 'textures');
    const writtenVtfCache = new Map<string, string>();

    for (let i = 0; i < materials.length; i++) {
      const mat = materials[i];
      const normName = mat.name.replace(/\\/g, '/').toLowerCase().replace(/^\/+/, '');
      // Strip maps/<mapname>/ prefix and cubemap coord suffix if BSP patched material names
      const strippedName = normName
        .replace(/^maps\/[^/]+\//, '')
        .replace(/_-?\d+_-?\d+_-?\d+$/, '')
        .replace(/_wvt_patch$/, '');

      let baseTexKey = normName;
      const vmtCandidates = [
        `materials/${normName}.vmt`,
        `materials/${strippedName}.vmt`,
      ];
      for (const vc of vmtCandidates) {
        const asset = readAsset(vc);
        if (asset) {
          try {
            const vmtInfo = parseVmt(asset.buf.toString('utf8'));
            if (vmtInfo.baseTexture) baseTexKey = vmtInfo.baseTexture;
            if (vmtInfo.isUnlit) mat.isUnlit = true;
            if (vmtInfo.isSelfIllum) mat.isSelfIllum = true;
          } catch {}
          break;
        }
      }

      const vtfCandidates = [
        `materials/${baseTexKey}.vtf`,
        `materials/${normName}.vtf`,
        `materials/${strippedName}.vtf`,
      ];
      for (const vtfPath of vtfCandidates) {
        const cachedRel = writtenVtfCache.get(vtfPath);
        if (cachedRel) {
          mat.textureFile = cachedRel;
          break;
        }
        const asset = readAsset(vtfPath);
        if (!asset) continue;
        try {
          const decoded = decodeVtfToRgba(asset.buf);
          if (!decoded) continue;
          if (extractedTextures === 0) {
            await fs.mkdir(texOutDir, { recursive: true });
          }
          const relFile = `textures/mat_${i}.png`;
          await fs.writeFile(path.join(outDir, relFile), encodePng(decoded.width, decoded.height, decoded.rgba));
          writtenVtfCache.set(vtfPath, relFile);
          mat.textureFile = relFile;
          extractedTextures++;
          if (asset.fromVpk) vpkTextures++;
          break;
        } catch {
          // Fall back to procedural shader if a VTF uses an exotic format
        }
      }
    }
  }

  const vertexOffset = 0;
  const indexOffset = posBuf.byteLength;
  const uvOffset = indexOffset + idxBuf.byteLength;
  const matIndexOffset = uvOffset + uvBuf.byteLength;

  console.log(
    `[bsp] Exported geometry from ${path.basename(bspPath)} (VBSP v${bspVersion}, ${modelInstances.length} brush models): ${totalVertCount.toLocaleString()} verts, ${(indices.length / 3).toLocaleString()} tris, ${materials.length} materials (${extractedTextures} .vtf textures extracted: ${extractedTextures - vpkTextures} pak + ${vpkTextures} VPK from ${mountedVpks.mountedCount} mounted archives)`
  );

  return {
    binaryFile: binName,
    vertexCount: totalVertCount,
    triangleCount: indices.length / 3,
    vertexOffset,
    indexOffset,
    uvOffset,
    matIndexOffset,
    materials,
  };
}
