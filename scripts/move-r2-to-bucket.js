// One-off: copy every file from Cloudflare R2 to the Railway Bucket, then point the database at
// the new copies. R2 is left as it is, so nothing is lost if anything goes wrong; delete it by
// hand once the site has been checked.
//
//   railway run node scripts/move-r2-to-bucket.js          what it would do
//   railway run node scripts/move-r2-to-bucket.js --go     do it (safe to run again: copied files are skipped)
//
// Needs the old R2_* variables and the new BUCKET_* ones (both are on the service).
// DATABASE_URL must reach the database from where it runs (DATABASE_PUBLIC_URL from a laptop).

const { S3Client, ListObjectsV2Command, GetObjectCommand } = require('@aws-sdk/client-s3');
const bucket = require('../src/bucket');

const GO = process.argv.includes('--go');
const R2 = {
  account: process.env.R2_ACCOUNT_ID, key: process.env.R2_ACCESS_KEY_ID, secret: process.env.R2_SECRET_ACCESS_KEY,
  media: process.env.R2_BUCKET_NAME || 'devtrack-media', receipts: process.env.EXPENSE_R2_BUCKET_NAME || process.env.R2_EXPENSE_BUCKET_NAME,
  publicUrl: (process.env.R2_PUBLIC_URL || '').replace(/\/+$/, ''),
};

async function main() {
  if (!R2.account || !R2.key || !R2.secret || !R2.publicUrl) throw new Error('The R2_* variables are missing');
  if (!bucket.isConfigured()) throw new Error('The BUCKET_* variables are missing');
  const r2 = new S3Client({ region: 'auto', endpoint: `https://${R2.account}.r2.cloudflarestorage.com`, credentials: { accessKeyId: R2.key, secretAccessKey: R2.secret } });

  // 1. The files. Receipts go under private/, as new ones do.
  const have = new Set((await bucket.list('')).map(f => f.key));
  for (const [from, prefix] of [[R2.media, ''], [R2.receipts, 'private/']]) {
    if (!from) continue;
    let token, n = 0, copied = 0, bytes = 0;
    do {
      const page = await r2.send(new ListObjectsV2Command({ Bucket: from, ContinuationToken: token }));
      for (const o of page.Contents || []) {
        n++;
        const to = prefix + o.Key;
        if (have.has(to)) continue;
        if (GO) {
          const got = await r2.send(new GetObjectCommand({ Bucket: from, Key: o.Key }));
          await bucket.put(to, Buffer.from(await got.Body.transformToByteArray()), got.ContentType || 'application/octet-stream');
        }
        copied++; bytes += Number(o.Size || 0);
        if (copied % 200 === 0) console.log(`  ${copied} copied…`);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    console.log(`${prefix ? 'Receipts' : 'Media'}: ${n} file(s) in R2, ${copied} ${GO ? 'copied' : 'to copy'} (${(bytes / 1048576).toFixed(1)} MB)`);
  }

  // 2. The links. Every text, JSON and text-list column that has an R2 address gets the new one.
  process.env.DATABASE_URL = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  const to = bucket.filesBase();
  if (!/^https:\/\//.test(to)) throw new Error('No public address for /files: set FILES_URL or run it on Railway');
  const cols = await prisma.$queryRawUnsafe(`SELECT table_name AS t, column_name AS c, data_type AS d, udt_name AS u FROM information_schema.columns
    WHERE table_schema = 'public' AND (data_type IN ('text', 'jsonb', 'character varying') OR (data_type = 'ARRAY' AND udt_name = '_text'))`);
  for (const { t, c, d } of cols) {
    const like = `%${R2.publicUrl}/%`;
    const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${t}" WHERE "${c}"::text LIKE $1`, like);
    if (!n) continue;
    console.log(`${t}.${c}: ${n} row(s) ${GO ? 'updated' : 'to update'}`);
    if (!GO) continue;
    const set = d === 'ARRAY' ? `ARRAY(SELECT replace(x, $2, $3) FROM unnest("${c}") AS x)`
      : d === 'jsonb' ? `replace("${c}"::text, $2, $3)::jsonb` : `replace("${c}", $2, $3)`;
    await prisma.$executeRawUnsafe(`UPDATE "${t}" SET "${c}" = ${set} WHERE "${c}"::text LIKE $1`, like, `${R2.publicUrl}/`, `${to}/`);
  }
  if (R2.receipts) {
    const [{ n }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "ExpenseReceipt" WHERE path LIKE $1`, `r2://${R2.receipts}/%`);
    console.log(`ExpenseReceipt.path: ${n} row(s) ${GO ? 'updated' : 'to update'}`);
    if (GO && n) {
      await prisma.$executeRawUnsafe(`UPDATE "ExpenseReceipt" SET path = 'bucket://private/' || substr(path, length($1) + 1) WHERE path LIKE $1 || '%'`, `r2://${R2.receipts}/`);
    }
  }
  await prisma.$disconnect();
  console.log(GO ? 'Done. R2 is untouched; delete it once the site looks right.' : 'Nothing changed. Run with --go to do it.');
}

main().catch(err => { console.error(err.message); process.exit(1); });
