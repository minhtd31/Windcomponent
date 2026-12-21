// worker.js - Tra cuu thu vien BRF VNA offline (SQLite WASM + OPFS). Cung logic voi kh.py.
import { t as sqlite3InitModule } from './sqlite/sqlite3.mjs';

const DBNAME = '/thu_vien.db';
const GROUPS = [['FON', ['FON'], 3], ['FOM', ['FOM'], 3], ['SOP', ['SOP'], 3], ['FCOM', ['FCOM'], 3], ['FCTM', ['FCTM'], 3],
  ['QRH', ['QRH'], 2], ['MEL', ['MEL'], 2], ['KHÁC', null, 4], ['JEPPESEN', ['JEPPESEN'], 2], ['ICAO', ['ICAO'], 2],
  ['TIẾP VIÊN (ưu tiên cuối)', ['TIEP VIEN'], 2]];
const NAMED = new Set(GROUPS.flatMap(g => g[1] || []));
const SKIP_REL = ['2.11 REF-FCD/2. SIM'];
const MN_LIM = { MEL: 40, QRH: 20, FCOM: 20 };
const SYN = { failure: ['malfunction'], passengers: ['occupants'], passenger: ['occupants'], pax: ['occupants'],
  'khách': ['occupants', 'passengers'] };
const MA_MUC = /\b(\d{2}-\d{2}-\d{2}[A-Z]?)\b|ECAM Alert:\s*([^\n]{3,60})|\b(ENG \d\(\d\) [A-Z][A-Z /().0-9-]{3,40})/g;
const HL0 = '\u0001', HL1 = '\u0002';

let sqlite3, pool, db = null, docs = new Map(), flags = new Map();

const send = (id, ok, data) => postMessage({ id, ok, data });

async function init() {
  sqlite3 = await sqlite3InitModule();
  pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'brf-tra-cuu', initialCapacity: 4 });
  if (pool.getFileNames().includes(DBNAME)) openDb();
  return info();
}

function openDb() {
  if (db) { try { db.close(); } catch (e) { } }
  db = new pool.OpfsSAHPoolDb(DBNAME);
  docs = new Map();
  for (const r of rows('SELECT * FROM docs')) docs.set(r.rel, r);
  flags = new Map();
  try { for (const r of rows('SELECT rel, page, flag, ref FROM flags')) flags.set(r.rel + '|' + r.page, r); } catch (e) { }
}

function rows(sql, bind) {
  return db.exec({ sql, bind, rowMode: 'object', returnValue: 'resultRows' });
}

function info() {
  if (!db) return { ready: false };
  let fts = true;
  try { db.exec('SELECT 1 FROM pages WHERE pages MATCH \'"crosswind"\' LIMIT 1'); } catch (e) { fts = false; }
  const n = rows('SELECT count(*) AS n FROM pages')[0].n;
  return { ready: true, docs: docs.size, pages: n, fts };
}

async function importFile(id, file) {
  if (db) { try { db.close(); } catch (e) { } db = null; }
  const reader = file.stream().getReader();
  let done = 0, last = 0;
  await pool.importDb(DBNAME, async () => {
    const r = await reader.read();
    if (r.done) return undefined;
    done += r.value.byteLength;
    const now = Date.now();
    if (now - last > 300) { last = now; postMessage({ id, progress: done / file.size }); }
    return r.value;
  });
  openDb();
  return info();
}

// ---------- tien ich ----------
const ver = d => {
  const s = [];
  if (d.issue != null) s.push('Iss ' + String(d.issue).padStart(2, '0'));
  if (d.rev != null) s.push('Rev ' + String(d.rev).padStart(2, '0'));
  if (d.tr != null) s.push('TR' + String(d.tr).padStart(2, '0'));
  if (d.vdate) s.push(d.vdate);
  return s.join(' ') || '?';
};
const ten = rel => rel.split('/').pop().replace(/\.[^.]+$/, '');
const gon = (s, n = 260) => { s = (s || '').replace(/\s+/g, ' ').trim(); return s.length <= n ? s : s.slice(0, n).trimEnd() + ' …'; };

function flagOf(rel, page) {
  const r = flags.get(rel + '|' + page);
  if (!r) return null;
  return r.flag === 'Y' ? { t: 'vang' } : { t: 'cu', ref: r.ref };
}
function soAnh(rel, page) {
  try { const r = rows('SELECT n FROM img_count WHERE rel=? AND page=?', [rel, page]); return r.length ? r[0].n : 0; }
  catch (e) { return 0; }
}

function ftsQuery(q, useOr) {
  const parts = q.match(/"[^"]+"|\S+/g) || [];
  const toks = [];
  for (const p of parts) {
    if (p.startsWith('"')) { toks.push(p); continue; }
    const w = p.replace(/[^\p{L}\p{N}_\-./]/gu, '');
    if (w) toks.push('"' + w.replace(/"/g, '') + '"' + (/\d/.test(w) ? ' *' : ''));
  }
  return toks.join(useOr ? ' OR ' : ' ');
}

function moRong(qs) {
  const them = [];
  for (const sub of qs) for (const [k, vs] of Object.entries(SYN)) {
    const rx = new RegExp('(?<![\\p{L}\\p{N}_])' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}_])', 'iu');
    if (rx.test(sub)) for (const v of vs) {
      const n = sub.replace(new RegExp(rx.source, 'giu'), v);
      if (!qs.includes(n) && !them.includes(n)) them.push(n);
    }
  }
  return [qs.concat(them.slice(0, 4)), them.slice(0, 4)];
}

function kwRows(qs) {
  const best = new Map();
  qs.forEach((sub, qi) => {
    for (const useOr of [false, true]) {
      const fq = ftsQuery(sub, useOr);
      if (!fq) continue;
      let hits;
      try {
        hits = rows(`SELECT rel, page, phash, snippet(pages, 3, '${HL0}', '${HL1}', ' … ', 30) AS snip, bm25(pages) AS sc
                     FROM pages WHERE pages MATCH ? ORDER BY sc LIMIT 400`, [fq]);
      } catch (e) {
        if (/fts5/i.test(String(e))) throw e;
        continue;
      }
      for (const h of hits) {
        if (SKIP_REL.some(x => h.rel.includes(x)) || !docs.has(h.rel)) continue;
        const sc = h.sc * (useOr ? 0.35 : 1.0);
        const e = best.get(h.phash);
        if (!e) best.set(h.phash, { rel: h.rel, page: h.page, snip: h.snip, sc, qs: new Set([qi]), and: !useOr });
        else {
          e.qs.add(qi);
          if (sc < e.sc) { e.sc = sc; e.snip = h.snip; }
          e.and = e.and || !useOr;
        }
      }
      if (hits.length && !useOr) break;
    }
  });
  const out = [...best.values()];
  out.sort((a, b) => (b.qs.size - a.qs.size) || ((a.and ? 0 : 1) - (b.and ? 0 : 1)) || (a.sc - b.sc));
  return out;
}

function lamThe(r) {
  const d = docs.get(r.rel);
  return { rel: r.rel, page: r.page, kind: d.kind, file: ten(r.rel), ver: ver(d), pages: d.pages,
    flag: flagOf(r.rel, r.page), img: soAnh(r.rel, r.page), trung: r.trung || 0, snip: gon(r.snip), ma: r.ma };
}

function boTrung(list) {
  const seen = new Map(), out = [];
  for (const r of list) {
    const k = docs.get(r.rel).kind + '|' + ten(r.rel).replace(/_VN-?\w+$/, '') + '|' + gon(r.snip, 400);
    if (seen.has(k)) { seen.get(k).trung = (seen.get(k).trung || 0) + 1; continue; }
    seen.set(k, r); out.push(r);
  }
  return out;
}

const cuXuong = list => list.map((r, i) => [r, i]).sort((a, b) =>
  ((flagOf(a[0].rel, a[0].page)?.t === 'cu') - (flagOf(b[0].rel, b[0].page)?.t === 'cu')) || (a[1] - b[1])).map(x => x[0]);

function tra(q, loai) {
  const t0 = performance.now();
  let qs = q.split('|').map(s => s.trim()).filter(Boolean);
  let them;
  [qs, them] = moRong(qs);
  let list = kwRows(qs);
  if (loai) list = list.filter(r => docs.get(r.rel).kind === loai);
  list = boTrung(cuXuong(list));
  const groups = [];
  if (loai) {
    if (list.length) groups.push({ name: loai, items: list.slice(0, 12).map(lamThe) });
  } else {
    for (const [name, kinds, lim] of GROUPS) {
      const g = list.filter(r => { const k = docs.get(r.rel).kind; return kinds ? kinds.includes(k) : !NAMED.has(k); }).slice(0, lim);
      if (g.length) groups.push({ name, items: g.map(lamThe) });
    }
  }
  return { qs, them, groups, ms: performance.now() - t0 };
}

function moiNoi(q) {
  const t0 = performance.now();
  const cums = q.split('|').map(s => s.trim()).filter(Boolean);
  const seen = new Set(), list = [];
  for (const cum of cums) {
    const fq = '"' + cum.replace(/["()]/g, ' ').trim() + '"';
    let hits = [];
    try {
      hits = rows(`SELECT rel, page, phash, snippet(pages, 3, '${HL0}', '${HL1}', ' … ', 24) AS snip FROM pages
                   WHERE pages MATCH ? LIMIT 3000`, [fq]);
    } catch (e) { continue; }
    for (const h of hits) {
      if (seen.has(h.phash) || !docs.has(h.rel) || SKIP_REL.some(x => h.rel.includes(x))) continue;
      seen.add(h.phash);
      list.push(h);
    }
  }
  const groups = [];
  for (const [name, kinds] of GROUPS) {
    const g = list.filter(r => { const k = docs.get(r.rel).kind; return kinds ? kinds.includes(k) : !NAMED.has(k); });
    if (!g.length) continue;
    g.sort((a, b) => ((flagOf(a.rel, a.page)?.t === 'cu') - (flagOf(b.rel, b.page)?.t === 'cu')) ||
      (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0) || (a.page - b.page));
    const n = MN_LIM[name] || 12;
    const items = g.slice(0, n).map(r => {
      const t = layChu(r.rel, r.page) || '';
      const ma = [];
      for (const m of t.matchAll(MA_MUC)) {
        const x = (m[1] || m[2] || m[3] || '').trim();
        if (x && !ma.includes(x)) ma.push(x);
      }
      return lamThe({ ...r, snip: r.snip, ma: ma.slice(0, 3) });
    });
    groups.push({ name, total: g.length, items });
  }
  return { qs: cums, them: [], groups, total: list.length, ms: performance.now() - t0, moiNoi: true };
}

function layChu(rel, page) {
  page = +page;
  try {
    const r = rows('SELECT rid FROM page_map WHERE rel=? AND page=?', [rel, page]);
    if (r.length) {
      const row = rows('SELECT rel, page, text FROM pages WHERE rowid=?', [r[0].rid]);
      if (row.length && row[0].rel === rel && +row[0].page === page) return row[0].text;
    }
  } catch (e) { }
  const row = rows('SELECT text FROM pages WHERE rel=? AND page=?', [rel, page]);
  return row.length ? row[0].text : null;
}

function trang(rel, page) {
  const d = docs.get(rel);
  const t = layChu(rel, page);
  if (!d || t == null) return null;
  return { rel, page: +page, kind: d.kind, file: ten(rel), ver: ver(d), pages: d.pages, flag: flagOf(rel, +page),
    img: soAnh(rel, +page), text: t };
}

onmessage = async e => {
  const { id, cmd, arg } = e.data;
  try {
    let data;
    if (cmd === 'init') data = await init();
    else if (cmd === 'import') data = await importFile(id, arg);
    else if (!db) throw new Error('Chưa có kho tài liệu');
    else if (cmd === 'tra') data = tra(arg.q, arg.loai);
    else if (cmd === 'moiNoi') data = moiNoi(arg.q);
    else if (cmd === 'trang') data = trang(arg.rel, arg.page);
    else if (cmd === 'info') data = info();
    send(id, true, data);
  } catch (err) {
    send(id, false, String(err && err.message || err));
  }
};
