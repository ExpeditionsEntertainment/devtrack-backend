// whiteboards.js
// The Whiteboard page: shared drawing boards (Excalidraw scenes) for the team.
//
//   board     a name and a scene: its elements, and the background colour
//   element   one shape, line, text or picture on a board. Excalidraw raises an element's
//             version with every change, so two people's saves are merged element by element
//             (the newer copy of each wins) instead of the later save overwriting the earlier
//   file      a picture put on a board, kept apart from the elements so each save stays small.
//             Kept in the bucket (bucket.js) as an image file; the row says where ("key"). Older
//             ones were kept in the row as a data URL, and are moved out by moveFiles(). Each has
//             its own address (GET /:id/files/:fileId) that browsers keep, since a stored
//             picture never changes
//   authors   who put each element on the board and when, and who changed it last (by element
//             id, on the board's row). Noted by the server as saves land, so nobody's copy can
//             claim otherwise. Elements from before this was kept have none
//   preview   a small picture of the whole board for the list, made in the browser
//   project   a named group of boards on the list, so each game or team keeps its own. A board
//             is in one project or none; deleting a project leaves its boards in none
//
// A deleted element stays in the scene marked isDeleted, the way Excalidraw keeps it, so the
// deletion reaches everyone else's copy too. A deleted board is archived, not dropped, and can be
// brought back. Earlier versions of a board are kept in history.js, and can be put back.

const crypto = require('node:crypto');
const { getPrisma, newId } = require('./assets/db');
const H = require('./history');
const bucket = require('./bucket');

const LIMITS = {
  name: 80,
  elements: 20000,
  sceneBytes: 6 * 1024 * 1024,
  fileBytes: 4 * 1024 * 1024,
  files: 300,
  previewBytes: 400 * 1024,
  category: 24,
  categories: 8,
  updates: 20,
};
// Pictures only as raster images: an SVG can carry script.
const FILE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const PREVIEW = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

class WhiteboardError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "Whiteboard" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "elements" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "app" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "version" INTEGER NOT NULL DEFAULT 0,
    "preview" TEXT,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "WhiteboardFile" (
    "boardId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "dataURL" TEXT NOT NULL,
    "created" BIGINT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY ("boardId", "fileId")
  )`);
  // Pictures in the bucket: where, and how big. Their dataURL is left empty.
  await prisma.$executeRawUnsafe(`ALTER TABLE "WhiteboardFile" ADD COLUMN IF NOT EXISTS "key" TEXT`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "WhiteboardFile" ADD COLUMN IF NOT EXISTS "size" INTEGER`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "WhiteboardFile" ALTER COLUMN "dataURL" DROP NOT NULL`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "WhiteboardProject" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Whiteboard" ADD COLUMN IF NOT EXISTS "projectId" TEXT`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Whiteboard" ADD COLUMN IF NOT EXISTS "authors" JSONB NOT NULL DEFAULT '{}'::jsonb`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Whiteboard" ADD COLUMN IF NOT EXISTS "categories" JSONB NOT NULL DEFAULT '[]'::jsonb`);
  // The game updates it is for: ids of the Assets board's own ("BoardUpdate").
  await prisma.$executeRawUnsafe(`ALTER TABLE "Whiteboard" ADD COLUMN IF NOT EXISTS "updateIds" JSONB NOT NULL DEFAULT '[]'::jsonb`);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);

const cleanName = (name, what = 'board') => {
  const n = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!n) throw new WhiteboardError(400, `Give the ${what} a name`);
  if (n.length > LIMITS.name) throw new WhiteboardError(400, `Keep the name under ${LIMITS.name} characters`);
  return n;
};

// What is kept of the scene's settings: only what everyone should see the same.
const cleanApp = (app, current = {}) => {
  if (!app || typeof app !== 'object') return current;
  const bg = typeof app.viewBackgroundColor === 'string' && /^(#[0-9a-f]{3,8}|transparent)$/i.test(app.viewBackgroundColor)
    ? app.viewBackgroundColor : current.viewBackgroundColor;
  return bg ? { viewBackgroundColor: bg } : {};
};

function checkElements(elements) {
  if (!Array.isArray(elements)) throw new WhiteboardError(400, 'elements must be a list');
  if (elements.length > LIMITS.elements) throw new WhiteboardError(413, 'That is more on one board than it can hold');
  for (const e of elements) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id || !Number.isFinite(e.version)) {
      throw new WhiteboardError(400, 'Every element needs an id and a version');
    }
  }
  return elements;
}

// The newer of two copies of one element: the higher version, and on a tie the lower
// versionNonce. It is the rule Excalidraw's own collaboration uses, so every copy of a
// board settles on the same element whichever order the saves arrive in.
const newer = (a, b) => (b.version > a.version || (b.version === a.version && (b.versionNonce ?? 0) < (a.versionNonce ?? 0)) ? b : a);

// Excalidraw stacks elements by "index", a fractional index that sorts as plain text.
const byIndex = (a, b) => (a.index && b.index && a.index !== b.index ? (a.index < b.index ? -1 : 1) : 0);

/**
 * Elements merged one by one. changed: whether anything in `incoming` was newer than `stored`;
 * added and edited: the ids of the elements that were new, and of those that changed.
 */
function merge(stored, incoming) {
  const byId = new Map(stored.map(e => [e.id, e]));
  const added = [];
  const edited = [];
  for (const e of incoming) {
    const cur = byId.get(e.id);
    if (cur && newer(cur, e) === cur) continue;
    byId.set(e.id, e);
    (cur ? edited : added).push(e.id);
  }
  return { elements: [...byId.values()].sort(byIndex), changed: added.length + edited.length > 0, added, edited };
}

/**
 * The authors map with these elements noted: a: who added it, at: when; e: who changed it last, et: when.
 * One already noted that turns up as new again counts as changed.
 */
function credit(authors, { added = [], edited = [] }, by, at = new Date().toISOString()) {
  const out = { ...authors };
  for (const id of added) out[id] = out[id]?.a ? { ...out[id], e: by || null, et: at } : { a: by || null, at };
  for (const id of edited) out[id] = { ...out[id], e: by || null, et: at };
  return out;
}

const live = elements => elements.filter(e => !e.isDeleted).length;
const view = r => ({
  id: r.id, name: r.name, projectId: r.projectId || null, categories: (Array.isArray(json(r.categories)) ? json(r.categories) : []),
  updateIds: (Array.isArray(json(r.updateIds)) ? json(r.updateIds) : []), version: r.version, preview: r.preview || null,
  shapes: r.shapes ?? null, createdBy: r.createdBy || null, updatedBy: r.updatedBy || null,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

async function row(id, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "Whiteboard" WHERE id = $1 AND NOT archived`, String(id));
  if (!r) throw new WhiteboardError(404, 'No such board');
  return { ...r, elements: json(r.elements), app: json(r.app), authors: json(r.authors) || {} };
}

/** Every board, newest change first, without their scenes. */
async function list(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT id, name, "projectId", categories, "updateIds", version, preview, "createdBy", "updatedBy", "createdAt", "updatedAt",
    (SELECT count(*)::int FROM jsonb_array_elements(elements) e WHERE NOT COALESCE((e->>'isDeleted')::boolean, false)) AS shapes
    FROM "Whiteboard" WHERE NOT archived ORDER BY "updatedAt" DESC, name`);
  return rows.map(view);
}

/** A project id the board can go in: null for none, or one that exists. */
async function projectFor(projectId, prisma) {
  if (projectId == null || projectId === '') return null;
  const [p] = await prisma.$queryRawUnsafe(`SELECT id FROM "WhiteboardProject" WHERE id = $1`, String(projectId));
  if (!p) throw new WhiteboardError(400, 'That project is not there any more');
  return p.id;
}

/**
 * Categories as sent, tidied: trimmed, no repeats, at most LIMITS.categories of them. One that
 * another board already has, in any case, is spelt the way that board has it, so filters match.
 */
async function categoriesFor(list, prisma) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new WhiteboardError(400, 'Categories come as a list');
  const known = new Map((await categories(prisma)).map(c => [c.toLowerCase(), c]));
  const out = new Map();
  for (const raw of list) {
    const c = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!c) continue;
    if (c.length > LIMITS.category) throw new WhiteboardError(400, `A category can be ${LIMITS.category} characters at most`);
    if (!out.has(c.toLowerCase())) out.set(c.toLowerCase(), known.get(c.toLowerCase()) || c);
  }
  if (out.size > LIMITS.categories) throw new WhiteboardError(400, `A board can have ${LIMITS.categories} categories at most`);
  return [...out.values()];
}

/** Every category on a board that isn't deleted, A to Z. */
async function categories(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT DISTINCT c AS name FROM "Whiteboard", jsonb_array_elements_text(categories) c WHERE NOT archived`);
  return rows.map(r => r.name).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/** The game updates on the Assets board, newest first: what a board can be marked as for. */
async function updates(prisma = getPrisma()) {
  await require('./board/board').ensureSchema(prisma);
  return prisma.$queryRawUnsafe(`SELECT id, name FROM "BoardUpdate" ORDER BY "createdAt" DESC, name`);
}

/** Update ids as sent, without repeats or ones that have since been taken off the Assets board. */
async function updatesFor(list, prisma) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new WhiteboardError(400, 'Updates come as a list');
  const there = new Set((await updates(prisma)).map(u => u.id));
  const out = [...new Set(list.map(String))].filter(id => there.has(id));
  if (out.length > LIMITS.updates) throw new WhiteboardError(400, `A board can be for ${LIMITS.updates} updates at most`);
  return out;
}

async function create(name, by, prisma = getPrisma(), projectId = null, cats = [], updateIds = []) {
  await ensureSchema(prisma);
  const id = newId();
  const project = await projectFor(projectId, prisma);
  const tags = await categoriesFor(cats, prisma);
  const isFor = await updatesFor(updateIds, prisma);
  await prisma.$executeRawUnsafe(`INSERT INTO "Whiteboard" (id, name, "projectId", "createdBy", "updatedBy", categories, "updateIds") VALUES ($1, $2, $3, $4, $4, $5::jsonb, $6::jsonb)`, id, cleanName(name), project, by || null, JSON.stringify(tags), JSON.stringify(isFor));
  return view({ ...(await row(id, prisma)), shapes: 0 });
}

// Which shapes each recent save changed, per board, so an open board can fetch just those
// (changes()) instead of the whole scene after every save. Kept in memory: after a restart, or
// for a change saved some other way (a version put back), the whole scene is sent instead.
const JOURNAL = 200;
const journal = new Map(); // boardId -> [{ version, ids }]
function note(boardId, version, ids) {
  const list = journal.get(boardId) || [];
  list.push({ version, ids });
  if (list.length > JOURNAL) list.splice(0, list.length - JOURNAL);
  journal.set(boardId, list);
}

/**
 * What changed on a board since version `since`: { partial: true, elements } with only the shapes
 * saved since then (deleted ones included, marked), or { partial: false, elements } with all of
 * them when that can't be told. Either way with the board's name, version, app and who saved last.
 */
async function changes(id, since, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const head = { id: r.id, name: r.name, version: r.version, app: r.app, updatedBy: r.updatedBy || null, updatedAt: r.updatedAt };
  const from = Number(since);
  if (Number.isInteger(from) && from === r.version) return { ...head, partial: true, elements: [] };
  const list = (journal.get(r.id) || []).filter(j => j.version > from && j.version <= r.version);
  const covered = Number.isInteger(from) && from < r.version && list.length === r.version - from;
  if (!covered) return { ...head, partial: false, elements: r.elements };
  const ids = new Set(list.flatMap(j => j.ids));
  return { ...head, partial: true, elements: r.elements.filter(e => ids.has(e.id)) };
}

/** One board with its scene, and the ids of the pictures it has stored. */
async function get(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const files = await prisma.$queryRawUnsafe(`SELECT "fileId" FROM "WhiteboardFile" WHERE "boardId" = $1`, r.id);
  return { ...view({ ...r, shapes: live(r.elements) }), elements: r.elements, app: r.app, fileIds: files.map(f => f.fileId) };
}

/**
 * Saves what someone drew: their elements are merged into the stored scene.
 * baseVersion is the version their copy was last in step with. When someone else saved since,
 * the merged elements come back so they can catch up; otherwise only the new version does.
 * The write only lands if nobody saved in the meantime; if somebody did, it merges again.
 */
async function save(id, { elements, app, baseVersion } = {}, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const incoming = checkElements(elements ?? []);
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await row(id, prisma);
    const merged = merge(r.elements, incoming);
    const nextApp = cleanApp(app, r.app);
    const behind = Number(baseVersion) !== r.version;
    if (!merged.changed && JSON.stringify(nextApp) === JSON.stringify(r.app)) {
      return { version: r.version, updatedAt: r.updatedAt, ...(behind ? { elements: r.elements, app: r.app } : {}), saved: false };
    }
    const body = JSON.stringify(merged.elements);
    if (Buffer.byteLength(body) > LIMITS.sceneBytes) throw new WhiteboardError(413, 'This board is too big to save. Try splitting it into two.');
    const left = new Set(merged.elements.filter(e => !e.isDeleted).map(e => e.id));
    const had = r.elements.filter(e => !e.isDeleted);
    await keepBoard(r, by, H.bigLoss(had.filter(e => !left.has(e.id)).length, had.length, 'shape'), prisma);
    const authors = JSON.stringify(credit(r.authors, merged, by));
    const n = await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET elements = $1::jsonb, app = $2::jsonb, version = version + 1,
      "updatedBy" = $3, "updatedAt" = now(), authors = $6::jsonb WHERE id = $4 AND version = $5 AND NOT archived`, body, JSON.stringify(nextApp), by || null, r.id, r.version, authors);
    if (n === 1) {
      note(r.id, r.version + 1, [...merged.added, ...merged.edited]);
      const [{ updatedAt }] = await prisma.$queryRawUnsafe(`SELECT "updatedAt" FROM "Whiteboard" WHERE id = $1`, r.id);
      return { version: r.version + 1, updatedAt, ...(behind ? { elements: merged.elements, app: nextApp } : {}), saved: true };
    }
  }
  throw new WhiteboardError(409, 'Others are saving this board right now. Try again in a moment.');
}

/** Who put one element on the board and when, and who changed it last. Nulls where nothing was noted. */
async function author(id, elementId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT authors -> $2 AS a FROM "Whiteboard" WHERE id = $1 AND NOT archived`, String(id), String(elementId || ''));
  if (!r) throw new WhiteboardError(404, 'No such board');
  const a = json(r.a) || {};
  return { addedBy: a.a ?? null, addedAt: a.at ?? null, changedBy: a.e ?? null, changedAt: a.et ?? null };
}

// ── earlier versions (history.js) ──

/** A board as it is: its shapes, without the deleted ones. Nothing is kept of an empty board. */
const keepBoard = (r, by, note, prisma, must = false) => H.keep(prisma, 'board', r.id, {
  state: () => { const elements = r.elements.filter(e => !e.isDeleted); return elements.length ? { elements, app: r.app } : null; },
  leftBy: r.updatedBy || null, changedBy: by || null, note, must,
});

async function versions(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  return { canRestore: true, current: { by: r.updatedBy || r.createdBy || null, at: r.updatedAt }, versions: await H.list(prisma, 'board', r.id) };
}

async function version(id, versionId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const v = await H.get(prisma, 'board', r.id, versionId);
  if (!v) throw new WhiteboardError(404, 'That version is no longer kept');
  return v;
}

/**
 * The board goes back to an earlier version. Each shape is put back as a newer copy of itself, and
 * the ones drawn since are marked deleted, so it reaches everyone's open copy like any other change.
 * The board as it is now is kept first, so this can be undone the same way.
 */
async function restoreVersion(id, versionId, by, prisma = getPrisma()) {
  const { state } = await version(id, versionId, prisma);
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await row(id, prisma);
    await keepBoard(r, by, 'put an older version back', prisma, true);
    const stamp = (e, cur) => ({ ...e, version: Math.max(e.version, cur?.version || 0) + 1, versionNonce: crypto.randomInt(1, 2 ** 31 - 1), updated: Date.now() });
    const now = new Map(r.elements.map(e => [e.id, e]));
    const then = new Set(state.elements.map(e => e.id));
    const touched = [];
    const elements = [
      ...state.elements.map(e => {
        const cur = now.get(e.id);
        if (cur && !cur.isDeleted && cur.version === e.version && cur.versionNonce === e.versionNonce) return cur;
        touched.push(e.id);
        return stamp({ ...e, isDeleted: false }, cur);
      }),
      ...r.elements.filter(e => !then.has(e.id)).map(e => (e.isDeleted ? e : (touched.push(e.id), stamp({ ...e, isDeleted: true })))),
    ].sort(byIndex);
    const authors = JSON.stringify(credit(r.authors, { edited: touched }, by));
    const n = await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET elements = $1::jsonb, app = $2::jsonb, version = version + 1,
      "updatedBy" = $3, "updatedAt" = now(), authors = $6::jsonb WHERE id = $4 AND version = $5 AND NOT archived`, JSON.stringify(elements), JSON.stringify(state.app || {}), by || null, r.id, r.version, authors);
    if (n === 1) return get(r.id, prisma);
  }
  throw new WhiteboardError(409, 'Others are saving this board right now. Try again in a moment.');
}

/** The deleted boards, latest first: deleting one stamps who and when as its last change. */
async function deleted(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT id, name, "projectId", categories, "updateIds", version, preview, "createdBy", "updatedBy", "createdAt", "updatedAt"
    FROM "Whiteboard" WHERE archived ORDER BY "updatedAt" DESC LIMIT 200`)).map(view);
}

async function restore(id, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET archived = false, "updatedBy" = $1, "updatedAt" = now() WHERE id = $2 AND archived`, by || null, String(id));
  if (n !== 1) throw new WhiteboardError(404, 'No such deleted board');
  const r = await row(id, prisma);
  return view({ ...r, shapes: live(r.elements) });
}

/** Rename a board, move it to another project, or set its updates or categories: { name?, projectId?, updateIds?, categories? } (projectId null for none). */
async function rename(id, change, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const body = typeof change === 'object' && change !== null ? change : { name: change };
  const r = await row(id, prisma);
  if (body.name === undefined && body.projectId === undefined && body.categories === undefined && body.updateIds === undefined) throw new WhiteboardError(400, 'Nothing to change');
  if (body.updateIds !== undefined) await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET "updateIds" = $1::jsonb WHERE id = $2`, JSON.stringify(await updatesFor(body.updateIds, prisma)), r.id);
  if (body.categories !== undefined) await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET categories = $1::jsonb WHERE id = $2`, JSON.stringify(await categoriesFor(body.categories, prisma)), r.id);
  if (body.name !== undefined) await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET name = $1 WHERE id = $2`, cleanName(body.name), r.id);
  if (body.projectId !== undefined) await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET "projectId" = $1 WHERE id = $2`, await projectFor(body.projectId, prisma), r.id);
  return view({ ...(await row(r.id, prisma)), shapes: live(r.elements) });
}

// Projects: named groups of boards on the list.
const projectView = p => ({ id: p.id, name: p.name, boards: p.boards ?? 0, createdBy: p.createdBy || null, createdAt: p.createdAt });

async function projects(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT p.*, (SELECT count(*)::int FROM "Whiteboard" w WHERE w."projectId" = p.id AND NOT w.archived) AS boards
    FROM "WhiteboardProject" p ORDER BY lower(p.name), p."createdAt"`)).map(projectView);
}

async function createProject(name, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = cleanName(name, 'project');
  const [dupe] = await prisma.$queryRawUnsafe(`SELECT id FROM "WhiteboardProject" WHERE lower(name) = lower($1)`, n);
  if (dupe) throw new WhiteboardError(409, 'There is already a project with that name');
  const id = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "WhiteboardProject" (id, name, "createdBy") VALUES ($1, $2, $3)`, id, n, by || null);
  return projectView({ id, name: n, boards: 0, createdBy: by || null, createdAt: new Date() });
}

async function renameProject(id, name, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = cleanName(name, 'project');
  const [dupe] = await prisma.$queryRawUnsafe(`SELECT id FROM "WhiteboardProject" WHERE lower(name) = lower($1) AND id <> $2`, n, String(id));
  if (dupe) throw new WhiteboardError(409, 'There is already a project with that name');
  const done = await prisma.$executeRawUnsafe(`UPDATE "WhiteboardProject" SET name = $1 WHERE id = $2`, n, String(id));
  if (done !== 1) throw new WhiteboardError(404, 'No such project');
  return (await projects(prisma)).find(p => p.id === String(id));
}

/** Deletes the project only: its boards stay, in no project. */
async function removeProject(id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const done = await prisma.$executeRawUnsafe(`DELETE FROM "WhiteboardProject" WHERE id = $1`, String(id));
  if (done !== 1) throw new WhiteboardError(404, 'No such project');
  await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET "projectId" = NULL WHERE "projectId" = $1`, String(id));
  return { ok: true };
}

async function remove(id, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET archived = true, "updatedBy" = $1, "updatedAt" = now() WHERE id = $2`, by || null, r.id);
  return { ok: true };
}

// A picture's place in the bucket. The file id is Excalidraw's, so it is hashed into something
// safe for a key; the random end keeps two people's uploads of the same picture apart.
const keyFor = (boardId, fileId) =>
  `whiteboards/${boardId}/${crypto.createHash('sha256').update(fileId).digest('hex').slice(0, 32)}-${crypto.randomBytes(4).toString('hex')}`;
const bytesOf = dataURL => Buffer.from(dataURL.slice(dataURL.indexOf(',') + 1), 'base64');

/**
 * Pictures for a board, as Excalidraw hands them over ({ id, mimeType, dataURL, created }).
 * They go to the bucket as image files when there is one, else into the row. Ones already
 * stored are kept as they are.
 */
async function addFiles(id, files, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  if (!Array.isArray(files)) throw new WhiteboardError(400, 'files must be a list');
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "WhiteboardFile" WHERE "boardId" = $1`, r.id);
  if (n + files.length > LIMITS.files) throw new WhiteboardError(413, `A board can hold ${LIMITS.files} pictures`);
  for (const f of files) {
    if (!f || typeof f.id !== 'string' || !f.id || f.id.length > 100) throw new WhiteboardError(400, 'Every picture needs an id');
    if (!FILE_TYPES.includes(f.mimeType)) throw new WhiteboardError(415, 'Pictures can be PNG, JPEG, WebP or GIF');
    const url = String(f.dataURL || '');
    if (!url.startsWith(`data:${f.mimeType};base64,`)) throw new WhiteboardError(400, 'That picture did not come through');
    if (url.length > LIMITS.fileBytes * 1.4) throw new WhiteboardError(413, 'Pictures can be up to 4 MB');
  }
  const saved = [];
  for (const f of files) {
    const created = Number.isFinite(f.created) ? Math.round(f.created) : null;
    const [had] = await prisma.$queryRawUnsafe(`SELECT 1 FROM "WhiteboardFile" WHERE "boardId" = $1 AND "fileId" = $2`, r.id, f.id);
    if (had) { saved.push(f.id); continue; }
    if (bucket.isConfigured()) {
      const data = bytesOf(f.dataURL);
      const key = keyFor(r.id, f.id);
      await bucket.put(key, data, f.mimeType);
      const done = await prisma.$executeRawUnsafe(`INSERT INTO "WhiteboardFile" ("boardId", "fileId", "mimeType", "key", "size", created, "createdBy")
        VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT ("boardId", "fileId") DO NOTHING`, r.id, f.id, f.mimeType, key, data.length, created, by || null);
      if (!done) await bucket.remove(key).catch(() => {}); // someone else's copy got there first
    } else {
      await prisma.$executeRawUnsafe(`INSERT INTO "WhiteboardFile" ("boardId", "fileId", "mimeType", "dataURL", created, "createdBy")
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT ("boardId", "fileId") DO NOTHING`, r.id, f.id, f.mimeType, String(f.dataURL), created, by || null);
    }
    saved.push(f.id);
  }
  return { saved };
}

// A stored picture's bytes, from the bucket or the row. null when the bucket has lost it.
async function bytesFor(f) {
  if (f.dataURL) return bytesOf(f.dataURL);
  return f.key ? bucket.get(f.key) : null;
}

/** One picture as an image file: { mimeType, data }. Its own address, kept by browsers (routes). */
async function file(id, fileId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const [f] = await prisma.$queryRawUnsafe(`SELECT * FROM "WhiteboardFile" WHERE "boardId" = $1 AND "fileId" = $2`, r.id, String(fileId));
  if (!f) throw new WhiteboardError(404, 'This board has no such picture');
  const data = await bytesFor(f);
  if (!data) throw new WhiteboardError(410, 'That picture is missing from storage');
  return { mimeType: f.mimeType, data };
}

/** A board's pictures as data URLs: the ones named, or all of them (version history uses this). */
async function files(id, ids, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const want = Array.isArray(ids) ? ids.filter(Boolean).slice(0, LIMITS.files) : null;
  const rows = want
    ? await prisma.$queryRawUnsafe(`SELECT * FROM "WhiteboardFile" WHERE "boardId" = $1 AND "fileId" = ANY($2::text[])`, r.id, want)
    : await prisma.$queryRawUnsafe(`SELECT * FROM "WhiteboardFile" WHERE "boardId" = $1`, r.id);
  const out = [];
  for (const f of rows) {
    const data = f.dataURL ? null : await bytesFor(f).catch(() => null);
    if (!f.dataURL && !data) continue;
    out.push({ id: f.fileId, mimeType: f.mimeType, dataURL: f.dataURL || `data:${f.mimeType};base64,${data.toString('base64')}`, created: f.created == null ? null : Number(f.created) });
  }
  return out;
}

/**
 * Moves pictures still kept in the database to the bucket, `limit` at a time.
 * Returns how many moved, their size, and how many are left.
 */
async function moveFiles(prisma = getPrisma(), { limit = 20 } = {}) {
  if (!bucket.isConfigured()) return { moved: 0, bytes: 0, left: 0 };
  await ensureSchema(prisma);
  let moved = 0, bytes = 0;
  const rows = await prisma.$queryRawUnsafe(`SELECT "boardId", "fileId", "mimeType" FROM "WhiteboardFile" WHERE "dataURL" IS NOT NULL LIMIT ${Math.max(1, limit)}`);
  for (const f of rows) {
    const [one] = await prisma.$queryRawUnsafe(`SELECT "dataURL" FROM "WhiteboardFile" WHERE "boardId" = $1 AND "fileId" = $2`, f.boardId, f.fileId);
    if (!one?.dataURL) continue;
    const data = bytesOf(one.dataURL);
    const key = keyFor(f.boardId, f.fileId);
    await bucket.put(key, data, f.mimeType);
    const done = await prisma.$executeRawUnsafe(`UPDATE "WhiteboardFile" SET "dataURL" = NULL, "key" = $3, "size" = $4
      WHERE "boardId" = $1 AND "fileId" = $2 AND "dataURL" IS NOT NULL`, f.boardId, f.fileId, key, data.length);
    if (done) { moved++; bytes += data.length; } else await bucket.remove(key).catch(() => {});
  }
  const [{ left }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS left FROM "WhiteboardFile" WHERE "dataURL" IS NOT NULL`);
  return { moved, bytes, left };
}

// Moves everything waiting soon after start, a batch at a time, then looks again every hour
// (new pictures go straight to the bucket, so after the first run there is rarely anything).
let mover = null;
function startMoving(prisma = getPrisma()) {
  if (mover || !bucket.isConfigured()) return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        const r = await moveFiles(prisma, { limit: 20 });
        if (r.moved) console.log(`[Whiteboards] Moved ${r.moved} picture(s) to the bucket (${(r.bytes / 1048576).toFixed(1)} MB); ${r.left} left in the database`);
        if (!r.moved || !r.left) break;
      }
    } catch (err) { console.error('[Whiteboards] Moving pictures failed:', err.message); }
    busy = false;
  };
  setTimeout(tick, 45 * 1000).unref?.();
  mover = setInterval(tick, 60 * 60 * 1000);
  mover.unref?.();
}

async function setPreview(id, dataURL, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const url = dataURL == null ? null : String(dataURL);
  if (url !== null && (!PREVIEW.test(url) || url.length > LIMITS.previewBytes)) throw new WhiteboardError(400, 'The preview must be a small PNG, JPEG or WebP');
  await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET preview = $1 WHERE id = $2`, url, r.id);
  return { ok: true };
}

module.exports = { LIMITS, WhiteboardError, ensureSchema, merge, credit, author, list, categories, updates, create, get, changes, save, rename, remove, projects, createProject, renameProject, removeProject, deleted, restore, versions, version, restoreVersion, addFiles, file, files, moveFiles, startMoving, setPreview };
