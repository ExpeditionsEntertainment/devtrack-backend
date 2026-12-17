// Files in the bucket: moving the database's files out (blobs.js), the storage rules that clear
// files (storage.js), Planning files nobody uses, and /files links. The bucket is in memory and
// the database is PGlite.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

process.env.TZ = 'UTC';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.FILES_URL = 'https://api.example/files';
const bucket = require('../src/bucket');
const blobs = require('../src/blobs');
const B = require('../src/board/board');
const models = require('../src/models/store');
const storage = require('../src/storage');
const P = require('../src/planning');
const { memoryBucket } = require('./helpers/memory-bucket');

async function createDb() {
  const pg = new PGlite();
  await pg.exec(`SET TIME ZONE 'UTC'`);
  return {
    $queryRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql, ...values) => (await pg.query(sql, values)).affectedRows ?? 0,
  };
}

const HOUR = 3600000, DAY = 86400000;
const PNG = n => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(n, 7)]);
const withBucket = () => { const mem = memoryBucket(); bucket.useStore(mem); return mem; };
test.afterEach(() => bucket.useStore(null));

test('model files, textures and images move out of the database and still open the same', async () => {
  const db = await createDb();
  const mem = withBucket();
  await models.ensureSchema(db);
  await B.ensureSchema(db);
  const blend = Buffer.from('BLENDER-v300 the unit');
  await db.$executeRawUnsafe(`INSERT INTO "ModelFile" (id, name, blend, glb, status, rbxm, "rbxmUnit") VALUES ('m1', 'Knight.blend', $1, $2, 'ready', $3, 'Knight')`,
    blend, Buffer.from('glTF preview'), Buffer.from('<roblox! unit'));
  await db.$executeRawUnsafe(`INSERT INTO "ModelTexture" (id, "modelId", part, "fileName", mime, data) VALUES ('t1', 'm1', 'Body', 'body.png', 'image/png', $1)`, PNG(100));
  const card = await B.createCard({ name: 'Rukia' }, 'Alex', db);
  const img = await B.addImage({ issueId: card.id, kind: 'ref', data: PNG(200) }, db);

  const moved = await blobs.move(db, { limit: 50 });
  assert.equal(moved.moved, 5, 'blend, glb, rbxm, the texture and the image');
  const [row] = await db.$queryRawUnsafe(`SELECT blend, glb, rbxm, "stored" FROM "ModelFile" WHERE id = 'm1'`);
  assert.deepEqual([row.blend, row.glb, row.rbxm], [null, null, null], 'the database keeps no copy');
  assert.equal(row.stored.blend.size, blend.length);
  assert.match(row.stored.blend.key, /^db\/ModelFile\/m1\/blend-/);
  assert.equal(mem.files.size, 5);

  // Everything opens as before.
  assert.equal((await models.file('m1', 'blend', db)).data.toString(), blend.toString());
  assert.equal((await models.file('m1', 'glb', db)).data.toString(), 'glTF preview');
  assert.equal((await models.rbxmFile('m1', db)).data.toString(), '<roblox! unit');
  assert.equal((await models.texture('m1', 't1', db)).data.length, PNG(100).length);
  assert.equal((await B.image(img.id, new URL(img.url, 'http://x').searchParams.get('s'), db)).data.length, PNG(200).length);
  // Sizes still count the moved files.
  const r = await storage.report(db);
  assert.equal(r.parts.find(p => p.key === 'blend').bytes, blend.length);
  assert.equal(r.inDatabase, 0);

  // A new file saved over a moved one wins straight away, and is moved on the next pass.
  await db.$executeRawUnsafe(`UPDATE "ModelFile" SET glb = $1 WHERE id = 'm1'`, Buffer.from('new preview'));
  assert.equal((await models.file('m1', 'glb', db)).data.toString(), 'new preview');
  assert.equal((await blobs.move(db)).moved, 1);
  assert.equal((await models.file('m1', 'glb', db)).data.toString(), 'new preview');

  // The replaced preview and the deleted image are cleared by the sweep, once they're an hour old.
  await B.removeImage(img.id, db);
  assert.equal((await blobs.sweep(db)).removed, 0, 'too new to be sure');
  for (const key of mem.files.keys()) mem.age(key, 2 * HOUR);
  const swept = await blobs.sweep(db);
  assert.equal(swept.removed, 2);
  assert.equal(mem.files.size, 4);
  assert.equal((await models.file('m1', 'glb', db)).data.toString(), 'new preview');
});

test('an edited .blend removed clears its moved files too; a split texture keeps sharing its file', async () => {
  const db = await createDb();
  const mem = withBucket();
  await models.ensureSchema(db);
  await db.$executeRawUnsafe(`INSERT INTO "ModelFile" (id, name, blend, "editedBlend", "editedGlb", "editedStatus") VALUES ('m1', 'K.blend', $1, $2, $3, 'ready')`,
    Buffer.from('BLENDER'), Buffer.from('BLENDER edited'), Buffer.from('glTF edited'));
  await db.$executeRawUnsafe(`INSERT INTO "ModelTexture" (id, "modelId", part, mime, data) VALUES ('t1', 'm1', 'Arm', 'image/png', $1)`, PNG(10));
  await blobs.move(db, { limit: 50 });
  await models.removeEdited('m1', db);
  const [row] = await db.$queryRawUnsafe(`SELECT "stored" FROM "ModelFile" WHERE id = 'm1'`);
  assert.deepEqual(Object.keys(row.stored), ['blend']);
  // The texture copied to a side points at the same file; deleting the original leaves the copy working.
  await db.$executeRawUnsafe(`INSERT INTO "ModelTexture" (id, "modelId", part, mime, data, "stored") SELECT 't2', "modelId", 'Arm 1', mime, data, "stored" FROM "ModelTexture" WHERE id = 't1'`);
  await db.$executeRawUnsafe(`DELETE FROM "ModelTexture" WHERE id = 't1'`);
  for (const key of mem.files.keys()) mem.age(key, 2 * HOUR);
  assert.equal((await blobs.sweep(db)).removed, 2, 'the edited .blend and its preview');
  assert.equal((await models.texture('m1', 't2', db)).data.length, PNG(10).length);
});

test('without a bucket nothing moves and files stay in the database', async () => {
  const db = await createDb();
  await models.ensureSchema(db);
  await db.$executeRawUnsafe(`INSERT INTO "ModelFile" (id, name, blend) VALUES ('m1', 'K.blend', $1)`, Buffer.from('BLENDER'));
  assert.deepEqual(await blobs.move(db), { moved: 0, bytes: 0 });
  assert.equal((await models.file('m1', 'blend', db)).data.toString(), 'BLENDER');
});

// The bug report tables, as Prisma makes them (only what the rules read).
async function bugTables(db) {
  await db.$executeRawUnsafe(`CREATE TABLE "Report" (id TEXT PRIMARY KEY, status TEXT NOT NULL, "updatedAt" TIMESTAMP NOT NULL)`);
  await db.$executeRawUnsafe(`CREATE TABLE "Attachment" (id TEXT PRIMARY KEY, "reportId" TEXT NOT NULL, url TEXT NOT NULL)`);
  await db.$executeRawUnsafe(`CREATE TABLE "Message" (id TEXT PRIMARY KEY, "reportId" TEXT NOT NULL, attachments TEXT[] NOT NULL DEFAULT '{}')`);
}

test('files on bugs closed longer than the rule are cleared; open bugs, recent ones and Discord links stay', async () => {
  const db = await createDb();
  const mem = withBucket();
  await B.ensureSchema(db);
  await bugTables(db);
  const now = new Date('2026-12-09T12:00:00Z');
  const ago = d => new Date(now - d * DAY);
  const put = async key => { await bucket.put(key, Buffer.alloc(1000), 'image/png'); return bucket.urlFor(key); };
  await db.$executeRawUnsafe(`INSERT INTO "Report" VALUES ('old', 'resolved', $1), ('declined', 'declined', $1), ('recent', 'resolved', $2), ('open', 'open', $1)`, ago(120), ago(10));
  await db.$executeRawUnsafe(`INSERT INTO "Attachment" VALUES ('a1', 'old', $1), ('a2', 'declined', $2), ('a3', 'recent', $3), ('a4', 'open', $4), ('a5', 'old', 'https://cdn.discordapp.com/x.png')`,
    await put('attachments/1-old.png'), await put('attachments/2-declined.png'), await put('attachments/3-recent.png'), await put('attachments/4-open.png'));
  await db.$executeRawUnsafe(`INSERT INTO "Message" VALUES ('msg1', 'old', $1), ('msg2', 'open', $2)`,
    [await put('messages/msg1/shot.png'), 'https://example.com/link'], [await put('messages/msg2/shot.png')]);
  await put('qa-proof/old/proof.mp4');
  await put('private/expense-receipts/2026/r.pdf');

  const before = await storage.report(db, now, { fresh: true });
  const bugs = before.parts.find(p => p.key === 'bugFiles');
  assert.equal(bugs.count, 7);
  assert.equal(bugs.freeableCount, 4, 'old and declined: two attachments, one message file, the QA proof');
  assert.equal(before.parts.find(p => p.key === 'receipts').count, 1);

  const done = await storage.cleanup(db, now, 'Alex');
  assert.equal(done.bugFiles, 4);
  assert.deepEqual([...mem.files.keys()].sort(), ['attachments/3-recent.png', 'attachments/4-open.png', 'messages/msg2/shot.png', 'private/expense-receipts/2026/r.pdf']);
  assert.deepEqual((await db.$queryRawUnsafe(`SELECT id FROM "Attachment" ORDER BY id`)).map(a => a.id), ['a3', 'a4', 'a5'], 'the Discord link stays');
  const [m1] = await db.$queryRawUnsafe(`SELECT attachments FROM "Message" WHERE id = 'msg1'`);
  assert.deepEqual(m1.attachments, ['https://example.com/link']);

  // With the rule off (0 days), nothing on closed bugs goes.
  await storage.setRules({ bugFiles: 0 }, db);
  await db.$executeRawUnsafe(`UPDATE "Report" SET "updatedAt" = $1`, ago(500));
  assert.equal((await storage.cleanup(db, now)).bugFiles, 0);
  assert.equal(mem.files.size, 4);
});

test('the rules are kept, checked, and change what the cleanup clears', async () => {
  const db = await createDb();
  await B.ensureSchema(db);
  assert.deepEqual(await storage.rules(db), { discordImages: 14, studioFbx: 7, rbxm: 7, bugFiles: 90 });
  await assert.rejects(storage.setRules({ bugFiles: -1 }, db), { status: 400 });
  await assert.rejects(storage.setRules({ rbxm: 1.5 }, db), { status: 400 });
  await assert.rejects(storage.setRules({ studioFbx: 9999 }, db), { status: 400 });
  assert.deepEqual(await storage.setRules({ studioFbx: 30, nope: 3 }, db), { discordImages: 14, studioFbx: 30, rbxm: 7, bugFiles: 90 });

  // An FBX imported 10 days ago stays under a 30-day rule, and goes under a 7-day one.
  const now = new Date('2026-12-09T12:00:00Z');
  await models.ensureSchema(db);
  await db.$executeRawUnsafe(`INSERT INTO "ModelFile" (id, name, blend, "studioFbx", "studioStatus", "studioAt") VALUES ('m1', 'K.blend', $1, $2, 'done', $3)`,
    Buffer.from('BLENDER'), Buffer.alloc(500), new Date(now - 10 * DAY));
  assert.equal((await storage.cleanup(db, now)).fbx, 0);
  await storage.setRules({ studioFbx: 7 }, db);
  assert.equal((await storage.cleanup(db, now)).fbx, 1);
  const r = await storage.report(db, now);
  assert.equal(r.rules.studioFbx, 7);
  assert.equal(r.ruleInfo.bugFiles.default, 90);
});

test('Planning files go when their row is deleted, or a day after they were taken off it', async () => {
  const db = await createDb();
  const mem = withBucket();
  const mia = { id: 'u-mia', name: 'Mia', role: 'owner' };
  await db.$executeRawUnsafe(`CREATE TABLE "User" (id TEXT PRIMARY KEY, name TEXT, role TEXT, "pageAccess" TEXT[] DEFAULT '{}')`);
  await db.$executeRawUnsafe(`INSERT INTO "User" VALUES ('u-mia', 'Mia', 'owner', '{}')`);
  const space = await P.createSpace(mia, { name: 'Art' }, db);
  const units = await P.createPage(mia, space.id, { title: 'Units', kind: 'database' }, db);
  await P.updateSchema(mia, units.id, { ...units.schema, properties: [...units.schema.properties, { id: 'art', name: 'Art', type: 'files' }] }, db);
  const row = await P.createPage(mia, space.id, { parentId: units.id, title: 'Knight' }, db);
  const up = (name, id = row.id) => P.uploadFile(mia, id, { data: Buffer.from('png'), name, type: 'image/png' }, db);
  const kept = await up('kept file.png');
  const dropped = await up('dropped.png');
  const fresh = await up('just uploaded.png');
  await P.setProps(mia, row.id, { art: [kept] }, db);
  const gone = await P.createPage(mia, space.id, { parentId: units.id, title: 'Deleted row' }, db);
  await up('on a deleted row.png', gone.id);
  await db.$executeRawUnsafe(`DELETE FROM "PlanPage" WHERE id = $1`, gone.id);
  for (const key of mem.files.keys()) if (!key.includes('just-uploaded')) mem.age(key, 2 * DAY);

  const r = await P.sweepFiles(db);
  assert.equal(r.removed, 2, 'the file taken off, and the one on the deleted row');
  const left = [...mem.files.keys()];
  assert.equal(left.length, 2);
  assert.ok(left.some(k => bucket.urlFor(k) === kept.url));
  assert.ok(left.some(k => bucket.urlFor(k) === fresh.url));
  assert.ok(!left.some(k => bucket.urlFor(k) === dropped.url));

  // A duplicate shares its files with the original: they stay while either row has them.
  const copy = await P.duplicatePage(mia, row.id, db);
  await P.setProps(mia, row.id, { art: null }, db);
  for (const key of mem.files.keys()) if (bucket.urlFor(key) === kept.url) mem.age(key, 2 * DAY);
  await P.sweepFiles(db);
  assert.ok([...mem.files.keys()].some(k => bucket.urlFor(k) === kept.url), 'the copy still has it');
  await P.setProps(mia, copy.id, { art: null }, db);
  await P.sweepFiles(db);
  assert.ok([...mem.files.keys()].some(k => bucket.urlFor(k) === kept.url), 'an earlier version of the row still shows it');
  await db.$executeRawUnsafe(`DELETE FROM "ItemVersion"`);
  await P.sweepFiles(db);
  assert.ok(![...mem.files.keys()].some(k => bucket.urlFor(k) === kept.url), 'now nothing does');
});

test('/files opens a file through a signed link; private files and other studios\' paths are never served', async () => {
  withBucket();
  const app = express();
  app.use('/files', bucket.filesRoute());
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/files`;
  try {
    const res = await fetch(`${base}/planning/s1/r1/abc-Ember%20art.png`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://signed.example/planning/s1/r1/abc-Ember%20art.png?sig=1');
    assert.equal((await fetch(`${base}/private/expense-receipts/r.pdf`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${base}/a/%2E%2E/private/x`, { redirect: 'manual' })).status, 404);
  } finally {
    server.close();
  }
  // Addresses and keys go both ways.
  const url = bucket.urlFor('planning/s1/r1/abc-Ember art (1).png');
  assert.equal(url, 'https://api.example/files/planning/s1/r1/abc-Ember%20art%20(1).png');
  assert.equal(bucket.keyFromUrl(url), 'planning/s1/r1/abc-Ember art (1).png');
  assert.equal(bucket.keyFromUrl('https://cdn.discordapp.com/x.png'), null);
});

test('a signed link is made the way S3 expects (AWS\'s own worked example)', async () => {
  // From the AWS docs, "Authenticating Requests: Using Query Parameters".
  const saved = { ...process.env };
  Object.assign(process.env, { BUCKET_ENDPOINT: 'https://s3.amazonaws.com', BUCKET_NAME: 'examplebucket', BUCKET_REGION: 'us-east-1',
    BUCKET_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE', BUCKET_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' });
  try {
    const url = await bucket.signedUrl('test.txt', 86400, new Date('2013-05-24T00:00:00Z'));
    assert.match(url, /^https:\/\/examplebucket\.s3\.amazonaws\.com\/test\.txt\?/);
    assert.equal(new URL(url).searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  } finally {
    process.env = saved;
  }
});

test('/api/storage: admins read it, change the rules and clean up; others are turned away', async () => {
  const db = await createDb();
  withBucket();
  const { storageRouter } = require('../src/routes/storage');
  let user = { name: 'Ada', role: 'admin' };
  const app = express();
  app.use('/api/storage', storageRouter({ prisma: db, guard: [(req, res, next) => { req.user = user; next(); },
    (req, res, next) => (['owner', 'admin'].includes(req.user.role) ? next() : res.status(403).json({ error: 'Insufficient role' }))] }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/storage`;
  try {
    assert.equal((await (await fetch(url)).json()).rules.bugFiles, 90);
    const put = body => fetch(`${url}/rules`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const saved = await (await put({ bugFiles: 30 })).json();
    assert.equal(saved.rules.bugFiles, 30);
    assert.match(saved.parts.find(p => p.key === 'bugFiles').keeps, /30 days/);
    const bad = await put({ bugFiles: -4 });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /0 to 3650/);
    const clean = await (await fetch(`${url}/cleanup`, { method: 'POST' })).json();
    assert.equal(clean.done.by, 'Ada');
    user = { name: 'Eli', role: 'engineer' };
    assert.equal((await fetch(url)).status, 403);
  } finally {
    server.close();
  }
});

test('a download link signs the same as Amazon\'s own signer, name and all', async () => {
  const { SignatureV4 } = require('@smithy/signature-v4');
  const { Sha256 } = require('@aws-crypto/sha256-js');
  const saved = { ...process.env };
  Object.assign(process.env, { BUCKET_ENDPOINT: 'https://acc.r2.cloudflarestorage.com', BUCKET_NAME: 'devtrack', BUCKET_REGION: 'auto',
    BUCKET_ACCESS_KEY_ID: 'AKIDEXAMPLE', BUCKET_SECRET_ACCESS_KEY: 'secretEXAMPLE' });
  try {
    const now = new Date('2026-12-17T04:00:00Z');
    const signer = new SignatureV4({ service: 's3', region: 'auto', sha256: Sha256, credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secretEXAMPLE' }, uriEscapePath: false, applyChecksum: false });
    for (const opts of [{}, { download: 'Gojo "final" ✓.blend' }]) {
      const mine = new URL(await bucket.signedUrl('board-files/card-1/file-1-ab12', 600, now, opts));
      const query = opts.download ? { 'response-content-disposition': mine.searchParams.get('response-content-disposition') } : {};
      const theirs = await signer.presign({ method: 'GET', protocol: 'https:', hostname: mine.hostname, path: mine.pathname,
        headers: { host: mine.hostname, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }, query },
      { signingDate: now, expiresIn: 600, unsignableHeaders: new Set(['x-amz-content-sha256']), unhoistableHeaders: new Set(['x-amz-content-sha256']) });
      assert.equal(mine.searchParams.get('X-Amz-Signature'), theirs.query['X-Amz-Signature']);
    }
  } finally {
    process.env = saved;
  }
});
