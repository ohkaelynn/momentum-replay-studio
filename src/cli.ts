import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchMapReplays } from './api.js';
import { extractReplays, SOURCE_TO_BLENDER_SCALE } from './extract.js';

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const cmd = argv[0] ?? 'help';
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { cmd, flags };
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = flags[key];
  if (typeof v !== 'string') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for --${key}: ${v}`);
  return n;
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function printHelp(): void {
  console.log(`
MMod-Replay Visualizer CLI

Commands:
  fetch     Download .mtv replays (and optionally the .bsp map) from Momentum Mod's public API
  extract   Parse .mtv replays into Blender-ready tracks.bin + manifest.json
  pipeline  Run fetch + extract in one step

Examples:
  npm run mmod -- pipeline --map surf_kitsune --top 100 --with-bsp
  npm run mmod -- pipeline --map bhop_eazy --spread 200 --stride 2
  npm run mmod -- fetch --map surf_utopia_njv --top 50 --with-bsp
  npm run mmod -- extract --input data/surf_utopia_njv/replays --out data/surf_utopia_njv/export --stride 2

Fetch options:
  --map <name>          Exact Momentum Mod map name (required)
  --out <dir>           Base data directory (default: ./data)
  --top <n>             Fetch top N leaderboard runs (default: 50)
  --spread <n>          Sample N evenly spaced ranks across the entire leaderboard
  --from <rank>         Starting rank for --top (default: 1)
  --gamemode <id>       Gamemode ID (auto-inferred from map prefix if omitted; 1=Surf, 2=Bhop, 4=Climb, 7=RJ, 8=SJ)
  --track-type <id>     0=Main (default), 1=Stage, 2=Bonus
  --track-num <n>       Track number (default: 1)
  --with-bsp            Also download the map's .bsp file from Momentum Mod CDN
  --clean               Wipe cached replays for this map before fetching

Extract options:
  --input <dir>         Directory containing .mtv files (required for extract)
  --out <dir>           Output directory for manifest.json + tracks.bin
  --stride <n>          Keep every Nth tick (default: 1; use 2-3 for 500+ runs)
  --scale <float>       Coordinate scale factor (default: ${SOURCE_TO_BLENDER_SCALE} = Hammer units -> meters)
  --teleport <units>    Teleport split threshold in Hammer units/step (default: 300)
  --keep-prestart       Keep ticks before the run timer starts
  --style <id>          Filter to a specific style (e.g. 0=Normal)
  --min-time <sec>      Filter out runs faster than <sec>
  --max-time <sec>      Filter out runs slower than <sec>
  --limit <n>           Maximum number of runs to export
`);
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'fetch' || cmd === 'pipeline') {
    const mapName = strFlag(flags, 'map');
    if (!mapName) throw new Error('--map <name> is required');
    const dataDir = path.resolve(strFlag(flags, 'out') ?? 'data');

    if (flags.clean) {
      await fs.rm(path.join(dataDir, mapName, 'replays'), { recursive: true, force: true }).catch(() => {});
      console.log(`[clean] Wiped cached replays for ${mapName}`);
    }

    const board = await fetchMapReplays({
      mapName,
      outDir: dataDir,
      gamemode: numFlag(flags, 'gamemode'),
      trackType: numFlag(flags, 'track-type'),
      trackNum: numFlag(flags, 'track-num'),
      top: numFlag(flags, 'top'),
      spread: numFlag(flags, 'spread'),
      fromRank: numFlag(flags, 'from'),
      withBsp: Boolean(flags['with-bsp']),
    });

    if (cmd === 'pipeline') {
      const mapDir = path.join(dataDir, board.mapName);
      await extractReplays({
        inputDir: path.join(mapDir, 'replays'),
        outDir: path.join(mapDir, 'export'),
        boardPath: path.join(mapDir, 'board.json'),
        stride: numFlag(flags, 'stride'),
        scale: numFlag(flags, 'scale'),
        teleportThreshold: numFlag(flags, 'teleport'),
        keepPrestart: Boolean(flags['keep-prestart']),
        style: numFlag(flags, 'style'),
        minTime: numFlag(flags, 'min-time'),
        maxTime: numFlag(flags, 'max-time'),
        limit: numFlag(flags, 'limit'),
      });
    }
    return;
  }

  if (cmd === 'extract') {
    const input = strFlag(flags, 'input');
    if (!input) throw new Error('--input <dir> is required');
    const inputDir = path.resolve(input);
    const outDir = path.resolve(
      strFlag(flags, 'out') ?? path.join(path.dirname(inputDir), 'export')
    );

    await extractReplays({
      inputDir,
      outDir,
      boardPath: strFlag(flags, 'board'),
      stride: numFlag(flags, 'stride'),
      scale: numFlag(flags, 'scale'),
      teleportThreshold: numFlag(flags, 'teleport'),
      keepPrestart: Boolean(flags['keep-prestart']),
      style: numFlag(flags, 'style'),
      minTime: numFlag(flags, 'min-time'),
      maxTime: numFlag(flags, 'max-time'),
      limit: numFlag(flags, 'limit'),
    });
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`[error] ${(err as Error).message}`);
  process.exit(1);
});
