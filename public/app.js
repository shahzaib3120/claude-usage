const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const api = (path, opts = {}) =>
  fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }).then(async (r) => {
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || r.statusText);
    return body;
  });

let days = 30;
let tab = localStorage.getItem('tab') || 'claude';
let folder = localStorage.getItem('folder') || '~';
let providers = [];
let lastKeys = [];
let lastClaude = null;

const fmtMoney = (v, cur = 'usd', small = false) =>
  new Intl.NumberFormat(undefined, {
    style: 'currency', currency: cur.toUpperCase(),
    minimumFractionDigits: 2, maximumFractionDigits: small && Math.abs(v) < 1 && v !== 0 ? 4 : 2,
  }).format(v);
const fmtInt = (v) => new Intl.NumberFormat(undefined, { notation: v >= 1e6 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(v);
const fmtDate = (iso, opts = { month: 'short', day: 'numeric' }) => new Date(iso + 'T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC', ...opts });
const fmtDateTime = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmt = (type, v, cur) =>
  type === 'money' ? fmtMoney(v, cur, true) : type === 'int' ? fmtInt(v) : type === 'datetime' ? esc(fmtDateTime(v)) : esc(v);

// ---------- chart ----------
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
}
function barPath(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  if (h <= 0) return '';
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
function barChart(daily, currency, W, label) {
  const H = 220, L = 56, R = 8, T = 8, B = 24;
  const max = niceMax(Math.max(...daily.map((d) => d.value)));
  const iw = W - L - R, ih = H - T - B;
  const step = iw / daily.length;
  const gap = 2;
  const bw = Math.max(step - gap, 1);
  const y = (v) => T + ih - (v / max) * ih;
  let s = `<svg class="chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} bar chart">`;
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    s += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`;
    s += `<text class="axis" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${esc(fmtMoney(v, currency))}</text>`;
  }
  const labelIdx = new Set([0, Math.floor((daily.length - 1) / 2), daily.length - 1]);
  daily.forEach((d, i) => {
    const x = L + i * step + gap / 2;
    s += `<g class="col" data-i="${i}">`;
    s += `<path class="bar" d="${barPath(x, y(d.value), bw, ih + T - y(d.value), 4)}"/>`;
    s += `<rect class="hit" x="${L + i * step}" y="${T}" width="${step}" height="${ih}"/>`;
    s += `</g>`;
    if (labelIdx.has(i)) {
      const anchor = i === 0 ? 'start' : i === daily.length - 1 ? 'end' : 'middle';
      const lx = i === 0 ? L : i === daily.length - 1 ? W - R : x + bw / 2;
      s += `<text class="axis" x="${lx}" y="${H - 6}" text-anchor="${anchor}">${esc(fmtDate(d.date))}</text>`;
    }
  });
  return s + '</svg>';
}
function wireTooltip(svg, daily, currency) {
  const tip = $('#tooltip');
  svg.addEventListener('mousemove', (e) => {
    const g = e.target.closest('g.col');
    if (!g) return (tip.hidden = true);
    const d = daily[+g.dataset.i];
    tip.innerHTML = `${esc(fmtDate(d.date, { weekday: 'short', month: 'short', day: 'numeric' }))}<b>${esc(fmtMoney(d.value, currency, true))}</b>${
      d.tokens != null ? `${esc(fmtInt(d.tokens))} tokens` : ''
    }`;
    tip.hidden = false;
    const x = Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8);
    tip.style.left = x + 'px';
    tip.style.top = e.clientY - tip.offsetHeight - 12 + 'px';
  });
  svg.addEventListener('mouseleave', () => (tip.hidden = true));
}

// ---------- rendering ----------
function table(b, currency) {
  const cls = b.wide ? ' class="wide"' : '';
  if (!b.rows.length) return `<div${cls}><h3>${esc(b.title)}</h3><p class="meta">No data in this range.</p></div>`;
  const th = b.columns.map((c, i) => `<th class="${b.types[i] !== 'text' ? 'num' : ''}">${esc(c)}</th>`).join('');
  const rows = b.rows
    .map((r) => `<tr>${r.map((v, i) => `<td class="${b.types[i] !== 'text' ? 'num' : ''}">${fmt(b.types[i], v, currency)}</td>`).join('')}</tr>`)
    .join('');
  return `<div${cls}><h3>${esc(b.title)}</h3><div class="scroll"><table><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

// u: { label, badge, meta, ok, error, currency, daily, stats, breakdowns, warnings }
function card(u, chartTitle = 'Daily spend') {
  const el = document.createElement('article');
  el.className = 'card';
  const head = `<div class="card-head"><div><div class="eyebrow">${esc(u.badge)}</div><h2>${esc(u.label)}</h2><span class="short-rule"></span></div><span class="meta">${u.meta}</span></div>`;
  if (!u.ok) {
    el.innerHTML = head + errorBox(u.error);
    return el;
  }
  const stats = u.stats.map((s) => `<div class="stat"><div class="label">${esc(s.label)}</div><div class="value">${s.type === 'money' ? esc(fmtMoney(s.value, u.currency)) : fmt(s.type, s.value)}</div></div>`).join('');
  const hasTok = u.daily[0]?.tokens != null;
  const dailyTable = table(
    {
      title: chartTitle,
      columns: ['Date', ...(hasTok ? ['Tokens'] : []), 'Cost'],
      types: ['text', ...(hasTok ? ['int'] : []), 'money'],
      rows: [...u.daily].reverse().map((d) => [fmtDate(d.date, { year: 'numeric', month: 'short', day: 'numeric' }), ...(hasTok ? [d.tokens] : []), d.value]),
    },
    u.currency,
  );
  const width = Math.max($(`#${tab}-view`).clientWidth, 300);
  el.innerHTML = `${head}<div class="stats">${stats}</div>
    <h3>${esc(chartTitle)}</h3>${barChart(u.daily, u.currency, width, chartTitle)}
    <details class="daily"><summary>Show as table</summary>${dailyTable}</details>
    <div class="breakdowns">${u.breakdowns.map((b) => table(b, u.currency)).join('')}</div>
    ${u.warnings?.length ? `<div class="warn"><span class="eyebrow">Please note</span>${u.warnings.map(esc).join(' · ')}</div>` : ''}`;
  wireTooltip($('svg', el), u.daily, u.currency);
  return el;
}

const errorBox = (msg) => `<div class="error"><span class="eyebrow">Couldn't load</span>${esc(msg)}</div>`;
const updated = (iso) => `updated ${new Date(iso).toLocaleTimeString()}`;

// ---------- Claude Code tab ----------
function renderClaude() {
  const out = $('#claude-out');
  out.innerHTML = '';
  const u = lastClaude;
  if (!u) return;
  out.appendChild(
    card(
      { ...u, label: u.root || folder, badge: 'Claude Code', meta: `local transcripts · ${esc(updated(u.fetchedAt))}` },
      'Daily ≈ cost',
    ),
  );
}
async function loadClaude() {
  lastClaude = null;
  $('#claude-out').innerHTML = `<div class="card empty">Reading transcripts…</div>`;
  try {
    lastClaude = await api(`/api/claude?days=${days}&root=${encodeURIComponent(folder)}`);
    renderClaude();
  } catch (e) {
    $('#claude-out').innerHTML = `<div class="card">${errorBox(e.message)}</div>`;
  }
}

// ---------- API keys tab ----------
function renderKeys() {
  $('#cards').innerHTML = '';
  lastKeys.forEach((u) =>
    $('#cards').appendChild(card({ ...u, badge: u.providerName || u.provider, meta: `<code>${esc(u.masked)}</code> · ${esc(updated(u.fetchedAt))}` })),
  );
}
function summary(list) {
  const ok = list.filter((u) => u.ok);
  const byCur = {};
  ok.forEach((u) => (byCur[u.currency] = (byCur[u.currency] || 0) + u.total));
  const today = ok.reduce((s, u) => s + (u.daily.at(-1)?.value || 0), 0);
  const cur = Object.keys(byCur)[0] || 'usd';
  const tiles = [
    ...Object.entries(byCur).map(([c, v]) => [`Total spend · last ${days} days`, fmtMoney(v, c), 'hero']),
    [`Average per day`, fmtMoney((byCur[cur] || 0) / days, cur)],
    ['Today so far (UTC)', fmtMoney(today, cur)],
    ['Keys', `${ok.length}/${list.length} OK`],
  ];
  $('#summary').innerHTML = tiles.map(([l, v, c]) => `<div class="tile ${c || ''}"><div class="label">${esc(l)}</div><div class="value">${esc(v)}</div></div>`).join('');
}
async function loadUsage(force = false) {
  const cards = $('#cards');
  lastKeys = [];
  cards.innerHTML = `<div class="card empty">Loading usage…</div>`;
  $('#summary').innerHTML = '';
  try {
    const list = await api(`/api/usage?days=${days}${force ? '&force=1' : ''}`);
    cards.innerHTML = '';
    if (!list.length) {
      cards.innerHTML = `<div class="card empty">No keys yet — add one under <b>Manage keys</b> below.</div>`;
      $('#manage').open = true;
      return;
    }
    lastKeys = list;
    summary(list);
    renderKeys();
  } catch (e) {
    cards.innerHTML = `<div class="card">${errorBox(e.message)}</div>`;
  }
}
async function loadKeys() {
  const keys = await api('/api/keys');
  $('#key-list').innerHTML = keys.length
    ? keys.map((k) => `<li><span><b>${esc(k.label)}</b> <span class="badge">${esc(k.provider)}</span> <code>${esc(k.masked)}</code></span>
        ${k.fromEnv ? '<span class="meta">from env</span>' : `<button class="btn danger" data-del="${esc(k.id)}">Remove</button>`}</li>`).join('')
    : '<li class="meta">No keys saved.</li>';
}

// ---------- tabs & events ----------
const loaded = { claude: false, keys: false };
function load(force = false) {
  loaded[tab] = true;
  if (tab === 'claude') loadClaude();
  else loadUsage(force);
}
function showTab(t) {
  tab = t;
  localStorage.setItem('tab', t);
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', b.dataset.tab === t));
  $('#claude-view').hidden = t !== 'claude';
  $('#keys-view').hidden = t !== 'keys';
  if (!loaded[t]) load();
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
document.querySelectorAll('.seg button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.seg button').forEach((x) => x.setAttribute('aria-pressed', x === b));
    days = +b.dataset.days;
    loaded.claude = loaded.keys = false;
    load();
  }),
);
$('#refresh').addEventListener('click', () => load(true));
$('#folder-form').addEventListener('submit', (e) => {
  e.preventDefault();
  folder = $('#folder').value.trim() || '~';
  localStorage.setItem('folder', folder);
  loadClaude();
});
let resizeT;
addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => (tab === 'claude' ? lastClaude && renderClaude() : lastKeys.length && renderKeys()), 150);
});
$('#key-list').addEventListener('click', async (e) => {
  const id = e.target.dataset?.del;
  if (!id) return;
  await api(`/api/keys/${id}`, { method: 'DELETE' });
  await loadKeys();
  loadUsage();
});
$('#provider').addEventListener('change', () => {
  $('#key-hint').textContent = providers.find((p) => p.id === $('#provider').value)?.keyHint || '';
});
$('#add-key').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('/api/keys', { method: 'POST', body: JSON.stringify(Object.fromEntries(f)) });
    e.target.reset();
    $('#provider').dispatchEvent(new Event('change'));
    await loadKeys();
    loadUsage(true);
  } catch (err) {
    $('#key-hint').textContent = err.message;
  }
});

(async () => {
  $('#folder').value = folder;
  showTab(tab);
  providers = await api('/api/providers');
  $('#provider').innerHTML = providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('#provider').dispatchEvent(new Event('change'));
  loadKeys();
})();
