// calendar.js
// The Planning calendar: what the team has on, by day and time, next to its pages.
//
//   event       something on a day or at a time, in a teamspace: who can see and change it
//               follows that teamspace's members (planning.js). It has a kind (a release, a live
//               event, maintenance...), can repeat, and can point at Planning pages and Assets
//               cards, so a release sits beside its plan and the units going into it.
//   repeat      daily, weekly on some days, monthly (on the date, or on "the second Saturday"),
//               or yearly, every so many, until a date or for good. One day of it can be skipped.
//               Times are kept as the wall clock in the event's own timezone, so "Saturday 10:00
//               New York" stays at 10:00 across daylight saving.
//   reminder    a Discord message some minutes before: a DM to each of its people with a Discord
//               ID on their account, and a post in a channel when it names one (the bot sends both).
//   database    every Date property of a Planning database shows on the calendar as well, read from
//               the rows themselves; nothing is copied.
//   feed        a private address per person (/api/calendar-feed/<token>.ics) for Google Calendar,
//               Outlook or Apple Calendar to subscribe to. It can be replaced, which ends the old one.

const crypto = require('crypto');
const { getPrisma, newId } = require('./assets/db');
const { hasRole } = require('./middleware/roles');
const P = require('./planning');

const { PlanError } = P;

const KINDS = ['release', 'event', 'maintenance', 'shop', 'playtest', 'meeting', 'deadline', 'marketing', 'other'];
const FREQS = ['daily', 'weekly', 'monthly', 'yearly'];
// The reminder choices, in minutes before it starts. An all-day event's "start" for a reminder is 09:00.
const REMIND = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
const LIMITS = { title: 200, notes: 4000, links: 20, people: 50, remind: 4, skip: 500, spanDays: 62, rangeDays: 400 };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WALL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const DISCORD_ID = /^\d{17,20}$/;
const CARD = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,9}$/;
const ALL_DAY_REMIND_AT = '09:00';
// A reminder that is due is sent if the check comes within this long of it (a deploy, a slow minute).
const GRACE_MS = 15 * 60 * 1000;

const ready = new WeakSet();
async function ensureSchema(prisma = getPrisma()) {
  if (ready.has(prisma)) return;
  await P.ensureSchema(prisma);
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS "CalEvent" (
      "id" TEXT PRIMARY KEY, "spaceId" TEXT NOT NULL, "title" TEXT NOT NULL, "notes" TEXT NOT NULL DEFAULT '',
      "kind" TEXT NOT NULL DEFAULT 'other', "allDay" BOOLEAN NOT NULL DEFAULT false,
      "start" TEXT NOT NULL, "end" TEXT NOT NULL, "tz" TEXT NOT NULL,
      "repeat" JSONB, "skip" JSONB NOT NULL DEFAULT '[]'::jsonb, "links" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "people" JSONB NOT NULL DEFAULT '[]'::jsonb, "remind" JSONB NOT NULL DEFAULT '[]'::jsonb, "channelId" TEXT,
      "createdBy" TEXT, "updatedBy" TEXT, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(),
      "archivedAt" TIMESTAMP, "archivedBy" TEXT)`,
    `CREATE INDEX IF NOT EXISTS "CalEvent_space" ON "CalEvent" ("spaceId", "start")`,
    `CREATE TABLE IF NOT EXISTS "CalReminderSent" ("eventId" TEXT NOT NULL, "on" TEXT NOT NULL, "minutes" INTEGER NOT NULL,
      "sentAt" TIMESTAMP NOT NULL DEFAULT now(), PRIMARY KEY ("eventId", "on", "minutes"))`,
    `CREATE TABLE IF NOT EXISTS "CalFeed" ("userId" TEXT PRIMARY KEY, "token" TEXT NOT NULL UNIQUE, "createdAt" TIMESTAMP NOT NULL DEFAULT now())`,
  ]) await prisma.$executeRawUnsafe(sql);
  ready.add(prisma);
}

const json = v => (typeof v === 'string' ? JSON.parse(v) : v);
const isSiteAdmin = user => hasRole(user, ['admin']);
const bad = msg => new PlanError(400, msg);

// ── time ──
// A wall time ("2026-12-19T10:00") belongs to a timezone; an instant is UTC.

function validZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function wallOf(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(date).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

const naive = wall => Date.UTC(+wall.slice(0, 4), +wall.slice(5, 7) - 1, +wall.slice(8, 10), +wall.slice(11, 13) || 0, +wall.slice(14, 16) || 0);

/** The instant a wall time in tz is. Daylight saving comes from the zone; a time skipped by it moves on. */
function instantOf(wall, tz) {
  const want = naive(wall);
  let guess = want;
  for (let i = 0; i < 3; i++) guess += want - naive(wallOf(new Date(guess), tz));
  return new Date(guess);
}

const dayMs = 86400000;
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const addDays = (date, n) => iso(Date.parse(`${date}T00:00:00Z`) + n * dayMs);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / dayMs);
const weekday = date => new Date(`${date}T00:00:00Z`).getUTCDay();
const realDate = s => DATE.test(s) && iso(Date.parse(`${s}T00:00:00Z`)) === s;
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1 to 12

/** Every day of a repeat from its first, in order, up to `last` (a date); at most `cap`. */
// cap is high enough that a daily event started years ago still reaches today.
function* repeatDays(first, repeat, last, cap = 20000) {
  if (!repeat) { if (first <= last) yield first; return; }
  const every = repeat.interval || 1;
  const until = repeat.until && repeat.until < last ? repeat.until : last;
  let n = 0;
  const give = d => d >= first && d <= until && !(n++ >= cap);
  if (repeat.freq === 'daily') {
    for (let d = first; d <= until && n < cap; d = addDays(d, every)) if (give(d)) yield d;
  } else if (repeat.freq === 'weekly') {
    const days = repeat.days?.length ? [...repeat.days].sort() : [weekday(first)];
    for (let week = addDays(first, -weekday(first)); week <= until && n < cap; week = addDays(week, 7 * every)) {
      for (const wd of days) { const d = addDays(week, wd); if (d > until) break; if (give(d)) yield d; }
    }
  } else if (repeat.freq === 'monthly') {
    const [y0, m0, d0] = first.split('-').map(Number);
    const nth = Math.ceil(d0 / 7); // the 1st to 5th of its weekday in the month; 5 means the last one
    const wd = weekday(first);
    for (let k = 0; n < cap; k += every) {
      const y = y0 + Math.floor((m0 - 1 + k) / 12), m = ((m0 - 1 + k) % 12) + 1;
      const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
      if (monthStart > until) break;
      let day;
      if (repeat.by === 'weekday') {
        const firstWd = 1 + ((wd - weekday(monthStart) + 7) % 7);
        day = nth >= 5 ? firstWd + 7 * Math.floor((daysIn(y, m) - firstWd) / 7) : firstWd + 7 * (nth - 1);
      } else day = d0;
      if (day > daysIn(y, m)) continue; // the 31st in a short month: skipped, as other calendars do
      const d = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (d > until) break;
      if (give(d)) yield d;
    }
  } else if (repeat.freq === 'yearly') {
    const [y0, m0, d0] = first.split('-').map(Number);
    for (let y = y0; n < cap; y += every) {
      const d = `${y}-${String(m0).padStart(2, '0')}-${String(d0).padStart(2, '0')}`;
      if (d > until) break;
      if (!realDate(d)) continue; // 29 February
      if (give(d)) yield d;
    }
  }
}

/**
 * An event's times between two dates (inclusive), as { on, start, end }: on is the day it starts in
 * its own timezone (the key a skip names). An all-day event's start and end are dates (end included);
 * a timed one's are instants. Days just outside the range are included, for timezones either side.
 */
function occurrences(ev, from, to, { cap = 1000 } = {}) {
  const startDay = ev.start.slice(0, 10);
  const spanDays = daysBetween(startDay, ev.end.slice(0, 10));
  const skip = new Set(ev.skip || []);
  const lead = addDays(from, -(spanDays + 1));
  const out = [];
  for (const on of repeatDays(startDay, ev.repeat, addDays(to, 1))) {
    if (on < lead || skip.has(on)) continue;
    if (ev.allDay) {
      const end = addDays(on, spanDays);
      if (end < from || on > to) continue;
      out.push({ on, start: on, end });
    } else {
      const startWall = `${on}${ev.start.slice(10)}`;
      const endWall = new Date(naive(startWall) + (naive(ev.end) - naive(ev.start))).toISOString().slice(0, 16);
      const start = instantOf(startWall, ev.tz), end = instantOf(endWall, ev.tz);
      if (iso(end.getTime()) < addDays(from, -1) || iso(start.getTime()) > addDays(to, 1)) continue;
      out.push({ on, start: start.toISOString(), end: end.toISOString() });
    }
    if (out.length >= cap) break;
  }
  return out;
}

/** When a reminder for one occurrence is due. */
function remindAt(ev, on, minutes) {
  const wall = ev.allDay ? `${on}T${ALL_DAY_REMIND_AT}` : `${on}${ev.start.slice(10)}`;
  return new Date(instantOf(wall, ev.tz).getTime() - minutes * 60000);
}

// ── checking what was sent ──

function checkRepeat(raw, start) {
  if (raw == null || raw === false || raw === '') return null;
  if (typeof raw !== 'object' || !FREQS.includes(raw.freq)) throw bad('A repeat is daily, weekly, monthly or yearly');
  const interval = raw.interval == null ? 1 : Number(raw.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 52) throw bad('Repeat every 1 to 52');
  const out = { freq: raw.freq, interval };
  if (raw.freq === 'weekly') {
    const days = [...new Set((Array.isArray(raw.days) ? raw.days : []).map(Number))];
    if (!days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) throw bad('Weekdays are 0 (Sunday) to 6');
    out.days = days.length ? days.sort() : [weekday(start)];
  }
  if (raw.freq === 'monthly') out.by = raw.by === 'weekday' ? 'weekday' : 'date';
  if (raw.until != null && raw.until !== '') {
    if (!realDate(raw.until)) throw bad('Repeat until needs a date like 2026-12-31');
    if (raw.until < start) throw bad('The repeat ends before it starts');
    out.until = raw.until;
  }
  return out;
}

async function checkLinks(user, raw, prisma) {
  if (!Array.isArray(raw)) throw bad('links must be a list');
  if (raw.length > LIMITS.links) throw bad(`${LIMITS.links} links at most`);
  const out = [], seen = new Set();
  for (const l of raw) {
    if (l?.kind === 'page') {
      const id = String(l.id || '');
      const [p] = await prisma.$queryRawUnsafe(`SELECT id, "spaceId" FROM "PlanPage" WHERE id = $1 AND "archivedAt" IS NULL`, id);
      if (!p || !(await P.roleIn(user, p.spaceId, prisma).catch(() => null))) throw new PlanError(404, 'A linked page is not there, or is in a teamspace you are not in');
      if (!seen.has(`page:${id}`)) out.push({ kind: 'page', id });
      seen.add(`page:${id}`);
    } else if (l?.kind === 'card') {
      const id = String(l.id || '').trim().toUpperCase();
      if (!CARD.test(id)) throw bad('A linked card is named like ASS-12');
      if (!seen.has(`card:${id}`)) out.push({ kind: 'card', id });
      seen.add(`card:${id}`);
    } else throw bad('A link is to a page or an Assets card');
  }
  return out;
}

async function checkPeople(raw, prisma) {
  if (!Array.isArray(raw)) throw bad('people must be a list');
  const ids = [...new Set(raw.map(String))];
  if (ids.length > LIMITS.people) throw bad(`${LIMITS.people} people at most`);
  if (!ids.length) return [];
  const found = await prisma.$queryRawUnsafe(`SELECT id FROM "User" WHERE id = ANY($1::text[])`, ids);
  if (found.length !== ids.length) throw new PlanError(404, 'One of those people has no account');
  return ids;
}

/** An event as sent, checked; `old` fills in what was left out when it is a change. */
async function checkEvent(user, raw, old, prisma) {
  const has = k => raw[k] !== undefined;
  const pick = k => (has(k) ? raw[k] : old?.[k]);
  const out = {};

  out.title = String(pick('title') ?? '').trim().replace(/\s+/g, ' ');
  if (!out.title) throw bad('Give it a name');
  if (out.title.length > LIMITS.title) throw bad(`Keep the name under ${LIMITS.title} characters`);
  out.notes = String(pick('notes') ?? '').slice(0, LIMITS.notes + 1);
  if (out.notes.length > LIMITS.notes) throw bad(`Keep the notes under ${LIMITS.notes} characters`);
  out.kind = KINDS.includes(pick('kind')) ? pick('kind') : 'other';
  out.allDay = pick('allDay') === true;
  out.tz = String(pick('tz') || 'UTC');
  if (!validZone(out.tz)) throw bad('That timezone is not one we know');

  const start = String(pick('start') || ''), end = String(pick('end') || '');
  if (out.allDay) {
    const s = start.slice(0, 10), e = (end || start).slice(0, 10);
    if (!realDate(s) || !realDate(e)) throw bad('An all-day event needs dates like 2026-12-31');
    if (e < s) throw bad('It ends before it starts');
    out.start = s; out.end = e;
  } else {
    if (!WALL.test(start) || !realDate(start.slice(0, 10)) || +start.slice(11, 13) > 23 || +start.slice(14) > 59) throw bad('Give a start like 2026-12-31T15:00');
    const e = end || new Date(naive(start) + 3600000).toISOString().slice(0, 16);
    if (!WALL.test(e) || !realDate(e.slice(0, 10)) || +e.slice(11, 13) > 23 || +e.slice(14) > 59) throw bad('Give an end like 2026-12-31T16:00');
    if (naive(e) <= naive(start)) throw bad('It ends before it starts');
    out.start = start; out.end = e;
  }
  if (daysBetween(out.start.slice(0, 10), out.end.slice(0, 10)) > LIMITS.spanDays) throw bad(`One event lasts ${LIMITS.spanDays} days at most; make it repeat instead`);

  out.repeat = checkRepeat(pick('repeat'), out.start.slice(0, 10));
  const skip = pick('skip') || [];
  if (!Array.isArray(skip) || skip.length > LIMITS.skip || !skip.every(realDate)) throw bad('skip is a list of dates');
  // A skipped day only means something while the event repeats, and from the same first day.
  out.skip = out.repeat && (!old || old.start.slice(0, 10) === out.start.slice(0, 10)) ? [...new Set(skip)].sort() : [];

  out.links = has('links') ? await checkLinks(user, raw.links, prisma) : (old?.links || []);
  out.people = has('people') ? await checkPeople(raw.people, prisma) : (old?.people || []);
  const remind = pick('remind') || [];
  if (!Array.isArray(remind) || remind.length > LIMITS.remind || !remind.every(m => REMIND.includes(Number(m)))) throw bad('Pick reminders from the list');
  out.remind = [...new Set(remind.map(Number))].sort((a, b) => a - b);
  const channel = pick('channelId');
  if (channel == null || channel === '') out.channelId = null;
  else {
    // A channel link pasted from Discord works too: the last number in it is the channel.
    const id = String(channel).trim().match(/(\d{17,20})\/?$/)?.[1] || String(channel).trim();
    if (!DISCORD_ID.test(id)) throw bad('A Discord channel is its ID (17 to 20 digits) or its link');
    out.channelId = id;
  }
  return out;
}

// ── reading ──

const eventView = r => ({
  id: r.id, spaceId: r.spaceId, title: r.title, notes: r.notes || '', kind: r.kind, allDay: !!r.allDay,
  start: r.start, end: r.end, tz: r.tz, repeat: json(r.repeat) || null, skip: json(r.skip) || [],
  links: json(r.links) || [], people: json(r.people) || [], remind: json(r.remind) || [], channelId: r.channelId || null,
  createdBy: r.createdBy || null, updatedBy: r.updatedBy || null, createdAt: r.createdAt, updatedAt: r.updatedAt,
});

/** The teamspaces you can see, with your role in each. */
async function visibleSpaces(user, prisma) {
  return new Map((await P.spaces(user, prisma)).map(s => [s.id, s]));
}

async function eventRow(id, prisma) {
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE id = $1 AND "archivedAt" IS NULL`, String(id || ''));
  if (!r) throw new PlanError(404, 'That event is not on the calendar any more');
  return r;
}

/** What links point at, for showing them: page titles and icons, card names and progress. Only what you may see. */
async function linkDetails(user, events, prisma) {
  const pageIds = [...new Set(events.flatMap(e => e.links.filter(l => l.kind === 'page').map(l => l.id)))];
  const cardRefs = [...new Set(events.flatMap(e => e.links.filter(l => l.kind === 'card').map(l => l.id)))];
  const pages = {};
  if (pageIds.length) {
    const rows = await prisma.$queryRawUnsafe(`SELECT p.id, p.title, p.icon, p."spaceId" FROM "PlanPage" p JOIN "PlanSpace" s ON s.id = p."spaceId"
      LEFT JOIN "PlanSpaceMember" m ON m."spaceId" = s.id AND m."userId" = $2
      WHERE p.id = ANY($1::text[]) AND p."archivedAt" IS NULL AND NOT s.archived AND ($3 OR m.role IS NOT NULL)`, pageIds, String(user?.id || ''), isSiteAdmin(user));
    for (const r of rows) pages[r.id] = { id: r.id, title: r.title, icon: r.icon || null, spaceId: r.spaceId };
  }
  const cards = {};
  for (const c of await P.cards(user, cardRefs, prisma)) cards[c.ref.toUpperCase()] = c;
  return { pages, cards };
}

/**
 * What is on between two dates: events (each time it happens) in the teamspaces you can see, and
 * the dates in Planning databases' Date properties.
 */
async function range(user, { from, to } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!realDate(from) || !realDate(to) || to < from) throw bad('from and to are dates like 2026-12-01, from first');
  if (daysBetween(from, to) > LIMITS.rangeDays) throw bad(`Ask for ${LIMITS.rangeDays} days at most`);
  const spaces = await visibleSpaces(user, prisma);
  const ids = [...spaces.keys()];
  if (!ids.length) return { events: [], dates: [], ...await linkDetails(user, [], prisma) };

  const lead = addDays(from, -(LIMITS.spanDays + 2)), tail = addDays(to, 2);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE "spaceId" = ANY($1::text[]) AND "archivedAt" IS NULL
      AND "start" <= $3 AND ("repeat" IS NOT NULL OR "end" >= $2)
      AND ("repeat" IS NULL OR "repeat"->>'until' IS NULL OR "repeat"->>'until' >= $2)
    ORDER BY "start"`, ids, lead, `${tail}T99`);
  const events = [];
  for (const r of rows) {
    const ev = eventView(r);
    for (const o of occurrences(ev, from, to)) events.push({ ...ev, on: o.on, start: o.start, end: o.end, first: ev.start, last: ev.end });
  }
  const shown = rows.map(eventView);
  return { events, dates: await databaseDates(user, ids, from, to, prisma), ...await linkDetails(user, shown, prisma) };
}

/** Rows of databases whose Date properties fall between two dates. */
async function databaseDates(user, spaceIds, from, to, prisma) {
  const dbs = await prisma.$queryRawUnsafe(`SELECT id, "spaceId", title, icon, schema FROM "PlanPage"
    WHERE kind = 'database' AND "archivedAt" IS NULL AND "spaceId" = ANY($1::text[])`, spaceIds);
  const dateProps = new Map();
  for (const d of dbs) {
    const props = (json(d.schema)?.properties || []).filter(p => p.type === 'date');
    if (props.length) dateProps.set(d.id, { db: d, props: new Map(props.map(p => [p.id, p])) });
  }
  if (!dateProps.size) return [];
  const rows = await prisma.$queryRawUnsafe(`SELECT p.id, p.title, p.icon, p."parentId", kv.key, kv.value FROM "PlanPage" p, jsonb_each_text(p.props) kv
    WHERE p."parentId" = ANY($1::text[]) AND p."archivedAt" IS NULL AND kv.value >= $2 AND kv.value <= $3
    ORDER BY kv.value, p.sort LIMIT 2000`, [...dateProps.keys()], from, to);
  const out = [];
  for (const r of rows) {
    const d = dateProps.get(r.parentId);
    const prop = d?.props.get(r.key);
    if (!prop || !realDate(r.value)) continue;
    out.push({
      rowId: r.id, title: r.title, icon: r.icon || null, date: r.value,
      databaseId: d.db.id, databaseTitle: d.db.title, databaseIcon: d.db.icon || null, spaceId: d.db.spaceId, propId: prop.id, propName: prop.name,
    });
  }
  return out;
}

async function getEvent(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await eventRow(id, prisma);
  const role = await P.roleIn(user, r.spaceId, prisma).catch(() => null);
  if (!role) throw new PlanError(404, 'That event is not on the calendar any more');
  const ev = eventView(r);
  const today = iso(Date.now());
  const next = occurrences(ev, today, addDays(today, LIMITS.rangeDays), { cap: 1 })[0] || null;
  return { ...ev, role, next, ...await linkDetails(user, [ev], prisma) };
}

/** Several events by id, for the chips that mention them in pages: name, kind and when it next happens. */
async function lookup(user, ids, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const list = [...new Set((ids || []).map(String))].slice(0, 100);
  if (!list.length) return [];
  const spaces = await visibleSpaces(user, prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE id = ANY($1::text[]) AND "archivedAt" IS NULL`, list);
  const today = iso(Date.now());
  return rows.filter(r => spaces.has(r.spaceId)).map(r => {
    const ev = eventView(r);
    const next = occurrences(ev, today, addDays(today, LIMITS.rangeDays), { cap: 1 })[0] || null;
    const last = next ? null : { on: ev.start.slice(0, 10), start: ev.allDay ? ev.start : instantOf(ev.start, ev.tz).toISOString() };
    return { id: ev.id, title: ev.title, kind: ev.kind, allDay: ev.allDay, repeat: ev.repeat, spaceId: ev.spaceId, next, last };
  });
}

/** The events that point at a page: the ones still to come first, then the last few that are over. */
async function ofPage(user, pageId, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [p] = await prisma.$queryRawUnsafe(`SELECT "spaceId" FROM "PlanPage" WHERE id = $1`, String(pageId || ''));
  if (!p || !(await P.roleIn(user, p.spaceId, prisma).catch(() => null))) throw new PlanError(404, 'No such page');
  const spaces = await visibleSpaces(user, prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE "archivedAt" IS NULL AND "links" @> $1::jsonb`, JSON.stringify([{ kind: 'page', id: String(pageId) }]));
  return (await lookup(user, rows.filter(r => spaces.has(r.spaceId)).map(r => r.id), prisma))
    .sort((a, b) => (!!b.next - !!a.next) || String(a.next?.start || '').localeCompare(String(b.next?.start || '')) || String(b.last?.start || '').localeCompare(String(a.last?.start || '')));
}

/** Upcoming events whose names have these words, for the @ menu. */
async function search(user, q, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  const ids = [...(await visibleSpaces(user, prisma)).keys()];
  if (!ids.length) return [];
  const like = words.map((_, i) => `lower(title) LIKE $${i + 2}`).join(' AND ') || 'true';
  const rows = await prisma.$queryRawUnsafe(`SELECT id FROM "CalEvent" WHERE "archivedAt" IS NULL AND "spaceId" = ANY($1::text[]) AND ${like}
    ORDER BY "updatedAt" DESC LIMIT 30`, ids, ...words.map(w => `%${w}%`));
  const found = await lookup(user, rows.map(r => r.id), prisma);
  return found.sort((a, b) => (!!b.next - !!a.next) || String(a.next?.start || '').localeCompare(String(b.next?.start || ''))).slice(0, 6);
}

// ── changing ──

async function createEvent(user, raw = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const spaceId = String(raw.spaceId || '');
  await need(user, spaceId, prisma);
  const ev = await checkEvent(user, raw, null, prisma);
  const id = newId();
  await prisma.$executeRawUnsafe(`INSERT INTO "CalEvent" (id, "spaceId", title, notes, kind, "allDay", start, "end", tz, repeat, skip, links, people, remind, "channelId", "createdBy", "updatedBy")
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15, $16, $16)`,
  id, spaceId, ev.title, ev.notes, ev.kind, ev.allDay, ev.start, ev.end, ev.tz, ev.repeat ? JSON.stringify(ev.repeat) : null,
  JSON.stringify(ev.skip), JSON.stringify(ev.links), JSON.stringify(ev.people), JSON.stringify(ev.remind), ev.channelId, user?.name || null);
  return getEvent(user, id, prisma);
}

async function need(user, spaceId, prisma) {
  const role = await P.roleIn(user, spaceId, prisma).catch(() => null);
  if (!role) throw new PlanError(404, 'No such teamspace');
  if (role === 'viewer') throw new PlanError(403, 'You can read this teamspace but not change it');
  return role;
}

/**
 * A change. Moving it to another teamspace needs editing in both. A repeating event's one day is
 * skipped with { skipOn: date }, and brought back with { unskipOn: date }.
 */
async function updateEvent(user, id, raw = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await eventRow(id, prisma);
  await need(user, r.spaceId, prisma);
  const old = eventView(r);
  const spaceId = raw.spaceId !== undefined ? String(raw.spaceId) : r.spaceId;
  if (spaceId !== r.spaceId) await need(user, spaceId, prisma);
  const body = { ...raw };
  if (raw.skipOn !== undefined || raw.unskipOn !== undefined) {
    const skip = new Set(old.skip);
    if (raw.skipOn) { if (!realDate(raw.skipOn)) throw bad('skipOn is a date'); skip.add(raw.skipOn); }
    if (raw.unskipOn) skip.delete(raw.unskipOn);
    body.skip = [...skip];
  }
  const ev = await checkEvent(user, body, old, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "CalEvent" SET "spaceId" = $2, title = $3, notes = $4, kind = $5, "allDay" = $6, start = $7, "end" = $8, tz = $9,
      repeat = $10::jsonb, skip = $11::jsonb, links = $12::jsonb, people = $13::jsonb, remind = $14::jsonb, "channelId" = $15, "updatedBy" = $16, "updatedAt" = now()
    WHERE id = $1`, id, spaceId, ev.title, ev.notes, ev.kind, ev.allDay, ev.start, ev.end, ev.tz, ev.repeat ? JSON.stringify(ev.repeat) : null,
  JSON.stringify(ev.skip), JSON.stringify(ev.links), JSON.stringify(ev.people), JSON.stringify(ev.remind), ev.channelId, user?.name || null);
  return { ...await getEvent(user, id, prisma), movedFrom: spaceId !== r.spaceId ? r.spaceId : null };
}

async function deleteEvent(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const r = await eventRow(id, prisma);
  await need(user, r.spaceId, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "CalEvent" SET "archivedAt" = now(), "archivedBy" = $2 WHERE id = $1`, id, user?.name || null);
  return { id, spaceId: r.spaceId };
}

/** Back from being deleted (the Undo after deleting). */
async function restoreEvent(user, id, prisma = getPrisma()) {
  await ensureSchema(prisma);
  const [r] = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE id = $1 AND "archivedAt" IS NOT NULL`, String(id || ''));
  if (!r) throw new PlanError(404, 'That event is not in the deleted ones');
  await need(user, r.spaceId, prisma);
  await prisma.$executeRawUnsafe(`UPDATE "CalEvent" SET "archivedAt" = NULL, "archivedBy" = NULL WHERE id = $1`, id);
  return getEvent(user, id, prisma);
}

// ── reminders ──

const KIND_WORDS = { release: 'Release', event: 'Live event', maintenance: 'Maintenance', shop: 'Shop rotation', playtest: 'Playtest', meeting: 'Meeting', deadline: 'Deadline', marketing: 'Marketing', other: 'Event' };

/** The reminders due at `now` that have not been sent: { ev, on, minutes, at }. */
async function dueReminders(prisma = getPrisma(), now = new Date()) {
  await ensureSchema(prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE "archivedAt" IS NULL AND jsonb_array_length("remind") > 0
    AND (jsonb_array_length("people") > 0 OR "channelId" IS NOT NULL)`);
  const today = iso(now.getTime());
  const out = [];
  for (const r of rows) {
    const ev = eventView(r);
    const longest = Math.max(...ev.remind);
    for (const o of occurrences(ev, addDays(today, -2), addDays(today, Math.ceil(longest / 1440) + 2))) {
      for (const minutes of ev.remind) {
        const at = remindAt(ev, o.on, minutes);
        if (at <= now && now - at < GRACE_MS) out.push({ ev, on: o.on, minutes, at, start: o.start, end: o.end });
      }
    }
  }
  if (!out.length) return [];
  const sent = await prisma.$queryRawUnsafe(`SELECT "eventId", "on", minutes FROM "CalReminderSent" WHERE "eventId" = ANY($1::text[])`, [...new Set(out.map(x => x.ev.id))]);
  const done = new Set(sent.map(s => `${s.eventId}|${s.on}|${s.minutes}`));
  return out.filter(x => !done.has(`${x.ev.id}|${x.on}|${x.minutes}`));
}

const before = m => (m === 0 ? 'now' : m < 60 ? `in ${m} minutes` : m < 1440 ? `in ${m / 60} hour${m === 60 ? '' : 's'}` : m < 10080 ? `in ${m / 1440} day${m === 1440 ? '' : 's'}` : 'in a week');

/** Sends what is due through the bot, marking each sent first so two checks can't both send it. */
async function sendReminders(prisma = getPrisma(), now = new Date(), deliver = require('./discord-notifier').calendarReminder) {
  const due = await dueReminders(prisma, now);
  const base = (process.env.DASHBOARD_URL || 'https://aedevtrack.netlify.app').replace(/\/+$/, '');
  let sent = 0;
  for (const d of due) {
    const claimed = await prisma.$executeRawUnsafe(`INSERT INTO "CalReminderSent" ("eventId", "on", minutes) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, d.ev.id, d.on, d.minutes);
    if (!claimed) continue;
    const people = d.ev.people.length
      ? await prisma.$queryRawUnsafe(`SELECT "discordId" FROM "User" WHERE id = ANY($1::text[]) AND "discordId" IS NOT NULL`, d.ev.people).catch(() => [])
      : [];
    const pages = d.ev.links.filter(l => l.kind === 'page').map(l => l.id);
    const pageRows = pages.length ? await prisma.$queryRawUnsafe(`SELECT id, title FROM "PlanPage" WHERE id = ANY($1::text[]) AND "archivedAt" IS NULL`, pages) : [];
    const payload = {
      title: d.ev.title, kind: KIND_WORDS[d.ev.kind] || 'Event', allDay: d.ev.allDay, soon: before(d.minutes),
      start: d.start, end: d.end, tz: d.ev.tz, notes: d.ev.notes.slice(0, 500),
      url: `${base}/calendar?event=${encodeURIComponent(d.ev.id)}&on=${d.on}`,
      links: [
        ...pageRows.map(p => ({ label: p.title || 'Untitled', url: `${base}/planning/p/${encodeURIComponent(p.id)}` })),
        ...d.ev.links.filter(l => l.kind === 'card').map(l => ({ label: l.id, url: `${base}/assets?card=${encodeURIComponent(l.id)}` })),
      ].slice(0, 8),
      userIds: people.map(p => p.discordId), channelId: d.ev.channelId,
    };
    try {
      await deliver(payload);
      sent++;
    } catch (err) {
      console.error(`[Calendar] Reminder for "${d.ev.title}" on ${d.on} was not sent:`, err.message);
    }
  }
  return sent;
}

let timer = null;
function start(prisma) {
  if (timer || process.env.CALENDAR_REMINDERS === 'false') return;
  const tick = () => sendReminders(prisma || getPrisma()).catch(err => console.error('[Calendar] Reminder check failed:', err.message));
  timer = setInterval(tick, 60 * 1000);
  timer.unref?.();
  setTimeout(tick, 20 * 1000).unref?.();
}

// ── the feed for other calendar apps ──

async function feedToken(user, { reset = false } = {}, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!user?.id) throw new PlanError(401, 'Sign in first');
  if (!reset) {
    const [row] = await prisma.$queryRawUnsafe(`SELECT token FROM "CalFeed" WHERE "userId" = $1`, String(user.id));
    if (row) return row.token;
  }
  const token = crypto.randomBytes(24).toString('base64url');
  await prisma.$executeRawUnsafe(`INSERT INTO "CalFeed" ("userId", token) VALUES ($1, $2) ON CONFLICT ("userId") DO UPDATE SET token = EXCLUDED.token, "createdAt" = now()`, String(user.id), token);
  return token;
}

/** Whose feed a token is, as long as they can still open Planning; null otherwise. */
async function feedUser(token, prisma = getPrisma()) {
  await ensureSchema(prisma);
  if (!/^[\w-]{20,64}$/.test(String(token || ''))) return null;
  const [u] = await prisma.$queryRawUnsafe(`SELECT u.id, u.name, u.role, u."pageAccess" FROM "CalFeed" f JOIN "User" u ON u.id = f."userId" WHERE f.token = $1`, token);
  if (!u) return null;
  const user = { id: u.id, name: u.name, role: u.role };
  const access = Array.isArray(u.pageAccess) ? u.pageAccess : [];
  return hasRole(user, ['admin', 'planner']) || access.includes('planning') ? user : null;
}

const icsText = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsDate = d => d.replace(/-/g, '');
const icsWall = w => `${w.replace(/[-:]/g, '')}00`;
const icsStamp = date => `${date.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
// Lines longer than 75 octets are folded, as the format asks.
function fold(line) {
  const out = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 74;
    while (Buffer.byteLength(rest.slice(0, cut)) > 74) cut--;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
}

function rrule(ev) {
  const r = ev.repeat;
  if (!r) return null;
  const parts = [`FREQ=${r.freq.toUpperCase()}`];
  if (r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  const DAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
  if (r.freq === 'weekly') parts.push(`BYDAY=${r.days.map(d => DAY[d]).join(',')}`);
  if (r.freq === 'monthly' && r.by === 'weekday') {
    const day = +ev.start.slice(8, 10), nth = Math.ceil(day / 7);
    parts.push(`BYDAY=${nth >= 5 ? -1 : nth}${DAY[weekday(ev.start.slice(0, 10))]}`);
  }
  if (r.until) parts.push(ev.allDay ? `UNTIL=${icsDate(r.until)}` : `UNTIL=${icsStamp(instantOf(`${r.until}T23:59`, ev.tz))}`);
  return `RRULE:${parts.join(';')}`;
}

/** Your calendar as an .ics file: the events you can see, and the database dates from two months back to a year ahead. */
async function feed(user, prisma = getPrisma(), now = new Date()) {
  const spaces = await visibleSpaces(user, prisma);
  const ids = [...spaces.keys()];
  const base = (process.env.DASHBOARD_URL || 'https://aedevtrack.netlify.app').replace(/\/+$/, '');
  const stamp = icsStamp(now);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DevTrack//Planning calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:DevTrack', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  if (ids.length) {
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "CalEvent" WHERE "spaceId" = ANY($1::text[]) AND "archivedAt" IS NULL ORDER BY start`, ids);
    for (const r of rows) {
      const ev = eventView(r);
      const space = spaces.get(ev.spaceId);
      lines.push('BEGIN:VEVENT', `UID:${ev.id}@devtrack`, `DTSTAMP:${stamp}`, `LAST-MODIFIED:${icsStamp(new Date(ev.updatedAt))}`);
      if (ev.allDay) lines.push(`DTSTART;VALUE=DATE:${icsDate(ev.start)}`, `DTEND;VALUE=DATE:${icsDate(addDays(ev.end, 1))}`);
      else lines.push(`DTSTART;TZID=${ev.tz}:${icsWall(ev.start)}`, `DTEND;TZID=${ev.tz}:${icsWall(ev.end)}`);
      const rule = rrule(ev);
      if (rule) lines.push(rule);
      for (const on of ev.skip) lines.push(ev.allDay ? `EXDATE;VALUE=DATE:${icsDate(on)}` : `EXDATE;TZID=${ev.tz}:${icsWall(`${on}${ev.start.slice(10)}`)}`);
      lines.push(`SUMMARY:${icsText(ev.title)}`, `CATEGORIES:${icsText(KIND_WORDS[ev.kind] || 'Event')},${icsText(space?.name || '')}`,
        `URL:${base}/calendar?event=${encodeURIComponent(ev.id)}`);
      if (ev.notes) lines.push(`DESCRIPTION:${icsText(ev.notes)}`);
      lines.push('END:VEVENT');
    }
    const today = iso(now.getTime());
    for (const d of await databaseDates(user, ids, addDays(today, -60), addDays(today, 365), prisma)) {
      lines.push('BEGIN:VEVENT', `UID:${d.rowId}-${d.propId}@devtrack`, `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${icsDate(d.date)}`, `DTEND;VALUE=DATE:${icsDate(addDays(d.date, 1))}`,
        `SUMMARY:${icsText(`${d.title || 'Untitled'} · ${d.propName}`)}`, `CATEGORIES:${icsText(d.databaseTitle || 'Database')}`,
        `URL:${base}/planning/p/${encodeURIComponent(d.rowId)}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
    }
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

module.exports = {
  KINDS, REMIND, LIMITS, ensureSchema, occurrences, repeatDays, instantOf, remindAt,
  range, getEvent, lookup, ofPage, search, createEvent, updateEvent, deleteEvent, restoreEvent,
  dueReminders, sendReminders, start, feedToken, feedUser, feed,
};
