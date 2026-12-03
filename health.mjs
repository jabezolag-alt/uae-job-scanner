import pg from 'pg';
import fs from 'fs';
const c = new pg.Client({ connectionString: process.env.NEON_DATABASE_URL });
await c.connect();
const q = async (s) => (await c.query(s)).rows;
const out = {
  generated: new Date().toISOString(),
  scan_by_day: await q("select scanned_at::date d, count(*)::int total, count(*) filter (where status='ok')::int ok, count(*) filter (where status='failed')::int failed from scan_status group by 1 order by 1 desc limit 10"),
  last_scan: await q("select max(scanned_at) from scan_status"),
  unreviewed: await q("select count(*)::int n from scan_candidates where reviewed=false"),
  candidates_by_day: await q("select found_at::date d, count(*)::int n from scan_candidates group by 1 order by 1 desc limit 14"),
  reviewed_old_unreviewed: await q("select min(found_at) oldest_unreviewed from scan_candidates where reviewed=false"),
  seen_jobs_by_status: await q("select status, count(*)::int n, max(first_seen_at) last from seen_jobs group by 1").catch(()=>q("select status, count(*)::int n from seen_jobs group by 1")),
  recent_active: await q("select company_name, job_title, posted_date from seen_jobs where status='active' order by 1 limit 30").catch(()=>[]),
  dead_links: await q("select company_id, company_name, url, left(note,50) note from scan_status where status='failed' and (note like 'HTTP 404%' or note like '%ERR_NAME_NOT_RESOLVED%' or note like '%ERR_CERT%' or note like '%ERR_SSL%' or note like '%ERR_CONNECTION_CLOSED%') order by company_name"),
  blocked: await q("select company_id, company_name, left(note,30) note from scan_status where status='failed' and (note like 'HTTP 403%' or note like 'HTTP 429%' or note like 'page empty%') order by company_name"),
  fail_notes: await q("select left(note,40) note, count(*)::int n from scan_status where status='failed' and scanned_at > now()-interval '2 days' group by 1 order by 2 desc limit 15"),
};
fs.writeFileSync('health.json', JSON.stringify(out, null, 1));
await c.end();
console.log('ok');
