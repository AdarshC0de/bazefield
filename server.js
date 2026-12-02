import 'dotenv/config';
import express from 'express';
import { readFileSync } from 'node:fs';

const BASE = (process.env.BAZEFIELD_BASE_URL || 'https://truboard.bazefield.com/Bazefield.Services/api').replace(/\/$/, '');
const KEY = process.env.BAZEFIELD_API_KEY;
if (!KEY) { console.error('Missing BAZEFIELD_API_KEY in .env'); process.exit(1); }

const app = express();
app.use(express.static('public'));

async function bz(path, params = {}) {
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: `Bearer ${KEY}`, Accept: 'application/json' } });
  const t = await r.text();
  if (!r.ok) throw new Error(`Bazefield ${r.status} on ${path}: ${t.slice(0, 300)}`);
  try { return JSON.parse(t); } catch { throw new Error(`Non-JSON reply from ${path}: ${t.slice(0, 200)}`); }
}

// ---------- tolerant helpers (response shapes are not documented in the guide) ----------
const lc = s => String(s).toLowerCase();
const pick = (o, keys) => {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of keys) {
    const f = Object.keys(o).find(x => lc(x) === lc(k));
    if (f !== undefined && o[f] != null) return o[f];
  }
};
function findArray(n, test) {
  if (Array.isArray(n)) {
    if (n.length && test(n[0])) return n;
    for (const i of n) { const r = findArray(i, test); if (r) return r; }
  } else if (n && typeof n === 'object') {
    for (const v of Object.values(n)) { const r = findArray(v, test); if (r) return r; }
  }
  return null;
}
const isObj = o => o && typeof o === 'object' && !Array.isArray(o);
function flatAttrs(o) {
  const a = { ...o };
  const at = pick(o, ['Attributes', 'Properties']);
  if (Array.isArray(at)) at.forEach(x => { const k = pick(x, ['Key', 'Name']); if (k != null) a[k] = pick(x, ['Value']); });
  else if (isObj(at)) Object.assign(a, at);
  return a;
}

// ---------- plants: sites.json is the source of truth, discovery is the fallback ----------
function loadSites() {
  try {
    const arr = JSON.parse(readFileSync(new URL('./sites.json', import.meta.url), 'utf8'));
    return Array.isArray(arr) ? arr.filter(s => s && s.id) : [];
  } catch (e) { console.warn('sites.json not usable:', e.message); return []; }
}
const SITES = loadSites();
const siteById = new Map(SITES.map(s => [String(s.id), s]));

let plantCache = { at: 0, plants: null, raw: null };
async function discoverPlants() {
  if (plantCache.plants && Date.now() - plantCache.at < 10 * 60e3) return plantCache;
  const raw = await bz('/objects/structure', { type: 102 });
  const arr = findArray(raw, o => isObj(o) && pick(o, ['ObjectId', 'Id']) != null) || [];
  const plants = arr.map(o => {
    const a = flatAttrs(o);
    return {
      id: String(pick(o, ['ObjectId', 'Id'])),
      name: pick(a, ['Title', 'Name', 'ShortName', 'DisplayName', 'SiteName']) || String(pick(o, ['ObjectId', 'Id'])),
      category: Number(pick(a, ['Category', 'CategoryId', 'ObjectCategory'])) || null
    };
  });
  plantCache = { at: Date.now(), plants, raw: plants.length ? null : raw };
  return plantCache;
}
app.get('/api/plants', async (_q, res) => {
  if (SITES.length) {
    return res.json({ plants: SITES.map(s => ({ id: String(s.id), name: s.name, category: Number(s.category) || null, tag: s.tag || '' })), source: 'sites.json' });
  }
  try {
    const { plants, raw } = await discoverPlants();
    res.json({ plants, raw, source: 'discovery' });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// ---------- points (schemas) ----------
const pointCache = new Map();
async function getPoints(id) {
  if (pointCache.has(id)) return pointCache.get(id);
  const raw = await bz('/objects/getschemas', { objectIds: id });
  const list = findArray(raw, o => isObj(o) && pick(o, ['Schema']) != null);
  let pts = list ? list.map(o => ({ schema: String(pick(o, ['Schema'])), desc: pick(o, ['Description', 'Title', 'Name']) || '', unit: pick(o, ['Unit', 'Units']) || '' })) : [];
  if (!pts.length) {
    const strs = findArray(raw, x => typeof x === 'string');
    if (strs) pts = strs.map(s => ({ schema: s, desc: '', unit: '' }));
  }
  if (pts.length) pointCache.set(id, pts);   // don't cache empty results
  return pts;
}

// sites.json holds full tag names (e.g. SRI1PL-ActivePowerWTG) but the API wants the schema name
// (e.g. ActivePowerWTG). Find the schema that the tag ends with (longest match wins).
function schemaForTag(pts, tag) {
  if (!tag) return null;
  const t = lc(tag);
  const exact = pts.find(p => lc(p.schema) === t);
  if (exact) return exact.schema;
  const hits = pts.filter(p => {
    const s = lc(p.schema);
    return t.endsWith(s) && (t.length === s.length || /[-_.]/.test(t[t.length - s.length - 1]));
  }).sort((a, b) => b.schema.length - a.schema.length);
  return hits[0]?.schema || null;
}

// ranked list of candidate point names, best first (used only when no tag is configured)
function rankPoints(pts, kind = 'actual') {
  const score = p => {
    const s = lc(p.schema + ' ' + p.desc);
    if (kind === 'schedule') {
      if (!/sched|forecast|day.?ahead|dsm|declared|commit|plan/.test(s)) return -1;
      let n = 5;
      if (/power|mw|kw|gen|inj/.test(s)) n += 5;
      if (/active/.test(s)) n += 3;
      if (/reactive|energy|price|curtail/.test(s)) n -= 8;
      return n;
    }
    let n = 0;
    if (/active.?power/.test(s)) n += 10; else return -1;
    if (/meter|mtr/.test(s)) n += 3;
    if (/set.?point|ref|limit|reactive|forecast|avail|potential|curtail|capacity|sched|\bsp\b/.test(s)) n -= 8;
    return n;
  };
  return pts.map(p => [score(p), p.schema]).filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]).map(x => x[1]);
}
app.get('/api/points', async (req, res) => {
  try { res.json({ points: await getPoints(String(req.query.objectId)) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// ---------- data ----------
// Guide rev.10 says aggregates take integer values; the examples use names. Try names, fall back to ints.
const AGG = { INTERPOLATIVE: 1, TOTAL: 2, AVERAGE: 3, TIMEAVERAGE: 4, COUNT: 5, STDEV: 6, MINIMUMACTUALTIME: 7, MINIMUM: 8, MAXIMUMACTUALTIME: 9, MAXIMUM: 10, START: 11, END: 12, DELTA: 13, VARIANCE: 17, RANGE: 18 };
let aggAsInt = false;
async function fetchAggregated(params, aggregate) {
  const name = String(aggregate).toUpperCase();
  const num = AGG[name];
  if (aggAsInt && num) return { raw: await bz('/objects/timeseries/aggregated', { ...params, aggregates: num }), aggKey: name };
  try {
    return { raw: await bz('/objects/timeseries/aggregated', { ...params, aggregates: name }), aggKey: name };
  } catch (e) {
    if (!num || !/Bazefield (400|422|500)\b/.test(e.message)) throw e;
    const raw = await bz('/objects/timeseries/aggregated', { ...params, aggregates: num });
    aggAsInt = true;
    console.log('Server wants integer aggregates; switched to ints.');
    return { raw, aggKey: name };
  }
}

const TS = ['Time', 'Timestamp', 'DateTime', 'UtcTime', 'Date', 't', 'x'];
const VAL = ['Value', 'Val', 'v', 'y', 'Avg', 'Average'];
const SKIP = /qual|status|flag|state|count|^id$/i;   // never treat these as the measured value
const KW = { w: 0.001, kw: 1, mw: 1000, gw: 1e6 };
const kwFactor = u => KW[lc(u || '').replace(/\s/g, '')] ?? null;

const toMs = t => {
  if (typeof t === 'number') return t < 1e11 ? t * 1000 : t;
  if (typeof t === 'string') return /^\d+$/.test(t) ? toMs(+t) : Date.parse(t);
  return NaN;
};
const toNum = v => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && !isNaN(+v)) return +v;
  if (isObj(v)) return toNum(pick(v, ['Value', 'Avg', 'Average']) ?? Object.values(v).find(x => typeof x === 'number'));
  return null;
};
function firstNumeric(o) {
  for (const [k, v] of Object.entries(o))
    if (!TS.some(t => lc(t) === lc(k)) && !SKIP.test(k) && typeof v === 'number') return v;
  for (const [k, v] of Object.entries(o))
    if (isObj(v) && !SKIP.test(k)) { const n = firstNumeric(v); if (n != null) return n; }
  return null;
}
// If a value key exists but is null -> null. Never fall back to another field.
function rowVal(o, agg) {
  const keys = [agg, ...VAL].map(lc);
  const k = Object.keys(o).find(x => keys.includes(lc(x)));
  return k !== undefined ? toNum(o[k]) : firstNumeric(o);
}
function parseRows(raw, agg) {
  let arr = findArray(raw, o => isObj(o) && pick(o, TS) !== undefined);
  if (arr) return arr.map(o => ({ ts: toMs(pick(o, TS)), value: rowVal(o, agg) })).filter(r => !isNaN(r.ts));
  arr = findArray(raw, a => Array.isArray(a) && a.length >= 2 && !isNaN(toMs(a[0])) && typeof a[0] !== 'object');
  if (arr) return arr.map(a => ({ ts: toMs(a[0]), value: toNum(a[1]) })).filter(r => !isNaN(r.ts));
  return [];
}

app.get('/api/data', async (req, res) => {
  const { from, to, interval = '900', aggregate = 'TIMEAVERAGE', point = '', kind = 'actual' } = req.query;
  const ids = String(req.query.sites || '').split(',').filter(Boolean);
  const step = Number(interval) * 1000, IST = 19800e3;
  if (!(step > 0) || !(Number(from) < Number(to))) return res.status(400).json({ error: 'Invalid from/to/interval' });
  const snap = ts => Math.round((ts + IST) / step) * step - IST;   // align all plants to the same grid
  const toEff = kind === 'actual' ? Math.min(Number(to), Date.now()) : Number(to); // actuals can't be in the future; schedules can
  const typed = String(point).trim();
  const out = {};
  await Promise.all(ids.map(async id => {
    try {
      let pts = [];
      try { pts = await getPoints(id); } catch (e) { console.warn(`getschemas failed for ${id}: ${e.message}`); }
      const has = s => pts.some(p => p.schema === s);
      const tag = siteById.get(id)?.tag;
      let pt = '', cands = [], warn = '';

      if (typed && (!pts.length || has(typed))) pt = typed;
      else {
        if (typed) warn = `"${typed}" is not a point on this plant; `;
        const fromTag = kind === 'actual' ? (schemaForTag(pts, tag) || (!pts.length ? tag : null)) : null;
        if (fromTag) { pt = fromTag; if (warn) warn += `used its configured point ${pt}.`; }
        else {
          cands = rankPoints(pts, kind);
          pt = cands[0];
          if (pt && warn) warn += `auto-picked ${pt}.`;
        }
      }
      if (!pt) { out[id] = { rows: [], error: `No ${kind} point found in this plant's schemas. Type a point name.`, candidates: pts.map(p => p.schema) }; return; }

      const unit = pts.find(p => p.schema === pt)?.unit || '';
      const f = kwFactor(unit);
      if (!f) warn += `${warn ? ' ' : ''}Unit unknown, values not converted to kW.`;
      const { raw, aggKey } = await fetchAggregated({ objectIds: id, points: pt, from, to: toEff, interval }, aggregate);
      const rows = parseRows(raw, aggKey).map(r => ({ ts: snap(r.ts), value: r.value == null ? null : (f ? r.value * f : r.value) }));
      const nums = rows.map(r => r.value).filter(v => v != null);
      if (nums.length && Math.max(...nums.map(Math.abs)) > 1e7) warn += `${warn ? ' ' : ''}Values look implausible (>10 GW) - check the raw response via /api/raw.`;
      const meta = { point: pt, unit: f ? 'kW' : (unit || '?'), candidates: cands.slice(0, 8), warn };
      if (!rows.length || rows.every(r => r.value == null)) {
        const snippet = JSON.stringify(raw, null, 1).slice(0, 3000);
        console.log(`[no values] ${id} point=${pt}\n${snippet}\n`);
        out[id] = { ...meta, rows: [], error: 'API returned no usable values', raw: snippet };
      } else out[id] = { ...meta, rows };
    } catch (e) { out[id] = { rows: [], error: e.message }; }
  }));
  res.json(out);
});

// Debug: see exactly what Bazefield returns. e.g. /api/raw?objectId=13C17D11E50F4000&point=ActivePowerWTG&hours=3
app.get('/api/raw', async (req, res) => {
  try {
    const hours = Math.min(Number(req.query.hours) || 3, 48);
    const raw = await bz('/objects/timeseries/aggregated', {
      objectIds: String(req.query.objectId), points: String(req.query.point),
      aggregates: String(req.query.aggregate || 'TIMEAVERAGE'), from: `*-${hours}h`, to: '*', interval: String(req.query.interval || 900)
    });
    res.type('json').send(JSON.stringify(raw, null, 1).slice(0, 6000));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

const PORT = process.env.PORT || 3000, HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => console.log(`Portal on http://${HOST}:${PORT}  (${SITES.length ? SITES.length + ' sites from sites.json' : 'auto-discovering sites'})`));