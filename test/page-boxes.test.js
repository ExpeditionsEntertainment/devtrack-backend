// The Planning and Whiteboard boxes: existing accounts get the ones for what they could already open, once.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { defaultPageAccess, defaultsSql, ensurePageBoxes } = require('../src/page-boxes');

const client = pg => ({
  $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
  $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
});

test('existing accounts keep what they could open, and a box unticked later stays unticked', async () => {
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE "User" (id TEXT PRIMARY KEY, role TEXT NOT NULL, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "pageAccess" TEXT[]);
    INSERT INTO "User" (id, role, "pageAccess") VALUES ('admin', 'admin', ARRAY['bugs']), ('artist', 'engineer', ARRAY['bugs','assets']),
      ('qa', 'qa', ARRAY['bugs']), ('none', 'qa', ARRAY[]::text[]), ('old', 'engineer', NULL), ('planner', 'planner', ARRAY[]::text[]);`);
  const boxes = async () => Object.fromEntries((await pg.query(`SELECT id, "pageAccess" FROM "User"`)).rows.map(r => [r.id, r.pageAccess]));
  await ensurePageBoxes(client(pg));
  assert.deepEqual(await boxes(), {
    admin: ['bugs', 'planning', 'whiteboard'],
    artist: ['bugs', 'assets', 'planning', 'whiteboard'],
    qa: ['bugs', 'planning'],
    none: ['planning'],
    old: defaultPageAccess('engineer'),
    planner: [],
  });
  await pg.exec(`UPDATE "User" SET "pageAccess" = ARRAY['bugs'] WHERE id = 'qa'`);
  await ensurePageBoxes(client(pg)); // the server starting again
  assert.deepEqual((await boxes()).qa, ['bugs']);
});

test('the defaults in SQL are the ones in the code', async () => {
  const pg = new PGlite();
  for (const role of ['owner', 'admin', 'engineer', 'qa', 'reviewer', 'planner']) {
    const { rows } = await pg.query(`SELECT ${defaultsSql('role')} AS d FROM (SELECT $1::text AS role) r`, [role]);
    assert.deepEqual(rows[0].d, defaultPageAccess(role), role);
  }
});
