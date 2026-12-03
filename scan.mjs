// UAE L&D job scanner: opens each career page in a real browser and saves
// matching job links to Neon (table scan_candidates). A Claude scheduled task
// then checks dates and adds good ones to the Jobs page.
import fs from 'node:fs';
import pg from 'pg';
import { chromium } from 'playwright';

const CONCURRENCY = Number(process.env.CONCURRENCY || 10);
const PAGE_TIMEOUT = 30000;
const TOPIC = /\b(l\s?&\s?d|learning|talent|training|trainer|organi[sz]ation(al)? development|people development|capability|instructional|e-?learning|leadership development|succession|hr business partner|hrbp|learning experience|culture (and|&) engagement|development)\b/i;
const TITLE = /\b(manager|specialist|executive|officer|lead|head|director|partner|coordinator|supervisor|advisor|adviser|consultant|designer|facilitator|trainer|analyst|assistant|vice president|vp|avp|senior|junior|associate|business partner|generalist)\b/i;
const NOT_JOB = /(talent community|talent network|talent pool|talent pipeline|talent programs?|early (talent|career)|(our|group|company'?s|ethics|learning|inclusive|the \\w+) culture|culture (and|&) (values|diversity|inclusion)|talent acquisition|our values|join our|privacy|policy|academy|lms portal|learning hub|lifelong|digital learning|corporate training|personal training|training institute|certification|fitness|school for life|webinar|podcast|emiratis?ation|national talent community|career fair|graduate|internship|apprentice)/i;
const ROLE = { test: (t) => TOPIC.test(t) && TITLE.test(t) && !NOT_JOB.test(t) };
const NOISE = /^(learn more|read more|apply now|view all|see all|search|home|careers?|jobs?|sign in|log ?in|menu|skip to|cookie|privacy|terms|about|contact)$/i;


// Extra junk filter: keep only roles that could be a UAE L&D / people job.
const BAD = /(business development|applications? development|software development|sales|recruit|acquisition|developer|engineer|talent partner|real estate development|product development|sourcing|new business|\baccount\b|\bdata\b|cloud|analyst|nurse|teacher|clinical|trainee|\bintern\b|machine learning|support assistant|instructional assistant|trainer cup|athletic|simulation|customer trainer|injector|capability support|delivery capability|racing|technical lead|\bplanner\b)/i;
const NONUAE = /\b(US|USA|India|Brazil|Germany|Spain|Iberia|France|Poland|Mexico|China|Singapore|Canada|UK|London|Texas|VA|AUS|QLD|Hyderabad|Bangalore|Pune|Mumbai|Manila|Egypt|Cairo|Saudi|Riyadh|Qatar|Doha|Kuwait|Bahrain|Oman|Jordan|Pakistan|Nigeria|Kenya|South Africa|Vietnam|Ireland|Dublin|Turkiye|Türkiye|Istanbul|Kuala Lumpur|Malaysia|Costa Rica|Sao Paulo|LATAM|Netherlands|Sweden|Slovakia|Bucharest|Sofia|Buenos Aires|Argentina|Indiana|Florida|California|Ohio|Georgia|Noida|Broadbeach|m\/w\/d|H\/F)\b/i;
const UAEWORD = /(uae|dubai|abu dhabi|sharjah|ajman|emirates|ras al|fujairah|al ain|united arab)/i;
function isJunk(c, f) {
  const t = f.text || '';
  const all = `${t} ${f.context || ''} ${f.href || ''}`;
  if (BAD.test(t)) return true;
  if (NONUAE.test(all) && !UAEWORD.test(all)) return true;
  const m = t.match(/\s+at\s+([A-Z][\w&'’. -]+)$/);
  if (m) {
    const first = c.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter((w) => w.length > 2)[0] || '';
    if (!m[1].toLowerCase().includes(first)) return true; // job list of another company
  }
  return false;
}

let companies = JSON.parse(fs.readFileSync('companies.json', 'utf8'));
// test mode: if scan-only.txt lists company ids, scan just those
if (fs.existsSync('scan-only.txt')) { const only = fs.readFileSync('scan-only.txt', 'utf8').split(/[\s,]+/).filter(Boolean); if (only.length) companies = companies.filter((c) => only.includes(c.id)); }
const db = new pg.Client({ connectionString: process.env.NEON_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();
await db.query(`create table if not exists scan_candidates (
  fingerprint text primary key, company_id text, company_name text, title text, url text,
  context text, found_at timestamptz default now(), reviewed boolean default false)`);
await db.query(`create table if not exists scan_status (
  company_id text primary key, company_name text, url text, status text, matches int,
  note text, scanned_at timestamptz default now())`);

await db.query(`create table if not exists company_history(company_id text primary key, company_name text, first_listed timestamptz default now())`);
for (const c of companies) await db.query('insert into company_history(company_id,company_name) values($1,$2) on conflict do nothing', [c.id, c.name]);

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const jobIdFrom = (u) => (u.match(/(\d{3,})(?!.*\d{3,})/) || [])[1] || '';

const ATS = /(myworkdayjobs|oraclecloud|successfactors|taleo|lever\.co|greenhouse\.io|workable\.com|smartrecruiters|icims|eightfold|recruitee|teamtailor|jobvite|bamboohr|ultipro|peoplestrong|pageuppeople|cornerstone|zohorecruit|breezy)/i;
const JOBLINK = /(view (all )?(jobs|vacancies|openings)|search (for )?jobs|current (openings|vacancies|opportunities)|job (openings|search|opportunities)|open (positions|roles|vacancies)|browse jobs|see (all )?(jobs|roles)|explore (jobs|roles|opportunities)|careers?|vacancies|join us)/i;
const SOCIAL = /(linkedin|facebook|instagram|twitter|x\.com|youtube|tiktok|mailto:|tel:|javascript:|\.pdf$)/i;
const KEYWORDS = ['learning', 'talent', 'training', 'culture and engagement'];
const DEADLINE = 75000; // max ms of deep work per company

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(1800);
}

// scroll to the bottom and press "load more" style buttons so every job is on the page
async function expand(page) {
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(700);
    const btn = page.locator('button, a').filter({ hasText: /^\s*(load more|show more|show more results|view more|see more|more jobs|next)\s*$/i }).first();
    if (await btn.count().catch(() => 0)) { await btn.click({ timeout: 2000 }).catch(() => {}); await page.waitForTimeout(1200); } else if (i > 0) break;
  }
}

async function extract(page) {
  return page.evaluate(() => {
    const items = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const text = (a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length > 160) continue;
      const card = a.closest('li, article, tr, [class*="job"], [class*="card"], [class*="result"]');
      const context = ((card && card.innerText) || '').trim().replace(/\s+/g, ' ').slice(0, 300);
      items.push({ text, href: a.href, context });
    }
    return items;
  });
}

// type a keyword in the page's search box (jobs portals) and read the results
async function searchKeyword(page, kw) {
  const box = page.locator('input[type="search"], input[placeholder*="earch" i], input[aria-label*="earch" i], input[name*="keyword" i], input[id*="keyword" i]').first();
  if (!(await box.count().catch(() => 0))) return false;
  try { await box.fill(kw, { timeout: 2500 }); await box.press('Enter', { timeout: 2500 }); await settle(page); return true; } catch { return false; }
}

async function portalLinks(page, here) {
  const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => ({ href: a.href, text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 80) })));
  const seen = new Set([here.split('#')[0]]);
  const out = [];
  for (const l of links) {
    if (!/^https?:/.test(l.href) || SOCIAL.test(l.href)) continue;
    const k = l.href.split('#')[0];
    if (seen.has(k)) continue;
    if (/(supplier|vendor|register|login|log-in|sign-?in|privacy|terms|cookie|forgot|password|help)/i.test(k)) continue;
    if (ATS.test(k) || JOBLINK.test(l.text)) { seen.add(k); out.push({ url: k, ats: ATS.test(k), s: (ATS.test(k) ? 4 : 0) + (/(CandidateExperience|\/jobs|careers?|vacanc)/i.test(k) ? 5 : 0) }); }
  }
  out.sort((a, b) => b.s - a.s);
  return out.slice(0, 2);
}


// ---- Oracle HCM direct search (reads Oracle's own job list, no clicking, newest first, real posted dates) ----
const ORACLE_KEYWORDS = ['learning', 'talent', 'training', 'development', 'organization', 'organisation', 'capability', 'instructional', 'leadership', 'succession', 'human resources', 'hr business partner', 'learning experience', 'culture and engagement', 'culture & engagement'];
const UAE_LOC = /(united arab emirates|\buae\b|dubai|abu dhabi|sharjah|ajman|al ain|ras al khaimah|fujairah|umm al quwain|al dhafra)/i;
const MAX_AGE_DAYS = 21;
function oraclePortal(u) {
  const m = String(u || '').match(/^(https?:\/\/[^/]*oraclecloud[^/]*)\/hcmUI\/CandidateExperience\/[a-z-]+\/sites\/([^/?#]+)/i);
  return m ? { origin: m[1], site: m[2] } : null;
}
async function oracleFetch(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124 Safari/537.36' }, signal: AbortSignal.timeout(25000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (attempt) throw e; await new Promise((res) => setTimeout(res, 1500)); }
  }
}
async function oracleSearch({ origin, site }) {
  const found = new Map();
  const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
  for (const kw of ORACLE_KEYWORDS) {
    let offset = 0, total = 1;
    while (offset < total && offset < 150) {
      const url = `${origin}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList&finder=findReqs;siteNumber=${encodeURIComponent(site)},limit=50,offset=${offset},sortBy=POSTING_DATES_DESC,keyword=${encodeURIComponent('"' + kw + '"')}`;
      const j = await oracleFetch(url);
      const it = (j.items || [])[0] || {};
      total = Number(it.TotalJobsCount || 0);
      const list = it.requisitionList || [];
      for (const r of list) {
        const posted = r.PostedDate ? Date.parse(r.PostedDate) : NaN;
        if (!(posted >= cutoff)) continue;                       // too old or no date: skip
        const loc = r.PrimaryLocation || '';
        if (!(r.PrimaryLocationCountry === 'AE' || UAE_LOC.test(loc))) continue; // UAE only
        const title = String(r.Title || '').replace(/\s+/g, ' ').trim();
        if (!ROLE.test(title) || NOISE.test(title)) continue;
        const href = `${origin}/hcmUI/CandidateExperience/en/sites/${site}/job/${r.Id}`;
        found.set(href, { text: title, href, context: `Posted ${r.PostedDate} | ${loc} | Oracle API` });
      }
      if (!list.length) break;
      offset += 50;
    }
  }
  return [...found.values()];
}

async function scanBrowser(browser, c) {
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', locale: 'en-US' });
  const page = await ctx.newPage();
  const t0 = Date.now();
  const all = [];
  let note = '';
  try {
    const resp = await page.goto(c.url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
    await settle(page);
    if (resp && resp.status() >= 400) return { status: 'failed', matches: 0, note: `HTTP ${resp.status()}`, found: [] };
    const bodyLen = await page.evaluate(() => document.body.innerText.length);
    if (bodyLen < 200) return { status: 'failed', matches: 0, note: 'page empty or blocked', found: [] };
    await expand(page);
    all.push(...await extract(page));
    // deep step 1: keyword search on this page
    for (const kw of KEYWORDS) { if (Date.now() - t0 > DEADLINE) break; if (await searchKeyword(page, kw)) { await expand(page); all.push(...await extract(page)); } }
    // deep step 2: follow the page to the real jobs portal (Oracle, Workday, SuccessFactors ...) and repeat
    const portals = Date.now() - t0 < DEADLINE ? await portalLinks(page, c.url) : [];
    for (const p of portals) {
      if (Date.now() - t0 > DEADLINE) break;
      try {
        const r = await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
        if (r && r.status() >= 400) continue;
        await settle(page); await expand(page);
        all.push(...await extract(page));
        for (const kw of KEYWORDS) { if (Date.now() - t0 > DEADLINE) break; if (await searchKeyword(page, kw)) { await expand(page); all.push(...await extract(page)); } }
        if (p.ats) note = 'portal: ' + p.url.slice(0, 140);
      } catch { /* portal not reachable, ignore */ }
    }
    const hits = all.filter((f) => ROLE.test(f.text) && !NOISE.test(f.text) && f.text.split(' ').length >= 2);
    const seen = new Set();
    const uniq = hits.filter((h) => (seen.has(h.href) ? false : seen.add(h.href)));
    return { status: 'ok', matches: uniq.length, note, found: uniq };
  } catch (e) {
    return { status: 'failed', matches: 0, note: String(e.message).slice(0, 150), found: [] };
  } finally {
    await ctx.close();
  }
}

async function scanOne(browser, c) {
  let b = await scanBrowser(browser, c);
  // one polite retry for temporary problems only (slow page, rate limit, server error)
  if (b.status !== 'ok' && /HTTP (429|500|502|503|521)|Timeout|HTTP2|Execution context/.test(b.note)) {
    await new Promise((r) => setTimeout(r, 5000));
    const b2 = await scanBrowser(browser, c);
    if (b2.status === 'ok' || b2.found.length > b.found.length) b = b2;
  }
  const portals = new Map();
  for (const u of [c.url, (b.note.match(/portal: (\S+)/) || [])[1]]) { const p = oraclePortal(u); if (p) portals.set(p.origin + '|' + p.site, p); }
  let api = [], apiNote = '', apiOk = false;
  for (const p of portals.values()) {
    try { const f = await oracleSearch(p); api.push(...f); apiOk = true; apiNote += ` oracle-api:${p.site}=${f.length}`; }
    catch (e) { apiNote += ` oracle-api-failed:${String(e.message).slice(0, 40)}`; }
  }
  const seen = new Set();
  const found = [...api, ...b.found].filter((f) => (seen.has(f.href) ? false : seen.add(f.href)));
  const status = (b.status === 'ok' || apiOk) ? 'ok' : 'failed';
  return { status, matches: found.length, note: (b.note + apiNote).trim().slice(0, 240), found };
}

const browser = await chromium.launch();
const queue = [...companies.filter((c) => !c.needs_review), ...companies.filter((c) => c.needs_review)];
let ok = 0, failed = 0, added = 0;
async function worker() {
  while (queue.length) {
    const c = queue.shift();
    const r = await scanOne(browser, c);
    r.status === 'ok' ? ok++ : failed++;
    for (const f of r.found) {
      if (isJunk(c, f)) continue;
      const words = f.text.toLowerCase().match(/[a-z0-9]+/g).slice(0, 4).join('-');
      const fp = [slug(c.id), words, jobIdFrom(f.href)].filter(Boolean).join('-').slice(0, 190);
      const res = await db.query(
        'insert into scan_candidates(fingerprint,company_id,company_name,title,url,context) values($1,$2,$3,$4,$5,$6) on conflict do nothing',
        [fp, c.id, c.name, f.text, f.href, f.context]);
      added += res.rowCount;
    }
    await db.query(
      `insert into scan_status(company_id,company_name,url,status,matches,note,scanned_at) values($1,$2,$3,$4,$5,$6,now())
       on conflict (company_id) do update set status=$4, matches=$5, note=$6, scanned_at=now(), url=$3`,
      [c.id, c.name, c.url, r.status, r.matches, r.note]);
    console.log(`${r.status.padEnd(6)} ${String(r.matches).padStart(2)}  ${c.name}  ${r.note}`);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
await browser.close();
await db.end();
console.log(`\nDone. Read OK: ${ok}. Failed: ${failed}. New candidate links saved: ${added}.`);
