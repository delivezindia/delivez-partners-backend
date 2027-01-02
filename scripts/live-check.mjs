#!/usr/bin/env node
// Checks that every live Delivez site answers, the way a visitor would reach it. Read-only: GET requests and a TLS
// handshake, nothing is written anywhere. Run by the "Live sites" workflow every 15 minutes; run it by hand too:
//
//   node scripts/live-check.mjs                     print the results
//   node scripts/live-check.mjs --report out.md     also write them as Markdown (the workflow posts this)
//   EXPECT_COMMIT=<sha> node scripts/live-check.mjs  warn when the live API runs older code than <sha>
//
// A site is DOWN (exit 1) when it doesn't answer, answers with an error, its health check says the database is
// down, a web app's page loads but its code doesn't, or its HTTPS certificate expires within 3 days. It is a
// WARNING (exit 0) when it is slow, the certificate expires within 14 days, or the API runs older code than GitHub.
// Every failing check is tried again once after 20 seconds, so a single blip doesn't count.
import { writeFileSync } from 'node:fs';
import { connect } from 'node:tls';

// LIVE_SITES='[{"name":"…","url":"…","kind":"api|web|vault"}]' replaces the list (for trying the check itself).
const DEFAULT_SITES = [
  { name: 'Partners API', url: 'https://partners.api.delivez.com/v1/health', kind: 'api' },
  { name: 'Partner app', url: 'https://partner.delivez.com/', kind: 'web' },
  { name: 'Admin console', url: 'https://partners.admin.delivez.com/', kind: 'web' },
  { name: 'Customer app (Delivez Now)', url: 'https://now.delivez.com/', kind: 'web' },
  { name: 'Delivez Vault', url: 'https://vault.delivez.com/v1/health', kind: 'vault' },
];
const SITES = process.env.LIVE_SITES ? JSON.parse(process.env.LIVE_SITES) : DEFAULT_SITES;

const TIMEOUT_MS = 15_000;
const SLOW_MS = 5_000;
const RETRY_AFTER_MS = 20_000;
const CERT_WARN_DAYS = 14;
const CERT_FAIL_DAYS = 3;

const args = process.argv.slice(2);
const reportPath = args.includes('--report') ? args[args.indexOf('--report') + 1] : null;
const expectCommit = (process.env.EXPECT_COMMIT || '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  const started = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow', headers: { 'user-agent': 'delivez-live-check' } });
  const body = await res.text();
  return { status: res.status, body, ms: Date.now() - started, type: res.headers.get('content-type') || '' };
}

/** Days until the site's HTTPS certificate expires. */
function certDays(host) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: 443, servername: host, timeout: TIMEOUT_MS }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (!cert?.valid_to) return reject(new Error('no certificate'));
      resolve(Math.floor((new Date(cert.valid_to).getTime() - Date.now()) / 86_400_000));
    });
    socket.on('timeout', () => socket.destroy(new Error('TLS handshake timed out')));
    socket.on('error', reject);
  });
}

/** One try at one site: { down: [reasons], warn: [reasons], ms, info } */
async function checkOnce(site) {
  const down = [], warn = [];
  let info = '';
  const host = new URL(site.url).host;
  let r;
  try {
    r = await get(site.url);
  } catch (e) {
    return { down: [`no answer (${e.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS / 1000}s` : e.cause?.code || e.message})`], warn, ms: null, info };
  }
  if (r.status >= 400) down.push(`answered HTTP ${r.status}`);
  else if (site.kind === 'api' || site.kind === 'vault') {
    let j = null;
    try { j = JSON.parse(r.body); } catch { down.push('health check did not return JSON'); }
    if (j) {
      if (j.db !== 'up') down.push(`database is ${j.db ?? 'unknown'}`);
      else if (j.status !== 'ok') down.push(`health status is ${j.status}`);
      if (j.stale) warn.push('new code was pulled but not built: old code is still answering (run ./deploy/backend/update.sh)');
      if (j.commit) {
        info = `build ${j.commit}`;
        if (expectCommit && !expectCommit.startsWith(j.commit) && !j.commit.startsWith(expectCommit.slice(0, 7)))
          warn.push(`runs ${j.commit}, GitHub main is ${expectCommit.slice(0, 7)}: the server hasn't been updated`);
      }
    }
  } else {
    // A web app: the page must be the app, and the code it loads must be there (a half-finished deploy breaks this).
    if (!/<div id="root"/.test(r.body)) down.push('page is not the app (no <div id="root">)');
    const script = r.body.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
    if (!script) down.push('page loads no app code');
    else {
      try {
        const js = await get(new URL(script, site.url).href);
        if (js.status >= 400) down.push(`app code ${script} answers HTTP ${js.status}`);
        else if (!/javascript/.test(js.type)) down.push(`app code ${script} is not JavaScript (${js.type || 'no type'})`);
      } catch (e) {
        down.push(`app code ${script} did not load (${e.message})`);
      }
    }
  }
  if (r.ms > SLOW_MS) warn.push(`slow: ${(r.ms / 1000).toFixed(1)}s`);
  try {
    const days = await certDays(host);
    if (days < CERT_FAIL_DAYS) down.push(days < 0 ? `HTTPS certificate expired ${-days} days ago` : `HTTPS certificate expires in ${days} days`);
    else if (days < CERT_WARN_DAYS) warn.push(`HTTPS certificate expires in ${days} days (renew: sudo certbot renew)`);
    info = [info, `certificate ${days} days`].filter(Boolean).join(' · ');
  } catch (e) {
    down.push(`HTTPS check failed (${e.message})`);
  }
  return { down, warn, ms: r.ms, info };
}

async function check(site) {
  let res = await checkOnce(site);
  if (res.down.length) {
    await sleep(RETRY_AFTER_MS);
    res = await checkOnce(site);
  }
  return { ...site, ...res };
}

const results = await Promise.all(SITES.map(check));
const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
const down = results.filter((r) => r.down.length);
const warned = results.filter((r) => !r.down.length && r.warn.length);

for (const r of results) {
  const mark = r.down.length ? 'DOWN' : r.warn.length ? 'WARN' : 'ok  ';
  console.log(`${mark}  ${r.name.padEnd(28)} ${r.ms == null ? '—' : `${r.ms}ms`.padStart(7)}  ${[...r.down, ...r.warn].join('; ') || r.info}`);
}
console.log(down.length ? `\n${down.length} site(s) down: ${down.map((r) => r.name).join(', ')}` : `\nAll ${results.length} sites up${warned.length ? `, ${warned.length} with a warning` : ''}.`);

if (reportPath) {
  const cell = (s) => String(s).replace(/\|/g, '\\|');
  const lines = [
    down.length ? `**${down.length} site(s) down** — ${down.map((r) => r.name).join(', ')}` : `**All ${results.length} sites up**${warned.length ? ` (${warned.length} with a warning)` : ''}`,
    '',
    `Checked ${when} (India time).`,
    '',
    '| Site | State | Time | Details |',
    '|---|---|---|---|',
    ...results.map((r) => `| [${r.name}](${r.url}) | ${r.down.length ? '🔴 Down' : r.warn.length ? '🟡 Warning' : '🟢 Up'} | ${r.ms == null ? '—' : `${(r.ms / 1000).toFixed(2)}s`} | ${cell([...r.down, ...r.warn].join('; ') || r.info)} |`),
  ];
  writeFileSync(reportPath, lines.join('\n') + '\n');
}
process.exit(down.length ? 1 : 0);
