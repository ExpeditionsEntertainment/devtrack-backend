// Aura moves from its own task (with Shiny under it) to Mesh › Aura and Shiny Mesh › Shiny Aura.
// The database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const B = require('../src/board/board');
const aura = require('../src/board/aura-layout');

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
  const line = t => `${t.name} [${t.status}${t.devName ? `, ${t.devName}` : ''}]`;
  return card.tasks.flatMap(t => [line(t), ...t.subtasks.map(s => `  ${line(s)}`)]);
}

test('a unit with Aura › Shiny keeps every status and developer under the meshes', async () => {
  const prisma = await createDb();
  await B.ensureSchema(prisma);
  const card = await B.createCard({ name: 'Rukia', tasks: [
    { name: 'Animations' }, { name: 'Mesh', subtasks: ['Texture'] }, { name: 'Shiny Mesh', subtasks: ['Shiny Texture'] },
    { name: 'Aura', subtasks: ['Shiny', 'Trail'] }, { name: 'VFX' },
  ] }, 'Alex', prisma);
  const tasks = await prisma.$queryRawUnsafe(`SELECT * FROM "BoardCardTask" WHERE "cardId" = $1`, card.id);
  const auraTask = tasks.find(t => t.name === 'Aura');
  const shinyAura = tasks.find(t => t.parentId === auraTask.id && t.name === 'Shiny');
  await prisma.$executeRawUnsafe(`UPDATE "BoardCardTask" SET status = 'in_progress', "devName" = 'Ruku' WHERE id = $1`, auraTask.id);
  await B.setStatus(shinyAura.identifier, 'done', null, 'Alex', prisma);

  const r = await aura.convertOnce(prisma);
  assert.deepEqual([r.cards, r.added], [1, 0]);
  const rows = await layout(prisma, card.id);
  assert.ok(rows.includes('  Aura [in_progress, Ruku]'), rows.join('\n'));
  assert.ok(rows.includes('  Shiny Aura [done]'), rows.join('\n'));
  assert.ok(rows.includes('  Trail [untasked]'), 'its other subtask moved up to Mesh');
  assert.ok(!rows.some(r => /^Aura/.test(r)), 'no Aura task of its own any more');
  const after = await prisma.$queryRawUnsafe(`SELECT t.name, p.name AS parent FROM "BoardCardTask" t LEFT JOIN "BoardCardTask" p ON p.id = t."parentId" WHERE t."cardId" = $1`, card.id);
  const parentOf = n => after.find(t => t.name === n)?.parent;
  assert.deepEqual([parentOf('Aura'), parentOf('Shiny Aura'), parentOf('Texture'), parentOf('Shiny Texture')], ['Mesh', 'Shiny Mesh', 'Mesh', 'Shiny Mesh']);
  assert.equal((await B.findTask(shinyAura.identifier, prisma)).name, 'Shiny Aura', 'the same task, number and all');
  assert.equal(await aura.convertOnce(prisma), null, 'only once');
});

test('missing auras are added as untasked; misc cards and new units are left alone', async () => {
  const prisma = await createDb();
  await B.ensureSchema(prisma);
  const old = await B.createCard({ name: 'Aizen', tasks: [{ name: 'Mesh', subtasks: ['Texture'] }, { name: 'Shiny Mesh' }] }, 'Alex', prisma);
  const misc = await B.createCard({ name: 'Pet', kind: 'misc', tasks: [{ name: 'Aura' }] }, 'Alex', prisma);
  const fresh = await B.createCard({ name: 'Ichigo' }, 'Alex', prisma);
  const freshRows = await layout(prisma, fresh.id);

  await aura.convert(prisma);
  const rows = await layout(prisma, old.id);
  assert.ok(rows.includes('  Aura [untasked]'));
  assert.ok(rows.includes('  Shiny Aura [untasked]'));
  assert.deepEqual(await layout(prisma, fresh.id), freshRows, 'a new unit already has the new layout');
  assert.ok(freshRows.includes('  Aura [untasked]') && freshRows.includes('  Shiny Aura [untasked]'));
  const miscTasks = await prisma.$queryRawUnsafe(`SELECT name, "parentId" FROM "BoardCardTask" WHERE "cardId" = $1`, misc.id);
  assert.deepEqual(miscTasks, [{ name: 'Aura', parentId: null }]);
});
