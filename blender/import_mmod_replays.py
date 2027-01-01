"""
Momentum Mod Cinematic Mass-Replay Importer (Blender 5.3)
=========================================================

How to use:
1. Run the CLI to generate `manifest.json`, `tracks.bin`, and `cinema.json`:
       node dist/cli.js pipeline --map surf_kitsune --spread 150 --stride 2 --with-bsp
2. Open Blender 5.3 -> Scripting workspace -> open this file -> click Run Script.
3. Press Numpad 0 (Camera View) and Spacebar to preview the multi-camera cinematic!

What it builds automatically:
- ONE single polyline Mesh + Geometry Nodes modifier (`MModTrails`) for 60 FPS playback.
- Additive Emission + Transparent shader driven by `speed_norm` (indigo -> cyan -> amber -> white).
- 3 Cinematic Cameras (1920x1080 @ 60 FPS):
    * `Cam_Lead_Chase` — silky-smooth behind-the-swarm chase cam (snaps cleanly on stage teleports)
    * `Cam_Lead_POV`   — first-person WR perspective (smoothed mouse angles)
    * `Cam_Overview`   — wide cinematic orbit framed to the map's bounding box
- Auto-bound Timeline Camera Markers switching between Overview, Lead Chase, and Lead POV.
- Dark midnight World background + optional Compositor Glare (FOG_GLOW) bloom.
"""

from __future__ import annotations

import colorsys
import json
import os
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector


def _ensure_nodes(datablock):
    """Enable nodes on Materials/Worlds without triggering Blender 5.3+ deprecation warnings."""
    if getattr(datablock, "node_tree", None) is None:
        datablock.use_nodes = True
    return datablock.node_tree


def _resolve_project_root() -> Path:
    if "__file__" in globals():
        return Path(__file__).resolve().parent.parent
    space = getattr(bpy.context, "space_data", None)
    text = getattr(space, "text", None)
    if text and getattr(text, "filepath", ""):
        return Path(bpy.path.abspath(text.filepath)).resolve().parent.parent
    return Path(r"C:\Users\kaelynn\Desktop\Projects\MMod-Replay")


def _runner_rgb(run_index: int) -> tuple[float, float, float]:
    """Exact same golden-ratio HSV rainbow color as the 3D trail shader for a given run_index."""
    hue = (run_index * 0.61803398875) % 1.0
    r, g, b = colorsys.hsv_to_rgb(hue, 0.92, 1.0)
    return (r, g, b)


# ==============================================================================
# SIMPLE SETTINGS (you usually don't need to touch anything below!)
# ==============================================================================

PROJECT_ROOT = _resolve_project_root()
CONFIG_PATH = PROJECT_ROOT / "data" / "render_config.json"


def _load_studio_config() -> dict:
    if CONFIG_PATH.exists():
        try:
            return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"[warn] Could not parse render_config.json: {exc}")
    return {}


STUDIO_CFG = _load_studio_config()

# Leave as None to auto-load whichever map you ran most recently in the CLI!
EXPORT_DIR_OVERRIDE: str | None = STUDIO_CFG.get("exportDir") or None

TRAIL_MODE = STUDIO_CFG.get("trailMode", "COMETS")            # "COMETS" or "RIBBONS"
LOAD_BUILT_IN_MAP = bool(STUDIO_CFG.get("loadBuiltInMap", True))
CREATE_CAMERAS = bool(STUDIO_CFG.get("createCameras", True))
CREATE_BLENDER_HUD = bool(STUDIO_CFG.get("createHud", True))
CREATE_3D_NAMETAGS = bool(STUDIO_CFG.get("createNametags", True))

# Fine-tuning defaults (driven by Studio GUI or editable here)
DEFAULT_TRAIL_RADIUS = float(STUDIO_CFG.get("trailRadius", 0.032))
DEFAULT_PROFILE_SIDES = int(STUDIO_CFG.get("profileSides", 4))
DEFAULT_TRAIL_WINDOW = float(
    STUDIO_CFG.get("trailWindow", 3.0 if TRAIL_MODE == "COMETS" else 0.0)
)
if TRAIL_MODE == "RIBBONS":
    DEFAULT_TRAIL_WINDOW = 0.0
DEFAULT_EMISSION_STRENGTH = float(STUDIO_CFG.get("emissionStrength", 0.14))
COLOR_BY = str(STUDIO_CFG.get("colorBy", "rank_norm"))        # "rank_norm" (RGB) or "speed_norm"
AUTO_SWITCH_MARKERS = bool(STUDIO_CFG.get("autoSwitchMarkers", True))
USE_START_HERO_CAM = bool(STUDIO_CFG.get("useStartCam", True))
USE_FINISH_HERO_CAM = bool(STUDIO_CFG.get("useFinishCam", True))
USE_FLYBY_CUTAWAYS = bool(STUDIO_CFG.get("useCutaways", True))
USE_DYNAMIC_FOV = bool(STUDIO_CFG.get("useDynamicFov", True))
CAMERA_FOLLOW = str(STUDIO_CFG.get("cameraFollow", "pack")).lower()  # "pack", "lead", or "spidercam"
CHASE_LENS_MM = float(STUDIO_CFG.get("chaseLens", 22.0))
HUD_TOP_N = max(1, min(10, int(STUDIO_CFG.get("hudTopN", 10))))
RENDER_RES_X = int(STUDIO_CFG.get("resX", 1920))
RENDER_RES_Y = int(STUDIO_CFG.get("resY", 1080))
RENDER_FPS = int(STUDIO_CFG.get("fps", 60))
RENDER_SAMPLES = int(STUDIO_CFG.get("samples", 4))
RENDER_OUTPUT_NAME = STUDIO_CFG.get("outputName") or ""
RENDER_FRAME_START = int(os.environ["MMOD_FRAME_START"]) if os.environ.get("MMOD_FRAME_START") else STUDIO_CFG.get("frameStart")
RENDER_FRAME_END = int(os.environ["MMOD_FRAME_END"]) if os.environ.get("MMOD_FRAME_END") else STUDIO_CFG.get("frameEnd")
RENDER_OUTPUT_PATH_OVERRIDE = os.environ.get("MMOD_OUTPUT_PATH") or ""
SETUP_DARK_WORLD = True
SETUP_BLOOM_COMPOSITOR = bool(STUDIO_CFG.get("useBloom", True))
USE_MOTION_BLUR = bool(STUDIO_CFG.get("useMotionBlur", False))
DARK_MAP_COLLECTION: str | None = None


def _resolve_export_dir() -> Path:
    if EXPORT_DIR_OVERRIDE:
        return Path(EXPORT_DIR_OVERRIDE)
    latest = PROJECT_ROOT / "data" / "LATEST_EXPORT.txt"
    if latest.exists():
        p = Path(latest.read_text(encoding="utf-8").strip())
        if (p / "manifest.json").exists():
            return p
    return PROJECT_ROOT / "data" / "surf_kitsune" / "export"


EXPORT_DIR = _resolve_export_dir()


# ==============================================================================
# BINARY & CINEMA LOADERS
# ==============================================================================

def load_export(export_dir: Path):
    manifest_path = export_dir / "manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"manifest.json not found at: {manifest_path}")

    with manifest_path.open("r", encoding="utf-8") as f:
        manifest = json.load(f)

    bin_path = export_dir / manifest["binaryFile"]
    if not bin_path.exists():
        raise FileNotFoundError(f"Binary track file not found at: {bin_path}")

    raw = bin_path.read_bytes()
    layout = manifest["layout"]

    def read_arr(name: str) -> np.ndarray:
        info = layout[name]
        dtype = np.float32 if info["dtype"] == "float32" else np.int32
        return np.frombuffer(raw, dtype=dtype, count=info["count"], offset=info["offset"])

    arrays = {
        "positions": read_arr("positions"),
        "speed_norm": read_arr("speedNorm"),
        "speed_raw": read_arr("speedRaw"),
        "point_time": read_arr("pointTime"),
        "spline_counts": read_arr("splinePointCounts"),
        "spline_run_idx": read_arr("splineRunIndex"),
        "spline_rank_norm": read_arr("splineRankNorm"),
        "spline_run_time": read_arr("splineRunTime"),
    }

    cinema = None
    cinema_name = manifest.get("cinemaFile", "cinema.json")
    cinema_path = export_dir / cinema_name
    if cinema_path.exists():
        with cinema_path.open("r", encoding="utf-8") as f:
            cinema = json.load(f)

    return manifest, arrays, cinema


def get_or_create_collection(name: str) -> bpy.types.Collection:
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    return col


def remove_object_if_exists(name: str):
    obj = bpy.data.objects.get(name)
    if obj is not None:
        data = obj.data
        bpy.data.objects.remove(obj, do_unlink=True)
        if data and data.users == 0:
            if isinstance(data, bpy.types.Mesh):
                bpy.data.meshes.remove(data)
            elif isinstance(data, bpy.types.Camera):
                bpy.data.cameras.remove(data)
            elif isinstance(data, bpy.types.Curve):
                bpy.data.curves.remove(data)


# ==============================================================================
# SINGLE-OBJECT POLYLINE MESH
# ==============================================================================

def build_polyline_mesh(name: str, manifest: dict, arrays: dict, col: bpy.types.Collection) -> bpy.types.Object:
    total_points = int(manifest["totalPoints"])
    counts = arrays["spline_counts"]

    starts = np.zeros(len(counts), dtype=np.int32)
    if len(counts) > 1:
        np.cumsum(counts[:-1], out=starts[1:])

    edge_counts = np.maximum(0, counts - 1)
    total_edges = int(edge_counts.sum())

    edge_v0 = np.empty(total_edges, dtype=np.int32)
    cursor = 0
    for s_start, n_edges in zip(starts.tolist(), edge_counts.tolist()):
        if n_edges > 0:
            edge_v0[cursor : cursor + n_edges] = np.arange(s_start, s_start + n_edges, dtype=np.int32)
            cursor += n_edges

    edges_flat = np.empty(total_edges * 2, dtype=np.int32)
    edges_flat[0::2] = edge_v0
    edges_flat[1::2] = edge_v0 + 1

    point_rank_norm = np.repeat(arrays["spline_rank_norm"], counts).astype(np.float32)
    point_run_time = np.repeat(arrays["spline_run_time"], counts).astype(np.float32)
    point_run_idx = np.repeat(arrays["spline_run_idx"], counts).astype(np.int32)

    remove_object_if_exists(name)

    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(total_points)
    mesh.vertices.foreach_set("co", arrays["positions"])

    mesh.edges.add(total_edges)
    mesh.edges.foreach_set("vertices", edges_flat)

    def add_float_attr(attr_name: str, values: np.ndarray):
        attr = mesh.attributes.new(name=attr_name, type="FLOAT", domain="POINT")
        attr.data.foreach_set("value", values)

    def add_int_attr(attr_name: str, values: np.ndarray):
        attr = mesh.attributes.new(name=attr_name, type="INT", domain="POINT")
        attr.data.foreach_set("value", values)

    add_float_attr("speed_norm", arrays["speed_norm"])
    add_float_attr("speed_raw", arrays["speed_raw"])
    add_float_attr("point_time", arrays["point_time"])
    add_float_attr("rank_norm", point_rank_norm)
    add_float_attr("run_time", point_run_time)
    add_int_attr("run_index", point_run_idx)

    mesh.update()

    obj = bpy.data.objects.new(name, mesh)
    col.objects.link(obj)
    return obj


# ==============================================================================
# ADDITIVE EMISSION MATERIAL
# ==============================================================================

def create_trail_material(
    mat_name: str = "MMod_Additive_Trail",
    color_attr: str = COLOR_BY,
    emission_strength: float = DEFAULT_EMISSION_STRENGTH,
) -> bpy.types.Material:
    mat = bpy.data.materials.get(mat_name)
    if mat is None:
        mat = bpy.data.materials.new(mat_name)

    nt = _ensure_nodes(mat)
    if hasattr(mat, "surface_render_method"):
        mat.surface_render_method = "BLENDED"
    if hasattr(mat, "use_backface_culling"):
        mat.use_backface_culling = False

    nt.nodes.clear()
    nodes = nt.nodes
    links = nt.links

    out = nodes.new("ShaderNodeOutputMaterial")
    out.location = (620, 0)

    add_shader = nodes.new("ShaderNodeAddShader")
    add_shader.location = (400, 0)

    transparent = nodes.new("ShaderNodeBsdfTransparent")
    transparent.location = (160, 120)

    emission = nodes.new("ShaderNodeEmission")
    emission.location = (160, -60)

    # Use per-runner hash/spread when coloring by rank_norm so the top 50 pack is full RGB rainbow!
    attr_color = nodes.new("ShaderNodeAttribute")
    attr_color.attribute_name = "run_index" if color_attr == "rank_norm" else color_attr
    attr_color.location = (-720, 40)

    ramp = nodes.new("ShaderNodeValToRGB")
    ramp.location = (-260, 40)
    cr = ramp.color_ramp
    cr.color_mode = "HSV"
    cr.hue_interpolation = "CW"
    cr.elements[0].position = 0.0
    cr.elements[0].color = (1.0, 0.12, 0.25, 1.0)     # neon red
    cr.elements[1].position = 1.0
    cr.elements[1].color = (1.0, 0.08, 0.65, 1.0)     # hot magenta (full 360° RGB wheel!)
    for pos, col in (
        (0.16, (1.0, 0.55, 0.04, 1.0)),               # neon orange
        (0.32, (0.95, 0.95, 0.05, 1.0)),              # electric yellow
        (0.48, (0.08, 1.0, 0.35, 1.0)),               # neon green
        (0.66, (0.02, 0.88, 1.0, 1.0)),               # electric cyan
        (0.84, (0.35, 0.18, 1.0, 1.0)),               # neon violet
    ):
        el = cr.elements.new(pos)
        el.color = col

    if color_attr == "rank_norm":
        # Golden-ratio fract(run_index * 0.6180339) gives every single player a distinct RGB hue!
        mul_phi = nodes.new("ShaderNodeMath")
        mul_phi.operation = "MULTIPLY"
        mul_phi.inputs[1].default_value = 0.61803398875
        mul_phi.location = (-540, 40)

        frac_hue = nodes.new("ShaderNodeMath")
        frac_hue.operation = "FRACT"
        frac_hue.location = (-400, 40)

        links.new(attr_color.outputs["Fac"], mul_phi.inputs[0])
        links.new(mul_phi.outputs["Value"], frac_hue.inputs[0])
        links.new(frac_hue.outputs["Value"], ramp.inputs["Fac"])
    else:
        links.new(attr_color.outputs["Fac"], ramp.inputs["Fac"])

    attr_fade = nodes.new("ShaderNodeAttribute")
    attr_fade.attribute_name = "trail_fade"
    attr_fade.location = (-520, -200)

    light_path = nodes.new("ShaderNodeLightPath")
    light_path.location = (-520, -380)

    mul_strength = nodes.new("ShaderNodeMath")
    mul_strength.operation = "MULTIPLY"
    mul_strength.inputs[1].default_value = emission_strength
    mul_strength.location = (-260, -200)

    mul_cam = nodes.new("ShaderNodeMath")
    mul_cam.operation = "MULTIPLY"
    mul_cam.location = (-60, -240)

    # Hot-core plasma light-ribbon: saturated RGB edges + subtle bright core!
    lw = nodes.new("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.35
    lw.location = (-280, 260)

    inv_facing = nodes.new("ShaderNodeMath")
    inv_facing.operation = "SUBTRACT"
    inv_facing.inputs[0].default_value = 1.0
    inv_facing.location = (-120, 260)

    core_pow = nodes.new("ShaderNodeMath")
    core_pow.operation = "POWER"
    core_pow.inputs[1].default_value = 3.0
    core_pow.location = (30, 260)

    core_mix = nodes.new("ShaderNodeMix")
    core_mix.data_type = "RGBA"
    core_mix.inputs[7].default_value = (1.0, 1.0, 1.0, 1.0)
    core_mix.location = (180, 160)

    links.new(lw.outputs["Facing"], inv_facing.inputs[1])
    links.new(inv_facing.outputs["Value"], core_pow.inputs[0])
    links.new(core_pow.outputs["Value"], core_mix.inputs["Factor"])
    links.new(ramp.outputs["Color"], core_mix.inputs[6])
    links.new(core_mix.outputs[2], emission.inputs["Color"])

    links.new(attr_fade.outputs["Fac"], mul_strength.inputs[0])
    links.new(mul_strength.outputs["Value"], mul_cam.inputs[0])
    links.new(light_path.outputs["Is Camera Ray"], mul_cam.inputs[1])
    links.new(mul_cam.outputs["Value"], emission.inputs["Strength"])

    links.new(transparent.outputs["BSDF"], add_shader.inputs[0])
    links.new(emission.outputs["Emission"], add_shader.inputs[1])
    links.new(add_shader.outputs["Shader"], out.inputs["Surface"])

    return mat


# ==============================================================================
# GEOMETRY NODES TREE (Time-Synced Ribbons & Comets)
# ==============================================================================

def create_trail_geonodes(group_name: str, material: bpy.types.Material) -> bpy.types.GeometryNodeTree:
    old = bpy.data.node_groups.get(group_name)
    if old is not None:
        bpy.data.node_groups.remove(old)

    ng = bpy.data.node_groups.new(group_name, "GeometryNodeTree")

    ng.interface.new_socket(name="Geometry", in_out="INPUT", socket_type="NodeSocketGeometry")
    ng.interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")

    def add_float_input(name: str, default: float, min_v: float = -1e6, max_v: float = 1e6):
        s = ng.interface.new_socket(name=name, in_out="INPUT", socket_type="NodeSocketFloat")
        s.default_value = default
        s.min_value = min_v
        s.max_value = max_v
        return s

    def add_int_input(name: str, default: int, min_v: int, max_v: int):
        s = ng.interface.new_socket(name=name, in_out="INPUT", socket_type="NodeSocketInt")
        s.default_value = default
        s.min_value = min_v
        s.max_value = max_v
        return s

    add_float_input("Playback Speed", 1.0, 0.01, 20.0)
    add_float_input("Time Offset (s)", 0.0, -600.0, 600.0)
    add_float_input("Trail Window (s)", DEFAULT_TRAIL_WINDOW, 0.0, 600.0)
    add_float_input("Trail Radius (m)", DEFAULT_TRAIL_RADIUS, 0.002, 1.0)
    add_int_input("Profile Sides", DEFAULT_PROFILE_SIDES, 3, 16)
    add_float_input("Max Rank Filter", 1.0, 0.0, 1.0)

    nodes = ng.nodes
    links = ng.links

    g_in = nodes.new("NodeGroupInput")
    g_in.location = (-1100, 0)

    g_out = nodes.new("NodeGroupOutput")
    g_out.location = (1150, 0)

    scene_time = nodes.new("GeometryNodeInputSceneTime")
    scene_time.location = (-1100, -320)

    time_mul = nodes.new("ShaderNodeMath")
    time_mul.operation = "MULTIPLY"
    time_mul.location = (-860, -300)

    time_add = nodes.new("ShaderNodeMath")
    time_add.operation = "ADD"
    time_add.location = (-660, -300)

    links.new(scene_time.outputs["Seconds"], time_mul.inputs[0])
    links.new(g_in.outputs["Playback Speed"], time_mul.inputs[1])
    links.new(time_mul.outputs["Value"], time_add.inputs[0])
    links.new(g_in.outputs["Time Offset (s)"], time_add.inputs[1])

    attr_pt_time = nodes.new("GeometryNodeInputNamedAttribute")
    attr_pt_time.data_type = "FLOAT"
    attr_pt_time.inputs["Name"].default_value = "point_time"
    attr_pt_time.location = (-860, -520)

    attr_rank = nodes.new("GeometryNodeInputNamedAttribute")
    attr_rank.data_type = "FLOAT"
    attr_rank.inputs["Name"].default_value = "rank_norm"
    attr_rank.location = (-860, -700)

    age_sub = nodes.new("ShaderNodeMath")
    age_sub.operation = "SUBTRACT"
    age_sub.location = (-440, -420)
    links.new(time_add.outputs["Value"], age_sub.inputs[0])
    links.new(attr_pt_time.outputs["Attribute"], age_sub.inputs[1])

    is_future = nodes.new("FunctionNodeCompare")
    is_future.data_type = "FLOAT"
    is_future.operation = "LESS_THAN"
    is_future.inputs["B"].default_value = 0.0
    is_future.location = (-220, -320)
    links.new(age_sub.outputs["Value"], is_future.inputs["A"])

    window_active = nodes.new("FunctionNodeCompare")
    window_active.data_type = "FLOAT"
    window_active.operation = "GREATER_THAN"
    window_active.inputs["B"].default_value = 0.0001
    window_active.location = (-220, -500)
    links.new(g_in.outputs["Trail Window (s)"], window_active.inputs["A"])

    too_old = nodes.new("FunctionNodeCompare")
    too_old.data_type = "FLOAT"
    too_old.operation = "GREATER_THAN"
    too_old.location = (-220, -680)
    links.new(age_sub.outputs["Value"], too_old.inputs["A"])
    links.new(g_in.outputs["Trail Window (s)"], too_old.inputs["B"])

    drop_old = nodes.new("FunctionNodeBooleanMath")
    drop_old.operation = "AND"
    drop_old.location = (0, -560)
    links.new(window_active.outputs["Result"], drop_old.inputs[0])
    links.new(too_old.outputs["Result"], drop_old.inputs[1])

    drop_rank = nodes.new("FunctionNodeCompare")
    drop_rank.data_type = "FLOAT"
    drop_rank.operation = "GREATER_THAN"
    drop_rank.location = (-220, -860)
    links.new(attr_rank.outputs["Attribute"], drop_rank.inputs["A"])
    links.new(g_in.outputs["Max Rank Filter"], drop_rank.inputs["B"])

    or1 = nodes.new("FunctionNodeBooleanMath")
    or1.operation = "OR"
    or1.location = (180, -440)
    links.new(is_future.outputs["Result"], or1.inputs[0])
    links.new(drop_old.outputs["Boolean"], or1.inputs[1])

    or2 = nodes.new("FunctionNodeBooleanMath")
    or2.operation = "OR"
    or2.location = (360, -520)
    links.new(or1.outputs["Boolean"], or2.inputs[0])
    links.new(drop_rank.outputs["Result"], or2.inputs[1])

    safe_win = nodes.new("ShaderNodeMath")
    safe_win.operation = "MAXIMUM"
    safe_win.inputs[1].default_value = 0.0001
    safe_win.location = (-220, -1040)
    links.new(g_in.outputs["Trail Window (s)"], safe_win.inputs[0])

    age_div = nodes.new("ShaderNodeMath")
    age_div.operation = "DIVIDE"
    age_div.location = (0, -1000)
    links.new(age_sub.outputs["Value"], age_div.inputs[0])
    links.new(safe_win.outputs["Value"], age_div.inputs[1])

    one_minus = nodes.new("ShaderNodeMath")
    one_minus.operation = "SUBTRACT"
    one_minus.use_clamp = True
    one_minus.inputs[0].default_value = 1.0
    one_minus.location = (180, -1000)
    links.new(age_div.outputs["Value"], one_minus.inputs[1])

    fade_switch = nodes.new("GeometryNodeSwitch")
    fade_switch.input_type = "FLOAT"
    fade_switch.inputs["False"].default_value = 1.0
    fade_switch.location = (360, -960)
    links.new(window_active.outputs["Result"], fade_switch.inputs["Switch"])
    links.new(one_minus.outputs["Value"], fade_switch.inputs["True"])

    store_fade = nodes.new("GeometryNodeStoreNamedAttribute")
    store_fade.data_type = "FLOAT"
    store_fade.domain = "POINT"
    store_fade.inputs["Name"].default_value = "trail_fade"
    store_fade.location = (180, 0)
    links.new(g_in.outputs["Geometry"], store_fade.inputs["Geometry"])
    links.new(fade_switch.outputs["Output"], store_fade.inputs["Value"])

    delete_geo = nodes.new("GeometryNodeDeleteGeometry")
    delete_geo.domain = "POINT"
    delete_geo.location = (420, 0)
    links.new(store_fade.outputs["Geometry"], delete_geo.inputs["Geometry"])
    links.new(or2.outputs["Boolean"], delete_geo.inputs["Selection"])

    mesh_to_curve = nodes.new("GeometryNodeMeshToCurve")
    mesh_to_curve.location = (620, 0)
    links.new(delete_geo.outputs["Geometry"], mesh_to_curve.inputs["Mesh"])

    profile = nodes.new("GeometryNodeCurvePrimitiveCircle")
    profile.location = (620, -240)
    links.new(g_in.outputs["Profile Sides"], profile.inputs["Resolution"])
    links.new(g_in.outputs["Trail Radius (m)"], profile.inputs["Radius"])

    curve_to_mesh = nodes.new("GeometryNodeCurveToMesh")
    curve_to_mesh.location = (820, 0)
    links.new(mesh_to_curve.outputs["Curve"], curve_to_mesh.inputs["Curve"])
    links.new(profile.outputs["Curve"], curve_to_mesh.inputs["Profile Curve"])

    set_mat = nodes.new("GeometryNodeSetMaterial")
    set_mat.inputs["Material"].default_value = material
    set_mat.location = (990, 0)
    links.new(curve_to_mesh.outputs["Mesh"], set_mat.inputs["Geometry"])

    # Smooth sleek leading orb at the front tip of every active runner's trail (colored by speed!)
    head_mat = create_trail_material(
        mat_name="MMod_Head_Spark",
        color_attr=COLOR_BY,
        emission_strength=2.8,
    )
    if hasattr(head_mat, "surface_render_method"):
        head_mat.surface_render_method = "DITHERED"

    end_sel = nodes.new("GeometryNodeCurveEndpointSelection")
    end_sel.inputs["Start Size"].default_value = 0
    end_sel.inputs["End Size"].default_value = 1
    end_sel.location = (620, -460)

    spark_ico = nodes.new("GeometryNodeMeshIcoSphere")
    spark_ico.inputs["Radius"].default_value = 0.075
    spark_ico.inputs["Subdivisions"].default_value = 2
    spark_ico.location = (620, -640)

    spark_mat = nodes.new("GeometryNodeSetMaterial")
    spark_mat.inputs["Material"].default_value = head_mat
    spark_mat.location = (820, -640)
    links.new(spark_ico.outputs["Mesh"], spark_mat.inputs["Geometry"])

    inst_sparks = nodes.new("GeometryNodeInstanceOnPoints")
    inst_sparks.location = (990, -340)
    links.new(mesh_to_curve.outputs["Curve"], inst_sparks.inputs["Points"])
    links.new(end_sel.outputs["Selection"], inst_sparks.inputs["Selection"])
    links.new(spark_mat.outputs["Geometry"], inst_sparks.inputs["Instance"])

    join_geo = nodes.new("GeometryNodeJoinGeometry")
    join_geo.location = (1180, -80)
    links.new(set_mat.outputs["Geometry"], join_geo.inputs["Geometry"])
    links.new(inst_sparks.outputs["Instances"], join_geo.inputs["Geometry"])

    g_out.location = (1360, -80)
    links.new(join_geo.outputs["Geometry"], g_out.inputs["Geometry"])
    return ng


# ==============================================================================
# CINEMATIC CAMERAS & TIMELINE AUTO-SWITCHING
# ==============================================================================

def _new_camera(name: str, lens: float, col: bpy.types.Collection, clip_start: float = 0.05) -> bpy.types.Object:
    remove_object_if_exists(name)
    cam_data = bpy.data.cameras.new(name)
    cam_data.lens = lens
    cam_data.clip_start = clip_start
    cam_data.clip_end = 5000.0
    cam_obj = bpy.data.objects.new(name, cam_data)
    col.objects.link(cam_obj)
    return cam_obj


def _new_empty(name: str, col: bpy.types.Collection) -> bpy.types.Object:
    remove_object_if_exists(name)
    emp = bpy.data.objects.new(name, None)
    emp.empty_display_type = "PLAIN_AXES"
    emp.empty_display_size = 0.5
    col.objects.link(emp)
    return emp


def _smooth_vec_segments(points: list[Vector], teleports: list[bool], radius: int = 8, passes: int = 2) -> list[Vector]:
    """Multi-pass moving-average smoothing that NEVER blends across stage teleports."""
    n = len(points)
    if n < 3 or radius <= 0:
        return points
    # Split into contiguous non-teleport segments
    segs = []
    start = 0
    for i in range(1, n):
        if teleports[i]:
            segs.append((start, i))
            start = i
    segs.append((start, n))

    out = [p.copy() for p in points]
    for _ in range(passes):
        nxt = [p.copy() for p in out]
        for s0, s1 in segs:
            for i in range(s0, s1):
                lo = max(s0, i - radius)
                hi = min(s1 - 1, i + radius)
                acc = Vector((0.0, 0.0, 0.0))
                cnt = hi - lo + 1
                for j in range(lo, hi + 1):
                    acc += out[j]
                nxt[i] = acc / cnt
        out = nxt
    return out


def _safe_camera_pos(anchor: Vector, desired: Vector, map_obj: bpy.types.Object | None, margin: float = 0.85) -> Vector:
    if map_obj is None:
        return desired
    vec = desired - anchor
    dist = vec.length
    if dist <= 0.25:
        return desired
    hit, loc, _norm, _face = map_obj.ray_cast(anchor, vec.normalized(), distance=dist)
    if hit:
        d = max(1.0, (loc - anchor).length - margin)
        return anchor + vec.normalized() * d
    return desired


def build_cinematic_cameras(cinema: dict, scene: bpy.types.Scene, map_obj: bpy.types.Object | None = None):
    cam_col = get_or_create_collection("MMod_Cameras")
    for obj in list(cam_col.objects):
        remove_object_if_exists(obj.name)

    frames = cinema["frames"]
    fps = int(cinema.get("fps", 60))
    n_frames = len(frames)
    wr_frame = min(n_frames - 1, max(1, int(cinema.get("wrTime", 10.0) * fps)))
    teleports = [bool(fr.get("teleport", False)) for fr in frames]

    # ------------------------------------------------------------------
    # 1. Cam_Start_Hero: Cinematic angled shot watching ALL 89 runners explode off the start!
    # ------------------------------------------------------------------
    cam_start = _new_camera("Cam_Start_Hero", lens=24.0, col=cam_col)
    start_target = _new_empty("Start_Hero_Target", col=cam_col)
    st_track = cam_start.constraints.new(type="TRACK_TO")
    st_track.target = start_target
    st_track.track_axis = "TRACK_NEGATIVE_Z"
    st_track.up_axis = "UP_Y"

    p0 = Vector(frames[0]["eyePos"])
    p_early = Vector(frames[min(n_frames - 1, int(1.6 * fps))]["eyePos"])
    fwd_start = (p_early - p0)
    if fwd_start.length < 0.5:
        fwd_start = Vector((1.0, 0.0, 0.0))
    fwd_start.normalize()
    side_start = fwd_start.cross(Vector((0.0, 0.0, 1.0)))
    if side_start.length < 0.01:
        side_start = Vector((0.0, 1.0, 0.0))
    side_start.normalize()

    # Place slightly ahead & to the side of the start launch so the whole swarm rockets across frame!
    s_pos_a = _safe_camera_pos(p_early, p_early + fwd_start * 4.0 + side_start * 7.5 + Vector((0, 0, 3.2)), map_obj)
    s_pos_b = _safe_camera_pos(p_early, p_early + fwd_start * 7.0 + side_start * 6.0 + Vector((0, 0, 2.4)), map_obj)
    intro_end_f = min(wr_frame - 1, int(2.6 * fps))
    cam_start.location = s_pos_a
    cam_start.keyframe_insert(data_path="location", frame=1)
    cam_start.location = s_pos_b
    cam_start.keyframe_insert(data_path="location", frame=max(2, intro_end_f))

    start_target.location = p0.lerp(p_early, 0.35)
    start_target.keyframe_insert(data_path="location", frame=1)
    start_target.location = p_early
    start_target.keyframe_insert(data_path="location", frame=max(2, intro_end_f))

    # ------------------------------------------------------------------
    # 2. Cam_Lead_Chase: Smooth 3-ray collision-safe steadicam behind the RGB swarm
    # ------------------------------------------------------------------
    cam_chase = _new_camera("Cam_Lead_Chase", lens=CHASE_LENS_MM, col=cam_col)
    chase_target = _new_empty("Lead_Chase_Target", col=cam_col)
    track_c = cam_chase.constraints.new(type="TRACK_TO")
    track_c.target = chase_target
    track_c.track_axis = "TRACK_NEGATIVE_Z"
    track_c.up_axis = "UP_Y"

    use_spider_cam = CAMERA_FOLLOW == "spidercam" and bool(frames[0].get("spiderPos"))
    use_pack_cam = (not use_spider_cam) and (CAMERA_FOLLOW in ("pack", "auto")) and bool(frames[0].get("packChasePos"))

    # Precompute contiguous non-teleport stage segments + anti-strafe/anti-bob player path for Sightline Solver
    eye_pts = [Vector(fr["eyePos"]) for fr in frames]
    seg_start_of = [0] * n_frames
    seg_end_of = [n_frames - 1] * n_frames
    s0 = 0
    for i in range(1, n_frames):
        if teleports[i]:
            for k in range(s0, i):
                seg_start_of[k] = s0
                seg_end_of[k] = i - 1
            s0 = i
    for k in range(s0, n_frames):
        seg_start_of[k] = s0
        seg_end_of[k] = n_frames - 1

    xy_win = max(4, int(fps * 0.22))
    z_win = max(6, int(fps * 0.55))
    glide_pts: list[Vector] = []
    for i in range(n_frames):
        sa, sb = seg_start_of[i], seg_end_of[i]
        xa, xb = max(sa, i - xy_win), min(sb, i + xy_win)
        za, zb = max(sa, i - z_win), min(sb, i + z_win)
        gx = sum(eye_pts[k].x for k in range(xa, xb + 1)) / (xb - xa + 1)
        gy = sum(eye_pts[k].y for k in range(xa, xb + 1)) / (xb - xa + 1)
        gz = sum(eye_pts[k].z for k in range(za, zb + 1)) / (zb - za + 1)
        glide_pts.append(Vector((gx, gy, gz)))

    def _has_clear_los(a: Vector, b: Vector) -> bool:
        if map_obj is None:
            return True
        vec = b - a
        dist = vec.length
        if dist < 0.2:
            return True
        hit, _loc, _n, _f = map_obj.ray_cast(a, vec / dist, distance=max(0.05, dist - 0.15))
        return not hit

    def _clamp_under_roof(pt: Vector, desired_z: float) -> float:
        if map_obj is None or desired_z <= pt.z + 0.2:
            return desired_z
        hit, loc, _n, _f = map_obj.ray_cast(pt, Vector((0.0, 0.0, 1.0)), distance=(desired_z - pt.z) + 0.6)
        if hit:
            return max(pt.z + 0.45, loc.z - 0.55)
        return desired_z

    raw_chase = []
    raw_targets = []
    smooth_arm = None
    smooth_tgt = None
    max_back_m = 5.8 if use_pack_cam else 4.6
    ideal_up_m = 1.85 if use_pack_cam else 1.55
    max_ahead_m = 4.2 if use_pack_cam else 3.5

    for idx, fr in enumerate(frames):
        eye = eye_pts[idx]
        if use_spider_cam and fr.get("spiderPos"):
            desired = Vector(fr["spiderPos"])
            desired.z = _clamp_under_roof(eye, desired.z)
            tgt = Vector(fr["spiderTarget"]) if fr.get("spiderTarget") else Vector(fr["chaseTarget"])
        else:
            # PATH-CORRIDOR SIGHTLINE SOLVER:
            # Walk backwards along the ACTUAL recorded player path (guaranteed inside the open corridor!)
            # and pick the farthest point that STILL has 100% clear line-of-sight to the pack!
            sa, sb = seg_start_of[idx], seg_end_of[idx]
            best_cam = None
            acc = 0.0
            k = idx
            prev_p = glide_pts[idx]
            while k > sa and acc < max_back_m:
                k = max(sa, k - 2)
                cur_p = glide_pts[k]
                acc += (prev_p - cur_p).length
                prev_p = cur_p
                if acc < 0.9:
                    continue
                cz = _clamp_under_roof(cur_p, cur_p.z + ideal_up_m)
                cand = Vector((cur_p.x, cur_p.y, cz))
                if _has_clear_los(eye, cand):
                    best_cam = cand
                else:
                    # We just walked past a corner/hairpin wall — stop here so we NEVER cut through walls!
                    break

            if best_cam is None:
                # Near stage start (no past path yet) or tight apex: step gently back along initial corridor
                f_fwd = min(sb, idx + max(4, int(fps * 0.35)))
                fwd = glide_pts[f_fwd] - glide_pts[idx]
                if fwd.length < 0.2:
                    fwd = Vector(fr["chaseTarget"]) - Vector(fr["chasePos"])
                if fwd.length < 0.2:
                    fwd = Vector((1.0, 0.0, 0.0))
                fwd.normalize()
                fallback = eye - fwd * 2.8 + Vector((0.0, 0.0, ideal_up_m))
                fallback.z = _clamp_under_roof(eye, fallback.z)
                best_cam = _safe_camera_pos(eye, fallback, map_obj)

            desired = best_cam

            # Walk FORWARDS along the actual future path to pick the farthest look-target visible from `desired`
            best_tgt = Vector((glide_pts[idx].x, glide_pts[idx].y, glide_pts[idx].z - 0.15))
            acc_f = 0.0
            kf = idx
            prev_f = glide_pts[idx]
            while kf < sb and acc_f < max_ahead_m:
                kf = min(sb, kf + 2)
                cur_f = glide_pts[kf]
                acc_f += (cur_f - prev_f).length
                prev_f = cur_f
                cand_t = Vector((cur_f.x, cur_f.y, cur_f.z - 0.2))
                if _has_clear_los(desired, cand_t):
                    best_tgt = cand_t
                else:
                    break
            tgt = best_tgt

        if smooth_arm is None or teleports[idx]:
            smooth_arm = desired.copy()
            smooth_tgt = tgt.copy()
        else:
            # Pull in swiftly at corners, glide back out smoothly down straightaways
            alpha_c = 0.14 if use_spider_cam else (0.35 if (desired - eye).length < (smooth_arm - eye).length else 0.12)
            smooth_arm = smooth_arm.lerp(desired, alpha_c)
            smooth_tgt = smooth_tgt.lerp(tgt, 0.18)
        raw_chase.append(smooth_arm.copy())
        raw_targets.append(smooth_tgt.copy())

    sm_rad = 10 if use_spider_cam else 4
    sm_pass = 2 if use_spider_cam else 1
    safe_chase_positions = _smooth_vec_segments(raw_chase, teleports, radius=sm_rad, passes=sm_pass)
    smooth_targets = _smooth_vec_segments(raw_targets, teleports, radius=sm_rad, passes=sm_pass)

    # Final hard line-of-sight guarantee for low-altitude chase cams
    if map_obj is not None and not use_spider_cam:
        for idx, fr in enumerate(frames):
            eye = eye_pts[idx]
            cam_p = safe_chase_positions[idx]
            vec = cam_p - eye
            dist = vec.length
            if dist > 0.25:
                d_norm = vec / dist
                hit, loc, _norm, _face = map_obj.ray_cast(eye, d_norm, distance=dist)
                if hit:
                    hit_d = max(0.75, (loc - eye).length - 0.45)
                    safe_chase_positions[idx] = eye + d_norm * hit_d

    key_step = 2
    speed_p99 = max(600.0, float(cinema.get("speedP99", 2500.0)))
    smooth_lens = CHASE_LENS_MM
    for idx in range(n_frames):
        if USE_DYNAMIC_FOV:
            spd_frac = max(0.0, min(1.0, (float(frames[idx].get("speedXY", 0.0)) - 350.0) / max(400.0, speed_p99 - 350.0)))
            want_lens = max(14.5, CHASE_LENS_MM - spd_frac * 5.2)
            smooth_lens += (want_lens - smooth_lens) * 0.08

        is_edge = idx == 0 or idx == n_frames - 1 or teleports[idx]
        next_is_tp = idx + 1 < n_frames and teleports[idx + 1]
        if not is_edge and not next_is_tp and (idx % key_step != 0):
            continue
        b_frame = idx + 1
        cam_chase.location = safe_chase_positions[idx]
        cam_chase.keyframe_insert(data_path="location", frame=b_frame)
        chase_target.location = smooth_targets[idx]
        chase_target.keyframe_insert(data_path="location", frame=b_frame)
        if USE_DYNAMIC_FOV and (is_edge or idx % 6 == 0):
            cam_chase.data.lens = smooth_lens
            cam_chase.data.keyframe_insert(data_path="lens", frame=b_frame)

    # ------------------------------------------------------------------
    # 3. Cam_Finish_Hero: Dramatic finish-pad camera looking BACK up the final approach
    #    so you watch #1 WR and the entire glowing RGB pack rocket straight into the finish!
    # ------------------------------------------------------------------
    cam_finish = _new_camera("Cam_Finish_Hero", lens=24.0, col=cam_col)
    finish_target = _new_empty("Finish_Hero_Target", col=cam_col)
    fin_track = cam_finish.constraints.new(type="TRACK_TO")
    fin_track.target = finish_target
    fin_track.track_axis = "TRACK_NEGATIVE_Z"
    fin_track.up_axis = "UP_Y"

    p_fin = Vector(frames[wr_frame]["eyePos"])
    p_pre = Vector(frames[max(0, wr_frame - int(1.5 * fps))]["eyePos"])
    approach = p_fin - p_pre
    if approach.length < 0.5:
        approach = Vector((1.0, 0.0, 0.0))
    approach.normalize()
    side_fin = approach.cross(Vector((0.0, 0.0, 1.0)))
    if side_fin.length < 0.01:
        side_fin = Vector((0.0, 1.0, 0.0))
    side_fin.normalize()

    # Ride Cam_Lead_Chase all the way across the finish WITH #1 WR (+0.35s),
    # THEN cut to Cam_Finish_Hero at the finish pad panning back to watch the other 99 RGB runners pour in!
    fin_cut_f = min(n_frames - 30, wr_frame + int(0.35 * fps))
    f_pos_a = _safe_camera_pos(p_fin, p_fin + approach * 3.5 + side_fin * 3.8 + Vector((0, 0, 2.2)), map_obj)
    f_pos_b = _safe_camera_pos(p_fin, p_fin + approach * 5.2 - side_fin * 3.8 + Vector((0, 0, 3.0)), map_obj)
    cam_finish.location = f_pos_a
    cam_finish.keyframe_insert(data_path="location", frame=fin_cut_f)
    cam_finish.location = f_pos_b
    cam_finish.keyframe_insert(data_path="location", frame=n_frames)

    # Start looking right at the finish pad where #1 landed, then pan up toward the incoming 99-player swarm!
    finish_target.location = p_fin + Vector((0, 0, 0.2))
    finish_target.keyframe_insert(data_path="location", frame=fin_cut_f)
    finish_target.location = p_pre.lerp(p_fin, 0.45)
    finish_target.keyframe_insert(data_path="location", frame=n_frames)

    # ------------------------------------------------------------------
    # 3b. Optional Trackmania-Style Apex / Fly-By Cutaway Cameras
    # ------------------------------------------------------------------
    flyby_cuts: list[tuple[int, int, bpy.types.Object]] = []
    if USE_FLYBY_CUTAWAYS and AUTO_SWITCH_MARKERS and (fin_cut_f - intro_end_f) > int(10 * fps):
        win_f = int(0.85 * fps)
        margin_f = int(3.5 * fps)
        min_gap_f = int(12.0 * fps)
        max_cuts = 3 if (fin_cut_f - intro_end_f) > int(40 * fps) else 2

        scored: list[tuple[float, int]] = []
        for idx in range(intro_end_f + margin_f, fin_cut_f - margin_f, max(1, int(fps * 0.25))):
            # Never place a fly-by across a stage teleport
            if any(teleports[k] for k in range(max(0, idx - win_f), min(n_frames, idx + win_f + 1))):
                continue
            p_prev = Vector(frames[idx - win_f]["eyePos"])
            p_cur = Vector(frames[idx]["eyePos"])
            p_next = Vector(frames[idx + win_f]["eyePos"])
            v1 = p_cur - p_prev
            v2 = p_next - p_cur
            if v1.length < 1.5 or v2.length < 1.5:
                continue
            dot = max(-1.0, min(1.0, v1.normalized().dot(v2.normalized())))
            turn_score = 1.0 - dot  # higher = sharper corner / dramatic swoop
            if turn_score > 0.10:
                scored.append((turn_score, idx))

        scored.sort(key=lambda x: x[0], reverse=True)
        picked_apices: list[int] = []
        for _score, idx in scored:
            if all(abs(idx - p) >= min_gap_f for p in picked_apices):
                picked_apices.append(idx)
                if len(picked_apices) >= max_cuts:
                    break
        picked_apices.sort()

        for k_i, apex_idx in enumerate(picked_apices, start=1):
            p_prev = Vector(frames[max(0, apex_idx - win_f)]["eyePos"])
            p_apex = Vector(frames[apex_idx]["eyePos"])
            p_next = Vector(frames[min(n_frames - 1, apex_idx + win_f)]["eyePos"])
            fwd = p_next - p_prev
            if fwd.length < 0.5:
                fwd = Vector((1.0, 0.0, 0.0))
            fwd.normalize()
            side = fwd.cross(Vector((0.0, 0.0, 1.0)))
            if side.length < 0.01:
                side = Vector((0.0, 1.0, 0.0))
            side.normalize()
            # Alternate left/right side for broadcast variety
            side_sign = 1.0 if (k_i % 2 == 1) else -1.0
            raw_fly = p_apex + fwd * 4.2 + side * (4.4 * side_sign) + Vector((0.0, 0.0, 2.8))
            safe_fly = _safe_camera_pos(p_apex, raw_fly, map_obj)

            # Skip cutaway if cramped in a tight corridor/pillar (<5.5m open air)
            if (safe_fly - p_apex).length < 5.5:
                continue

            cam_fly = _new_camera(f"Cam_Flyby_{k_i}", lens=24.0, col=cam_col)
            cam_fly.location = safe_fly
            ft = cam_fly.constraints.new(type="TRACK_TO")
            ft.target = chase_target
            ft.track_axis = "TRACK_NEGATIVE_Z"
            ft.up_axis = "UP_Y"

            cut_in = max(intro_end_f + int(1.5 * fps), apex_idx - int(1.0 * fps))
            cut_out = min(fin_cut_f - int(1.5 * fps), apex_idx + int(1.4 * fps))
            if cut_out > cut_in + int(1.2 * fps):
                flyby_cuts.append((cut_in, cut_out, cam_fly))

    # ------------------------------------------------------------------
    # 4. Bind Clean Cinematic Timeline Markers (Start -> Drone + Fly-Bys -> Finish!)
    # ------------------------------------------------------------------
    scene.camera = cam_start if USE_START_HERO_CAM else cam_chase
    if AUTO_SWITCH_MARKERS:
        for m in list(scene.timeline_markers):
            if m.name.startswith("CAM_"):
                scene.timeline_markers.remove(m)

        def bind_marker(label: str, frame_num: int, cam_obj: bpy.types.Object):
            m = scene.timeline_markers.new(label, frame=max(1, frame_num))
            m.camera = cam_obj

        if USE_START_HERO_CAM:
            bind_marker("CAM_Start_Hero", 1, cam_start)
            bind_marker("CAM_Chase_Main", intro_end_f, cam_chase)
        else:
            bind_marker("CAM_Chase_Main", 1, cam_chase)

        for k_i, (cut_in, cut_out, cam_fly) in enumerate(flyby_cuts, start=1):
            bind_marker(f"CAM_Flyby_{k_i}", cut_in, cam_fly)
            bind_marker(f"CAM_Chase_Resume_{k_i}", cut_out, cam_chase)

        if USE_FINISH_HERO_CAM:
            bind_marker("CAM_Finish_Hero", fin_cut_f, cam_finish)

    print(
        f"[cam] Created Cam_Start_Hero (1..{intro_end_f}), Cam_Lead_Chase ({intro_end_f}..{fin_cut_f}), "
        f"{len(flyby_cuts)} Fly-By cutaways, and Cam_Finish_Hero ({fin_cut_f}..{n_frames})."
    )


# ==============================================================================
# WORLD & COMPOSITOR BLOOM (Stream/YouTube Look)
# ==============================================================================

def setup_cinematic_look(scene: bpy.types.Scene, map_name: str = "mmod", total_runs: int = 0):
    # Configurable 16:9 YouTube MP4 render settings (driven by Studio GUI or defaults)
    scene.render.resolution_x = RENDER_RES_X
    scene.render.resolution_y = RENDER_RES_Y
    scene.render.resolution_percentage = 100
    scene.render.fps = RENDER_FPS
    # CRITICAL for crash-free Ctrl+F12 with dynamic HUD handlers: lock UI during render!
    scene.render.use_lock_interface = True

    # Fast EEVEE tuning for emissive neon scenes (disables wasted raytracing/shadow passes -> 4-6x faster!)
    # Note: EEVEE sub-frame motion blur segfaults (0xC0000005) on dynamic FONT/TrimCurve topology;
    # Cinematic Motion Blur is applied safely post-render in ffmpeg instead!
    scene.render.use_motion_blur = False
    if hasattr(scene, "eevee"):
        ee = scene.eevee
        if hasattr(ee, "taa_render_samples"):
            ee.taa_render_samples = RENDER_SAMPLES
        if hasattr(ee, "use_raytracing"):
            ee.use_raytracing = False
        if hasattr(ee, "use_shadows"):
            ee.use_shadows = False
        if hasattr(ee, "use_volumetric_shadows"):
            ee.use_volumetric_shadows = False

    if RENDER_OUTPUT_PATH_OVERRIDE:
        out_file = Path(RENDER_OUTPUT_PATH_OVERRIDE)
        out_file.parent.mkdir(parents=True, exist_ok=True)
    else:
        renders_dir = PROJECT_ROOT / "renders"
        renders_dir.mkdir(parents=True, exist_ok=True)
        raw_name = Path(RENDER_OUTPUT_NAME.strip()).name if RENDER_OUTPUT_NAME.strip() else f"{map_name}_{total_runs}runs.mp4"
        fname = raw_name if raw_name.lower().endswith(".mp4") else f"{raw_name}.mp4"
        out_file = renders_dir / fname
    scene.render.filepath = str(out_file)
    try:
        ims = scene.render.image_settings
        if hasattr(ims, "media_type"):
            ims.media_type = "VIDEO"  # Blender 5.0+ API
        else:
            ims.file_format = "FFMPEG"
        scene.render.ffmpeg.format = "MPEG4"
        scene.render.ffmpeg.codec = "H264"
        scene.render.ffmpeg.constant_rate_factor = "MEDIUM"
        scene.render.ffmpeg.ffmpeg_preset = "REALTIME"
    except Exception as exc:
        print(f"[warn] Could not pre-set FFmpeg output ({exc}); configure Output Properties manually.")

    if SETUP_DARK_WORLD:
        world = scene.world
        if world is None:
            world = bpy.data.worlds.new("MMod_Night_World")
            scene.world = world
        w_nt = _ensure_nodes(world)
        w_nt.nodes.clear()
        wn = w_nt.nodes
        wl = w_nt.links
        w_out = wn.new("ShaderNodeOutputWorld")
        w_out.location = (420, 0)
        bg = wn.new("ShaderNodeBackground")
        bg.inputs["Strength"].default_value = 1.0
        bg.location = (200, 0)
        tc = wn.new("ShaderNodeTexCoord")
        tc.location = (-500, 0)
        sep = wn.new("ShaderNodeSeparateXYZ")
        sep.location = (-300, 0)
        ramp = wn.new("ShaderNodeValToRGB")
        ramp.location = (-60, 0)
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = (0.006, 0.011, 0.024, 1.0)   # deep nadir
        e_mid = ramp.color_ramp.elements.new(0.48)
        e_mid.color = (0.022, 0.042, 0.082, 1.0)                         # subtle twilight horizon glow
        ramp.color_ramp.elements[2].position = 0.85
        ramp.color_ramp.elements[2].color = (0.005, 0.009, 0.022, 1.0)   # rich midnight zenith
        wl.new(tc.outputs["Generated"], sep.inputs["Vector"])
        wl.new(sep.outputs["Z"], ramp.inputs["Fac"])
        wl.new(ramp.outputs["Color"], bg.inputs["Color"])
        wl.new(bg.outputs["Background"], w_out.inputs["Surface"])

    if SETUP_BLOOM_COMPOSITOR:
        try:
            scene.render.use_compositing = True
            if hasattr(scene, "compositing_node_group"):
                old_ng = bpy.data.node_groups.get("MMod_Bloom_Comp")
                if old_ng is not None:
                    bpy.data.node_groups.remove(old_ng)
                c_ng = bpy.data.node_groups.new("MMod_Bloom_Comp", "CompositorNodeTree")
                c_ng.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
                cn = c_ng.nodes
                cl = c_ng.links
                rl = cn.new("CompositorNodeRLayers")
                rl.location = (-320, 0)
                glare = cn.new("CompositorNodeGlare")
                glare.location = (0, 0)
                if "Type" in glare.inputs:
                    glare.inputs["Type"].default_value = "Bloom"
                if "Quality" in glare.inputs:
                    glare.inputs["Quality"].default_value = "Medium"
                if "Threshold" in glare.inputs:
                    glare.inputs["Threshold"].default_value = 1.25
                if "Strength" in glare.inputs:
                    glare.inputs["Strength"].default_value = 0.45
                if "Size" in glare.inputs:
                    glare.inputs["Size"].default_value = 0.6
                g_out = cn.new("NodeGroupOutput")
                g_out.location = (300, 0)
                cl.new(rl.outputs["Image"], glare.inputs["Image"])
                cl.new(glare.outputs["Image"], g_out.inputs["Image"])
                scene.compositing_node_group = c_ng
        except Exception as exc:
            print(f"[warn] Could not set up Blender 5.3 bloom compositor: {exc}")
    else:
        scene.render.use_compositing = False


# ==============================================================================
# NATIVE IN-BLENDER HUD (Renders directly in Cycles/EEVEE, follows camera cuts!)
# ==============================================================================

_HUD_PRE_HANDLER_NAME = "_mmod_hud_pre_handler"
_HUD_POST_HANDLER_NAME = "_mmod_hud_post_handler"


def _make_hud_material(
    name: str,
    color: tuple[float, float, float],
    strength: float = 1.6,
    alpha: float = 1.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    nt = _ensure_nodes(mat)
    # ALWAYS use DITHERED in EEVEE so additive 3D trails NEVER sort in front of the HUD!
    if hasattr(mat, "surface_render_method"):
        mat.surface_render_method = "DITHERED"
    if hasattr(mat, "use_backface_culling"):
        mat.use_backface_culling = False

    nt.nodes.clear()
    nodes = nt.nodes
    links = nt.links

    out = nodes.new("ShaderNodeOutputMaterial")
    out.location = (520, 0)

    em = nodes.new("ShaderNodeEmission")
    em.name = "HUD_Emission"
    em.inputs["Color"].default_value = (color[0], color[1], color[2], 1.0)
    em.inputs["Strength"].default_value = strength
    em.location = (80, 80)

    transp = nodes.new("ShaderNodeBsdfTransparent")
    transp.location = (80, -80)

    lp = nodes.new("ShaderNodeLightPath")
    lp.location = (-220, -180)

    mul_alpha = nodes.new("ShaderNodeMath")
    mul_alpha.name = "HUD_Alpha"
    mul_alpha.operation = "MULTIPLY"
    mul_alpha.inputs[0].default_value = alpha
    mul_alpha.location = (80, -220)

    mix = nodes.new("ShaderNodeMixShader")
    mix.location = (320, 0)

    links.new(lp.outputs["Is Camera Ray"], mul_alpha.inputs[1])
    links.new(mul_alpha.outputs["Value"], mix.inputs["Fac"])
    links.new(transp.outputs["BSDF"], mix.inputs[1])
    links.new(em.outputs["Emission"], mix.inputs[2])
    links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def _make_hud_quad(
    name: str,
    width: float,
    height: float,
    pos: tuple[float, float, float],
    mat: bpy.types.Material,
    parent: bpy.types.Object,
    col: bpy.types.Collection,
    anchor: str = "CENTER",
) -> bpy.types.Object:
    remove_object_if_exists(name)
    mesh = bpy.data.meshes.new(name)
    if anchor == "LEFT":
        x0, x1 = 0.0, width
    else:
        x0, x1 = -width * 0.5, width * 0.5
    y0, y1 = -height * 0.5, height * 0.5
    mesh.from_pydata(
        [(x0, y0, 0.0), (x1, y0, 0.0), (x1, y1, 0.0), (x0, y1, 0.0)],
        [],
        [(0, 1, 2, 3)],
    )
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    obj.data.materials.append(mat)
    obj.parent = parent
    obj.location = pos
    col.objects.link(obj)
    return obj


def _make_hud_text(
    name: str,
    body: str,
    size: float,
    pos: tuple[float, float, float],
    mat: bpy.types.Material,
    parent: bpy.types.Object,
    col: bpy.types.Collection,
    align_x: str = "LEFT",
    align_y: str = "CENTER",
    shadow: bool = True,
) -> bpy.types.Object:
    remove_object_if_exists(name)
    remove_object_if_exists(f"{name}_Shd")
    cu = bpy.data.curves.new(name=name, type="FONT")
    cu.body = body
    cu.size = size
    cu.align_x = align_x
    cu.align_y = align_y
    cu.materials.append(mat)
    obj = bpy.data.objects.new(name, cu)
    obj.parent = parent
    obj.location = pos
    col.objects.link(obj)

    if shadow:
        mat_shd = bpy.data.materials.get("HUD_Mat_Shadow") or _make_hud_material(
            "HUD_Mat_Shadow", (0.008, 0.012, 0.022), strength=1.0, alpha=1.0
        )
        cu_s = bpy.data.curves.new(name=f"{name}_Shd", type="FONT")
        cu_s.body = body
        cu_s.size = size
        cu_s.align_x = align_x
        cu_s.align_y = align_y
        cu_s.materials.append(mat_shd)
        shd = bpy.data.objects.new(f"{name}_Shd", cu_s)
        shd.parent = obj
        shd.location = (size * 0.06, -size * 0.06, -0.0004)
        col.objects.link(shd)
    return obj


def _format_timer(sec: float) -> str:
    m = int(sec // 60)
    s = sec - m * 60
    return f"{m:02d}:{s:05.2f}"


def _set_text(obj: bpy.types.Object | None, text: str):
    if obj and obj.type == "FONT" and obj.data.body != text:
        obj.data.body = text
        shd = bpy.data.objects.get(f"{obj.name}_Shd")
        if shd and shd.type == "FONT" and shd.data.body != text:
            shd.data.body = text


def _set_mat(obj: bpy.types.Object | None, mat: bpy.types.Material | None):
    if obj and mat and obj.data and obj.data.materials and obj.data.materials[0] != mat:
        obj.data.materials[0] = mat


def _set_hidden(obj: bpy.types.Object, hide: bool):
    if obj.hide_viewport != hide:
        obj.hide_viewport = hide
    if obj.hide_render != hide:
        obj.hide_render = hide
    for ch in obj.children:
        if ch.hide_viewport != hide:
            ch.hide_viewport = hide
        if ch.hide_render != hide:
            ch.hide_render = hide


def _mmod_hud_pre_handler(scene: bpy.types.Scene, depsgraph=None):
    """Runs BEFORE depsgraph evaluation: updates FONT text, materials, and nametag positions cleanly."""
    cinema = bpy.app.driver_namespace.get("mmod_hud_cinema")
    if not cinema:
        return

    frames = cinema["frames"]
    if not frames:
        return
    idx = max(0, min(len(frames) - 1, scene.frame_current - 1))
    fr = frames[idx]

    # Update text readouts (dirty-checked to avoid redundant FONT mesh rebuilds!)
    _set_text(bpy.data.objects.get("HUD_Txt_Timer"), _format_timer(fr["t"]))

    fin = fr["finishedRunners"]
    map_lower = cinema.get("mapName", "").lower()
    mode = cinema.get("gamemode", "SURF").upper()
    prefix = "" if map_lower.startswith(mode.lower() + "_") else f"{mode}  ·  "
    active_str = f"{prefix}{fr['activeRunners']} LEFT  ·  {fin} FIN" if fin > 0 else f"{prefix}{cinema['totalRuns']} RUNS"
    _set_text(bpy.data.objects.get("HUD_Txt_Active"), active_str)

    total_stages = max(1, len(cinema.get("stages", [])))
    if fr["t"] >= cinema.get("wrTime", 1e9):
        stage_str = "FINISH"
    elif total_stages > 1:
        stage_str = f"STAGE {fr['stage']} / {total_stages}"
    else:
        stage_str = "LINEAR"
    _set_text(bpy.data.objects.get("HUD_Txt_Stage"), stage_str)

    # Update Stage Progress Pips
    m_pip_done = bpy.data.materials.get("HUD_Mat_Cyan")
    m_pip_cur = bpy.data.materials.get("HUD_Mat_Gold")
    m_pip_todo = bpy.data.materials.get("HUD_Mat_BarBg")
    if m_pip_done and m_pip_cur and m_pip_todo:
        cur_s = int(fr["stage"])
        total_s = min(12, total_stages)
        for s_i in range(1, total_s + 1):
            pip = bpy.data.objects.get(f"HUD_Pip_S{s_i}")
            _set_mat(pip, m_pip_done if s_i < cur_s else (m_pip_cur if s_i == cur_s else m_pip_todo))

    # Update Top-N Race Tower rows in LIVE DYNAMIC RACE ORDER
    lb = cinema.get("leaderboard", [])
    top_trackers = cinema.get("topTrackers", [])
    m_white = bpy.data.materials.get("HUD_Mat_White")
    m_gold = bpy.data.materials.get("HUD_Mat_Gold")
    m_muted = bpy.data.materials.get("HUD_Mat_Muted")
    m_cyan = bpy.data.materials.get("HUD_Mat_Cyan")
    order = fr.get("liveOrder") or list(range(min(10, len(lb))))
    if lb and m_white and m_gold:
        cur_t = fr["t"]
        n_rows = min(HUD_TOP_N, len(lb))
        for slot in range(min(n_rows, len(order))):
            r_i = int(order[slot])
            if r_i < 0 or r_i >= len(lb):
                continue
            entry = lb[r_i]
            pip = bpy.data.objects.get(f"HUD_LB_Pip_{slot}")
            row = bpy.data.objects.get(f"HUD_LB_Row_{slot}")
            gap_txt = bpy.data.objects.get(f"HUD_LB_Gap_{slot}")
            finished = cur_t >= entry["runTime"]

            _set_mat(pip, bpy.data.materials.get(f"HUD_Mat_Player_{r_i}"))
            _set_text(row, f"{slot + 1:>2}  {entry['playerName'][:11]}")
            _set_mat(row, m_gold if finished else m_white)

            if finished:
                _set_text(gap_txt, f"{entry['runTime']:.2f}s" if r_i == 0 else f"+{entry['gap']:.2f}s")
                _set_mat(gap_txt, m_gold)
            else:
                spd_arr = top_trackers[r_i].get("speeds", []) if r_i < len(top_trackers) else []
                if spd_arr and idx < len(spd_arr):
                    _set_text(gap_txt, f"{spd_arr[idx]:,} u/s")
                    _set_mat(gap_txt, m_cyan if slot == 0 else (m_muted or m_white))
                else:
                    _set_text(gap_txt, "WR" if r_i == 0 else f"+{entry['gap']:.2f}")
                    _set_mat(gap_txt, m_gold if r_i == 0 else (m_muted or m_white))

    # Update floating 3D nametag text & world positions (orientation + camera-locking happens in post!)
    if top_trackers:
        cur_t = fr["t"]
        n_track = min(10, len(top_trackers))
        live_pos = {int(r_i): slot + 1 for slot, r_i in enumerate(order)}
        for i in range(n_track):
            trk = top_trackers[i]
            tag = bpy.data.objects.get(f"MMod_Tag_{i}")
            if tag is None:
                continue
            cur_rank = live_pos.get(i, i + 1)
            pos_arr = trk.get("positions", [])
            done_run = cur_t > float(trk.get("runTime", 1e9)) + 0.12
            if cur_rank > 6 or not pos_arr or idx * 3 + 2 >= len(pos_arr) or done_run:
                _set_hidden(tag, True)
                continue
            _set_hidden(tag, False)
            tag.location = Vector((pos_arr[idx * 3], pos_arr[idx * 3 + 1], pos_arr[idx * 3 + 2]))
            _set_text(bpy.data.objects.get(f"MMod_Tag_{i}_Txt"), f"#{cur_rank} {trk['playerName'][:13]}")


def _mmod_hud_post_handler(scene: bpy.types.Scene, depsgraph=None):
    """Runs AFTER camera markers & TRACK_TO constraints evaluate: locks HUD rig & billboards 3D tags (transforms only -> crash-safe!)."""
    cinema = bpy.app.driver_namespace.get("mmod_hud_cinema")
    if not cinema:
        return
    rig = bpy.data.objects.get("MMod_HUD_Rig")
    cam = scene.camera
    if rig is None or cam is None or cam.type != "CAMERA":
        return

    # Use evaluated camera transform from depsgraph so TRACK_TO + Timeline Camera Markers are 100% exact!
    cam_eval = cam.evaluated_get(depsgraph) if depsgraph is not None else cam
    cam_mw = cam_eval.matrix_world.copy()

    hud_dist = 0.22
    lens = max(1.0, cam_eval.data.lens)
    sensor_w = cam_eval.data.sensor_width
    vis_w = hud_dist * (sensor_w / lens)
    rig.matrix_world = cam_mw @ Matrix.Translation((0.0, 0.0, -hud_dist))
    rig.scale = (vis_w, vis_w, vis_w)

    # Billboard visible 3D nametags to exact evaluated camera rotation & distance
    top_trackers = cinema.get("topTrackers", [])
    if top_trackers:
        cam_rot = cam_mw.to_quaternion()
        cam_pos = cam_mw.translation
        for i in range(min(10, len(top_trackers))):
            tag = bpy.data.objects.get(f"MMod_Tag_{i}")
            if tag is None or tag.hide_render:
                continue
            dist = (tag.location - cam_pos).length
            if dist > 85.0 or dist < 2.8:
                _set_hidden(tag, True)
                continue
            tag.rotation_mode = "QUATERNION"
            tag.rotation_quaternion = cam_rot
            sc = max(0.30, min(1.75, dist * 0.034))
            tag.scale = (sc, sc, sc)


def _match_run_index(entry: dict, manifest_runs: list[dict], fallback: int) -> int:
    name = entry.get("playerName", "")
    rt = float(entry.get("runTime", 0.0))
    for r in manifest_runs:
        if r.get("playerName") == name and abs(float(r.get("runTime", -1.0)) - rt) < 0.05:
            return int(r["runIndex"])
    return fallback


def build_blender_hud(cinema: dict, scene: bpy.types.Scene, manifest: dict | None = None):
    hud_col = get_or_create_collection("MMod_HUD")
    manifest_runs = manifest.get("runs", []) if manifest else []

    # Clean up previous HUD objects
    for obj in list(hud_col.objects):
        remove_object_if_exists(obj.name)

    rig = _new_empty("MMod_HUD_Rig", hud_col)
    rig.empty_display_size = 0.05

    # Materials — Boxless Momentum Mod × BHWC Broadcast palette (alpha=1.0 -> zero 4-sample dither grain!)
    mat_border = _make_hud_material("HUD_Mat_BarBg", (0.13, 0.19, 0.29), strength=1.0, alpha=1.0)
    mat_white = _make_hud_material("HUD_Mat_White", (0.98, 0.99, 1.0), strength=1.9, alpha=1.0)
    mat_muted = _make_hud_material("HUD_Mat_Muted", (0.64, 0.74, 0.88), strength=1.45, alpha=1.0)
    mat_gold = _make_hud_material("HUD_Mat_Gold", (1.0, 0.84, 0.24), strength=2.1, alpha=1.0)
    mat_cyan = _make_hud_material("HUD_Mat_Cyan", (0.08, 0.88, 1.0), strength=2.2, alpha=1.0)

    # --- 1. Top-Left Boxless Header + Integrated Stage Progress Pips (zero top-center clutter!) ---
    _make_hud_quad("HUD_Accent_TL", 0.0038, 0.038, (-0.468, 0.236, 0.001), mat_cyan, rig, hud_col)
    _make_hud_text(
        "HUD_Txt_Map",
        cinema.get("mapName", "surf_kitsune"),
        0.0155, (-0.456, 0.244, 0.001), mat_white, rig, hud_col, align_x="LEFT"
    )
    _make_hud_text(
        "HUD_Txt_Active",
        f"{cinema.get('gamemode', 'SURF').upper()}  ·  {cinema['totalRuns']} RUNS",
        0.0088, (-0.456, 0.225, 0.001), mat_muted, rig, hud_col, align_x="LEFT"
    )
    total_stages = min(12, max(1, len(cinema.get("stages", []))))
    if total_stages > 1:
        pip_gap = 0.0035
        bar_w = 0.195
        pip_w = (bar_w - (total_stages - 1) * pip_gap) / total_stages
        start_x = -0.468
        for s_i in range(1, total_stages + 1):
            px = start_x + (s_i - 1) * (pip_w + pip_gap)
            _make_hud_quad(
                f"HUD_Pip_S{s_i}", pip_w, 0.0042, (px, 0.207, 0.001),
                mat_border, rig, hud_col, anchor="LEFT"
            )

    # --- 2. Left-Edge Boxless Color-Matched Top-N Race Tower (live `u/s` -> gold finish times!) ---
    lb = cinema.get("leaderboard", [])
    top_trackers = cinema.get("topTrackers", [])
    for i, entry in enumerate(lb[:HUD_TOP_N]):
        ry = 0.186 - i * 0.0185
        r_idx = (
            int(top_trackers[i]["runIndex"])
            if i < len(top_trackers) and "runIndex" in top_trackers[i]
            else _match_run_index(entry, manifest_runs, i)
        )
        p_rgb = _runner_rgb(r_idx)
        mat_player = _make_hud_material(f"HUD_Mat_Player_{i}", p_rgb, strength=2.3, alpha=1.0)

        _make_hud_quad(f"HUD_LB_Pip_{i}", 0.0040, 0.0125, (-0.468, ry, 0.001), mat_player, rig, hud_col)
        _make_hud_text(
            f"HUD_LB_Row_{i}",
            f"{entry['rank']:>2}  {entry['playerName'][:11]}",
            0.0090, (-0.456, ry, 0.001), mat_white, rig, hud_col, align_x="LEFT"
        )
        _make_hud_text(
            f"HUD_LB_Gap_{i}",
            "0 u/s",
            0.0084, (-0.242, ry, 0.001), mat_cyan if i == 0 else mat_muted, rig, hud_col, align_x="RIGHT"
        )

    # --- 3. Top-Right Run Timer + WR Benchmark + Stage (keeps BOTH bottom corners 100% open!) ---
    _make_hud_quad("HUD_Accent_TR", 0.0040, 0.068, (0.468, 0.221, 0.001), mat_gold, rig, hud_col)
    _make_hud_text(
        "HUD_Txt_Timer",
        "00:00.00",
        0.0235, (0.456, 0.241, 0.001), mat_white, rig, hud_col, align_x="RIGHT"
    )
    _make_hud_text(
        "HUD_Txt_WRTime",
        f"WR  {_format_timer(cinema.get('wrTime', 0.0))}  ·  {cinema.get('wrPlayer', 'WR')[:13]}",
        0.0092, (0.456, 0.214, 0.001), mat_gold, rig, hud_col, align_x="RIGHT"
    )
    _make_hud_text(
        "HUD_Txt_Stage",
        "STAGE 1 / 1",
        0.0102, (0.456, 0.195, 0.001), mat_muted, rig, hud_col, align_x="RIGHT"
    )

    # --- 5. Tight, Sleek Floating 3D Nametags for all Top 10 (live Top 6 shown at any moment!) ---
    tag_col = bpy.data.collections.get("MMod_Nametags")
    if tag_col is not None:
        for obj in list(tag_col.objects):
            remove_object_if_exists(obj.name)

    if CREATE_3D_NAMETAGS and cinema.get("topTrackers"):
        tag_col = get_or_create_collection("MMod_Nametags")
        # Solid deep obsidian (alpha=1.0) eliminates EEVEE dither noise at 4 samples!
        mat_tag_bg = _make_hud_material("HUD_Mat_TagBg", (0.006, 0.009, 0.017), strength=1.0, alpha=1.0)
        for i, trk in enumerate(cinema["topTrackers"][:10]):
            r_idx = int(trk.get("runIndex", _match_run_index(trk, manifest_runs, i)))
            p_rgb = _runner_rgb(r_idx)
            mat_p = _make_hud_material(f"HUD_Mat_TagAccent_{i}", p_rgb, strength=2.4, alpha=1.0)

            label = f"#{i + 1} {trk['playerName'][:13]}"
            pill_w = max(1.75, 0.215 * len(label) + 0.42)
            pill_h = 0.56

            tag_root = _new_empty(f"MMod_Tag_{i}", tag_col)
            tag_root.empty_display_size = 0.1

            _make_hud_quad(f"MMod_Tag_{i}_Bg", pill_w, pill_h, (0.0, 0.32, 0.0), mat_tag_bg, tag_root, tag_col)
            _make_hud_quad(f"MMod_Tag_{i}_Stripe", 0.12, pill_h, (-pill_w * 0.5 + 0.06, 0.32, 0.01), mat_p, tag_root, tag_col)
            _make_hud_text(
                f"MMod_Tag_{i}_Txt", label, 0.34,
                (-pill_w * 0.5 + 0.24, 0.31, 0.02), mat_white, tag_root, tag_col,
                align_x="LEFT", align_y="CENTER", shadow=False
            )

    # Split pre (FONT/materials) + post (evaluated camera transforms only) -> 100% locked HUD & crash-free!
    bpy.app.driver_namespace["mmod_hud_cinema"] = cinema
    stale_names = {"_mmod_hud_frame_handler", _HUD_PRE_HANDLER_NAME, _HUD_POST_HANDLER_NAME}
    for handler_list in (bpy.app.handlers.frame_change_pre, bpy.app.handlers.frame_change_post):
        for h in list(handler_list):
            if getattr(h, "__name__", "") in stale_names:
                handler_list.remove(h)
    bpy.app.handlers.frame_change_pre.append(_mmod_hud_pre_handler)
    bpy.app.handlers.frame_change_post.append(_mmod_hud_post_handler)
    _mmod_hud_pre_handler(scene)
    _mmod_hud_post_handler(scene)
    print("[hud] Built native in-Blender HUD (pre text/materials + post camera-lock sync).")


# ==============================================================================
# AUTOMATIC BSP MAP GEOMETRY LOADER (True Materials + Source UVs)
# ==============================================================================

def create_map_material(mat_name: str = "MMod_Dark_Arena_Map") -> bpy.types.Material:
    """Fallback dark architectural matte shader if a map has no BSP material table."""
    mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
    nt = _ensure_nodes(mat)
    nt.nodes.clear()
    nodes = nt.nodes
    links = nt.links

    out = nodes.new("ShaderNodeOutputMaterial")
    out.location = (540, 0)

    # Normal-Z + Fresnel rim gives crisp 3D ramp readability with zero wireframe clutter
    geom = nodes.new("ShaderNodeNewGeometry")
    geom.location = (-560, 140)
    sep = nodes.new("ShaderNodeSeparateXYZ")
    sep.location = (-360, 140)

    ramp = nodes.new("ShaderNodeValToRGB")
    ramp.location = (-140, 140)
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = (0.012, 0.016, 0.028, 1.0)   # dark walls/undersides
    ramp.color_ramp.elements[1].position = 1.0
    ramp.color_ramp.elements[1].color = (0.075, 0.105, 0.165, 1.0)   # crisp lit ramp slopes

    # Subtle ambient occlusion darkens corners/creases for realistic architectural depth
    ao = nodes.new("ShaderNodeAmbientOcclusion")
    ao.samples = 8
    ao.inputs["Distance"].default_value = 4.0
    ao.location = (-140, -100)

    mix_ao = nodes.new("ShaderNodeMix")
    mix_ao.data_type = "RGBA"
    mix_ao.blend_type = "MULTIPLY"
    mix_ao.inputs["Factor"].default_value = 0.75
    mix_ao.location = (100, 80)

    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.65
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.45
    if "Emission Strength" in bsdf.inputs:
        bsdf.inputs["Emission Strength"].default_value = 0.35
    bsdf.location = (280, 60)

    links.new(geom.outputs["Normal"], sep.inputs["Vector"])
    links.new(sep.outputs["Z"], ramp.inputs["Fac"])
    links.new(ramp.outputs["Color"], mix_ao.inputs[6])
    links.new(ao.outputs["Color"], mix_ao.inputs[7])
    links.new(mix_ao.outputs[2], bsdf.inputs["Base Color"])
    if "Emission Color" in bsdf.inputs:
        links.new(mix_ao.outputs[2], bsdf.inputs["Emission Color"])
    links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def _create_bsp_material(entry: dict, export_dir: Path | None = None) -> bpy.types.Material:
    """Build an authentic Momentum Mod material from packed BSP .vtf textures (if present) or procedural fallback."""
    raw_name = entry.get("name", "default")
    mat_name = f"BSP_{raw_name}"[:63]
    mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
    nt = _ensure_nodes(mat)
    nt.nodes.clear()
    nodes = nt.nodes
    links = nt.links

    out = nodes.new("ShaderNodeOutputMaterial")
    out.location = (520, 0)

    r, g, b = entry.get("rgb", [0.15, 0.15, 0.15])
    lower = raw_name.lower()

    # 0. Real packed BSP .vtf texture (decoded to PNG by bsp.ts Lump 40 extractor!)
    tex_rel = entry.get("textureFile")
    if tex_rel and export_dir is not None and "black" not in lower:
        tex_path = export_dir / tex_rel
        if tex_path.exists():
            try:
                img = bpy.data.images.load(str(tex_path), check_existing=True)
                img.colorspace_settings.name = "sRGB"
                tc = nodes.new("ShaderNodeTexCoord")
                tc.location = (-520, 0)
                tex = nodes.new("ShaderNodeTexImage")
                tex.image = img
                tex.extension = "REPEAT"
                tex.location = (-260, 0)
                links.new(tc.outputs["UV"], tex.inputs["Vector"])

                is_surface_tile = ("grid" in lower or "brick" in lower or "floor" in lower or "wall" in lower)
                is_glow = (
                    (bool(entry.get("isUnlit")) or bool(entry.get("isSelfIllum")) or ("neon" in lower and "noglow" not in lower) or "light" in lower)
                    and not is_surface_tile
                )
                if is_glow:
                    em = nodes.new("ShaderNodeEmission")
                    em.inputs["Strength"].default_value = 1.65 if ("neon" in lower or "light" in lower) else 1.1
                    em.location = (220, 0)
                    links.new(tex.outputs["Color"], em.inputs["Color"])
                    links.new(em.outputs["Emission"], out.inputs["Surface"])
                    return mat

                bsdf = nodes.new("ShaderNodeBsdfPrincipled")
                bsdf.inputs["Roughness"].default_value = 0.42 if ("ramp" in lower or "grid" in lower) else 0.62
                if "Specular IOR Level" in bsdf.inputs:
                    bsdf.inputs["Specular IOR Level"].default_value = 0.55
                if "Emission Strength" in bsdf.inputs:
                    # Neon grid/brick floors glow softly without blowing out flat!
                    bsdf.inputs["Emission Strength"].default_value = 0.72 if "neon" in lower else 0.24
                bsdf.location = (200, 0)
                links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
                if "Emission Color" in bsdf.inputs:
                    links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
                links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
                return mat
            except Exception as exc:
                print(f"[warn] Could not load packed texture {tex_path}: {exc}")

    # 0b. Water surfaces (Source uses procedural water shaders without a .vtf basetexture)
    if "water" in lower:
        bsdf = nodes.new("ShaderNodeBsdfPrincipled")
        is_dark = "black" in lower or "sewer" in lower
        bsdf.inputs["Base Color"].default_value = (0.015, 0.035, 0.055, 1.0) if is_dark else (0.03, 0.14, 0.22, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.12
        if "Specular IOR Level" in bsdf.inputs:
            bsdf.inputs["Specular IOR Level"].default_value = 0.85
        if "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = (0.01, 0.05, 0.09, 1.0)
            bsdf.inputs["Emission Strength"].default_value = 0.25
        bsdf.location = (220, 0)
        links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
        return mat

    # 1. Glowing Neons & Lights (NEONS/NEON_*, LIGHTS/*, CUSTOM/RAINBOW*)
    if ("neon" in lower and "noglow" not in lower) or "light" in lower or "rainbow" in lower:
        em = nodes.new("ShaderNodeEmission")
        if "light" in lower and (r + g + b) < 0.05:
            r, g, b = 0.92, 0.96, 1.0
        elif "rainbow" in lower:
            r, g, b = 0.25, 0.85, 1.0
        em.inputs["Color"].default_value = (r, g, b, 1.0)
        em.inputs["Strength"].default_value = 2.6
        em.location = (240, 0)
        links.new(em.outputs["Emission"], out.inputs["Surface"])
        return mat

    # 2. Unlit Neon accents (NEON_*_NOGLOW)
    if "neon" in lower:
        em = nodes.new("ShaderNodeEmission")
        em.inputs["Color"].default_value = (r, g, b, 1.0)
        em.inputs["Strength"].default_value = 1.15
        em.location = (240, 0)
        links.new(em.outputs["Emission"], out.inputs["Surface"])
        return mat

    # 3. Authentic Momentum Mod Grid Walls/Floors (GRIDS/GRID_*) using exact BSP UVs!
    if "grid" in lower:
        tc = nodes.new("ShaderNodeTexCoord")
        tc.location = (-520, 0)
        brick = nodes.new("ShaderNodeTexBrick")
        brick.offset = 0.0
        brick.inputs["Scale"].default_value = 4.0
        brick.inputs["Mortar Size"].default_value = 0.035
        brick.inputs["Mortar Smooth"].default_value = 0.15
        brick.inputs["Brick Width"].default_value = 0.5
        brick.inputs["Row Height"].default_value = 0.5
        # Dark tile interior + subtle colored neon grid mortar lines
        line_r = min(1.0, max(0.18, r * 12.0))
        line_g = min(1.0, max(0.18, g * 12.0))
        line_b = min(1.0, max(0.18, b * 12.0))
        if "white" in lower:
            line_r, line_g, line_b = 0.45, 0.50, 0.58
        brick.inputs["Color1"].default_value = (0.012, 0.015, 0.022, 1.0)
        brick.inputs["Color2"].default_value = (0.015, 0.018, 0.026, 1.0)
        brick.inputs["Mortar"].default_value = (line_r, line_g, line_b, 1.0)
        brick.location = (-220, 0)

        bsdf = nodes.new("ShaderNodeBsdfPrincipled")
        bsdf.inputs["Roughness"].default_value = 0.65
        if "Emission Strength" in bsdf.inputs:
            bsdf.inputs["Emission Strength"].default_value = 0.55
        bsdf.location = (180, 0)

        links.new(tc.outputs["UV"], brick.inputs["Vector"])
        links.new(brick.outputs["Color"], bsdf.inputs["Base Color"])
        if "Emission Color" in bsdf.inputs:
            links.new(brick.outputs["Color"], bsdf.inputs["Emission Color"])
        links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
        return mat

    # 4. Solid black enclosure walls (TOOLS/TOOLSBLACK) so neighboring stages NEVER bleed through walls!
    if "black" in lower:
        bsdf = nodes.new("ShaderNodeBsdfPrincipled")
        bsdf.inputs["Base Color"].default_value = (0.003, 0.004, 0.007, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.92
        bsdf.location = (220, 0)
        links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
        return mat

    # 5. Surf Ramps & Standard Brushes (concrete/metal/wood with subtle UV texture + reflectivity RGB)
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (max(0.06, r), max(0.06, g), max(0.06, b), 1.0)
    bsdf.inputs["Roughness"].default_value = 0.58
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.5
    if "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = (r * 0.45, g * 0.45, b * 0.45, 1.0)
        bsdf.inputs["Emission Strength"].default_value = 0.35
    bsdf.location = (220, 0)
    links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def load_map_geometry(export_dir: Path, manifest: dict) -> bpy.types.Object | None:
    map_info = manifest.get("mapGeometry")
    if not map_info:
        return None

    bin_path = export_dir / map_info["binaryFile"]
    if not bin_path.exists():
        return None

    raw = bin_path.read_bytes()
    v_count = int(map_info["vertexCount"])
    t_count = int(map_info["triangleCount"])
    v_off = int(map_info["vertexOffset"])
    i_off = int(map_info["indexOffset"])

    verts = np.frombuffer(raw, dtype=np.float32, count=v_count * 3, offset=v_off)
    indices = np.frombuffer(raw, dtype=np.uint32, count=t_count * 3, offset=i_off)

    # Safety bounds check so corrupt indices can never segfault Blender
    if v_count <= 0 or t_count <= 0 or int(indices.max()) >= v_count:
        print("[warn] Skipping map geometry: invalid vertex/index counts.")
        return None

    map_name = manifest.get("mapName", "mmod_map")
    obj_name = f"MMod_Map_{map_name}"
    remove_object_if_exists(obj_name)

    mesh = bpy.data.meshes.new(obj_name)
    mesh.vertices.add(v_count)
    mesh.vertices.foreach_set("co", verts)

    mesh.loops.add(t_count * 3)
    mesh.loops.foreach_set("vertex_index", indices)

    mesh.polygons.add(t_count)
    mesh.polygons.foreach_set("loop_start", np.arange(0, t_count * 3, 3, dtype=np.int32))
    mesh.polygons.foreach_set("loop_total", np.full(t_count, 3, dtype=np.int32))

    # Load exact BSP UVs if present
    if "uvOffset" in map_info:
        uvs = np.frombuffer(raw, dtype=np.float32, count=t_count * 6, offset=int(map_info["uvOffset"]))
        uv_layer = mesh.uv_layers.new(name="UVMap")
        uv_layer.data.foreach_set("uv", uvs)

    # Load per-face BSP materials if present
    mat_entries = map_info.get("materials", [])
    if mat_entries and "matIndexOffset" in map_info:
        mat_indices = np.frombuffer(raw, dtype=np.int32, count=t_count, offset=int(map_info["matIndexOffset"]))
        for entry in mat_entries:
            mesh.materials.append(_create_bsp_material(entry, export_dir=export_dir))
        mesh.polygons.foreach_set("material_index", np.clip(mat_indices, 0, len(mat_entries) - 1))
    else:
        mesh.materials.append(create_map_material())

    mesh.update(calc_edges=True)

    map_col = get_or_create_collection("MMod_Map")
    obj = bpy.data.objects.new(obj_name, mesh)
    map_col.objects.link(obj)
    print(f"[map] Imported {obj_name} ({v_count:,} verts, {t_count:,} tris, {len(mat_entries)} BSP materials)!")
    return obj


# ==============================================================================
# OPTIONAL: DARK MATTE MAP OVERRIDE
# ==============================================================================

def apply_dark_map_material(collection_name: str):
    col = bpy.data.collections.get(collection_name)
    if col is None:
        print(f"[warn] Collection '{collection_name}' not found; skipping dark map override.")
        return

    mat = bpy.data.materials.get("MMod_Dark_Map")
    if mat is None:
        mat = bpy.data.materials.new("MMod_Dark_Map")
    nt = _ensure_nodes(mat)
    bsdf = nt.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.015, 0.017, 0.022, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.85

    count = 0
    for obj in col.all_objects:
        if obj.type == "MESH":
            obj.data.materials.clear()
            obj.data.materials.append(mat)
            count += 1
    print(f"[map] Applied dark matte material to {count} mesh objects in '{collection_name}'.")


# ==============================================================================
# MAIN ENTRY POINT
# ==============================================================================

def main():
    export_dir = Path(EXPORT_DIR)
    print(f"[mmod] Loading export from: {export_dir}")
    manifest, arrays, cinema = load_export(export_dir)

    map_name = manifest.get("mapName", "mmod_map")
    trail_col = get_or_create_collection("MMod_Trails")
    obj_name = f"MMod_Trails_{map_name}"

    obj = build_polyline_mesh(obj_name, manifest, arrays, trail_col)
    # Auto-scale emission strength so small tests glow vibrantly and 100+ run swarms don't blow out
    auto_strength = max(DEFAULT_EMISSION_STRENGTH, min(0.95, 4.5 / max(1, manifest["totalRuns"])))
    mat = create_trail_material(color_attr=COLOR_BY, emission_strength=auto_strength)
    ng = create_trail_geonodes(f"MMod_Trails_GN_{map_name}", mat)

    mod = obj.modifiers.new(name="MModTrails", type="NODES")
    mod.node_group = ng

    scene = bpy.context.scene
    setup_cinematic_look(scene, map_name=map_name, total_runs=int(manifest["totalRuns"]))

    fps = int(cinema.get("fps", RENDER_FPS)) if cinema else RENDER_FPS
    scene.render.fps = fps
    full_end = len(cinema["frames"]) if cinema and cinema.get("frames") else max(120, int(manifest["maxRunTime"] * fps))
    scene.frame_start = max(1, int(RENDER_FRAME_START)) if RENDER_FRAME_START else 1
    scene.frame_end = min(full_end, int(RENDER_FRAME_END)) if RENDER_FRAME_END else full_end

    # Clean up disabled optional collections so toggling OFF in Studio GUI removes stale objects
    if not LOAD_BUILT_IN_MAP:
        mc = bpy.data.collections.get("MMod_Map")
        if mc:
            for o in list(mc.objects):
                remove_object_if_exists(o.name)
    map_obj = load_map_geometry(export_dir, manifest) if LOAD_BUILT_IN_MAP else None

    if CREATE_CAMERAS and cinema:
        build_cinematic_cameras(cinema, scene, map_obj=map_obj)
    elif CREATE_CAMERAS:
        print("[warn] cinema.json not found — re-run `extract` to generate cameras.")

    if CREATE_BLENDER_HUD and cinema:
        build_blender_hud(cinema, scene, manifest=manifest)
    else:
        for cname in ("MMod_HUD", "MMod_Nametags"):
            hc = bpy.data.collections.get(cname)
            if hc:
                for o in list(hc.objects):
                    remove_object_if_exists(o.name)
        stale_names = {"_mmod_hud_frame_handler", _HUD_PRE_HANDLER_NAME, _HUD_POST_HANDLER_NAME}
        for handler_list in (bpy.app.handlers.frame_change_pre, bpy.app.handlers.frame_change_post):
            for h in list(handler_list):
                if getattr(h, "__name__", "") in stale_names:
                    handler_list.remove(h)

    # Ensure a single clean directional key light for 3D ramp readability
    if "MMod_Arena_Sun" not in bpy.data.objects:
        ldata = bpy.data.lights.new("MMod_Arena_Sun", type="SUN")
        ldata.energy = 1.6
        ldata.color = (0.75, 0.86, 1.0)
        lobj = bpy.data.objects.new("MMod_Arena_Sun", ldata)
        lobj.rotation_euler = (0.65, 0.25, 0.8)
        bpy.context.scene.collection.objects.link(lobj)

    if DARK_MAP_COLLECTION:
        apply_dark_map_material(DARK_MAP_COLLECTION)

    print(
        f"[mmod] Ready! {manifest['totalRuns']} runs "
        f"({manifest['totalSplines']} splines, {manifest['totalPoints']:,} points) for {map_name}."
    )
    print("[mmod] Press Numpad 0 (Camera View) + Spacebar to play!")


if __name__ == "__main__":
    main()
