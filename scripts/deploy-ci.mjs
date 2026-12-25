// Cloudflare deploy for CI (GitHub Actions). Run: node scripts/deploy-ci.mjs
// Creates the D1 database on first run, patches the database_id into the
// CI checkout's wrangler.jsonc (never committed), applies migrations, builds,
// deploys, and sets optional secrets (values piped via stdin, never logged).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DB_NAME = 'target-portal';
const CONFIG_PATH = 'wrangler.jsonc';
const OPTIONAL_SECRETS = ['BOOTSTRAP_ADMIN_PASSWORD', 'BREVO_API_KEY', 'MAIL_FROM', 'APP_URL', 'MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET'];
/** Mail keys a copy gets too (Microsoft 365), with its own address as APP_URL; each copy's admin turns its emails on or off. */
const COPY_MAIL_SECRETS = ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MAIL_FROM', 'BREVO_API_KEY'];

/** Strip // and /* *\/ comments and trailing commas from JSONC, respecting strings. */
function stripJsonc(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * Replace the database_id of the D1 binding whose database_name is "target-portal".
 * Comments and formatting are normalized; the result is plain (valid) JSONC.
 * @param {string} wranglerJsoncText
 * @param {string} databaseId
 * @returns {string}
 */
export function patchDatabaseId(wranglerJsoncText, databaseId) {
  const config = JSON.parse(stripJsonc(wranglerJsoncText));
  const binding = Array.isArray(config.d1_databases)
    ? config.d1_databases.find((d) => d && d.database_name === DB_NAME)
    : undefined;
  if (!binding) throw new Error(`No D1 binding with database_name "${DB_NAME}" found in wrangler config`);
  binding.database_id = databaseId;
  return JSON.stringify(config, null, 2) + '\n';
}

/** Parse `wrangler d1 list --json` stdout defensively (banner lines may precede the JSON). */
export function parseDatabaseList(stdout) {
  const tryParse = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  let parsed = tryParse(stdout.trim());
  if (parsed === undefined) {
    const last = stdout.lastIndexOf(']');
    for (let start = stdout.indexOf('['); start !== -1 && last > start; start = stdout.indexOf('[', start + 1)) {
      parsed = tryParse(stdout.slice(start, last + 1));
      if (parsed !== undefined) break;
    }
  }
  if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.result)) parsed = parsed.result;
  return Array.isArray(parsed) ? parsed : [];
}

export function findDatabaseId(list) {
  const db = list.find((d) => d && d.name === DB_NAME);
  return db ? db.uuid ?? db.id : undefined;
}

function wrangler(args, { input, echo = true, env } = {}) {
  const r = spawnSync('npx', ['wrangler', ...args], { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) });
  if (echo) {
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
  }
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function must(result, what) {
  if (result.status !== 0) {
    console.error(`FAILED: ${what} (exit ${result.status})`);
    process.exit(1);
  }
  return result;
}

function main() {
  if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
    console.log(
      'Cloudflare deploy skipped: add repository secrets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID ' +
        '(Settings > Secrets and variables > Actions) to enable deploy.',
    );
    return;
  }

  const listDatabases = () => parseDatabaseList(must(wrangler(['d1', 'list', '--json'], { echo: false }), 'wrangler d1 list').stdout);
  let id = findDatabaseId(listDatabases());
  if (!id) {
    console.log(`D1 database "${DB_NAME}" not found; creating it.`);
    must(wrangler(['d1', 'create', DB_NAME]), 'wrangler d1 create');
    id = findDatabaseId(listDatabases());
  }
  if (!id) {
    console.error(`FAILED: could not determine the uuid of D1 database "${DB_NAME}"`);
    process.exit(1);
  }
  console.log(`Using D1 database "${DB_NAME}" (${id}).`);

  writeFileSync(CONFIG_PATH, patchDatabaseId(readFileSync(CONFIG_PATH, 'utf8'), id));

  must(wrangler(['d1', 'migrations', 'apply', DB_NAME, '--remote']), 'wrangler d1 migrations apply');
  runDataResets();

  const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit' });
  if (build.status !== 0) {
    console.error('FAILED: npm run build');
    process.exit(1);
  }
  const deploy = must(wrangler(['deploy']), 'wrangler deploy');

  for (const name of OPTIONAL_SECRETS) {
    const value = process.env[name];
    if (!value) continue;
    // Value goes via stdin only; output is not echoed so nothing secret can reach the logs.
    const r = wrangler(['secret', 'put', name], { input: value, echo: false });
    if (r.status !== 0) {
      console.error(`FAILED: wrangler secret put ${name} (exit ${r.status})`);
      process.exit(1);
    }
    console.log(`Secret ${name} set.`);
  }

  const url = (deploy.stdout + deploy.stderr).match(/https:\/\/\S+\.workers\.dev\S*/);
  console.log(url ? `Deployed URL: ${url[0]}` : 'Deployed (URL line not found in wrangler output).');

  deployCopies();
}

/**
 * Copies of the portal (PORTAL_COPIES secret, a JSON list of {worker, db, name}): each is the same code as its
 * own Worker with its own D1 database. A copy's database starts as a clone of the main one (first deploy only),
 * with the portal name set; after that each copy keeps its own data and gets every later code deploy and
 * migration. The names come from the secret, never from the code. Brevo keys are not set on copies; the
 * Microsoft 365 keys are (COPY_MAIL_SECRETS), and each portal's admin turns its emails on or off in Cycle setup.
 */
export function parseCopies(raw) {
  if (!raw) return [];
  let list;
  try { list = JSON.parse(raw); } catch { throw new Error('PORTAL_COPIES must be JSON'); }
  if (!Array.isArray(list)) throw new Error('PORTAL_COPIES must be a JSON list');
  const ok = /^[a-z0-9][a-z0-9-]{1,62}$/;
  return list.map((c, i) => {
    if (!c || !ok.test(c.worker ?? '') || !ok.test(c.db ?? '') || c.worker === 'target-portal' || c.db === DB_NAME) throw new Error(`PORTAL_COPIES[${i}]: worker and db must be lowercase names, other than the main ones`);
    const domain = typeof c.domain === 'string' && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(c.domain) ? c.domain : undefined;
    return { worker: c.worker, db: c.db, name: typeof c.name === 'string' ? c.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '', ...(domain ? { domain } : {}) };
  });
}

/** The main wrangler config with another Worker name and D1 database. */
export function copyConfig(wranglerJsoncText, worker, dbName, dbId, domain) {
  const config = JSON.parse(stripJsonc(wranglerJsoncText));
  config.name = worker;
  // Its own address on a domain of the account (a Custom Domain: Cloudflare adds the DNS record and certificate).
  if (domain) config.routes = [{ pattern: domain, custom_domain: true }];
  const b = config.d1_databases.find((d) => d && d.database_name === DB_NAME);
  b.database_name = dbName;
  b.database_id = dbId;
  return JSON.stringify(config, null, 2) + '\n';
}

const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * D1 refuses one SQL statement over 100 KB. An exported INSERT with long text (JSON of a cycle, a logo) is
 * split: the row goes in with the first part of each long value, then UPDATEs add the rest, part by part.
 * Statements are found outside quotes, so text with ';' or new lines stays whole.
 */
export function splitLongInserts(sql, max = 90_000, part = 20_000) {
  const out = [];
  for (const st of sqlStatements(sql)) {
    if (Buffer.byteLength(st) <= max || !/^INSERT\s+INTO\s/i.test(st)) { out.push(st); continue; }
    const m = /^INSERT\s+INTO\s+("(?:[^"]|"")+"|[\w$]+)\s*\(([^)]*)\)\s*VALUES\s*\(([\s\S]*)\)\s*$/i.exec(st);
    if (!m) throw new Error('a long INSERT could not be split');
    const table = m[1];
    const cols = splitTop(m[2]).map((c) => c.trim());
    const vals = splitTop(m[3]).map((v) => v.trim());
    if (cols.length !== vals.length) throw new Error('a long INSERT could not be split');
    const text = (v) => (/^'[\s\S]*'$/.test(v) ? v.slice(1, -1).replace(/''/g, "'") : null);
    const lit = (t) => `'${t.replace(/'/g, "''")}'`;
    const long = vals.map((v) => { const t = text(v); return t !== null && t.length > part ? t : null; });
    const first = vals.map((v, i) => (long[i] !== null ? lit(long[i].slice(0, part)) : v));
    const key = cols.map((c, i) => (long[i] === null ? `${c} IS ${vals[i]}` : null)).filter(Boolean).join(' AND ');
    if (!key) throw new Error('a long INSERT has no short column to find its row by');
    out.push(`INSERT INTO ${table} (${cols.join(',')}) VALUES(${first.join(',')})`);
    cols.forEach((c, i) => {
      const t = long[i];
      if (t === null) return;
      for (let k = part; k < t.length; k += part) out.push(`UPDATE ${table} SET ${c} = ${c} || ${lit(t.slice(k, k + part))} WHERE ${key}`);
    });
  }
  return out.map((x) => `${x};`).join('\n') + '\n';
}

/** SQL statements (without the ';'), split outside '...' and "..." quotes. */
function sqlStatements(sql) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (q) {
      cur += ch;
      if (ch === q) { if (sql[i + 1] === q) { cur += sql[++i]; } else q = null; }
    } else if (ch === "'" || ch === '"') { q = ch; cur += ch; }
    else if (ch === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Items of a list split at top-level commas (outside quotes and parentheses). */
function splitTop(s) {
  const out = [];
  let cur = '';
  let q = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === q) { if (s[i + 1] === q) cur += s[++i]; else q = null; } continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** The second Cloudflare account the copies go to (CF2_API_TOKEN, CF2_ACCOUNT_ID), or null. */
const altAccount = () => (process.env.CF2_API_TOKEN && process.env.CF2_ACCOUNT_ID
  ? { CLOUDFLARE_API_TOKEN: process.env.CF2_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: process.env.CF2_ACCOUNT_ID } : null);

function deployCopies() {
  // The list given to this run (secret or the manual run's input) is kept in the main database, so later
  // deploys update the copies too; else the kept list is used.
  let raw = process.env.PORTAL_COPIES || '';
  if (raw) {
    parseCopies(raw);
    must(wrangler(['d1', 'execute', DB_NAME, '--remote', '--yes', '--command',
      `INSERT INTO settings(key, value) VALUES ('portal_copies_json', ${sqlStr(raw)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`], { echo: false }), 'keep the copies list');
  } else {
    raw = query(`SELECT value FROM settings WHERE key = 'portal_copies_json'`)[0]?.value ?? '';
  }
  const copies = parseCopies(raw);
  if (!copies.length) return;
  const env = altAccount();
  if (!env) { console.log('Portal copies wait for the CF2_API_TOKEN and CF2_ACCOUNT_ID secrets (their Cloudflare account).'); return; }
  const w = (args, o = {}) => wrangler(args, { ...o, env });
  const listAlt = () => parseDatabaseList(must(w(['d1', 'list', '--json'], { echo: false }), 'copies: d1 list').stdout);
  copies.forEach((c, i) => {
    const tag = `copy ${i + 1}`;
    const find = () => { const d = listAlt().find((x) => x && x.name === c.db); return d ? d.uuid ?? d.id : undefined; };
    let id = find();
    if (!id) {
      must(w(['d1', 'create', c.db], { echo: false }), `${tag}: d1 create`);
      id = find();
      if (!id) { console.error(`FAILED: ${tag}: no database id`); process.exit(1); }
    }
    const cfg = `wrangler.copy-${i}.jsonc`;
    writeFileSync(cfg, copyConfig(readFileSync(CONFIG_PATH, 'utf8'), c.worker, c.db, id, c.domain));
    const has = (() => {
      const r = must(w(['d1', 'execute', c.db, '--remote', '--json', '--command', `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'users'`, '-c', cfg], { echo: false }), `${tag}: check`);
      return Number(parseDatabaseList(r.stdout)[0]?.results?.[0]?.n ?? 0) > 0;
    })();
    if (!has) {
      // A new copy (or one whose clone did not finish): the main database's data, cloned once.
      console.log(`${tag}: cloning the main database.`);
      const dump = `/tmp/portal-clone-${i}.sql`;
      must(wrangler(['d1', 'export', DB_NAME, '--remote', '--output', dump], { echo: false }), `${tag}: export`);
      const parts = `/tmp/portal-clone-${i}-split.sql`;
      writeFileSync(parts, splitLongInserts(readFileSync(dump, 'utf8')));
      const r = w(['d1', 'execute', c.db, '--remote', '--yes', '--file', parts, '-c', cfg], { echo: false });
      if (r.status !== 0) {
        // Only the error's first words (no data): the logs of this repository are public.
        const msg = (r.stderr + r.stdout).split('\n').find((x) => /error/i.test(x)) ?? '';
        console.error(`${tag}: import error: ${msg.replace(/'[^']*'/g, "'…'").slice(0, 160)}`);
        console.error(`FAILED: ${tag}: import`);
        process.exit(1);
      }
      if (c.name) {
        const v = `json_set(json_set(coalesce((SELECT value FROM settings WHERE key = 'portal_name_json'), '{}'), '$.en', ${sqlStr(c.name)}), '$.ar', ${sqlStr(c.name)})`;
        must(w(['d1', 'execute', c.db, '--remote', '--yes', '-c', cfg, '--command',
          `INSERT INTO settings(key, value) VALUES ('portal_name_json', ${v}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`], { echo: false }), `${tag}: name`);
      }
      console.log(`${tag}: cloned.`);
    }
    must(w(['d1', 'migrations', 'apply', c.db, '--remote', '-c', cfg], { echo: false }), `${tag}: migrations`);
    // Wrangler's own deploy output (no data in it): shown when it fails.
    const d = w(['deploy', '-c', cfg], { echo: false });
    if (d.status !== 0) {
      console.error((d.stderr + d.stdout).split('\n').filter((x) => x.trim() && !/https?:\/\/\S+\?/.test(x)).slice(-25).join('\n').slice(0, 3000));
      console.error(`FAILED: ${tag}: deploy`);
      process.exit(1);
    }
    const pw = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    if (pw) must(w(['secret', 'put', 'BOOTSTRAP_ADMIN_PASSWORD', '-c', cfg], { input: pw, echo: false }), `${tag}: secret`);
    const e = process.env;
    const graphSet = ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET'].every((n) => e[n]);
    if (e.MAIL_FROM && (graphSet || e.BREVO_API_KEY)) {
      for (const n of COPY_MAIL_SECRETS.filter((x) => e[x])) must(w(['secret', 'put', n, '-c', cfg], { input: process.env[n], echo: false }), `${tag}: mail secret`);
      if (c.domain) must(w(['secret', 'put', 'APP_URL', '-c', cfg], { input: `https://${c.domain}`, echo: false }), `${tag}: app url`);
      console.log(`${tag}: mail set.`);
    }
    const url = (d.stdout + d.stderr).match(/https:\/\/\S+\.workers\.dev/);
    console.log(`${tag}: deployed${url ? ` at ${url[0]}` : ''}${c.domain ? ` and https://${c.domain}` : ''}.`);
  });
}

/** Rows of one SQL query on the remote database (wrangler --json output). */
function query(sql, db = DB_NAME, cfg = null) {
  const r = must(wrangler(['d1', 'execute', db, '--remote', '--json', '--command', sql, ...(cfg ? ['-c', cfg] : [])], { echo: false }), `query: ${sql}`);
  const parsed = parseDatabaseList(r.stdout); // the same tolerant parse: banner lines may come first
  return parsed[0] && Array.isArray(parsed[0].results) ? parsed[0].results : [];
}

const RESET_TABLES = ['data_routes', 'data_months', 'cycles', 'head_approvals', 'notifications', 'months'];

/**
 * One-time data clean-ups (scripts/data-reset/<date>.sql), each run once: the
 * file writes the marker settings row data_reset_<yyyymmdd> at its end.
 * Only row counts are printed.
 */
export function runDataResets(dir = 'scripts/data-reset', db = DB_NAME, cfg = null) {
  if (!existsSync(dir)) return;
  const c = cfg ? ['-c', cfg] : [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    const key = `data_reset_${f.replace(/\D/g, '')}`;
    if (query(`SELECT value FROM settings WHERE key = '${key}'`, db, cfg).length) {
      console.log(`Data reset ${f}: already done.`);
      continue;
    }
    const counts = () => RESET_TABLES.map((t) => `${t}=${query(`SELECT COUNT(*) AS n FROM ${t}`, db, cfg)[0]?.n ?? '?'}`).join(' ');
    console.log(`Data reset ${f}: before ${counts()}`);
    must(wrangler(['d1', 'execute', db, '--remote', '--yes', '--file', `${dir}/${f}`, ...c], { echo: false }), `data reset ${f}`);
    console.log(`Data reset ${f}: after  ${counts()}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
