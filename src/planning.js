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
//   share      a public link to one page (/share/<token> on the dashboard), for someone without
//              a DevTrack login: they can read that page and nothing else. Its editors turn it
//              on and off; turning it off and on again makes a new link, and the old one stops.
//   database   a page of kind 'database': a table of rows with named properties (Status,
//              Rarity, the Assets card...) and views of them (a table, or a board grouped by
//              a select property). Each row is a page inside it, with its own body, and
//              keeps its property values in props. A Card property counts as a link, so the
//              row shows on that card in the Assets board.
//
// Saving a page names the version it started from. If someone else saved in between, the
// save is turned away (409) with their copy, rather than overwriting it.
// A deleted page goes to the teamspace's trash with everything under it, and can come back; so can a
// deleted teamspace. Earlier versions of a page, a row's values and a database's properties are kept
// in history.js, and can be put back.

const { getPrisma, newId } = require('./assets/db');
const { hasRole } = require('./middleware/roles');
const H = require('./history');

const LIMITS = { name: 60, title: 200, icon: 16, docBytes: 2 * 1024 * 1024, depth: 12, links: 500 };
const ROLES = ['admin', 'editor', 'viewer'];
// The same list as the dashboard's next/src/lib/planColors.ts, which gives each its name and shade.
const COLORS = ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'pink', 'slate', 'brown',
  'white', 'silver', 'charcoal', 'tan', 'rust', 'peach', 'coral', 'crimson', 'maroon', 'gold', 'lemon', 'olive', 'lime', 'mint',
  'emerald', 'forest', 'cyan', 'sky', 'electric', 'navy', 'indigo', 'periwinkle', 'lavender', 'grape', 'orchid', 'magenta',
  'plum', 'hotpink', 'rose'];
// A property's choices can also have no colour of their own.
const OPTION_COLORS = [...COLORS, 'default'];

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
    `ALTER TABLE "PlanPage" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'page'`,
    `ALTER TABLE "PlanPage" ADD COLUMN IF NOT EXISTS "schema" JSONB`,
    `ALTER TABLE "PlanPage" ADD COLUMN IF NOT EXISTS "props" JSONB NOT NULL DEFAULT '{}'::jsonb`,
    // The picture in the page's body picked for its gallery card; null: the first one.
    `ALTER TABLE "PlanPage" ADD COLUMN IF NOT EXISTS "cover" TEXT`,
    // How the gallery card's picture sits in its frame: { url, x, y, zoom } (see coverPos below); null: centred.
    `ALTER TABLE "PlanPage" ADD COLUMN IF NOT EXISTS "coverPos" JSONB`,
    `ALTER TABLE "PlanSpace" ADD COLUMN IF NOT EXISTS "archivedBy" TEXT`,
    `ALTER TABLE "PlanSpace" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP`,
    `CREATE INDEX IF NOT EXISTS "PlanPage_space" ON "PlanPage" ("spaceId", "parentId")`,
    `CREATE INDEX IF NOT EXISTS "PlanPage_parent" ON "PlanPage" ("parentId")`,
    `CREATE INDEX IF NOT EXISTS "PlanSpaceMember_user" ON "PlanSpaceMember" ("userId")`,
    `CREATE INDEX IF NOT EXISTS "PlanLink_target" ON "PlanLink" ("kind", "targetId")`,
    `CREATE TABLE IF NOT EXISTS "PlanShare" (
      "token" TEXT PRIMARY KEY, "pageId" TEXT NOT NULL, "createdBy" TEXT, "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
      "revokedAt" TIMESTAMP, "revokedBy" TEXT)`,
    `CREATE INDEX IF NOT EXISTS "PlanShare_page" ON "PlanShare" ("pageId")`,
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
const cover = v => {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > 2000 || !/^https?:\/\/\S+$/i.test(v)) throw new PlanError(400, 'cover must be the address of a picture on the page');
  return v;
};

/**
 * Where a card's picture was moved to: the point that stays put (x and y, 0 to 100) and how far it
 * is zoomed in (1 to 4). It names the picture it was set for, so another one starts centred.
 */
const coverPos = v => {
  if (v == null) return null;
  const n = (k, min, max) => { if (typeof v[k] !== 'number' || !(v[k] >= min && v[k] <= max)) throw new PlanError(400, `coverPos: ${k} must be from ${min} to ${max}`); return Math.round(v[k] * 100) / 100; };
  const url = cover(v.url);
  if (!url) throw new PlanError(400, 'coverPos needs the address of the picture');
  return { url, x: n('x', 0, 100), y: n('y', 0, 100), zoom: n('zoom', 1, 4) };
};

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
      (SELECT count(*)::int FROM "PlanPage" p WHERE p."spaceId" = s.id AND p."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM "PlanPage" d WHERE d.id = p."parentId" AND d.kind = 'database')) AS pages,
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
  await prisma.$executeRawUnsafe(`UPDATE "PlanSpace" SET archived = true, "archivedBy" = $2, "archivedAt" = now(), "updatedAt" = now() WHERE id = $1`, id, user?.name || null);
}

/** The deleted teamspaces you can bring back: the ones you were an admin of (site admins: all of them). */
async function deletedSpaces(user, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT s.*,
      (SELECT count(*)::int FROM "PlanPage" p WHERE p."spaceId" = s.id AND p."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM "PlanPage" d WHERE d.id = p."parentId" AND d.kind = 'database')) AS pages,
      (SELECT count(*)::int FROM "PlanSpaceMember" x WHERE x."spaceId" = s.id) AS members
    FROM "PlanSpace" s WHERE s.archived AND ($2 OR EXISTS (SELECT 1 FROM "PlanSpaceMember" m WHERE m."spaceId" = s.id AND m."userId" = $1 AND m.role = 'admin'))
    ORDER BY COALESCE(s."archivedAt", s."updatedAt") DESC LIMIT 200`, String(user?.id || ''), isSiteAdmin(user));
  return rows.map(r => ({ ...spaceView(r, 'admin'), archivedAt: r.archivedAt || r.updatedAt, archivedBy: r.archivedBy || null }));
}

/** Back with its pages and members, as it was. */
async function restoreSpace(user, id, prisma = getPrisma()) {
  if (!(await deletedSpaces(user, prisma)).some(s => s.id === id)) throw new PlanError(404, 'No such deleted teamspace');
  await prisma.$executeRawUnsafe(`UPDATE "PlanSpace" SET archived = false, "archivedBy" = NULL, "archivedAt" = NULL, "updatedAt" = now() WHERE id = $1`, id);
  return (await spaces(user, prisma)).find(s => s.id === id);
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
  id: r.id, spaceId: r.spaceId, parentId: r.parentId || null, kind: r.kind || 'page', title: r.title, icon: r.icon || null, cover: r.cover || null, coverPos: json(r.coverPos) || null,
  sort: Number(r.sort), version: r.version, createdBy: r.createdBy || null, updatedBy: r.updatedBy || null,
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

async function pageRow(id, prisma, { archived = false } = {}) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "PlanPage" WHERE id = $1 AND ("archivedAt" IS NULL) = $2`, String(id || ''), !archived);
  if (!r) throw new PlanError(404, 'No such page');
  return r;
}

/** A teamspace's pages, without their bodies, for the sidebar's tree. A database's rows are left out: the database shows them. */
async function pages(user, spaceId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const role = await need(user, spaceId, 'viewer', prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT p.id, p."spaceId", p."parentId", p.kind, p.title, p.icon, p.sort, p.version, p."createdBy", p."updatedBy", p."createdAt", p."updatedAt"
    FROM "PlanPage" p WHERE p."spaceId" = $1 AND p."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM "PlanPage" d WHERE d.id = p."parentId" AND d.kind = 'database') ORDER BY p.sort, p."createdAt"`, spaceId);
  return { role, pages: rows.map(pageView) };
}

/**
 * One page with its body, the way down to it, and the pages that link to it. A database
 * also has its schema; a row also has its values and its database's schema.
 */
async function page(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  const role = await need(user, r.spaceId, 'viewer', prisma);
  const out = { ...pageView(r), doc: json(r.doc), role, path: await pathTo(r, prisma), backlinks: await backlinks(user, 'page', r.id, prisma) };
  if (r.kind === 'database') out.schema = json(r.schema) || defaultSchema();
  const db = await databaseOf(r, prisma);
  if (db) {
    out.props = json(r.props) || {};
    out.database = { id: db.id, title: db.title, icon: db.icon || null, schema: json(db.schema) || defaultSchema() };
    const refs = cardRefsIn(out.props, out.database.schema);
    if (refs.length) out.cards = await cards(user, refs, prisma);
  }
  return out;
}

/** The database a page is a row of, or null. */
async function databaseOf(r, prisma) {
  if (!r.parentId) return null;
  const [d] = await prisma.$queryRawUnsafe(`SELECT * FROM "PlanPage" WHERE id = $1 AND kind = 'database'`, r.parentId);
  return d || null;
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

// A property's value in words, the way the page shows it: the choice's name, the person's, the date...
async function inWords(prop, v, prisma) {
  if (v === undefined || v === null || v === '' || v === false) return '';
  const choice = id => (prop.options || []).find(o => o.id === id)?.name || '';
  switch (prop.type) {
    case 'select': case 'status': return choice(v);
    case 'multi_select': return (Array.isArray(v) ? v : []).map(choice).filter(Boolean).join(', ');
    case 'checkbox': return 'Yes';
    case 'files': return (Array.isArray(v) ? v : []).map(f => f?.name).filter(Boolean).join(', ');
    case 'person': {
      const [u] = await prisma.$queryRawUnsafe(`SELECT name FROM "User" WHERE id = $1`, String(v));
      return u?.name || '';
    }
    default: return String(v);
  }
}

/**
 * The whole way down to a page, for an asset request (asset-requests.js): its teamspace, then every
 * page from the top to this one. A database's row carries its values in words, and the cards they
 * point at. least: the role you need in the teamspace.
 */
async function trail(user, id, least = 'viewer', prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, least, prisma);
  const [s] = await prisma.$queryRawUnsafe(`SELECT id, name, icon FROM "PlanSpace" WHERE id = $1`, r.spaceId);
  const chain = [];
  for (let cur = r; cur && chain.length < 50;) {
    chain.unshift(cur);
    cur = cur.parentId ? (await prisma.$queryRawUnsafe(`SELECT id, "parentId", kind, title, icon, schema, props FROM "PlanPage" WHERE id = $1`, cur.parentId))[0] : null;
  }
  const pages = [];
  for (const [i, p] of chain.entries()) {
    const db = chain[i - 1]?.kind === 'database' ? json(chain[i - 1].schema) || defaultSchema() : null;
    const values = json(p.props) || {};
    const props = [];
    for (const prop of db?.properties || []) {
      const value = (await inWords(prop, values[prop.id], prisma)).slice(0, 500);
      if (value) props.push({ name: prop.name, type: prop.type, value });
    }
    pages.push({ id: p.id, title: p.title, icon: p.icon || null, kind: p.kind, props, cardRefs: db ? cardRefsIn(values, db) : [] });
  }
  return { space: { id: s.id, name: s.name, icon: s.icon || null }, doc: json(r.doc) || [], pages };
}

async function depthOf(id, prisma) {
  let d = 0;
  for (let cur = id; cur && d <= LIMITS.depth + 1; d++) {
    const [p] = await prisma.$queryRawUnsafe(`SELECT "parentId" FROM "PlanPage" WHERE id = $1`, cur);
    cur = p?.parentId;
  }
  return d;
}

/**
 * A new page, or with kind 'database' a new database (with a Status property and a table
 * and a board to start from). Made inside a database, it is a row: props are its values.
 */
async function createPage(user, spaceId, { parentId = null, title = '', icon: ic, doc, kind = 'page', props, schema, start } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await need(user, spaceId, 'editor', prisma);
  if (!KINDS.includes(kind)) throw new PlanError(400, 'kind must be page or database');
  let db = null;
  if (parentId) {
    const parent = await pageRow(parentId, prisma);
    if (parent.spaceId !== spaceId) throw new PlanError(400, 'That page is in another teamspace');
    if (await depthOf(parentId, prisma) >= LIMITS.depth) throw new PlanError(400, `Pages go ${LIMITS.depth} deep at most`);
    if (parent.kind === 'database') {
      if (kind === 'database') throw new PlanError(400, 'A database can\'t be a row of another database');
      db = parent;
    }
  }
  const values = db ? await checkProps(json(db.schema) || defaultSchema(), props || {}, prisma) : {};
  if (!db && props && Object.keys(props).length) throw new PlanError(400, 'Only a database\'s rows have properties');
  const sch = kind === 'database' ? (schema ? checkSchema(schema) : defaultSchema(start)) : null;
  const body = doc === undefined ? [] : checkDoc(doc);
  const id = newId();
  const [{ next }] = await prisma.$queryRawUnsafe(`SELECT COALESCE(max(sort), 0) + 1 AS next FROM "PlanPage" WHERE "spaceId" = $1 AND "parentId" IS NOT DISTINCT FROM $2`, spaceId, parentId);
  await prisma.$executeRawUnsafe(`INSERT INTO "PlanPage" (id, "spaceId", "parentId", kind, title, icon, doc, schema, props, sort, "createdBy", "updatedBy")
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $11)`, id, spaceId, parentId, kind, text(title, LIMITS.title, 'title'), icon(ic),
    JSON.stringify(body), sch ? JSON.stringify(sch) : null, JSON.stringify(values), Number(next), user?.name || null);
  await saveLinks(id, prisma);
  return page(user, id, prisma);
}

function checkDoc(doc) {
  if (!Array.isArray(doc)) throw new PlanError(400, 'doc must be a list of blocks');
  if (Buffer.byteLength(JSON.stringify(doc)) > LIMITS.docBytes) throw new PlanError(413, 'That page is too big to save. Split it into a few pages.');
  return doc;
}

/**
 * Title, icon, cover (the picture its gallery card shows), coverPos (how it sits there) and body. baseVersion: the version the editor started from. If someone else
 * has saved since, nothing changes and the 409 carries their copy.
 */
async function updatePage(user, id, { title, icon: ic, cover: cov, coverPos: pos, doc, baseVersion } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  const sets = [], vals = [];
  const set = (col, v, cast = '') => { vals.push(v); sets.push(`"${col}" = $${vals.length}${cast}`); };
  if (title !== undefined) set('title', text(title, LIMITS.title, 'title'));
  if (ic !== undefined) set('icon', icon(ic));
  if (cov !== undefined) set('cover', cover(cov));
  if (pos !== undefined) { const p = coverPos(pos); set('coverPos', p && JSON.stringify(p), '::jsonb'); }
  let body = null;
  if (doc !== undefined) {
    body = checkDoc(doc);
    if (baseVersion !== undefined && Number(baseVersion) !== r.version) {
      throw new PlanError(409, `${r.updatedBy || 'Someone'} changed this page while you were editing it`, { page: { ...pageView(r), doc: json(r.doc) } });
    }
    set('doc', JSON.stringify(body), '::jsonb');
  }
  if (!sets.length) return { ...pageView(r), saved: false };
  await keepPage(r, user, body && lossIn(json(r.doc), body), prisma);
  vals.push(user?.name || null, id);
  const [out] = await prisma.$queryRawUnsafe(`UPDATE "PlanPage" SET ${sets.join(', ')}, version = version + 1, "updatedBy" = $${vals.length - 1}, "updatedAt" = now()
    WHERE id = $${vals.length} RETURNING *`, ...vals);
  if (body) await saveLinks(id, prisma);
  return { ...pageView(out), saved: true };
}

// ── earlier versions (history.js) ──

const keyed = v => (typeof v === 'string' ? v : JSON.stringify(v ?? null));
/** The blocks with something in them, by id. */
function filledBlocks(doc) {
  const out = new Set();
  const walk = list => {
    for (const b of Array.isArray(list) ? list : []) {
      if (b?.props?.url || (Array.isArray(b?.content) ? b.content.some(c => c?.type !== 'text' || c.text?.trim()) : b?.content)) out.add(b.id || keyed(b));
      walk(b?.children);
    }
  };
  walk(doc);
  return out;
}

/** What a save takes off a page, when it is a lot: a note for its history, else null. */
function lossIn(before, after) {
  const was = filledBlocks(before), now = filledBlocks(after);
  return H.bigLoss([...was].filter(id => !now.has(id)).length, was.size, 'block');
}

/** A page as it is, for its history; null when there is nothing on it yet. A database's has its rows' values too: deleting a property clears them. */
async function pageState(r, prisma) {
  const s = { title: r.title, icon: r.icon || null, cover: r.cover || null, coverPos: json(r.coverPos) || null, doc: json(r.doc) || [] };
  if (r.kind === 'database') {
    s.schema = json(r.schema) || defaultSchema();
    s.rows = Object.fromEntries((await prisma.$queryRawUnsafe(`SELECT id, props FROM "PlanPage" WHERE "parentId" = $1`, r.id)).map(x => [x.id, json(x.props) || {}]));
    return s;
  }
  s.props = json(r.props) || {};
  return s.title || filledBlocks(s.doc).size || Object.keys(s.props).length ? s : null;
}

const keepPage = (r, user, note, prisma, must = false) =>
  H.keep(prisma, 'page', r.id, { state: () => pageState(r, prisma), leftBy: r.updatedBy || null, changedBy: user?.name || null, note, must });

/** A page's earlier versions, newest first, and who left it as it is now. */
async function pageVersions(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  const role = await need(user, r.spaceId, 'viewer', prisma);
  return { canRestore: RANK[role] >= RANK.editor, current: { by: r.updatedBy || r.createdBy || null, at: r.updatedAt }, versions: await H.list(prisma, 'page', r.id) };
}

/** One of them, with what was on it. */
async function pageVersion(user, id, versionId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'viewer', prisma);
  const v = await H.get(prisma, 'page', r.id, versionId);
  if (!v) throw new PlanError(404, 'That version is no longer kept');
  const { rows: values, ...state } = v.state;
  return { ...v, state: { ...state, ...(values ? { rowCount: Object.keys(values).length } : {}) } };
}

/**
 * A page goes back to an earlier version: its title, icon, cover and body, a row's values, a
 * database's properties and views. As it is now is kept first, so this can be undone the same way.
 */
async function restoreVersion(user, id, versionId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  const v = await H.get(prisma, 'page', r.id, versionId);
  if (!v) throw new PlanError(404, 'That version is no longer kept');
  const s = v.state;
  await keepPage(r, user, 'put an older version back', prisma, true);
  if (r.kind === 'database' && s.schema) await restoreSchema(user, r, s, prisma);
  const db = s.props ? await databaseOf(r, prisma) : null;
  const props = db ? await stillFits(json(db.schema) || defaultSchema(), s.props, prisma) : json(r.props) || {};
  await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET title = $1, icon = $2, cover = $3, "coverPos" = $4::jsonb, doc = $5::jsonb, props = $6::jsonb,
    version = version + 1, "updatedBy" = $7, "updatedAt" = now() WHERE id = $8`, s.title, s.icon, s.cover, s.coverPos ? JSON.stringify(s.coverPos) : null,
  JSON.stringify(s.doc), JSON.stringify(props), user?.name || null, r.id);
  await saveLinks(r.id, prisma);
  return page(user, r.id, prisma);
}

/** A row's earlier values that its database still has a place for: a property or choice deleted since is left out. */
async function stillFits(schema, values, prisma) {
  const out = {};
  for (const [key, v] of Object.entries(values)) {
    const prop = (schema.properties || []).find(p => p.id === key);
    const value = prop?.type === 'multi_select' && Array.isArray(v) ? v.filter(x => prop.options.some(o => o.id === x)) : v;
    try { const ok = await checkProps(schema, { [key]: value }, prisma); if (ok[key] != null) out[key] = ok[key]; } catch { /* no longer fits */ }
  }
  return out;
}

/**
 * A database's earlier properties and views. The values cleared with a property or a choice deleted
 * since come back; every other value stays as it is now.
 */
async function restoreSchema(user, r, s, prisma) {
  const before = json(r.schema) || defaultSchema();
  const { schema } = await updateSchema(user, r.id, s.schema, prisma, { keep: false });
  const now = await prisma.$queryRawUnsafe(`SELECT id, props FROM "PlanPage" WHERE "parentId" = $1`, r.id);
  for (const row of now) {
    const had = s.rows?.[row.id], has = json(row.props) || {};
    if (!had) continue;
    const back = {};
    for (const p of schema.properties) {
      const old = had[p.id], was = before.properties.find(x => x.id === p.id);
      if (old == null) continue;
      if (!was || !keepsValues(was.type, p.type)) { back[p.id] = old; continue; }
      const lost = x => (p.options || []).some(o => o.id === x) && !(was.options || []).some(o => o.id === x);
      if (p.type === 'multi_select') {
        const add = (Array.isArray(old) ? old : []).filter(x => lost(x) && !(has[p.id] || []).includes(x));
        if (add.length) back[p.id] = [...(has[p.id] || []), ...add];
      } else if (p.options && has[p.id] == null && lost(old)) back[p.id] = old;
    }
    if (!Object.keys(back).length) continue;
    await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET props = props || $1::jsonb WHERE id = $2`, JSON.stringify(back), row.id);
    await saveLinks(row.id, prisma);
  }
}

/** What new properties and views take off a database: a note for its history, else null. */
function schemaLoss(before, next) {
  const quote = list => list.map(x => `\u201c${x.name}\u201d`).join(', ').slice(0, 200);
  const find = p => next.properties.find(x => x.id === p.id);
  const gone = before.properties.filter(p => !find(p));
  if (gone.length) return `deleted the ${gone.length > 1 ? 'properties' : 'property'} ${quote(gone)}`;
  const retyped = before.properties.filter(p => !keepsValues(p.type, find(p).type));
  if (retyped.length) return `changed the type of ${quote(retyped)}`;
  const fewer = before.properties.filter(p => (p.options || []).some(o => !(find(p).options || []).some(x => x.id === o.id)));
  if (fewer.length) return `deleted choices from ${quote(fewer)}`;
  const views = before.views.filter(v => !next.views.some(x => x.id === v.id));
  return views.length ? `deleted the ${views.length > 1 ? 'views' : 'view'} ${quote(views)}` : null;
}

/**
 * A copy of a page (or a database's row, with its values) right after the one it was made from:
 * its icon, body and cover too. The pages under it are not copied, and neither are databases.
 * Uploaded files are shared with the original, not stored twice (sweepFiles keeps them for both).
 */
async function duplicatePage(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  if (r.kind === 'database') throw new PlanError(400, 'A whole database can\'t be duplicated, only its rows');
  const tail = ' (copy)';
  const title = r.title ? `${[...r.title].slice(0, LIMITS.title - tail.length).join('').slice(0, LIMITS.title - tail.length)}${tail}` : '';
  const [{ next }] = await prisma.$queryRawUnsafe(`SELECT min(sort) AS next FROM "PlanPage"
    WHERE "spaceId" = $1 AND "parentId" IS NOT DISTINCT FROM $2 AND "archivedAt" IS NULL AND sort > $3::double precision`, r.spaceId, r.parentId, r.sort);
  const sort = next == null ? Number(r.sort) + 1 : (Number(r.sort) + Number(next)) / 2;
  const copy = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "PlanPage" (id, "spaceId", "parentId", kind, title, icon, cover, "coverPos", doc, props, sort, "createdBy", "updatedBy")
    SELECT $1, "spaceId", "parentId", kind, $2, icon, cover, "coverPos", doc, props, $3::double precision, $4, $4 FROM "PlanPage" WHERE id = $5`, copy, title, sort, user?.name || null, r.id);
  await saveLinks(copy, prisma);
  return page(user, copy, prisma);
}

/** Moved under another page of the same teamspace (or to the top), placed by sort. */
/**
 * Somewhere else in the tree: under parentId (or at the top), at sort. With spaceId, into another
 * teamspace, taking every page under it along (its sub-pages, a database's rows, and the ones in
 * the trash too, so they come back to the same place). Needs edit rights in both teamspaces.
 */
async function movePage(user, id, { parentId = null, sort, spaceId } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  const to = spaceId ? String(spaceId) : r.spaceId;
  const across = to !== r.spaceId;
  if (across) await need(user, to, 'editor', prisma);
  if (parentId) {
    const parent = await pageRow(parentId, prisma);
    if (parent.spaceId !== to) throw new PlanError(400, across ? 'That page is not in the teamspace it is moving to' : 'Pages move within their teamspace');
    if (parent.kind === 'database' && r.kind === 'database') throw new PlanError(400, 'A database can\'t be a row of another database');
    for (let cur = parent; cur; cur = cur.parentId ? (await prisma.$queryRawUnsafe(`SELECT id, "parentId" FROM "PlanPage" WHERE id = $1`, cur.parentId))[0] : null) {
      if (cur.id === r.id) throw new PlanError(400, 'A page can\'t go inside itself');
    }
  }
  let s = Number(sort);
  if (!Number.isFinite(s)) {
    const [{ next }] = await prisma.$queryRawUnsafe(`SELECT COALESCE(max(sort), 0) + 1 AS next FROM "PlanPage" WHERE "spaceId" = $1 AND "parentId" IS NOT DISTINCT FROM $2`, to, parentId);
    s = Number(next);
  }
  if (across) {
    const ids = await subtree(id, prisma);
    await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET "spaceId" = $1 WHERE id = ANY($2::text[])`, to, ids);
  }
  await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET "parentId" = $1, sort = $2, "updatedAt" = now() WHERE id = $3`, parentId, s, id);
  const out = pageView(await pageRow(id, prisma));
  return across ? { ...out, fromSpaceId: r.spaceId, fromParentId: r.parentId || null } : out;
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
  return { spaceId: r.spaceId, parentId: r.parentId || null, ids };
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

// ── databases ──

const KINDS = ['page', 'database'];
const PROP_TYPES = ['text', 'number', 'select', 'multi_select', 'status', 'checkbox', 'date', 'url', 'person', 'files', 'card'];
// A Status property's choices each sit in one of three groups, in this order.
const STATUS_GROUPS = ['todo', 'doing', 'done'];
const defaultStatusOptions = () => [
  { id: 'todo', name: 'Not started', color: 'slate', group: 'todo' },
  { id: 'doing', name: 'In progress', color: 'amber', group: 'doing' },
  { id: 'done', name: 'Done', color: 'green', group: 'done' },
];
// Select and Status both hold one choice's id, so switching between them keeps the values.
const SAME_VALUES = [['select', 'status']];
const keepsValues = (a, b) => a === b || SAME_VALUES.some(pair => pair.includes(a) && pair.includes(b));
// Properties a board can be grouped by.
const GROUPS_BY = ['select', 'status'];
const VIEW_TYPES = ['table', 'board', 'gallery'];
const VIEW_NAMES = { table: 'Table', board: 'Board', gallery: 'Gallery' };
const DB_LIMITS = { props: 50, options: 100, views: 20, text: 2000, multi: 50, files: 20, fileName: 200, upload: 25 * 1024 * 1024 };
const KEY = /^[A-Za-z0-9_-]{1,40}$/;
// What a view's filter can ask of each type of property ('title' is the row's name). The page does the
// filtering (dashboard: next/src/pages/planning/filters.ts); here they are only kept tidy.
const BLANK = ['empty', 'filled'];
const WORDS = ['has', 'lacks', 'is', 'not', ...BLANK];
const PICKS = ['any', 'none', ...BLANK];
const FILTER_OPS = {
  title: WORDS, text: WORDS, url: WORDS, card: ['has', 'lacks', ...BLANK], files: BLANK, checkbox: ['yes', 'no'],
  number: ['is', 'not', 'gt', 'gte', 'lt', 'lte', ...BLANK], date: ['is', 'before', 'after', ...BLANK],
  select: PICKS, status: PICKS, multi_select: PICKS, person: PICKS,
};
const MAX_FILTERS = 20;

/** A view's filters: those on a deleted property, or that no longer suit its type, are dropped, and so are deleted choices. */
function checkFilters(raw, byId) {
  const out = [];
  for (const f of Array.isArray(raw) ? raw.slice(0, MAX_FILTERS) : []) {
    const prop = f?.prop === 'title' ? { type: 'title' } : byId.get(f?.prop);
    if (!prop || !FILTER_OPS[prop.type].includes(f.op)) continue;
    let value = null;
    if (f.op === 'any' || f.op === 'none') {
      value = [...new Set(Array.isArray(f.value) ? f.value : [])].filter(v => typeof v === 'string' && v.length <= 100).slice(0, DB_LIMITS.options);
      if (prop.options) value = value.filter(v => prop.options.some(o => o.id === v));
    } else if (!BLANK.includes(f.op) && prop.type !== 'checkbox') {
      if (prop.type === 'number') value = typeof f.value === 'number' && Number.isFinite(f.value) ? f.value : null;
      else if (prop.type === 'date') value = typeof f.value === 'string' && DATE.test(f.value) ? f.value : null;
      else value = typeof f.value === 'string' ? f.value.slice(0, 200) : null;
    }
    out.push({ prop: f.prop, op: f.op, value });
  }
  return out;
}

/** A new database's Status property, table and board; start: 'gallery' puts a gallery first (the /gallery command). */
function defaultSchema(start) {
  const gallery = start === 'gallery' ? [{ id: 'gallery', name: 'Gallery', type: 'gallery', groupBy: null, sort: null, hidden: [], cover: 'content' }] : [];
  return {
    titleName: 'Name',
    properties: [{ id: 'status', name: 'Status', type: 'status', options: defaultStatusOptions() }],
    views: [
      ...gallery,
      { id: 'table', name: 'Table', type: 'table', groupBy: null, sort: null, hidden: [] },
      { id: 'board', name: 'Board', type: 'board', groupBy: 'status', sort: null, hidden: [] },
    ],
  };
}

/** A database's properties and views, checked and tidied. */
function checkSchema(raw) {
  if (!raw || typeof raw !== 'object') throw new PlanError(400, 'schema must be an object');
  const titleName = text(raw.titleName ?? 'Name', LIMITS.name, 'title column\'s name') || 'Name';
  const list = Array.isArray(raw.properties) ? raw.properties : [];
  if (list.length > DB_LIMITS.props) throw new PlanError(400, `A database has ${DB_LIMITS.props} properties at most`);
  const seen = new Set();
  const properties = list.map(p => {
    if (!p || !KEY.test(String(p.id || ''))) throw new PlanError(400, 'Each property needs an id');
    if (seen.has(p.id)) throw new PlanError(400, 'Two properties have the same id');
    seen.add(p.id);
    const name = text(p.name, LIMITS.name, 'property name');
    if (!name) throw new PlanError(400, 'Give each property a name');
    if (!PROP_TYPES.includes(p.type)) throw new PlanError(400, `A property's type must be one of: ${PROP_TYPES.join(', ')}`);
    const out = { id: p.id, name, type: p.type };
    if (p.type === 'select' || p.type === 'multi_select' || p.type === 'status') {
      let opts = Array.isArray(p.options) ? p.options : [];
      if (p.type === 'status' && !opts.length) opts = defaultStatusOptions();
      if (opts.length > DB_LIMITS.options) throw new PlanError(400, `A property has ${DB_LIMITS.options} options at most`);
      const ids = new Set();
      out.options = opts.map(o => {
        if (!o || !KEY.test(String(o.id || '')) || ids.has(o.id)) throw new PlanError(400, 'Each option needs its own id');
        ids.add(o.id);
        const on = text(o.name, LIMITS.name, 'option name');
        if (!on) throw new PlanError(400, 'Give each option a name');
        const opt = { id: o.id, name: on, color: OPTION_COLORS.includes(o.color) ? o.color : 'slate' };
        if (p.type === 'status') opt.group = STATUS_GROUPS.includes(o.group) ? o.group : 'todo';
        return opt;
      });
      // A status's choices are kept in their groups' order: to do, then in progress, then done.
      if (p.type === 'status') out.options.sort((a, b) => STATUS_GROUPS.indexOf(a.group) - STATUS_GROUPS.indexOf(b.group));
    }
    return out;
  });
  const byId = new Map(properties.map(p => [p.id, p]));
  const rawViews = Array.isArray(raw.views) && raw.views.length ? raw.views : defaultSchema().views;
  if (rawViews.length > DB_LIMITS.views) throw new PlanError(400, `A database has ${DB_LIMITS.views} views at most`);
  const vseen = new Set();
  const views = rawViews.map(v => {
    if (!v || !KEY.test(String(v.id || '')) || vseen.has(v.id)) throw new PlanError(400, 'Each view needs its own id');
    vseen.add(v.id);
    if (!VIEW_TYPES.includes(v.type)) throw new PlanError(400, 'A view is a table, a board or a gallery');
    const groupBy = GROUPS_BY.includes(byId.get(v.groupBy)?.type) ? v.groupBy : null;
    const filters = checkFilters(v.filters, byId);
    const sortProp = v.sort?.prop === 'title' || byId.has(v.sort?.prop) ? v.sort.prop : null;
    return {
      id: v.id, name: text(v.name, LIMITS.name, 'view name') || VIEW_NAMES[v.type], type: v.type,
      groupBy, sort: sortProp ? { prop: sortProp, dir: v.sort.dir === 'desc' ? 'desc' : 'asc' } : null,
      hidden: (Array.isArray(v.hidden) ? v.hidden : []).filter(h => byId.has(h)),
      ...(filters.length ? { filters } : {}),
      // A gallery card's top: a peek at the row's page (its first image, else its first lines), or nothing.
      // It can also be a Files & media property: the first picture in it.
      ...(v.type === 'gallery' ? { cover: v.cover === 'none' ? 'none' : byId.get(v.cover)?.type === 'files' ? v.cover : 'content' } : {}),
    };
  });
  return { titleName, properties, views };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CARD = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,9}$/;

/** A row's values, checked against its database's properties. null clears a value. */
async function checkProps(schema, raw, prisma) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlanError(400, 'props must be an object');
  const byId = new Map((schema.properties || []).map(p => [p.id, p]));
  const out = {};
  for (const [key, v] of Object.entries(raw)) {
    const prop = byId.get(key);
    if (!prop) throw new PlanError(400, 'That property is not in this database (it may have just been deleted)');
    if (v === null || v === '' || (Array.isArray(v) && !v.length)) { out[key] = null; continue; }
    const bad = what => new PlanError(400, `${prop.name}: ${what}`);
    switch (prop.type) {
      case 'text': case 'url': {
        if (typeof v !== 'string') throw bad('needs text');
        if (v.length > DB_LIMITS.text) throw bad(`keep it under ${DB_LIMITS.text} characters`);
        out[key] = prop.type === 'url' ? v.trim() : v;
        break;
      }
      case 'number': {
        const n = typeof v === 'number' ? v : Number(String(v).trim());
        if (!Number.isFinite(n)) throw bad('needs a number');
        out[key] = n;
        break;
      }
      case 'checkbox': out[key] = v === true || v === 'true'; break;
      case 'date': {
        if (typeof v !== 'string' || !DATE.test(v) || Number.isNaN(Date.parse(v))) throw bad('needs a date like 2026-12-31');
        out[key] = v;
        break;
      }
      case 'select': case 'status': {
        if (!(prop.options || []).some(o => o.id === v)) throw bad('that option is not one of its choices');
        out[key] = v;
        break;
      }
      case 'multi_select': {
        const list = [...new Set(Array.isArray(v) ? v : [v])];
        if (list.length > DB_LIMITS.multi) throw bad(`${DB_LIMITS.multi} choices at most`);
        if (!list.every(x => (prop.options || []).some(o => o.id === x))) throw bad('one of those is not one of its choices');
        out[key] = list;
        break;
      }
      case 'person': {
        const [u] = await prisma.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = $1`, String(v));
        if (!u) throw bad('no such person');
        out[key] = u.id;
        break;
      }
      case 'files': {
        const list = Array.isArray(v) ? v : [v];
        if (list.length > DB_LIMITS.files) throw bad(`${DB_LIMITS.files} files at most`);
        out[key] = list.map(x => {
          const url = typeof x === 'string' ? x.trim() : typeof x?.url === 'string' ? x.url.trim() : '';
          if (!/^https?:\/\/\S+$/i.test(url) || url.length > 2000) throw bad('each file needs a web address (https://…)');
          const name = String((typeof x === 'object' && x?.name) || decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || '') || 'File').trim().slice(0, DB_LIMITS.fileName) || 'File';
          const file = { url, name };
          if (typeof x?.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(x.type)) file.type = x.type.slice(0, 100);
          if (Number.isFinite(x?.size) && x.size >= 0) file.size = Math.round(x.size);
          return file;
        });
        break;
      }
      case 'card': {
        if (typeof v !== 'string' || !CARD.test(v.trim())) throw bad('needs an Assets card like ASS-12');
        out[key] = v.trim().toUpperCase();
        break;
      }
      default: throw bad('unknown type');
    }
  }
  return out;
}

/** The Assets cards a row's Card properties point at. */
function cardRefsIn(props, schema) {
  const out = new Set();
  for (const p of schema?.properties || []) if (p.type === 'card' && typeof props?.[p.id] === 'string') out.add(props[p.id].toUpperCase());
  return [...out];
}

async function databaseRow(id, prisma) {
  const r = await pageRow(id, prisma);
  if (r.kind !== 'database') throw new PlanError(400, 'That page is not a database');
  return r;
}

const PEEK = { lines: 8, chars: 140 };
const PEEK_TYPES = new Set(['paragraph', 'heading', 'bulletListItem', 'numberedListItem', 'checkListItem', 'quote', 'codeBlock']);

/**
 * What a gallery card shows of a row's page: the picture chosen for it (cover) while it is still
 * on the page, else the first image's address, else its first few lines (type, words, ticked)
 * so the card can draw a small copy of the page. null when empty.
 */
function peekOf(doc, chosen = null) {
  if (!Array.isArray(doc)) return null;
  const lines = [];
  let image = null;
  const walk = (blocks, depth) => {
    for (const b of blocks || []) {
      if (image && (!chosen || image === chosen)) return;
      if (b?.type === 'image' && typeof b.props?.url === 'string' && /^https?:\/\//i.test(b.props.url)) {
        if (!image || b.props.url === chosen) image = b.props.url.slice(0, 2000);
      }
      if (lines.length < PEEK.lines && PEEK_TYPES.has(b?.type)) {
        const words = (Array.isArray(b.content) ? b.content : []).map(c => (typeof c?.text === 'string' ? c.text : c?.props?.title || c?.props?.name || '')).join('').trim();
        if (words || b.type === 'checkListItem') {
          lines.push({ type: b.type, text: words.slice(0, PEEK.chars), ...(b.type === 'checkListItem' ? { checked: !!b.props?.checked } : {}), ...(b.type === 'heading' ? { level: Number(b.props?.level) || 1 } : {}), ...(depth ? { depth: Math.min(depth, 3) } : {}) });
        }
      }
      if (Array.isArray(b?.children) && b.children.length) walk(b.children, depth + 1);
    }
  };
  walk(doc, 0);
  if (image) return { image };
  return lines.length ? { lines } : null;
}

/** A database's rows with their values, and the Assets cards they point at as they are now. */
async function rows(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const d = await databaseRow(id, prisma);
  const role = await need(user, d.spaceId, 'viewer', prisma);
  const schema = json(d.schema) || defaultSchema();
  const list = await prisma.$queryRawUnsafe(`SELECT id, "spaceId", "parentId", kind, title, icon, cover, "coverPos", sort, version, props, doc, "createdBy", "updatedBy", "createdAt", "updatedAt"
    FROM "PlanPage" WHERE "parentId" = $1 AND "archivedAt" IS NULL ORDER BY sort, "createdAt" LIMIT 2000`, d.id);
  const out = list.map(r => ({ ...pageView(r), props: json(r.props) || {}, peek: peekOf(json(r.doc), r.cover) }));
  const refs = [...new Set(out.flatMap(r => cardRefsIn(r.props, schema)))];
  return { role, schema, rows: out, cards: refs.length ? await cards(user, refs, prisma) : [] };
}

/**
 * A database's properties and views, sent whole. A property that is deleted, or whose type
 * changes, has its values cleared from every row: they would no longer mean anything. So does a
 * choice that is deleted, or the rows holding it could not be changed again.
 */
async function updateSchema(user, id, raw, prisma = getPrisma(), { keep = true } = {}) {
  await ensureSchema(prisma);
  const d = await databaseRow(id, prisma);
  await need(user, d.spaceId, 'editor', prisma);
  const before = json(d.schema) || defaultSchema();
  const next = checkSchema(raw);
  if (keep) await keepPage(d, user, schemaLoss(before, next), prisma);
  const nextById = new Map(next.properties.map(p => [p.id, p]));
  const dropped = before.properties.filter(p => !nextById.has(p.id) || !keepsValues(p.type, nextById.get(p.id).type)).map(p => p.id);
  await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET schema = $1::jsonb, "updatedBy" = $2, "updatedAt" = now() WHERE id = $3`, JSON.stringify(next), user?.name || null, d.id);
  if (dropped.length) {
    await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET props = props - $1::text[] WHERE "parentId" = $2`, dropped, d.id);
    if (before.properties.some(p => p.type === 'card' && dropped.includes(p.id))) {
      const list = await prisma.$queryRawUnsafe(`SELECT id FROM "PlanPage" WHERE "parentId" = $1`, d.id);
      for (const r of list) await saveLinks(r.id, prisma);
    }
  }
  for (const p of next.properties) {
    const was = before.properties.find(x => x.id === p.id);
    const ids = (p.options || []).map(o => o.id);
    if (!was?.options || dropped.includes(p.id) || was.options.every(o => ids.includes(o.id))) continue;
    if (p.type === 'multi_select') {
      await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET props = jsonb_set(props, ARRAY[$1::text],
          (SELECT COALESCE(jsonb_agg(e ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(props -> $1::text) WITH ORDINALITY AS t(e, n) WHERE (e #>> '{}') = ANY($2::text[])))
        WHERE "parentId" = $3 AND jsonb_typeof(props -> $1::text) = 'array'`, p.id, ids, d.id);
      await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET props = props - $1::text WHERE "parentId" = $2 AND props -> $1::text = '[]'::jsonb`, p.id, d.id);
    } else {
      await prisma.$executeRawUnsafe(`UPDATE "PlanPage" SET props = props - $1::text WHERE "parentId" = $2 AND (props ->> $1::text) IS NOT NULL AND NOT ((props ->> $1::text) = ANY($3::text[]))`, p.id, d.id, ids);
    }
  }
  return { id: d.id, spaceId: d.spaceId, schema: next };
}

/** Some of a row's values; the others are left as they are. */
async function setProps(user, id, raw, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  const db = await databaseOf(r, prisma);
  if (!db) throw new PlanError(400, 'Only a database\'s rows have properties');
  const values = await checkProps(json(db.schema) || defaultSchema(), raw, prisma);
  const keep = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
  const clear = Object.keys(values).filter(k => values[k] === null);
  await keepPage(r, user, null, prisma);
  const [out] = await prisma.$queryRawUnsafe(`UPDATE "PlanPage" SET props = (props || $1::jsonb) - $2::text[], "updatedBy" = $3, "updatedAt" = now()
    WHERE id = $4 RETURNING *`, JSON.stringify(keep), clear, user?.name || null, id);
  await saveLinks(id, prisma);
  return { ...pageView(out), props: json(out.props) || {} };
}

/**
 * A file for one of a row's Files & media properties, or a picture put in a page's body, kept in the
 * bucket (see bucket.js) under the teamspace and page. Gives back { url, name, type, size }.
 */
async function uploadFile(user, id, { data, name, type }, prisma = getPrisma(), store = require('./bucket')) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  if (r.kind === 'database') throw new PlanError(400, 'Files go on a page, or on one of a database\'s rows');
  if (!Buffer.isBuffer(data) || !data.length) throw new PlanError(400, 'That file is empty');
  if (data.length > DB_LIMITS.upload) throw new PlanError(413, `Files can be up to ${DB_LIMITS.upload / 1024 / 1024} MB`);
  if (!store.isConfigured()) throw new PlanError(503, 'File storage is not set up on the server');
  const clean = String(name || 'file').normalize('NFKC').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, DB_LIMITS.fileName) || 'file';
  const safe = clean.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(-80) || 'file';
  let mime = /^[\w.+-]+\/[\w.+-]+$/.test(String(type || '')) ? String(type).toLowerCase() : 'application/octet-stream';
  // Never served as a web page from the bucket.
  if (/html|xml|javascript/.test(mime) && mime !== 'image/svg+xml') mime = 'text/plain';
  const key = `planning/${r.spaceId}/${r.id}/${newId().slice(0, 12)}-${safe}`;
  const url = await store.uploadBuffer(data, key, mime);
  if (!url) throw new PlanError(502, 'The file could not be stored. Try again.');
  return { url, name: clean, type: mime, size: data.length };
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

/** A page's links: the mentions in its body, and the cards in its Card properties when it is a row. */
async function saveLinks(pageId, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT p.doc, p.props, d.schema FROM "PlanPage" p
    LEFT JOIN "PlanPage" d ON d.id = p."parentId" AND d.kind = 'database' WHERE p.id = $1`, pageId);
  if (!r) return;
  const found = linksIn(json(r.doc));
  if (r.schema) for (const ref of cardRefsIn(json(r.props) || {}, json(r.schema))) found.push(['card', ref]);
  await prisma.$executeRawUnsafe(`DELETE FROM "PlanLink" WHERE "pageId" = $1`, pageId);
  for (const [kind, targetId] of found) {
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

/** Whether you can open Whiteboard, as its routes have it: planners, admins, and its box ticked. */
async function seesBoards(user, prisma) {
  if (isSiteAdmin(user) || user?.role === 'planner') return true;
  try {
    const [u] = await prisma.$queryRawUnsafe(`SELECT "pageAccess" FROM "User" WHERE id = $1`, String(user?.id || ''));
    return (u?.pageAccess || []).includes('whiteboard');
  } catch { return false; }
}

/** Whiteboards by name for the @ menu, the last changed first. "@whiteboard" lists them all, "@whiteboard map" those named map. */
async function searchBoards(user, words, prisma) {
  if (!(await seesBoards(user, prisma))) return [];
  await require('./whiteboards').ensureSchema(prisma);
  const rest = /^(white)?boards?$/.test(words[0] || '') ? words.slice(1) : null;
  const args = [];
  const named = list => list.map(w => { args.push(w); return `position($${args.length} in lower(name)) > 0`; }).join(' AND ') || 'true';
  const where = rest ? `(${named(words)}) OR (${named(rest)})` : named(words);
  return prisma.$queryRawUnsafe(`SELECT id, name FROM "Whiteboard" WHERE NOT archived AND (${where}) ORDER BY "updatedAt" DESC LIMIT 8`, ...args);
}

/**
 * The whiteboards a page mentions, with their names now. A deleted one is left out; canOpen says
 * whether you can open Whiteboard at all, so "not here" isn't taken for "deleted" when you can't.
 */
async function boards(user, ids, prisma = getPrisma()) {
  if (!(await seesBoards(user, prisma))) return { canOpen: false, boards: [] };
  const list = [...new Set((ids || []).map(String))].slice(0, 100);
  if (!list.length) return { canOpen: true, boards: [] };
  await require('./whiteboards').ensureSchema(prisma);
  return { canOpen: true, boards: await prisma.$queryRawUnsafe(`SELECT id, name FROM "Whiteboard" WHERE id = ANY($1::text[]) AND NOT archived`, list) };
}

/** For the @ menu: pages from your teamspaces, and Assets cards and whiteboards when you can see those. */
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
  return { pages: pageRows.map(r => ({ id: r.id, title: r.title, icon: r.icon || null, spaceId: r.spaceId, spaceName: r.spaceName })), cards, boards: await searchBoards(user, words, prisma) };
}

/** The cards a page's body mentions, by ref, with their names and status now. */
async function cards(user, refs, prisma = getPrisma()) {
  const list = [...new Set((refs || []).map(r => String(r).toUpperCase()))].slice(0, 100);
  if (!list.length || !(await seesCards(user, prisma))) return [];
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT c.identifier, c.name, c.kind, c.rarity,
        (SELECT count(*)::int FROM "BoardCardTask" t WHERE t."cardId" = c.id) AS tasks,
        (SELECT count(*)::int FROM "BoardCardTask" t WHERE t."cardId" = c.id AND t.status IN ('done', 'imported')) AS done
      FROM "BoardCard" c WHERE upper(c.identifier) = ANY($1::text[]) AND NOT c.archived`, list);
    return rows.map(r => ({ ref: r.identifier, name: r.name, kind: r.kind, rarity: r.rarity || null, tasks: r.tasks, done: r.done }));
  } catch { return []; }
}

// Uploaded files nothing uses any more: their page is gone, or the file was taken off it (and it's
// over a day old, so one just uploaded and not saved yet stays). Run by the daily cleanup (storage.js).
async function sweepFiles(prisma = getPrisma(), now = new Date(), store = require('./bucket')) {
  if (!store.isConfigured()) return { removed: 0, bytes: 0 };
  await ensureSchema(prisma);
  const files = await store.list('planning/');
  const rowIds = [...new Set(files.map(f => f.key.split('/')[2]).filter(Boolean))];
  const rows = new Map();
  for (let i = 0; i < rowIds.length; i += 500) {
    const part = rowIds.slice(i, i + 500);
    for (const r of await prisma.$queryRawUnsafe(`SELECT id, props::text AS props FROM "PlanPage" WHERE id = ANY($1::text[])`, part)) rows.set(r.id, r.props);
  }
  // By a file's key, not its whole address, so a change of address never makes every file look unused.
  // A duplicated row points at the files of the one it was copied from: those stay while either has them.
  // A picture in a page's body counts wherever it was pasted; only the addresses are read, as bodies can be long.
  const used = [
    ...(await prisma.$queryRawUnsafe(`SELECT props::text AS props FROM "PlanPage" WHERE props::text LIKE '%/planning/%'`)).map(r => r.props),
    ...(await prisma.$queryRawUnsafe(`SELECT DISTINCT m[1] AS key FROM "PlanPage" p, regexp_matches(p.doc::text, '/(planning/[^"?#\\\\[:space:]]+)', 'g') m WHERE p.doc::text LIKE '%/planning/%'`)).map(r => r.key),
    // And the ones an earlier version shows, so putting it back brings its pictures too.
    ...(await H.filesKept(prisma)),
  ].join('\n');
  const old = files.filter(f => {
    if (used.includes(f.key.split('/').map(encodeURIComponent).join('/'))) return false;
    const props = rows.get(f.key.split('/')[2]);
    if (props == null) return true;
    return !(f.at && now - f.at < 86400000);
  });
  await store.remove(old.map(f => f.key));
  return { removed: old.length, bytes: old.reduce((n, f) => n + f.size, 0) };
}

// ── shared links ──

const shareView = r => (r ? { token: r.token, createdBy: r.createdBy || null, createdAt: r.createdAt } : null);
async function activeShare(pageId, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "PlanShare" WHERE "pageId" = $1 AND "revokedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 1`, pageId);
  return r || null;
}

/** The page's public link, if it has one (anyone who can read the page can see it). */
async function shareOf(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'viewer', prisma);
  return { share: shareView(await activeShare(r.id, prisma)) };
}

/** Turns the public link on (its editors); one that's already on is given back as it is. */
async function share(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  if (r.kind === 'database') throw new PlanError(400, 'A database can\'t be shared yet. Share one of its rows, or a page.');
  const had = await activeShare(r.id, prisma);
  if (had) return { share: shareView(had) };
  const token = require('crypto').randomBytes(24).toString('base64url');
  await prisma.$executeRawUnsafe(`INSERT INTO "PlanShare" (token, "pageId", "createdBy") VALUES ($1, $2, $3)`, token, r.id, user?.name || user?.email || null);
  return { share: shareView(await activeShare(r.id, prisma)) };
}

/** Turns the public link off: it stops working straight away. */
async function unshare(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await pageRow(id, prisma);
  await need(user, r.spaceId, 'editor', prisma);
  await prisma.$executeRawUnsafe(`UPDATE "PlanShare" SET "revokedAt" = now(), "revokedBy" = $2 WHERE "pageId" = $1 AND "revokedAt" IS NULL`, r.id, user?.name || user?.email || null);
  return { share: null };
}

/**
 * A shared page as someone without a login sees it: its title, icon and body, and a row's values
 * in words. Nothing about the teamspace, the pages around it or who wrote it. Null once the link
 * is off, or the page or its teamspace is in the trash.
 */
async function shared(token, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (typeof token !== 'string' || !/^[\w-]{20,64}$/.test(token)) return null;
  const [s] = await prisma.$queryRawUnsafe(`SELECT "pageId" FROM "PlanShare" WHERE token = $1 AND "revokedAt" IS NULL`, token);
  if (!s) return null;
  const [r] = await prisma.$queryRawUnsafe(`SELECT p.* FROM "PlanPage" p JOIN "PlanSpace" sp ON sp.id = p."spaceId"
    WHERE p.id = $1 AND p."archivedAt" IS NULL AND NOT sp.archived`, s.pageId);
  if (!r || r.kind === 'database') return null;
  const out = { title: r.title, icon: r.icon || null, doc: json(r.doc), updatedAt: r.updatedAt, props: [] };
  const db = await databaseOf(r, prisma);
  if (db) {
    const values = json(r.props) || {};
    for (const prop of (json(db.schema) || defaultSchema()).properties || []) {
      let type = prop.type;
      let value = values[prop.id] ?? null;
      // People and cards are shown by name: the page can't look them up without a login.
      if (value != null && (type === 'person' || type === 'card')) {
        if (type === 'card') {
          let name = '';
          try {
            const [c] = await prisma.$queryRawUnsafe(`SELECT name FROM "BoardCard" WHERE upper(identifier) = upper($1)`, String(value));
            name = c?.name || '';
          } catch { /* no Assets board here */ }
          value = [String(value), name].filter(Boolean).join(' · ');
        } else {
          value = await inWords(prop, value, prisma);
        }
        type = 'text';
      }
      out.props.push({ id: prop.id, name: prop.name, type, value, ...(prop.options ? { options: prop.options } : {}) });
    }
  }
  return out;
}

module.exports = {
  shareOf, share, unshare, shared,
  peekOf, sweepFiles,
  PlanError, LIMITS, ROLES, COLORS, ensureSchema, roleIn, linksIn,
  spaces, createSpace, updateSpace, archiveSpace, deletedSpaces, restoreSpace,
  pageVersions, pageVersion, restoreVersion,
  members, setMember, removeMember, people,
  pages, page, createPage, updatePage, duplicatePage, movePage, archivePage, trash, restorePage,
  PROP_TYPES, STATUS_GROUPS, defaultSchema, checkSchema, rows, updateSchema, setProps, uploadFile,
  backlinks, search, cards, boards, trail, seesCards,
};
