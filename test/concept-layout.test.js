// Concept Art (Normal, Shiny) is added once to every unit card that's missing it; a card that already has
// Concept Art keeps its own subtasks. The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const B = require('../src/board/board');
const concept = require('../src/board/concept-layout');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

async function layout(prisma, id) {
  const card = (await B.board(prisma)).cards.find(c => c.id === id);
  const line = t => `${t.name} [${t.status}]`;
  return card.tasks.flatMap(t => [line(t), ...t.subtasks.map(s => `  ${line(s)}`)]);
}

test('new units start with Concept Art › Normal, Shiny, sorted first', async () => {
  const prisma = await createDb();
  await B.ensureSchema(prisma);
  const card = await B.createCard({ name: 'Doumo' }, 'Alex', prisma);
  const u = (await B.board(prisma)).cards.find(c => c.id === card.id);
  assert.deepEqual(u.tasks.map(t => t.name), ['Concept Art', 'Animations', 'Mesh', 'Shiny Mesh', 'Icons', 'VFX', 'Cosmetic']);
  assert.deepEqual(u.tasks[0].subtasks.map(s => s.name), ['Normal', 'Shiny']);
});

test('older units get Concept Art once; one that has it (Base Art, Shiny Art) is left as it is; misc cards too', async () => {
  const prisma = await createDb();
  await B.ensureSchema(prisma);
  const old = await B.createCard({ name: 'Rukia', tasks: [{ name: 'Animations' }, { name: 'Mesh', subtasks: ['Texture'] }] }, 'Alex', prisma);
  await B.setStatus((await B.findTask((await layoutIds(prisma, old.id)).Animations, prisma)).identifier, 'done', null, 'Alex', prisma);
  const hand = await B.createCard({ name: 'Saber', tasks: [{ name: 'Concept Art', subtasks: ['Base Art', 'Shiny Art'] }, { name: 'VFX' }] }, 'Alex', prisma);
  const half = await B.createCard({ name: 'Lancer', tasks: [{ name: 'Concept Art', subtasks: ['Shiny Art'] }] }, 'Alex', prisma);
  const mount = await B.createCard({ name: 'Frost Wolf', kind: 'misc', tasks: [{ name: 'Mesh' }] }, 'Alex', prisma);
  const sabersBefore = await layout(prisma, hand.id);

  const r = await concept.convertOnce(prisma);
  assert.deepEqual(r, { cards: 2, added: 4 }, 'Rukia gets three, Lancer only its missing normal piece');
  assert.deepEqual(await layout(prisma, old.id), [
    'Concept Art [untasked]', '  Normal [untasked]', '  Shiny [untasked]', 'Mesh [untasked]', '  Texture [untasked]', 'Animations [done]',
  ], 'added as Untasked, first among the untasked; what was done stays done');
  assert.deepEqual(await layout(prisma, hand.id), sabersBefore, 'a Concept Art made by hand keeps its own subtasks');
  assert.deepEqual((await layout(prisma, half.id)).filter(l => l.startsWith('  ')), ['  Normal [untasked]', '  Shiny Art [untasked]']);
  assert.deepEqual(await layout(prisma, mount.id), ['Mesh [untasked]'], 'misc cards are left alone');
  assert.equal(await concept.convertOnce(prisma), null, 'only once');
  const ids = (await prisma.$queryRawUnsafe(`SELECT identifier FROM "BoardCardTask"`)).map(t => t.identifier);
  assert.equal(new Set(ids).size, ids.length, 'every added task got its own number');
});

async function layoutIds(prisma, cardId) {
  const rows = await prisma.$queryRawUnsafe(`SELECT id, name FROM "BoardCardTask" WHERE "cardId" = $1`, cardId);
  return Object.fromEntries(rows.map(r => [r.name, r.id]));
}
