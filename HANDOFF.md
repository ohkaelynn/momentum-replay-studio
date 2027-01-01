# MMod-Replay — Project Status & Handoff

**Last Updated:** 2027-01-01  
**Target Stack:** Node.js / TypeScript + `@caixax/momtv` + Blender 5.3 (EEVEE + Compositor) + `ffmpeg`  
**Verified Hardware:** AMD RX 7800 XT (~0.12s/frame single worker, ~16–22 fps across 2–3 parallel workers at 1080p60 EEVEE 4 samples).

---

## 1. End-to-End Pipeline & Capabilities (All Verified)

- **Zero-Game-Setup Replay & Map Acquisition (`src/api.ts`, `src/cli.ts`):**
  - Downloads `.mtv` (MomentumTV) replays and `.bsp` files from `api.momentum-mod.org/v1` and `cdn.momentum-mod.org` with polite 400ms pacing, resumable caching, `--top N`, `--spread N`, `--from`, and `--clean`.
- **Telemetry & Live Race Ordering (`src/extract.ts`):**
  - Decodes `.mtv` via `@caixax/momtv`, splits splines on stage teleports, exports NumPy-ready `tracks.bin` + `manifest.json`, and builds 60 FPS `cinema.json` with a 4.5–8s post-WR finish tail, Top-10 live speeds, and physically-exact `liveOrder` (stage + cumulative distance per stage).
- **1:1 Source/Strata BSP + VPK + VTF Texture Extractor (`src/bsp.ts`, `src/vtf.ts`, `src/vpk.ts`):**
  - Extracts `worldspawn`, **all visible brush entities** (`func_bhop`, `func_illusionary`, `func_wall`, `func_brush`, `func_detail`, etc. via invisible-prefix blocklist), and **curved Source displacement terrain** (`LUMP_DISPINFO` + `LUMP_DISP_VERTS`).
  - Decodes `.vtf` textures (v7.0–v7.6, DXT1/3/5, RGBA/BGRA/RGB/BGR, and **Strata Source v7.6 `AXC` Zstd-compressed mipmaps**) from both BSP Lump 40 (Stored/Deflate/LZMA ZIP) and **11 auto-mounted Steam VPK archives** (CS:S `cstrike_pak_dir.vpk` + bundled HL2, Momentum Mod `mount/*.vpk`, Portal 2).
  - Verified on `bhop_monster_jam`: 531 brush models, 44,155 tris, **182 / 223 real `.vtf` textures** (`53 pak + 129 VPK`).
  - Verified on `surf_whiteout`: 22 brush models, **266,732 tris** (including full curved snow displacements).
  - Verified on `bhop_eazy`: 218 brush models (all 188 `func_bhop` jump platforms), 16/16 packed `.vtf` textures.
- **Blender 5.3 Cinematic Visualizer (`blender/import_mmod_replays.py`):**
  - **Plasma-Core RGB Trails:** Single-object Geometry Nodes mesh + Fresnel `Layer Weight` hot-white core + colored leading orbs.
  - **Path-Corridor Sightline Camera Solver:** Walks backwards along the actual recorded player path to find the farthest point with 100% clear line-of-sight (never cuts through 180° hairpin walls), and walks forwards along the future path for unobstructed look-targets. Supports `Pack / Clump Racing Chase` (default), `Strict #1 Leader`, and optional `Overhead Spidercam`, plus `Dynamic Speed FOV`, Start/Finish hero cams, and open-air Apex Fly-By cutaways.
  - **Native Esports HUD & 3D Nametags:** Split `frame_change_pre` (dirty-checked FONT/materials) + `frame_change_post` (evaluated `depsgraph` camera-lock + 3D billboarding) with crisp dark drop-shadows for bright maps and solid `alpha=1.0` materials (zero 4-sample EEVEE dither noise).
  - **Look & Effects:** Twilight gradient sky, Blender 5.3 `CompositorNodeGlare` (`Bloom`) neon halo, glossy water & balanced neon-grid shaders.
- **Parallel Multi-Worker Renderer + Studio GUI (`src/render-parallel.ts`, `src/studio-server.ts`, `studio/index.html`):**
  - Splits frames across **1–4 parallel headless Blender workers**, losslessly stitches with `ffmpeg -f concat -c copy`, and optionally applies crash-free `ffmpeg tmix` cinematic motion blur + **`music/` track mixing** (auto fade-in/out + volume).
  - Local web dashboard (`npm run studio` → `http://localhost:3847`) with live map search, quick showcase chips, pre-render frame/filename safeguard banner, quality presets, **Batch Render All**, live FPS/ETA progress, **Open `renders/`** & **Open `music/`**, and built-in MP4 player.

---

## 2. Key Technical Lessons & Pitfalls Avoided

- **Blender 5.3 HUD Camera-Lock Timing:** Camera-locking `MMod_HUD_Rig` in `frame_change_pre` runs *before* `TRACK_TO` and Timeline Camera Switch Markers evaluate (hiding the HUD in headless `animation=True`). Keeping text/material updates in `pre` and transform-only camera-lock/billboarding in `post` (`cam.evaluated_get(depsgraph).matrix_world`) is both 100% locked and crash-free.
- **Blender 5.3 EEVEE Sub-Frame Motion Blur Crash (`0xC0000005`):** EEVEE’s built-in `use_motion_blur = True` segfaults when dynamic `FONT` HUD objects and Geometry Nodes `Trim Curve` meshes change vertex counts across sub-frames. Solved by keeping `scene.render.use_motion_blur = False` and running post-render `ffmpeg tmix` when Motion Blur is enabled.
- **Blender 5.3 Compositor Glare API:** Uses `scene.compositing_node_group` + `CompositorNodeGlare` with Title-Case socket enums (`"Bloom"`, `"Medium"`).
- **VTF v7.3–7.6 Header Layout:** `numResources` is at byte offset `68` (not `72`), and Momentum Mod / Strata Source VTF v7.6 stores Zstd-compressed mipmap byte sizes in the `AXC` (`0x41 0x58 0x43`) resource block.

---

## 3. Optional Future Ideas

1. **Static Props (`.mdl` / `LUMP_GAME_LUMP` `sprp`):** Adding a lightweight Source `.mdl`/`.vvd`/`.vtx` parser would bring in decorative 3D models (trees, lamps, pillars) on scenic outdoor maps like `surf_whiteout` and `surf_mesa_aether`.
2. **Per-Map Saved Profiles:** Remember preferred trail mode / camera lens / music track per map in `data/<map>/studio_profile.json`.
3. **YouTube Shorts / 9:16 Vertical Preset:** Add a `1080x1920` preset in Studio with automatically adjusted HUD horizontal margins for TikTok/Shorts exports.
