# Momentum Replay Studio

> **Experimental Proof-of-Concept (WIP)** — This project is an early, rough prototype for rendering Momentum Mod mass-replays in **Blender 5.3**. Expect visual bugs, imperfect textures, camera quirks on tight maps, and rough edges.

Turns Momentum Mod leaderboard `.mtv` replays into glowing 3D mass-replay videos in Blender 5.3, with a local web Studio GUI for fetching maps, tweaking settings, and running parallel headless renders.

## Example Render

<!-- Replace YOUR_VIDEO_ID with your YouTube video ID -->
<!-- [![surf_utopia Top 100 Mass-Replay](https://img.youtube.com/vi/YOUR_VIDEO_ID/maxresdefault.jpg)](https://www.youtube.com/watch?v=YOUR_VIDEO_ID) -->
*(YouTube PoC link coming soon)*

---

## Known Issues & Limitations

- **Textures & materials are NOT true 1:1 with in-game Source:**
  - Embedded `.bsp` textures and installed Steam VPKs (CS:S / HL2 / Momentum Mod) are decoded where possible, but missing stock textures, custom VMT shaders, cubemaps, decals, overlays, and `WorldVertexTransition` blend masks fall back to simplified shaders.
  - No 3D **static props** (`.mdl` trees, pillars, decorations) or original Source **skyboxes / baked lightmaps** yet — outdoor/scenic maps can look incomplete or flat.
- **Camera clipping & weird angles on tight maps:**
  - The Path-Corridor Sightline chase camera works best on open surf maps and wide bhop lanes. Tight indoor tunnels, vertical drop shafts, and sharp 180° corridors can still cause awkward angles or clipping.
- **Blender 5.3 / EEVEE quirks:**
  - Built specifically around Blender 5.3’s APIs (`media_type = "VIDEO"`, `CompositorNodeGlare`). Older/newer Blender versions may require tweaks.
  - EEVEE’s native sub-frame motion blur crashes on dynamic `FONT` HUD / `Trim Curve` meshes, so the optional Motion Blur toggle uses a simple post-render `ffmpeg` frame blend (`tmix`) instead.
- **HUD & nametags:**
  - Floating 3D nametags can overlap in dense packs, and long/unicode player names may occasionally clip.
- **Windows-focused paths:**
  - Auto-detection of `blender.exe` and Steam `libraryfolders.vdf` currently assumes Windows paths (can be overridden via `BLENDER_EXE` / `STEAM_LIBRARY` env vars).

---

## Quick Start

**Requirements:** Node.js 20+, Blender 5.3, and `ffmpeg` in `PATH`.

```powershell
npm install
npm run studio
```

This starts the local Studio UI at `http://localhost:3847` where you can search Momentum Mod maps, download replays + `.bsp` files, tweak trail/camera/HUD settings, drop `.mp3`/`.wav` tracks into `music/`, and render headless MP4s across 1–4 parallel Blender workers.

### CLI Alternative

```powershell
# Fetch + extract Top 100 replays and .bsp geometry
npm run run -- --map surf_utopia --top 100

# Render headless MP4
npm run render
```

---

## Tech Stack

- **Node.js + TypeScript:** Momentum Mod v1 API fetcher, CLI, local HTTP/SSE Studio server, and parallel worker launcher.
- **`@caixax/momtv`:** MomentumTV (`.mtv`) replay parser and LZMA/Zstd decompression.
- **Custom Source parsers (`src/bsp.ts`, `src/vtf.ts`, `src/vpk.ts`):** Pure-TS VBSP v20–v25 world/brush-entity/displacement geometry, Lump 40 Pakfile ZIP, VPK v1/v2, and VTF v7.0–v7.6 (DXT/RGBA/Zstd `AXC`) decoding.
- **Blender 5.3 (`blender/import_mmod_replays.py`):** Geometry Nodes trails, EEVEE rendering, Compositor bloom, and native in-scene HUD/nametags.
- **FFmpeg:** Lossless parallel chunk stitching, optional `tmix` motion blur, and music track mixing with fade-in/out.

---

## Project Layout

```text
├── src/
│   ├── api.ts              # Momentum Mod API + CDN fetcher
│   ├── extract.ts          # .mtv -> tracks.bin + manifest.json + cinema.json
│   ├── bsp.ts              # VBSP geometry, brush entities, displacements & UVs
│   ├── vtf.ts              # BSP Pakfile ZIP + VMT + VTF -> PNG decoder
│   ├── vpk.ts              # Local Steam/CS:S/HL2/Momentum Mod VPK reader
│   ├── cli.ts              # CLI entry point
│   ├── render-parallel.ts  # Parallel headless Blender workers + ffmpeg post-processing
│   └── studio-server.ts    # Local Studio backend (HTTP + SSE)
├── studio/index.html       # Local Studio web UI
├── blender/
│   ├── import_mmod_replays.py
│   └── render_headless.py
├── music/                  # Local audio tracks (git-ignored)
├── data/                   # Cached replays, .bsp & exports (git-ignored)
└── renders/                # Output MP4s (git-ignored)
```

---

## Credits & Acknowledgments

- **[@caixax/momtv](https://www.npmjs.com/package/@caixax/momtv)** (MIT License) — MomentumTV (`.mtv`) replay parser and LZMA/Zstd decompression.
- **[Momentum Mod](https://momentum-mod.org/)** — Public leaderboard/replay API and open MomentumTV format.
- **[ProtoAus / demo-line-practice-tool](https://github.com/ProtoAus/demo-line-practice-tool)** — Inspiration for mass movement-line visualization.
- **Valve Developer Community & Strata Source** — Source Engine VBSP, VPK, VTF, and VMT format documentation.
- **[Blender](https://www.blender.org/)** & **[FFmpeg](https://ffmpeg.org/)** — 3D rendering, compositing, and video/audio pipeline.
