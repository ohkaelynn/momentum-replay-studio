import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseReplay,
  readHeader,
  GamemodeName,
  StyleName,
  FL_ONGROUND,
  type PlayerTrack,
} from '@caixax/momtv';
import type { BoardCache, LeaderboardEntry } from './api.js';
import { exportBspGeometry, type MapGeometryManifest } from './bsp.js';

/** Default Hammer units -> Blender meters (1 Hammer unit = 0.75 in = 0.01905 m, Plumber default). */
export const SOURCE_TO_BLENDER_SCALE = 0.01905;

export interface ExtractOptions {
  inputDir: string;
  outDir: string;
  /** Optional board.json path for rank enrichment. Auto-detected if omitted. */
  boardPath?: string;
  /** Keep every Nth tick (default 1 = full tickrate). */
  stride?: number;
  /** Scale factor applied to coordinates (default 0.01905 for meters). */
  scale?: number;
  /** Per-kept-step displacement in Hammer units above which a spline splits (teleport). Default 300. */
  teleportThreshold?: number;
  /** Keep ticks before the timer leaves the start zone. Default false. */
  keepPrestart?: boolean;
  /** Optional filter: maximum run time in seconds. */
  maxTime?: number;
  /** Optional filter: minimum run time in seconds. */
  minTime?: number;
  /** Optional filter: style enum value (0 = Normal). */
  style?: number;
  /** Optional filter: maximum number of runs to export. */
  limit?: number;
  /** FPS for cinema.json camera & HUD telemetry (default 60). */
  fps?: number;
}

interface RawSpline {
  runIndex: number;
  rank: number;
  runTime: number;
  /** Flat [x, y, z, ...] in Blender units (meters). */
  positions: number[];
  /** Horizontal speed in Hammer u/s. */
  speedRaw: number[];
  /** Time in seconds since run t=0. */
  pointTime: number[];
}

export interface RunManifestEntry {
  runIndex: number;
  file: string;
  rank: number;
  playerName: string;
  steamId: string;
  runTime: number;
  tickInterval: number;
  gamemode: string;
  style: string;
  splineStart: number;
  splineCount: number;
  pointCount: number;
  lostFrames: number;
}

export interface ExportManifest {
  version: 1;
  mapName: string;
  scale: number;
  stride: number;
  teleportThreshold: number;
  totalRuns: number;
  totalSplines: number;
  totalPoints: number;
  minRunTime: number;
  maxRunTime: number;
  speedStats: {
    min: number;
    p99: number;
    max: number;
  };
  binaryFile: string;
  cinemaFile: string;
  mapGeometry?: MapGeometryManifest;
  layout: {
    positions: { offset: number; count: number; dtype: 'float32' };
    speedNorm: { offset: number; count: number; dtype: 'float32' };
    speedRaw: { offset: number; count: number; dtype: 'float32' };
    pointTime: { offset: number; count: number; dtype: 'float32' };
    splinePointCounts: { offset: number; count: number; dtype: 'int32' };
    splineRunIndex: { offset: number; count: number; dtype: 'int32' };
    splineRankNorm: { offset: number; count: number; dtype: 'float32' };
    splineRunTime: { offset: number; count: number; dtype: 'float32' };
  };
  runs: RunManifestEntry[];
}

export interface StageEvent {
  stage: number;
  startTime: number;
  endTime: number;
}

export interface CinemaFrame {
  /** Time in seconds from run start. */
  t: number;
  /** WR feet position in meters [x, y, z]. */
  pos: [number, number, number];
  /** WR eye position in meters [x, y, z]. */
  eyePos: [number, number, number];
  /** Smoothed WR first-person angles [pitch, yaw] in degrees. */
  povAngles: [number, number];
  /** Smoothed cinematic chase camera position in meters [x, y, z]. */
  chasePos: [number, number, number];
  /** Smoothed chase camera look-at target in meters [x, y, z]. */
  chaseTarget: [number, number, number];
  /** Clump/pack-following chase camera position in meters [x, y, z]. */
  packChasePos?: [number, number, number];
  /** Clump/pack-following chase camera look-at target in meters [x, y, z]. */
  packChaseTarget?: [number, number, number];
  /** High 45-degree Overhead Spidercam position (wall-proof for bhop mazes!). */
  spiderPos?: [number, number, number];
  /** High 45-degree Overhead Spidercam look-at target. */
  spiderTarget?: [number, number, number];
  /** True on frames where the WR teleported (stage transition) so Blender can cut cleanly. */
  teleport: boolean;
  /** WR horizontal speed (Hammer u/s). */
  speedXY: number;
  /** WR 3D speed (Hammer u/s). */
  speed3D: number;
  /** WR running peak horizontal speed so far (Hammer u/s). */
  peakSpeed: number;
  /** WR horizontal acceleration (u/s per second, smoothed). */
  accel: number;
  /** WR current stage (1-based). */
  stage: number;
  /** Time elapsed inside the current stage (seconds). */
  stageTime: number;
  /** WR physical button bitmask (Jump=2, Duck=4, Forward=8, Back=16, MoveLeft=512, MoveRight=1024). */
  buttons: number;
  /** WR on-ground flag. */
  onGround: boolean;
  /** Number of runs currently active (t < runTime). */
  activeRunners: number;
  /** Number of runs finished (t >= runTime). */
  finishedRunners: number;
  /** Live real-time rank ordering of topTrackers indices [0..N-1] on this frame! */
  liveOrder: number[];
}

export interface LeaderboardHudEntry {
  rank: number;
  playerName: string;
  runTime: number;
  gap: number;
}

export interface TopRunnerTrack {
  rank: number;
  runIndex: number;
  playerName: string;
  runTime: number;
  /** Flat [x, y, z, ...] nametag anchor positions at cinema fps (meters). */
  positions: number[];
  /** Per-frame horizontal speed (Hammer u/s) at cinema fps for live Top-10 HUD speeds! */
  speeds: number[];
  /** Flat [x, y, z, ...] first-person eye positions at cinema fps (meters). */
  eyePositions: number[];
  /** Flat [pitch, yaw, ...] smoothed first-person angles at cinema fps (degrees). */
  povAngles: number[];
  /** Per-frame teleport flags for clean 1-frame cuts. */
  teleports: number[];
}

export interface CinemaData {
  version: 1;
  mapName: string;
  gamemode: string;
  style: string;
  fps: number;
  scale: number;
  totalRuns: number;
  wrPlayer: string;
  wrTime: number;
  wrMaxSpeed: number;
  maxRunTime: number;
  speedP99: number;
  speedMax: number;
  leaderboard: LeaderboardHudEntry[];
  topTrackers: TopRunnerTrack[];
  bounds: {
    min: [number, number, number];
    max: [number, number, number];
    center: [number, number, number];
  };
  stages: StageEvent[];
  frames: CinemaFrame[];
}

interface LeadCandidate {
  rank: number;
  runIndex: number;
  runTime: number;
  playerName: string;
  gamemode: string;
  style: string;
  track: PlayerTrack;
  startTick: number;
  endTick: number;
}

async function loadBoardLookup(boardPath: string): Promise<Map<string, LeaderboardEntry>> {
  const map = new Map<string, LeaderboardEntry>();
  try {
    const raw = await fs.readFile(boardPath, 'utf8');
    const cache = JSON.parse(raw) as BoardCache;
    for (const e of cache.entries) {
      map.set(e.replayHash.toLowerCase(), e);
    }
  } catch {
    // Optional; fine if not present
  }
  return map;
}

function hashFromFilename(filename: string): string | null {
  const m = filename.match(/([0-9a-f]{40})\.(?:mtv|momtv)$/i);
  return m ? m[1].toLowerCase() : null;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 1;
  const sorted = Float32Array.from(values).sort();
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

function lerpAngleDeg(a: number, b: number, t: number): number {
  let diff = ((b - a + 540) % 360) - 180;
  return a + diff * t;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function sampleRunnerTrack(
  cand: LeadCandidate,
  totalFrames: number,
  fps: number,
  scale: number,
  teleportThresholdRaw: number,
  includePov: boolean
): {
  positions: number[];
  speeds: number[];
  progress: number[];
  eyePositions: number[];
  povAngles: number[];
  teleports: number[];
} {
  const data = cand.track.data;
  const dt = cand.track.tickInterval;
  const positions = new Array<number>(totalFrames * 3);
  const speeds = new Array<number>(totalFrames);
  const progress = new Array<number>(totalFrames);
  const eyePositions = includePov ? new Array<number>(totalFrames * 3) : [];
  const povAngles = includePov ? new Array<number>(totalFrames * 2) : [];
  const teleports = includePov ? new Array<number>(totalFrames) : [];

  // Precompute per-tick stage index + cumulative 3D distance within each stage for physically accurate live rank order!
  const tickCount = cand.endTick - cand.startTick + 1;
  const tickStage = new Int32Array(tickCount);
  const tickStageDist = new Float32Array(tickCount);
  const stageTotalDist: number[] = [0];

  let curStage = 0;
  let curDist = 0;
  let pX = data[cand.startTick * 9];
  let pY = data[cand.startTick * 9 + 1];
  let pZ = data[cand.startTick * 9 + 2];
  let lastStageTick = 0;

  for (let i = 0; i < tickCount; i++) {
    const t = cand.startTick + i;
    const b = t * 9;
    const x = data[b], y = data[b + 1], z = data[b + 2];
    if (i > 0 && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      const d = Math.hypot(x - pX, y - pY, z - pZ);
      if (d > teleportThresholdRaw && (i - lastStageTick) * dt > 0.25) {
        stageTotalDist[curStage] = Math.max(1, curDist);
        curStage++;
        stageTotalDist.push(0);
        curDist = 0;
        lastStageTick = i;
      } else if (d <= teleportThresholdRaw) {
        curDist += d;
      }
      pX = x; pY = y; pZ = z;
    }
    tickStage[i] = curStage;
    tickStageDist[i] = curDist;
  }
  stageTotalDist[curStage] = Math.max(1, curDist);

  let smoothPitch = 0;
  let smoothYaw = 0;
  let prevRawX = 0;
  let prevRawY = 0;
  let prevRawZ = 0;
  let inited = false;

  for (let f = 0; f < totalFrames; f++) {
    const sec = f / fps;
    const tickFloat = cand.startTick + sec / dt;
    const t0 = Math.max(cand.startTick, Math.min(cand.endTick, Math.floor(tickFloat)));
    const t1 = Math.max(cand.startTick, Math.min(cand.endTick, t0 + 1));
    const frac = Math.max(0, Math.min(1, tickFloat - t0));
    const b0 = t0 * 9;
    const b1 = t1 * 9;
    const x0 = data[b0], y0 = data[b0 + 1], z0 = data[b0 + 2];
    const x1 = data[b1], y1 = data[b1 + 1], z1 = data[b1 + 2];
    const step = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    const a = step > teleportThresholdRaw ? 0 : frac;
    const rx = x0 + (x1 - x0) * a;
    const ry = y0 + (y1 - y0) * a;
    const rz = z0 + (z1 - z0) * a;
    const vx = data[b0 + 5] + (data[b1 + 5] - data[b0 + 5]) * a;
    const vy = data[b0 + 6] + (data[b1 + 6] - data[b0 + 6]) * a;
    const viewZ = data[b0 + 8] || 64;

    positions[f * 3] = round3(rx * scale);
    positions[f * 3 + 1] = round3(ry * scale);
    positions[f * 3 + 2] = round3((rz + viewZ + 26) * scale);
    speeds[f] = Math.round(Math.hypot(vx, vy));

    if (sec >= cand.runTime) {
      // Finished runners lock into exact final finish order above all still-racing runners
      progress[f] = 10000.0 - cand.runTime;
    } else {
      const ti = Math.max(0, Math.min(tickCount - 1, t0 - cand.startTick));
      const st = tickStage[ti];
      const stFrac = Math.min(0.9999, tickStageDist[ti] / stageTotalDist[st]);
      progress[f] = st + stFrac;
    }

    if (includePov) {
      const tp = inited && Math.hypot(rx - prevRawX, ry - prevRawY, rz - prevRawZ) > teleportThresholdRaw;
      const p0 = data[b0 + 3], yw0 = data[b0 + 4];
      const p1 = data[b1 + 3], yw1 = data[b1 + 4];
      const pitch = p0 + (p1 - p0) * a;
      const yaw = lerpAngleDeg(yw0, yw1, a);
      if (!inited || tp) {
        smoothPitch = pitch;
        smoothYaw = yaw;
        inited = true;
      } else {
        smoothPitch += (pitch - smoothPitch) * 0.45;
        smoothYaw = lerpAngleDeg(smoothYaw, yaw, 0.45);
      }
      prevRawX = rx;
      prevRawY = ry;
      prevRawZ = rz;

      eyePositions[f * 3] = round3(rx * scale);
      eyePositions[f * 3 + 1] = round3(ry * scale);
      eyePositions[f * 3 + 2] = round3((rz + viewZ) * scale);
      povAngles[f * 2] = round3(smoothPitch);
      povAngles[f * 2 + 1] = round3(smoothYaw);
      teleports[f] = tp ? 1 : 0;
    }
  }
  return { positions, speeds, progress, eyePositions, povAngles, teleports };
}

function buildCinemaData(
  lead: LeadCandidate,
  topCandidates: LeadCandidate[],
  mapName: string,
  runs: RunManifestEntry[],
  fps: number,
  scale: number,
  teleportThresholdRaw: number,
  speedP99: number,
  speedMax: number,
  boundsMin: [number, number, number],
  boundsMax: [number, number, number]
): CinemaData {
  const track = lead.track;
  const dt = track.tickInterval;
  const data = track.data;
  const maxRunTime = Math.max(...runs.map((r) => r.runTime));
  // Extend cinema 5 seconds past WR finish so the Top-10 pack crosses the line live instead of freezing at 1 FIN!
  const tailSec = Math.min(8.0, Math.max(4.5, (topCandidates[Math.min(9, topCandidates.length - 1)]?.runTime ?? lead.runTime) - lead.runTime + 1.5));
  const totalFrames = Math.max(2, Math.ceil((lead.runTime + tailSec) * fps) + 1);

  // Detect stage transitions (teleports) along the WR track in raw ticks
  const stageStartTimes: number[] = [0];
  let prevX = data[lead.startTick * 9];
  let prevY = data[lead.startTick * 9 + 1];
  let prevZ = data[lead.startTick * 9 + 2];

  for (let t = lead.startTick + 1; t <= lead.endTick; t++) {
    const b = t * 9;
    const x = data[b];
    const y = data[b + 1];
    const z = data[b + 2];
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      const dist = Math.hypot(x - prevX, y - prevY, z - prevZ);
      if (dist > teleportThresholdRaw) {
        const sec = (t - lead.startTick) * dt;
        // Avoid double-triggering within 0.25s
        if (sec - stageStartTimes[stageStartTimes.length - 1] > 0.25) {
          stageStartTimes.push(sec);
        }
      }
      prevX = x;
      prevY = y;
      prevZ = z;
    }
  }

  const stages: StageEvent[] = stageStartTimes.map((st, idx) => ({
    stage: idx + 1,
    startTime: round3(st),
    endTime: round3(idx + 1 < stageStartTimes.length ? stageStartTimes[idx + 1] : lead.runTime),
  }));

  const runTimes = runs.map((r) => r.runTime);
  const frames: CinemaFrame[] = [];

  // Exponential smoothing state for cinematic chase & POV cameras
  let smoothChaseX = 0;
  let smoothChaseY = 0;
  let smoothChaseZ = 0;
  let smoothTargetX = 0;
  let smoothTargetY = 0;
  let smoothTargetZ = 0;
  let smoothPitch = 0;
  let smoothYaw = 0;
  let smoothDirX = 1;
  let smoothDirY = 0;
  let smoothDirZ = 0;
  let initialized = false;
  let lastStage = 1;

  // Tighter, collision-friendlier chase cam (less clipping on tight pillars/walls!)
  const CHASE_BACK_M = 5.6;
  const CHASE_UP_M = 2.2;
  const LOOK_AHEAD_M = 4.6;

  let peakSpeedSoFar = 0;
  let prevSpeedXY = 0;
  let smoothAccel = 0;

  for (let f = 0; f < totalFrames; f++) {
    const sec = f / fps;
    const tickFloat = lead.startTick + sec / dt;
    const t0 = Math.max(lead.startTick, Math.min(lead.endTick, Math.floor(tickFloat)));
    const t1 = Math.max(lead.startTick, Math.min(lead.endTick, t0 + 1));
    const frac = Math.max(0, Math.min(1, tickFloat - t0));

    const b0 = t0 * 9;
    const b1 = t1 * 9;

    const x0 = data[b0], y0 = data[b0 + 1], z0 = data[b0 + 2];
    const x1 = data[b1], y1 = data[b1 + 1], z1 = data[b1 + 2];
    const stepDist = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    const snapLerp = stepDist > teleportThresholdRaw ? 0 : frac;

    const x = x0 + (x1 - x0) * snapLerp;
    const y = y0 + (y1 - y0) * snapLerp;
    const z = z0 + (z1 - z0) * snapLerp;

    const pitch0 = data[b0 + 3], yaw0 = data[b0 + 4];
    const pitch1 = data[b1 + 3], yaw1 = data[b1 + 4];
    const pitch = pitch0 + (pitch1 - pitch0) * snapLerp;
    const yaw = lerpAngleDeg(yaw0, yaw1, snapLerp);

    const vx = data[b0 + 5] + (data[b1 + 5] - data[b0 + 5]) * snapLerp;
    const vy = data[b0 + 6] + (data[b1 + 6] - data[b0 + 6]) * snapLerp;
    const vz = data[b0 + 7] + (data[b1 + 7] - data[b0 + 7]) * snapLerp;
    const viewOffZ = data[b0 + 8] || 64;

    const px = x * scale;
    const py = y * scale;
    const pz = z * scale;
    const eyeZ = (z + viewOffZ) * scale;

    const speedXY = Math.hypot(vx, vy);
    const speed3D = Math.hypot(vx, vy, vz);

    // Determine current stage & stage elapsed time
    let stage = 1;
    let stageStartSec = 0;
    for (let s = stages.length - 1; s >= 0; s--) {
      if (sec >= stages[s].startTime - 1e-4) {
        stage = stages[s].stage;
        stageStartSec = stages[s].startTime;
        break;
      }
    }

    if (speedXY > peakSpeedSoFar) peakSpeedSoFar = speedXY;
    const rawAccel = f === 0 ? 0 : (speedXY - prevSpeedXY) * fps;
    smoothAccel += (rawAccel - smoothAccel) * 0.15;
    prevSpeedXY = speedXY;

    const teleport = initialized && (stage !== lastStage || stepDist > teleportThresholdRaw);
    lastStage = stage;

    // Desired travel direction: use horizontal velocity if moving, else eye yaw
    let dirX: number;
    let dirY: number;
    let dirZ: number;
    if (speedXY > 80) {
      const inv = 1 / Math.max(1, speed3D);
      dirX = vx * inv;
      dirY = vy * inv;
      dirZ = Math.max(-0.45, Math.min(0.35, vz * inv));
    } else {
      const yawRad = (yaw * Math.PI) / 180;
      dirX = Math.cos(yawRad);
      dirY = Math.sin(yawRad);
      dirZ = 0;
    }

    if (!initialized || teleport) {
      smoothDirX = dirX;
      smoothDirY = dirY;
      smoothDirZ = dirZ;
      smoothChaseX = px - dirX * CHASE_BACK_M;
      smoothChaseY = py - dirY * CHASE_BACK_M;
      smoothChaseZ = eyeZ + CHASE_UP_M - dirZ * 1.5;
      smoothTargetX = px + dirX * LOOK_AHEAD_M;
      smoothTargetY = py + dirY * LOOK_AHEAD_M;
      smoothTargetZ = eyeZ + dirZ * 1.5;
      smoothPitch = pitch;
      smoothYaw = yaw;
      initialized = true;
    } else {
      // Smooth ONLY direction vector -> zero velocity lag / zero rubber-banding at 3,500+ u/s!
      const dirAlpha = 0.075;
      smoothDirX += (dirX - smoothDirX) * dirAlpha;
      smoothDirY += (dirY - smoothDirY) * dirAlpha;
      smoothDirZ += (dirZ - smoothDirZ) * dirAlpha;
      const dLen = Math.hypot(smoothDirX, smoothDirY, smoothDirZ) || 1;
      smoothDirX /= dLen;
      smoothDirY /= dLen;
      smoothDirZ /= dLen;

      smoothChaseX = px - smoothDirX * CHASE_BACK_M;
      smoothChaseY = py - smoothDirY * CHASE_BACK_M;
      smoothChaseZ = eyeZ + CHASE_UP_M - smoothDirZ * 1.2;

      smoothTargetX = px + smoothDirX * LOOK_AHEAD_M;
      smoothTargetY = py + smoothDirY * LOOK_AHEAD_M;
      smoothTargetZ = eyeZ + smoothDirZ * 1.2;

      // Subtle smoothing on POV mouse angles so fast flicks feel cinematic
      const povAlpha = 0.35;
      smoothPitch += (pitch - smoothPitch) * povAlpha;
      smoothYaw = lerpAngleDeg(smoothYaw, yaw, povAlpha);
    }

    let finishedRunners = 0;
    for (let r = 0; r < runTimes.length; r++) {
      if (sec >= runTimes[r]) finishedRunners++;
    }

    frames.push({
      t: round3(sec),
      pos: [round3(px), round3(py), round3(pz)],
      eyePos: [round3(px), round3(py), round3(eyeZ)],
      povAngles: [round3(smoothPitch), round3(smoothYaw)],
      chasePos: [round3(smoothChaseX), round3(smoothChaseY), round3(smoothChaseZ)],
      chaseTarget: [round3(smoothTargetX), round3(smoothTargetY), round3(smoothTargetZ)],
      teleport,
      speedXY: Math.round(speedXY),
      speed3D: Math.round(speed3D),
      peakSpeed: Math.round(peakSpeedSoFar),
      accel: Math.round(smoothAccel),
      stage,
      stageTime: round3(Math.max(0, sec - stageStartSec)),
      buttons: track.buttons[t0] ?? 0,
      onGround: ((track.flags[t0] ?? 0) & FL_ONGROUND) !== 0,
      activeRunners: runTimes.length - finishedRunners,
      finishedRunners,
      liveOrder: [],
    });
  }

  // Top 10 fastest runs for live dynamic leaderboard + live per-player speeds + floating 3D nametags
  const sortedRuns = [...runs].sort((a, b) => a.runTime - b.runTime);
  const wrTimeVal = sortedRuns[0]?.runTime ?? lead.runTime;
  const leaderboard: LeaderboardHudEntry[] = sortedRuns.slice(0, 10).map((r) => ({
    rank: r.rank,
    playerName: r.playerName,
    runTime: round3(r.runTime),
    gap: round3(Math.max(0, r.runTime - wrTimeVal)),
  }));

  const sampledTop = topCandidates.slice(0, 10).map((c) => ({
    cand: c,
    sampled: sampleRunnerTrack(c, totalFrames, fps, scale, teleportThresholdRaw, false),
  }));

  const topTrackers: TopRunnerTrack[] = sampledTop.map(({ cand, sampled }) => ({
    rank: cand.rank,
    runIndex: cand.runIndex,
    playerName: cand.playerName,
    runTime: round3(cand.runTime),
    positions: sampled.positions,
    speeds: sampled.speeds,
    eyePositions: [],
    povAngles: [],
    teleports: [],
  }));

  // Compute physically-accurate live race order AND future-lookahead anti-bob Broadcast Drone camera!
  const nTop = sampledTop.length;
  let lastOrder = Array.from({ length: nTop }, (_, i) => i);

  // Split timeline into contiguous non-teleport stage segments so lookahead & Z-glide NEVER cross teleports!
  const segments: Array<[number, number]> = [];
  let segStart = 0;
  for (let f = 1; f < totalFrames; f++) {
    if (frames[f].teleport) {
      segments.push([segStart, f - 1]);
      segStart = f;
    }
  }
  segments.push([segStart, totalFrames - 1]);

  // Path-Arc Follow Camera: camera rides ALONG the actual recorded path ~0.45s behind the pack!
  // Because players physically traversed that path, it is GUARANTEED inside the corridor and NEVER cuts through 180° U-turn walls!
  const glideX = new Float64Array(totalFrames);
  const glideY = new Float64Array(totalFrames);
  const glideZ = new Float64Array(totalFrames);

  const xyWin = Math.max(4, Math.round(fps * 0.22));  // ±0.22s kills strafe jitter without cutting across U-turn walls!
  const zWin = Math.max(8, Math.round(fps * 0.65));   // ±0.65s kills bhop jump-bob!

  for (const [s0, s1] of segments) {
    for (let f = s0; f <= s1; f++) {
      const xya = Math.max(s0, f - xyWin);
      const xyb = Math.min(s1, f + xyWin);
      let xSum = 0, ySum = 0;
      for (let k = xya; k <= xyb; k++) {
        xSum += frames[k].eyePos[0];
        ySum += frames[k].eyePos[1];
      }
      const xyCnt = xyb - xya + 1;
      glideX[f] = xSum / xyCnt;
      glideY[f] = ySum / xyCnt;

      const za = Math.max(s0, f - zWin);
      const zb = Math.min(s1, f + zWin);
      let zSum = 0;
      for (let k = za; k <= zb; k++) zSum += frames[k].eyePos[2];
      glideZ[f] = zSum / (zb - za + 1);
    }
  }

  // Map each frame to its segment bounds so path-arc lookup never crosses a teleport
  const segStartOf = new Int32Array(totalFrames);
  const segEndOf = new Int32Array(totalFrames);
  for (const [s0, s1] of segments) {
    for (let f = s0; f <= s1; f++) {
      segStartOf[f] = s0;
      segEndOf[f] = s1;
    }
  }

  // Walk backwards along the actual smoothed path until reaching target arc distance (e.g. 5.5m)
  const walkPathBack = (f: number, targetDistM: number): [number, number, number] => {
    const s0 = segStartOf[f];
    let acc = 0;
    let k = f;
    while (k > s0 && acc < targetDistM) {
      const d = Math.hypot(
        glideX[k] - glideX[k - 1],
        glideY[k] - glideY[k - 1],
        glideZ[k] - glideZ[k - 1]
      );
      acc += d;
      k--;
    }
    if (acc < 1.5 && k === s0) {
      // Near stage start: step slightly back along initial direction so camera isn't inside #1
      const s1 = segEndOf[f];
      const fFwd = Math.min(s1, f + Math.round(fps * 0.4));
      let fx = glideX[fFwd] - glideX[f];
      let fy = glideY[fFwd] - glideY[f];
      const fl = Math.hypot(fx, fy) || 1;
      fx /= fl; fy /= fl;
      const need = Math.max(0, targetDistM - acc);
      return [glideX[k] - fx * need, glideY[k] - fy * need, glideZ[k]];
    }
    return [glideX[k], glideY[k], glideZ[k]];
  };

  // Walk forwards along the actual smoothed path until reaching target look-ahead distance
  const walkPathAhead = (f: number, targetDistM: number): [number, number, number] => {
    const s1 = segEndOf[f];
    let acc = 0;
    let k = f;
    while (k < s1 && acc < targetDistM) {
      const d = Math.hypot(
        glideX[k + 1] - glideX[k],
        glideY[k + 1] - glideY[k],
        glideZ[k + 1] - glideZ[k]
      );
      acc += d;
      k++;
    }
    return [glideX[k], glideY[k], glideZ[k]];
  };

  let smoothSpread = 0;
  let pInited = false;

  for (let f = 0; f < totalFrames; f++) {
    // Re-sort every 10 frames OR whenever anyone crosses the finish line
    const anyJustFinished = sampledTop.some(({ cand }) => Math.abs(f / fps - cand.runTime) < 0.12);
    if (f % 10 === 0 || anyJustFinished) {
      lastOrder = Array.from({ length: nTop }, (_, i) => i).sort(
        (a, b) => sampledTop[b].sampled.progress[f] - sampledTop[a].sampled.progress[f]
      );
    }
    frames[f].liveOrder = lastOrder;

    const fr = frames[f];
    const [lx, ly, lz] = fr.eyePos;

    // Strict #1 Lead Path-Arc camera
    const [lbx, lby, lbz] = walkPathBack(f, 4.8);
    const [lfx, lfy, lfz] = walkPathAhead(f, 4.0);
    fr.chasePos = [round3(lbx), round3(lby), round3(lbz + 1.9)];
    fr.chaseTarget = [round3(lfx), round3(lfy), round3(lfz - 0.2)];

    // Pack/Clump Path-Arc Drone camera (rides directly along the open lane behind the pack!)
    let spreadSum = 0, spreadW = 0;
    for (let i = 0; i < nTop; i++) {
      const posArr = sampledTop[i].sampled.positions;
      const rx = posArr[f * 3], ry = posArr[f * 3 + 1], rz = posArr[f * 3 + 2] - 0.5;
      const dist = Math.hypot(rx - lx, ry - ly, rz - lz);
      const g = Math.exp(-((dist / 15.0) ** 2));
      if (g > 0.04) {
        const w = g * (i < 5 ? 0.9 : 0.55);
        spreadSum += dist * w;
        spreadW += w;
      }
    }
    const rawSpread = Math.min(6.0, spreadW > 0 ? spreadSum / spreadW : 0);
    if (!pInited || fr.teleport) {
      smoothSpread = rawSpread;
      pInited = true;
    } else {
      smoothSpread += (rawSpread - smoothSpread) * 0.04;
    }

    const packBack = 4.6 + smoothSpread * 0.18;  // 4.6m–5.7m along actual open path!
    const packUp = 1.75 + smoothSpread * 0.06;   // 1.75m–2.1m: crisp overview inside corridor!
    const [pbx, pby, pbz] = walkPathBack(f, packBack);
    const [pfx, pfy, pfz] = walkPathAhead(f, 1.8);

    fr.packChasePos = [round3(pbx), round3(pby), round3(pbz + packUp)];
    fr.packChaseTarget = [round3(pfx), round3(pfy), round3(pfz - 0.30)];

    // High Overhead Spidercam (+7.2m up, -5.2m back along smooth course tangent):
    // Floats ABOVE corridor walls so 180° hairpin mazes NEVER block the view of the pack or jump blocks!
    const [sbx, sby] = walkPathBack(f, 5.2);
    const [sfx, sfy] = walkPathAhead(f, 2.2);
    fr.spiderPos = [round3(sbx), round3(sby), round3(glideZ[f] + 7.2)];
    fr.spiderTarget = [round3(sfx), round3(sfy), round3(glideZ[f] - 0.4)];
  }

  return {
    version: 1,
    mapName,
    gamemode: lead.gamemode,
    style: lead.style,
    fps,
    scale,
    totalRuns: runs.length,
    wrPlayer: lead.playerName,
    wrTime: round3(lead.runTime),
    wrMaxSpeed: Math.round(peakSpeedSoFar),
    maxRunTime: round3(maxRunTime),
    speedP99: Math.round(speedP99),
    speedMax: Math.round(speedMax),
    leaderboard,
    topTrackers,
    bounds: {
      min: [round3(boundsMin[0]), round3(boundsMin[1]), round3(boundsMin[2])],
      max: [round3(boundsMax[0]), round3(boundsMax[1]), round3(boundsMax[2])],
      center: [
        round3((boundsMin[0] + boundsMax[0]) * 0.5),
        round3((boundsMin[1] + boundsMax[1]) * 0.5),
        round3((boundsMin[2] + boundsMax[2]) * 0.5),
      ],
    },
    stages,
    frames,
  };
}

export async function extractReplays(opts: ExtractOptions): Promise<ExportManifest> {
  const stride = Math.max(1, opts.stride ?? 1);
  const scale = opts.scale ?? SOURCE_TO_BLENDER_SCALE;
  const teleportThresholdRaw = opts.teleportThreshold ?? 300;
  const teleportThreshold = teleportThresholdRaw * Math.max(1, stride * 0.75);
  const keepPrestart = opts.keepPrestart ?? false;
  const fps = Math.max(24, opts.fps ?? 60);

  // Locate board.json if present (either explicit or parent of replays/)
  const boardPath =
    opts.boardPath ?? path.join(path.dirname(opts.inputDir), 'board.json');
  const boardByHash = await loadBoardLookup(boardPath);

  const dirEntries = await fs.readdir(opts.inputDir);
  const mtvFiles = dirEntries
    .filter((f) => /\.(mtv|momtv)$/i.test(f))
    .sort();

  if (mtvFiles.length === 0) {
    throw new Error(`No .mtv/.momtv files found in ${opts.inputDir}`);
  }

  console.log(`[extract] Found ${mtvFiles.length} replay files in ${opts.inputDir}`);

  const runs: RunManifestEntry[] = [];
  const splines: RawSpline[] = [];
  const allSpeeds: number[] = [];

  let mapName = '';
  let failedCount = 0;
  let filteredCount = 0;
  const topCandidates: LeadCandidate[] = [];

  const boundsMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const boundsMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (let i = 0; i < mtvFiles.length; i++) {
    if (opts.limit && runs.length >= opts.limit) break;

    const file = mtvFiles[i];
    const fullPath = path.join(opts.inputDir, file);
    const bytes = new Uint8Array(await fs.readFile(fullPath));

    let header;
    try {
      header = readHeader(bytes);
    } catch (err) {
      failedCount++;
      console.warn(`\n[warn] Header failed for ${file}: ${(err as Error).message}`);
      continue;
    }

    if (opts.style !== undefined && header.style !== opts.style) {
      filteredCount++;
      continue;
    }
    if (opts.minTime !== undefined && header.runTime < opts.minTime) {
      filteredCount++;
      continue;
    }
    if (opts.maxTime !== undefined && header.runTime > opts.maxTime) {
      filteredCount++;
      continue;
    }

    let replay;
    let track;
    try {
      replay = parseReplay(bytes);
      track = replay.toTrack();
    } catch (err) {
      failedCount++;
      console.warn(`\n[warn] Decode failed for ${file}: ${(err as Error).message}`);
      continue;
    }

    if (track.frameCount < 2) {
      filteredCount++;
      continue;
    }
    if (track.stats.lostFrames > track.frameCount * 0.25) {
      filteredCount++;
      console.warn(
        `\n[warn] Skipping ${file}: too many lost frames (${track.stats.lostFrames}/${track.frameCount})`
      );
      continue;
    }

    if (!mapName) mapName = header.mapName;

    const startTick = keepPrestart ? 0 : Math.max(0, Math.min(track.startTick, track.frameCount - 2));
    const expectedTicks = Math.ceil(header.runTime / track.tickInterval) + 2;
    const endTick = keepPrestart
      ? track.frameCount - 1
      : Math.min(track.frameCount - 1, startTick + expectedTicks);

    const hash = hashFromFilename(file);
    const boardEntry = hash ? boardByHash.get(hash) : undefined;
    const runIndex = runs.length;
    const rank = boardEntry?.rank ?? runIndex + 1;
    const playerName = boardEntry?.playerName ?? header.playerName;
    const gamemodeName = GamemodeName[header.gamemode] ?? String(header.gamemode);
    const styleName = StyleName[header.style] ?? String(header.style);
    const splineStart = splines.length;

    // Keep top 10 fastest runs in memory for Lead Camera + Multi-POV + Top-10 live speeds + 3D nametags
    if (topCandidates.length < 10 || header.runTime < topCandidates[topCandidates.length - 1].runTime) {
      topCandidates.push({
        rank,
        runIndex,
        runTime: header.runTime,
        playerName,
        gamemode: gamemodeName,
        style: styleName,
        track,
        startTick,
        endTick,
      });
      topCandidates.sort((a, b) => a.runTime - b.runTime);
      if (topCandidates.length > 10) topCandidates.pop();
    }

    let current: RawSpline | null = null;
    let prevX = 0;
    let prevY = 0;
    let prevZ = 0;
    let runPoints = 0;

    const pushCurrent = () => {
      if (current && current.speedRaw.length >= 2) {
        splines.push(current);
        runPoints += current.speedRaw.length;
      }
      current = null;
    };

    const data = track.data;
    const dt = track.tickInterval;

    for (let t = startTick; t <= endTick; t += stride) {
      const base = t * 9;
      const x = data[base];
      const y = data[base + 1];
      const z = data[base + 2];
      const vx = data[base + 5];
      const vy = data[base + 6];

      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        pushCurrent();
        continue;
      }

      if (current !== null) {
        const dx = x - prevX;
        const dy = y - prevY;
        const dz = z - prevZ;
        const dist = Math.hypot(dx, dy, dz);
        if (dist > teleportThreshold) {
          pushCurrent();
        }
      }

      if (current === null) {
        current = {
          runIndex,
          rank,
          runTime: header.runTime,
          positions: [],
          speedRaw: [],
          pointTime: [],
        };
      }

      const sx = x * scale;
      const sy = y * scale;
      const sz = z * scale;
      if (sx < boundsMin[0]) boundsMin[0] = sx;
      if (sy < boundsMin[1]) boundsMin[1] = sy;
      if (sz < boundsMin[2]) boundsMin[2] = sz;
      if (sx > boundsMax[0]) boundsMax[0] = sx;
      if (sy > boundsMax[1]) boundsMax[1] = sy;
      if (sz > boundsMax[2]) boundsMax[2] = sz;

      const speedXY = Math.hypot(vx, vy);
      current.positions.push(sx, sy, sz);
      current.speedRaw.push(speedXY);
      current.pointTime.push((t - startTick) * dt);
      allSpeeds.push(speedXY);

      prevX = x;
      prevY = y;
      prevZ = z;
    }

    // Ensure final tick of run is captured if stride skipped it
    if ((endTick - startTick) % stride !== 0 && current !== null) {
      const base = endTick * 9;
      const x = data[base];
      const y = data[base + 1];
      const z = data[base + 2];
      const vx = data[base + 5];
      const vy = data[base + 6];
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        const dist = Math.hypot(x - prevX, y - prevY, z - prevZ);
        if (dist <= teleportThreshold) {
          const speedXY = Math.hypot(vx, vy);
          current.positions.push(x * scale, y * scale, z * scale);
          current.speedRaw.push(speedXY);
          current.pointTime.push((endTick - startTick) * dt);
          allSpeeds.push(speedXY);
        }
      }
    }
    pushCurrent();

    const splineCount = splines.length - splineStart;
    if (splineCount === 0) {
      filteredCount++;
      continue;
    }

    runs.push({
      runIndex,
      file,
      rank,
      playerName,
      steamId: boardEntry?.steamId ?? header.playerSteamId.toString(),
      runTime: header.runTime,
      tickInterval: header.tickInterval,
      gamemode: gamemodeName,
      style: styleName,
      splineStart,
      splineCount,
      pointCount: runPoints,
      lostFrames: track.stats.lostFrames,
    });

    process.stdout.write(
      `\r[extract] Processed ${i + 1}/${mtvFiles.length} (kept: ${runs.length}, splines: ${splines.length}, failed: ${failedCount})`
    );
  }
  console.log('');

  const leadCandidate = topCandidates[0] ?? null;
  if (runs.length === 0 || splines.length === 0 || !leadCandidate) {
    throw new Error('No valid runs remained after extraction and filtering.');
  }

  const times = runs.map((r) => r.runTime);
  const minRunTime = Math.min(...times);
  const maxRunTime = Math.max(...times);
  const timeSpan = Math.max(1e-6, maxRunTime - minRunTime);

  const speedMin = 0;
  const speedP99 = Math.max(1, percentile(allSpeeds, 0.99));
  let speedMax = 0;
  for (const s of allSpeeds) {
    if (s > speedMax) speedMax = s;
  }

  const totalSplines = splines.length;
  const totalPoints = splines.reduce((acc, s) => acc + s.speedRaw.length, 0);

  const positions = new Float32Array(totalPoints * 3);
  const speedNorm = new Float32Array(totalPoints);
  const speedRaw = new Float32Array(totalPoints);
  const pointTime = new Float32Array(totalPoints);
  const splinePointCounts = new Int32Array(totalSplines);
  const splineRunIndex = new Int32Array(totalSplines);
  const splineRankNorm = new Float32Array(totalSplines);
  const splineRunTime = new Float32Array(totalSplines);

  let ptCursor = 0;
  for (let sIdx = 0; sIdx < totalSplines; sIdx++) {
    const s = splines[sIdx];
    const n = s.speedRaw.length;
    splinePointCounts[sIdx] = n;
    splineRunIndex[sIdx] = s.runIndex;
    splineRunTime[sIdx] = s.runTime;
    splineRankNorm[sIdx] = Math.min(1, Math.max(0, (s.runTime - minRunTime) / timeSpan));

    for (let j = 0; j < n; j++) {
      const p3 = (ptCursor + j) * 3;
      const s3 = j * 3;
      positions[p3] = s.positions[s3];
      positions[p3 + 1] = s.positions[s3 + 1];
      positions[p3 + 2] = s.positions[s3 + 2];
      const sr = s.speedRaw[j];
      speedRaw[ptCursor + j] = sr;
      speedNorm[ptCursor + j] = Math.min(1, Math.max(0, (sr - speedMin) / (speedP99 - speedMin)));
      pointTime[ptCursor + j] = s.pointTime[j];
    }
    ptCursor += n;
  }

  const chunks: Array<{ key: keyof ExportManifest['layout']; buf: Buffer; count: number; dtype: 'float32' | 'int32' }> = [
    { key: 'positions', buf: Buffer.from(positions.buffer), count: positions.length, dtype: 'float32' },
    { key: 'speedNorm', buf: Buffer.from(speedNorm.buffer), count: speedNorm.length, dtype: 'float32' },
    { key: 'speedRaw', buf: Buffer.from(speedRaw.buffer), count: speedRaw.length, dtype: 'float32' },
    { key: 'pointTime', buf: Buffer.from(pointTime.buffer), count: pointTime.length, dtype: 'float32' },
    { key: 'splinePointCounts', buf: Buffer.from(splinePointCounts.buffer), count: splinePointCounts.length, dtype: 'int32' },
    { key: 'splineRunIndex', buf: Buffer.from(splineRunIndex.buffer), count: splineRunIndex.length, dtype: 'int32' },
    { key: 'splineRankNorm', buf: Buffer.from(splineRankNorm.buffer), count: splineRankNorm.length, dtype: 'float32' },
    { key: 'splineRunTime', buf: Buffer.from(splineRunTime.buffer), count: splineRunTime.length, dtype: 'float32' },
  ];

  let offset = 0;
  const layout = {} as ExportManifest['layout'];
  for (const c of chunks) {
    layout[c.key] = { offset, count: c.count, dtype: c.dtype } as never;
    offset += c.buf.byteLength;
  }

  await fs.mkdir(opts.outDir, { recursive: true });
  const binName = 'tracks.bin';
  const cinemaName = 'cinema.json';
  const binPath = path.join(opts.outDir, binName);
  const manifestPath = path.join(opts.outDir, 'manifest.json');
  const cinemaPath = path.join(opts.outDir, cinemaName);

  await fs.writeFile(binPath, Buffer.concat(chunks.map((c) => c.buf)));

  const cinema = buildCinemaData(
    leadCandidate,
    topCandidates,
    mapName,
    runs,
    fps,
    scale,
    teleportThresholdRaw,
    speedP99,
    speedMax,
    boundsMin,
    boundsMax
  );
  await fs.writeFile(cinemaPath, JSON.stringify(cinema));

  // If a .bsp exists next to the replays folder (e.g. from `--with-bsp`), export world geometry automatically!
  let mapGeometry: MapGeometryManifest | undefined;
  const candidateBsp = path.join(path.dirname(opts.inputDir), `${mapName}.bsp`);
  try {
    await fs.access(candidateBsp);
    mapGeometry = await exportBspGeometry(candidateBsp, opts.outDir, scale);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[warn] Failed to export BSP geometry (${candidateBsp}): ${(err as Error).message}`);
    }
  }

  const manifest: ExportManifest = {
    version: 1,
    mapName,
    scale,
    stride,
    teleportThreshold,
    totalRuns: runs.length,
    totalSplines,
    totalPoints,
    minRunTime,
    maxRunTime,
    speedStats: {
      min: speedMin,
      p99: Number(speedP99.toFixed(2)),
      max: Number(speedMax.toFixed(2)),
    },
    binaryFile: binName,
    cinemaFile: cinemaName,
    mapGeometry,
    layout,
    runs,
  };

  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  // Write data/LATEST_EXPORT.txt so Blender automatically loads the most recent export without path edits
  const latestPointer = path.resolve(opts.outDir, '..', '..', 'LATEST_EXPORT.txt');
  await fs.writeFile(latestPointer, path.resolve(opts.outDir), 'utf8').catch(() => {});

  console.log(
    `[done] Exported ${runs.length} runs (${totalSplines} splines, ${totalPoints.toLocaleString()} pts, ${(offset / (1024 * 1024)).toFixed(2)} MB)`
  );
  console.log(
    `       WR Lead:   ${cinema.wrPlayer} (${cinema.wrTime.toFixed(2)}s, ${cinema.stages.length} stages, ${cinema.frames.length} cinema frames @ ${fps}fps)`
  );
  console.log(`       Speed P99: ${speedP99.toFixed(1)} u/s (max ${speedMax.toFixed(1)} u/s)`);
  console.log(`       Manifest:  ${manifestPath}`);
  console.log(`       Cinema:    ${cinemaPath}`);

  return manifest;
}
