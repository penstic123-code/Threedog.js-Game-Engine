# Blender 4.5: blender -b --factory-startup -P tools/ptcheck/bedroom_cycles.py -- room.json 1024
import bpy, sys, math, json
import numpy as np
from pathlib import Path
from mathutils import Quaternion, Vector
args = sys.argv[sys.argv.index('--')+1:]
cfg = Path(args[0]).resolve()
p = json.loads(cfg.read_text(encoding='utf8'))
out = cfg.parent
bpy.ops.wm.read_factory_settings(use_empty=True)
s = bpy.context.scene
bpy.ops.import_scene.gltf(filepath=p['file'])
rot = Quaternion((1,0,0), math.pi/2)
def add(name, data):
    o = bpy.data.objects.new(name, data)
    s.collection.objects.link(o)
    return o
c = s.camera = add('Bedroom', bpy.data.cameras.new('Camera'))
c.location = rot @ Vector(p['pos'])
c.rotation_mode = 'QUATERNION'
x,y,z,w = p['quat']
c.rotation_quaternion = rot @ Quaternion((w,x,y,z))
c.data.sensor_fit = 'VERTICAL'
c.data.sensor_height = 24
c.data.lens = 12 / math.tan(math.radians(p['fov'])/2)
c.data.clip_start = .05
c.data.clip_end = 500
sun = add('Window sunlight', bpy.data.lights.new('Sun','SUN'))
sun.rotation_euler = (rot @ Vector(p['dir'])).to_track_quat('Z','Y').to_euler()
sun.data.energy = p['power']
sun.data.color = p['sun']
sun.data.angle = math.radians(p['angle'])
s.world = bpy.data.worlds.new('Sky')
s.world.use_nodes = True
s.world.node_tree.nodes.get('Background').inputs[0].default_value = (*p['sky'],1)
s.render.engine = 'CYCLES'
s.render.resolution_x, s.render.resolution_y, s.render.resolution_percentage = 640,360,100
s.cycles.samples = int(args[1])
s.cycles.use_adaptive_sampling = False
s.cycles.use_denoising = False
s.cycles.max_bounces = s.cycles.diffuse_bounces = s.cycles.glossy_bounces = 64
s.cycles.sample_clamp_direct = s.cycles.sample_clamp_indirect = 0
s.cycles.light_sampling_threshold = 0
prefs = bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type = 'OPTIX'
prefs.get_devices()
for d in prefs.devices:
    d.use = d.type == 'OPTIX'
if any(d.use for d in prefs.devices): s.cycles.device = 'GPU'
s.view_settings.view_transform = 'Standard'
s.render.image_settings.file_format = 'OPEN_EXR'
s.render.image_settings.color_depth = '32'
s.render.filepath = str(out/'bedroom.exr')
bpy.ops.file.pack_all()
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(filepath=str(out/'bedroom.blend'))
bpy.ops.render.render(write_still=True)
img = bpy.data.images.load(s.render.filepath)
a = np.array(img.pixels[:],dtype=np.float32).reshape(360,640,4)[::-1,:,:3]
a.tofile(out/'cycles.rgb')
s.render.image_settings.file_format = 'PNG'
s.render.image_settings.color_depth = '8'
s.view_settings.view_transform = 'AgX'
s.view_settings.exposure = math.log2(3.6)
img.save_render(str(out/'cycles.png'),scene=s)
print('Cycles mean',a.mean((0,1)))
