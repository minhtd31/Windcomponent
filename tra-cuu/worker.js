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
  'khách': ['occupants', 'passengers'],
  // viet tat hang khong (22/12/2026)
  mlw: ['maximum landing weight'], mtow: ['maximum takeoff weight'], mzfw: ['maximum zero fuel weight'],
  tow: ['takeoff weight'], lw: ['landing weight'], max: ['maximum'], min: ['minimum'],
  'x-wind': ['crosswind'], xwind: ['crosswind'], 't/o': ['takeoff'], 'take-off': ['takeoff'], 'take off': ['takeoff'],
  takeoff: ['take off'], ldg: ['landing'], eng: ['engine'], rwy: ['runway'], twy: ['taxiway'], wx: ['weather'],
  'one engine taxi': ['single engine taxi'], 'single engine taxi': ['one engine taxi'] };
let BANG_VIET_TAT = new Set();     // trang "danh muc chu viet tat" - day xuong cuoi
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
  BANG_VIET_TAT = new Set();
  try { for (const r of rows('SELECT rel, page FROM viet_tat')) BANG_VIET_TAT.add(r.rel + '|' + r.page); } catch (e) { }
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
  return [qs.concat(them.slice(0, 6)), them.slice(0, 6)];
}

// Bac khop (22/12/2026): 0 = dung cum tu lien nhau, 1 = cac tu gan nhau (<= 6 tu), 2 = du tu nhung rai rac, 3 = thieu tu.
// Trang o bac thap hon luon dung truoc; cung bac thi xep theo bm25.
function tuKhoa(sub) {
  return (sub.match(/"[^"]+"|\S+/g) || []).filter(p => !p.startsWith('"'))
    .map(p => p.replace(/[^\p{L}\p{N}_]/gu, ' ').trim()).filter(Boolean).flatMap(p => p.split(/\s+/));
}
function cacBac(sub) {
  const ws = tuKhoa(sub), coNgoac = /"/.test(sub), out = [];
  if (ws.length >= 2 && !coNgoac) {
    out.push([0, '"' + ws.join(' ') + '"']);
    out.push([1, 'NEAR(' + ws.map(w => '"' + w + '"').join(' ') + ', 6)']);
  }
  const andQ = ftsQuery(sub, false), orQ = ftsQuery(sub, true);
  if (andQ) out.push([2, andQ]);
  if (orQ && orQ !== andQ) out.push([3, orQ]);
  return out;
}

function coTieuDe(text, ws) {
  if (!ws.length) return false;
  for (const ln of (text || '').split('\n')) {
    const l = ln.trim();
    if (l.length < 3 || l.length > 70) continue;
    const lo = l.toLowerCase();
    if (ws.every(w => new RegExp('(^|[^\\p{L}\\p{N}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u').test(lo))) return true;
  }
  return false;
}

function kwRows(qs) {
  const best = new Map();
  qs.forEach((sub, qi) => {
    let n = 0;
    const ws = tuKhoa(sub).map(w => w.toLowerCase());
    for (const [bac0, fq] of cacBac(sub)) {
      if (bac0 === 3 && n) break;                  // chi lay "thieu tu" khi khong co trang nao du tu
      let hits;
      try {
        hits = rows(`SELECT rel, page, phash, snippet(pages, 3, '${HL0}', '${HL1}', ' … ', 30) AS snip, bm25(pages) AS sc, text
                     FROM pages WHERE pages MATCH ? ORDER BY sc LIMIT 400`, [fq]);
      } catch (e) {
        if (/no such module/i.test(String(e))) throw e;
        continue;
      }
      n += hits.length;
      for (const h0 of hits) {
        const h = h0;
        if (SKIP_REL.some(x => h.rel.includes(x)) || !docs.has(h.rel)) continue;
        // 22/12/2026 (danh gia 23 cau Khay): trang co TIEU DE/dong ngan chua du tu khoa -> len 1,5 bac;
        // trang danh muc viet tat/dinh nghia chi xuong 1 bac (cau "X la gi?" van can trang dinh nghia)
        const bac = bac0 - (coTieuDe(h.text, ws) ? 1.5 : 0) + (BANG_VIET_TAT.has(h.rel + '|' + h.page) ? 1 : 0);
        const e = best.get(h.phash);
        if (!e) best.set(h.phash, { rel: h.rel, page: h.page, phash: h.phash, snip: h.snip, sc: h.sc, bac, qs: new Set([qi]) });
        else {
          e.qs.add(qi);
          if (bac < e.bac || (bac === e.bac && h.sc < e.sc)) { e.bac = bac; e.sc = h.sc; e.snip = h.snip; }
        }
      }
    }
  });
  const out = [...best.values()];
  out.sort((a, b) => (a.bac - b.bac) || (b.qs.size - a.qs.size) || (a.sc - b.sc));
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

// ---------- ngu canh cho AI Apple (22/12/2026) ----------
// AI tren may chi doc ~4096 token (ca cau hoi + tra loi) -> lay toi da 4 doan trich ~1300 ky tu quanh tu khoa.
const AI_MAX_TRANG = 6, AI_DOAN = 950, AI_TONG = 5800;

function doanTrich(text, terms, cums) {
  const t = text || '', lo = t.toLowerCase();
  const pos = [];
  for (const w of terms) { let i = -1; while ((i = lo.indexOf(w, i + 1)) >= 0 && pos.length < 400) pos.push([i, w]); }
  let start = 0, phrase = -1;
  for (const c of cums || []) {                    // uu tien cho co DUNG cum tu (cac tu cach nhau boi khoang trang/xuong dong)
    const m = new RegExp(c.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\-]+'), 'i').exec(t);
    if (m && (phrase < 0 || m.index < phrase)) phrase = m.index;
  }
  if (phrase >= 0) start = Math.max(0, phrase - 350);
  else if (pos.length) {
    let best = -1;
    for (const [p] of pos) {
      const a = Math.max(0, p - AI_DOAN / 3), b = a + AI_DOAN;
      const s = new Set(pos.filter(([q]) => q >= a && q < b).map(x => x[1])).size * 1000 + pos.filter(([q]) => q >= a && q < b).length;
      if (s > best) { best = s; start = a; }
    }
  }
  let a = start, b = Math.min(t.length, start + AI_DOAN);
  const nl = t.lastIndexOf('\n', a); if (nl >= 0 && a - nl < 200) a = nl + 1;
  const nl2 = t.indexOf('\n', b); if (nl2 >= 0 && nl2 - b < 200) b = nl2;
  return (a > 0 ? '… ' : '') + t.slice(a, b).replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim() + (b < t.length ? ' …' : '');
}

function apDung(text) {
  const m = (text || '').match(/Applicable to:[^\n]*(\n[^\n]*VN-[^\n]*){0,3}/);
  return m ? m[0].replace(/\s+/g, ' ').slice(0, 260) : '';
}

function nguCanhAI(q) {
  let qs = q.split('|').map(s => s.trim()).filter(Boolean);
  [qs] = moRong(qs);
  let all = boTrung(kwRows(qs).filter(r => flagOf(r.rel, r.page)?.t !== 'cu'));
  const phiCong = all.filter(r => docs.get(r.rel).kind !== 'TIEP VIEN');
  if (phiCong.length) all = phiCong;
  const duTu = all.filter(r => r.bac < 3);              // uu tien trang co du tu khoa
  if (duTu.length) all = duTu;
  // chon theo do khop (bac, so bo tu khoa, bm25) tren toan thu vien; moi file toi da 3 trang
  // tai lieu khai thac chinh truoc; tai lieu huan luyen/tham khao (OM Part D, FCD REF, EFB, VAR, SIM...) chi bo sung
  const CHINH = new Set(['FON', 'FOM', 'SOP', 'FCOM', 'FCTM', 'QRH', 'MEL', 'ROUTE MANUAL', 'PHM', 'CCOM', 'FDM', 'GOM', 'AFM']);
  const phu = r => (CHINH.has(docs.get(r.rel).kind) && !SKIP_REL.some(x => r.rel.includes(x)) ? 0 : 1);
  all = all.map((r, i) => [r, i]).sort((a, b) => (a[0].bac + phu(a[0]) * 1.5) - (b[0].bac + phu(b[0]) * 1.5) || a[1] - b[1]).map(x => x[0]);
  const list = [], demFile = {};
  for (const r of all) {
    if (list.length >= AI_MAX_TRANG) break;
    if ((demFile[r.rel] = (demFile[r.rel] || 0) + 1) > 3) continue;
    list.push(r);
  }
  const thuTu = r => { const k = docs.get(r.rel).kind; const i = GROUPS.findIndex(g => g[1] ? g[1].includes(k) : !NAMED.has(k)); return i < 0 ? 99 : i; };
  list.sort((a, b) => thuTu(a) - thuTu(b));
  const terms = [...new Set(qs.flatMap(tuKhoa).map(w => w.toLowerCase()).filter(w => w.length >= 2))];
  const cums = qs.map(tuKhoa).filter(ws => ws.length >= 2);
  const nguon = [], doan = [];
  let tong = 0;
  list.forEach((r, i) => {
    const d = docs.get(r.rel), t = layChu(r.rel, r.page) || '';
    let x = doanTrich(t, terms, cums);
    if (tong + x.length > AI_TONG) x = x.slice(0, Math.max(300, AI_TONG - tong)) + ' …';
    tong += x.length;
    const ad = apDung(t), fl = flagOf(r.rel, r.page);
    const n = i + 1;
    nguon.push({ n, rel: r.rel, page: r.page, kind: d.kind, file: ten(r.rel), ver: ver(d), flag: fl, img: soAnh(r.rel, r.page) });
    doan.push(`[${n}] ${d.kind} – ${ten(r.rel)} – trang ${r.page}${fl?.t === 'vang' ? ' (trang vàng TR, đang áp dụng)' : ''}` +
      (ad && !x.includes('Applicable to') ? `\n${ad}` : '') + `\n${x}`);
  });
  return { nguon, doan: doan.join('\n\n') };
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
    else if (cmd === 'ai') data = nguCanhAI(arg.q);
    send(id, true, data);
  } catch (err) {
    send(id, false, String(err && err.message || err));
  }
};
