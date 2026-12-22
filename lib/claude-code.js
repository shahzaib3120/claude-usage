// Claude Code usage from the local session transcripts in ~/.claude/projects.
//
// Every assistant message in a transcript carries token usage, model, cwd and
// sessionId. Sessions also log a `session-owner` (which account) and a
// `cost-state` (Claude Code's own per-model cost estimate). We:
//   - count tokens per message (deduped by message id),
//   - spread each session's per-model cost over its messages by weighted tokens,
//   - fall back to a per-model rate calibrated from other sessions when a
//     session has no cost-state.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const CONFIG_DIRS = (process.env.CLAUDE_CONFIG_DIRS || process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'))
  .split(',')
  .map((d) => d.trim().replace(/^~(?=$|[\\/])/, HOME))
  .filter(Boolean);
const ACCOUNTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'accounts.json');

// Relative price weights shared by all Claude models (input = 1).
const W = { in: 1, cw5: 1.25, cw1h: 2, cr: 0.1, out: 5 };
const weight = (t) => t.in * W.in + t.cw5 * W.cw5 + t.cw1h * W.cw1h + t.cr * W.cr + t.out * W.out;

export const expandHome = (p) => path.resolve(p.replace(/^~(?=$|[\\/])/, HOME));
const encode = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
// Compare folders the way the OS does: Windows paths are case-insensitive and may use either slash.
const WIN = process.platform === 'win32';
const norm = (p) => {
  const s = WIN ? p.replace(/\//g, '\\').toLowerCase() : p;
  return s.replace(/[\\/]+$/, ''); // "C:\\" -> "c:", "/" -> ""
};
const localDay = (d) => {
  const z = new Date(d);
  return `${z.getFullYear()}-${String(z.getMonth() + 1).padStart(2, '0')}-${String(z.getDate()).padStart(2, '0')}`;
};

// ---------- account names (learned from ~/.claude.json as you switch accounts) ----------
function accountNames() {
  let names = {};
  try {
    names = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
  } catch {}
  for (const dir of [HOME, ...CONFIG_DIRS]) {
    try {
      const a = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')).oauthAccount;
      if (a?.accountUuid && !names[a.accountUuid]) {
        names[a.accountUuid] = [a.organizationName, a.emailAddress].filter(Boolean).join(' · ') || a.accountUuid;
        fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(names, null, 2), { mode: 0o600 });
      }
    } catch {}
  }
  return names;
}

// ---------- transcript parsing ----------
// Token usage is written per reply, spread through each transcript, so every line has to be looked
// at once. Transcripts only ever grow at the end, so we remember how far we got in each file (on
// disk, between runs) and afterwards read only what was appended. Files can be bigger than the
// largest string Node allows, so they're read in chunks and only the lines we use are decoded.
const CHUNK = 8 * 1024 * 1024;
const WANTED = ['"type":"assistant"', '"type":"session-owner"', '"type":"cost-state"', '"type":"ai-title"'];
const CACHE_VERSION = 1;
const CACHE_FILE =
  process.env.CLAUDE_USAGE_CACHE ||
  path.join(
    WIN ? process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local') : process.env.XDG_CACHE_HOME || path.join(HOME, '.cache'),
    'claude-usage',
    'transcripts.json',
  );
let store = null;
let dirty = false;
function cache() {
  if (!store) {
    try {
      const s = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (s.v === CACHE_VERSION) store = s;
    } catch {}
    store ??= { v: CACHE_VERSION, parsed: {}, tails: {} };
  }
  return store;
}
function saveCache() {
  if (!dirty) return;
  for (const kind of ['parsed', 'tails']) for (const f of Object.keys(store[kind])) if (!fs.existsSync(f)) delete store[kind][f];
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, CACHE_FILE);
    dirty = false;
  } catch {} // a cache we can't write just means the next run reads everything again
}

function decode(line, onLine) {
  if (!line.length || !WANTED.some((w) => line.includes(w))) return;
  let l;
  try {
    l = JSON.parse(line.toString('utf8'));
  } catch {
    return;
  }
  onLine(l);
}
// Read `file` from byte `start`; returns the offset just past the last complete line.
function scan(file, start, onLine) {
  const fd = fs.openSync(file, 'r');
  let pos = start, done = start;
  try {
    const buf = Buffer.alloc(CHUNK);
    let rest = Buffer.alloc(0);
    for (let n; (n = fs.readSync(fd, buf, 0, CHUNK, pos)); ) {
      pos += n;
      const data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      let s = 0;
      for (let nl; (nl = data.indexOf(10, s)) !== -1; s = nl + 1) decode(data.subarray(s, nl), onLine);
      done = pos - (data.length - s);
      rest = Buffer.from(data.subarray(s));
    }
    // a last line without a newline may still be being written: use it, but read it again next time
    if (rest.length) decode(rest, onLine);
  } finally {
    fs.closeSync(fd);
  }
  return done;
}

function addLine(data, l) {
  if (l.type === 'assistant' && l.message?.usage && l.message.model !== '<synthetic>') {
    const u = l.message.usage;
    const cw1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
    data.msgs.push({
      id: `${l.message.id}:${l.requestId || ''}`,
      ts: l.timestamp,
      cwd: l.cwd || '',
      session: l.sessionId,
      model: l.message.model,
      in: u.input_tokens || 0,
      cw1h,
      cw5: (u.cache_creation_input_tokens || 0) - cw1h,
      cr: u.cache_read_input_tokens || 0,
      out: u.output_tokens || 0,
    });
  } else if (l.type === 'session-owner') {
    data.owners[l.sessionId] = l.accountUuid;
  } else if (l.type === 'cost-state' && l.modelUsage) {
    data.costs[l.sessionId] = l.modelUsage; // later lines are cumulative; keep last
  } else if (l.type === 'ai-title') {
    data.titles[l.sessionId] = l.aiTitle || l.title || data.titles[l.sessionId];
  }
}

const fresh = (hit, st) => hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size;
function parseFile(file) {
  const parsed = cache().parsed;
  const st = fs.statSync(file);
  let hit = parsed[file];
  if (fresh(hit, st)) return hit.data;
  // new file, or it shrank (rewritten): start over; otherwise carry on from where we stopped
  if (!hit || st.size < hit.offset) hit = { offset: 0, data: { msgs: [], owners: {}, costs: {}, titles: {} } };
  hit.offset = scan(file, hit.offset, (l) => addLine(hit.data, l));
  hit.mtimeMs = st.mtimeMs;
  hit.size = st.size;
  parsed[file] = hit;
  dirty = true;
  return hit.data;
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.jsonl')) yield p;
  }
}

// Cost-states from *every* project, so a folder whose own sessions have none can still be
// priced. They sit near the end of a transcript, so only each file's tail is read.
const TAIL = 512 * 1024;
function allCostStates() {
  const { parsed, tails } = cache();
  const costs = {};
  for (const cfg of CONFIG_DIRS) {
    const projects = path.join(cfg, 'projects');
    if (!fs.existsSync(projects)) continue;
    for (const f of walk(projects)) {
      let st;
      try {
        st = fs.statSync(f);
      } catch {
        continue;
      }
      if (fresh(parsed[f], st)) {
        Object.assign(costs, parsed[f].data.costs);
        continue;
      }
      if (!fresh(tails[f], st)) {
        const found = {};
        const start = Math.max(0, st.size - TAIL);
        scan(f, start, (l) => {
          if (l.type === 'cost-state' && l.modelUsage) found[l.sessionId] = l.modelUsage;
        });
        tails[f] = { mtimeMs: st.mtimeMs, size: st.size, found };
        dirty = true;
      }
      Object.assign(costs, tails[f].found);
    }
  }
  return costs;
}

export function claudeUsage({ root, days }) {
  const rootAbs = expandHome(root);
  const rootN = norm(rootAbs);
  const prefix = encode(rootN);
  const inRoot = (cwd) => {
    const c = norm(cwd);
    return c === rootN || c.startsWith(rootN + path.sep);
  };

  // Gather from every project dir whose encoded name could hold the folder or its subfolders.
  const msgs = new Map();
  const owners = {}, costs = {}, titles = {};
  for (const cfg of CONFIG_DIRS) {
    const projects = path.join(cfg, 'projects');
    if (!fs.existsSync(projects)) continue;
    for (const d of fs.readdirSync(projects)) {
      if (!(WIN ? d.toLowerCase() : d).startsWith(prefix)) continue;
      for (const f of walk(path.join(projects, d))) {
        const p = parseFile(f);
        for (const m of p.msgs) if (!msgs.has(m.id)) msgs.set(m.id, m);
        Object.assign(owners, p.owners);
        Object.assign(costs, p.costs);
        for (const [k, v] of Object.entries(p.titles)) if (v) titles[k] = v;
      }
    }
  }

  // ---- cost: per session/model, spread over messages by weight ----
  const all = [...msgs.values()].filter((m) => inRoot(m.cwd));
  const sessModelW = new Map(); // `${session}|${model}` -> total weight (all of session's msgs, any folder)
  for (const m of msgs.values()) {
    const k = `${m.session}|${m.model}`;
    sessModelW.set(k, (sessModelW.get(k) || 0) + weight(m));
  }
  // calibrated $/weight per model from cost-states, for sessions that lack one
  const cal = {};
  for (const mu of Object.values({ ...allCostStates(), ...costs })) {
    for (const [model, c] of Object.entries(mu)) {
      const cw1h = c.cacheCreationEphemeral1hInputTokens || 0;
      const w = weight({ in: c.inputTokens || 0, cw1h, cw5: (c.cacheCreationInputTokens || 0) - cw1h, cr: c.cacheReadInputTokens || 0, out: c.outputTokens || 0 });
      if (w > 0 && c.costUSD > 0) {
        cal[model] ??= { cost: 0, w: 0 };
        cal[model].cost += c.costUSD;
        cal[model].w += w;
      }
    }
  }
  let uncosted = 0;
  for (const m of all) {
    const sc = costs[m.session]?.[m.model]?.costUSD;
    if (sc != null) m.cost = (sc * weight(m)) / (sessModelW.get(`${m.session}|${m.model}`) || 1);
    else if (cal[m.model]) m.cost = (weight(m) * cal[m.model].cost) / cal[m.model].w;
    else {
      m.cost = 0;
      uncosted++;
    }
  }

  // ---- time window ----
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const inWin = all.filter((m) => new Date(m.ts) >= start);

  const names = accountNames();
  const acctName = (s) => {
    const u = owners[s];
    return u ? names[u] || `Account ${u.slice(0, 8)}` : 'Unknown account';
  };
  const sub = (cwd) => {
    const c = norm(cwd);
    return c === rootN ? '(root)' : cwd.slice(rootN.length + 1).split(/[\\/]/)[0];
  };
  const tok = (m) => m.in + m.cw5 + m.cw1h + m.cr + m.out;

  const group = (keyFn) => {
    const g = new Map();
    for (const m of inWin) {
      const k = keyFn(m);
      const a = g.get(k) || { cost: 0, in: 0, cw: 0, cr: 0, out: 0, n: 0, last: '' };
      a.cost += m.cost;
      a.in += m.in;
      a.cw += m.cw5 + m.cw1h;
      a.cr += m.cr;
      a.out += m.out;
      a.n++;
      if (m.ts > a.last) a.last = m.ts;
      g.set(k, a);
    }
    return [...g].sort((x, y) => y[1].cost - x[1].cost);
  };
  const tokenCols = ['Messages', 'Input', 'Cache write', 'Cache read', 'Output', '≈ Cost'];
  const tokenTypes = ['int', 'int', 'int', 'int', 'int', 'money'];
  const tokenRow = (a) => [a.n, a.in, a.cw, a.cr, a.out, a.cost];

  const dailyMap = new Map();
  for (let d = new Date(start); d <= new Date(); d.setDate(d.getDate() + 1)) dailyMap.set(localDay(d), { value: 0, tokens: 0 });
  for (const m of inWin) {
    const e = dailyMap.get(localDay(m.ts));
    if (e) {
      e.value += m.cost;
      e.tokens += tok(m);
    }
  }
  const daily = [...dailyMap].map(([date, v]) => ({ date, ...v }));
  const sum = (f) => inWin.reduce((s, m) => s + f(m), 0);
  const sessions = new Set(inWin.map((m) => m.session));

  saveCache();
  return {
    ok: true,
    root: rootAbs,
    currency: 'usd',
    total: sum((m) => m.cost),
    daily,
    stats: [
      { label: '≈ Cost (API rates)', value: sum((m) => m.cost), type: 'money' },
      { label: 'Total tokens', value: sum(tok), type: 'int' },
      { label: 'Output tokens', value: sum((m) => m.out), type: 'int' },
      { label: 'Messages', value: inWin.length, type: 'int' },
      { label: 'Sessions', value: sessions.size, type: 'int' },
    ],
    breakdowns: [
      { title: 'By folder', columns: ['Folder', ...tokenCols], types: ['text', ...tokenTypes], rows: group((m) => sub(m.cwd)).map(([k, a]) => [k, ...tokenRow(a)]), wide: true },
      { title: 'By account', columns: ['Account', 'Messages', 'Total tokens', '≈ Cost'], types: ['text', 'int', 'int', 'money'], rows: group((m) => acctName(m.session)).map(([k, a]) => [k, a.n, a.in + a.cw + a.cr + a.out, a.cost]) },
      { title: 'By model', columns: ['Model', 'Messages', 'Total tokens', '≈ Cost'], types: ['text', 'int', 'int', 'money'], rows: group((m) => m.model).map(([k, a]) => [k, a.n, a.in + a.cw + a.cr + a.out, a.cost]) },
      {
        title: 'Sessions',
        columns: ['Session', 'Folder', 'Last active', 'Total tokens', '≈ Cost'],
        types: ['text', 'text', 'datetime', 'int', 'money'],
        rows: group((m) => m.session).map(([s, a]) => {
          const m = inWin.find((x) => x.session === s);
          return [titles[s] || s.slice(0, 8), sub(m.cwd), a.last, a.in + a.cw + a.cr + a.out, a.cost];
        }),
        wide: true,
      },
    ],
    warnings: uncosted ? [`${uncosted} messages from models with no cost data are counted as $0.`] : [],
  };
}
