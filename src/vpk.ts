import fs from 'node:fs';
import path from 'node:path';

interface VpkEntryLocation {
  archivePath: string;
  offset: number;
  length: number;
  preload: Buffer;
}

export interface VpkArchiveIndex {
  files: Map<string, () => Buffer>;
  mountedCount: number;
}

function readNullStr(buf: Buffer, state: { pos: number }): string {
  const start = state.pos;
  let end = buf.indexOf(0, start);
  if (end === -1) end = buf.length;
  state.pos = end + 1;
  return buf.toString('utf8', start, end);
}

/**
 * Indexes `materials/*.vmt` and `materials/*.vtf` entries from a Valve VPK v1/v2 archive
 * (supports both multi-part `*_dir.vpk` and single-file `.vpk` archives).
 */
function indexSingleVpk(vpkPath: string, outMap: Map<string, () => Buffer>): boolean {
  let fd: number;
  try {
    fd = fs.openSync(vpkPath, 'r');
  } catch {
    return false;
  }

  try {
    const hdr = Buffer.alloc(28);
    if (fs.readSync(fd, hdr, 0, 28, 0) < 12) return false;
    const sig = hdr.readUInt32LE(0);
    if (sig !== 0x55aa1234) return false;

    const version = hdr.readUInt32LE(4);
    const treeSize = hdr.readUInt32LE(8);
    const headerLen = version === 1 ? 12 : version === 2 ? 28 : 0;
    if (headerLen === 0 || treeSize <= 0 || treeSize > 128 * 1024 * 1024) return false;

    const treeBuf = Buffer.alloc(treeSize);
    if (fs.readSync(fd, treeBuf, 0, treeSize, headerLen) < treeSize) return false;

    const isDirVpk = /_dir\.vpk$/i.test(vpkPath);
    const basePrefix = isDirVpk ? vpkPath.slice(0, -8) : vpkPath;
    const dataOffsetInSameFile = headerLen + treeSize;

    const state = { pos: 0 };
    while (state.pos < treeBuf.length) {
      const ext = readNullStr(treeBuf, state).toLowerCase();
      if (!ext) break;
      const wantExt = ext === 'vmt' || ext === 'vtf';

      while (state.pos < treeBuf.length) {
        const dir = readNullStr(treeBuf, state).replace(/\\/g, '/').toLowerCase();
        if (!dir) break;
        const wantDir = wantExt && (dir === 'materials' || dir.startsWith('materials/'));

        while (state.pos < treeBuf.length) {
          const name = readNullStr(treeBuf, state).toLowerCase();
          if (!name) break;
          if (state.pos + 18 > treeBuf.length) return true;

          const preloadBytes = treeBuf.readUInt16LE(state.pos + 4);
          const archiveIndex = treeBuf.readUInt16LE(state.pos + 6);
          const entryOffset = treeBuf.readUInt32LE(state.pos + 8);
          const entryLength = treeBuf.readUInt32LE(state.pos + 12);
          state.pos += 18;

          const preload = preloadBytes > 0
            ? Buffer.from(treeBuf.subarray(state.pos, state.pos + preloadBytes))
            : Buffer.alloc(0);
          state.pos += preloadBytes;

          if (!wantDir) continue;
          const relPath = dir === ' ' ? `${name}.${ext}` : `${dir}/${name}.${ext}`;
          if (outMap.has(relPath)) continue;

          const loc: VpkEntryLocation = {
            archivePath:
              archiveIndex === 0x7fff
                ? vpkPath
                : `${basePrefix}_${String(archiveIndex).padStart(3, '0')}.vpk`,
            offset: archiveIndex === 0x7fff ? dataOffsetInSameFile + entryOffset : entryOffset,
            length: entryLength,
            preload,
          };

          outMap.set(relPath, () => {
            if (loc.length === 0) return loc.preload;
            const afd = fs.openSync(loc.archivePath, 'r');
            try {
              const body = Buffer.alloc(loc.length);
              fs.readSync(afd, body, 0, loc.length, loc.offset);
              return loc.preload.length > 0 ? Buffer.concat([loc.preload, body]) : body;
            } finally {
              fs.closeSync(afd);
            }
          });
        }
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function discoverSteamLibraries(): string[] {
  const libs = new Set<string>();
  const defaultSteam = 'C:\\Program Files (x86)\\Steam';
  if (fs.existsSync(defaultSteam)) libs.add(defaultSteam);

  const vdfPath = path.join(defaultSteam, 'steamapps', 'libraryfolders.vdf');
  try {
    const txt = fs.readFileSync(vdfPath, 'utf8');
    const re = /"path"\s+"([^"]+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(txt)) !== null) {
      const p = m[1].replace(/\\\\/g, '\\');
      if (fs.existsSync(p)) libs.add(p);
    }
  } catch {}

  if (process.env.STEAM_LIBRARY && fs.existsSync(process.env.STEAM_LIBRARY)) {
    libs.add(process.env.STEAM_LIBRARY);
  }
  return [...libs];
}

let cachedVpkIndex: VpkArchiveIndex | null = null;

/**
 * Automatically discovers and indexes Momentum Mod & installed Source game VPK archives
 * (CS:S, HL2, EP1/EP2, TF2, Portal 2) for 1:1 stock texture extraction.
 */
export function getMountedSourceVpks(): VpkArchiveIndex {
  if (cachedVpkIndex) return cachedVpkIndex;

  const files = new Map<string, () => Buffer>();
  let mountedCount = 0;

  const libs = discoverSteamLibraries();
  const candidates: string[] = [];

  for (const lib of libs) {
    const common = path.join(lib, 'steamapps', 'common');
    // Priority order: CS:S (cstrike + bundled hl2) -> Momentum Mod mount -> HL2 -> TF2 -> Portal 2
    candidates.push(
      path.join(common, 'Counter-Strike Source', 'cstrike', 'cstrike_pak_dir.vpk'),
      path.join(common, 'Counter-Strike Source', 'hl2', 'hl2_textures_dir.vpk'),
      path.join(common, 'Counter-Strike Source', 'hl2', 'hl2_misc_dir.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'cstrike_placeholder.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'hl2_dir.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'ep1_dir.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'ep2_dir.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'tf_placeholder.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'csgo_placeholder.vpk'),
      path.join(common, 'Momentum Mod Playtest', 'mount', 'portal2_placeholder.vpk'),
      path.join(common, 'Half-Life 2', 'hl2', 'hl2_textures_dir.vpk'),
      path.join(common, 'Team Fortress 2', 'tf', 'tf2_textures_dir.vpk'),
      path.join(common, 'Portal 2', 'portal2', 'pak01_dir.vpk')
    );
  }

  for (const vpk of candidates) {
    if (!fs.existsSync(vpk)) continue;
    if (indexSingleVpk(vpk, files)) {
      mountedCount++;
    }
  }

  cachedVpkIndex = { files, mountedCount };
  return cachedVpkIndex;
}
