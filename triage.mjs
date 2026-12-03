import pg from 'pg';
import fs from 'fs';
const c = new pg.Client({ connectionString: process.env.NEON_DATABASE_URL });
await c.connect();
const skip = JSON.parse(fs.readFileSync('skip.json', 'utf8'));
const r1 = await c.query("update scan_candidates set reviewed=true where fingerprint = any($1) and reviewed=false", [skip]);
let n = 0;
try {
  const r2 = await c.query("insert into seen_jobs (job_fingerprint, company_name, job_title, job_url, status, applied) select fingerprint, company_name, title, url, 'skipped', false from scan_candidates where fingerprint = any($1) on conflict do nothing", [skip]);
  n = r2.rowCount;
} catch (e) { console.log('seen_jobs insert failed', e.message); }
const left = await c.query("select count(*)::int n from scan_candidates where reviewed=false");
console.log('marked', r1.rowCount, 'seen', n, 'left', left.rows[0].n);
await c.end();
