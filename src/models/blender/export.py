# Renames the parts and exports an FBX:
#   blender -b -Y --factory-startup model.blend --python export.py -- plan.json out.fbx
# plan.json  { "rename": { "Cube.012": "Head", ... }, "drop": ["Cube.003", ...],
#              "embed": true, "scale": 0.01, "accessories": [...] }
# embed  Path Mode Copy with Embed Textures ticked (false: Path Mode Auto, not embedded)
# scale  the export dialog's Scale (0.01 or 1.0)
# splits  parts to cut into their loose pieces first (common.split_parts), as the page shows them
# textures  images uploaded for parts, put on them as their colour (textures.py)
# accessories  see accessories.py
# rigs  bone chains for bending parts, see rig.py
# saveBlend, configHash  save a .blend instead of exporting ("Download rigged .blend"), marked with what it was made from
# fixFaces  Roblox's importer option "Invert Negative Faces": turn every mesh's faces to point outward,
#           and flip mirrored (negatively scaled) objects so they aren't inside out
# Parts not named in the plan keep their Blender name. The .blend is never saved.
import bpy, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import show_everything, parts

plan_path, fbx = sys.argv[sys.argv.index('--') + 1:][:2]
with open(plan_path, encoding='utf-8') as f:
    plan = json.load(f)
rename = plan.get('rename', {})
drop = set(plan.get('drop', []))
embed = bool(plan.get('embed', True))
scale = float(plan.get('scale', 0.01))

show_everything()
# Parts cut into their loose pieces on the page, the same way inspect.py did, so the names match.
if plan.get('splits'):
    from common import split_parts
    split_parts(plan['splits'])
# Textures uploaded for parts the .blend came without them for (textures.py), on the parts by their names now.
if plan.get('textures'):
    from textures import apply_textures
    apply_textures(plan['textures'])
by_name = {o.name: o for o in parts()}

# The parts of a weapon in the unit's own file are set aside first, so naming the body can't touch
# them; accessories.py moves them where the page put them and names them "A1 <part>".
held = {}
for acc in plan.get('accessories', []):
    if not acc.get('inFile'):
        continue
    for name in acc['meshes']:
        o = by_name.pop(name, None)
        if o is None:
            raise SystemExit(f"Weapon {acc['prefix']}: could not find the part {name}")
        held[name] = o

for name in drop:
    o = by_name.pop(name, None)
    if o:
        bpy.data.objects.remove(o, do_unlink=True)

# Two passes, so "Head" can move from one part to another without Blender
# turning the second into "Head.001".
moving = [(by_name[old], new) for old, new in rename.items() if old in by_name and new]
for i, (o, _) in enumerate(moving):
    o.name = f'__dt_{i}'
taken = {o.name for o in bpy.data.objects}
for o, new in moving:
    if new in taken:  # a part or other object that keeps its name already has it
        other = bpy.data.objects[new]
        other.name = f'{new} (old)'
    o.name = new
    taken.add(new)
    if o.data and o.data.users == 1:
        o.data.name = new

missing = [o for o, new in moving if o.name != new]
if missing:
    raise SystemExit('Could not rename: ' + ', '.join(o.name for o in missing))

# Weapons and other accessories, each where it was put on the page (accessories.py).
if plan.get('accessories'):
    from accessories import add_accessories
    add_accessories(plan['accessories'], held)

# Bones and weights for the parts that bend (rig.py).
if plan.get('rigs'):
    from rig import add_rigs
    add_rigs(plan['rigs'])

if plan.get('fixFaces'):
    import bmesh
    done = set()
    for o in bpy.context.scene.objects:
        if o.type != 'MESH' or o.data in done:
            continue
        done.add(o.data)
        bm = bmesh.new()
        bm.from_mesh(o.data)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        if o.matrix_world.determinant() < 0:
            for f in bm.faces:
                f.normal_flip()
        bm.to_mesh(o.data)
        bm.free()
        o.data.update()

README = '''DevTrack: this unit as it goes to Studio. Touch up the weights here, then upload this file back on
the unit's Models page ("Upload edited .blend"); the FBX is then made from it.

Keep the names: the meshes (Head, Torso, ArmRight... "Torso Cape"), the weapons' "A1 ..." meshes and their
"A1 Handle" cubes. A bending part's bones must start with its mesh's name ("Torso Cape A1") and live in its
armature ("Torso Cape Rig"); you can add bones, move them and repaint the weights.
If you change names, bending parts or weapons on the page, download a fresh copy: an older one won't be used.
'''

if plan.get('saveBlend'):
    bpy.context.scene['dt_config'] = plan.get('configHash') or ''
    text = bpy.data.texts.get('DevTrack README') or bpy.data.texts.new('DevTrack README')
    text.from_string(README)
    try:
        bpy.ops.file.pack_all()
    except RuntimeError as e:
        print('Could not pack every texture:', e)
    bpy.ops.wm.save_as_mainfile(filepath=fbx, copy=True, compress=True)
    print('DT_SAVED', fbx)
    raise SystemExit(0)

bpy.ops.export_scene.fbx(
    filepath=fbx, use_selection=False, use_visible=False,
    object_types={'MESH', 'ARMATURE', 'EMPTY'},
    global_scale=scale, apply_unit_scale=True, axis_forward='-Z', axis_up='Y',
    use_mesh_modifiers=True, mesh_smooth_type='FACE',
    add_leaf_bones=False, bake_anim=False,
    path_mode='COPY' if embed else 'AUTO', embed_textures=embed,
)
print('DT_EXPORTED', json.dumps(sorted(o.name for o in parts())))
