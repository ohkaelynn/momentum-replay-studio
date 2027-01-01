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
const CONFIG_PATH = path.join(DATA_DIR, 'render_config.json');
const HEADLESS_SCRIPT = path.join(PROJECT_ROOT, 'blender', 'render_headless.py');

const BLENDER_CANDIDATES = [
  process.env.BLENDER_EXE,
  'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Blender\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 5.3\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 5.0\\blender.exe',
  'C:\\Program Files\\Blender Foundation\\Blender 4.4\\blender.exe',
].filter((p): p is string => Boolean(p));

function findBlenderExe(): string {
  for (const p of BLENDER_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('blender.exe not found! Set BLENDER_EXE environment variable.');
}

async function resolveExportDir(cfg: Record<string, unknown>): Promise<string> {
  if (typeof cfg.exportDir === 'string' && cfg.exportDir.trim()) {
    return cfg.exportDir.trim();
  }
  try {
    const latest = (await fsp.readFile(path.join(DATA_DIR, 'LATEST_EXPORT.txt'), 'utf8')).trim();
    if (latest && fs.existsSync(path.join(latest, 'manifest.json'))) return latest;
  } catch {}
  return path.join(DATA_DIR, 'surf_kitsune', 'export');
}

function runCommand(exe: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(exe, args, { cwd: PROJECT_ROOT, windowsHide: true });
    p.stdout.on('data', (d) => process.stdout.write(d));
    p.stderr.on('data', (d) => process.stderr.write(d));
    p.on('close', (code) => resolve(code ?? 1));
  });
}

async function applyPostEffects(
  finalOutPath: string,
  useMotionBlur: unknown,
  musicTrack: unknown,
  musicVolume: unknown,
  musicStart: unknown,
  totalFrames: number,
  fps: number
): Promise<void> {
  const wantBlur = Boolean(useMotionBlur);
  const hasMusic =
    typeof musicTrack === 'string' &&
    musicTrack.trim().length > 0 &&
    fs.existsSync(path.join(MUSIC_DIR, path.basename(musicTrack.trim())));

  if (!wantBlur && !hasMusic) return;

  const startSec = Math.max(0, Number(musicStart ?? 0) || 0);
  const args: string[] = ['-y', '-loglevel', 'error', '-i', finalOutPath];
  if (hasMusic) {
    const musicPath = path.join(MUSIC_DIR, path.basename((musicTrack as string).trim()));
    if (startSec > 0) args.push('-ss', String(startSec));
    args.push('-stream_loop', '-1', '-i', musicPath);
  }
  args.push('-map', '0:v:0');
  if (hasMusic) args.push('-map', '1:a:0');

  if (wantBlur) {
    console.log('[post] Applying crash-free cinematic motion blur (ffmpeg tmix)...');
    args.push('-vf', 'tmix=frames=2:weights=1 0.45', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-c:v', 'copy');
  }

  if (hasMusic) {
    const vol = Math.max(0.1, Math.min(1.5, Number(musicVolume ?? 0.75)));
    const durSec = Math.max(1.0, totalFrames / Math.max(1, fps));
    const fadeOutDur = Math.min(2.2, durSec * 0.35);
    const fadeOutStart = Math.max(0.2, durSec - fadeOutDur).toFixed(2);
    console.log(`[music] Mixing "${path.basename((musicTrack as string).trim())}" (vol ${Math.round(vol * 100)}%, fade-in 0.6s, fade-out ${fadeOutDur.toFixed(1)}s)...`);
    args.push(
      '-c:a', 'aac', '-b:a', '192k',
      '-af', `volume=${vol.toFixed(2)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=${fadeOutDur.toFixed(2)}`,
      '-shortest'
    );
  }

  const tmpOut = `${finalOutPath}.post.mp4`;
  args.push(tmpOut);
  const code = await runCommand('ffmpeg', args);
  if (code === 0 && fs.existsSync(tmpOut)) {
    await fsp.rename(tmpOut, finalOutPath);
    console.log(`[post] Finalized ${path.basename(finalOutPath)}!`);
  } else {
    await fsp.rm(tmpOut, { force: true }).catch(() => {});
    console.error(`[post] ffmpeg post-process failed (code ${code}); kept raw video.`);
  }
}

async function main() {
  let cfg: Record<string, unknown> = {};
  try {
    const raw = (await fsp.readFile(CONFIG_PATH, 'utf8')).replace(/^\uFEFF/, '');
    cfg = JSON.parse(raw) as Record<string, unknown>;
  } catch {}

  const blenderExe = findBlenderExe();
  const exportDir = await resolveExportDir(cfg);
  const manifest = JSON.parse(await fsp.readFile(path.join(exportDir, 'manifest.json'), 'utf8')) as {
    mapName: string;
    totalRuns: number;
    maxRunTime: number;
  };
  let totalCinemaFrames = Math.max(120, Math.ceil((manifest.maxRunTime || 60) * 60));
  try {
    const cinema = JSON.parse(await fsp.readFile(path.join(exportDir, 'cinema.json'), 'utf8')) as {
      frames?: unknown[];
    };
    if (Array.isArray(cinema.frames) && cinema.frames.length > 0) {
      totalCinemaFrames = cinema.frames.length;
    }
  } catch {}

  const frameStart = cfg.frameStart ? Math.max(1, Number(cfg.frameStart)) : 1;
  const frameEnd = cfg.frameEnd ? Math.min(totalCinemaFrames, Number(cfg.frameEnd)) : totalCinemaFrames;
  const totalFrames = Math.max(1, frameEnd - frameStart + 1);

  const requestedWorkers = Number(process.env.MMOD_WORKERS || cfg.workers || 2);
  const workers = Math.max(1, Math.min(4, Math.floor(requestedWorkers)));

  await fsp.mkdir(RENDERS_DIR, { recursive: true });
  const rawName =
    typeof cfg.outputName === 'string' && cfg.outputName.trim()
      ? path.basename(cfg.outputName.trim())
      : `${manifest.mapName}_${manifest.totalRuns}runs.mp4`;
  const finalName = rawName.toLowerCase().endsWith('.mp4') ? rawName : `${rawName}.mp4`;
  const finalOutPath = path.join(RENDERS_DIR, finalName);

  const fps = Number(cfg.fps || 60);

  // Single-worker path
  if (workers <= 1 || totalFrames < workers * 12) {
    console.log(`[render] Single-worker mode: frames ${frameStart}..${frameEnd} -> ${finalOutPath}`);
    const code = await runCommand(blenderExe, ['-b', '--python', HEADLESS_SCRIPT]);
    if (code === 0) {
      await applyPostEffects(finalOutPath, cfg.useMotionBlur, cfg.musicTrack, cfg.musicVolume, cfg.musicStart, totalFrames, fps);
    }
    process.exit(code);
  }

  // Multi-worker parallel chunk rendering!
  const chunkDir = path.join(RENDERS_DIR, `.chunks_${Date.now()}`);
  await fsp.mkdir(chunkDir, { recursive: true });

  const chunks: Array<{ idx: number; start: number; end: number; outPath: string }> = [];
  const baseSize = Math.floor(totalFrames / workers);
  let cur = frameStart;
  for (let i = 0; i < workers; i++) {
    const end = i === workers - 1 ? frameEnd : cur + baseSize - 1;
    chunks.push({
      idx: i,
      start: cur,
      end,
      outPath: path.join(chunkDir, `part_${i}.mp4`),
    });
    cur = end + 1;
  }

  console.log(
    `[parallel] Launching ${workers} Blender workers for ${manifest.mapName} (${totalFrames} frames -> ${finalName})...`
  );
  for (const c of chunks) {
    console.log(`[parallel]   Worker #${c.idx + 1}: frames ${c.start}..${c.end}`);
  }

  const children: ChildProcess[] = [];
  const workerDone = new Array<number>(workers).fill(0);
  let aborted = false;
  let lastLoggedTotal = -1;
  const startedAt = Date.now();

  const killAll = () => {
    aborted = true;
    for (const p of children) {
      try {
        p.kill();
      } catch {}
    }
  };
  process.on('SIGINT', () => {
    killAll();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    killAll();
    process.exit(143);
  });

  const workerPromises = chunks.map(
    (chunk) =>
      new Promise<number>((resolve) => {
        const proc = spawn(blenderExe, ['-b', '--python', HEADLESS_SCRIPT], {
          cwd: PROJECT_ROOT,
          windowsHide: true,
          env: {
            ...process.env,
            MMOD_FRAME_START: String(chunk.start),
            MMOD_FRAME_END: String(chunk.end),
            MMOD_OUTPUT_PATH: chunk.outPath,
          },
        });
        children.push(proc);

        const onData = (buf: Buffer) => {
          const lines = buf.toString('utf8').split(/[\r\n]+/);
          for (const line of lines) {
            const m = line.match(/Video append frame\s+(\d+)/);
            if (m) {
              const fNum = Number(m[1]);
              workerDone[chunk.idx] = Math.max(
                workerDone[chunk.idx],
                Math.min(chunk.end - chunk.start + 1, Math.max(0, fNum - chunk.start + 1))
              );
              const sumDone = workerDone.reduce((a, b) => a + b, 0);
              if (sumDone > lastLoggedTotal && (sumDone % 4 === 0 || sumDone === totalFrames)) {
                lastLoggedTotal = sumDone;
                console.log(`[parallel] frame ${sumDone}/${totalFrames}`);
              }
            } else if (line.includes('Error:') || line.includes('Traceback')) {
              console.error(`[worker #${chunk.idx + 1}] ${line}`);
            }
          }
        };

        proc.stdout.on('data', onData);
        proc.stderr.on('data', onData);
        proc.on('close', (code) => {
          if (code === 0) {
            workerDone[chunk.idx] = chunk.end - chunk.start + 1;
            const sumDone = workerDone.reduce((a, b) => a + b, 0);
            console.log(`[parallel] Worker #${chunk.idx + 1} finished! (${sumDone}/${totalFrames})`);
          } else if (!aborted) {
            console.error(`[parallel] Worker #${chunk.idx + 1} failed with code ${code}; aborting others.`);
            killAll();
          }
          resolve(code ?? 1);
        });
      })
  );

  const codes = await Promise.all(workerPromises);
  if (aborted || codes.some((c) => c !== 0)) {
    await fsp.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
    process.exit(1);
  }

  // Losslessly concatenate all MP4 chunks via ffmpeg (<1s, zero re-encoding!)
  const listPath = path.join(chunkDir, 'concat.txt');
  const listBody = chunks
    .map((c) => `file '${c.outPath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  await fsp.writeFile(listPath, listBody, 'utf8');

  console.log(`[parallel] Stitching ${workers} chunks losslessly with ffmpeg...`);
  const ffCode = await runCommand('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-c',
    'copy',
    finalOutPath,
  ]);

  await fsp.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
  if (ffCode !== 0) {
    console.error(`[parallel] ffmpeg concat failed with code ${ffCode}`);
    process.exit(ffCode);
  }

  await applyPostEffects(finalOutPath, cfg.useMotionBlur, cfg.musicTrack, cfg.musicVolume, cfg.musicStart, totalFrames, fps);

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[parallel] DONE in ${elapsedSec}s! Saved video to: ${finalOutPath}`);
}

main().catch((err) => {
  console.error('[parallel] Fatal:', (err as Error).message);
  process.exit(1);
});
