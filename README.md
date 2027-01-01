# Momentum Replay Studio

Turn Momentum Mod leaderboard runs into Trackmania-style glowing RGB mass-replay cinematics in **Blender 5.3** — **no BSPSource/Plumber required, no OBS/chroma-keying**, with automatic 1:1 `.bsp` + `.vtf` + CS:S/HL2 VPK texture extraction, multi-worker parallel rendering, and 1-click music mixing.

---

## Quick Start — MMod-Replay Studio (Recommended)

First time only: `npm install`

Launch **MMod-Replay Studio** (opens automatically at `http://localhost:3847`):

```powershell
npm run studio
```

Inside the Studio GUI you can:
- **Search Momentum Mod’s live map catalog** (with thumbnails + 1-click showcase chips) and manage your local cached library (`data/<map>/`).
- **Fetch & extract replays + 3D maps** (`Top N` tight packs or `Spread N`, custom tick stride, wipe-and-refetch, automatic `.bsp` download, brush entities, curved displacements, and packed + Steam VPK `.vtf` texture decoding).
- **Configure visuals, cameras & FX** (`data/render_config.json`):
  - **Trails:** Hot-core plasma RGB Rainbow or Speed Heatmap, Comets vs Persistent Ribbons, radius & window.
  - **Cameras:** Path-Corridor Sightline Racing Chase (`Pack / Clump`, `Strict #1 Leader`, or optional `Overhead Spidercam`), Start/Finish hero cams, Apex Fly-By cutaways, and Dynamic Speed FOV.
  - **FX & HUD:** Native Blender 5.3 Neon Bloom, crash-free `ffmpeg` Cinematic Motion Blur, Boxless Esports HUD with drop-shadow, live-reordering Top-10/Top-5 Race Tower (`u/s` → gold splits), and live 3D nametags.
- **Render fast in parallel:** 1–4 headless Blender workers split the timeline and losslessly stitch via `ffmpeg`, with live FPS/ETA, **Batch Render All**, 1-click **`music/` track mixing** (auto fade-in/out + volume control), **Open Folder**, and an **in-app MP4 player**.

---

## CLI Workflow (Alternative)

```powershell
# 1. Fetch + extract replays, 3D .bsp geometry, displacements & textures
npm run run -- --map surf_utopia --top 100

# 2. Render 1080p60 MP4 in parallel via headless Blender 5.3 + ffmpeg
npm run render
```

Other CLI examples:
```powershell
# Spread 100 runs evenly across the leaderboard (wipe old replays first)
npm run run -- --map surf_kitsune --spread 100 --clean

# Auto-detects gamemode from prefix (surf_, bhop_, kz_, rj_, sj_, ahop_, conc_, df_)
npm run run -- --map bhop_eazy --top 100

# Re-extract cached replays/BSP with latest extractor (no API calls)
node dist/cli.js extract --input data/bhop_monster_jam/replays --out data/bhop_monster_jam/export --stride 2
```

---

## Tech Stack & Architecture

| Stage | Module(s) | Technology | What It Does |
| :--- | :--- | :--- | :--- |
| **1. Acquisition** | `src/api.ts`, `src/cli.ts` | Node.js, TypeScript, Momentum Mod API v1 | Polite-paced `.mtv` replay & `.bsp` downloader with resumable local caching |
| **2. Telemetry** | `src/extract.ts` | `@caixax/momtv` (LZMA/Zstd) | Decodes exact tick positions/velocities, splits on teleports, exports `tracks.bin`, `manifest.json`, and 60 FPS `cinema.json` (live rank order, speeds, stages) |
| **3. 3D Map & Textures** | `src/bsp.ts`, `src/vtf.ts`, `src/vpk.ts` | Pure-TS VBSP v20–v25, VPK v1/v2, VTF v7.0–v7.6 (`AXC` Zstd + DXT1/3/5), PNG encoder | Extracts `worldspawn`, all visible brush entities (`func_bhop`, `func_illusionary`, `func_wall`, etc.), curved displacement terrain, exact Source UVs, and decodes `.vtf` textures from BSP Lump 40 + auto-mounted Steam CS:S/HL2/Momentum Mod VPKs |
| **4. 3D Scene & Rendering** | `blender/import_mmod_replays.py`, `blender/render_headless.py` | Blender 5.3 (`bpy`), NumPy, Geometry Nodes, EEVEE, Compositor Glare | Builds single-mesh plasma-core trails, Path-Corridor Sightline cameras, Dynamic Speed FOV, Neon Bloom, Twilight sky, and split `pre`/`post` native HUD + 3D nametags |
| **5. Parallel Orchestrator & Studio** | `src/render-parallel.ts`, `src/studio-server.ts`, `studio/index.html` | Node HTTP/SSE, multi-process Blender workers, `ffmpeg` | Splits frames across 1–4 parallel Blender workers, losslessly stitches MP4 chunks, applies crash-free `tmix` motion blur + music track fade-in/out, and serves the local web dashboard |

---

## Project Layout

```text
MMod-Replay/
├── src/
│   ├── api.ts              # Momentum Mod v1 API + CDN client
│   ├── extract.ts          # .mtv -> tracks.bin + manifest.json + cinema.json
│   ├── bsp.ts              # VBSP worldspawn + brush entities + displacements + UVs
│   ├── vtf.ts              # Pakfile ZIP (Stored/Deflate/LZMA) + VMT + VTF 7.0–7.6 (Zstd AXC / DXT) -> PNG
│   ├── vpk.ts              # Auto-mounted Steam/CS:S/HL2/Momentum Mod VPK v1/v2 reader
│   ├── cli.ts              # CLI entry point (fetch / extract / pipeline)
│   ├── render-parallel.ts  # 1–4 worker parallel Blender chunk renderer + ffmpeg stitch/blur/music
│   └── studio-server.ts    # Local HTTP + SSE Studio backend
├── studio/index.html       # MMod-Replay Studio web dashboard
├── blender/
│   ├── import_mmod_replays.py  # Blender 5.3 scene, trails, cameras, bloom & native HUD builder
│   └── render_headless.py      # Headless animation render wrapper
├── music/                  # Drop .mp3/.wav/.flac tracks here for 1-click Studio mixing
├── data/<map>/             # Cached replays, .bsp, and export/ (git-ignored)
└── renders/                # Final 1080p60/1440p60 MP4 exports (git-ignored)
```
## Credits & Acknowledgments

- **[@caixax/momtv](https://www.npmjs.com/package/@caixax/momtv)** (MIT License) — MomentumTV (`.mtv`) replay parser and LZMA/Zstd decompression.
- **[Momentum Mod](https://momentum-mod.org/)** — Public leaderboard/replay API and open MomentumTV format.
- **[ProtoAus / demo-line-practice-tool](https://github.com/ProtoAus/demo-line-practice-tool)** — Inspiration for mass movement-line visualization.
- **Valve Developer Community & Strata Source** — Source Engine VBSP, VPK, VTF, and VMT file format specifications.
- **[Blender](https://www.blender.org/)** & **[FFmpeg](https://ffmpeg.org/)** — 3D rendering, Geometry Nodes, compositing, and video/audio muxing.
