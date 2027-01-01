import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(PROJECT_ROOT, 'data');
const RENDERS_DIR = path.join(PROJECT_ROOT, 'renders');
const MUSIC_DIR = path.join(PROJECT_ROOT, 'music');
const STUDIO_HTML = path.join(PROJECT_ROOT, 'studio', 'index.html');
const CONFIG_PATH = path.join(DATA_DIR, 'render_config.json');
const PORT = Number(process.env.STUDIO_PORT || 3847);

const BLENDER_CANDIDATES = [
  process.env.BLENDER_EXE,
  'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Blender\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 5.3\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 5.0\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 4.4\\blender.exe',
].filter((p): p is string => Boolean(p));

function findBlenderExe(): string | null {
  for (const p of BLENDER_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const DEFAULT_CONFIG = {
  exportDir: '',
  trailMode: 'COMETS',
  trailWindow: 3.0,
  trailRadius: 0.032,
  colorBy: 'rank_norm',
  emissionStrength: 0.14,
  loadBuiltInMap: true,
  createCameras: true,
  useStartCam: true,
  useFinishCam: true,
  useCutaways: true,
  useDynamicFov: true,
  useBloom: true,
  useMotionBlur: false,
  cameraFollow: 'pack',
  chaseLens: 22.0,
  createHud: true,
  createNametags: true,
  hudTopN: 10,
  resX: 1920,
  resY: 1080,
  fps: 60,
  samples: 4,
  workers: 3,
  musicTrack: '',
  musicVolume: 0.75,
  musicStart: 0,
  frameStart: null as number | null,
  frameEnd: null as number | null,
  outputName: '',
};

interface JobState {
  running: boolean;
  type: string;
  mapName: string;
  progress: number;
  detail: string;
  startedAt: number | null;
  frameStart: number;
  frameEnd: number;
}

let activeProc: ChildProcess | null = null;
let jobQueue: Array<() => Promise<void>> = [];
let jobState: JobState = {
  running: false,
  type: 'idle',
  mapName: '',
  progress: 0,
  detail: 'Idle',
  startedAt: null,
  frameStart: 1,
  frameEnd: 1,
};

const sseClients = new Set<http.ServerResponse>();

function broadcast(event: string, payload: unknown): void {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    res.write(msg);
  }
}

function logLine(text: string): void {
  broadcast('log', { text, ts: Date.now() });
}

function updateJob(patch: Partial<JobState>): void {
  jobState = { ...jobState, ...patch };
  broadcast('job', jobState);
}

async function readConfig(): Promise<typeof DEFAULT_CONFIG> {
  try {
    const raw = await fsp.readFile(CONFIG_PATH, 'utf8');
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

async function writeConfig(cfg: Record<string, unknown>): Promise<typeof DEFAULT_CONFIG> {
  const merged = { ...(await readConfig()), ...cfg };
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(merged, null, 2));
  return merged;
}

async function scanLocalMaps() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const entries = await fsp.readdir(DATA_DIR, { withFileTypes: true });
  const maps = [];

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const mapDir = path.join(DATA_DIR, e.name);
    const replaysDir = path.join(mapDir, 'replays');
    const exportDir = path.join(mapDir, 'export');
    const bspPath = path.join(mapDir, `${e.name}.bsp`);

    let replayCount = 0;
    try {
      const files = await fsp.readdir(replaysDir);
      replayCount = files.filter((f) => /\.(mtv|momtv)$/i.test(f)).length;
    } catch {}

    const hasBsp = fs.existsSync(bspPath);
    let manifest: Record<string, unknown> | null = null;
    let cinemaMeta: { wrPlayer?: string; wrTime?: number; stages?: number; frames?: number } | null = null;

    try {
      manifest = JSON.parse(await fsp.readFile(path.join(exportDir, 'manifest.json'), 'utf8'));
    } catch {}
    try {
      const c = JSON.parse(await fsp.readFile(path.join(exportDir, 'cinema.json'), 'utf8'));
      cinemaMeta = {
        wrPlayer: c.wrPlayer,
        wrTime: c.wrTime,
        stages: Array.isArray(c.stages) ? c.stages.length : 1,
        frames: Array.isArray(c.frames) ? c.frames.length : 0,
      };
    } catch {}

    maps.push({
      name: e.name,
      exportDir,
      replayCount,
      hasBsp,
      hasExport: Boolean(manifest),
      totalRuns: (manifest?.totalRuns as number) ?? 0,
      totalPoints: (manifest?.totalPoints as number) ?? 0,
      hasMapGeom: Boolean(manifest?.mapGeometry),
      wrPlayer: cinemaMeta?.wrPlayer ?? null,
      wrTime: cinemaMeta?.wrTime ?? null,
      stages: cinemaMeta?.stages ?? 0,
      cinemaFrames: cinemaMeta?.frames ?? 0,
    });
  }
  return maps.sort((a, b) => a.name.localeCompare(b.name));
}

async function scanRenders() {
  await fsp.mkdir(RENDERS_DIR, { recursive: true });
  const files = await fsp.readdir(RENDERS_DIR);
  const out = [];
  for (const f of files) {
    if (!/\.(mp4|mkv|webm)$/i.test(f)) continue;
    const st = await fsp.stat(path.join(RENDERS_DIR, f));
    out.push({
      name: f,
      sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
      modifiedAt: st.mtime.toISOString(),
      url: `/renders/${encodeURIComponent(f)}`,
    });
  }
  return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

async function scanMusicTracks(): Promise<string[]> {
  await fsp.mkdir(MUSIC_DIR, { recursive: true });
  const files = await fsp.readdir(MUSIC_DIR);
  return files.filter((f) => /\.(mp3|wav|flac|ogg|m4a)$/i.test(f)).sort((a, b) => a.localeCompare(b));
}

async function getFullState() {
  let latestExport = '';
  try {
    latestExport = (await fsp.readFile(path.join(DATA_DIR, 'LATEST_EXPORT.txt'), 'utf8')).trim();
  } catch {}
  return {
    blenderExe: findBlenderExe(),
    latestExport,
    config: await readConfig(),
    maps: await scanLocalMaps(),
    renders: await scanRenders(),
    musicTracks: await scanMusicTracks(),
    job: jobState,
    queueLength: jobQueue.length,
  };
}

function runSpawnedJob(
  type: string,
  mapName: string,
  exe: string,
  args: string[],
  frameRange?: { start: number; end: number }
): Promise<number> {
  return new Promise((resolve) => {
    const start = frameRange?.start ?? 1;
    const end = frameRange?.end ?? 1;
    updateJob({
      running: true,
      type,
      mapName,
      progress: 0,
      detail: `Starting ${type} for ${mapName}...`,
      startedAt: Date.now(),
      frameStart: start,
      frameEnd: end,
    });
    logLine(`$ ${exe} ${args.join(' ')}`);

    const proc = spawn(exe, args, { cwd: PROJECT_ROOT, windowsHide: true });
    activeProc = proc;

    const handleChunk = (buf: Buffer) => {
      const text = buf.toString('utf8');
      const lines = text.split(/[\r\n]+/).filter((l) => l.trim().length > 0);
      for (const line of lines) {
        logLine(line);
        // Parse download progress: [dl] 34/100
        const dlMatch = line.match(/\[dl\]\s+(\d+)\/(\d+)/);
        if (dlMatch) {
          const cur = Number(dlMatch[1]), tot = Number(dlMatch[2]);
          updateJob({
            progress: Math.round((cur / Math.max(1, tot)) * 60),
            detail: `Downloading replays ${cur}/${tot}`,
          });
        }
        // Parse extract progress: [extract] Processed 45/100
        const exMatch = line.match(/\[extract\]\s+Processed\s+(\d+)\/(\d+)/);
        if (exMatch) {
          const cur = Number(exMatch[1]), tot = Number(exMatch[2]);
          updateJob({
            progress: 60 + Math.round((cur / Math.max(1, tot)) * 40),
            detail: `Extracting telemetry ${cur}/${tot}`,
          });
        }
        // Parse parallel chunk render progress: [parallel] frame 120/3870
        const parMatch = line.match(/\[parallel\]\s+frame\s+(\d+)\/(\d+)/);
        if (parMatch) {
          const doneF = Math.max(1, Number(parMatch[1]));
          const totalF = Math.max(1, Number(parMatch[2]));
          const pct = Math.min(100, (doneF / totalF) * 100);
          const elapsed = Math.max(0.1, (Date.now() - (jobState.startedAt ?? Date.now())) / 1000);
          const fpsRate = (doneF / elapsed).toFixed(1);
          const secPerFrame = elapsed / doneF;
          const etaSec = Math.max(0, Math.round((totalF - doneF) * secPerFrame));
          const etaStr = etaSec >= 60 ? `${Math.floor(etaSec / 60)}m ${etaSec % 60}s` : `${etaSec}s`;
          updateJob({
            progress: Number(pct.toFixed(1)),
            detail: `Rendering ${doneF} / ${totalF} frames (${pct.toFixed(1)}% · ${fpsRate} fps · ETA ${etaStr})`,
          });
        }
        // Parse single-worker Blender render progress: Video append frame 480
        const renMatch = line.match(/Video append frame\s+(\d+)/);
        if (renMatch) {
          const curFrame = Number(renMatch[1]);
          const totalF = Math.max(1, jobState.frameEnd - jobState.frameStart + 1);
          const doneF = Math.max(1, curFrame - jobState.frameStart + 1);
          const pct = Math.min(100, (doneF / totalF) * 100);
          const elapsed = (Date.now() - (jobState.startedAt ?? Date.now())) / 1000;
          const secPerFrame = elapsed / doneF;
          const etaSec = Math.max(0, Math.round((totalF - doneF) * secPerFrame));
          const etaStr = etaSec >= 60 ? `${Math.floor(etaSec / 60)}m ${etaSec % 60}s` : `${etaSec}s`;
          updateJob({
            progress: Number(pct.toFixed(1)),
            detail: `Rendering frame ${curFrame} / ${jobState.frameEnd} (${pct.toFixed(1)}% · ETA ${etaStr})`,
          });
        }
      }
    };

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', handleChunk);

    proc.on('close', (code) => {
      activeProc = null;
      const ok = code === 0;
      logLine(ok ? `[studio] ${type} finished cleanly.` : `[studio] ${type} exited with code ${code}.`);
      updateJob({
        running: false,
        type: 'idle',
        progress: ok ? 100 : jobState.progress,
        detail: ok ? `Completed ${type} (${mapName})` : `Stopped/Failed (${code})`,
      });
      broadcast('refresh', {});
      resolve(code ?? 1);
    });
  });
}

async function processQueue(): Promise<void> {
  if (activeProc || jobQueue.length === 0) return;
  const next = jobQueue.shift();
  broadcast('refresh', {});
  if (next) {
    await next();
    void processQueue();
  }
}

async function readBodyJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function isSafeMapName(name: string): boolean {
  return Boolean(name) && /^[a-zA-Z0-9._-]+$/.test(name) && !name.includes('..');
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveVideo(req: http.IncomingMessage, res: http.ServerResponse, filePath: string): void {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const [sStr, eStr] = range.replace(/bytes=/, '').split('-');
    const start = parseInt(sStr, 10);
    const end = eStr ? parseInt(eStr, 10) : stat.size - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': 'video/mp4',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': stat.size,
      'Content-Type': 'video/mp4',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = await fsp.readFile(STUDIO_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: job\ndata: ${JSON.stringify(jobState)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, await getFullState());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/search-maps') {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (!q) {
        sendJson(res, 200, { data: [] });
        return;
      }
      const apiUrl = `https://api.momentum-mod.org/v1/maps?search=${encodeURIComponent(q)}&take=12&expand=currentVersion,thumbnail`;
      const resp = await fetch(apiUrl, { headers: { 'User-Agent': 'MMod-Replay-Studio/0.1' } });
      const data = await resp.json();
      sendJson(res, 200, data);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readBodyJson(req);
      const saved = await writeConfig(body);
      sendJson(res, 200, { ok: true, config: saved });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/pipeline') {
      const body = await readBodyJson(req);
      const mapName = String(body.mapName ?? '').trim();
      if (!isSafeMapName(mapName)) {
        sendJson(res, 400, { error: 'Valid mapName is required' });
        return;
      }
      const mode = body.mode === 'spread' ? 'spread' : 'top';
      const count = Math.max(1, Math.min(500, Number(body.count ?? 50)));
      const stride = Math.max(1, Math.min(6, Number(body.stride ?? 2)));
      const withBsp = body.withBsp !== false;
      const wipeFirst = Boolean(body.wipeFirst);
      const gamemode = body.gamemode ? Number(body.gamemode) : undefined;
      const alsoRender = Boolean(body.alsoRender);
      const renderCfg = (body.renderConfig as Record<string, unknown>) ?? null;

      jobQueue.push(async () => {
        if (wipeFirst) {
          const replaysDir = path.join(DATA_DIR, mapName, 'replays');
          await fsp.rm(replaysDir, { recursive: true, force: true }).catch(() => {});
          logLine(`[studio] Wiped cached replays for ${mapName}`);
        }
        const args = [
          path.join(PROJECT_ROOT, 'dist', 'cli.js'),
          'pipeline',
          '--map',
          mapName,
          mode === 'spread' ? '--spread' : '--top',
          String(count),
          '--stride',
          String(stride),
        ];
        if (withBsp) args.push('--with-bsp');
        if (gamemode) args.push('--gamemode', String(gamemode));

        const code = await runSpawnedJob('pipeline', mapName, process.execPath, args);
        if (code === 0 && alsoRender) {
          await enqueueRenderNow(mapName, renderCfg);
        }
      });
      void processQueue();
      sendJson(res, 200, { ok: true, queued: jobQueue.length });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/render') {
      const body = await readBodyJson(req);
      const mapName = String(body.mapName ?? '').trim();
      const cfg = (body.config as Record<string, unknown>) ?? {};
      if (!isSafeMapName(mapName)) {
        sendJson(res, 400, { error: 'Valid mapName is required' });
        return;
      }
      jobQueue.push(async () => {
        await enqueueRenderNow(mapName, cfg);
      });
      void processQueue();
      sendJson(res, 200, { ok: true, queued: jobQueue.length });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/render-batch') {
      const body = await readBodyJson(req);
      const cfg = (body.config as Record<string, unknown>) ?? {};
      const maps = (await scanLocalMaps()).filter((m) => m.hasExport);
      if (maps.length === 0) {
        sendJson(res, 400, { error: 'No extracted maps in local library' });
        return;
      }
      for (const m of maps) {
        jobQueue.push(async () => {
          await enqueueRenderNow(m.name, { ...cfg, outputName: '' });
        });
      }
      logLine(`[studio] Queued batch render for ${maps.length} map(s): ${maps.map((m) => m.name).join(', ')}`);
      void processQueue();
      sendJson(res, 200, { ok: true, queued: jobQueue.length });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/extract') {
      const body = await readBodyJson(req);
      const mapName = String(body.mapName ?? '').trim();
      const stride = Math.max(1, Math.min(6, Number(body.stride ?? 2)));
      if (!isSafeMapName(mapName)) {
        sendJson(res, 400, { error: 'Valid mapName is required' });
        return;
      }
      jobQueue.push(async () => {
        const mapDir = path.join(DATA_DIR, mapName);
        const args = [
          path.join(PROJECT_ROOT, 'dist', 'cli.js'),
          'extract',
          '--input',
          path.join(mapDir, 'replays'),
          '--out',
          path.join(mapDir, 'export'),
          '--stride',
          String(stride),
        ];
        await runSpawnedJob('extract', mapName, process.execPath, args);
      });
      void processQueue();
      sendJson(res, 200, { ok: true, queued: jobQueue.length });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/open-blender') {
      const body = await readBodyJson(req);
      const mapName = String(body.mapName ?? '').trim();
      const cfg = (body.config as Record<string, unknown>) ?? {};
      if (!isSafeMapName(mapName)) {
        sendJson(res, 400, { error: 'Valid mapName is required' });
        return;
      }
      const blender = findBlenderExe();
      if (!blender) {
        sendJson(res, 500, { error: 'blender.exe not found' });
        return;
      }
      const exportDir = path.join(DATA_DIR, mapName, 'export');
      await writeConfig({ ...cfg, exportDir });
      spawn(blender, ['--python', path.join(PROJECT_ROOT, 'blender', 'import_mmod_replays.py')], {
        cwd: PROJECT_ROOT,
        detached: true,
        stdio: 'ignore',
      }).unref();
      logLine(`[studio] Launched Blender GUI for ${mapName}`);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/cancel') {
      jobQueue = [];
      if (activeProc) {
        activeProc.kill();
        activeProc = null;
      }
      updateJob({ running: false, type: 'idle', detail: 'Cancelled by user' });
      broadcast('refresh', {});
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/maps/')) {
      const name = decodeURIComponent(pathname.slice('/api/maps/'.length));
      if (!isSafeMapName(name)) {
        sendJson(res, 400, { error: 'Invalid map name' });
        return;
      }
      await fsp.rm(path.join(DATA_DIR, name), { recursive: true, force: true });
      logLine(`[studio] Deleted local cache for ${name}`);
      broadcast('refresh', {});
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/open-renders') {
      await fsp.mkdir(RENDERS_DIR, { recursive: true });
      spawn('explorer.exe', [RENDERS_DIR], { detached: true, stdio: 'ignore' }).unref();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/open-music') {
      await fsp.mkdir(MUSIC_DIR, { recursive: true });
      spawn('explorer.exe', [MUSIC_DIR], { detached: true, stdio: 'ignore' }).unref();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/renders/')) {
      const fname = path.basename(decodeURIComponent(pathname.slice('/api/renders/'.length)));
      if (!fname || fname.includes('..') || !/\.(mp4|mkv|webm)$/i.test(fname)) {
        sendJson(res, 400, { error: 'Invalid video filename' });
        return;
      }
      await fsp.rm(path.join(RENDERS_DIR, fname), { force: true });
      logLine(`[studio] Deleted video ${fname}`);
      broadcast('refresh', {});
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/renders/')) {
      const fname = path.basename(decodeURIComponent(pathname.slice('/renders/'.length)));
      serveVideo(req, res, path.join(RENDERS_DIR, fname));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    sendJson(res, 500, { error: (err as Error).message });
  }
});

async function enqueueRenderNow(mapName: string, cfgOverride: Record<string, unknown> | null): Promise<void> {
  const blender = findBlenderExe();
  if (!blender) {
    logLine('[error] blender.exe not found! Set BLENDER_EXE environment variable.');
    return;
  }
  const exportDir = path.join(DATA_DIR, mapName, 'export');
  const merged = await writeConfig({ ...(cfgOverride ?? {}), exportDir });

  // Determine exact frame range for accurate progress & ETA
  let totalFrames = 3600;
  try {
    const c = JSON.parse(await fsp.readFile(path.join(exportDir, 'cinema.json'), 'utf8'));
    if (Array.isArray(c.frames) && c.frames.length > 0) totalFrames = c.frames.length;
  } catch {}

  const fStart = merged.frameStart ? Math.max(1, Number(merged.frameStart)) : 1;
  const fEnd = merged.frameEnd ? Math.min(totalFrames, Number(merged.frameEnd)) : totalFrames;

  await runSpawnedJob(
    'render',
    mapName,
    process.execPath,
    [path.join(PROJECT_ROOT, 'dist', 'render-parallel.js')],
    { start: fStart, end: fEnd }
  );
}

const shutdown = () => {
  if (activeProc) {
    activeProc.kill();
    activeProc = null;
  }
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  MMod-Replay Studio running at ${url}`);
  console.log(`  Blender detected: ${findBlenderExe() ?? 'NOT FOUND'}\n`);
  if (!process.env.NO_OPEN) {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
});
