// OpenAI usage provider.
//
// Uses the Organization Usage & Costs API, which requires an *Admin* key
// (sk-admin-...). Regular project keys (sk-proj-...) get 401/403 here.
// Docs: https://platform.openai.com/docs/api-reference/usage

const BASE = 'https://api.openai.com/v1';

export const id = 'openai';
export const name = 'OpenAI';
export const keyHint = 'Admin key (sk-admin-…) — create one at platform.openai.com/settings/organization/admin-keys';

class ProviderError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function get(path, params, key) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v == null) continue;
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
    else url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ProviderError(res.status, body?.error?.message || `${res.status} ${res.statusText}`);
  }
  return body;
}

// Follows next_page cursors and returns all buckets.
async function allBuckets(path, params, key) {
  const buckets = [];
  let page;
  for (let i = 0; i < 25; i++) {
    const body = await get(path, { ...params, page }, key);
    buckets.push(...(body.data || []));
    if (!body.has_more || !body.next_page) break;
    page = body.next_page;
  }
  return buckets;
}

const num = (v) => (typeof v === 'number' ? v : parseFloat(v) || 0);
const day = (unix) => new Date(unix * 1000).toISOString().slice(0, 10);

export async function fetchUsage(key, { days }) {
  const now = new Date();
  const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000;
  const start_time = startOfToday - (days - 1) * 86400;
  const end_time = Math.floor(Date.now() / 1000);
  const base = { start_time, end_time, bucket_width: '1d' };

  // Costs is the critical call — if it fails (e.g. wrong key type) the whole card errors.
  const costsByItem = await allBuckets(
    '/organization/costs',
    { ...base, group_by: ['line_item'], limit: Math.min(days, 180) },
    key,
  ).catch((err) => {
    if ((err.status === 401 || err.status === 403) && !key.startsWith('sk-admin-')) {
      err.message += ' — the Usage API needs an Admin key (sk-admin-…), not a project key.';
    }
    throw err;
  });

  // The rest are nice-to-have; failures just drop that section.
  const [costsByProject, tokensByModel, projects] = await Promise.allSettled([
    allBuckets('/organization/costs', { ...base, group_by: ['project_id'], limit: Math.min(days, 180) }, key),
    allBuckets('/organization/usage/completions', { ...base, group_by: ['model'], limit: Math.min(days, 31) }, key),
    get('/organization/projects', { limit: 100, include_archived: true }, key),
  ]);

  // Daily totals + line items
  let currency = 'usd';
  const dailyMap = new Map();
  for (let t = start_time; t <= startOfToday; t += 86400) dailyMap.set(day(t), 0);
  const lineItems = new Map();
  for (const b of costsByItem) {
    for (const r of b.results || []) {
      const v = num(r.amount?.value);
      currency = r.amount?.currency || currency;
      const d = day(b.start_time);
      dailyMap.set(d, (dailyMap.get(d) || 0) + v);
      const li = r.line_item || 'Other';
      lineItems.set(li, (lineItems.get(li) || 0) + v);
    }
  }
  const daily = [...dailyMap].map(([date, value]) => ({ date, value }));
  const total = daily.reduce((s, d) => s + d.value, 0);

  const breakdowns = [];
  breakdowns.push({
    title: 'Spend by line item',
    columns: ['Line item', 'Cost'],
    types: ['text', 'money'],
    rows: [...lineItems].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]),
  });

  if (costsByProject.status === 'fulfilled') {
    const names = new Map(
      projects.status === 'fulfilled' ? (projects.value.data || []).map((p) => [p.id, p.name]) : [],
    );
    const byProject = new Map();
    for (const b of costsByProject.value) {
      for (const r of b.results || []) {
        const p = r.project_id ? names.get(r.project_id) || r.project_id : '(no project)';
        byProject.set(p, (byProject.get(p) || 0) + num(r.amount?.value));
      }
    }
    breakdowns.push({
      title: 'Spend by project',
      columns: ['Project', 'Cost'],
      types: ['text', 'money'],
      rows: [...byProject].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]),
    });
  }

  const stats = [{ label: 'Total spend', value: total, type: 'money' }];
  if (tokensByModel.status === 'fulfilled') {
    const byModel = new Map();
    for (const b of tokensByModel.value) {
      for (const r of b.results || []) {
        const m = r.model || 'unknown';
        const acc = byModel.get(m) || { req: 0, in: 0, cached: 0, out: 0 };
        acc.req += num(r.num_model_requests);
        acc.in += num(r.input_tokens);
        acc.cached += num(r.input_cached_tokens);
        acc.out += num(r.output_tokens);
        byModel.set(m, acc);
      }
    }
    const rows = [...byModel].sort((a, b) => b[1].in + b[1].out - (a[1].in + a[1].out));
    const sum = (f) => rows.reduce((s, [, a]) => s + a[f], 0);
    stats.push(
      { label: 'Requests', value: sum('req'), type: 'int' },
      { label: 'Input tokens', value: sum('in'), type: 'int' },
      { label: 'Output tokens', value: sum('out'), type: 'int' },
    );
    breakdowns.push({
      title: 'Chat/Responses tokens by model',
      columns: ['Model', 'Requests', 'Input', 'Cached input', 'Output'],
      types: ['text', 'int', 'int', 'int', 'int'],
      rows: rows.map(([m, a]) => [m, a.req, a.in, a.cached, a.out]),
    });
  }

  const warnings = [costsByProject, tokensByModel]
    .filter((r) => r.status === 'rejected')
    .map((r) => r.reason.message);

  return { currency, total, daily, stats, breakdowns, warnings };
}
