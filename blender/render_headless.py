"""
Crash-free Headless 1080p60 MP4 Renderer for Blender 5.3.

Usage:
    npm run render
    # or directly:
    & "C:\Program Files (x86)\Steam\steamapps\common\Blender\blender.exe" -b --python blender/render_headless.py
"""
from pathlib import Path
import bpy

script_path = Path(__file__).resolve().parent / "import_mmod_replays.py"
exec(
    compile(script_path.read_text(encoding="utf-8"), str(script_path), "exec"),
    {"__name__": "__main__", "__file__": str(script_path)},
)

scene = bpy.context.scene
print(f"[render] Starting headless MP4 render: frames {scene.frame_start}..{scene.frame_end} -> {scene.render.filepath}")
bpy.ops.render.render(animation=True)
print(f"[render] DONE! Saved video to: {scene.render.filepath}")
