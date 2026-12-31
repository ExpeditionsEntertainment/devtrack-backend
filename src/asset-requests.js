// asset-requests.js
// Asking for an asset from Planning, or for a picture on a whiteboard. A planner right-clicks words or a picture on a page (or types
// /asset request); it lands in the Asset requests tab of the Assets board, oldest first.
//
// A request keeps, as they were when it was sent:
//   title, details   what is needed
//   images           pictures of it ("BoardImage" rows with the request's id as issueId), or links to
//                    ones that couldn't be copied. Without any, the details have to say it all (noImage).
//   context          where it came from: the teamspace, every page above it with its properties when
//                    it's a database row (Rarity, Stage...), and the headings it sits under
//                    (from a whiteboard: the board, its picked elements and the section they are in)
// and points at the update and the Assets card it's for, worked out from the page and changeable
// before it's sent.
//
// Each has a type (Icon, Enemy, Model…) from a list everyone shares and anyone asking can add to.
// Whoever sent one can fix its name, details and type while it's still waiting.
//
// On the board a request is taken on (onto a task that's there, a new task on a card, or a new card,
// with its pictures and words copied over), or turned down with a reason; either can be undone.

const { getPrisma, newId } = require('./assets/db');
const { hasRole } = require('./middleware/roles');
const P = require('./planning');
const B = require('./board/board');

const LIMITS = { title: 80, details: 4000, least: 20, images: 4, reply: 500, typeName: 32, types: 100 };
const DEFAULT_TYPES = ['Icon', 'Enemy', 'Model'];
const IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

class AssetRequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await B.ensureSchema(prisma);
  await P.ensureSchema(prisma);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AssetRequest" (
    "id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "details" TEXT NOT NULL DEFAULT '', "noImage" BOOLEAN NOT NULL DEFAULT false,
    "links" JSONB NOT NULL DEFAULT '[]'::jsonb, "context" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "spaceId" TEXT, "pageId" TEXT, "blockId" TEXT, "updateId" TEXT, "cardRef" TEXT, "userId" TEXT, "userName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'new', "reply" TEXT, "resultRef" TEXT, "handledBy" TEXT, "handledAt" TIMESTAMP,
    "createdAt" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AssetRequest_status" ON "AssetRequest" ("status", "createdAt")`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AssetRequest_page" ON "AssetRequest" ("pageId")`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "AssetRequest" ADD COLUMN IF NOT EXISTS "assetType" TEXT`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "AssetRequest" ADD COLUMN IF NOT EXISTS "editedAt" TIMESTAMP`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "AssetRequest" ADD COLUMN IF NOT EXISTS "boardId" TEXT`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "AssetRequest_board" ON "AssetRequest" ("boardId")`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AssetType" (
    "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "createdBy" TEXT, "createdAt" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "AssetType_name" ON "AssetType" (lower(name))`);
  // The first three, once: a list that already has types is left as it is.
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AssetType"`);
  if (!n) for (const name of DEFAULT_TYPES) await prisma.$executeRawUnsafe(`INSERT INTO "AssetType" (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING`, newId(), name);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);

// ── working out what it's for ──

const words = s => String(s || '').toLowerCase().match(/[\p{L}\p{N}.]+/gu)?.map(w => w.replace(/^\.+|\.+$/g, '')).filter(Boolean) || [];
const plain = s => words(s).join(' ');

const blockText = b => (Array.isArray(b?.content) ? b.content : [])
  .map(c => c?.text ?? c?.props?.name ?? c?.props?.title ?? (Array.isArray(c?.content) ? c.content.map(x => x?.text || '').join('') : '')).join('').trim();

/**
 * The headings (and the toggles or list items) a block sits under, outermost first, and the block
 * itself. Found by its id; or, as a page not written in the editor has none saved, by its place: at
 * "2.0" is the first block inside the third. null when it isn't there.
 */
function sectionOf(doc, blockId, at) {
  const path = /^\d+(\.\d+)*$/.test(at || '') ? at : null;
  const walk = (list, above, where) => {
    let heads = [];
    for (const [i, b] of (Array.isArray(list) ? list : []).entries()) {
      const place = where + i;
      const level = b?.type === 'heading' ? Number(b.props?.level) || 1 : null;
      if (level) heads = heads.filter(h => h.level < level);
      const here = [...above, ...heads.map(h => h.text)];
      if (b?.id ? b.id === blockId : place === path) return { block: b, section: here.filter(Boolean) };
      const inside = walk(b?.children, [...here, blockText(b).slice(0, 120)], `${place}.`);
      if (inside) return inside;
      if (level) heads.push({ level, text: blockText(b).slice(0, 120) });
    }
    return null;
  };
  return blockId || path ? walk(doc, [], '') : null;
}

/** The game update a name means: the same words in any order ("Update 6.0 Winter", "Winter Update [6.0]"), or the same version number. */
function updateNamed(name, updates) {
  const mine = words(name);
  if (!mine.length) return null;
  const key = list => [...new Set(list)].sort().join(' ');
  const same = updates.find(u => key(words(u.name)) === key(mine));
  if (same) return same;
  const version = list => list.find(w => /^v?\d+(\.\d+)+$/.test(w))?.replace(/^v/, '');
  const v = mine.includes('update') && version(mine);
  return (v && updates.find(u => version(words(u.name)) === v)) || null;
}

/**
 * Everything a page (and the spot on it) says about what an asset is for: the trail down to it, the
 * section, the cards it could be for (the likeliest first) and the update.
 */
async function lookAround(user, pageId, { block, at } = {}, prisma) {
  await ensureSchema(prisma);
  const { space, doc, pages } = await P.trail(user, pageId, 'editor', prisma);
  const spot = sectionOf(doc, block, at);
  const section = spot?.section || [];
  const updates = await prisma.$queryRawUnsafe(`SELECT id, name FROM "BoardUpdate" ORDER BY "createdAt" DESC, name`);
  const cards = await prisma.$queryRawUnsafe(`SELECT identifier AS ref, name, kind, rarity, element, category, "updateId" FROM "BoardCard" WHERE NOT archived ORDER BY name`);
  const byRef = new Map(cards.map(c => [c.ref.toUpperCase(), c]));
  const named = t => { const p = plain(t); return p ? cards.filter(c => plain(c.name) === p) : []; };
  const linked = v => P.linksIn(v).filter(([kind]) => kind === 'card').map(([, ref]) => byRef.get(ref)).filter(Boolean);
  const up = pages.slice().reverse(); // this page first, then the ones above it

  const sure = [
    ...linked(spot?.block ? [{ ...spot.block, children: [] }] : []),
    ...section.slice().reverse().flatMap(named),
    ...up.flatMap(p => [...p.cardRefs.map(r => byRef.get(r)).filter(Boolean), ...named(p.title)]),
  ];
  const mentioned = linked(doc);
  const near = [...new Set([...sure, ...mentioned])].slice(0, 30);
  const card = sure[0] || (mentioned.length === 1 ? mentioned[0] : null);

  const says = [...up.flatMap(p => [...p.props.filter(x => /update|patch|version/i.test(x.name)).map(x => x.value), p.title]), space.name];
  const update = updates.find(u => u.id === card?.updateId) || says.map(t => updateNamed(t, updates)).find(Boolean) || null;
  // Someone who can't open the board sees a card's name only where their own page already says it.
  const titles = new Set([...section, ...up.map(p => p.title)].map(plain));
  return { space, pages, section, updates, cards, near, card, update, knows: c => titles.has(plain(c.name)) };
}

/**
 * The same for things picked on a whiteboard: the section (frame) they are in, a card named by the
 * section, by text picked along with them or by the board, and the update. The board's own update
 * counts when it has just one. Who may open the board is checked by its routes.
 */
async function lookAtBoard(user, boardId, elementIds, prisma) {
  await ensureSchema(prisma);
  const board = await require('./whiteboards').get(boardId, prisma);
  const byId = new Map(board.elements.filter(e => !e.isDeleted).map(e => [e.id, e]));
  const picked = (Array.isArray(elementIds) ? elementIds : []).slice(0, 50).map(id => byId.get(String(id))).filter(Boolean);
  const frame = picked.map(e => byId.get(e.frameId)).find(f => f && typeof f.name === 'string' && f.name.trim());
  const section = frame ? [frame.name.trim().slice(0, 120)] : [];
  const said = picked.filter(e => e.type === 'text').map(e => String(e.originalText || e.text || ''));
  const updates = await prisma.$queryRawUnsafe(`SELECT id, name FROM "BoardUpdate" ORDER BY "createdAt" DESC, name`);
  const cards = await prisma.$queryRawUnsafe(`SELECT identifier AS ref, name, kind, rarity, element, category, "updateId" FROM "BoardCard" WHERE NOT archived ORDER BY name`);
  const names = [...said, ...section, board.name];
  const near = [...new Set(names.flatMap(t => { const p = plain(t); return p ? cards.filter(c => plain(c.name) === p) : []; }))].slice(0, 30);
  const card = near[0] || null;
  const own = updates.filter(u => board.updateIds.includes(u.id));
  const update = updates.find(u => u.id === card?.updateId) || (own.length === 1 && own[0]) || names.map(t => updateNamed(t, updates)).find(Boolean) || null;
  const titles = new Set(names.map(plain));
  return { space: null, pages: [], board: { id: board.id, name: board.name, elements: picked.map(e => e.id) }, section, updates, cards, near, card, update, knows: c => titles.has(plain(c.name)) };
}

/** For the request form: where this is, and what it looks like it's for. */
const context = async (user, pageId, spot = {}, prisma = getPrisma()) => formOf(user, await lookAround(user, pageId, spot, prisma), prisma);
const boardContext = async (user, boardId, elementIds, prisma = getPrisma()) => formOf(user, await lookAtBoard(user, boardId, elementIds, prisma), prisma);

async function formOf(user, a, prisma) {
  const all = await P.seesCards(user, prisma);
  const list = all ? [...a.near, ...a.cards.filter(c => !a.near.includes(c))] : a.near;
  return {
    space: a.space,
    board: a.board || null,
    pages: a.pages.map(p => ({ id: p.id, title: p.title, icon: p.icon, props: p.props })),
    section: a.section,
    updates: a.updates,
    updateId: a.update?.id || null,
    cards: list.map(c => ({ ref: c.ref, name: all || a.knows(c) ? c.name : null, kind: c.kind, updateId: c.updateId || null, near: a.near.includes(c) })),
    cardRef: a.card?.ref || null,
  };
}

// ── asset types ──

/** The types to pick from, A to Z. */
async function types(prisma = getPrisma()) {
  await ensureSchema(prisma);
  return prisma.$queryRawUnsafe(`SELECT id, name FROM "AssetType" ORDER BY lower(name)`);
}

/** A new type; one with the same name (any case) comes back as it is. */
async function addType(user, name, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const n = clean(String(name ?? '').replace(/\s+/g, ' '), LIMITS.typeName, 'type');
  if (!n) throw new AssetRequestError(400, 'Give the type a name');
  const [had] = await prisma.$queryRawUnsafe(`SELECT id, name FROM "AssetType" WHERE lower(name) = lower($1)`, n);
  if (had) return had;
  const [{ c }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS c FROM "AssetType"`);
  if (c >= LIMITS.types) throw new AssetRequestError(400, `There can be ${LIMITS.types} types at most`);
  const id = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "AssetType" (id, name, "createdBy") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, id, n, user?.name || null);
  const [made] = await prisma.$queryRawUnsafe(`SELECT id, name FROM "AssetType" WHERE lower(name) = lower($1)`, n);
  return made;
}

// A type as sent: its name as the list has it, or null for none. One not on the list is refused.
async function typeNamed(name, prisma) {
  if (name == null || name === '') return null;
  const [t] = await prisma.$queryRawUnsafe(`SELECT name FROM "AssetType" WHERE lower(name) = lower($1)`, String(name).trim());
  if (!t) throw new AssetRequestError(400, 'That asset type is not on the list any more');
  return t.name;
}

// ── sending one ──

const clean = (v, max, what) => {
  const s = String(v ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length > max) throw new AssetRequestError(400, `Keep the ${what} under ${max} characters`);
  return s;
};

// A picture as it comes from the page: pasted or picked ({ data }), or one that's on the page ({ url }).
// One kept in our own bucket is copied; one from elsewhere stays a link (nothing is fetched from here).
async function readImage(im, store) {
  const m = typeof im?.data === 'string' && im.data.match(IMAGE);
  if (m) return { data: Buffer.from(m[1], 'base64') };
  if (typeof im?.url !== 'string' || !/^https?:\/\/\S+$/i.test(im.url) || im.url.length > 2000) throw new AssetRequestError(400, 'Pictures must be PNG, JPEG, WebP or GIF');
  const key = store.keyFromUrl(im.url);
  if (key?.startsWith('planning/') && !key.includes('..')) {
    const data = await store.get(key).catch(() => null);
    if (data) return { data, url: im.url };
  }
  return { url: im.url };
}

/** On a page ({ pageId, blockId, at }), or on a whiteboard ({ boardId, elementIds }): the whiteboard's routes send those, Planning's never do. */
async function create(user, body = {}, prisma = getPrisma(), store = require('./bucket')) {
  const title = clean(String(body.title ?? '').replace(/\s+/g, ' '), LIMITS.title, 'name');
  const details = clean(body.details, LIMITS.details, 'details');
  if (!title) throw new AssetRequestError(400, 'Say what is needed');
  const sent = Array.isArray(body.images) ? body.images : [];
  if (sent.length > LIMITS.images) throw new AssetRequestError(400, `Add ${LIMITS.images} pictures at most`);
  const noImage = body.noImage === true;
  if (!sent.length && !noImage) throw new AssetRequestError(400, 'Add a picture, or tick No image and describe it');
  if (noImage && details.length < LIMITS.least) throw new AssetRequestError(400, `Without a picture, describe it in detail (at least ${LIMITS.least} characters)`);

  const a = body.boardId ? await lookAtBoard(user, body.boardId, body.elementIds, prisma)
    : await lookAround(user, body.pageId, { block: body.blockId, at: body.at }, prisma);
  const assetType = await typeNamed(body.assetType, prisma);
  let card = null;
  if (body.cardRef) {
    const ref = String(body.cardRef).toUpperCase();
    card = a.near.find(c => c.ref.toUpperCase() === ref) || ((await P.seesCards(user, prisma)) && a.cards.find(c => c.ref.toUpperCase() === ref)) || null;
    if (!card) throw new AssetRequestError(400, 'That card is not on the Assets board any more');
  }
  const update = body.updateId ? a.updates.find(u => u.id === body.updateId) : null;
  if (body.updateId && !update) throw new AssetRequestError(400, 'That update is not on the Assets board any more');

  const id = newId();
  const links = [];
  if (!noImage) {
    try {
      for (const im of sent) {
        const got = await readImage(im, store);
        if (!got.data) { links.push(got.url); continue; }
        try {
          await B.addImage({ issueId: id, kind: 'ref', data: got.data, sourceUrl: got.url, by: user?.name }, prisma);
        } catch (err) {
          // One on the page that the board can't keep (an SVG, say) is still worth a link.
          if (!got.url || !err.status) throw err;
          links.push(got.url);
        }
      }
    } catch (err) {
      await prisma.$executeRawUnsafe(`DELETE FROM "BoardImage" WHERE "issueId" = $1`, id);
      throw err;
    }
  }
  const where = {
    space: a.space, ...(a.board ? { board: a.board } : {}), section: a.section, update: update?.name || null,
    pages: a.pages.map(p => ({ id: p.id, title: p.title, icon: p.icon, props: p.props })),
    card: card && { ref: card.ref, name: card.name, kind: card.kind, rarity: card.rarity || null, element: card.element || null, category: card.category || null },
  };
  await prisma.$executeRawUnsafe(`INSERT INTO "AssetRequest" (id, title, details, "noImage", links, context, "spaceId", "pageId", "blockId", "updateId", "cardRef", "userId", "userName", "assetType", "boardId")
    VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15)`, id, title, details, noImage, JSON.stringify(links), JSON.stringify(where),
  a.space?.id || null, a.pages.at(-1)?.id || null, !a.board && body.blockId ? String(body.blockId).slice(0, 80) : null, update?.id || null, card?.ref || null,
  user?.id ? String(user.id) : null, user?.name || user?.email || null, assetType, a.board?.id || null);
  return brief(await find(id, prisma));
}

/**
 * Fixing one that was sent: { title, details, assetType }, any of them. Only whoever sent it (or a
 * site admin), and only while it's waiting: once it's taken on, its words are already on a task.
 */
async function edit(user, id, body = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await find(id, prisma);
  const sender = !!r.userId && String(r.userId) === String(user?.id);
  if (!sender && !hasRole(user, ['admin'])) {
    throw new AssetRequestError(403, 'Only whoever sent it can change it');
  }
  if (r.status !== 'new') {
    throw new AssetRequestError(409, `${r.handledBy || 'Someone'} already ${r.status === 'declined' ? 'turned this down' : 'took this on'}, so it can't be changed. Ask on the Assets board.`);
  }
  const title = body.title === undefined ? r.title : clean(String(body.title).replace(/\s+/g, ' '), LIMITS.title, 'name');
  const details = body.details === undefined ? r.details : clean(body.details, LIMITS.details, 'details');
  if (!title) throw new AssetRequestError(400, 'Say what is needed');
  if (r.noImage && details.length < LIMITS.least) throw new AssetRequestError(400, `Without a picture, describe it in detail (at least ${LIMITS.least} characters)`);
  const assetType = body.assetType === undefined ? r.assetType : await typeNamed(body.assetType, prisma);
  // Only while it's still waiting, so it can't change under someone taking it on.
  const rows = await prisma.$queryRawUnsafe(`UPDATE "AssetRequest" SET title = $2, details = $3, "assetType" = $4, "editedAt" = now()
    WHERE id = $1 AND status = 'new' RETURNING *`, r.id, title, details, assetType);
  if (!rows.length) throw new AssetRequestError(409, 'It was just taken on or turned down, so it can\'t be changed now.');
  return mineOf(rows[0], user);
}

// ── reading them ──

async function find(id, prisma) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE id = $1`, String(id || ''));
  if (!r) throw new AssetRequestError(404, 'No such request');
  return r;
}

const brief = r => ({
  id: r.id, title: r.title, pageId: r.pageId || null, boardId: r.boardId || null, status: r.status, reply: r.reply || null, resultRef: r.resultRef || null,
  by: r.userName || 'Someone', handledBy: r.handledBy || null, handledAt: r.handledAt || null, createdAt: r.createdAt,
  assetType: r.assetType || null, editedAt: r.editedAt || null,
});

// For the page it came from: what's needed to change it, and whether this person may.
const mineOf = (r, user) => ({
  ...brief(r), details: r.details, noImage: r.noImage,
  canEdit: r.status === 'new' && (String(r.userId || '') === String(user?.id || '-') || hasRole(user, ['admin'])),
});

/** A page's own requests and where they stand, for the people planning it. */
async function ofPage(user, pageId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  await P.trail(user, pageId, 'viewer', prisma);
  return (await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE "pageId" = $1 ORDER BY "createdAt" DESC LIMIT 50`, String(pageId))).map(r => mineOf(r, user));
}

/** What was asked for from a whiteboard and where it stands, each with the elements it was about. */
async function ofBoard(user, boardId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  return (await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE "boardId" = $1 ORDER BY "createdAt" DESC LIMIT 200`, String(boardId)))
    .map(r => ({ ...brief(r), elements: json(r.context)?.board?.elements || [] }));
}

async function openCount(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "AssetRequest" WHERE status = 'new'`);
  return n;
}

/** For the board: the waiting ones in the order they came in, then the latest dealt with. */
async function list(prisma = getPrisma()) {
  await ensureSchema(prisma);
  const open = await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE status = 'new' ORDER BY "createdAt", id LIMIT 500`);
  const handled = await prisma.$queryRawUnsafe(`SELECT * FROM "AssetRequest" WHERE status <> 'new' ORDER BY "handledAt" DESC, id LIMIT 50`);
  const ids = [...open, ...handled].map(r => r.id);
  const images = ids.length ? await prisma.$queryRawUnsafe(`SELECT id, "issueId" FROM "BoardImage" WHERE "issueId" = ANY($1::text[]) ORDER BY "createdAt", id`, ids) : [];
  const view = r => ({
    ...brief(r), details: r.details, noImage: r.noImage, links: json(r.links) || [], context: json(r.context) || {},
    updateId: r.updateId || null, cardRef: r.cardRef || null,
    images: images.filter(i => i.issueId === r.id).map(i => ({ id: i.id, url: B.imageUrl(i.id) })),
  });
  return { open: open.map(view), handled: handled.map(view) };
}

// ── dealing with them ──

// Claimed first, so two people pressing at once can't both take it on.
async function settle(id, status, { reply = null, by }, prisma) {
  const rows = await prisma.$queryRawUnsafe(`UPDATE "AssetRequest" SET status = $2, reply = $3, "handledBy" = $4, "handledAt" = now()
    WHERE id = $1 AND status = 'new' RETURNING *`, String(id || ''), status, reply, by || null);
  if (rows.length) return rows[0];
  const r = await find(id, prisma);
  throw new AssetRequestError(409, `${r.handledBy || 'Someone'} already ${r.status === 'declined' ? 'turned this down' : 'took this on'}`);
}

const undo = (id, prisma) => prisma.$executeRawUnsafe(`UPDATE "AssetRequest" SET status = 'new', reply = NULL, "resultRef" = NULL, "handledBy" = NULL, "handledAt" = NULL WHERE id = $1`, String(id));

// What goes in the notes of the task (or card) it became.
function noteOf(r) {
  const c = json(r.context) || {};
  const links = json(r.links) || [];
  const base = (process.env.DASHBOARD_URL || 'https://aedevtrack.netlify.app').replace(/\/+$/, '');
  return [
    `Asset request from ${r.userName || (r.boardId ? 'Whiteboard' : 'Planning')}: ${r.title}`,
    r.assetType && `Type: ${r.assetType}`,
    r.details,
    `From: ${[c.board && `Whiteboard “${c.board.name}”`, c.space?.name, ...(c.pages || []).map(p => p.title || 'Untitled'), ...(c.section || [])].filter(Boolean).join(' › ')}`,
    r.boardId ? `${base}/whiteboard/${encodeURIComponent(r.boardId)}${c.board?.elements?.[0] ? `?find=${encodeURIComponent(c.board.elements[0])}` : ''}`
      : `${base}/planning/p/${encodeURIComponent(r.pageId)}`,
    ...links.map(l => `Picture: ${l}`),
  ].filter(Boolean).join('\n');
}

/**
 * Taken on: { task } puts it on a task that's there, { card, name } makes a new task on a card, and
 * { newCard: { name, kind, category, updateId, tasks } } makes a card for it.
 */
async function accept(id, { task, card, name, newCard } = {}, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!task && !card && !newCard) throw new AssetRequestError(400, 'Pick the card or task it goes on');
  const r = await settle(id, 'accepted', { by }, prisma);
  try {
    const target = task ? await B.findTask(task, prisma)
      : card ? await B.addTask(card, { name: name || r.title }, by, prisma)
        : await B.createCard({ ...newCard, name: newCard.name || r.title }, by, prisma);
    for (const im of await prisma.$queryRawUnsafe(`SELECT id FROM "BoardImage" WHERE "issueId" = $1 ORDER BY "createdAt", id`, r.id)) {
      await B.useImage(im.id, target.id, 'ref', by, prisma);
    }
    const [old] = await prisma.$queryRawUnsafe(`SELECT text FROM "BoardNote" WHERE "issueId" = $1`, target.id);
    await B.setNotes(target.id, [old?.text, noteOf(r)].filter(Boolean).join('\n\n'), by, prisma);
    await prisma.$executeRawUnsafe(`UPDATE "AssetRequest" SET "resultRef" = $2 WHERE id = $1`, r.id, target.identifier);
    return { ...brief({ ...r, resultRef: target.identifier }), kind: newCard && !task && !card ? 'card' : 'item' };
  } catch (err) {
    await undo(r.id, prisma);
    throw err;
  }
}

async function decline(id, reply, by, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const why = clean(reply, LIMITS.reply, 'reason');
  if (!why) throw new AssetRequestError(400, 'Say why, so the planner knows');
  return brief(await settle(id, 'declined', { reply: why, by }, prisma));
}

/** Back to waiting. What was made for it on the board stays there. */
async function reopen(id, prisma = getPrisma()) {
  const r = await find(id, prisma);
  await undo(r.id, prisma);
  return brief(await find(id, prisma));
}

module.exports = { LIMITS, DEFAULT_TYPES, AssetRequestError, ensureSchema, sectionOf, updateNamed, context, boardContext, types, addType, create, edit, ofPage, ofBoard, openCount, list, accept, decline, reopen };
