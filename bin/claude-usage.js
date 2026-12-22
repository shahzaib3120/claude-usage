#!/usr/bin/env node
// Claude Code usage for the current folder (and its subfolders), in the terminal.
//   npx github:shahzaib3120/claude-usage        → interactive view of this folder
//   claude-usage [folder] [--days N] [--print] [--all] [--json]
import path from 'node:path';
import readline from 'node:readline';
import { claudeUsage } from '../lib/claude-code.js';

const HELP = `Usage: claude-usage [folder] [options]

Shows Claude Code token usage and estimated cost for a folder and its
subfolders, read from your local session transcripts (~/.claude/projects).

  folder         folder to report on (default: current folder)
  -d, --days N   how many days back to start on (default: 30)
  -p, --print    print the report once instead of the interactive view
  -a, --all      with --print: list every session, not just the top 10
      --json     print the raw data as JSON
  -h, --help     show this help

Interactive keys:  r / R  cycle date range    ← →  switch tab (or 1-5)
                   ↑ ↓    scroll              q    quit

Extra Claude config dirs: CLAUDE_CONFIG_DIRS=~/.claude,~/.claude-work`;

// ---------- args ----------
const opts = { days: 30, all: false, json: false, print: false, folder: process.cwd() };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') {
    console.log(HELP);
    process.exit(0);
  } else if (a === '-d' || a === '--days' || a.startsWith('--days=')) {
    const v = a.includes('=') ? a.split('=')[1] : argv[++i];
    opts.days = parseInt(v, 10);
    if (!(opts.days >= 1 && opts.days <= 3650)) fail(`--days needs a number from 1 to 3650 (got "${v}")`);
  } else if (a === '-a' || a === '--all') opts.all = true;
  else if (a === '-p' || a === '--print') opts.print = true;
  else if (a === '--json') opts.json = true;
  else if (a.startsWith('-')) fail(`unknown option ${a}\n\n${HELP}`);
  else opts.folder = path.resolve(a);
}
function fail(msg) {
  console.error(`claude-usage: ${msg}`);
  process.exit(1);
}

// ---------- data (memoised per range; transcript parsing is cached by file mtime) ----------
const memo = new Map();
const load = (days) => {
  if (!memo.has(days)) memo.set(days, claudeUsage({ root: opts.folder, days }));
  return memo.get(days);
};

if (opts.json) {
  console.log(JSON.stringify(load(opts.days), null, 2));
  process.exit(0);
}

// ---------- formatting ----------
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const sgr = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = sgr('1'), dim = sgr('2'), blue = sgr('34'), yellow = sgr('33'), inverse = sgr('7');
const visibleLen = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').length;

// cut a line to n visible columns without breaking colour codes
function fit(s, n) {
  if (visibleLen(s) <= n) return s;
  let out = '', seen = 0;
  for (let i = 0; i < s.length && seen < n - 1; ) {
    const m = s.slice(i).match(/^\x1b\[[0-9;?]*[A-Za-z]/);
    if (m) {
      out += m[0];
      i += m[0].length;
    } else {
      out += s[i++];
      seen++;
    }
  }
  return `${out}…${color ? '\x1b[0m' : ''}`;
}

const compact = (n) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
  return n.toLocaleString('en-US');
};
const money = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (iso) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
};
const shortDate = (ymd) => new Date(`${ymd}T00:00:00`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
const fmt = (v, type) => (type === 'money' ? money(v) : type === 'int' ? compact(v) : type === 'datetime' ? when(v) : String(v));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// a breakdown as lines: [header, ...rows]
function tableLines({ columns, types, rows }) {
  const cells = rows.map((r) => r.map((v, i) => (types[i] === 'text' ? clip(String(v), 44) : fmt(v, types[i]))));
  const width = columns.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i].length)));
  const pad = (s, i) => (types[i] === 'text' ? s.padEnd(width[i]) : s.padStart(width[i]));
  return [
    dim(columns.map(pad).join('  ')),
    ...cells.map((r) => r.map((s, i) => (types[i] === 'money' ? yellow(pad(s, i)) : pad(s, i))).join('  ')),
  ];
}

function statLines(data) {
  return data.stats.map((s) => `${dim(s.label.padEnd(20))} ${bold(s.type === 'money' ? yellow(money(s.value)) : s.value.toLocaleString('en-US'))}`);
}

// sum days into buckets so the series fits `cols` columns
function bucket(daily, cols) {
  const size = Math.max(1, Math.ceil(daily.length / cols));
  const out = [];
  for (let i = 0; i < daily.length; i += size) {
    const chunk = daily.slice(i, i + size);
    out.push({ from: chunk[0].date, to: chunk.at(-1).date, value: chunk.reduce((s, d) => s + d.value, 0) });
  }
  return out;
}

// vertical bar chart of daily cost, `h` rows tall, fitted to `width`
function chartLines(daily, width, h = 7) {
  // skip leading empty days so "All time" doesn't show years of nothing
  const first = daily.findIndex((d) => d.value > 0);
  if (first < 0) return [dim('No cost in this period.')];
  const series = daily.slice(first);
  if (series.length < 2) return [];
  const yLabelW = 9;
  const avail = Math.max(10, width - yLabelW - 2);
  const b = bucket(series, avail);
  const colW = Math.max(1, Math.min(4, Math.floor(avail / b.length)));
  const max = Math.max(...b.map((x) => x.value));
  const eighths = ' ▁▂▃▄▅▆▇█';
  const lines = [];
  for (let r = h - 1; r >= 0; r--) {
    const label = r === h - 1 ? money(max) : r === 0 ? '$0' : '';
    let row = '';
    for (const x of b) {
      const level = (x.value / max) * h * 8 - r * 8;
      const ch = x.value > 0 && r === 0 && level < 1 ? '▁' : eighths[Math.max(0, Math.min(8, Math.floor(level)))];
      row += blue(ch.repeat(colW > 1 ? colW - 1 : 1)) + (colW > 1 ? ' ' : '');
    }
    lines.push(`${dim(label.padStart(yLabelW))} ${dim('│')}${row}`);
  }
  const span = b.length * colW;
  const left = shortDate(b[0].from), right = shortDate(b.at(-1).to);
  lines.push(`${' '.repeat(yLabelW)} ${dim('└' + '─'.repeat(span))}`);
  lines.push(`${' '.repeat(yLabelW + 2)}${dim(left + right.padStart(Math.max(right.length, span - left.length)))}`);
  const per = b[0].from === b[0].to ? 'day' : `${Math.round(series.length / b.length)} days`;
  return [`${bold('Daily cost')} ${dim(`· one bar per ${per}`)}`, ...lines];
}

const breakdown = (data, title) => data.breakdowns.find((b) => b.title === title);

// ---------- print mode (piped output, --print) ----------
function printReport() {
  const data = load(opts.days);
  const out = [`${bold('Claude Code usage')} ${dim('·')} ${data.root} ${dim(`· last ${opts.days} day${opts.days === 1 ? '' : 's'}`)}`, ''];
  if (!data.stats.find((s) => s.label === 'Messages').value) {
    out.push(dim('No Claude Code activity found for this folder in that period.'));
    return console.log(out.join('\n'));
  }
  const chart = chartLines(data.daily, Math.min(process.stdout.columns || 100, 100));
  out.push(...statLines(data).map((l) => `  ${l}`), ...(chart.length ? ['', ...chart] : []));
  for (const b of data.breakdowns) {
    if (b.title === 'By folder' && b.rows.length === 1 && b.rows[0][0] === '(root)') continue;
    const limit = b.title === 'Sessions' && !opts.all ? 10 : b.rows.length;
    const more = b.rows.length > limit ? dim(`  (top ${limit} of ${b.rows.length}, use --all for every one)`) : '';
    out.push('', `${bold(blue(b.title))}${more}`, ...tableLines({ ...b, rows: b.rows.slice(0, limit) }));
  }
  for (const w of data.warnings) out.push('', `${yellow('!')} ${w}`);
  out.push('', dim('≈ Cost is an estimate at API rates (on a subscription it shows plan usage, not your bill).'));
  console.log(out.join('\n'));
}

if (opts.print || !process.stdout.isTTY || !process.stdin.isTTY) {
  printReport();
  process.exit(0);
}

// ---------- interactive view ----------
const RANGES = [
  { days: 1, label: 'Today' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 3650, label: 'All time' },
];
if (!RANGES.some((r) => r.days === opts.days)) {
  RANGES.push({ days: opts.days, label: `${opts.days} days` });
  RANGES.sort((a, b) => a.days - b.days);
}
const TABS = ['Overview', 'Folders', 'Models', 'Accounts', 'Sessions'];
const state = { range: RANGES.findIndex((r) => r.days === opts.days), tab: 0, scroll: 0, loading: true };

function body(data, width) {
  const tab = TABS[state.tab];
  if (!data.stats.find((s) => s.label === 'Messages').value) return [dim('No Claude Code activity found for this folder in this range.')];
  if (tab === 'Overview') {
    const chart = chartLines(data.daily, width);
    const lines = [...statLines(data), ...(chart.length ? ['', ...chart] : [])];
    const top = (title, label) => {
      const b = breakdown(data, title);
      if (!b.rows.length || (title === 'By folder' && b.rows.length === 1)) return [];
      return ['', `${bold(label)} ${dim(`· top ${Math.min(5, b.rows.length)} of ${b.rows.length}`)}`, ...tableLines({ ...b, rows: b.rows.slice(0, 5) })];
    };
    lines.push(...top('By folder', 'Folders'), ...top('By model', 'Models'));
    for (const w of data.warnings) lines.push('', `${yellow('!')} ${w}`);
    return lines;
  }
  const title = { Folders: 'By folder', Models: 'By model', Accounts: 'By account', Sessions: 'Sessions' }[tab];
  return tableLines(breakdown(data, title));
}

function draw() {
  const W = process.stdout.columns || 100;
  const H = process.stdout.rows || 30;
  const range = RANGES[state.range];

  const head = [
    `${bold('Claude Code usage')} ${dim('·')} ${opts.folder}`,
    RANGES.map((r, i) => (i === state.range ? inverse(` ${r.label} `) : dim(` ${r.label} `))).join(' ') + dim('   r to cycle'),
    TABS.map((t, i) => (i === state.tab ? bold(blue(`▸ ${t}`)) : dim(`  ${t}`))).join('   '),
    dim('─'.repeat(W)),
  ];
  const foot = [dim('─'.repeat(W)), dim('r/R range · ←/→ or 1-5 tab · ↑/↓ scroll · q quit   ≈ cost is an estimate at API rates')];

  let lines;
  if (state.loading) lines = [dim(`Reading transcripts for ${range.label.toLowerCase()}…`)];
  else lines = body(load(range.days), W);

  // table tabs keep their header row pinned while scrolling
  const pinned = TABS[state.tab] !== 'Overview' && lines.length > 1 ? [lines[0]] : [];
  const rest = pinned.length ? lines.slice(1) : lines;
  const room = Math.max(1, H - head.length - foot.length - pinned.length);
  state.scroll = Math.max(0, Math.min(state.scroll, rest.length - room));
  const visible = rest.slice(state.scroll, state.scroll + room);
  const status = rest.length > room ? dim(` ${state.scroll + 1}-${state.scroll + visible.length} of ${rest.length}`) : '';
  foot[0] = dim('─'.repeat(Math.max(0, W - visibleLen(status)))) + status;

  const screen = [...head, ...pinned, ...visible];
  while (screen.length < H - foot.length) screen.push('');
  screen.push(...foot);
  process.stdout.write('\x1b[H' + screen.map((l) => fit(l, W) + '\x1b[K').join('\n'));
}

// load a range without blocking the first paint
function select(i) {
  state.range = (i + RANGES.length) % RANGES.length;
  state.scroll = 0;
  state.loading = !memo.has(RANGES[state.range].days);
  draw();
  if (state.loading)
    setImmediate(() => {
      load(RANGES[state.range].days);
      state.loading = false;
      draw();
    });
}

function quit() {
  process.stdout.write('\x1b[?25h\x1b[?1049l');
  process.stdin.setRawMode(false);
  process.exit(0);
}

process.stdout.write('\x1b[?1049h\x1b[?25l'); // alternate screen, hide cursor
process.on('exit', () => process.stdout.write('\x1b[?25h\x1b[?1049l'));
readline.emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);
process.stdin.on('keypress', (str, key = {}) => {
  const H = process.stdout.rows || 30;
  if (key.ctrl && key.name === 'c') return quit();
  switch (key.name) {
    case 'q':
    case 'escape':
      return quit();
    case 'r':
      return select(state.range + (key.shift ? -1 : 1));
    case 'right':
    case 'tab':
    case 'l':
      state.tab = (state.tab + (key.shift ? -1 : 1) + TABS.length) % TABS.length;
      state.scroll = 0;
      return draw();
    case 'left':
    case 'h':
      state.tab = (state.tab - 1 + TABS.length) % TABS.length;
      state.scroll = 0;
      return draw();
    case 'down':
    case 'j':
      state.scroll++;
      return draw();
    case 'up':
    case 'k':
      state.scroll = Math.max(0, state.scroll - 1);
      return draw();
    case 'pagedown':
    case 'space':
      state.scroll += H - 8;
      return draw();
    case 'pageup':
      state.scroll = Math.max(0, state.scroll - (H - 8));
      return draw();
  }
  if (str >= '1' && str <= String(TABS.length)) {
    state.tab = Number(str) - 1;
    state.scroll = 0;
    draw();
  }
});
process.stdout.on('resize', () => {
  process.stdout.write('\x1b[2J');
  draw();
});
select(state.range);
