# Box room of examples/gi-room-check.mjs (--lighting sky) rebuilt in Blender Cycles, as the independent check of src/pathtrace.js.
# Run: blender -b --factory-startup --python tools/ptcheck/room_cycles.py -- <outDir> [samples] [diffuse|principled]
#      blender -b --factory-startup --python tools/ptcheck/room_cycles.py -- <outDir> <samples> bake <room-uv.json>
# bake: the light map reference of the lightmap baker spike (tools/lmspike): the room boxes come from room-uv.json (world positions + the spike's uv1 atlas), Cycles bakes
# Diffuse with Direct + Indirect and no Color into one float image of the same size (bake.bin, float32 rgba, row 0 = v 0) = irradiance / PI. Direct is ticked as well because with
# the sky as the only light, the sky reaching a texel straight is Cycles' "direct" light but belongs in the light map (only a lamp's or the sun's direct light stays realtime).
# diffuse (default): Diffuse BSDF 0.5. principled: Principled BSDF base 0.5, roughness 1, metallic 0, IOR 1.5 (F0 0.04), the closest Cycles has to three's MeshStandardMaterial.
# Coordinates: three (x, y up, z) -> Blender (x, -z, y). All surfaces Diffuse BSDF 0.5, world = uniform colour 1 (radiance 1), Standard view, no denoise,
# so the linear pixel values are radiance exactly as the tracer's frame (exposure 1). Writes <cam>.bin (float32 rgba, row 0 = top) per camera.
import bpy, math, sys, os
import numpy as np
from mathutils import Vector

argv = sys.argv[sys.argv.index('--') + 1:]
out = argv[0]; spp = int(argv[1]) if len(argv) > 1 else 4096
MODEL = argv[2] if len(argv) > 2 else 'diffuse'
BAKE = MODEL == 'bake'
if BAKE: MODEL = 'diffuse'
os.makedirs(out, exist_ok=True)
W, H = 480, 272
CAMS = {'high': ((-1.6, 1.9, 5.6), (0.9, 0.4, 2.2), 80), 'low': ((-1.7, 0.35, 4.6), (0.6, 0.1, 2.6), 70), 'up': ((-1.6, 0.5, 5.6), (0.8, 2.4, 2.0), 80)}
def B(p): return Vector((p[0], -p[2], p[1]))

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
mat = bpy.data.materials.new('wall'); mat.use_nodes = True
nt = mat.node_tree; nt.nodes.clear()
if MODEL == 'principled':
    d = nt.nodes.new('ShaderNodeBsdfPrincipled'); d.inputs['Base Color'].default_value = (0.5, 0.5, 0.5, 1)
    d.inputs['Roughness'].default_value = 1.0; d.inputs['Metallic'].default_value = 0.0; d.inputs['IOR'].default_value = 1.5; d.inputs['Specular IOR Level'].default_value = 0.5
else:
    d = nt.nodes.new('ShaderNodeBsdfDiffuse'); d.inputs['Color'].default_value = (0.5, 0.5, 0.5, 1); d.inputs['Roughness'].default_value = 0
o = nt.nodes.new('ShaderNodeOutputMaterial'); nt.links.new(d.outputs[0], o.inputs[0])


def box(x0, x1, y0, y1, z0, z1):
    bpy.ops.mesh.primitive_cube_add(size=1, location=B(((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)))
    ob = bpy.context.object; ob.scale = (x1 - x0, z1 - z0, y1 - y0); ob.data.materials.append(mat)
T = 0.2
if BAKE:
    import json
    data = json.load(open(argv[3]))
    RES = data['res']
    for m in data['meshes']:
        P = m['position']; U = m['uv1']; I = m['index'] or list(range(len(P) // 3))
        verts = [B((P[i], P[i + 1], P[i + 2])) for i in range(0, len(P), 3)]
        faces = [(I[i], I[i + 1], I[i + 2]) for i in range(0, len(I), 3)]
        me = bpy.data.meshes.new(m['name']); me.from_pydata(verts, [], faces); me.update()
        uvl = me.uv_layers.new(name='uv1')
        for poly in me.polygons:
            for li in poly.loop_indices:
                vi = me.loops[li].vertex_index; uvl.data[li].uv = (U[vi * 2], U[vi * 2 + 1])
        me.materials.append(mat)
        ob = bpy.data.objects.new(m['name'], me); sc.collection.objects.link(ob)
else:
  box(-2 - T, 2 + T, -T, 0, -T, 6 + T); box(-2 - T, 2 + T, 2.5, 2.5 + T, -T, 6 + T)
  box(-2 - T, -2, 0, 2.5, -T, 6 + T); box(2, 2 + T, 0, 2.5, -T, 6 + T); box(-2, 2, 0, 2.5, 6, 6 + T)
  box(-2, -1, 0, 2.5, -T, 0); box(1, 2, 0, 2.5, -T, 0); box(-1, 1, 0, 0.9, -T, 0); box(-1, 1, 2.1, 2.5, -T, 0)
  box(-0.6, 0.6, 0.70, 0.75, 2.6, 3.4)
  for x, z in [(-0.55, 2.65), (0.55, 2.65), (-0.55, 3.35), (0.55, 3.35)]: box(x - 0.03, x + 0.03, 0, 0.70, z - 0.03, z + 0.03)
bpy.ops.mesh.primitive_plane_add(size=190, location=B((0, -0.1, 0))); bpy.context.object.data.materials.append(mat)

w = bpy.data.worlds.new('sky'); w.use_nodes = True; sc.world = w
bg = w.node_tree.nodes['Background']; bg.inputs['Color'].default_value = (1, 1, 1, 1); bg.inputs['Strength'].default_value = 1

sc.render.engine = 'CYCLES'; sc.render.resolution_x = W; sc.render.resolution_y = H; sc.render.resolution_percentage = 100
sc.view_settings.view_transform = 'Standard'; sc.view_settings.look = 'None'; sc.view_settings.exposure = 0; sc.view_settings.gamma = 1
sc.cycles.samples = spp; sc.cycles.use_adaptive_sampling = False; sc.cycles.use_denoising = False
sc.cycles.max_bounces = 64; sc.cycles.diffuse_bounces = 64; sc.cycles.glossy_bounces = 64; sc.cycles.transmission_bounces = 64; sc.cycles.transparent_max_bounces = 64
sc.cycles.sample_clamp_direct = 0; sc.cycles.sample_clamp_indirect = 0; sc.cycles.caustics_reflective = True; sc.cycles.caustics_refractive = True
sc.cycles.filter_width = 1.5
sc.cycles.light_sampling_threshold = 0
try:
    pr = bpy.context.preferences.addons['cycles'].preferences
    pr.compute_device_type = 'OPTIX'; pr.get_devices()
    for dv in pr.devices: dv.use = dv.type == 'OPTIX'
    sc.cycles.device = 'GPU'
except Exception as e: print('GPU setup failed', e)
sc.render.image_settings.file_format = 'OPEN_EXR'; sc.render.image_settings.color_depth = '32'

if BAKE:
    img = bpy.data.images.new('bake', RES, RES, alpha=True, float_buffer=True)
    tn = nt.nodes.new('ShaderNodeTexImage'); tn.image = img; nt.nodes.active = tn
    bpy.ops.object.select_all(action='DESELECT')
    for ob in sc.objects:
        if ob.type == 'MESH' and ob.data.uv_layers.get('uv1'): ob.select_set(True); bpy.context.view_layer.objects.active = ob
    sc.render.bake.margin = 0; sc.render.bake.use_clear = True
    bpy.ops.object.bake(type='DIFFUSE', pass_filter={'DIRECT', 'INDIRECT'}, margin=0, use_clear=True)
    a = np.array(img.pixels[:], dtype=np.float32)
    a.tofile(os.path.join(out, 'bake.bin')); print('BAKE', RES, 'mean', a.reshape(-1, 4)[:, :3].mean())
    sys.exit(0)

for name, (pos, tgt, fov) in CAMS.items():
    cd = bpy.data.cameras.new(name); cd.sensor_fit = 'VERTICAL'; cd.sensor_height = 24
    cd.lens = 12 / math.tan(math.radians(fov) / 2); cd.clip_start = 0.05; cd.clip_end = 1000
    co = bpy.data.objects.new(name, cd); sc.collection.objects.link(co)
    co.location = B(pos); co.rotation_euler = (B(tgt) - B(pos)).to_track_quat('-Z', 'Y').to_euler()
    sc.camera = co
    path = os.path.join(out, name + '.exr'); sc.render.filepath = path
    bpy.ops.render.render(write_still=True)
    img = bpy.data.images.load(path)
    a = np.array(img.pixels[:], dtype=np.float32).reshape(H, W, 4)[::-1]
    a.tofile(os.path.join(out, name + '.bin')); print('CAM', name, 'mean', a[..., :3].mean())
