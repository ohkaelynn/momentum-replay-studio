import fs from 'node:fs/promises';
import path from 'node:path';

const API_BASE = 'https://api.momentum-mod.org/v1';
const USER_AGENT = 'MMod-Replay-Visualizer/0.1 (+https://github.com/momentum-mod)';
const API_PAGE_MAX = 100;
const API_DELAY_MS = 400;

export interface MapVersionInfo {
  id: string;
  versionNum: number;
  bspHash: string;
  downloadURL: string;
}

export interface MapInfo {
  id: number;
  name: string;
  currentVersion?: MapVersionInfo;
}

export interface LeaderboardEntry {
  rank: number;
  time: number;
  gamemode: number;
  trackType: number;
  trackNum: number;
  style: number;
  replayHash: string;
  downloadURL: string;
  createdAt: string;
  playerName: string;
  steamId: string;
}

export interface BoardCache {
  mapId: number;
  mapName: string;
  bspHash?: string;
  bspUrl?: string;
  gamemode: number;
  trackType: number;
  trackNum: number;
  totalCount: number;
  fetchedAt: string;
  entries: LeaderboardEntry[];
}

export interface FetchOptions {
  mapName: string;
  outDir: string;
  gamemode?: number;
  trackType?: number;
  trackNum?: number;
  top?: number;
  spread?: number;
  fromRank?: number;
  withBsp?: boolean;
  delayMs?: number;
}

const GAMEMODE_PREFIXES: Array<[string, number]> = [
  ['surf_', 1],
  ['bhop_', 2],
  ['kz_', 4],
  ['climb_', 4],
  ['rj_', 7],
  ['sj_', 8],
  ['ahop_', 9],
  ['conc_', 10],
  ['df_', 11],
];

export function inferGamemode(mapName: string): number {
  const lower = mapName.toLowerCase();
  for (const [prefix, gm] of GAMEMODE_PREFIXES) {
    if (lower.startsWith(prefix)) return gm;
  }
  return 1; // default to Surf
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

async function downloadFile(url: string, destPath: string): Promise<number> {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  await fs.writeFile(destPath, buf);
  return buf.byteLength;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.size > 0;
  } catch {
    return false;
  }
}

export async function lookupMap(mapName: string): Promise<MapInfo> {
  const url = `${API_BASE}/maps?search=${encodeURIComponent(mapName)}&take=25&expand=currentVersion`;
  const resp = await fetchJson<{ data: MapInfo[] }>(url);
  if (!resp.data || resp.data.length === 0) {
    throw new Error(`Map "${mapName}" not found on Momentum Mod API.`);
  }
  const exact = resp.data.find(
    (m) => m.name.toLowerCase() === mapName.toLowerCase()
  );
  if (exact) return exact;

  const suggestions = resp.data
    .slice(0, 8)
    .map((m) => m.name)
    .join(', ');
  throw new Error(
    `No exact match for "${mapName}". Close matches: ${suggestions}`
  );
}

interface RawLbResponse {
  totalCount: number;
  returnCount: number;
  data: Array<{
    rank: number;
    time: number;
    gamemode: number;
    trackType: number;
    trackNum: number;
    style: number;
    replayHash?: string | null;
    downloadURL?: string | null;
    createdAt: string;
    user?: { alias?: string; steamID?: string };
  }>;
}

function mapRawEntry(raw: RawLbResponse['data'][number]): LeaderboardEntry | null {
  if (!raw.replayHash || !raw.downloadURL) return null;
  return {
    rank: raw.rank,
    time: raw.time,
    gamemode: raw.gamemode,
    trackType: raw.trackType,
    trackNum: raw.trackNum,
    style: raw.style,
    replayHash: raw.replayHash,
    downloadURL: raw.downloadURL,
    createdAt: raw.createdAt,
    playerName: (raw.user?.alias ?? 'unknown').replace(/[\t\r\n]+/g, ' ').trim() || 'unknown',
    steamId: raw.user?.steamID ?? '0',
  };
}

export async function fetchMapReplays(opts: FetchOptions): Promise<BoardCache> {
  const delayMs = opts.delayMs ?? API_DELAY_MS;
  const gamemode = opts.gamemode ?? inferGamemode(opts.mapName);
  const trackType = opts.trackType ?? 0;
  const trackNum = opts.trackNum ?? 1;

  console.log(`[api] Looking up map "${opts.mapName}"...`);
  const map = await lookupMap(opts.mapName);
  console.log(
    `[api] Found ${map.name} (id=${map.id}, gamemode=${gamemode}, trackType=${trackType}, trackNum=${trackNum})`
  );

  const mapDir = path.join(opts.outDir, map.name);
  const replaysDir = path.join(mapDir, 'replays');
  await fs.mkdir(replaysDir, { recursive: true });

  // Optional .bsp download
  if (opts.withBsp && map.currentVersion?.downloadURL) {
    const bspPath = path.join(mapDir, `${map.name}.bsp`);
    if (await fileExists(bspPath)) {
      console.log(`[bsp] Already exists: ${bspPath}`);
    } else {
      console.log(`[bsp] Downloading ${map.currentVersion.downloadURL}...`);
      const bytes = await downloadFile(map.currentVersion.downloadURL, bspPath);
      console.log(`[bsp] Saved ${(bytes / (1024 * 1024)).toFixed(2)} MB -> ${bspPath}`);
    }
  }

  const entries: LeaderboardEntry[] = [];
  let totalCount = 0;

  const lbUrl = (take: number, skip: number) =>
    `${API_BASE}/maps/${map.id}/leaderboard?gamemode=${gamemode}&trackType=${trackType}&trackNum=${trackNum}&take=${take}&skip=${skip}`;

  if (opts.spread && opts.spread > 0) {
    // Spread mode: sample N evenly spaced ranks across the entire leaderboard
    await sleep(delayMs);
    const first = await fetchJson<RawLbResponse>(lbUrl(1, 0));
    totalCount = first.totalCount;
    if (totalCount === 0) {
      throw new Error(`No leaderboard runs found for ${map.name} (gamemode=${gamemode}).`);
    }
    const count = Math.min(opts.spread, totalCount);
    console.log(`[api] Leaderboard has ${totalCount} runs; sampling ${count} evenly spaced ranks...`);

    const skips = new Set<number>();
    for (let i = 0; i < count; i++) {
      const skip = count === 1 ? 0 : Math.round((i * (totalCount - 1)) / (count - 1));
      skips.add(skip);
    }

    let idx = 0;
    for (const skip of skips) {
      idx++;
      if (skip === 0 && first.data.length > 0) {
        const e = mapRawEntry(first.data[0]);
        if (e) entries.push(e);
        continue;
      }
      await sleep(delayMs);
      const page = await fetchJson<RawLbResponse>(lbUrl(1, skip));
      if (page.data.length > 0) {
        const e = mapRawEntry(page.data[0]);
        if (e) entries.push(e);
      }
      if (idx % 10 === 0 || idx === skips.size) {
        process.stdout.write(`\r[api] Sampled ${idx}/${skips.size} leaderboard positions`);
      }
    }
    console.log('');
  } else {
    // Top / range mode: page in chunks of up to 100
    const wanted = opts.top ?? 50;
    const startSkip = Math.max(0, (opts.fromRank ?? 1) - 1);
    let fetched = 0;
    while (fetched < wanted) {
      const take = Math.min(API_PAGE_MAX, wanted - fetched);
      const skip = startSkip + fetched;
      await sleep(delayMs);
      const page = await fetchJson<RawLbResponse>(lbUrl(take, skip));
      totalCount = page.totalCount;
      if (page.data.length === 0) break;
      for (const raw of page.data) {
        const e = mapRawEntry(raw);
        if (e) entries.push(e);
      }
      fetched += page.data.length;
      console.log(`[api] Fetched leaderboard ranks ${skip + 1}..${skip + page.data.length} (total on board: ${totalCount})`);
      if (page.data.length < take || skip + page.data.length >= totalCount) break;
    }
  }

  // Save board cache
  const cache: BoardCache = {
    mapId: map.id,
    mapName: map.name,
    bspHash: map.currentVersion?.bspHash,
    bspUrl: map.currentVersion?.downloadURL,
    gamemode,
    trackType,
    trackNum,
    totalCount,
    fetchedAt: new Date().toISOString(),
    entries,
  };
  await fs.writeFile(path.join(mapDir, 'board.json'), JSON.stringify(cache, null, 2));

  // Download .mtv files sequentially with polite pacing
  let downloaded = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const rankPad = String(e.rank).padStart(5, '0');
    const dest = path.join(replaysDir, `r${rankPad}_${e.replayHash}.mtv`);
    if (await fileExists(dest)) {
      skipped++;
      continue;
    }
    try {
      if (downloaded > 0) await sleep(Math.min(delayMs, 200));
      await downloadFile(e.downloadURL, dest);
      downloaded++;
    } catch (err) {
      failed++;
      console.warn(`\n[warn] Failed rank #${e.rank} (${e.replayHash}): ${(err as Error).message}`);
    }
    process.stdout.write(
      `\r[dl] ${i + 1}/${entries.length} (downloaded: ${downloaded}, cached: ${skipped}, failed: ${failed})`
    );
  }
  console.log(`\n[done] Replays ready in ${replaysDir}`);
  return cache;
}
