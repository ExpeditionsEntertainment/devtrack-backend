// whiteboards.js
// The Whiteboard page: shared drawing boards (Excalidraw scenes) for the team.
//
//   board     a name and a scene: its elements, and the background colour
//   element   one shape, line, text or picture on a board. Excalidraw raises an element's
//             version with every change, so two people's saves are merged element by element
//             (the newer copy of each wins) instead of the later save overwriting the earlier
//   file      a picture put on a board, kept apart from the elements so each save stays small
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

const LIMITS = {
  name: 80,
  elements: 20000,
  sceneBytes: 6 * 1024 * 1024,
  fileBytes: 4 * 1024 * 1024,
  files: 300,
  previewBytes: 400 * 1024,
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
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "WhiteboardProject" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now()
  )`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Whiteboard" ADD COLUMN IF NOT EXISTS "projectId" TEXT`);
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

/** Elements merged one by one. changed: whether anything in `incoming` was newer than `stored`. */
function merge(stored, incoming) {
  const byId = new Map(stored.map(e => [e.id, e]));
  let changed = false;
  for (const e of incoming) {
    const cur = byId.get(e.id);
    if (cur && newer(cur, e) === cur) continue;
    byId.set(e.id, e);
    changed = true;
  }
  return { elements: [...byId.values()].sort(byIndex), changed };
}

const live = elements => elements.filter(e => !e.isDeleted).length;
const view = r => ({
  id: r.id, name: r.name, projectId: r.projectId || null, version: r.version, preview: r.preview || null,
  shapes: r.shapes ?? null, createdBy: r.createdBy || null, updatedBy: r.updatedBy || null,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

async function row(id, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "Whiteboard" WHERE id = $1 AND NOT archived`, String(id));
  if (!r) throw new WhiteboardError(404, 'No such board');
  return { ...r, elements: json(r.elements), app: json(r.app) };
}

/** Every board, newest change first, without their scenes. */
async function list(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT id, name, "projectId", version, preview, "createdBy", "updatedBy", "createdAt", "updatedAt",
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

async function create(name, by, prisma = getPrisma(), projectId = null) {
  await ensureSchema(prisma);
  const id = newId();
  const project = await projectFor(projectId, prisma);
  await prisma.$executeRawUnsafe(`INSERT INTO "Whiteboard" (id, name, "projectId", "createdBy", "updatedBy") VALUES ($1, $2, $3, $4, $4)`, id, cleanName(name), project, by || null);
  return view({ ...(await row(id, prisma)), shapes: 0 });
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
    const n = await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET elements = $1::jsonb, app = $2::jsonb, version = version + 1,
      "updatedBy" = $3, "updatedAt" = now() WHERE id = $4 AND version = $5 AND NOT archived`, body, JSON.stringify(nextApp), by || null, r.id, r.version);
    if (n === 1) {
      const [{ updatedAt }] = await prisma.$queryRawUnsafe(`SELECT "updatedAt" FROM "Whiteboard" WHERE id = $1`, r.id);
      return { version: r.version + 1, updatedAt, ...(behind ? { elements: merged.elements, app: nextApp } : {}), saved: true };
    }
  }
  throw new WhiteboardError(409, 'Others are saving this board right now. Try again in a moment.');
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
    const elements = [
      ...state.elements.map(e => {
        const cur = now.get(e.id);
        return cur && !cur.isDeleted && cur.version === e.version && cur.versionNonce === e.versionNonce ? cur : stamp({ ...e, isDeleted: false }, cur);
      }),
      ...r.elements.filter(e => !then.has(e.id)).map(e => (e.isDeleted ? e : stamp({ ...e, isDeleted: true }))),
    ].sort(byIndex);
    const n = await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET elements = $1::jsonb, app = $2::jsonb, version = version + 1,
      "updatedBy" = $3, "updatedAt" = now() WHERE id = $4 AND version = $5 AND NOT archived`, JSON.stringify(elements), JSON.stringify(state.app || {}), by || null, r.id, r.version);
    if (n === 1) return get(r.id, prisma);
  }
  throw new WhiteboardError(409, 'Others are saving this board right now. Try again in a moment.');
}

/** The deleted boards, latest first: deleting one stamps who and when as its last change. */
async function deleted(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT id, name, "projectId", version, preview, "createdBy", "updatedBy", "createdAt", "updatedAt"
    FROM "Whiteboard" WHERE archived ORDER BY "updatedAt" DESC LIMIT 200`)).map(view);
}

async function restore(id, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET archived = false, "updatedBy" = $1, "updatedAt" = now() WHERE id = $2 AND archived`, by || null, String(id));
  if (n !== 1) throw new WhiteboardError(404, 'No such deleted board');
  const r = await row(id, prisma);
  return view({ ...r, shapes: live(r.elements) });
}

/** Rename a board and/or move it to another project: { name?, projectId? } (projectId null for none). */
async function rename(id, change, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const body = typeof change === 'object' && change !== null ? change : { name: change };
  const r = await row(id, prisma);
  if (body.name === undefined && body.projectId === undefined) throw new WhiteboardError(400, 'Nothing to change');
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

/** Pictures for a board, as Excalidraw hands them over ({ id, mimeType, dataURL, created }). Ones already stored are kept as they are. */
async function addFiles(id, files, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  if (!Array.isArray(files)) throw new WhiteboardError(400, 'files must be a list');
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "WhiteboardFile" WHERE "boardId" = $1`, r.id);
  if (n + files.length > LIMITS.files) throw new WhiteboardError(413, `A board can hold ${LIMITS.files} pictures`);
  const saved = [];
  for (const f of files) {
    if (!f || typeof f.id !== 'string' || !f.id || f.id.length > 100) throw new WhiteboardError(400, 'Every picture needs an id');
    if (!FILE_TYPES.includes(f.mimeType)) throw new WhiteboardError(415, 'Pictures can be PNG, JPEG, WebP or GIF');
    const url = String(f.dataURL || '');
    if (!url.startsWith(`data:${f.mimeType};base64,`)) throw new WhiteboardError(400, 'That picture did not come through');
    if (url.length > LIMITS.fileBytes * 1.4) throw new WhiteboardError(413, 'Pictures can be up to 4 MB');
    await prisma.$executeRawUnsafe(`INSERT INTO "WhiteboardFile" ("boardId", "fileId", "mimeType", "dataURL", created, "createdBy")
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT ("boardId", "fileId") DO NOTHING`,
    r.id, f.id, f.mimeType, url, Number.isFinite(f.created) ? Math.round(f.created) : null, by || null);
    saved.push(f.id);
  }
  return { saved };
}

/** A board's pictures: the ones named, or all of them. */
async function files(id, ids, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const want = Array.isArray(ids) ? ids.filter(Boolean).slice(0, LIMITS.files) : null;
  const rows = want
    ? await prisma.$queryRawUnsafe(`SELECT * FROM "WhiteboardFile" WHERE "boardId" = $1 AND "fileId" = ANY($2::text[])`, r.id, want)
    : await prisma.$queryRawUnsafe(`SELECT * FROM "WhiteboardFile" WHERE "boardId" = $1`, r.id);
  return rows.map(f => ({ id: f.fileId, mimeType: f.mimeType, dataURL: f.dataURL, created: f.created == null ? null : Number(f.created) }));
}

async function setPreview(id, dataURL, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await row(id, prisma);
  const url = dataURL == null ? null : String(dataURL);
  if (url !== null && (!PREVIEW.test(url) || url.length > LIMITS.previewBytes)) throw new WhiteboardError(400, 'The preview must be a small PNG, JPEG or WebP');
  await prisma.$executeRawUnsafe(`UPDATE "Whiteboard" SET preview = $1 WHERE id = $2`, url, r.id);
  return { ok: true };
}

module.exports = { LIMITS, WhiteboardError, ensureSchema, merge, list, create, get, save, rename, remove, projects, createProject, renameProject, removeProject, deleted, restore, versions, version, restoreVersion, addFiles, files, setPreview };
