# Textures uploaded on the Models page, for parts whose .blend came without them (they weren't packed into
# it). Each item in the plan:
#   { part: the part's name in the file Blender has open, name: the image's file name, path: where it was written }
# The part gets a material of its own, "<part> Texture", with the image as its colour (an Image Texture into
# the Principled BSDF's Base Color, on the part's UV map), in place of whatever it had. The image is packed
# into the file, so an FBX made with Embed Textures carries it, and a saved .blend keeps it.
# A material of its own means another part that shared the old one is left alone.
import bpy, os


def _principled(mat):
    """The material's Principled BSDF, linked to its output (a new material in Blender 5 already has both)."""
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next((n for n in nodes if n.type == 'BSDF_PRINCIPLED'), None)
    out = next((n for n in nodes if n.type == 'OUTPUT_MATERIAL'), None)
    if bsdf is None:
        bsdf = nodes.new('ShaderNodeBsdfPrincipled')
    if out is None:
        out = nodes.new('ShaderNodeOutputMaterial')
        out.location = (300, 300)
    if not out.inputs['Surface'].is_linked:
        links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])
    return bsdf


def apply_textures(items):
    done, missing = [], []
    for it in items:
        o = bpy.data.objects.get(it['part'])
        if o is None or o.type != 'MESH':
            missing.append(it['part'])
            continue
        # The file's own image of that name, the one it was missing, steps aside so the upload keeps the name.
        old = bpy.data.images.get(it.get('name') or '')
        if old and not old.packed_file and not (old.filepath and os.path.exists(bpy.path.abspath(old.filepath))):
            old.name = f'{old.name} (missing)'
        img = bpy.data.images.load(it['path'], check_existing=False)
        img.name = it.get('name') or img.name
        img.pack()
        mat = bpy.data.materials.new(f"{o.name} Texture")
        try:
            mat.use_nodes = True  # always on in Blender 5; needed before that
        except AttributeError:
            pass
        bsdf = _principled(mat)
        tex = mat.node_tree.nodes.new('ShaderNodeTexImage')
        tex.image = img
        tex.location = (bsdf.location.x - 400, bsdf.location.y)
        mat.node_tree.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
        if o.data.users > 1:  # shared with another object: change a copy of its own
            o.data = o.data.copy()
        o.data.materials.clear()
        o.data.materials.append(mat)
        for p in o.data.polygons:
            p.material_index = 0
        done.append(o.name)
    if missing:
        print('DT_TEXTURE_MISSING', ', '.join(missing))
    return done
