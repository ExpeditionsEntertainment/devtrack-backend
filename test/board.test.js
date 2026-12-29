// The Assets board: the one-time copy from Linear, cards, tasks and subtasks, updates, sorting, Send to Assets,
// images, notes, check-ins, the updates from Discord, the daily DM, the Developers tab.
// Linear and Claude are stand-ins; the database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

// Times without a zone come back from PGlite as local time; the servers run in UTC, and so do these tests.
process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const B = require('../src/board/board');
const T = require('../src/board/triage');
const I = require('../src/board/import-linear');
const devs = require('../src/devs');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  // The dashboard's older "Board Tasks" feature has its own "BoardTask" table in the same database;
  // the Assets board must not trip over it (it did, on its first deploy).
  await pg.exec(`CREATE TABLE "BoardTask" ("id" TEXT NOT NULL PRIMARY KEY, "title" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'todo')`);
  await pg.exec(`INSERT INTO "BoardTask" (id, title) VALUES ('old-1', 'An old board task')`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

const NOW = new Date('2026-11-13T15:00:00Z');
const ago = days => new Date(NOW - days * 86400000).toISOString();
let n = 0;
const issue = (title, type, parent, extra = {}) => ({
  id: `id-${++n}`, identifier: `ASS-${n}`, title, url: `https://linear.app/x/ASS-${n}`, description: '', createdAt: ago(20), updatedAt: ago(10),
  startedAt: type === 'started' ? ago(5) : null, completedAt: type === 'completed' ? ago(1) : null,
  state: { name: { started: 'In Progress', completed: 'Done', unstarted: 'Todo', backlog: 'Backlog', canceled: 'Canceled' }[type], type },
  parent: parent ? { id: parent.id, identifier: parent.identifier } : null, project: { name: 'Winter Update [6.0]' },
  labels: { nodes: [] }, comments: { nodes: [] }, ...extra,
});

function fakeLinear() {
  n = 0;
  const units = issue('Units', 'backlog');
  const rukia = issue('Rukia', 'backlog', units, { description: '[https://app.notion.com/p/Rukia-9c4c](<https://app.notion.com/p/Rukia-9c4c>)', labels: { nodes: [{ name: 'MYTHIC', parent: { name: 'Rarity' } }] } });
  const texture = issue('Texture - Ruku', 'started', rukia);
  const shiny = issue('Shiny', 'backlog', texture);
  const mesh = issue('Mesh - Lyft', 'completed', rukia, { comments: { nodes: [{ body: 'Files: [rukia.fbx](https://uploads.linear.app/a/b/rukia.fbx)', createdAt: ago(1), user: { name: 'Anime Expeditions' } }] } });
  const aura = issue('Aura', 'backlog', rukia);
  const vfx = issue('VFX - Mauwiscool', 'started', rukia, { startedAt: ago(0.5) });
  const icons = issue('Equipment & Evo Item Icons - Lyft', 'completed', rukia);
  const anim = issue('Animations', 'unstarted', rukia);
  const dropped = issue('Old idea', 'canceled', rukia);
  return { all: [units, rukia, texture, shiny, mesh, aura, vfx, icons, anim, dropped], rukia, texture, shiny, mesh, aura, vfx, icons };
}

async function setup() {
  const prisma = await createDb();
  await devs.create({ name: 'Ruku', discordUserId: '111111111111111111', channelId: '222222222222222222' }, prisma);
  await devs.create({ name: 'Lyft', discordUserId: '333333333333333333' }, prisma);
  await devs.create({ name: 'Mauwiscool' }, prisma);
  const L = fakeLinear();
  const r = await I.importOnce(prisma, async () => L.all);
  return { prisma, L, r };
}

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40)]);
const rukiaOf = b => b.cards.find(c => c.name === 'Rukia');

test('the one-time copy from Linear: cards, tasks, subtasks, statuses, devs, updates; Icons renamed with its subtasks', async () => {
  const { prisma, L, r } = await setup();
  assert.deepEqual([r.cards, r.updates], [1, 1]);
  const b = await B.board(prisma, NOW);
  assert.equal(b.cards.length, 1, 'only the units under "Units"');
  const u = rukiaOf(b);
  assert.equal(u.id, L.rukia.id, 'keeps its id, so images and notes stay attached');
  assert.equal(u.identifier, L.rukia.identifier);
  assert.equal(u.kind, 'unit');
  assert.equal(u.rarity, 'MYTHIC');
  assert.equal(u.update.name, 'Winter Update [6.0]');
  assert.match(u.notionUrl, /notion\.com\/p\/Rukia/);
  // Untasked first, then in progress, then done; each in the template's order.
  assert.deepEqual(u.tasks.map(t => [t.name, t.status]), [
    ['Animations', 'untasked'], ['Aura', 'untasked'], ['Texture', 'in_progress'], ['VFX', 'in_progress'], ['Mesh', 'done'], ['Icons', 'done'],
  ]);
  const tex = u.tasks.find(t => t.name === 'Texture');
  assert.equal(tex.dev.name, 'Ruku');
  assert.equal(tex.subtasks[0].name, 'Shiny');
  assert.equal(tex.needsCheckin, true, 'five days quiet, the default is two');
  assert.equal(u.tasks.find(t => t.name === 'VFX').needsCheckin, false, 'started half a day ago');
  const icons = u.tasks.find(t => t.name === 'Icons');
  assert.deepEqual(icons.subtasks.map(s => [s.name, s.status, s.devName]), [['Equipment', 'done', 'Lyft'], ['Evo Item', 'done', 'Lyft']]);
  assert.deepEqual(u.tasks.find(t => t.name === 'Mesh').deliveries[0].files, ['rukia.fbx'], 'files sent to Linear are kept as a delivery');
  assert.deepEqual(b.counts, { untasked: 3, in_progress: 2, blocked: 0, done: 4, imported: 0, checkin: 1 });

  const [old] = await prisma.$queryRawUnsafe(`SELECT title FROM "BoardTask" WHERE id = 'old-1'`);
  assert.equal(old.title, 'An old board task', 'the other feature\'s table is left alone');

  // Once only: a second start copies nothing.
  assert.equal(await I.importOnce(prisma, async () => { throw new Error('should not be asked'); }), null);

  // A check-in stops the reminder for a day.
  await B.addActivity(L.texture.id, 'checkin', { by: 'Alex', at: NOW }, prisma);
  assert.equal((await B.board(prisma, NOW)).counts.checkin, 0);
  await B.setSettings({ checkInDays: 7 }, prisma);
  await assert.rejects(B.setSettings({ checkInDays: 0 }, prisma), /1 to 30/);
  await assert.rejects(B.setSettings({ timezone: 'Mars/Base' }, prisma), /time zone/);
  await assert.rejects(B.setSettings({ extraChannels: ['general'] }, prisma), /channel IDs/);
});

test('no Linear key and nothing to copy: the board starts empty', async () => {
  const prisma = await createDb();
  delete process.env.LINEAR_API_KEY;
  assert.equal(await I.importOnce(prisma), null);
  assert.equal((await B.board(prisma, NOW)).cards.length, 0);
});

test('new cards start from the unit template; tasks and subtasks can be added, renamed and removed', async () => {
  const { prisma } = await setup();
  const upd = await B.createUpdate('Update 7', prisma);
  await assert.rejects(B.createUpdate('update 7', prisma), /already an update/);
  const card = await B.createCard({ name: 'Doumo', updateId: upd.id, rarity: 'Secret' }, 'Alex', prisma);
  assert.match(card.identifier, /^ASS-\d+$/);
  let b = await B.board(prisma, NOW);
  let doumo = b.cards.find(c => c.id === card.id);
  assert.deepEqual(doumo.tasks.map(t => t.name), ['Concept Art', 'Animations', 'Mesh', 'Shiny Mesh', 'Icons', 'VFX', 'Cosmetic']);
  assert.deepEqual(doumo.tasks.find(t => t.name === 'Mesh').subtasks.map(s => s.name), ['Texture', 'Aura']);
  assert.deepEqual(doumo.tasks.find(t => t.name === 'Shiny Mesh').subtasks.map(s => s.name), ['Shiny Texture', 'Shiny Aura']);
  assert.deepEqual(doumo.tasks.find(t => t.name === 'Icons').subtasks.map(s => s.name), ['Equipment', 'Evo Item']);
  assert.equal(doumo.update.name, 'Update 7');
  assert.equal(b.updates.find(u => u.id === upd.id).cards, 1);

  const icons = doumo.tasks.find(t => t.name === 'Icons');
  const title = await B.addTask(card.id, { name: 'Title Card', parentId: icons.id }, 'Alex', prisma);
  const deeper = await B.addTask(card.id, { name: 'Deeper', parentId: title.id }, 'Alex', prisma);
  await assert.rejects(B.addTask(card.id, { name: 'Deepest', parentId: deeper.id }, 'Alex', prisma), /subtasks of its own/);
  await B.renameTask(title.identifier, 'Title', 'Alex', prisma);
  const extra = await B.addTask(card.id, { name: 'Emotes' }, 'Alex', prisma);
  b = await B.board(prisma, NOW);
  doumo = b.cards.find(c => c.id === card.id);
  assert.deepEqual(doumo.tasks.find(t => t.name === 'Icons').subtasks.map(s => s.name), ['Equipment', 'Evo Item', 'Title']);
  assert.equal(doumo.tasks.at(-1).name, 'Emotes', 'tasks outside the template go after it');
  await B.removeTask(icons.id, prisma);
  b = await B.board(prisma, NOW);
  assert.equal(b.cards.find(c => c.id === card.id).tasks.some(t => t.name === 'Icons'), false);
  await B.removeTask(extra.id, prisma);

  // A blank card that isn't a unit, and filtering by update is the page's: removing an update keeps its cards.
  const other = await B.createCard({ name: 'Lobby props', kind: 'other' }, 'Alex', prisma);
  assert.equal((await B.board(prisma, NOW)).cards.find(c => c.id === other.id).tasks.length, 0);
  await B.removeUpdate(upd.id, prisma);
  assert.equal((await B.board(prisma, NOW)).cards.find(c => c.id === card.id).update, null);
  await B.archiveCard(card.identifier, prisma);
  assert.equal((await B.board(prisma, NOW)).cards.some(c => c.id === card.id), false);
});

test('statuses are DevTrack\'s own, re-sort the card, and land in the history', async () => {
  const { prisma, L } = await setup();
  await assert.rejects(B.setStatus(L.aura.identifier, 'in_progress', null, 'Alex', prisma), /Pick a developer/);
  await assert.rejects(B.setStatus(L.aura.identifier, 'paused', null, 'Alex', prisma), /status must be/);
  const lyft = (await devs.list(prisma)).find(d => d.name === 'Lyft');
  await B.setStatus(L.aura.identifier, 'in_progress', lyft.id, 'Alex', prisma);
  let u = rukiaOf(await B.board(prisma, NOW));
  const aura = u.tasks.find(t => t.name === 'Aura');
  assert.equal(aura.status, 'in_progress');
  assert.equal(aura.devName, 'Lyft');
  assert.ok(aura.startedAt);
  assert.deepEqual(u.tasks.map(t => t.name).slice(0, 4), ['Animations', 'Texture', 'Aura', 'VFX'], 'in progress, after untasked, in template order');
  // A subtask is tracked on its own.
  await B.setStatus(L.shiny.identifier, 'done', null, 'Alex', prisma);
  u = rukiaOf(await B.board(prisma, NOW));
  assert.equal(u.tasks.find(t => t.name === 'Texture').subtasks[0].status, 'done');
  assert.equal(u.tasks.find(t => t.name === 'Texture').status, 'in_progress');
  await B.setStatus(L.aura.identifier, 'untasked', null, 'Alex', prisma);
  u = rukiaOf(await B.board(prisma, NOW));
  assert.equal(u.tasks.find(t => t.name === 'Aura').devName, null, 'untasked takes the dev off');
  const h = await B.history(L.aura.identifier, prisma);
  assert.deepEqual(h.events.map(e => [e.from, e.to, e.dev, e.by]), [['in_progress', 'untasked', 'Lyft', 'Alex'], ['untasked', 'in_progress', 'Lyft', 'Alex']]);
});

test('imported: past done, keeps who did it and the day it was finished, counted, sorted last, and left alone by Discord', async () => {
  const { prisma, L } = await setup();
  const ruku = (await devs.list(prisma)).find(d => d.name === 'Ruku');
  await B.setStatus(L.texture.identifier, 'done', null, 'Alex', prisma);
  const doneAt = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture').completedAt;
  await B.setStatus(L.texture.identifier, 'imported', null, 'Alex', prisma);
  let u = rukiaOf(await B.board(prisma, NOW));
  const tex = u.tasks.find(t => t.name === 'Texture');
  assert.deepEqual([tex.status, tex.devName, tex.completedAt], ['imported', 'Ruku', doneAt], 'done → imported keeps the dev and the day');
  assert.equal(u.tasks.at(-1).name, 'Texture', 'imported sorts to the bottom');
  assert.equal(u.counts.imported, 1);
  // Straight from untasked works too, and gets a finish day.
  await B.setStatus(L.aura.identifier, 'imported', null, 'Alex', prisma);
  u = rukiaOf(await B.board(prisma, NOW));
  assert.ok(u.tasks.find(t => t.name === 'Aura').completedAt);
  // Finished, like done: not offered in search or as a parent for a new subtask.
  assert.equal((await B.search('rukia texture', {}, prisma)).some(t => t.name === 'Texture'), false);
  assert.equal((await B.parentsFor({ names: ['rukia'] }, prisma)).some(t => t.name === 'Texture'), false);
  // A link sent for it later is saved, and it stays imported.
  const r = await B.deliver(L.texture.identifier, { url: 'https://discord.com/channels/1/2/3', devId: ruku.id, by: 'Alex' }, prisma);
  assert.deepEqual([r.was, r.task.status], ['imported', 'imported']);
  const h = await B.history(L.texture.identifier, prisma);
  assert.deepEqual(h.events.slice(0, 2).map(e => [e.from, e.to]), [['done', 'imported'], ['in_progress', 'done']]);
});

test('Send to Assets: a link to the message, the files named, the task done and the dev on it; search and a dev\'s tasks for Discord', async () => {
  const { prisma, L } = await setup();
  const ruku = (await devs.list(prisma)).find(d => d.name === 'Ruku');
  const mine = await B.tasksOf(ruku.id, prisma, NOW);
  assert.deepEqual(mine.map(t => t.label), ['Rukia › Texture', 'Rukia › Texture › Shiny'], 'in progress first, with its open subtasks');
  assert.deepEqual((await B.search('rukia shiny', {}, prisma)).map(t => t.label), ['Rukia › Texture › Shiny']);
  assert.deepEqual((await B.search(L.aura.identifier.split('-')[1], {}, prisma)).map(t => t.name), ['Aura'], 'just the number works');
  assert.equal((await B.search('mesh', {}, prisma)).length, 0, 'done ones only when asked for');
  assert.equal((await B.search('mesh', { withDone: true }, prisma)).length, 1);

  await assert.rejects(B.deliver(L.texture.id, { url: 'https://example.com/x' }, prisma), /Discord message/);
  const url = 'https://discord.com/channels/1/2/3';
  const r = await B.deliver(L.texture.identifier, { url, files: ['rukia_tex.png'], devId: ruku.id, by: 'Alex' }, prisma);
  assert.equal(r.was, 'in_progress');
  const tex = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture');
  assert.equal(tex.status, 'done');
  assert.deepEqual([tex.deliveries[0].url, tex.deliveries[0].files, tex.deliveries[0].devName], [url, ['rukia_tex.png'], 'Ruku']);
  assert.equal((await B.deliveriesOf(L.texture.identifier, prisma)).deliveries.length, 1);

  // Someone else's untasked task becomes theirs as it's delivered.
  const lyft = (await devs.list(prisma)).find(d => d.name === 'Lyft');
  await B.deliver(L.aura.id, { url, devId: lyft.id, by: 'Alex' }, prisma);
  const aura = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Aura');
  assert.deepEqual([aura.status, aura.devName], ['done', 'Lyft']);

  // Someone given a task from Discord who isn't listed yet is added.
  const added = await devs.forDiscord('555555555555555555', 'Nova', prisma);
  assert.equal(added.name, 'Nova');
  assert.equal((await devs.forDiscord('555555555555555555', 'Somebody else', prisma)).id, added.id);
  const named = await devs.forDiscord('666666666666666666', 'Mauwiscool', prisma);
  assert.equal(named.name, 'Mauwiscool', 'a listed name without a Discord account is them');
});

test('the Developers tab: working, free, quiet and away', async () => {
  const { prisma } = await setup();
  await devs.create({ name: 'Idle Ida', discordUserId: '444444444444444444' }, prisma);
  await T.addMessage({ id: '900000000000000020', channelId: '222222222222222222', authorId: '444444444444444444', authorName: 'Ida', content: 'hi', postedAt: ago(1) }, prisma);
  let b = await B.board(prisma, NOW);
  const state = name => b.devs.find(d => d.name === name).state;
  assert.equal(state('Ruku'), 'working');
  assert.equal(b.devs.find(d => d.name === 'Ruku').working[0].task, 'Texture');
  assert.equal(state('Idle Ida'), 'free', 'nothing in progress, but heard from yesterday');
  assert.equal(state('Lyft'), 'free', 'finished something yesterday');
  await B.setSettings({ quietDays: 1 }, prisma);
  b = await B.board(prisma, NOW);
  assert.equal(state('Lyft'), 'quiet');
  const ida = (await devs.list(prisma)).find(d => d.name === 'Idle Ida');
  await devs.update(ida.id, { away: true }, prisma);
  b = await B.board(prisma, NOW);
  assert.equal(state('Idle Ida'), 'away');
});

test('images: one base image per card, references on anything, links that only work signed', async () => {
  const { prisma, L } = await setup();
  await assert.rejects(B.addImage({ issueId: L.rukia.id, kind: 'base', data: Buffer.from('not an image') }, prisma), /JPEG, PNG/);
  const first = await B.addImage({ issueId: L.rukia.id, kind: 'base', data: PNG, by: 'Alex' }, prisma);
  const second = await B.addImage({ issueId: L.rukia.id, kind: 'base', data: PNG, by: 'Alex' }, prisma);
  await B.addImage({ issueId: L.texture.id, kind: 'ref', data: PNG, caption: 'palette' }, prisma);
  const b = await B.board(prisma, NOW);
  assert.equal(rukiaOf(b).baseImage.id, second.id, 'a new base image replaces the old');
  assert.equal(rukiaOf(b).tasks.find(t => t.name === 'Texture').images[0].caption, 'palette');
  const sig = new URL(second.url, 'http://x').searchParams.get('s');
  assert.equal((await B.image(second.id, sig, prisma)).mime, 'image/png');
  await assert.rejects(B.image(second.id, 'wrong', prisma), /Bad image link/);
  await assert.rejects(B.image(first.id, new URL(first.url, 'http://x').searchParams.get('s'), prisma), /No such image/);
  await B.setNotes(await B.idOf(L.texture.identifier, prisma), 'Use the darker blue from the concept.', 'Alex', prisma);
  await B.setNotes(await B.idOf(L.rukia.identifier, prisma), 'Ice theme.', 'Alex', prisma);
  const b2 = await B.board(prisma, NOW);
  assert.match(rukiaOf(b2).tasks.find(t => t.name === 'Texture').notes, /darker blue/);
  assert.equal(rukiaOf(b2).notes, 'Ice theme.');
});

test('Discord messages are kept (images too), gone through by Claude, and the updates applied or dismissed', async () => {
  const { prisma, L } = await setup();
  const fetches = [];
  const download = async url => { fetches.push(url); return { ok: true, arrayBuffer: async () => PNG }; };
  const m1 = { id: '900000000000000001', channelId: '222222222222222222', threadId: '222222222222222299', place: 'ruku', authorId: '111111111111111111', authorName: 'Ruku',
    content: 'Rukia texture is finished!', url: 'https://discord.com/channels/1/2/3', postedAt: ago(0.2),
    attachments: [{ name: 'rukia.png', url: 'https://cdn.discordapp.com/rukia.png', contentType: 'image/png', size: 2000 }, { name: 'rukia.psd', url: 'https://cdn/x.psd', contentType: 'application/octet-stream', size: 9 }] };
  const m2 = { ...m1, id: '900000000000000002', authorId: '333333333333333333', authorName: 'Lyft', content: 'starting the aura for rukia now', attachments: [] };
  const m3 = { ...m1, id: '900000000000000003', authorName: 'Ruku', content: 'Alex, do you want the shiny in gold or silver?', attachments: [] };
  for (const m of [m1, m2, m3]) await T.addMessage(m, prisma, download);
  assert.equal((await T.addMessage(m1, prisma, download)).duplicate, true);
  assert.deepEqual(fetches, ['https://cdn.discordapp.com/rukia.png'], 'only images are downloaded');

  let asked = null;
  const ask = async text => {
    asked = text;
    return { model: 'claude-opus-5-5', suggestions: [
      { message_ids: [m1.id], issue: L.texture.identifier, action: 'mark_done', dev: '', summary: 'Ruku says the Rukia texture is finished.', confidence: 'high' },
      { message_ids: [m2.id], issue: L.aura.identifier, action: 'mark_in_progress', dev: 'Lyft', summary: 'Lyft started the Rukia aura.', confidence: 'high' },
      { message_ids: [m3.id], issue: '', action: 'needs_reply', dev: '', summary: 'Ruku asks: gold or silver for the shiny?', confidence: 'medium' },
      { message_ids: ['999'], issue: L.aura.identifier, action: 'add_note', dev: '', summary: 'made up', confidence: 'low' }, // no such message: dropped
      { message_ids: [m1.id], issue: 'ASS-999', action: 'mark_done', dev: '', summary: 'unknown task', confidence: 'low' }, // no such task: dropped
    ] };
  };
  const r = await T.triage(prisma, ask);
  assert.deepEqual([r.messages, r.suggestions], [3, 3]);
  assert.match(asked, /ASS-\d+ \| Rukia › Texture \| in progress \| Ruku/, 'Claude sees the board');
  assert.match(asked, /ASS-\d+ \| Rukia › Texture › Shiny \| untasked/, 'subtasks too');
  assert.match(asked, /\[900000000000000001\].*Ruku.*\[files: rukia\.png, rukia\.psd\]/, 'and the messages');
  const box = await T.inbox(prisma);
  assert.equal(box.items.length, 3);
  const done = box.items.find(i => i.action === 'mark_done');
  assert.ok(done.messages[0].files[0].imageUrl, 'the kept image can be shown and used');
  assert.equal(rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture').lastDiscord.text, 'Ruku says the Rukia texture is finished.');

  await T.decide(done.id, 'apply', 'Alex', prisma);
  await T.decide(box.items.find(i => i.action === 'mark_in_progress').id, 'apply', 'Alex', prisma);
  await T.decide(box.items.find(i => i.action === 'needs_reply').id, 'dismiss', 'Alex', prisma);
  await assert.rejects(T.decide(done.id, 'apply', 'Alex', prisma), /Already done/);
  const u = rukiaOf(await B.board(prisma, NOW));
  assert.equal(u.tasks.find(t => t.name === 'Texture').status, 'done');
  assert.deepEqual([u.tasks.find(t => t.name === 'Aura').status, u.tasks.find(t => t.name === 'Aura').devName], ['in_progress', 'Lyft'], 'the dev comes from the update');
  assert.equal((await T.inbox(prisma)).items.length, 0);

  const used = await B.useImage(done.messages[0].files[0].imageId, L.texture.id, 'ref', 'Alex', prisma);
  assert.equal(used.kind, 'ref');
  assert.equal((await T.triage(prisma, async () => { throw new Error('should not be asked'); })).messages, 0);
});

test('without Claude the messages still reach the list, one per person and place', async () => {
  const { prisma } = await setup();
  for (const id of ['900000000000000011', '900000000000000012']) {
    await T.addMessage({ id, channelId: '222222222222222222', authorId: '111111111111111111', authorName: 'Ruku', content: `wip ${id}`, postedAt: ago(0.1) }, prisma);
  }
  const r = await T.triage(prisma, async () => { throw new Error('ANTHROPIC_API_KEY is not set'); });
  assert.equal(r.suggestions, 1);
  assert.match(r.error, /ANTHROPIC_API_KEY/);
  const [item] = (await T.inbox(prisma)).items;
  assert.equal(item.messages.length, 2);
});

test('the daily DM: once a day, after the hour, only with something to say, linking to DevTrack', async () => {
  const { prisma } = await setup();
  const sent = [];
  const send = async p => { sent.push(p); return true; };
  const at = iso => new Date(iso);
  assert.equal(await T.digest(prisma, send, at('2026-11-13T14:30:00Z')), null, '9 am in New York: too early');
  const d = await T.digest(prisma, send, at('2026-11-13T15:05:00Z'));
  assert.equal(d.sent, true);
  assert.deepEqual(sent[0].stale.map(s => [s.unit, s.task, s.dev, s.days]), [['Rukia', 'Texture', 'Ruku', 5]]);
  assert.match(sent[0].stale[0].url, /\/assets\/\?item=ASS-\d+$/);
  assert.equal(await T.digest(prisma, send, at('2026-11-13T22:00:00Z')), null, 'once a day');
  assert.equal(sent.length, 1);
});

test('the bot reads each dev\'s place and the channels picked; the dots know who is working', async () => {
  const { prisma } = await setup();
  assert.deepEqual(await T.watchList(prisma), ['222222222222222222']);
  await B.setSettings({ extraChannels: ['444444444444444444'] }, prisma);
  assert.deepEqual((await T.watchList(prisma)).sort(), ['222222222222222222', '444444444444444444']);
  const w = await B.working(prisma);
  assert.deepEqual(w.find(d => d.name === 'Ruku').tasks.map(t => t.label), ['Rukia › Texture']);
  assert.deepEqual(w.find(d => d.name === 'Lyft').tasks, []);
});

test('blocked: a reason to block, the dev kept, the top of the card, and a resolution to move it on', async () => {
  const { prisma, L } = await setup();
  const all = await devs.list(prisma);
  const ruku = all.find(d => d.name === 'Ruku'), lyft = all.find(d => d.name === 'Lyft');
  const started = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture').startedAt;

  await assert.rejects(B.setStatus(L.texture.identifier, 'blocked', null, 'Alex', prisma), /what is blocking it/);
  await assert.rejects(B.setStatus(L.texture.identifier, 'blocked', null, 'Alex', prisma, { reason: '   ' }), /what is blocking it/);
  await B.setStatus(L.texture.identifier, 'blocked', null, 'Alex', prisma, { reason: 'Waiting on the  concept art' });
  let b = await B.board(prisma, NOW);
  let u = rukiaOf(b);
  const tex = u.tasks.find(t => t.name === 'Texture');
  assert.equal(tex.status, 'blocked');
  assert.equal(tex.devName, 'Ruku', 'whoever was on it stays on it');
  assert.deepEqual([tex.blocked.reason, tex.blocked.by, tex.blocked.from], ['Waiting on the concept art', 'Alex', 'in_progress']);
  assert.equal(u.tasks[0].name, 'Texture', 'blocked goes to the top of its card');
  assert.equal(tex.needsCheckin, false, 'nobody is chased for a check-in on a blocked task');
  assert.deepEqual([b.counts.blocked, b.counts.in_progress, u.counts.blocked], [1, 1, 1]);
  const rukuOut = b.devs.find(d => d.name === 'Ruku');
  assert.deepEqual(rukuOut.blocked.map(x => [x.task, x.blocked.reason]), [['Texture', 'Waiting on the concept art']]);
  assert.notEqual(rukuOut.state, 'working', 'blocked is not working');
  assert.deepEqual((await B.tasksOf(ruku.id, prisma, NOW)).map(t => t.label)[0], 'Rukia › Texture', 'Send to Assets still offers it');
  assert.deepEqual(await B.working(prisma).then(w => w.find(d => d.name === 'Ruku').tasks), [], 'their dot goes yellow');

  // Blocking it again changes the reason; it's still one block.
  await B.setStatus(L.texture.identifier, 'blocked', null, 'Alex', prisma, { reason: 'Waiting on the concept art from Sora' });
  // Moving it on, to anything, needs what unblocked it.
  await assert.rejects(B.setStatus(L.texture.identifier, 'in_progress', ruku.id, 'Alex', prisma), /is blocked: say what unblocked it/);
  await assert.rejects(B.setStatus(L.texture.identifier, 'done', null, 'Alex', prisma, { resolution: ' ' }), /say what unblocked it/);
  await assert.rejects(B.setStatus(L.texture.identifier, 'untasked', null, 'Alex', prisma), /say what unblocked it/);
  assert.equal((await B.findTask(L.texture.identifier, prisma)).status, 'blocked', 'nothing changed');
  await B.setStatus(L.texture.identifier, 'in_progress', ruku.id, 'Alex', prisma, { resolution: 'Sora sent the concept art' });
  const back = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture');
  assert.deepEqual([back.status, back.devName, back.blocked], ['in_progress', 'Ruku', null]);
  assert.equal(new Date(back.startedAt).getTime(), new Date(started).getTime(), 'back to it: it keeps the day it was started');
  const h = await B.history(L.texture.identifier, prisma);
  assert.deepEqual(h.blocks.map(x => [x.reason, x.from, x.by, x.resolution, x.to, x.resolvedBy]),
    [['Waiting on the concept art from Sora', 'in_progress', 'Alex', 'Sora sent the concept art', 'in_progress', 'Alex']]);
  assert.deepEqual(h.events.map(e => [e.from, e.to]), [['blocked', 'in_progress'], ['in_progress', 'blocked']]);

  // Something untasked can be blocked, with someone put on it; the work arriving by Send to Assets unblocks it.
  await B.setStatus(L.aura.identifier, 'blocked', lyft.id, 'Alex', prisma, { reason: 'Needs the mesh first' });
  assert.equal(rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Aura').devName, 'Lyft');
  const r = await B.deliver(L.aura.identifier, { url: 'https://discord.com/channels/1/2/9', devId: lyft.id, by: 'Alex' }, prisma);
  assert.equal(r.was, 'blocked');
  assert.equal(rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Aura').status, 'done');
  const ha = await B.history(L.aura.identifier, prisma);
  assert.deepEqual([ha.blocks[0].resolution, ha.blocks[0].to], ['Sent to Assets by Lyft: https://discord.com/channels/1/2/9', 'done']);

  // A deleted task takes its blocks with it.
  await B.setStatus(L.shiny.identifier, 'blocked', null, 'Alex', prisma, { reason: 'Gold or silver?' });
  await B.removeTask(L.shiny.identifier, prisma);
  assert.equal((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "BoardBlock" WHERE "taskId" = $1`, L.shiny.id))[0].n, 0);
});

test('blocked from Discord: Claude suggests it, the reason comes with it, moving it on asks what unblocked it; the daily DM lists them', async () => {
  const { prisma, L } = await setup();
  const m1 = { id: '900000000000000031', channelId: '222222222222222222', place: 'ruku', authorId: '111111111111111111', authorName: 'Ruku',
    content: "can't do the rukia shiny until I get the gold palette", url: 'https://discord.com/channels/1/2/31', postedAt: ago(0.2), attachments: [] };
  await T.addMessage(m1, prisma);
  let r = await T.triage(prisma, async () => ({ suggestions: [
    { message_ids: [m1.id], issue: L.shiny.identifier, action: 'mark_blocked', dev: '', summary: 'Ruku is waiting on the gold palette for the Rukia shiny.', confidence: 'high' },
    { message_ids: [m1.id], issue: L.mesh.identifier, action: 'mark_done', dev: '', summary: 'already done', confidence: 'low' }, // Done already: dropped
  ] }));
  assert.equal(r.suggestions, 1);
  const [block] = (await T.inbox(prisma)).items;
  assert.equal(block.action, 'mark_blocked');
  await T.decide(block.id, 'apply', 'Alex', prisma);
  let shiny = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture').subtasks[0];
  assert.deepEqual([shiny.status, shiny.blocked.reason], ['blocked', 'Ruku is waiting on the gold palette for the Rukia shiny.']);
  assert.match(T.boardText(await B.board(prisma, NOW)), /Texture › Shiny \| blocked \(Ruku is waiting on the gold palette/, 'Claude sees why');

  // The daily DM lists what's blocked, with why.
  const sent = [];
  const d = await T.digest(prisma, async p => { sent.push(p); return true; }, new Date('2026-11-13T15:05:00Z'));
  assert.equal(d.sent, true);
  assert.deepEqual(sent[0].blocked.map(x => [x.unit, x.task, x.reason]), [['Rukia', 'Texture › Shiny', 'Ruku is waiting on the gold palette for the Rukia shiny.']]);
  assert.match(sent[0].blocked[0].url, /\/assets\/\?item=ASS-\d+$/);
  assert.match(sent[0].blockedUrl, /\/assets\/\?show=blocked$/);

  const m2 = { ...m1, id: '900000000000000032', content: 'got the palette, back on the shiny', url: 'https://discord.com/channels/1/2/32' };
  await T.addMessage(m2, prisma);
  await T.triage(prisma, async () => ({ suggestions: [
    { message_ids: [m2.id], issue: L.shiny.identifier, action: 'mark_in_progress', dev: 'Ruku', summary: 'Ruku got the gold palette and is back on the Rukia shiny.', confidence: 'high' },
  ] }));
  const [go] = (await T.inbox(prisma)).items;
  await assert.rejects(T.decide(go.id, 'apply', 'Alex', prisma), /say what unblocked it/);
  assert.equal((await T.inbox(prisma)).items.length, 1, 'still there to apply');
  await T.decide(go.id, 'apply', 'Alex', prisma, { resolution: 'Ruku got the gold palette' });
  shiny = rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture').subtasks[0];
  assert.deepEqual([shiny.status, shiny.devName], ['in_progress', 'Ruku']);
  assert.equal((await B.history(L.shiny.identifier, prisma)).blocks[0].resolution, 'Ruku got the gold palette');
});

test('Misc. cards: anything that isn\'t a unit (a mount, a pet), with what it is, its own tasks, and moving between the tabs', async () => {
  const { prisma } = await setup();
  const upd = (await B.board(prisma, NOW)).updates[0];
  const mount = await B.createCard({ name: 'Frost Wolf', kind: 'misc', category: '  Mount ', updateId: upd.id, tasks: [{ name: 'Mesh' }, { name: 'Animations', subtasks: ['Idle', 'Run'] }] }, 'Alex', prisma);
  let b = await B.board(prisma, NOW);
  let wolf = b.cards.find(c => c.id === mount.id);
  assert.deepEqual([wolf.kind, wolf.category, wolf.update.name], ['misc', 'Mount', 'Winter Update [6.0]']);
  assert.deepEqual(wolf.tasks.map(t => [t.name, t.subtasks.map(s => s.name)]), [['Animations', ['Idle', 'Run']], ['Mesh', []]], 'only the tasks it was given');
  assert.equal((await B.createCard({ name: 'Snow Fox', kind: 'misc' }, 'Alex', prisma)).identifier.startsWith('ASS-'), true);
  assert.equal(b.cards.find(c => c.name === 'Rukia').kind, 'unit');
  assert.equal((await B.createCard({ name: 'Lobby props', kind: 'other' }, 'Alex', prisma)).kind, 'misc', 'what the page used to call "Something else"');
  assert.equal((await B.createCard({ name: 'Doumo' }, 'Alex', prisma)).kind, 'unit', 'a card is a unit unless it says otherwise');

  // A card can move between the Board and Misc., and say what it is.
  await B.updateCard(mount.identifier, { kind: 'unit', category: '' }, prisma);
  wolf = (await B.board(prisma, NOW)).cards.find(c => c.id === mount.id);
  assert.deepEqual([wolf.kind, wolf.category], ['unit', null]);
  await B.updateCard(mount.identifier, { kind: 'misc', category: 'Pet' }, prisma);
  wolf = (await B.board(prisma, NOW)).cards.find(c => c.id === mount.id);
  assert.deepEqual([wolf.kind, wolf.category], ['misc', 'Pet']);
  assert.equal(wolf.tasks.length, 2, 'moving keeps its tasks');
});

test('a subtask has subtasks of its own: shown, counted, listed for its dev, and gone with what they are under', async () => {
  const { prisma } = await setup();
  const card = await B.createCard({ name: 'Gil', tasks: [{ name: 'Concept Art', subtasks: ['Base Art'] }] }, 'Alex', prisma);
  const gil = async () => (await B.board(prisma, NOW)).cards.find(c => c.id === card.id);
  const art = (await gil()).tasks[0], base = art.subtasks[0];
  const hands = await B.addTask(card.id, { name: 'Hands', parentId: base.identifier }, 'Alex', prisma);
  const face = await B.addTask(card.id, { name: 'Face', parentId: base.identifier }, 'Alex', prisma);
  await B.orderSubtasks(base.identifier, [face.identifier, hands.identifier], prisma);
  const dev = (await B.board(prisma, NOW)).devs[0];
  await B.setStatus(base.identifier, 'in_progress', dev.id, 'Alex', prisma);
  await B.setStatus(hands.identifier, 'in_progress', dev.id, 'Alex', prisma);

  let u = await gil();
  assert.deepEqual(u.tasks[0].subtasks[0].subtasks.map(s => [s.name, s.status]), [['Face', 'untasked'], ['Hands', 'in_progress']]);
  assert.equal(u.counts.total, 4);
  assert.equal(u.counts.in_progress, 2);
  const onIt = (await B.board(prisma, NOW)).devs.find(d => d.id === dev.id).working.map(w => w.task);
  assert.ok(onIt.includes('Concept Art › Base Art › Hands'), onIt.join(', '));
  const listed = (await B.tasksOf(dev.id, prisma, NOW)).map(t => t.label);
  assert.ok(listed.includes('Gil › Concept Art › Base Art › Face'), 'open ones under their work');

  // One with its own subtasks can't go under another, and nothing goes under a subtask's subtask.
  await assert.rejects(B.moveTask(hands.identifier, face.identifier, 'Alex', prisma), /subtasks of its own/);
  await B.removeTask(art.identifier, prisma);
  u = await gil();
  assert.equal(u.counts.total, 0);
  const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "BoardCardTask" WHERE "cardId" = $1`, card.id);
  assert.equal(n, 0, 'every level is deleted');
});

test('a task moves under another on its card, and back out', async () => {
  const { prisma } = await setup();
  const card = await B.createCard({ name: 'Dio', tasks: [{ name: 'Mesh', subtasks: ['Shiny'] }, { name: 'Texture', subtasks: ['Shiny'] }] }, 'Alex', prisma);
  const other = await B.createCard({ name: 'Ace' }, 'Alex', prisma);
  const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "BoardCardTask" WHERE "cardId" = $1`, card.id);
  const top = n => rows.find(t => !t.parentId && t.name === n);
  const under = (p, n) => rows.find(t => t.parentId === top(p).id && t.name === n);
  const otherTask = (await prisma.$queryRawUnsafe(`SELECT identifier FROM "BoardCardTask" WHERE "cardId" = $1 AND "parentId" IS NULL LIMIT 1`, other.id))[0].identifier;
  await assert.rejects(B.moveTask(top('Texture').identifier, top('Mesh').identifier, 'Alex', prisma), /subtasks of its own: move them first/);
  await assert.rejects(B.moveTask(top('Texture').identifier, otherTask, 'Alex', prisma), /another card/);
  await assert.rejects(B.moveTask(top('Texture').identifier, under('Mesh', 'Shiny').identifier, 'Alex', prisma), /subtasks of its own/);

  const shinyMesh = await B.moveTask(under('Mesh', 'Shiny').identifier, null, 'Alex', prisma);
  await B.renameTask(shinyMesh.identifier, 'Shiny Mesh', 'Alex', prisma);
  await B.moveTask(under('Texture', 'Shiny').identifier, shinyMesh.identifier, 'Alex', prisma);
  await B.renameTask(under('Texture', 'Shiny').identifier, 'Shiny Texture', 'Alex', prisma);
  await B.moveTask(top('Texture').identifier, top('Mesh').identifier, 'Alex', prisma);
  const dio = (await B.board(prisma, NOW)).cards.find(c => c.id === card.id);
  assert.deepEqual(dio.tasks.map(t => [t.name, t.subtasks.map(s => s.name)]), [['Mesh', ['Texture']], ['Shiny Mesh', ['Shiny Texture']]]);
});

test('subtasks keep the order they are dragged into; new and moved-in ones go at the end', async () => {
  const { prisma } = await setup();
  const card = await B.createCard({ name: 'Eve', tasks: [{ name: 'Icons', subtasks: ['Equipment', 'Evo Item', 'Title'] }, { name: 'Extra', subtasks: ['Banner'] }] }, 'Alex', prisma);
  const subsOf = async name => (await B.board(prisma, NOW)).cards.find(c => c.id === card.id).tasks.find(t => t.name === name).subtasks;
  const icons = (await B.board(prisma, NOW)).cards.find(c => c.id === card.id).tasks.find(t => t.name === 'Icons');
  const ref = n => icons.subtasks.find(s => s.name === n).identifier;

  await B.orderSubtasks(icons.identifier, [ref('Title'), ref('Equipment'), ref('Evo Item')], prisma);
  assert.deepEqual((await subsOf('Icons')).map(s => s.name), ['Title', 'Equipment', 'Evo Item']);
  // Done no longer sinks to the bottom once the order is set by hand.
  await B.setStatus(ref('Title'), 'done', null, 'Alex', prisma);
  assert.deepEqual((await subsOf('Icons')).map(s => s.name), ['Title', 'Equipment', 'Evo Item']);

  await B.addTask(card.id, { name: 'Lobby', parentId: icons.id }, 'Alex', prisma);
  const banner = (await subsOf('Extra'))[0];
  await B.moveTask(banner.identifier, icons.identifier, 'Alex', prisma);
  assert.deepEqual((await subsOf('Icons')).slice(0, 3).map(s => s.name), ['Title', 'Equipment', 'Evo Item'], 'new ones after');

  await assert.rejects(B.orderSubtasks(icons.identifier, [ref('Title')], prisma), /each of Icons's 5 subtasks once/);
  await assert.rejects(B.orderSubtasks(icons.identifier, [ref('Title'), ref('Title'), ref('Equipment'), ref('Evo Item'), banner.identifier], prisma), /once/);
  await assert.rejects(B.orderSubtasks(icons.identifier, 'nope', prisma), /new order/);
});

test('pictures of the work sent from Discord: smaller copies kept with the link, older links caught up, gone with the link', async () => {
  const DI = require('../src/board/delivery-images');
  const { prisma, L } = await setup();
  const files = [
    { name: 'art.png', url: 'https://cdn.discordapp.com/attachments/1/2/art.png?ex=a&is=b&hm=c', contentType: 'image/png', size: 9e6, width: 4000, height: 2000 },
    { name: 'art.psd', url: 'https://cdn.discordapp.com/attachments/1/2/art.psd', contentType: 'image/vnd.adobe.photoshop', size: 10 },
    { name: 'elsewhere.png', url: 'https://example.com/elsewhere.png', contentType: 'image/png', size: 10, width: 5, height: 5 },
  ];
  const fetched = [];
  const download = async url => { fetched.push(url); return { ok: true, arrayBuffer: async () => PNG }; };
  const { delivery } = await B.deliver(L.texture.id, { url: 'https://discord.com/channels/1/2/3', files: ['art.png'], by: 'Alex' }, prisma);
  assert.deepEqual(await DI.pending(prisma), [], 'just sent: the bot follows up on it itself');
  assert.deepEqual(await DI.save(delivery, { files }, prisma, download), { saved: 1 });
  assert.equal(fetched.length, 1, 'only the picture, and only from Discord');
  const u = new URL(fetched[0]);
  assert.deepEqual([u.hostname, u.searchParams.get('width'), u.searchParams.get('height'), u.searchParams.get('format'), u.searchParams.get('hm')], ['media.discordapp.net', '1000', '500', 'webp', 'c']);
  assert.deepEqual(await DI.save(delivery, { files }, prisma, download), { saved: 0, already: true }, 'never twice');
  const texture = async () => rukiaOf(await B.board(prisma, NOW)).tasks.find(t => t.name === 'Texture');
  let t = await texture();
  assert.deepEqual([t.images.length, t.deliveries[0].images.map(i => [i.caption, i.width, i.height])], [0, [['art.png', 1000, 500]]], 'with the link, not among the references');

  // Sent before this existed: caught up, newest first. Linear links are left alone.
  await prisma.$executeRawUnsafe(`INSERT INTO "BoardDelivery" (id, "taskId", url, at) VALUES
    ('old', $1, 'https://discord.com/channels/@me/5/6', now() - interval '9 days'), ('newer', $1, 'https://discord.com/channels/1/5/7', now() - interval '2 days')`, L.texture.id);
  assert.deepEqual((await DI.pending(prisma)).map(d => d.id), ['newer', 'old']);
  await DI.save('newer', { files: [] }, prisma, download); // the message is gone, or has no pictures
  assert.deepEqual((await DI.pending(prisma)).map(d => d.id), ['old']);
  // A smaller copy Discord won't make: the file as it is.
  const small = { ...files[0], size: 100 };
  const down = async () => ({ ok: false, status: 503 });
  assert.deepEqual(await DI.save('old', { files: [small] }, prisma, down), { saved: 0 });
  assert.equal((await DI.pending(prisma)).length, 1, 'tried again later');
  await DI.save('old', { failed: true }, prisma);
  const onlyFull = async url => (/media\./.test(url) ? { ok: false, status: 415 } : download(url));
  assert.deepEqual(await DI.save('old', { files: [small] }, prisma, onlyFull), { saved: 1 });
  assert.deepEqual(await DI.pending(prisma), []);

  await B.removeDelivery(delivery, prisma);
  const left = await prisma.$queryRawUnsafe(`SELECT "deliveryId" FROM "BoardImage" WHERE kind = 'sent'`);
  assert.deepEqual(left.map(r => r.deliveryId), ['old'], 'taken off with its link');
  await assert.rejects(DI.save('nope', { files: [] }, prisma), { status: 404 });
  await assert.rejects(B.addImage({ issueId: L.texture.id, kind: 'sent', data: PNG }, prisma), { status: 400 });
});

test('Add Subtask from Discord: the channel\'s own in-progress tasks first, then the card it is named after, then the rest', async () => {
  const { prisma, L } = await setup();
  // Ruku's place is 222…: their Texture comes first, then anything else in progress.
  let list = await B.parentsFor({ channelIds: ['222222222222222222'] }, prisma);
  assert.deepEqual(list.map(t => [t.label, t.why]), [['Rukia › Texture', 'in this channel'], ['Rukia › VFX', null]]);
  // A forum post named after the card: its open tasks, in progress first; Done ones are left out.
  list = await B.parentsFor({ channelIds: ['999'], names: ['rukia wip'] }, prisma);
  assert.equal(list[0].why, 'this card');
  assert.ok(['Rukia › Texture', 'Rukia › VFX'].includes(list[0].label));
  assert.ok(list.some(t => t.label === 'Rukia › Aura'), 'untasked ones on the card too');
  assert.ok(!list.some(t => t.label === 'Rukia › Mesh'), 'not done ones');
  // A subtask of a subtask can't hold one, so it isn't offered.
  const deeper = await B.addTask(L.rukia.id, { name: 'Deeper', parentId: L.shiny.id }, 'Alex', prisma);
  list = await B.parentsFor({ names: ['rukia'] }, prisma);
  assert.ok(list.some(t => t.label === 'Rukia › Texture › Shiny'));
  assert.ok(!list.some(t => t.id === deeper.id));
  // The person who wrote the message, when the channel isn't anyone's.
  list = await B.parentsFor({ channelIds: ['999'], discordUserId: '111111111111111111' }, prisma);
  assert.equal(list[0].why, 'the author\'s');
});

// ── a card's Storage ──
test('card storage: files go in, are renamed, downloaded under their name, and deleted', async t => {
  const CF = require('../src/board/card-files');
  const bucket = require('../src/bucket');
  const { memoryBucket } = require('./helpers/memory-bucket');
  const prisma = await createDb();
  await B.ensureSchema(prisma);
  const card = await B.createCard({ name: 'Gojo', kind: 'unit', tasks: [] }, 'Olive', prisma);

  // Without a bucket: small files are kept in the row.
  const small = await CF.add(card.identifier, { name: 'notes/plan.txt', mime: 'text/plain', data: Buffer.from('hello'), by: 'Olive' }, prisma);
  assert.deepEqual([small.name, small.size, small.mime, small.by], ['notes-plan.txt', 5, 'text/plain', 'Olive']);
  assert.deepEqual(await CF.download(card.identifier, small.id, prisma), { url: null, name: 'notes-plan.txt' });
  assert.equal((await CF.bytes(card.identifier, small.id, prisma)).data.toString(), 'hello');
  await assert.rejects(CF.add(card.identifier, { name: 'big.bin', data: Buffer.alloc(CF.LIMITS.bytesInDb + 1) }, prisma), { status: 413 });
  await assert.rejects(CF.add(card.identifier, { name: 'empty.bin', data: Buffer.alloc(0) }, prisma), { status: 400 });

  // With one: files go there, and a download is a signed link that saves under the current name.
  const mem = memoryBucket();
  const asked = [];
  mem.signedUrl = async (key, seconds, opts) => { asked.push({ key, seconds, opts }); return `https://signed.example/${key}`; };
  bucket.useStore(mem);
  t.after(() => bucket.useStore(null));
  const model = await CF.add(card.identifier, { name: 'Gojo.blend', mime: 'weird type', data: Buffer.alloc(2048, 1), by: 'Dana' }, prisma);
  assert.equal(model.mime, 'application/octet-stream');
  assert.equal(mem.files.size, 1);
  const [key] = mem.files.keys();
  assert.ok(key.startsWith('board-files/'));
  const renamed = await CF.rename(card.identifier, model.id, '  Gojo final.blend ', prisma);
  assert.equal(renamed.name, 'Gojo final.blend');
  const dl = await CF.download(card.identifier, model.id, prisma);
  assert.deepEqual([dl.url, dl.name], [`https://signed.example/${key}`, 'Gojo final.blend']);
  assert.deepEqual(asked[0].opts, { download: 'Gojo final.blend' });
  await assert.rejects(CF.rename(card.identifier, model.id, '   ', prisma), { status: 400 });

  // The list (newest first), the count on the board, and deleting.
  assert.deepEqual((await CF.list(card.identifier, prisma)).map(f => f.name), ['Gojo final.blend', 'notes-plan.txt']);
  assert.equal((await B.board(prisma)).cards.find(c => c.id === card.id).files, 2);
  await CF.remove(card.identifier, model.id, prisma);
  assert.equal(mem.files.size, 0);
  await assert.rejects(CF.download(card.identifier, model.id, prisma), { status: 404 });
  await assert.rejects(CF.list('NOPE-1', prisma), { status: 404 });
});

test('a signed download link names the file', async () => {
  const bucket = require('../src/bucket');
  const keep = { ...process.env };
  Object.assign(process.env, { BUCKET_NAME: 'b', BUCKET_ENDPOINT: 'https://s3.example.com', BUCKET_ACCESS_KEY_ID: 'k', BUCKET_SECRET_ACCESS_KEY: 's', BUCKET_REGION: 'auto' });
  try {
    const url = await bucket.signedUrl('board-files/x/y', 600, new Date('2026-12-01T00:00:00Z'), { download: 'Gojo "final" ✓.blend' });
    const q = new URL(url).searchParams.get('response-content-disposition');
    assert.equal(q, `attachment; filename="Gojo _final_ _.blend"; filename*=UTF-8''Gojo%20%22final%22%20%E2%9C%93.blend`);
  } finally { process.env = keep; }
});

test('card storage tags: one list for the board, put on files, renamed and deleted', async () => {
  const CF = require('../src/board/card-files');
  const prisma = await createDb();
  await B.ensureSchema(prisma);
  const a = await B.createCard({ name: 'Gojo', kind: 'unit', tasks: [] }, 'Olive', prisma);
  const b = await B.createCard({ name: 'Sukuna', kind: 'unit', tasks: [] }, 'Olive', prisma);
  const fa = await CF.add(a.identifier, { name: 'a.blend', data: Buffer.from('a') }, prisma);
  const fb = await CF.add(b.identifier, { name: 'b.png', data: Buffer.from('b') }, prisma);
  assert.deepEqual(fa.tags, []);

  const final = await CF.tagAdd({ name: '  Final ', color: 'green' }, prisma);
  const ref = await CF.tagAdd({ name: 'Reference', color: 'not a colour' }, prisma);
  assert.deepEqual([final.name, final.color, ref.color], ['Final', 'green', 'slate']);
  await assert.rejects(CF.tagAdd({ name: 'final' }, prisma), { status: 409 });
  await assert.rejects(CF.tagAdd({ name: ' ' }, prisma), { status: 400 });

  // The same tags go on files on different cards; listed in name order.
  assert.deepEqual((await CF.setTags(a.identifier, fa.id, [ref.id, final.id, final.id], prisma)).tags, [final.id, ref.id]);
  await CF.setTags(b.identifier, fb.id, [final.id], prisma);
  assert.deepEqual((await CF.list(a.identifier, prisma))[0].tags, [final.id, ref.id]);
  await assert.rejects(CF.setTags(a.identifier, fa.id, ['nope'], prisma), { status: 400 });
  await assert.rejects(CF.setTags(b.identifier, fa.id, [], prisma), { status: 404 }); // not that card's file
  assert.deepEqual((await CF.tagList(prisma)).map(t => [t.name, t.files]), [['Final', 2], ['Reference', 1]]);

  // Renaming keeps it on its files; a clash is refused; a colour alone can change.
  await CF.tagEdit(final.id, { name: 'Done' }, prisma);
  await assert.rejects(CF.tagEdit(final.id, { name: 'REFERENCE' }, prisma), { status: 409 });
  assert.deepEqual(await CF.tagEdit(final.id, { color: 'blue' }, prisma), { id: final.id, name: 'Done', color: 'blue', files: 2 });

  // Deleting a tag takes it off every file, and the files stay; deleting a file drops its tags.
  await CF.tagRemove(ref.id, prisma);
  assert.deepEqual((await CF.list(a.identifier, prisma))[0].tags, [final.id]);
  await CF.remove(a.identifier, fa.id, prisma);
  assert.deepEqual((await CF.tagList(prisma)).map(t => [t.name, t.files]), [['Done', 1]]);
});
