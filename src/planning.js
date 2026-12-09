// planning.js
// The Planning page: the team's own Notion, inside DevTrack.
//
//   teamspace  a group of pages with its own member list (Updates, Engineering, Marketing...)
//   member     someone let into a teamspace: 'admin' (can rename it and pick its members),
//              'editor' (can write) or 'viewer' (can read). Site admins and the owner are
//              admins of every teamspace without being on the list.
//   page       a titled document in a teamspace, nested under another page or at the top.
//              Its body is the editor's own JSON (BlockNote blocks), saved whole.
//   link       a mention inside a page of another page or of an Assets card (ASS-12), kept
//              apart so a page can show what links to it
//
// Saving a page names the version it started from. If someone else saved in between, the
// save is turned away (409) with their copy, rather than overwriting it.
// A deleted page goes to the teamspace's trash with everything under it, and can come back.

const { getPrisma, newId } = require('./assets/db');
const { hasRole } = require('./middleware/roles');

const LIMITS = { name: 60, title: 200, icon: 16, docBytes: 2 * 1024 * 1024, depth: 12, links: 500 };
const ROLES = ['admin', 'editor', 'viewer'];
const COLORS = ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'pink', 'slate'];

class PlanError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS "PlanSpace" (
      "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "icon" TEXT, "color" TEXT NOT NULL DEFAULT 'violet',
      "sort" DOUBLE PRECISION NOT NULL DEFAULT 0, "archived" BOOLEAN NOT NULL DEFAULT false,
      "createdBy" TEXT, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS "PlanSpaceMember" (
      "spaceId" TEXT NOT NULL, "userId" TEXT NOT NULL, "role" TEXT NOT NULL DEFAULT 'editor',
      "addedBy" TEXT, "addedAt" TIMESTAMP NOT NULL DEFAULT now(), PRIMARY KEY ("spaceId", "userId"))`,
    `CREATE TABLE IF NOT EXISTS "PlanPage" (
      "id" TEXT PRIMARY KEY, "spaceId" TEXT NOT NULL, "parentId" TEXT, "title" TEXT NOT NULL DEFAULT '',
      "icon" TEXT, "doc" JSONB NOT NULL DEFAULT '[]'::jsonb, "version" INTEGER NOT NULL DEFAULT 0,
      "sort" DOUBLE PRECISION NOT NULL DEFAULT 0, "createdBy" TEXT, "updatedBy" TEXT,
      "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(),
      "archivedAt" TIMESTAMP, "archivedBy" TEXT)`,
    `CREATE TABLE IF NOT EXISTS "PlanLink" (
      "pageId" TEXT NOT NULL, "kind" TEXT NOT NULL, "targetId" TEXT NOT NULL, PRIMARY KEY ("pageId", "kind", "targetId"))`,
    `CREATE INDEX IF NOT EXISTS "PlanPage_space" ON "PlanPage" ("spaceId", "parentId")`,
    `CREATE INDEX IF NOT EXISTS "PlanSpaceMember_user" ON "PlanSpaceMember" ("userId")`,
    `CREATE INDEX IF NOT EXISTS "PlanLink_target" ON "PlanLink" ("kind", "targetId")`,
  ]) await prisma.$executeRawUnsafe(sql);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);
const isSiteAdmin = user => hasRole(user, ['admin']);
const text = (v, max, what) => {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (s.length > max) throw new PlanError(400, `Keep the ${what} under ${max} characters`);
  return s;
};
const icon = v => (v == null || v === '' ? null : text(v, LIMITS.icon, 'icon'));

// ── who can do what ──

/** Your role in a teamspace: 'admin', 'editor', 'viewer', or null when you can't see it. */
async function roleIn(user, spaceId, prisma) {
  const [s] = await prisma.$queryRawUnsafe(`SELECT id FROM "PlanSpace" WHERE id = $1 AND NOT archived`, String(spaceId || ''));
  if (!s) throw new PlanError(404, 'No such teamspace');
  if (isSiteAdmin(user)) return 'admin';
  const [m] = await prisma.$queryRawUnsafe(`SELECT role FROM "PlanSpaceMember" WHERE "spaceId" = $1 AND "userId" = $2`, s.id, String(user?.id || ''));
  return m?.role || null;
}

const RANK = { viewer: 1, editor: 2, admin: 3 };
async function need(user, spaceId, least, prisma) {
  const role = await roleIn(user, spaceId, prisma);
  if (!role) throw new PlanError(404, 'No such teamspace');
  if (RANK[role] < RANK[least]) {
    throw new PlanError(403, least === 'admin' ? 'Only this teamspace\'s admins can do that' : 'You can read this teamspace but not change it');
  }
  return role;
}

// ── teamspaces ──

const spaceView = (r, role) => ({
  id: r.id, name: r.name, icon: r.icon || null, color: r.color, sort: Number(r.sort), role,
  pages: Number(r.pages || 0), members: Number(r.members || 0), createdBy: r.createdBy || null,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

/** The teamspaces you can see, with your role in each. */
async function spaces(user, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const admin = isSiteAdmin(user);
  const rows = await prisma.$queryRawUnsafe(`SELECT s.*, m.role,
      (SELECT count(*)::int FROM "PlanPage" p WHERE p."spaceId" = s.id AND p."archivedAt" IS NULL) AS pages,
      (SELECT count(*)::int FROM "PlanSpaceMember" x WHERE x."spaceId" = s.id) AS members
    FROM "PlanSpace" s LEFT JOIN "PlanSpaceMember" m ON m."spaceId" = s.id AND m."userId" = $1
    WHERE NOT s.archived AND ($2 OR m.role IS NOT NULL)
    ORDER BY s.sort, s.name`, String(user?.id || ''), admin);
  return rows.map(r => spaceView(r, admin ? 'admin' : r.role));
}

/** Anyone signed in can start a teamspace; they become its first admin. */
async function createSpace(user, { name, icon: ic, color } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = text(name, LIMITS.name, 'name');
  if (!n) throw new PlanError(400, 'Give the teamspace a name');
  const id = newId();
  const [{ next }] = await prisma.$queryRawUnsafe(`SELECT COALESCE(max(sort), 0) + 1 AS next FROM "PlanSpace"`);
  await prisma.$executeRawUnsafe(`INSERT INTO "PlanSpace" (id, name, icon, color, sort, "createdBy") VALUES ($1, $2, $3, $4, $5, $6)`,
    id, n, icon(ic), COLORS.includes(color) ? color : 'violet', Number(next), user?.name || null);
  if (user?.id) {
    await prisma.$executeRawUnsafe(`INSERT INTO "PlanSpaceMember" ("spaceId", "userId", role, "addedBy") VALUES ($1, $2, 'admin', $3)`, id, String(user.id), user.name || null);
  }
  return (await spaces(user, prisma)).find(s => s.id === id);
}

async function updateSpace(user, id, { name, icon: ic, color, sort } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, id, 'admin', prisma);
  const sets = [], vals = [];
  const set = (col, v) => { vals.push(v); sets.push(`"${col}" = $${vals.length}`); };
  if (name !== undefined) { const n = text(name, LIMITS.name, 'name'); if (!n) throw new PlanError(400, 'Give the teamspace a name'); set('name', n); }
  if (ic !== undefined) set('icon', icon(ic));
  if (color !== undefined) { if (!COLORS.includes(color)) throw new PlanError(400, 'Pick one of the colours'); set('color', color); }
  if (sort !== undefined) { if (!Number.isFinite(Number(sort))) throw new PlanError(400, 'sort must be a number'); set('sort', Number(sort)); }
  if (sets.length) {
    vals.push(id);
    await prisma.$executeRawUnsafe(`UPDATE "PlanSpace" SET ${sets.join(', ')}, "updatedAt" = now() WHERE id = $${vals.length}`, ...vals);
  }
  return (await spaces(user, prisma)).find(s => s.id === id);
}

/** Archived, with its pages: nothing is dropped. */
async function archiveSpace(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, id, 'admin', prisma);
  await prisma.$executeRawUnsafe(`UPDATE "PlanSpace" SET archived = true, "updatedAt" = now() WHERE id = $1`, id);
}

// ── members ──

async function members(user, spaceId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, spaceId, 'viewer', prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT m."userId", m.role, m."addedAt", u.name, u.role AS "siteRole"
    FROM "PlanSpaceMember" m LEFT JOIN "User" u ON u.id = m."userId"
    WHERE m."spaceId" = $1 ORDER BY CASE m.role WHEN 'admin' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.name`, spaceId);
  return rows.map(r => ({ userId: r.userId, name: r.name || 'Removed account', role: r.role, siteRole: r.siteRole || null, addedAt: r.addedAt }));
}

async function setMember(user, spaceId, userId, role, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, spaceId, 'admin', prisma);
  if (!ROLES.includes(role)) throw new PlanError(400, 'role must be admin, editor or viewer');
  const [u] = await prisma.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = $1`, String(userId || ''));
  if (!u) throw new PlanError(404, 'No such person');
  if (role !== 'admin') await keepAnAdmin(spaceId, userId, prisma);
  await prisma.$executeRawUnsafe(`INSERT INTO "PlanSpaceMember" ("spaceId", "userId", role, "addedBy") VALUES ($1, $2, $3, $4)
    ON CONFLICT ("spaceId", "userId") DO UPDATE SET role = EXCLUDED.role`, spaceId, u.id, role, user?.name || null);
  return members(user, spaceId, prisma);
}

async function removeMember(user, spaceId, userId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  // Anyone can leave a teamspace; only its admins can take someone else off.
  await need(user, spaceId, String(userId) === String(user?.id) ? 'viewer' : 'admin', prisma);
  await keepAnAdmin(spaceId, userId, prisma);
  await prisma.$executeRawUnsafe(`DELETE FROM "PlanSpaceMember" WHERE "spaceId" = $1 AND "userId" = $2`, spaceId, String(userId));
}

// A teamspace keeps at least one admin of its own, so it isn't left to the site admins alone.
async function keepAnAdmin(spaceId, leavingId, prisma) {
  const admins = await prisma.$queryRawUnsafe(`SELECT "userId" FROM "PlanSpaceMember" WHERE "spaceId" = $1 AND role = 'admin'`, spaceId);
  if (admins.length === 1 && String(admins[0].userId) === String(leavingId)) {
    throw new PlanError(400, 'Make someone else an admin of this teamspace first');
  }
}

/** Everyone who could be added, for the member picker. */
async function people(prisma = getPrisma()) {
  const rows = await prisma.$queryRawUnsafe(`SELECT id, name, role FROM "User" ORDER BY name`);
  return rows.map(r => ({ id: r.id, name: r.name, role: r.role }));
}

// ── pages ──

const pageView = r => ({
  id: r.id, spaceId: r.spaceId, parentId: r.parentId || null, title: r.title, icon: r.icon || null,
  sort: Number(r.sort), version: r.version, createdBy: r.createdBy || null, updatedBy: r.updatedBy || null,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

async function pageRow(id, prisma, { archived = false } = {}) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "PlanPage" WHERE id = $1 AND ("archivedAt" IS NULL) = $2`, String(id || ''), !archived);
  if (!r) throw new PlanError(404, 'No such page');
  return r;
}

/** A teamspace's pages, without their bodies, for the sidebar's tree. */
async function pages(user, spaceId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const role = await need(user, spaceId, 'viewer', prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT id, "spaceId", "parentId", title, icon, sort, version, "createdBy", "updatedBy", "createdAt", "updatedAt"
    FROM "PlanPage" WHERE "spaceId" = $1 AND "archivedAt" IS NULL ORDER BY sort, "createdAt"`, spaceId);
  return { role, pages: rows.map(pageView) };
}

/** One page with its body, the way down to it, and the pages that link to it. */
async function page(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  const role = await need(user, r.spaceId, 'viewer', prisma);
  return { ...pageView(r), doc: json(r.doc), role, path: await pathTo(r, prisma), backlinks: await backlinks(user, 'page', r.id, prisma) };
}

async function pathTo(r, prisma) {
  const out = [];
  let parentId = r.parentId;
  for (let i = 0; parentId && i < 50; i++) {
    const [p] = await prisma.$queryRawUnsafe(`SELECT id, "parentId", title, icon FROM "PlanPage" WHERE id = $1`, parentId);
    if (!p) break;
    out.unshift({ id: p.id, title: p.title, icon: p.icon || null });
    parentId = p.parentId;
  }
  return out;
}

async function depthOf(id, prisma) {
  let d = 0;
  for (let cur = id; cur && d <= LIMITS.depth + 1; d++) {
    const [p] = await prisma.$queryRawUnsafe(`SELECT "parentId" FROM "PlanPage" WHERE id = $1`, cur);
    cur = p?.parentId;
  }
  return d;
}

async function createPage(user, spaceId, { parentId = null, title = '', icon: ic, doc } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, spaceId, 'editor', prisma);
  if (parentId) {
    const parent = await pageRow(parentId, prisma);
    if (parent.spaceId !== spaceId) throw new PlanError(400, 'That page is in another teamspace');
    if (await depthOf(parentId, prisma) >= LIMITS.depth) throw new PlanError(400, `Pages go ${LIMITS.depth} deep at most`);
  }
  const body = doc === undefined ? [] : checkDoc(doc);
  const id = newId();
  const [{ next }] = await prisma.$queryRawUnsafe(`SELECT COALESCE(max(sort), 0) + 1 AS next FROM "PlanPage" WHERE "spaceId" = $1 AND "parentId" IS NOT DISTINCT FROM $2`, spaceId, parentId);
  await prisma.$executeRawUnsafe(`INSERT INTO "PlanPage" (id, "spaceId", "parentId", title, icon, doc, sort, "createdBy", "updatedBy")
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $8)`, id, spaceId, parentId, text(title, LIMITS.title, 'title'), icon(ic), JSON.stringify(body), Number(next), user?.name || null);
  await saveLinks(id, body, prisma);
  return page(user, id, prisma);
}

function checkDoc(doc) {
  if (!Array.isArray(doc)) throw new PlanError(400, 'doc must be a list of blocks');
  if (Buffer.byteLength(JSON.stringify(doc)) > LIMITS.docBytes) throw new PlanError(413, 'That page is too big to save. Split it into a few pages.');
  return doc;
}

/**
 * Title, icon and body. baseVersion: the version the editor started from. If someone else
 * has saved since, nothing changes and the 409 carries their copy.
 */
async function updatePage(user, id, { title, icon: ic, doc, baseVersion } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  const sets = [], vals = [];
  const set = (col, v, cast = '') => { vals.push(v); sets.push(`"${col}" = $${vals.length}${cast}`); };
  if (title !== undefined) set('title', text(title, LIMITS.title, 'title'));
  if (ic !== undefined) set('icon', icon(ic));
  let body = null;
  if (doc !== undefined) {
    body = checkDoc(doc);
    if (baseVersion !== undefined && Number(baseVersion) !== r.version) {
      throw new PlanError(409, `${r.updatedBy || 'Someone'} changed this page while you were editing it`, { page: { ...pageView(r), doc: json(r.doc) } });
    }
    set('doc', JSON.stringify(body), '::jsonb');
  }
  if (!sets.length) return { ...pageView(r), saved: false };
  vals.push(user?.name || null, id);
  const [out] = await prisma.$queryRawUnsafe(`UPDATE "PlanPage" SET ${sets.join(', ')}, version = version + 1, "updatedBy" = $${vals.length - 1}, "updatedAt" = now()
    WHERE id = $${vals.length} RETURNING *`, ...vals);
  if (body) await saveLinks(id, body, prisma);
  return { ...pageView(out), saved: true };
}

/** Moved under another page of the same teamspace (or to the top), placed by sort. */
async function movePage(user, id, { parentId = null, sort } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  if (parentId) {
    const parent = await pageRow(parentId, prisma);
    if (parent.spaceId !== r.spaceId) throw new PlanError(400, 'Pages move within their teamspace');
    for (let cur = parent; cur; cur = cur.parentId ? (await prisma.$queryRawUnsafe(`SELECT id, "parentId" FROM "PlanPage" WHERE id = $1`, cur.parentId))[0] : null) {
      if (cur.id === r.id) throw new PlanError(400, 'A page can\'t go inside itself');
    }
  }
  let s = Number(sort);
  if (!Number.isFinite(s)) {
    const [{ next }] = await prisma.$queryRawUnsafe(`SELECT COALESCE(max(sort), 0) + 1 AS next FROM "PlanPage" WHERE "spaceId" = $1 AND "parentId" IS NOT DISTINCT FROM $2`, r.spaceId, parentId);
    s = Number(next);
  }
  await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET "parentId" = $1, sort = $2, "updatedAt" = now() WHERE id = $3`, parentId, s, id);
  return pageView(await pageRow(id, prisma));
}

async function subtree(id, prisma) {
  const rows = await prisma.$queryRawUnsafe(`WITH RECURSIVE t AS (SELECT id FROM "PlanPage" WHERE id = $1
    UNION ALL SELECT p.id FROM "PlanPage" p JOIN t ON p."parentId" = t.id) SELECT id FROM t`, id);
  return rows.map(x => x.id);
}

/** To the trash, with every page under it. */
async function archivePage(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  const ids = await subtree(id, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET "archivedAt" = now(), "archivedBy" = $1 WHERE id = ANY($2::text[]) AND "archivedAt" IS NULL`, user?.name || null, ids);
  return { spaceId: r.spaceId, ids };
}

/** A teamspace's trash: the pages deleted on their own (not the ones that went with a parent). */
async function trash(user, spaceId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, spaceId, 'viewer', prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT p.* FROM "PlanPage" p LEFT JOIN "PlanPage" parent ON parent.id = p."parentId"
    WHERE p."spaceId" = $1 AND p."archivedAt" IS NOT NULL AND (parent.id IS NULL OR parent."archivedAt" IS NULL OR parent."archivedAt" <> p."archivedAt")
    ORDER BY p."archivedAt" DESC LIMIT 200`, spaceId);
  return rows.map(r => ({ ...pageView(r), archivedAt: r.archivedAt, archivedBy: r.archivedBy || null }));
}

/** Back from the trash with what went with it. If its parent is still deleted, it comes back at the top. */
async function restorePage(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma, { archived: true });
  await need(user, r.spaceId, 'editor', prisma);
  const ids = await subtree(id, prisma);
  // Compared in the database: Postgres keeps microseconds, a JS Date only milliseconds, so a Date sent back never matches.
  await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET "archivedAt" = NULL, "archivedBy" = NULL
    WHERE id = ANY($1::text[]) AND "archivedAt" = (SELECT "archivedAt" FROM "PlanPage" WHERE id = $2)`, ids, id);
  if (r.parentId) {
    const [parent] = await prisma.$queryRawUnsafe(`SELECT "archivedAt" FROM "PlanPage" WHERE id = $1`, r.parentId);
    if (!parent || parent.archivedAt) await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET "parentId" = NULL WHERE id = $1`, id);
  }
  return pageView(await pageRow(id, prisma));
}

// ── links ──

/**
 * The mentions in a page's body. The editor writes a page mention as inline content
 * { type: 'pageLink', props: { pageId } } and an Assets card as { type: 'cardLink', props: { ref } }.
 */
function linksIn(doc) {
  const found = new Map();
  const walk = v => {
    if (found.size >= LIMITS.links || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v.type === 'pageLink' && typeof v.props?.pageId === 'string' && v.props.pageId) found.set(`page:${v.props.pageId}`, ['page', v.props.pageId]);
    if (v.type === 'cardLink' && typeof v.props?.ref === 'string' && v.props.ref) found.set(`card:${v.props.ref.toUpperCase()}`, ['card', v.props.ref.toUpperCase()]);
    for (const k of Object.keys(v)) if (k !== 'props') walk(v[k]);
  };
  walk(doc);
  return [...found.values()];
}

async function saveLinks(pageId, doc, prisma) {
  await prisma.$executeRawUnsafe(`DELETE FROM "PlanLink" WHERE "pageId" = $1`, pageId);
  for (const [kind, targetId] of linksIn(doc)) {
    await prisma.$executeRawUnsafe(`INSERT INTO "PlanLink" ("pageId", kind, "targetId") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, pageId, kind, targetId);
  }
}

/** The pages that mention a page or a card, only from teamspaces you can see. */
async function backlinks(user, kind, targetId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT p.id, p.title, p.icon, p."spaceId", s.name AS "spaceName"
    FROM "PlanLink" l JOIN "PlanPage" p ON p.id = l."pageId" JOIN "PlanSpace" s ON s.id = p."spaceId"
    LEFT JOIN "PlanSpaceMember" m ON m."spaceId" = s.id AND m."userId" = $3
    WHERE l.kind = $1 AND l."targetId" = $2 AND p."archivedAt" IS NULL AND NOT s.archived AND ($4 OR m.role IS NOT NULL)
    ORDER BY p."updatedAt" DESC LIMIT 50`, kind, kind === 'card' ? String(targetId).toUpperCase() : String(targetId), String(user?.id || ''), isSiteAdmin(user));
  return rows.map(r => ({ id: r.id, title: r.title, icon: r.icon || null, spaceId: r.spaceId, spaceName: r.spaceName }));
}

/** Whether you can see the Assets board: its cards are only offered to people who can open them. */
async function seesCards(user, prisma) {
  if (isSiteAdmin(user)) return true;
  try {
    const [u] = await prisma.$queryRawUnsafe(`SELECT "pageAccess" FROM "User" WHERE id = $1`, String(user?.id || ''));
    return (u?.pageAccess || []).includes('assets');
  } catch { return false; }
}

/** For the @ menu: pages from your teamspaces, and Assets cards when you can see the board. */
async function search(user, q, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  const like = words.map((_, i) => `lower(p.title) LIKE $${i + 3}`).join(' AND ') || 'true';
  const pageRows = await prisma.$queryRawUnsafe(`SELECT p.id, p.title, p.icon, p."spaceId", s.name AS "spaceName"
    FROM "PlanPage" p JOIN "PlanSpace" s ON s.id = p."spaceId"
    LEFT JOIN "PlanSpaceMember" m ON m."spaceId" = s.id AND m."userId" = $1
    WHERE p."archivedAt" IS NULL AND NOT s.archived AND ($2 OR m.role IS NOT NULL) AND ${like}
    ORDER BY p."updatedAt" DESC LIMIT 8`, String(user?.id || ''), isSiteAdmin(user), ...words.map(w => `%${w}%`));
  let cards = [];
  if (await seesCards(user, prisma)) {
    try {
      const ident = /^(ass-)?\d+$/i.test(words.join('')) ? `ASS-${words.join('').replace(/^ass-/i, '')}` : null;
      const clike = words.map((_, i) => `lower(name) LIKE $${i + 2}`).join(' AND ') || 'true';
      const rows = await prisma.$queryRawUnsafe(`SELECT identifier, name, kind, rarity FROM "BoardCard"
        WHERE NOT archived AND (upper(identifier) = $1 OR (${clike})) ORDER BY "updatedAt" DESC LIMIT 8`, ident || '', ...words.map(w => `%${w}%`));
      cards = rows.map(r => ({ ref: r.identifier, name: r.name, kind: r.kind, rarity: r.rarity || null }));
    } catch { /* no board yet */ }
  }
  return { pages: pageRows.map(r => ({ id: r.id, title: r.title, icon: r.icon || null, spaceId: r.spaceId, spaceName: r.spaceName })), cards };
}

/** The cards a page's body mentions, by ref, with their names and status now. */
async function cards(user, refs, prisma = getPrisma()) {
  const list = [...new Set((refs || []).map(r => String(r).toUpperCase()))].slice(0, 100);
  if (!list.length || !(await seesCards(user, prisma))) return [];
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT c.identifier, c.name, c.kind, c.rarity,
        (SELECT count(*)::int FROM "BoardCardTask" t WHERE t."cardId" = c.id) AS tasks,
        (SELECT count(*)::int FROM "BoardCardTask" t WHERE t."cardId" = c.id AND t.status = 'done') AS done
      FROM "BoardCard" c WHERE upper(c.identifier) = ANY($1::text[]) AND NOT c.archived`, list);
    return rows.map(r => ({ ref: r.identifier, name: r.name, kind: r.kind, rarity: r.rarity || null, tasks: r.tasks, done: r.done }));
  } catch { return []; }
}

module.exports = {
  PlanError, LIMITS, ROLES, COLORS, ensureSchema, roleIn, linksIn,
  spaces, createSpace, updateSpace, archiveSpace,
  members, setMember, removeMember, people,
  pages, page, createPage, updatePage, movePage, archivePage, trash, restorePage,
  backlinks, search, cards,
};
