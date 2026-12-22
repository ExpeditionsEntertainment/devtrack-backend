// search.js
// The search box on every page: words or an exact phrase, across everything in DevTrack the person
// searching can open, newest or best first. Each result says where it is (path) and what to light up
// there (near, block, element), and the page opens it, scrolls to it and highlights it.
//
// What is typed: each word has to be there, from the start of a word ("anim" finds "animation");
// "in quotes" is exact: those whole words, in that order. Capitals don't matter.
//
// Who sees what follows the pages: a section is searched only for someone who can open its page, and
// Planning and the calendar only in the teamspaces they are in. Money (Payouts, Revenue) is left out.
//
// The database narrows it down with plain ILIKE, then matcher() decides, so an accent, a bold word or
// the JSON around a page's text can't make a false match.

const { getPrisma } = require('./assets/db');
const { hasRole } = require('./middleware/roles');
const { defaultPageAccess } = require('./page-boxes');

const LIMITS = { query: 200, terms: 10, perSource: 500, perPage: 20, page: 40 };

// ── what was typed ──

const W = '[\\p{L}\\p{N}_]';
const escape = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const wordsIn = s => s.match(/[\p{L}\p{N}]+/gu) || [];

/** The typed text as terms: [{ text, exact }]. An unclosed quote counts as still being typed. */
function parse(q) {
  const s = String(q ?? '').slice(0, LIMITS.query).replace(/[“”„]/g, '"').replace(/[\u0000-\u001f]/g, ' ');
  const terms = [];
  const add = (text, exact) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (wordsIn(t).length && !terms.some(x => x.exact === exact && x.text.toLowerCase() === t.toLowerCase())) terms.push({ text: t, exact });
  };
  s.split('"').forEach((part, i) => { if (i % 2) add(part, true); else part.split(/\s+/).forEach(w => add(w, false)); });
  return terms.slice(0, LIMITS.terms);
}

/** One term as a regular expression's source: whole words when exact, else from the start of a word. */
function sourceOf({ text, exact }) {
  const body = escape(text).replace(/['’‘]/g, "['’‘]").replace(/ /g, '\\s+');
  const chars = [...text];
  const isWord = c => new RegExp(W, 'u').test(c);
  return `${isWord(chars[0]) ? `(?<!${W})` : ''}${body}${exact && isWord(chars.at(-1)) ? `(?!${W})` : ''}`;
}

function matcher(q) {
  const terms = parse(q);
  const each = terms.map(t => new RegExp(sourceOf(t), 'iu'));
  // Longest first, so a phrase is lit up whole rather than word by word.
  const pattern = [...terms].sort((a, b) => b.text.length - a.text.length).map(sourceOf).join('|');
  const whole = terms.length ? new RegExp(sourceOf({ text: terms.map(t => t.text).join(' '), exact: true }), 'iu') : null;
  return {
    terms, pattern, whole, each,
    words: [...new Set(terms.flatMap(t => wordsIn(t.text.toLowerCase())))],
    all: text => each.every(r => r.test(text)),
    first: text => { const m = pattern && new RegExp(pattern, 'iu').exec(text); return m ? { at: m.index, length: m[0].length } : null; },
  };
}

// ── what a result shows ──

const squash = s => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The line a match is on, and a piece of the text around it. */
function around(text, m) {
  const t = String(text);
  // The place where the most is together: the whole thing typed, if it is there as one.
  const w = m.whole?.exec(t);
  const hit = w ? { at: w.index, length: w[0].length } : m.first(t);
  if (!hit) return { snippet: squash(t).slice(0, 220), near: null };
  const from = t.lastIndexOf('\n', hit.at - 1) + 1;
  const end = t.indexOf('\n', hit.at + hit.length);
  const near = squash(t.slice(Math.max(from, hit.at - 40), Math.min(end < 0 ? t.length : end, hit.at + hit.length + 40)));
  let a = Math.max(0, hit.at - 70);
  let b = Math.min(t.length, hit.at + hit.length + 150);
  while (a > 0 && a < hit.at && /\S/.test(t[a - 1])) a++;
  while (b < t.length && b > hit.at + hit.length && /\S/.test(t[b])) b--;
  return { snippet: `${a > 0 ? '… ' : ''}${squash(t.slice(a, b))}${b < t.length ? ' …' : ''}`, near };
}

/**
 * One row's results. fields: [{ text, ...extras }], the title first. Each field with all of the terms
 * is a match (only the first, unless many). When they are spread over several, the first with any.
 */
function pick(fields, m, many = 0) {
  const full = fields.filter(f => f.text && m.all(f.text));
  if (full.length) return full.slice(0, many || 1);
  if (m.each.length < 2 || !m.all(fields.map(f => f.text || '').join('\n'))) return [];
  return fields.filter(f => f.text && m.first(f.text)).slice(0, 1);
}

// ── where to look ──

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);
const enc = encodeURIComponent;
const say = s => (s ? String(s).replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) : '');

/** "every word is somewhere in these columns", as SQL. Values go on the end of args. */
function has(cols, m, args) {
  const text = cols.map(c => `COALESCE(${c}::text, '')`).join(` || ' ' || `);
  return `(${m.words.map(w => { args.push(`%${w}%`); return `(${text}) ILIKE $${args.length}`; }).join(' AND ')})`;
}

/** A block of a Planning page as plain text. */
function inlineText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => c?.text ?? (c?.content ? inlineText(c.content) : c?.props?.title || c?.props?.name || '')).join('');
  if (Array.isArray(content?.rows)) return content.rows.map(r => (r.cells || []).map(c => inlineText(c?.content ?? c)).join('\n')).join('\n');
  return '';
}
function blocksOf(doc, out = []) {
  for (const b of Array.isArray(doc) ? doc : []) {
    const text = [inlineText(b?.content), b?.props?.caption, b?.type === 'file' ? b?.props?.name : ''].filter(Boolean).join('\n');
    if (text) out.push({ text, block: b.id });
    if (b?.children?.length) blocksOf(b.children, out);
  }
  return out;
}

// A page's words run together: one that is half bold is stored in two pieces.
const DOC_TEXT = `(SELECT string_agg(x #>> '{}', '') FROM jsonb_path_query(p.doc, 'strict $.**.text') x)`;

const LIVE_TASK = `"BoardCardTask" t JOIN "BoardCard" c ON c.id = t."cardId" AND NOT c.archived`;
const cardGroup = kind => (kind === 'unit' ? 'Unit' : 'Content');

// Each source: section (the filter it is under), can (who it is for), and find, which returns
// [{ id, title, where, by, at, path, fields, many }].
const SOURCES = [
  {
    section: p => (p.can('bugs') ? 'bugs' : null), name: 'bugs',
    find: (db, m) => reports(db, m, `r.type::text <> 'suggestion'`),
  },
  {
    section: p => (p.can('suggestions') ? 'suggestions' : null), name: 'suggestions',
    find: (db, m) => reports(db, m, `r.type::text = 'suggestion'`),
  },
  {
    section: p => (p.can('bugs') ? 'bugs' : null), name: 'bug conversations',
    find: (db, m) => messages(db, m, `r.type::text <> 'suggestion'`),
  },
  {
    section: p => (p.can('suggestions') ? 'suggestions' : null), name: 'suggestion conversations',
    find: (db, m) => messages(db, m, `r.type::text = 'suggestion'`),
  },
  {
    section: p => (p.planning ? 'planning' : null), name: 'planning',
    async find(db, m, p) {
      const P = require('./planning');
      const spaces = new Map((await P.spaces(p.user, db)).map(s => [s.id, s]));
      if (!spaces.size) return [];
      const args = [[...spaces.keys()]];
      const rows = await db.$queryRawUnsafe(`SELECT p.id, p."spaceId", p.title, p.doc, p.props, p.kind, p."updatedBy", p."updatedAt", d.title AS "parentTitle", d.schema
        FROM "PlanPage" p LEFT JOIN "PlanPage" d ON d.id = p."parentId"
        WHERE p."archivedAt" IS NULL AND p."spaceId" = ANY($1::text[]) AND ${has(['p.title', 'p.doc', 'p.props', DOC_TEXT], m, args)}
        ORDER BY p."updatedAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
      return rows.map(r => {
        const props = json(r.props) || {};
        // A database row's own words: the options and people in it are ids, so only the written ones.
        const written = (json(r.schema)?.properties || []).filter(x => ['text', 'url'].includes(x.type) && typeof props[x.id] === 'string').map(x => ({ text: props[x.id] }));
        return {
          id: r.id, title: r.title || 'Untitled', by: r.updatedBy, at: r.updatedAt, path: `/planning/p/${enc(r.id)}`,
          where: [spaces.get(r.spaceId)?.name, r.parentTitle].filter(Boolean).join(' › '),
          fields: [{ text: r.title, title: true }, ...written, ...blocksOf(json(r.doc))], many: LIMITS.perPage,
        };
      });
    },
  },
  {
    section: p => (p.planning ? 'calendar' : null), name: 'calendar',
    async find(db, m, p) {
      const spaces = new Map((await require('./planning').spaces(p.user, db)).map(s => [s.id, s]));
      if (!spaces.size) return [];
      await require('./calendar').ensureSchema(db);
      const args = [[...spaces.keys()]];
      const rows = await db.$queryRawUnsafe(`SELECT id, "spaceId", title, notes, start, "createdBy", "updatedAt" FROM "CalEvent" e
        WHERE "archivedAt" IS NULL AND "spaceId" = ANY($1::text[]) AND ${has(['title', 'notes'], m, args)} ORDER BY "updatedAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
      return rows.map(r => ({
        id: r.id, title: r.title, by: r.createdBy, at: r.updatedAt, where: `${spaces.get(r.spaceId)?.name} · ${String(r.start).slice(0, 10)}`,
        path: `/calendar?event=${enc(r.id)}&on=${enc(String(r.start).slice(0, 10))}`, fields: [{ text: r.title, title: true }, { text: r.notes }],
      }));
    },
  },
  {
    section: p => (p.whiteboard ? 'whiteboard' : null), name: 'whiteboards',
    async find(db, m) {
      await require('./whiteboards').ensureSchema(db);
      const named = [];
      const boards = await db.$queryRawUnsafe(`SELECT id, name, "createdBy", "updatedAt" FROM "Whiteboard" WHERE NOT archived AND ${has(['name'], m, named)} ORDER BY "updatedAt" DESC LIMIT ${LIMITS.perSource}`, ...named);
      const args = [];
      // Text, stickies' words and section names; only those come out of the scene, not its shapes.
      const texts = await db.$queryRawUnsafe(`SELECT b.id, b.name, b."updatedAt", e->>'id' AS el, COALESCE(e->>'originalText', e->>'text', e->>'name') AS text, b.authors->(e->>'id')->>'a' AS author, e->>'updated' AS updated
        FROM "Whiteboard" b CROSS JOIN LATERAL jsonb_array_elements(b.elements) e
        WHERE NOT b.archived AND e->>'type' IN ('text', 'frame', 'magicframe') AND COALESCE(e->>'isDeleted', 'false') <> 'true'
          AND ${has([`COALESCE(e->>'originalText', e->>'text', e->>'name')`], m, args)} ORDER BY b."updatedAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
      return [
        ...boards.map(r => ({ id: r.id, title: r.name, by: r.createdBy, at: r.updatedAt, where: 'Board', path: `/whiteboard/${enc(r.id)}`, fields: [{ text: r.name, title: true }] })),
        ...texts.map(r => ({
          id: `${r.id}:${r.el}`, title: r.name, by: r.author, at: Number(r.updated) ? new Date(Number(r.updated)) : r.updatedAt, where: 'On the board',
          path: `/whiteboard/${enc(r.id)}?find=${enc(r.el)}`, fields: [{ text: r.text }],
        })),
      ];
    },
  },
  {
    section: p => (p.assets ? 'assets' : null), name: 'assets',
    async find(db, m) {
      await require('./board/board').ensureSchema(db);
      await require('./board/card-files').ensureSchema(db);
      await require('./asset-requests').ensureSchema(db);
      const run = async (sql, cols, tail = '') => { const args = []; return db.$queryRawUnsafe(`${sql} ${has(cols, m, args)} ${tail} LIMIT ${LIMITS.perSource}`, ...args); };
      const item = ref => `/assets?item=${enc(ref)}`;
      const card = ref => `/assets?card=${enc(ref)}`;
      const [cards, tasks, notes, blocks, sent, files, asks] = [
        await run(`SELECT c.identifier, c.name, c.kind, c."createdBy", c."updatedAt" FROM "BoardCard" c WHERE NOT c.archived AND`, ['c.name', 'c.identifier'], 'ORDER BY c."updatedAt" DESC'),
        await run(`SELECT t.identifier, t.name, t.status, t."devName", t."updatedAt", c.name AS card FROM ${LIVE_TASK} WHERE`, ['t.name', 't.identifier', 't."devName"'], 'ORDER BY t."updatedAt" DESC'),
        await run(`SELECT n.text, n.by, n."updatedAt", x.ref, x.name, x.card FROM "BoardNote" n JOIN (
            SELECT id, identifier AS ref, name, true AS card FROM "BoardCard" WHERE NOT archived
            UNION ALL SELECT t.id, t.identifier, c.name || ' › ' || t.name, false FROM ${LIVE_TASK}) x ON n."issueId" IN (x.id, x.ref) WHERE`, ['n.text'], 'ORDER BY n."updatedAt" DESC'),
        await run(`SELECT b.id, b.reason, b.resolution, b.by, b.at, t.identifier, t.name, c.name AS card FROM "BoardBlock" b JOIN "BoardCardTask" t ON t.id = b."taskId"
            JOIN "BoardCard" c ON c.id = t."cardId" AND NOT c.archived WHERE`, ['b.reason', 'b.resolution'], 'ORDER BY b.at DESC'),
        await run(`SELECT d.id, d.note, d.files, d."devName", d.at, t.identifier, t.name, c.name AS card FROM "BoardDelivery" d JOIN "BoardCardTask" t ON t.id = d."taskId"
            JOIN "BoardCard" c ON c.id = t."cardId" AND NOT c.archived WHERE`, ['d.note', 'd.files'], 'ORDER BY d.at DESC'),
        await run(`SELECT f.id, f.name, f.by, f."createdAt", c.identifier, c.name AS card FROM "BoardCardFile" f JOIN "BoardCard" c ON c.id = f."cardId" AND NOT c.archived WHERE`, ['f.name'], 'ORDER BY f."createdAt" DESC'),
        await run(`SELECT id, title, details, "userName", "createdAt", status FROM "AssetRequest" WHERE`, ['title', 'details'], 'ORDER BY "createdAt" DESC'),
      ];
      return [
        ...cards.map(r => ({ id: r.identifier, title: r.name, by: r.createdBy, at: r.updatedAt, where: `${cardGroup(r.kind)} · ${r.identifier}`, path: card(r.identifier), fields: [{ text: r.name, title: true }, { text: r.identifier }] })),
        ...tasks.map(r => ({ id: r.identifier, title: `${r.card} › ${r.name}`, at: r.updatedAt, where: `Task · ${say(r.status)}`, path: item(r.identifier), fields: [{ text: r.name, title: true }, { text: r.devName ? `${r.name}: ${r.devName}` : '', near: r.devName }, { text: r.identifier }] })),
        ...notes.map(r => ({ id: `note:${r.ref}`, title: r.name, by: r.by, at: r.updatedAt, where: 'Notes', path: r.card ? card(r.ref) : item(r.ref), fields: [{ text: r.text }] })),
        ...blocks.map(r => ({ id: `block:${r.id}`, title: `${r.card} › ${r.name}`, by: r.by, at: r.at, where: 'Blocked', path: item(r.identifier), fields: [{ text: r.reason }, { text: r.resolution }] })),
        ...sent.map(r => ({ id: `sent:${r.id}`, title: `${r.card} › ${r.name}`, by: r.devName, at: r.at, where: 'Sent from Discord', path: item(r.identifier), fields: [{ text: r.note }, { text: (json(r.files) || []).filter(f => typeof f === 'string').join(', ') }] })),
        ...files.map(r => ({ id: `file:${r.id}`, title: r.card, by: r.by, at: r.createdAt, where: 'File in Storage', path: `/assets?storage=${enc(r.identifier)}`, fields: [{ text: r.name }] })),
        ...asks.map(r => ({ id: `ask:${r.id}`, title: r.title, by: r.userName, at: r.createdAt, where: `Asset request · ${say(r.status)}`, path: `/assets?tab=requests&request=${enc(r.id)}`, fields: [{ text: r.title, title: true }, { text: r.details }] })),
      ];
    },
  },
  {
    section: p => (p.admin ? 'models' : null), name: 'models',
    async find(db, m) {
      await require('./models/store').ensureSchema(db);
      const args = [];
      const rows = await db.$queryRawUnsafe(`SELECT id, name, "uploadedBy", "createdAt" FROM "ModelFile" WHERE ${has(['name'], m, args)} ORDER BY "createdAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
      return rows.map(r => ({ id: r.id, title: r.name, by: r.uploadedBy, at: r.createdAt, where: 'Model', path: `/models?id=${enc(r.id)}`, fields: [{ text: r.name, title: true }] }));
    },
  },
  {
    section: p => (p.can('reports') ? 'reports' : null), name: 'reports',
    async find(db, m) {
      const out = [];
      for (const [table, param, title, from, to] of [['TeamReport', 'team', 'Team report', 'periodStart', 'periodEnd'], ['UpdateLog', 'log', 'Update log', 'sinceDate', 'untilDate']]) {
        // Made the first time the Reports page is opened.
        const [{ there }] = await db.$queryRawUnsafe(`SELECT to_regclass('"${table}"')::text AS there`);
        if (!there) continue;
        const args = [];
        const rows = await db.$queryRawUnsafe(`SELECT id, content, "generatedByName", "createdAt", "${from}" AS a, "${to}" AS b FROM "${table}" WHERE ${has(['content'], m, args)} ORDER BY "createdAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
        const day = d => new Date(d).toISOString().slice(0, 10);
        out.push(...rows.map(r => ({ id: r.id, title, by: r.generatedByName, at: r.createdAt, where: `${day(r.a)} to ${day(r.b)}`, path: `/reports?${param}=${enc(r.id)}`, fields: [{ text: r.content }] })));
      }
      return out;
    },
  },
  {
    section: p => (p.admin && p.can('admin') ? 'admin' : null), name: 'feature requests',
    async find(db, m) {
      await require('./feature-requests').ensureSchema(db);
      const args = [];
      const rows = await db.$queryRawUnsafe(`SELECT id, text, "userName", "createdAt", status FROM "FeatureRequest" WHERE ${has(['text'], m, args)} ORDER BY "createdAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
      return rows.map(r => ({ id: r.id, title: `Feature request from ${r.userName || 'someone'}`, by: r.userName, at: r.createdAt, where: say(r.status), path: '/admin?view=requests&requests=all', fields: [{ text: r.text }] }));
    },
  },
  {
    section: p => (p.admin && p.can('admin') ? 'admin' : null), name: 'people',
    async find(db, m) {
      const args = [];
      const rows = await db.$queryRawUnsafe(`SELECT id, name, role, "createdAt" FROM "User" WHERE ${has(['name'], m, args)} ORDER BY name LIMIT ${LIMITS.perSource}`, ...args);
      return rows.map(r => ({ id: r.id, title: r.name, at: r.createdAt, where: `Person · ${say(r.role)}`, path: `/admin?person=${enc(r.id)}`, fields: [{ text: r.name, title: true }] }));
    },
  },
];

async function reports(db, m, only) {
  await require('./report-notes').ensureColumns(db);
  const args = [];
  const rows = await db.$queryRawUnsafe(`SELECT r.id, r.title, r.description, r."devNotes", r."testerNotes", r."qaNotes", r.status::text AS status, r.queued, r.type::text AS type, r."discordUser", r."createdAt"
    FROM "Report" r WHERE ${only} AND ${has(['r.title', 'r.description', 'r."devNotes"', 'r."testerNotes"', 'r."qaNotes"', 'r."discordUser"'], m, args)} ORDER BY r."createdAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
  return rows.map(r => ({
    id: r.id, title: r.title, by: r.discordUser, at: r.createdAt, where: `${say(r.type)} · ${r.queued ? 'Queued' : say(r.status)}`, path: `/report/${enc(r.id)}`,
    fields: [{ text: r.title, title: true }, { text: r.description }, { text: r.devNotes, where: 'Dev notes' }, { text: r.testerNotes, where: 'Tester notes' }, { text: r.qaNotes, where: 'QA review' }, { text: r.discordUser ? `Filed by ${r.discordUser}` : '', near: r.discordUser }],
  }));
}
async function messages(db, m, only) {
  const args = [];
  const rows = await db.$queryRawUnsafe(`SELECT x.id, x.content, x."authorName", x."createdAt", r.id AS "reportId", r.title FROM "Message" x JOIN "Report" r ON r.id = x."reportId"
    WHERE ${only} AND ${has(['x.content'], m, args)} ORDER BY x."createdAt" DESC LIMIT ${LIMITS.perSource}`, ...args);
  return rows.map(r => ({ id: `msg:${r.id}`, title: r.title, by: r.authorName, at: r.createdAt, where: 'Conversation', path: `/report/${enc(r.reportId)}?tab=conversation`, fields: [{ text: r.content }] }));
}

// ── searching ──

/** What someone can open, as the pages and their routes have it. boxes: their ticked pages, read fresh. */
function permissions(user, boxes) {
  const admin = hasRole(user, ['admin']);
  const planner = user?.role === 'planner';
  const ticked = planner ? [] : user?.role === 'owner' ? defaultPageAccess('owner') : boxes || defaultPageAccess(user?.role);
  const can = page => ticked.includes(page);
  return { user, admin, can, planning: admin || planner || can('planning'), whiteboard: admin || planner || can('whiteboard'), assets: admin || can('assets') };
}

const SORTS = ['best', 'newest', 'oldest'];

/** { results, total, counts by section, more (a section had too many to count), pattern (what to light up), missed } */
async function search(user, { q, section, sort = 'best', offset = 0, boxes } = {}, db = getPrisma()) {
  const m = matcher(q);
  const none = { results: [], total: 0, counts: {}, more: false, pattern: m.pattern, missed: [] };
  if (m.words.join('').length < 2) return none;
  const p = permissions(user, boxes);
  const found = [], missed = [];
  let more = false;
  // One after another: typing shouldn't take every database connection.
  for (const s of SOURCES) {
    const where = s.section(p);
    if (!where) continue;
    let rows;
    try { rows = await s.find(db, m, p); } catch (err) {
      console.error(`[Search] ${s.name}:`, err.message);
      missed.push(s.name);
      continue;
    }
    if (rows.length >= LIMITS.perSource) more = true;
    for (const r of rows) {
      for (const f of pick(r.fields, m, r.many)) {
        const { snippet, near } = around(f.text, m);
        const score = (m.whole.test(f.text) ? 4 : 0) + (f.title ? 2 : 0) + (m.terms.every(t => new RegExp(sourceOf({ ...t, exact: true }), 'iu').test(f.text)) ? 1 : 0);
        found.push({
          key: `${where}:${r.id}${f.block ? `:${f.block}` : ''}`, section: where, title: squash(r.title), where: f.where || r.where, by: r.by || null, at: r.at ? new Date(r.at).toISOString() : null,
          path: r.path, snippet: f.title ? null : snippet, near: f.near || near, block: f.block || null, score,
        });
      }
    }
  }
  const counts = {};
  for (const r of found) counts[r.section] = (counts[r.section] || 0) + 1;
  const shown = section ? found.filter(r => r.section === section) : found;
  const time = r => Date.parse(r.at) || 0;
  const by = SORTS.includes(sort) ? sort : 'best';
  shown.sort((a, b) => (by === 'oldest' ? time(a) - time(b) : (by === 'best' ? b.score - a.score : 0) || time(b) - time(a)));
  const start = Math.max(0, Math.trunc(Number(offset)) || 0);
  return { results: shown.slice(start, start + LIMITS.page).map(({ score, ...r }) => r), total: shown.length, counts, more, pattern: m.pattern, missed };
}


module.exports = { LIMITS, parse, matcher, around, blocksOf, permissions, search };
