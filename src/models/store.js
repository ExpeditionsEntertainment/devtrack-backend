// store.js
// The model viewer's files: a .blend the bot was handed in Discord, the GLB
// Blender made from it for the browser, the list of parts, and what each part
// was named on the viewer. Table "ModelFile", made on first use.
//
// What a part is called is stored as its category ("Head", "Head Accessory",
// or "drop" to leave it out) plus, for accessories, a word for it ("Hood").
// The final names are worked out at export (plan()), in the house style of a
// finished unit (Cid): the body meshes are Head, Torso, ArmRight, ArmLeft,
// LegRight, LegLeft; an accessory is its limb's mesh name and its word
// ("Head Hood", "ArmRight Sleeve"), or "<limb> Accessory N" with no word.
//
// Weapons and other accessories: any model can be attached to a unit
// ("ModelAccessory": which model, its name, the spot it hangs from, and where
// it sits, saved from the page). At export Blender adds its meshes to the
// unit's FBX at that spot, named "A<n> <mesh>", plus a marker "A<n> Handle"
// where the hand grips; the Mac turns those into the Cid structure (a Model
// under the limb with a Handle part, a Motor6D to each mesh and a Weld from
// the limb to the Handle).
// A weapon can also be in the unit's own file: an accessory row whose model is the unit itself
// ("in the file"), with its parts picked on the page (each part's category is "weapon:<its id>").
// It's positioned the same way, from where it sits in the file, and exported the same way: its
// parts are taken out of the body, moved, and named "A<n> <part>", with the Handle marker.
//
// Bending parts (wings, capes, hair): the body stays R6, welded; an accessory part can be given
// a bone chain ("rigs", per part: kind, bones per chain, chains, smooth, and each chain's root and
// tip in the viewer's space, plus "mid", its inner joints, once any is moved to curve it, and "paint",
// brush dabs that anchor areas, which then move less, or loosen them, which then move more). At export Blender makes an armature "<mesh> Rig" with bones
// "<mesh> A1", "A2"... and weights every vertex along the chain (rig.py; the page works out the
// same weights for its preview), so the mesh comes into Studio skinned, its bones inside it.
// "Download rigged .blend" saves that same file for touching up the weights by hand; uploaded back
// ("edited"), it's used for the FBX instead, as long as the names and rig it was made from are
// still the page's (configHash).
//
// Split: a part that holds both sides (both arms in one mesh, a mirror never applied; inspect.py says so
// with "sides") can be cut into its two sides ("splits": the parts to cut, in order). Its loose pieces go
// to the side of the part's middle they're on, so a bracelet stays with its arm. The .blend stays as it
// was; Blender cuts them each time it opens the file or exports it (common.py split_parts), naming the
// sides "<part> 1" (the -X side) and "<part> 2", each with its origin in its own middle. Each side keeps
// the part's category unless that was a body part (there's only one Left Arm); joining back puts the
// part back, not named.
//
// Double sided: any part, and any accessory as a whole, can be marked to show
// both faces in Studio (MeshPart.DoubleSided, which only Studio and plugins can
// set). The Studio job carries the FBX names of those meshes; the Mac sets it.
//
// "Send to Studio" keeps an FBX on the model and queues it for the Mac worker
// (~/RobloxPipeline/tools/studio_worker.py), which uploads it to Roblox and
// imports it into Studio. studioStatus: queued → uploading → importing → done,
// or failed at any step.
//
// "Get .rbxm" asks the same worker to save the unit, as it is in Studio now,
// as an .rbxm, which the bot then posts to its channel. rbxmStatus: queued →
// saving → done, or failed.

const { getPrisma, newId } = require('../assets/db');
const blender = require('./blender');
const blobs = require('../blobs');

const PRIMARY = ['Head', 'Torso', 'Right Arm', 'Left Arm', 'Right Leg', 'Left Leg'];
const SECONDARY = PRIMARY.map(p => `${p} Accessory`);
const DROP = 'drop';
const CATEGORIES = [...PRIMARY, ...SECONDARY];
// A part of a weapon in the unit's own file: "weapon:<the accessory's id>".
const WEAPON = 'weapon:';
const weaponOf = cat => (typeof cat === 'string' && cat.startsWith(WEAPON) ? cat.slice(WEAPON.length) : null);
// The mesh name each body category gets in Studio (a finished unit's house style).
const MESH_NAME = { Head: 'Head', Torso: 'Torso', 'Right Arm': 'ArmRight', 'Left Arm': 'ArmLeft', 'Right Leg': 'LegRight', 'Left Leg': 'LegLeft' };
const FROM_MESH_NAME = Object.fromEntries(Object.entries(MESH_NAME).map(([k, v]) => [v.toLowerCase(), k]));
// Where an accessory can hang from, and the rig part its Handle is welded to.
const SPOTS = {
  'right-hand': 'Right Arm', 'left-hand': 'Left Arm', back: 'Torso', waist: 'Torso', head: 'Head', 'right-leg': 'Right Leg', 'left-leg': 'Left Leg',
};

class ModelError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ready = new WeakSet(); // per database client
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ModelFile" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "uploadedBy" TEXT,
    "sourceUrl" TEXT,
    "status" TEXT NOT NULL DEFAULT 'converting',
    "error" TEXT,
    "blend" BYTEA NOT NULL,
    "glb" BYTEA,
    "parts" JSONB,
    "blender" TEXT,
    "assignments" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "exportedAt" TIMESTAMP,
    "exportedBy" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ModelAccessory" (
    "id" TEXT PRIMARY KEY,
    "unitId" TEXT NOT NULL,
    "accessoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "spot" TEXT NOT NULL,
    "placement" JSONB,
    "doubleSided" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "ModelAccessory" ADD COLUMN IF NOT EXISTS "doubleSided" BOOLEAN NOT NULL DEFAULT false`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ModelTexture" (
    "id" TEXT PRIMARY KEY,
    "modelId" TEXT NOT NULL,
    "part" TEXT NOT NULL,
    "fileName" TEXT,
    "mime" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "by" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ModelTexture_part" ON "ModelTexture" ("modelId", "part")`);
  for (const col of ['"rigs" JSONB NOT NULL DEFAULT \'{}\'::jsonb', '"editedBlend" BYTEA', '"editedGlb" BYTEA', '"editedInfo" JSONB',
    '"editedStatus" TEXT', '"editedError" TEXT', '"editedAt" TIMESTAMP', '"editedBy" TEXT',
    '"labels" JSONB NOT NULL DEFAULT \'{}\'::jsonb', '"doubleSided" JSONB NOT NULL DEFAULT \'[]\'::jsonb', '"kind" TEXT NOT NULL DEFAULT \'unit\'', '"format" TEXT NOT NULL DEFAULT \'blend\'',
    '"splits" JSONB NOT NULL DEFAULT \'[]\'::jsonb',
    '"studioStatus" TEXT', '"studioFbx" BYTEA', '"studioFbxName" TEXT', '"studioOptions" JSONB', '"studioAssetId" TEXT',
    '"studioError" TEXT', '"studioResult" JSONB', '"studioBy" TEXT', '"studioQueuedAt" TIMESTAMP', '"studioAt" TIMESTAMP',
    '"rbxmStatus" TEXT', '"rbxm" BYTEA', '"rbxmUnit" TEXT', '"rbxmSize" INTEGER', '"rbxmError" TEXT', '"rbxmPost" JSONB', '"rbxmBy" TEXT',
    '"rbxmQueuedAt" TIMESTAMP', '"rbxmAt" TIMESTAMP']) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // The files themselves are moved out to the bucket (blobs.js).
  await blobs.ensureSchema(prisma, ['ModelFile', 'ModelTexture']);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);

const STUDIO_ACTIVE = ['queued', 'uploading', 'importing'];
const STUDIO_REPORTS = ['uploading', 'importing', 'done', 'failed'];
const STUDIO_STALE_MIN = 15; // a job the Mac took and then went quiet on for this long has failed
const RBXM_ACTIVE = ['queued', 'saving'];
const SUMMARY_COLUMNS = `id, name, kind, format, labels, "doubleSided", splits, "uploadedBy", "sourceUrl", status, error, blender, parts, assignments, "exportedAt", "exportedBy",
  "createdAt", "updatedAt", "studioStatus", "studioAssetId", "studioError", "studioResult", "studioOptions", "studioBy", "studioQueuedAt", "studioAt",
  "rbxmStatus", "rbxmUnit", "rbxmSize", "rbxmError", "rbxmPost", "rbxmBy", "rbxmAt",
  rigs, "editedInfo", "editedStatus", "editedError", "editedAt", "editedBy"`;
const RIG_KINDS = ['cape', 'hair', 'wing', 'custom'];
const CHAIN_LETTERS = 'ABC';
// Anchor/loosen paint on a bending part: brush dabs { p: centre, r: radius, to: 0 anchor | 1 normal | 2 loosen, s: strength }.
const PAINT_TO = [0, 1, 2];
const MAX_DABS = 2000;

// The final name of every part, and the parts left out (see the top of this file).
// Accessories without a word are numbered per limb in part order: "Head Accessory 1", 2...
// Two that would end up with the same name get " 2", " 3" on the second and on.
function plan(parts, assignments, labels = {}) {
  const rename = {};
  const drop = [];
  const count = {};
  const used = new Set();
  const unique = name => {
    let out = name;
    for (let n = 2; used.has(out.toLowerCase()); n++) out = `${name} ${n}`;
    used.add(out.toLowerCase());
    return out;
  };
  for (const p of parts) {
    const cat = assignments[p.name];
    if (cat === DROP) { drop.push(p.name); continue; }
    if (PRIMARY.includes(cat)) rename[p.name] = unique(MESH_NAME[cat]);
  }
  for (const p of parts) {
    const cat = assignments[p.name];
    if (!SECONDARY.includes(cat)) continue;
    const limb = MESH_NAME[cat.replace(/ Accessory$/, '')];
    const word = cleanLabel(labels[p.name]);
    if (word) rename[p.name] = unique(`${limb} ${word}`);
    else { count[cat] = (count[cat] || 0) + 1; rename[p.name] = unique(`${limb} Accessory ${count[cat]}`); }
  }
  return { rename, drop };
}

const cleanLabel = v => String(v ?? '').replace(/[^\p{L}\p{N} _-]+/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);

function checkLabels(parts, labels) {
  if (labels == null) return {};
  if (typeof labels !== 'object' || Array.isArray(labels)) throw new ModelError(400, 'labels must be an object');
  const names = new Set(parts.map(p => p.name));
  const clean = {};
  for (const [part, word] of Object.entries(labels)) {
    if (!names.has(part)) throw new ModelError(400, `No part called "${part}"`);
    const w = cleanLabel(word);
    if (w) clean[part] = w;
  }
  return clean;
}

// weapons: the ids of the unit's weapons in its own file. A part on one that no longer exists (taken
// apart, then undone on the page) is just left unnamed.
function checkAssignments(parts, assignments, weapons = new Set()) {
  if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments)) throw new ModelError(400, 'assignments must be an object');
  const names = new Set(parts.map(p => p.name));
  const clean = {};
  const primaryOwner = {};
  for (const [part, cat] of Object.entries(assignments)) {
    if (!names.has(part)) throw new ModelError(400, `No part called "${part}"`);
    if (cat === null || cat === '') continue;
    if (weaponOf(cat) !== null) {
      if (weapons.has(weaponOf(cat))) clean[part] = cat;
      continue;
    }
    if (cat !== DROP && !CATEGORIES.includes(cat)) throw new ModelError(400, `"${cat}" is not a category`);
    if (PRIMARY.includes(cat)) {
      if (primaryOwner[cat]) throw new ModelError(400, `${cat} is on both "${primaryOwner[cat]}" and "${part}"`);
      primaryOwner[cat] = part;
    }
    clean[part] = cat;
  }
  return clean;
}

const summary = r => {
  const parts = json(r.parts) || [];
  const assignments = json(r.assignments) || {};
  return {
    id: r.id, name: r.name, kind: r.kind || 'unit', format: r.format || 'blend', uploadedBy: r.uploadedBy, sourceUrl: r.sourceUrl, status: r.status, error: r.error,
    blender: r.blender, partCount: parts.length, assigned: parts.filter(p => assignments[p.name]).length,
    exportedAt: r.exportedAt, exportedBy: r.exportedBy, createdAt: r.createdAt, updatedAt: r.updatedAt,
    studio: r.studioStatus ? {
      status: r.studioStatus, assetId: r.studioAssetId, error: r.studioError, result: json(r.studioResult), options: json(r.studioOptions),
      by: r.studioBy, queuedAt: r.studioQueuedAt, at: r.studioAt,
    } : null,
    rbxm: r.rbxmStatus ? {
      status: r.rbxmStatus, unit: r.rbxmUnit, size: r.rbxmSize, error: r.rbxmError, post: json(r.rbxmPost), by: r.rbxmBy, at: r.rbxmAt,
    } : null,
  };
};

async function expireStudio(prisma) {
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "studioStatus" = 'failed', "studioAt" = now(),
    "studioError" = 'The Mac worker stopped answering partway through. Send it again.'
    WHERE "studioStatus" IN ('uploading', 'importing') AND "studioAt" < now() - interval '${STUDIO_STALE_MIN} minutes'`);
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "rbxmStatus" = 'failed', "rbxmAt" = now(),
    "rbxmError" = 'The Mac worker stopped answering partway through. Try again.'
    WHERE "rbxmStatus" = 'saving' AND "rbxmAt" < now() - interval '${STUDIO_STALE_MIN} minutes'`);
}

// Turning a .blend into the viewer's GLB. Started on upload, and again when
// someone opens a model whose conversion a restart cut short.
const converting = new Set();
function startConvert(id, prisma = getPrisma(), inspect = blender.inspect) {
  if (converting.has(id)) return;
  converting.add(id);
  (async () => {
    try {
      const [row] = await prisma.$queryRawUnsafe(`SELECT "blend", "stored", format, parts, assignments, labels, "doubleSided", rigs, splits FROM "ModelFile" WHERE id = $1`, id);
      if (!row) return;
      const splits = json(row.splits) || [];
      const got = await inspect(await blobs.load(row, 'blend'), row.format || 'blend', splits);
      const { glb, parts, blender: version } = got;
      let names;
      if (json(row.parts)) {
        // Opened again because a part was split or joined back: what was named stays named.
        names = carryOver({ assignments: json(row.assignments) || {}, labels: json(row.labels) || {}, doubleSided: json(row.doubleSided) || [], rigs: json(row.rigs) || {} },
          parts.map(p => p.name), got.splits || {});
        await carryTextures(prisma, id, parts.map(p => p.name), got.splits || {});
      } else {
        const assignments = {};
        // Parts already named right: "Head", "Right Arm", or the house style "ArmRight".
        for (const p of parts) {
          const cat = PRIMARY.includes(p.name) ? p.name : FROM_MESH_NAME[p.name.toLowerCase()];
          if (cat && !Object.values(assignments).includes(cat)) assignments[p.name] = cat;
        }
        names = { assignments, labels: json(row.labels) || {}, doubleSided: json(row.doubleSided) || [], rigs: json(row.rigs) || {} };
      }
      // A part that turned out to be one piece isn't split after all.
      const cut = splits.filter(s => (got.splits?.[s] || []).length > 1);
      await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET status = 'ready', error = NULL, glb = $2, parts = $3::jsonb, blender = $4,
        assignments = $5::jsonb, labels = $6::jsonb, "doubleSided" = $7::jsonb, rigs = $8::jsonb, splits = $9::jsonb, "updatedAt" = now() WHERE id = $1`,
      id, glb, JSON.stringify(parts), version, JSON.stringify(names.assignments), JSON.stringify(names.labels), JSON.stringify(names.doubleSided),
      JSON.stringify(names.rigs), JSON.stringify(cut));
      console.log(`[Models] ${id}: ${parts.length} parts${cut.length ? ` (${cut.length} split)` : ''}`);
    } catch (err) {
      console.error(`[Models] ${id} failed:`, err.message);
      await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET status = 'failed', error = $2, "updatedAt" = now() WHERE id = $1`, id, err.message.slice(0, 2000)).catch(() => {});
    } finally {
      converting.delete(id);
    }
  })();
}

// After a split or join: names, words and double sided kept for the parts that are still there; a part
// just cut into pieces hands its category, word and double sided to each piece, unless it was a body part
// (Head, Torso, an arm or leg: there's only one of each). Bones go with the part they were on.
function carryOver(before, names, made) {
  const has = new Set(names);
  const keep = obj => Object.fromEntries(Object.entries(obj).filter(([k]) => has.has(k)));
  const out = { assignments: keep(before.assignments), labels: keep(before.labels), rigs: keep(before.rigs) };
  const both = new Set(before.doubleSided.filter(n => has.has(n)));
  for (const [whole, pieces] of Object.entries(made)) {
    if (pieces.length < 2 || has.has(whole)) continue;
    const cat = before.assignments[whole];
    for (const p of pieces.filter(n => has.has(n))) {
      if (cat && !PRIMARY.includes(cat) && !(p in out.assignments)) out.assignments[p] = cat;
      if (before.labels[whole] && !(p in out.labels)) out.labels[p] = before.labels[whole];
      if (before.doubleSided.includes(whole)) both.add(p);
    }
  }
  out.doubleSided = [...both];
  return out;
}

// Cut a part into its two sides, or put a split part back together; the model is opened again either way.
async function split(id, part, prisma = getPrisma(), inspect) {
  const model = await get(id, prisma);
  if (model.status !== 'ready') throw new ModelError(409, 'The model is not ready yet');
  if (model.format !== 'blend') throw new ModelError(400, 'Only a model opened from a .blend can be split');
  const p = model.parts.find(x => x.name === part);
  if (!p) throw new ModelError(400, `No part called "${part}"`);
  if (p.sides === false) throw new ModelError(400, `${part} has no separate left and right to split`);
  return reopen(id, [...model.splits, part], prisma, inspect);
}

async function joinBack(id, part, prisma = getPrisma(), inspect) {
  const model = await get(id, prisma);
  if (model.status !== 'ready') throw new ModelError(409, 'The model is not ready yet');
  if (!model.splits.includes(part)) throw new ModelError(400, `${part} was not split`);
  // Any of its pieces split again go back too.
  return reopen(id, model.splits.filter(s => s !== part && !s.startsWith(`${part} `)), prisma, inspect);
}

async function reopen(id, splits, prisma, inspect) {
  const done = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET splits = $2::jsonb, status = 'converting', error = NULL, "updatedAt" = now()
    WHERE id = $1 AND status = 'ready'`, id, JSON.stringify(splits));
  if (!done) throw new ModelError(409, 'The model is being opened already');
  startConvert(id, prisma, inspect);
  return { status: 'converting', splits };
}

// kind: 'unit' (from Discord) or 'accessory' (added on a unit's page). An accessory can also be an FBX.
async function create({ name, blend, uploadedBy, sourceUrl, kind = 'unit' }, prisma = getPrisma(), inspect) {
  await ensureSchema(prisma);
  if (!blend?.length) throw new ModelError(400, 'No file');
  // Plain, zstd-compressed (Blender 3+) or gzip-compressed (older) .blend; or a binary FBX.
  const head = blend.subarray(0, 4).toString('hex');
  const isBlend = blend.subarray(0, 7).toString('latin1') === 'BLENDER' || head === '28b52ffd' || head.startsWith('1f8b');
  const isFbx = blend.subarray(0, 18).toString('latin1') === 'Kaydara FBX Binary';
  if (!isBlend && !isFbx) throw new ModelError(400, 'That is not a .blend file or a binary .fbx');
  if (!['unit', 'accessory'].includes(kind)) throw new ModelError(400, 'kind must be unit or accessory');
  const id = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "ModelFile" (id, name, "uploadedBy", "sourceUrl", blend, kind, format) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    id, String(name || 'model.blend').slice(0, 200), uploadedBy || null, sourceUrl || null, blend, kind, isFbx ? 'fbx' : 'blend');
  startConvert(id, prisma, inspect);
  return { id };
}

async function list(prisma = getPrisma()) {
  await ensureSchema(prisma);
  await expireStudio(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT ${SUMMARY_COLUMNS} FROM "ModelFile" ORDER BY "createdAt" DESC LIMIT 200`);
  return rows.map(summary);
}

async function get(id, prisma = getPrisma(), inspect) {
  await ensureSchema(prisma);
  await expireStudio(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT ${SUMMARY_COLUMNS} FROM "ModelFile" WHERE id = $1`, id);
  if (!row) throw new ModelError(404, 'No such model');
  if (row.status === 'converting') startConvert(id, prisma, inspect); // a restart may have cut it short
  if (row.editedStatus === 'converting') startEditedConvert(id, prisma, inspect);
  const model = {
    ...summary(row), parts: json(row.parts) || [], assignments: json(row.assignments) || {}, labels: json(row.labels) || {},
    doubleSided: json(row.doubleSided) || [], rigs: json(row.rigs) || {}, splits: json(row.splits) || [],
    categories: { primary: PRIMARY, secondary: SECONDARY, meshNames: MESH_NAME, spots: SPOTS },
    accessories: await accessoriesOf(id, prisma), attachedTo: await attachedTo(id, prisma),
    textures: await texturesOf(id, prisma),
  };
  model.configHash = configHash(model, model.accessories);
  const info = json(row.editedInfo);
  model.edited = row.editedStatus ? {
    status: row.editedStatus, error: row.editedError, at: row.editedAt, by: row.editedBy, info,
    matches: row.editedStatus === 'ready' && info?.config === model.configHash,
  } : null;
  return model;
}

async function file(id, column, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT name, "${column}", "stored" FROM "ModelFile" WHERE id = $1`, id);
  if (!row) throw new ModelError(404, 'No such model');
  const data = await blobs.load(row, column);
  if (!data) throw new ModelError(409, 'Not ready yet');
  return { name: row.name, data };
}

async function setAssignments(id, assignments, prisma = getPrisma(), labels, doubleSided, rigs) {
  const model = await get(id, prisma);
  if (model.status !== 'ready') throw new ModelError(409, 'The model is not ready yet');
  const clean = checkAssignments(model.parts, assignments, new Set(model.accessories.filter(a => a.inFile).map(a => a.id)));
  const words = labels === undefined ? model.labels : checkLabels(model.parts, labels);
  let both = model.doubleSided;
  if (doubleSided !== undefined) {
    if (!Array.isArray(doubleSided)) throw new ModelError(400, 'doubleSided must be a list of part names');
    const names = new Set(model.parts.map(p => p.name));
    const bad = doubleSided.find(n => !names.has(n));
    if (bad !== undefined) throw new ModelError(400, `No part called "${bad}"`);
    both = [...new Set(doubleSided)];
  }
  const bones = rigs === undefined ? model.rigs : checkRigs(model.parts, rigs);
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET assignments = $2::jsonb, labels = $3::jsonb, "doubleSided" = $4::jsonb, rigs = $5::jsonb,
    "updatedAt" = now() WHERE id = $1`, id, JSON.stringify(clean), JSON.stringify(words), JSON.stringify(both), JSON.stringify(bones));
  return clean;
}

// ── bending parts ──

const finite3 = v => Array.isArray(v) && v.length === 3 && v.every(x => typeof x === 'number' && Number.isFinite(x));

function checkRigs(parts, rigs) {
  if (rigs == null) return {};
  if (typeof rigs !== 'object' || Array.isArray(rigs)) throw new ModelError(400, 'rigs must be an object');
  const names = new Set(parts.map(p => p.name));
  const clean = {};
  for (const [part, r] of Object.entries(rigs)) {
    if (!r) continue;
    if (!names.has(part)) throw new ModelError(400, `No part called "${part}"`);
    if (!RIG_KINDS.includes(r.kind)) throw new ModelError(400, `${part}: kind must be one of ${RIG_KINDS.join(', ')}`);
    const bones = Number(r.bones);
    if (!Number.isInteger(bones) || bones < 1 || bones > 8) throw new ModelError(400, `${part}: 1 to 8 bones per chain`);
    const smooth = Number(r.smooth ?? 0.6);
    if (!(smooth >= 0.05 && smooth <= 1)) throw new ModelError(400, `${part}: smooth must be between 0.05 and 1`);
    if (!Array.isArray(r.chains) || r.chains.length < 1 || r.chains.length > CHAIN_LETTERS.length) throw new ModelError(400, `${part}: 1 to 3 chains`);
    const chains = r.chains.map(c => {
      if (!c || !finite3(c.root) || !finite3(c.tip)) throw new ModelError(400, `${part}: each chain needs a root and a tip`);
      if (Math.hypot(c.tip[0] - c.root[0], c.tip[1] - c.root[1], c.tip[2] - c.root[2]) < 1e-6) throw new ModelError(400, `${part}: a chain's root and tip are the same point`);
      if (c.mid == null) return { root: c.root, tip: c.tip };
      // The joints between the bones, moved by hand to curve the chain (a tail); without them the bones are evenly spaced on a line.
      if (!Array.isArray(c.mid) || c.mid.length !== bones - 1 || !c.mid.every(finite3)) throw new ModelError(400, `${part}: a chain's mid needs ${bones - 1} points (one per joint)`);
      const pts = [c.root, ...c.mid, c.tip];
      if (pts.some((p, k) => k > 0 && Math.hypot(p[0] - pts[k - 1][0], p[1] - pts[k - 1][1], p[2] - pts[k - 1][2]) < 1e-6)) throw new ModelError(400, `${part}: two joints of a chain are the same point`);
      return { root: c.root, tip: c.tip, mid: c.mid };
    });
    const out = { kind: r.kind, bones, smooth, chains };
    if (r.paint != null) {
      if (!Array.isArray(r.paint) || r.paint.length > MAX_DABS) throw new ModelError(400, `${part}: paint must be a list of at most ${MAX_DABS} dabs`);
      out.paint = r.paint.map(d => {
        if (!d || !finite3(d.p) || !(d.r > 0 && d.r < 1e4) || !PAINT_TO.includes(d.to) || !(d.s > 0 && d.s <= 1)) {
          throw new ModelError(400, `${part}: each paint dab needs p (a point), r > 0, to 0, 1 or 2, and s between 0 and 1`);
        }
        return { p: d.p, r: d.r, to: d.to, s: d.s };
      });
      if (!out.paint.length) delete out.paint;
    }
    clean[part] = out;
  }
  return clean;
}

// The bone names of a part's rig: "<mesh> A1".."A<n>", then "B1".. for a second chain, and last "<mesh> Base"
// when it's painted: the bone at the root that no animation moves, holding what was anchored.
const boneNames = (mesh, rig) => [
  ...rig.chains.flatMap((c, ci) => Array.from({ length: rig.bones }, (_, k) => `${mesh} ${CHAIN_LETTERS[ci]}${k + 1}`)),
  ...(rig.paint?.length ? [`${mesh} Base`] : []),
];

// The rigs that will be made: only on accessory parts that are in the FBX, by their final name.
function rigPlan(model, steps) {
  const dropped = new Set(steps.drop);
  return model.parts.filter(p => model.rigs[p.name] && SECONDARY.includes(model.assignments[p.name]) && !dropped.has(p.name) && steps.rename[p.name])
    .map(p => {
      const r = model.rigs[p.name];
      const mesh = steps.rename[p.name];
      return { part: p.name, mesh, kind: r.kind, bones: r.bones, smooth: r.smooth, chains: r.chains, paint: r.paint || [], names: boneNames(mesh, r) };
    });
}

// What a rigged .blend was made from: the names, the rigs and the accessories. An edited .blend is only
// used while this is still the same, so a file made before a change can't quietly undo it.
function configHash(model, accs) {
  const steps = plan(model.parts, model.assignments, model.labels);
  const cfg = { splits: model.splits || [], rename: steps.rename, drop: steps.drop, rigs: rigPlan(model, steps), acc: (accs || []).map(a => [a.accessoryId, a.name, a.spot, a.placement, ...(a.inFile ? [a.parts] : [])]) };
  return require('crypto').createHash('sha1').update(JSON.stringify(cfg)).digest('hex').slice(0, 12);
}

// ── weapons and other accessories ──

// Each accessory on a unit. One in the unit's own file (inFile) lists its parts, in the file's order.
async function accessoriesOf(unitId, prisma) {
  const rows = await prisma.$queryRawUnsafe(`SELECT a.id, a."accessoryId", a.name, a.spot, a.placement, a."doubleSided", m.name AS "fileName", m.status,
      m.error, m.parts, m.assignments FROM "ModelAccessory" a LEFT JOIN "ModelFile" m ON m.id = a."accessoryId"
    WHERE a."unitId" = $1 ORDER BY a."createdAt"`, unitId);
  return rows.map(r => {
    const inFile = r.accessoryId === unitId;
    const parts = json(r.parts) || [];
    const asg = json(r.assignments) || {};
    return {
      id: r.id, accessoryId: r.accessoryId, name: r.name, spot: r.spot, limb: SPOTS[r.spot], placement: json(r.placement), doubleSided: !!r.doubleSided,
      file: r.fileName ? { name: r.fileName, status: r.status, error: r.error, parts: parts.length } : null,
      ...(inFile ? { inFile: true, parts: parts.filter(p => asg[p.name] === WEAPON + r.id).map(p => p.name) } : {}),
    };
  });
}

// The units a model is attached to as an accessory (not counting a weapon in a unit's own file).
async function attachedTo(accessoryId, prisma) {
  return prisma.$queryRawUnsafe(`SELECT a.id, a."unitId", m.name FROM "ModelAccessory" a JOIN "ModelFile" m ON m.id = a."unitId"
    WHERE a."accessoryId" = $1 AND a."unitId" <> a."accessoryId" ORDER BY a."createdAt"`, accessoryId);
}

const accessoryName = v => String(v ?? '').replace(/\.(blend\d*|fbx)$/i, '').replace(/[_]+/g, ' ').replace(/[^\p{L}\p{N} '()-]+/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);

function checkPlacement(p) {
  if (p == null) return null;
  const nums = (v, n) => Array.isArray(v) && v.length === n && v.every(x => typeof x === 'number' && Number.isFinite(x));
  if (!p || typeof p !== 'object' || !nums(p.matrix, 16) || !nums(p.handle, 3)) {
    throw new ModelError(400, 'placement must be { matrix: 16 numbers, handle: 3 numbers }');
  }
  return { matrix: p.matrix, handle: p.handle };
}

// accessoryId: another model, or the unit itself for a weapon in its own file (its parts are picked after).
async function addAccessory(unitId, { accessoryId, name, spot = 'right-hand' } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [unit] = await prisma.$queryRawUnsafe(`SELECT id, format FROM "ModelFile" WHERE id = $1`, unitId);
  const [acc] = await prisma.$queryRawUnsafe(`SELECT id, name FROM "ModelFile" WHERE id = $1`, accessoryId);
  if (!unit || !acc) throw new ModelError(404, 'No such model');
  if (!SPOTS[spot]) throw new ModelError(400, `spot must be one of ${Object.keys(SPOTS).join(', ')}`);
  const inFile = accessoryId === unitId;
  if (inFile && unit.format === 'fbx') throw new ModelError(400, 'Only a unit opened from a .blend can have a weapon in its own file');
  let label = accessoryName(name) || (inFile ? 'Weapon' : accessoryName(acc.name)) || 'Accessory';
  if (inFile) {
    // A second weapon in the same file gets its own name: "Weapon 2".
    const taken = new Set((await accessoriesOf(unitId, prisma)).map(a => a.name.toLowerCase()));
    const base = label;
    for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${base} ${n}`;
  }
  const id = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "ModelAccessory" (id, "unitId", "accessoryId", name, spot) VALUES ($1, $2, $3, $4, $5)`,
    id, unitId, accessoryId, label, spot);
  return (await accessoriesOf(unitId, prisma)).find(a => a.id === id);
}

async function updateAccessory(unitId, id, body = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT id FROM "ModelAccessory" WHERE id = $1 AND "unitId" = $2`, id, unitId);
  if (!row) throw new ModelError(404, 'No such accessory on that model');
  if ('name' in body) {
    const name = accessoryName(body.name);
    if (!name) throw new ModelError(400, 'A name is required');
    await prisma.$executeRawUnsafe(`UPDATE "ModelAccessory" SET name = $2, "updatedAt" = now() WHERE id = $1`, id, name);
  }
  if ('spot' in body) {
    if (!SPOTS[body.spot]) throw new ModelError(400, `spot must be one of ${Object.keys(SPOTS).join(', ')}`);
    await prisma.$executeRawUnsafe(`UPDATE "ModelAccessory" SET spot = $2, "updatedAt" = now() WHERE id = $1`, id, body.spot);
  }
  if ('doubleSided' in body) {
    await prisma.$executeRawUnsafe(`UPDATE "ModelAccessory" SET "doubleSided" = $2, "updatedAt" = now() WHERE id = $1`, id, body.doubleSided === true);
  }
  if ('placement' in body) {
    await prisma.$executeRawUnsafe(`UPDATE "ModelAccessory" SET placement = $2::jsonb, "updatedAt" = now() WHERE id = $1`,
      id, JSON.stringify(checkPlacement(body.placement)));
  }
  return (await accessoriesOf(unitId, prisma)).find(a => a.id === id);
}

// Taking a weapon in the unit's own file apart puts its parts back to not named.
async function removeAccessory(unitId, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT "accessoryId" FROM "ModelAccessory" WHERE id = $1 AND "unitId" = $2`, id, unitId);
  await prisma.$executeRawUnsafe(`DELETE FROM "ModelAccessory" WHERE id = $1 AND "unitId" = $2`, id, unitId);
  if (row?.accessoryId !== unitId) return;
  const [m] = await prisma.$queryRawUnsafe(`SELECT assignments FROM "ModelFile" WHERE id = $1`, unitId);
  const asg = json(m?.assignments) || {};
  const left = Object.fromEntries(Object.entries(asg).filter(([, cat]) => cat !== WEAPON + id));
  if (Object.keys(left).length !== Object.keys(asg).length) {
    await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET assignments = $2::jsonb, "updatedAt" = now() WHERE id = $1`, unitId, JSON.stringify(left));
  }
}

// What Blender needs to add a unit's accessories to its FBX, and what the Mac needs to build them.
// inFile: each part of a weapon in the unit's own file, by the name it gets in the FBX ("A1 Blade").
async function accessoryExport(unitId, prisma) {
  const accs = await accessoriesOf(unitId, prisma);
  const forBlender = [];
  const forStudio = [];
  const inFile = {};
  for (const [i, a] of accs.entries()) {
    const prefix = `A${i + 1}`;
    let meshes;
    if (a.inFile) {
      const [m] = await prisma.$queryRawUnsafe(`SELECT parts FROM "ModelFile" WHERE id = $1`, unitId);
      const mine = new Set(a.parts);
      meshes = (json(m.parts) || []).filter(p => mine.has(p.name) && p.verts > 0).map(p => p.name);
      if (!meshes.length) throw new ModelError(409, `${a.name} has no parts yet: pick them on the model and press Weapon (W), or take it off`);
      if (!a.placement) throw new ModelError(409, `Position ${a.name} on the unit first (Position on the page)`);
      forBlender.push({ prefix, inFile: true, meshes, matrix: a.placement.matrix, handle: a.placement.handle });
      for (const n of meshes) inFile[n] = `${prefix} ${n}`;
    } else {
      if (a.file?.status !== 'ready') throw new ModelError(409, `The accessory ${a.name} is not ready yet`);
      if (!a.placement) throw new ModelError(409, `Position ${a.name} on the unit first (Position on the page)`);
      const [m] = await prisma.$queryRawUnsafe(`SELECT blend, "stored", format, parts, assignments FROM "ModelFile" WHERE id = $1`, a.accessoryId);
      const left = json(m.assignments) || {};
      meshes = (json(m.parts) || []).filter(p => left[p.name] !== DROP && p.verts > 0).map(p => p.name);
      if (!meshes.length) throw new ModelError(409, `The accessory ${a.name} has no meshes to add`);
      forBlender.push({ prefix, data: await blobs.load(m, 'blend'), format: m.format || 'blend', meshes, matrix: a.placement.matrix, handle: a.placement.handle });
    }
    forStudio.push({ name: a.name, spot: a.spot, limb: a.limb, handle: `${prefix} Handle`, meshes: Object.fromEntries(meshes.map(n => [`${prefix} ${n}`, n])), doubleSided: a.doubleSided });
  }
  return { forBlender, forStudio, inFile };
}

// options: embedTextures (Path Mode Copy + Embed Textures) and smallScale (Scale 0.01), both yes unless told no.
// Everything an export needs: the file, the plan for Blender and what the Mac gets with it. With an edited
// .blend that still matches, the file is that one and Blender has nothing left to add.
async function buildExport(id, prisma, options = {}) {
  const model = await get(id, prisma);
  if (model.status !== 'ready') throw new ModelError(409, 'The model is not ready yet');
  if (model.format === 'fbx') throw new ModelError(400, 'This one is already an FBX. Attach it to a unit as an accessory instead.');
  const steps = plan(model.parts, model.assignments, model.labels);
  const { forBlender, forStudio, inFile } = await accessoryExport(id, prisma);
  const rigs = rigPlan(model, steps);
  const settings = { embed: options.embedTextures !== false, scale: options.smallScale === false ? 1 : 0.01, fixFaces: options.invertFaces === true };
  let data, blenderPlan, rigged;
  if (model.edited?.status === 'ready' && !options.ignoreEdited) {
    if (!model.edited.matches) {
      throw new ModelError(409, 'Names, bending parts or accessories changed since the rigged .blend was downloaded. Download it again and redo the edits, or remove the edited .blend to use the automatic rig.');
    }
    data = (await file(id, 'editedBlend', prisma)).data;
    // Its parts are split and named already, so a texture goes on the part by its final name.
    const textures = await textureExport(id, prisma, n => inFile[n] || steps.rename[n] || n);
    blenderPlan = { splits: [], rename: {}, drop: [], ...settings, accessories: [], rigs: [], textures };
    rigged = (model.edited.info?.skinned || []).map(mesh => ({ mesh }));
  } else {
    data = (await file(id, 'blend', prisma)).data;
    blenderPlan = { splits: model.splits, ...steps, ...settings, accessories: forBlender, rigs, textures: await textureExport(id, prisma) };
    rigged = rigs.map(r => ({ mesh: r.mesh, bones: r.names }));
  }
  return { model, steps, data, blenderPlan, forStudio, rigged, inFile };
}

// "Download rigged .blend": the unit as it goes to Studio (names, accessories, bones and weights) as a .blend.
async function rigBlend(id, prisma = getPrisma(), saveBlend = blender.saveBlend) {
  const { model, data, blenderPlan } = await buildExport(id, prisma, { ignoreEdited: true, embedTextures: true, smallScale: false });
  const out = await saveBlend(data, { ...blenderPlan, scale: 1, configHash: model.configHash });
  return { name: model.name.replace(/\.blend\d*$/i, '') + '_rigged.blend', data: out };
}

async function exportModel(id, by, prisma = getPrisma(), exportFbx = blender.exportFbx, options = {}) {
  const { model, steps, data, blenderPlan, forStudio, rigged, inFile } = await buildExport(id, prisma, options);
  const fbx = await exportFbx(data, blenderPlan);
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "exportedAt" = now(), "exportedBy" = $2 WHERE id = $1`, id, by || null);
  // The meshes to show both faces of, by the name they have in the FBX (a weapon part in the file: "A1 Blade").
  const dropped = new Set(steps.drop);
  const doubleSided = [
    ...model.doubleSided.filter(n => !dropped.has(n)).map(n => inFile[n] || steps.rename[n] || n),
    ...forStudio.filter(a => a.doubleSided).flatMap(a => Object.keys(a.meshes)),
  ];
  return { name: model.name.replace(/\.blend\d*$/i, '') + '.fbx', data: fbx, plan: steps, accessories: forStudio, doubleSided, rigged };
}

// ── an edited rigged .blend, uploaded back ──

const convertingEdited = new Set();
function startEditedConvert(id, prisma = getPrisma(), inspect = blender.inspect) {
  if (convertingEdited.has(id)) return;
  convertingEdited.add(id);
  (async () => {
    try {
      const [row] = await prisma.$queryRawUnsafe(`SELECT "editedBlend", "stored" FROM "ModelFile" WHERE id = $1`, id);
      const edited = await blobs.load(row, 'editedBlend');
      if (!edited) return;
      const got = await inspect(edited, 'blend');
      const info = { config: got.config || null, skinned: got.skinned || [], armatures: got.armatures || 0, bones: got.bones || 0, parts: (got.parts || []).length };
      await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "editedStatus" = 'ready', "editedError" = NULL, "editedGlb" = $2, "editedInfo" = $3::jsonb WHERE id = $1`,
        id, got.glb, JSON.stringify(info));
    } catch (err) {
      console.error(`[Models] edited .blend for ${id} failed:`, err.message);
      await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "editedStatus" = 'failed', "editedError" = $2 WHERE id = $1`, id, err.message.slice(0, 2000)).catch(() => {});
    } finally {
      convertingEdited.delete(id);
    }
  })();
}

async function uploadEdited(id, data, by, prisma = getPrisma(), inspect) {
  const model = await get(id, prisma);
  if (model.status !== 'ready' || model.format !== 'blend') throw new ModelError(409, 'Only a unit opened from a .blend can take an edited .blend');
  const head = data?.subarray(0, 4).toString('hex');
  if (!data?.length || !(data.subarray(0, 7).toString('latin1') === 'BLENDER' || head === '28b52ffd' || head?.startsWith('1f8b'))) {
    throw new ModelError(400, 'That is not a .blend file');
  }
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "editedBlend" = $2, ${blobs.clear('editedGlb')}, "editedInfo" = NULL, "editedStatus" = 'converting',
    "editedError" = NULL, "editedAt" = now(), "editedBy" = $3 WHERE id = $1`, id, data, by || null);
  startEditedConvert(id, prisma, inspect);
  return (await get(id, prisma, inspect)).edited;
}

async function removeEdited(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET ${blobs.clear('editedBlend', 'editedGlb')}, "editedInfo" = NULL, "editedStatus" = NULL,
    "editedError" = NULL, "editedAt" = NULL, "editedBy" = NULL WHERE id = $1`, id);
}

// ── Send to Studio ──

// Degrees the unit is turned (about the vertical, + is to its left) before it's rigged, for blend files that face the wrong way.
const STUDIO_TURNS = [0, 180, 90, -90];

// Export the FBX with the page's options, keep it, and queue it for the Mac.
async function sendToStudio(id, by, prisma = getPrisma(), exportFbx = blender.exportFbx, options = {}) {
  const turn = Number(options.turn ?? 0);
  if (!STUDIO_TURNS.includes(turn)) throw new ModelError(400, `turn must be one of ${STUDIO_TURNS.join(', ')}`);
  const model = await get(id, prisma);
  if (STUDIO_ACTIVE.includes(model.studio?.status)) throw new ModelError(409, 'It is already on its way to Studio');
  const { name, data, accessories, doubleSided, rigged } = await exportModel(id, by, prisma, exportFbx, options);
  const opts = { embedTextures: options.embedTextures !== false, smallScale: options.smallScale !== false, invertFaces: options.invertFaces === true, turn, accessories, doubleSided, rigged };
  const queued = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "studioStatus" = 'queued', "studioFbx" = $2, "studioFbxName" = $3,
    "studioOptions" = $4::jsonb, "studioAssetId" = NULL, "studioError" = NULL, "studioResult" = NULL, "studioBy" = $5,
    "studioQueuedAt" = now(), "studioAt" = now()
    WHERE id = $1 AND ("studioStatus" IS NULL OR "studioStatus" NOT IN ('queued', 'uploading', 'importing'))`,
  id, data, name, JSON.stringify(opts), by || null);
  if (!queued) throw new ModelError(409, 'It is already on its way to Studio');
  return (await get(id, prisma)).studio;
}

// Ask the Mac to save the unit, as it is in Studio now, as an .rbxm. Only once it's in Studio.
async function requestRbxm(id, by, prisma = getPrisma()) {
  const model = await get(id, prisma);
  const unit = model.studio?.status === 'done' && model.studio.result?.name;
  if (!unit) throw new ModelError(409, 'It is not in Studio yet. Send it to Studio first.');
  const queued = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "rbxmStatus" = 'queued', "rbxmUnit" = $2, "rbxmError" = NULL,
    "rbxmPost" = NULL, "rbxmBy" = $3, "rbxmQueuedAt" = now(), "rbxmAt" = now()
    WHERE id = $1 AND ("rbxmStatus" IS NULL OR "rbxmStatus" NOT IN ('queued', 'saving'))`, id, unit, by || null);
  if (!queued) throw new ModelError(409, 'The .rbxm is already being saved');
  return (await get(id, prisma)).rbxm;
}

// The Mac worker: how many jobs are waiting, take the oldest, fetch its FBX, say how it went.
async function studioQueued(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "ModelFile" WHERE "studioStatus" = 'queued' OR "rbxmStatus" = 'queued'`);
  return row.n;
}

async function claimStudio(prisma = getPrisma()) {
  await ensureSchema(prisma);
  await expireStudio(prisma);
  const [row] = await prisma.$queryRawUnsafe(`UPDATE "ModelFile" SET "studioStatus" = 'uploading', "studioAt" = now()
    WHERE id = (SELECT id FROM "ModelFile" WHERE "studioStatus" = 'queued' ORDER BY "studioQueuedAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, name, "studioFbxName", "studioOptions"`);
  if (row) return { kind: 'import', id: row.id, name: row.name.replace(/\.blend\d*$/i, ''), fbxName: row.studioFbxName, options: json(row.studioOptions) };
  const [save] = await prisma.$queryRawUnsafe(`UPDATE "ModelFile" SET "rbxmStatus" = 'saving', "rbxmAt" = now()
    WHERE id = (SELECT id FROM "ModelFile" WHERE "rbxmStatus" = 'queued' ORDER BY "rbxmQueuedAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, "rbxmUnit"`);
  return save ? { kind: 'rbxm', id: save.id, unit: save.rbxmUnit } : null;
}

async function studioFbx(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT "studioFbxName" AS name, "studioFbx", "stored" FROM "ModelFile" WHERE id = $1`, id);
  const data = await blobs.load(row, 'studioFbx');
  if (!data) throw new ModelError(404, 'No FBX for Studio on that model');
  return { name: row.name, data };
}

async function reportStudio(id, { status, assetId, error, result } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!STUDIO_REPORTS.includes(status)) throw new ModelError(400, `status must be one of ${STUDIO_REPORTS.join(', ')}`);
  if (assetId != null && !/^\d{1,20}$/.test(String(assetId))) throw new ModelError(400, 'assetId must be a number');
  if (result != null && (typeof result !== 'object' || JSON.stringify(result).length > 20000)) throw new ModelError(400, 'result must be a small object');
  const done = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "studioStatus" = $2, "studioAssetId" = COALESCE($3, "studioAssetId"),
    "studioError" = $4, "studioResult" = COALESCE($5::jsonb, "studioResult"), "studioAt" = now()
    WHERE id = $1 AND "studioStatus" IN ('uploading', 'importing')`,
  id, status, assetId == null ? null : String(assetId), status === 'failed' ? String(error || 'Failed').slice(0, 2000) : null,
  result == null ? null : JSON.stringify(result));
  if (!done) throw new ModelError(409, 'That model is not being sent to Studio');
}

// The worker hands over the .rbxm (or why it couldn't); it's then waiting to be posted to Discord.
async function saveRbxm(id, data, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!Buffer.isBuffer(data) || data.subarray(0, 8).toString('latin1') !== '<roblox!') throw new ModelError(400, 'That is not an .rbxm file');
  const done = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "rbxmStatus" = 'done', rbxm = $2, "rbxmSize" = $3, "rbxmError" = NULL,
    "rbxmPost" = '{"state":"posting"}'::jsonb, "rbxmAt" = now() WHERE id = $1 AND "rbxmStatus" = 'saving'`, id, data, data.length);
  if (!done) throw new ModelError(409, 'That model is not being saved as an .rbxm');
  return (await get(id, prisma)).rbxm;
}

async function failRbxm(id, error, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const done = await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "rbxmStatus" = 'failed', "rbxmError" = $2, "rbxmAt" = now()
    WHERE id = $1 AND "rbxmStatus" = 'saving'`, id, String(error || 'Failed').slice(0, 2000));
  if (!done) throw new ModelError(409, 'That model is not being saved as an .rbxm');
}

// post: { state: 'posted' | 'waiting' (the bot is away; it's in the outbox) | 'failed', error }
async function setRbxmPost(id, post, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`UPDATE "ModelFile" SET "rbxmPost" = $2::jsonb WHERE id = $1`, id, JSON.stringify(post));
}

async function rbxmFile(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT "rbxmUnit" AS unit, rbxm, "stored" FROM "ModelFile" WHERE id = $1 AND ${blobs.present('rbxm')}`, id);
  if (!row) throw new ModelError(404, 'No .rbxm saved for that model yet');
  return { name: `${row.unit}.rbxm`, data: await blobs.load(row, 'rbxm') };
}

// ── textures uploaded for parts ──
// For a .blend that came without its textures (they weren't packed into it): an image uploaded on the page for a
// part, shown on it in the viewer and, at export, given to it as its colour (textures.py), packed into the file so
// the FBX carries it to Studio. One per part; a new one replaces it.

// The page shrinks a texture to 1024 px (the most Roblox uses) before it sends it, so this is room to spare;
// the database's disk is small (it filled up once, 2026-11-27).
const TEXTURE_MAX = 8 * 1024 * 1024;
const textureMime = buf => {
  const head = buf.subarray(0, 4).toString('hex');
  return head === '89504e47' ? 'image/png' : head.startsWith('ffd8ff') ? 'image/jpeg' : null;
};

async function texturesOf(modelId, prisma) {
  const rows = await prisma.$queryRawUnsafe(`SELECT id, part, "fileName", mime, ${blobs.sizeOf('data')}::int AS size, by, "createdAt"
    FROM "ModelTexture" WHERE "modelId" = $1 ORDER BY part`, modelId);
  return rows.map(r => ({ id: r.id, part: r.part, fileName: r.fileName, mime: r.mime, size: r.size, by: r.by, at: r.createdAt }));
}

async function setTexture(modelId, part, data, { fileName, by } = {}, prisma = getPrisma()) {
  const model = await get(modelId, prisma);
  if (model.status !== 'ready') throw new ModelError(409, 'The model is not ready yet');
  if (!model.parts.some(p => p.name === part)) throw new ModelError(400, `No part called "${part}"`);
  if (!Buffer.isBuffer(data) || !data.length) throw new ModelError(400, 'No image');
  if (data.length > TEXTURE_MAX) throw new ModelError(413, 'That texture is over 8 MB');
  const mime = textureMime(data);
  if (!mime) throw new ModelError(400, 'A texture must be a PNG or JPEG');
  await prisma.$executeRawUnsafe(`DELETE FROM "ModelTexture" WHERE "modelId" = $1 AND part = $2`, modelId, part);
  await prisma.$executeRawUnsafe(`INSERT INTO "ModelTexture" (id, "modelId", part, "fileName", mime, data, by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    newId(), modelId, part, String(fileName || '').replace(/[\\/]/g, '_').slice(0, 120) || null, mime, data, by || null);
  return texturesOf(modelId, prisma);
}

async function texture(modelId, textureId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [row] = await prisma.$queryRawUnsafe(`SELECT "fileName", mime, data, "stored" FROM "ModelTexture" WHERE id = $1 AND "modelId" = $2`, textureId, modelId);
  if (!row) throw new ModelError(404, 'No such texture');
  return { name: row.fileName, mime: row.mime, data: await blobs.load(row, 'data') };
}

async function removeTexture(modelId, textureId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "ModelTexture" WHERE id = $1 AND "modelId" = $2`, textureId, modelId);
  return texturesOf(modelId, prisma);
}

// After a split or join: a part cut into sides gives each side its texture; a side's texture goes back to the
// part when it's joined back (if the part has none); a texture whose part is gone is dropped.
async function carryTextures(prisma, modelId, names, made) {
  const has = new Set(names);
  const rows = await prisma.$queryRawUnsafe(`SELECT id, part FROM "ModelTexture" WHERE "modelId" = $1 ORDER BY part`, modelId);
  const taken = new Set(rows.filter(r => has.has(r.part)).map(r => r.part));
  for (const r of rows) {
    if (has.has(r.part)) continue;
    const sides = (made[r.part] || []).filter(p => has.has(p) && !taken.has(p));
    for (const p of sides) {
      // Both sides point at the same file (the bucket's copy is only deleted once no row points at it).
      await prisma.$executeRawUnsafe(`INSERT INTO "ModelTexture" (id, "modelId", part, "fileName", mime, data, "stored", by)
        SELECT $1, "modelId", $2, "fileName", mime, data, "stored", by FROM "ModelTexture" WHERE id = $3`, newId(), p, r.id);
      taken.add(p);
    }
    const whole = r.part.match(/^(.*) \d+$/)?.[1];
    if (!sides.length && whole && has.has(whole) && !taken.has(whole)) {
      await prisma.$executeRawUnsafe(`UPDATE "ModelTexture" SET part = $2 WHERE id = $1`, r.id, whole);
      taken.add(whole);
    } else {
      await prisma.$executeRawUnsafe(`DELETE FROM "ModelTexture" WHERE id = $1`, r.id);
    }
  }
}

// What Blender needs to put the textures on: each image as data, and the part by the name it has in the file
// Blender opens (an edited .blend already has the final names).
async function textureExport(modelId, prisma, nameOf = n => n) {
  const rows = await prisma.$queryRawUnsafe(`SELECT part, "fileName", mime, data, "stored" FROM "ModelTexture" WHERE "modelId" = $1 ORDER BY part`, modelId);
  return Promise.all(rows.map(async r => ({ part: nameOf(r.part), name: r.fileName || `${r.part}.${r.mime === 'image/png' ? 'png' : 'jpg'}`,
    format: r.mime === 'image/png' ? 'png' : 'jpg', data: await blobs.load(r, 'data') })));
}

async function remove(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "ModelTexture" WHERE "modelId" = $1`, id);
  await prisma.$executeRawUnsafe(`DELETE FROM "ModelAccessory" WHERE "unitId" = $1 OR "accessoryId" = $1`, id);
  await prisma.$executeRawUnsafe(`DELETE FROM "ModelFile" WHERE id = $1`, id);
}

module.exports = { ensureSchema, create, list, get, file, setAssignments, exportModel, remove,
  sendToStudio, studioQueued, claimStudio, studioFbx, reportStudio, STUDIO_STALE_MIN, STUDIO_TURNS,
  requestRbxm, saveRbxm, failRbxm, setRbxmPost, rbxmFile,
  addAccessory, updateAccessory, removeAccessory, rigBlend, uploadEdited, removeEdited, checkRigs, configHash, split, joinBack,
  setTexture, texture, removeTexture,
  plan, checkAssignments, ModelError, PRIMARY, SECONDARY, DROP, WEAPON, MESH_NAME, SPOTS };
