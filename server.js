// =============================================================
//  マナバト（仮） server.js
//  勉強で育てたモンスターで戦う「5×5陣取りバトル」
//  ・Express … index.html の配信 / 写真・PDF → 一問一答（外部APIなし）/ アカウント
//  ・Socket.io … 5桁ルームのオンライン対戦・CPU対戦
//  PDF は pdfjs-dist で文字を取り出し、写真は tesseract.js（日本語）で
//  文字を読み取ります。どちらもこのサーバーの中だけで動きます。
// =============================================================
const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '30mb' }));
// 古いページが残らないよう、毎回いちばん新しい index.html を確かめさせる
app.get('/', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'index.html')); });

// -------------------------------------------------------------
//  写真・PDF → 一問一答
//  空欄（①など）と解答欄の答えを番号で組み合わせて問題にする。
//  書かれていない問題は作らない（AIは使わない）。
// -------------------------------------------------------------
const CIRC = {};
for (let i = 0; i < 20; i++) CIRC[String.fromCharCode(0x2460 + i)] = i + 1;   // ①〜⑳
for (let i = 0; i < 15; i++) CIRC[String.fromCharCode(0x3251 + i)] = 21 + i;  // ㉑〜㉟
for (let i = 0; i < 15; i++) CIRC[String.fromCharCode(0x32B1 + i)] = 36 + i;  // ㊱〜㊿
const C = '[①-⑳㉑-㉟㊱-㊿]';
const RE_LEAD_C = new RegExp('^(' + C + ')(.*)$');
const RE_TOKEN = new RegExp('（(' + C + '?)）|(' + C + ')', 'g');

// 空白は、英数字どうしの間だけ残す
const squash = t => String(t).replace(/[\s　]+/g, (m, off, s) => (/[A-Za-z0-9]/.test(s[off - 1] || '') && /[A-Za-z0-9]/.test(s[off + m.length] || '') ? ' ' : '')).trim();
const fullParen = t => t.replace(/\(/g, '（').replace(/\)/g, '）');

const byX = (a, b) => (Math.abs(a.x - b.x) < 1.5 ? a.i - b.i : a.x - b.x);  // 同じ位置なら元の順番
const halfDigits = t => t.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
function groupLines(items) {
  const sorted = items.slice().sort((a, b) => b.y - a.y || byX(a, b));
  const lines = [];
  for (const it of sorted) {
    const ln = lines[lines.length - 1];
    if (ln && Math.abs(ln.y - it.y) <= Math.max(2.5, Math.min(ln.h, it.h) * 0.45)) { ln.items.push(it); ln.h = Math.max(ln.h, it.h); }
    else lines.push({ y: it.y, h: it.h, items: [it] });
  }
  for (const ln of lines) {
    ln.items.sort(byX);
    ln.x = ln.items[0].x;
    ln.text = squash(ln.items.map(i => i.s).join(''));
  }
  return lines;
}
const median = a => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

function cleanAns(t) {
  return squash(fullParen(t).replace(new RegExp('（[^）]*(順不同|' + C + ')[^）]*）', 'g'), '')).replace(/^[・、。:：_@\-ー－|｜]+|[・、。_|｜]+$/g, '');
}

// 1ページ分：解答欄（右側にそろった丸数字の列）と本文に分ける
function parsePage(items) {
  items = items.filter(it => it.s && it.s.trim()).map((it, i) => ({ ...it, i }));
  if (!items.length) return { ans: [], blocks: [] };
  const W = Math.max(...items.map(i => i.x + (i.w || 0)));
  const hMed = median(items.map(i => i.h)) || 10;
  // 解答欄：行頭の丸数字が同じx位置にたくさん並んでいる列
  const leads = items.filter(it => RE_LEAD_C.test(it.s.trim()) && it.x > W * 0.45);
  let colX = Infinity;
  const clusters = [];
  for (const it of leads) {
    const c = clusters.find(c => Math.abs(c.x - it.x) <= hMed * 0.7);
    if (c) { c.n++; c.ys.push(it.y); } else clusters.push({ x: it.x, n: 1, ys: [it.y] });
  }
  clusters.sort((a, b) => b.n - a.n);
  const ans = [];
  if (clusters.length && clusters[0].n >= 3) {
    const cl = clusters[0];
    colX = cl.x;
    const top = Math.max(...cl.ys) + hMed * 0.6, bottom = Math.min(...cl.ys) - hMed * 3;
    const right = items.filter(it => it.x >= colX - hMed * 0.5 && it.y <= top && it.y >= bottom);
    // 行ごとに「番号つきの答え」か「前の答えの続き」か「番号が読めなかった答え」に分ける
    const rows = [];
    for (const ln of groupLines(right)) {
      const m = ln.text.match(RE_LEAD_C);
      const last = rows[rows.length - 1];
      if (m && Math.abs(ln.x - colX) <= hMed * 0.8) rows.push({ n: CIRC[m[1]], a: m[2], y: ln.y });
      else if (last && last.y - ln.y < hMed * 1.6) { last.a += ln.text; last.y = ln.y; }   // 2行にまたがる答え
      else rows.push({ n: 0, a: ln.text, y: ln.y });
    }
    // 番号つきの行から、1つ分の行の間隔をはかる
    const known = rows.filter(r => r.n);
    const steps = [];
    for (let k = 1; k < known.length; k++) { const dn = known[k].n - known[k - 1].n; if (dn > 0) steps.push((known[k - 1].y - known[k].y) / dn); }
    const step = median(steps) || hMed * 2.8;
    // 読めなかった番号は、近くの番号つきの行からの距離で決める
    for (const r of rows) {
      if (r.n) continue;
      let best = null;
      for (const k of known) if (!best || Math.abs(k.y - r.y) < Math.abs(best.y - r.y)) best = k;
      if (best) { r.n = best.n + Math.round((best.y - r.y) / step); r.guess = true; }
    }
    const seenN = new Set();
    for (const r of rows) {
      r.a = cleanAns(r.a);
      if (r.n >= 1 && r.a && !seenN.has(r.n)) { seenN.add(r.n); ans.push({ n: r.n, a: r.a, sure: !r.guess }); }
    }
  }
  // 本文：解答欄より左
  const body = items.filter(it => it.x + Math.min(it.w || 0, hMed) < colX - hMed * 0.3);
  // 段落番号（行頭の小さな「１」「１0」など）は何個の部品か。違えば0
  const paraNumLen = ln => {
    let k = 0, digits = '';
    while (k < ln.items.length && /^[0-9０-９]{1,2}$/.test(ln.items[k].s.trim()) && (digits + ln.items[k].s.trim()).length <= 2) { digits += ln.items[k].s.trim(); k++; }
    if (!k) return 0;
    const lastD = ln.items[k - 1], next = ln.items[k];
    const width = lastD.x + (lastD.w || 0) - ln.items[0].x;
    return next && width <= lastD.h * 1.6 && next.x - (lastD.x + (lastD.w || 0)) > lastD.h * 0.6 ? k : 0;
  };
  const lines = groupLines(body);
  const gaps = [];
  for (let k = 1; k < lines.length; k++) gaps.push(lines[k - 1].y - lines[k].y);
  const gapLim = (median(gaps) || hMed * 1.7) * 1.6;
  const blocks = [];
  let cur = null, lastY = null;
  for (const ln of lines) {
    let text = ln.text, startNew = !cur || lastY - ln.y > gapLim;
    const pn = paraNumLen(ln);
    if (pn) { startNew = true; text = squash(ln.items.slice(pn).map(i => i.s).join('')); }
    if (startNew) { cur = { text: '' }; blocks.push(cur); }
    cur.text += halfDigits(fullParen(text));
    lastY = ln.y;
  }
  return { ans, blocks: blocks.filter(b => b.text) };
}

// 文の範囲（。で区切る。長い文は空欄のまわりだけ）
function sentenceRange(text, start, end) {
  let p = Math.max(text.lastIndexOf('。', start - 1), text.lastIndexOf('？', start - 1)) + 1;
  let q = text.indexOf('。', end);
  q = q < 0 ? text.length : q + 1;
  if (q - p > 110) {
    let a = start, b = end;
    while (a > p && (end - a) < 55) { const i = text.lastIndexOf('、', a - 2); if (i < p) { a = p; break; } a = i + 1; }
    while (b < q && (b - start) < 55) { const i = text.indexOf('、', b + 1); if (i < 0 || i >= q) { b = q; break; } b = i + 1; }
    return [a, b, a > p, b < q];
  }
  return [p, q, false, false];
}

// ocr：写真の読み取りのとき。番号の読みまちがいで答えがずれやすいので、
//      答えは空にして「候補」（その番号と前後の番号の答え）だけを渡す
function buildQuestions(pages, ocr) {
  const sections = [];
  let sec = null;
  for (const pg of pages) {
    const toks = [];
    for (const bl of pg.blocks) {
      bl.tokens = [];
      RE_TOKEN.lastIndex = 0;
      let m;
      while ((m = RE_TOKEN.exec(bl.text))) bl.tokens.push({ start: m.index, end: m.index + m[0].length, full: m[2] == null, ch: m[1] || m[2] || '', sure: !!(m[1] || m[2]) });
      toks.push(...bl.tokens);
    }
    const startsNew = pg.ans.some(e => e.n === 1) || toks.some(t => CIRC[t.ch] === 1);
    if (!sec || startsNew) { sec = { ans: new Map(), blocks: [], last: 0 }; sections.push(sec); }
    for (const bl of pg.blocks) {
      for (const t of bl.tokens) { t.n = t.ch ? CIRC[t.ch] : sec.last + 1; sec.last = t.n; }
      sec.blocks.push(bl);
    }
    for (const e of pg.ans) if (e.a && !sec.ans.has(e.n)) sec.ans.set(e.n, e.a);
  }
  const items = [], text = [];
  let missing = 0, unsure = 0;
  for (const s of sections) {
    const seen = new Set();
    const fill = (bl, a, b, target) => {
      let out = '', pos = a;
      for (const t of bl.tokens) {
        if (t.start < a || t.end > b) continue;
        out += bl.text.slice(pos, t.start);
        if (t.n === target) out += t.full ? '（　　）' : '　　';
        else out += (!ocr && s.ans.get(t.n)) || '（　）';
        pos = t.end;
      }
      return out + bl.text.slice(pos, b);
    };
    for (const bl of s.blocks) {
      for (const t of bl.tokens) {
        if (seen.has(t.n)) continue;
        seen.add(t.n);
        const a = s.ans.get(t.n);
        const [p, q, cutL, cutR] = sentenceRange(bl.text, t.start, t.end);
        const qText = ((cutL ? '…' : '') + fill(bl, p, q, t.n) + (cutR ? '…' : '')).slice(0, 300);
        const src = ((cutL ? '…' : '') + bl.text.slice(p, q) + (cutR ? '…' : '')).slice(0, 200);
        if (ocr) {
          const cands = [...new Set([t.n, t.n - 1, t.n + 1].map(k => s.ans.get(k)).filter(Boolean))].slice(0, 3);
          unsure++;
          items.push({ q: qText, a: '', cands, src, sec: sections.indexOf(s) + 1, n: t.n });
          continue;
        }
        if (!a) { missing++; continue; }
        items.push({ q: qText, a: a.slice(0, 80), src, sec: sections.indexOf(s) + 1, n: t.n });
      }
      if (/。/.test(bl.text)) text.push(ocr ? bl.text : fill(bl, 0, bl.text.length, -1));
    }
  }
  const answers = ocr ? sections.map(s => [...s.ans].sort((x, y) => x[0] - y[0]).map(([n, a]) => ({ n, a }))) : [];
  return { items: items.slice(0, 500), text: text.join('\n'), missing, unsure, answers };
}

// ページ指定を数字の配列に（全角数字・「〜」「から」・「p」なども読む）
function parseSpec(spec) {
  let t = halfDigits(String(spec || ''))
    .replace(/ページ|頁|枚目|[pPｐＰ]\.?/g, '')
    .replace(/から|[〜～ー－‐−—―~]/g, '-')
    .replace(/\s*-\s*/g, '-');
  const out = [];
  t.split(/[、，,・\s]+/).forEach(part => {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return;
    const a = +m[1], b = m[2] ? +m[2] : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b) && out.length < 400; i++) out.push(i);
  });
  return [...new Set(out)];
}
const ranges = list => {
  const s = [...list].sort((a, b) => a - b), out = [];
  for (const n of s) { const l = out[out.length - 1]; if (l && n === l[1] + 1) l[1] = n; else out.push([n, n]); }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}〜${b}`)).join('、');
};
const userErr = msg => Object.assign(new Error(msg), { user: true });

let pdfjsP = null;
const pdfjsBase = () => path.dirname(require.resolve('pdfjs-dist/package.json'));
const pageItems = tc => tc.items.filter(it => it.str && it.str.trim()).map(it => ({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: Math.hypot(it.transform[2], it.transform[3]) || it.height || 10 }));
// ページの上か下のはしにある数字を、プリントのページ番号とみなす
function pageLabel(items, width, height) {
  const cands = items.filter(it => /^\d{1,4}$/.test(halfDigits(it.s.trim())) && (it.y < height * 0.08 || it.y > height * 0.92));
  if (!cands.length) return null;
  const edge = it => Math.min(it.x, width - (it.x + (it.w || 0)));   // 左右のはしに近いものほどページ番号らしい
  cands.sort((a, b) => edge(a) - edge(b));
  return +halfDigits(cands[0].s.trim());
}
async function pdfPages(buf, spec) {
  pdfjsP = pdfjsP || import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdfjs = await pdfjsP;
  const base = pdfjsBase();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), cMapUrl: base + '/cmaps/', cMapPacked: true, standardFontDataUrl: base + '/standard_fonts/', isEvalSupported: false, verbosity: 0 }).promise;
  try {
    const total = doc.numPages;
    const want = parseSpec(spec);
    const cache = new Map();
    const read = async n => {
      if (cache.has(n)) return cache.get(n);
      const page = await doc.getPage(n);
      const r = { items: pageItems(await page.getTextContent()), width: page.view[2] - page.view[0], height: page.view[3] - page.view[1] };
      page.cleanup(); cache.set(n, r); return r;
    };
    let list, usedLabels = false;
    if (String(spec || '').trim() && !want.length) throw userErr(`ページの書き方が読み取れませんでした。「1-4」や「26-29」のように書いてください。`);
    if (!want.length) list = Array.from({ length: total }, (_, i) => i + 1);
    else if (want.every(n => n >= 1 && n <= total)) list = want;
    else {
      // PDFの枚数をこえる数字 → プリントに印刷されたページ番号として探す
      const byLabel = new Map();
      for (let n = 1; n <= total; n++) { const r = await read(n); const lb = pageLabel(r.items, r.width, r.height); if (lb != null && !byLabel.has(lb)) byLabel.set(lb, n); }
      list = want.map(n => byLabel.get(n)).filter(Boolean);
      usedLabels = true;
      if (!list.length) {
        const labels = [...byLabel.keys()];
        throw userErr(`そのページが見つかりませんでした。このPDFは全${total}枚${labels.length ? `（プリントのページ番号は ${ranges(labels)}）` : ''}です。`);
      }
    }
    list = [...new Set(list)].sort((a, b) => a - b).slice(0, 40);
    const pages = [];
    for (const n of list) pages.push((await read(n)).items);
    const labels = [];
    for (const n of list) { const r = await read(n); const lb = pageLabel(r.items, r.width, r.height); if (lb != null) labels.push(lb); }
    const info = list.length === total ? `PDFの全${total}枚を読み取りました。` : `PDFの ${ranges(list)} 枚目${labels.length ? `（プリントの ${ranges(labels)} ページ）` : ''}を読み取りました。`;
    return { pages, info: usedLabels ? info.replace('を読み取りました', 'を、プリントのページ番号で探して読み取りました') : info };
  } finally { await doc.destroy(); }
}

// 写真の文字読み取り（日本語）。1つの読み取り係を使い回し、順番に処理する
let ocrWorker = null, ocrQueue = Promise.resolve();
async function getOcr() {
  if (ocrWorker) return ocrWorker;
  const { createWorker } = require('tesseract.js');
  const langPath = path.join(path.dirname(require.resolve('@tesseract.js-data/jpn/package.json')), '4.0.0_best_int');
  ocrWorker = await createWorker('jpn', 1, { langPath, gzip: true, cachePath: path.join(os.tmpdir(), 'tess'), logger: () => {} });
  return ocrWorker;
}
function ocrImage(buf) {
  const job = ocrQueue.then(async () => {
    const w = await getOcr();
    const { data } = await w.recognize(buf, {}, { blocks: true });
    const words = (data.blocks || []).flatMap(b => b.paragraphs.flatMap(p => p.lines.flatMap(l => l.words)));
    return words.filter(wd => wd.text && wd.text.trim() && wd.confidence > 20 && !/^[|｜_¦\[\]{}<>＞]+$/.test(wd.text.trim())).map(wd => ({
      s: wd.text.replace(/[|｜¦]/g, ''),
      x: wd.bbox.x0, y: -(wd.bbox.y0 + wd.bbox.y1) / 2, w: wd.bbox.x1 - wd.bbox.x0, h: wd.bbox.y1 - wd.bbox.y0,
    }));
  });
  ocrQueue = job.catch(() => {});
  return job;
}

app.post('/api/extract', async (req, res) => {
  const body = req.body || {};
  const files = body.files;
  if (!Array.isArray(files) || !files.length || files.length > 4) return res.status(400).json({ error: '写真・PDFは1〜4つにしてください' });
  try {
    const pages = [], infos = [];
    let ocrUsed = false, scanned = false;
    for (const d of files) {
      const m = /^data:(image\/(?:jpeg|png|webp|gif)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(String(d));
      if (!m) return res.status(400).json({ error: 'ファイルの形式が読み取れません（写真かPDFにしてください）' });
      const buf = Buffer.from(m[2], 'base64');
      if (m[1] === 'application/pdf') {
        const { pages: ps, info } = await pdfPages(buf, body.pages);
        if (ps.reduce((a, p) => a + p.length, 0) < ps.length * 5) scanned = true;
        pages.push(...ps); infos.push(info);
      } else { ocrUsed = true; pages.push(await ocrImage(buf)); }
    }
    const result = buildQuestions(pages.map(parsePage), ocrUsed);
    const notes = [...infos];
    if (scanned && !result.items.length) notes.push('このPDFには文字のデータが入っていません（スキャンした画像のPDF）。ページを写真で撮って送ってください。');
    else if (!result.items.length) notes.push('空欄（①など）と答えの組み合わせが見つかりませんでした。下の本文から、答えにしたい言葉を選んで問題を作れます。');
    if (result.items.length && result.missing) notes.push(`答えが見つからない空欄が${result.missing}個ありました（その空欄は問題にしていません）。`);
    if (ocrUsed && result.items.length) notes.push('写真は番号や文字の読みまちがいが起きやすいので、答えは「候補」から選ぶか入力してください。答えが空の問題は保存されません。');
    const note = notes.join('\n');
    res.json({ items: result.items, text: result.text.slice(0, 60000), note, ocr: ocrUsed, answers: result.answers });
  } catch (err) {
    if (err && err.user) return res.status(400).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: '読み取りに失敗しました：' + (err && err.message ? err.message : 'unknown') });
  }
});

// -------------------------------------------------------------
//  アカウント（ユーザー名・ログインID・パスワード）
//  データの置き場所（上から順に、設定されているものを使う）：
//   ・UPSTASH_REDIS_REST_URL ＋ UPSTASH_REDIS_REST_TOKEN … Upstash Redis（REST）
//   ・REDIS_URL（rediss://…） … Redis（Upstash の接続文字列でもOK）
//   ・MONGODB_URI … MongoDB
//   ・どれもなければ data/accounts.json（Render の無料プランでは、再起動やデプロイで消える）
//  Redis のキーは「manabato:」で始まるので、ほかのゲームと同じデータベースを使ってもぶつからない
// -------------------------------------------------------------
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

function fileStore() {
  const file = path.join(DATA_DIR, 'accounts.json');
  let db = { accounts: {} };
  try { db = JSON.parse(fs.readFileSync(file, 'utf8')); if (!db.accounts) db.accounts = {}; } catch {}
  let timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(file + '.tmp', JSON.stringify(db));
        fs.renameSync(file + '.tmp', file);
      } catch (e) { console.error('アカウントの保存に失敗:', e.message); }
    }, 300);
  };
  return {
    kind: 'file',
    async get(id) { return db.accounts[id] || null; },
    async put(acc) { db.accounts[acc.id] = acc; flush(); },
    async byToken(t) {
      const now = Date.now();
      for (const a of Object.values(db.accounts)) if ((a.tokens || []).some(x => x.t === t && x.exp > now)) return a;
      return null;
    },
  };
}
function mongoStore(uri) {
  let colP = null;
  const col = () => colP || (colP = (async () => {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(uri);
    await client.connect();
    const c = client.db(process.env.MONGODB_DB || 'manabato').collection('accounts');
    await c.createIndex({ 'tokens.t': 1 });
    return c;
  })().catch(e => { colP = null; throw e; }));
  const fromDoc = d => (d ? { ...d, id: d._id } : null);
  return {
    kind: 'mongo',
    async get(id) { return fromDoc(await (await col()).findOne({ _id: id })); },
    async put(acc) { const { id, _id, ...rest } = acc; await (await col()).replaceOne({ _id: id }, rest, { upsert: true }); },
    async byToken(t) { return fromDoc(await (await col()).findOne({ tokens: { $elemMatch: { t, exp: { $gt: Date.now() } } } })); },
  };
}
// Redis：アカウント1つを1つのキーに（gzipで小さくして保存）。ログイン中のしるしは別のキーで、期限つき
function redisStore(cmd, kind) {
  const P = 'manabato:';
  const enc = acc => zlib.gzipSync(JSON.stringify(acc)).toString('base64');
  const dec = v => (v ? JSON.parse(zlib.gunzipSync(Buffer.from(v, 'base64')).toString('utf8')) : null);
  return {
    kind,
    async get(id) { return dec(await cmd(['GET', P + 'acc:' + id])); },
    async put(acc) { await cmd(['SET', P + 'acc:' + acc.id, enc(acc)]); },
    async byToken(t) {
      const id = await cmd(['GET', P + 'tok:' + t]);
      const acc = id ? await this.get(id) : null;
      return acc && (acc.tokens || []).some(x => x.t === t && x.exp > Date.now()) ? acc : null;
    },
    async addToken(t, id, exp) { await cmd(['SET', P + 'tok:' + t, id, 'PX', String(Math.max(1000, exp - Date.now()))]); },
    async dropToken(t) { await cmd(['DEL', P + 'tok:' + t]); },
  };
}
const upstashCmd = (url, token) => async args => {
  const r = await fetch(url.replace(/\/+$/, ''), { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(args) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error('Redis: ' + (d.error || r.status));
  return d.result;
};
const redisUrlCmd = url => {
  let cli = null;
  return async args => {
    if (!cli) { const Redis = require('ioredis'); cli = new Redis(url, { maxRetriesPerRequest: 2 }); cli.on('error', e => console.error('Redis:', e.message)); }
    return cli.call(...args);
  };
};
// よく使うアカウントはメモリにも置いて、データベースへの読み込み回数を減らす（無料枠の節約）
function cached(base) {
  const accs = new Map(), toks = new Map();
  const remember = acc => { accs.delete(acc.id); accs.set(acc.id, acc); if (accs.size > 300) accs.delete(accs.keys().next().value); };
  const valid = (acc, t) => acc && (acc.tokens || []).some(x => x.t === t && x.exp > Date.now());
  return {
    kind: base.kind,
    async get(id) { if (accs.has(id)) return accs.get(id); const a = await base.get(id); if (a) remember(a); return a; },
    async put(acc) { remember(acc); await base.put(acc); },
    async byToken(t) {
      const id = toks.get(t);
      if (id) { const a = await this.get(id); if (valid(a, t)) return a; toks.delete(t); }
      const a = await base.byToken(t);
      if (valid(a, t)) { remember(a); toks.set(t, a.id); return a; }
      return null;
    },
    async addToken(t, id, exp) { toks.set(t, id); if (base.addToken) await base.addToken(t, id, exp); },
    async dropToken(t) { toks.delete(t); if (base.dropToken) await base.dropToken(t); },
  };
}
const ENV = process.env;
const store = cached(
  ENV.UPSTASH_REDIS_REST_URL && ENV.UPSTASH_REDIS_REST_TOKEN ? redisStore(upstashCmd(ENV.UPSTASH_REDIS_REST_URL, ENV.UPSTASH_REDIS_REST_TOKEN), 'upstash')
  : ENV.REDIS_URL ? redisStore(redisUrlCmd(ENV.REDIS_URL), 'redis')
  : ENV.MONGODB_URI ? mongoStore(ENV.MONGODB_URI)
  : fileStore());
console.log('アカウントの保存先:', store.kind);

const hashPw = (pw, salt) => new Promise((ok, ng) => crypto.scrypt(pw, salt, 32, (e, k) => (e ? ng(e) : ok(k.toString('hex')))));
const sameHex = (a, b) => { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const cleanName = v => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 12);
const ID_RE = /^[A-Za-z0-9_]{4,16}$/;
const TOKEN_DAYS = 180;
async function newToken(acc) {
  const t = crypto.randomBytes(24).toString('hex'), exp = Date.now() + TOKEN_DAYS * 864e5;
  acc.tokens = [...(acc.tokens || []).filter(x => x.exp > Date.now()), { t, exp }].slice(-10);
  await store.addToken(t, acc.id, exp);
  return t;
}
function cleanSave(save) {
  if (save == null) return null;
  if (typeof save !== 'object' || Array.isArray(save)) throw userErr('データの形がおかしいです');
  if (JSON.stringify(save).length > 5_000_000) throw userErr('データが大きすぎます（5MBまで）');
  return save;
}
// ログインの試しすぎを止める（10分に10回まで）
const tries = new Map();
function tooMany(key) {
  const now = Date.now(), r = tries.get(key) || { n: 0, t: now };
  if (now - r.t > 10 * 60e3) { r.n = 0; r.t = now; }
  r.n++; tries.set(key, r);
  return r.n > 10;
}
const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e && e.user) return res.status(e.status || 400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'サーバーでエラーが起きました' });
  }
};
async function auth(req) {
  const m = /^Bearer ([a-f0-9]{48})$/.exec(req.get('authorization') || '');
  const acc = m && await store.byToken(m[1]);
  if (!acc) throw Object.assign(userErr('ログインが切れました。もう一度ログインしてください'), { status: 401 });
  return { acc, token: m[1] };
}
const pub = acc => ({ loginId: acc.loginId, name: acc.name, save: acc.save || null, updated: acc.updated || 0 });

app.get('/api/status', (req, res) => res.json({ store: store.kind, ephemeral: store.kind === 'file' && !!process.env.RENDER }));

app.post('/api/register', wrap(async (req, res) => {
  const { loginId, password, name, save } = req.body || {};
  const nm = cleanName(name);
  if (!nm) throw userErr('ユーザー名を入れてください（12文字まで）');
  if (!ID_RE.test(String(loginId || ''))) throw userErr('ログインIDは、半角の英数字と _ で4〜16文字にしてください');
  if (typeof password !== 'string' || password.length < 6 || password.length > 64) throw userErr('パスワードは6〜64文字にしてください');
  if (tooMany('reg|' + req.ip)) throw Object.assign(userErr('少し時間をおいてから試してください'), { status: 429 });
  const id = loginId.toLowerCase();
  if (await store.get(id)) throw Object.assign(userErr('そのログインIDは、もう使われています'), { status: 409 });
  const salt = crypto.randomBytes(16).toString('hex');
  const acc = { id, loginId, name: nm, salt, hash: await hashPw(password, salt), save: cleanSave(save), updated: Date.now(), created: Date.now(), tokens: [] };
  await store.put(acc);
  const token = await newToken(acc);
  await store.put(acc);
  res.json({ token, ...pub(acc) });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { loginId, password } = req.body || {};
  const id = String(loginId || '').toLowerCase();
  if (tooMany('login|' + req.ip + '|' + id)) throw Object.assign(userErr('ログインの試しすぎです。10分ほど待ってください'), { status: 429 });
  const acc = ID_RE.test(id) && typeof password === 'string' ? await store.get(id) : null;
  if (!acc || !sameHex(await hashPw(password, acc.salt), acc.hash)) throw Object.assign(userErr('ログインIDかパスワードがちがいます'), { status: 401 });
  await store.put(acc);
  const token = await newToken(acc);
  await store.put(acc);
  res.json({ token, ...pub(acc) });
}));

app.get('/api/me', wrap(async (req, res) => { const { acc } = await auth(req); res.json(pub(acc)); }));

app.put('/api/save', wrap(async (req, res) => {
  const { acc } = await auth(req);
  acc.save = cleanSave((req.body || {}).save);
  acc.updated = Date.now();
  await store.put(acc);
  res.json({ updated: acc.updated });
}));

app.post('/api/profile', wrap(async (req, res) => {
  const { acc } = await auth(req);
  const nm = cleanName((req.body || {}).name);
  if (!nm) throw userErr('ユーザー名を入れてください（12文字まで）');
  acc.name = nm;
  await store.put(acc);
  res.json({ name: nm });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const { acc, token } = await auth(req);
  acc.tokens = (acc.tokens || []).filter(x => x.t !== token);
  await store.dropToken(token);
  await store.put(acc);
  res.json({ ok: true });
}));

// -------------------------------------------------------------
//  陣取りバトルのルール
// -------------------------------------------------------------
const N = 5;            // 5×5
const MAX_G = 12;       // スペシャルゲージ上限
const MAX_TURNS = 30;   // 2人合わせたターン数（1人15ターン）
// ゲージ：選択式正解+2 / 入力式正解+4 / 速い+2 / 奪う+4 / 奪われる+2 / 不正解+1 / 時間切れ0
// ※ index.html の SPECIALS と名前・コストをそろえること
const SPECIALS = {
  sento:     { fam: '社会', name: '遷都',           cost: 6 },
  sakoku:    { fam: '社会', name: '鎖国',           cost: 8 },
  kakumei:   { fam: '社会', name: '革命',           cost: 12 },
  rensa:     { fam: '理科', name: '連鎖反応',       cost: 6 },
  dengeki:   { fam: '理科', name: '電撃',           cost: 8 },
  kougousei: { fam: '理科', name: '光合成',         cost: 6 },
  double:    { fam: '英語', name: 'ダブル',         cost: 8 },
  skip:      { fam: '英語', name: 'スキップ',       cost: 10 },
  translate: { fam: '英語', name: 'トランスレート', cost: 6 },
  kuten:     { fam: '国語', name: '句点',           cost: 6 },
  kakikae:   { fam: '国語', name: '書き換え',       cost: 8 },
  ondoku:    { fam: '国語', name: '音読',           cost: 6 },
  baizou:    { fam: '数学', name: '倍増',           cost: 6 },
  taisho:    { fam: '数学', name: '対称移動',       cost: 8 },
  qed:       { fam: '数学', name: '証明終了',       cost: 12 },
};
const FAMS = ['社会', '理科', '英語', '国語', '数学'];
const CPU_LINES = [
  { line: 'rekishi', fam: '社会' }, { line: 'chiri', fam: '社会' }, { line: 'koukyou', fam: '社会' },
  { line: 'butsuri', fam: '理科' }, { line: 'kagaku', fam: '理科' }, { line: 'seibutsu', fam: '理科' },
  { line: 'math1', fam: '数学' }, { line: 'mathA', fam: '数学' }, { line: 'eigo', fam: '英語' }, { line: 'kokugo', fam: '国語' },
];
const CPU_ACC = { easy: { choice: 0.55, input: 0.35 }, normal: { choice: 0.72, input: 0.5 }, hard: { choice: 0.88, input: 0.7 } };

const WINDOWS = (() => {
  const w = [];
  const add = (r, c, dr, dc) => {
    const cells = [];
    for (let k = 0; k < 4; k++) {
      const rr = r + dr * k, cc = c + dc * k;
      if (rr < 0 || rr >= N || cc < 0 || cc >= N) return;
      cells.push(rr * N + cc);
    }
    w.push(cells);
  };
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) { add(r, c, 0, 1); add(r, c, 1, 0); add(r, c, 1, 1); add(r, c, 1, -1); }
  return w;
})();

const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const isOuter = i => { const r = Math.floor(i / N), c = i % N; return r === 0 || r === N - 1 || c === 0 || c === N - 1; };
const neighbors = i => {
  const r = Math.floor(i / N), c = i % N, out = [];
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
    if (!dr && !dc) continue;
    const rr = r + dr, cc = c + dc;
    if (rr >= 0 && rr < N && cc >= 0 && cc < N) out.push(rr * N + cc);
  }
  return out;
};
const validIdx = i => Number.isInteger(i) && i >= 0 && i < N * N;
const clearCell = c => { c.o = -1; c.sh = false; c.dbl = false; };

function newGame(room) {
  const board = Array.from({ length: N * N }, () => ({ o: -1, sh: false, dbl: false, blk: false, tile: null }));
  const spots = shuffle([...Array(N * N).keys()].filter(i => i !== 12)).slice(0, 4);
  ['bonus', 'bomb', 'shield', 'bonus'].forEach((t, k) => { board[spots[k]].tile = t; });
  return {
    board, turn: Math.random() < 0.5 ? 0 : 1, turnCount: 0,
    gauge: [0, 0], sakoku: [0, 0], skipNext: [false, false], reverseNext: [false, false],
    ondoku: [0, 0], dbl: [0, 0], rensa: [false, false], bai: [false, false], kougousei: [[], []],
    firstShield: room.players.map(p => (p.monster.eff || 1) >= 10),
    spUsed: false, phase: 'pick', pending: null, over: false, winner: null, reason: '',
    bonus: [0, 0], log: [],
  };
}

const nameOf = (room, p) => room.players[p].name;
function addLog(room, text) { const g = room.game; g.log.push(text); if (g.log.length > 40) g.log.shift(); }
function gain(g, p, n) { g.gauge[p] = Math.min(MAX_G, g.gauge[p] + n); }
function emitEvent(room, ev) { room.players.forEach(pl => { if (!pl.isCpu) io.to(pl.sid).emit('event', ev); }); }

function countCells(g) {
  const n = [0, 0];
  g.board.forEach(c => { if (c.o >= 0) n[c.o] += c.dbl ? 2 : 1; });
  return n;
}
function reachCells(g, q) {
  const out = new Set();
  for (const w of WINDOWS) {
    let mine = 0, empty = -1, bad = false;
    for (const j of w) {
      const c = g.board[j];
      if (c.o === q) mine++;
      else if (c.o === -1 && !c.blk) { if (empty >= 0) bad = true; empty = j; }
      else bad = true;
    }
    if (!bad && mine === 3 && empty >= 0) out.add(empty);
  }
  return [...out];
}
function reachOppCells(g, q) { // リーチ列に入っている相手のマス
  const out = new Set();
  for (const w of WINDOWS) {
    const cs = w.map(j => g.board[j]);
    if (cs.filter(c => c.o === q).length === 3 && cs.some(c => c.o === -1 && !c.blk)) w.forEach(j => { if (g.board[j].o === q) out.add(j); });
  }
  return [...out];
}

function applyTile(room, p, i) {
  const g = room.game, c = g.board[i], q = 1 - p;
  if (c.tile === 'bonus') { gain(g, p, 4); g.bonus[p] += 5; addLog(room, `${nameOf(room, p)}がボーナスマス！ゲージ+4`); }
  else if (c.tile === 'bomb') {
    const t = shuffle(neighbors(i).filter(j => g.board[j].o === q && !g.board[j].sh && g.sakoku[q] <= 0));
    if (t.length) { clearCell(g.board[t[0]]); addLog(room, `爆弾マス！${nameOf(room, q)}のマスが1つ消えた`); }
    else addLog(room, '爆弾マス…でも近くに相手のマスがなかった');
  } else if (c.tile === 'shield') { c.sh = true; addLog(room, `${nameOf(room, p)}のマスにシールド`); }
  c.tile = null;
}

function claim(room, p, i, chain) {
  const g = room.game, c = g.board[i];
  c.o = p;
  applyTile(room, p, i);
  if (chain) return;
  if (g.bai[p]) { c.dbl = true; c.sh = true; g.bai[p] = false; addLog(room, '倍増！このマスは2マス分＋シールド'); }
  if (g.firstShield[p]) { c.sh = true; g.firstShield[p] = false; }
  if (g.rensa[p]) {
    g.rensa[p] = false;
    const e = shuffle(neighbors(i).filter(j => g.board[j].o === -1 && !g.board[j].blk));
    if (e.length) { claim(room, p, e[0], true); addLog(room, '連鎖反応！となりのマスも獲得'); }
  }
}

function checkWin(room, actor) {
  const g = room.game, owners = new Set();
  for (const w of WINDOWS) {
    const o = g.board[w[0]].o;
    if (o >= 0 && w.every(j => g.board[j].o === o)) owners.add(o);
  }
  if (!owners.size) return false;
  finish(room, owners.has(actor) ? actor : [...owners][0], '4つそろえた！');
  return true;
}
function finishByCount(room) {
  const n = countCells(room.game);
  finish(room, n[0] === n[1] ? -1 : (n[0] > n[1] ? 0 : 1), `ターン終了：マスの数 ${n[0]} 対 ${n[1]}`);
}
function finish(room, winner, reason) {
  const g = room.game;
  if (g.over) return;
  g.over = true; g.winner = winner; g.reason = reason; g.phase = 'over'; g.pending = null;
  clearTimeout(room.answerTimer); clearTimeout(room.cpuTimer); clearTimeout(room.pickTimer);
  broadcastState(room);
  room.players.forEach((pl, idx) => {
    if (!pl.isCpu) io.to(pl.sid).emit('over', { winner, you: idx, reason, bonus: g.bonus[idx], cells: countCells(g) });
  });
}

const PICK_SEC = 45; // マスを選ぶ制限時間（放置対策）
function armPick(room) {
  clearTimeout(room.pickTimer);
  const g = room.game;
  if (!g || g.over || g.phase !== 'pick' || room.players[g.turn].isCpu) return;
  const p = g.turn, tc = g.turnCount;
  room.pickTimer = setTimeout(() => {
    if (room.game !== g || g.over || g.phase !== 'pick' || g.turn !== p || g.turnCount !== tc) return;
    addLog(room, `${nameOf(room, p)}：時間切れでターン終了`);
    endTurn(room, p);
  }, PICK_SEC * 1000);
}

function doPick(room, p, i) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'pick' || g.turn !== p) return 'いまはマスを選べません';
  if (!validIdx(i)) return 'マスが正しくありません';
  const c = g.board[i];
  if (c.blk) return 'このマスは取れません';
  let kind, steal = false;
  if (c.o === -1) kind = isOuter(i) ? 'choice' : 'input';
  else if (c.o === p) return '自分のマスです';
  else { if (g.sakoku[c.o] > 0) return '鎖国中のマスは奪えません'; kind = 'input'; steal = true; }
  let reversed = false;
  if (g.reverseNext[p]) { reversed = true; g.reverseNext[p] = false; kind = 'choice'; }
  const me = room.players[p];
  const perk = Math.min(5, Math.floor((me.monster.eff || 1) / 5));
  let time = (kind === 'choice' ? 12 : 20) + perk;
  if (g.ondoku[p] > 0) { time *= 2; g.ondoku[p] = 0; }
  clearTimeout(room.pickTimer);
  g.phase = 'answer';
  g.pending = { i, kind, steal, reversed, time, at: Date.now() };
  broadcastState(room);
  if (me.isCpu) {
    const acc = CPU_ACC[me.diff] || CPU_ACC.normal;
    const delay = 1500 + Math.random() * Math.min(5000, time * 250);
    room.cpuTimer = setTimeout(() => doAnswer(room, p, { correct: Math.random() < acc[kind] * (steal ? 0.9 : 1) }), delay);
  } else {
    io.to(me.sid).emit('ask', { i, kind, steal, reversed, time });
    room.answerTimer = setTimeout(() => doAnswer(room, p, { timeout: true }), (time + 4) * 1000);
  }
  return null;
}

function doAnswer(room, p, { correct, timeout }) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'answer' || g.turn !== p) return;
  clearTimeout(room.answerTimer);
  const { i, kind, steal, time, at } = g.pending;
  const c = g.board[i], q = 1 - p, nm = nameOf(room, p);
  const elapsed = (Date.now() - at) / 1000;
  const fast = !timeout && correct && elapsed <= time * 0.4 + 0.5;
  let text, good = false;
  if (timeout) text = `${nm}：時間切れ`;
  else if (!correct) { gain(g, p, 1); text = `${nm}：不正解`; }
  else {
    good = true;
    gain(g, p, (kind === 'input' ? 4 : 2) + (fast ? 2 : 0));
    if (steal) {
      if (c.o !== q || g.sakoku[q] > 0) text = `${nm}：正解！（でもマスの状況が変わっていた）`;
      else if (c.sh) { c.sh = false; text = `${nm}：正解！シールドを壊した`; }
      else { c.o = p; gain(g, p, 4); gain(g, q, 2); text = `${nm}：正解！マスを奪った`; }
    } else if (c.o === -1 && !c.blk) { claim(room, p, i, false); text = `${nm}：正解！マスを獲得${fast ? '（速い！）' : ''}`; }
    else text = `${nm}：正解！`;
  }
  addLog(room, text);
  emitEvent(room, { p, good, text, i });
  g.pending = null;
  if (checkWin(room, p)) return;
  if (g.dbl[p] > 0) {
    g.dbl[p]--; g.phase = 'pick';
    addLog(room, 'ダブル！もう1マス挑戦できる');
    broadcastState(room);
    if (room.players[p].isCpu) scheduleCpuTurn(room); else armPick(room);
    return;
  }
  endTurn(room, p);
}

function endTurn(room, p) {
  const g = room.game, q = 1 - p;
  if (g.sakoku[q] > 0) g.sakoku[q]--;
  let ready = 0;
  g.kougousei[p] = g.kougousei[p].map(t => t - 1).filter(t => { if (t <= 0) { ready++; return false; } return true; });
  for (let k = 0; k < ready; k++) {
    const empties = g.board.map((c, j) => j).filter(j => g.board[j].o === -1 && !g.board[j].blk);
    const near = empties.filter(j => neighbors(j).some(n => g.board[n].o === p));
    const pool = near.length ? near : empties;
    if (pool.length) { claim(room, p, shuffle(pool)[0], true); addLog(room, `光合成！${nameOf(room, p)}がマスを1つ獲得`); }
  }
  if (checkWin(room, p)) return;
  g.turnCount++;
  if (g.turnCount >= MAX_TURNS) return finishByCount(room);
  let next = q;
  if (g.skipNext[next]) {
    g.skipNext[next] = false;
    addLog(room, `スキップ！${nameOf(room, next)}のターンがとばされた`);
    if (g.sakoku[p] > 0) g.sakoku[p]--;
    g.turnCount++;
    if (g.turnCount >= MAX_TURNS) return finishByCount(room);
    next = p;
  }
  g.turn = next; g.phase = 'pick'; g.spUsed = false; g.dbl[next] = 0;
  broadcastState(room);
  if (room.players[next].isCpu) scheduleCpuTurn(room); else armPick(room);
}

function useSpecial(room, p, t) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'pick' || g.turn !== p) return 'いまは使えません';
  if (g.spUsed) return 'スペシャルは1ターンに1回までです';
  const id = room.players[p].special, sp = SPECIALS[id];
  if (!sp) return 'スペシャルが選ばれていません';
  if (g.gauge[p] < sp.cost) return 'ゲージが足りません';
  const q = 1 - p, B = g.board;
  const okOpp = i => validIdx(i) && B[i].o === q && g.sakoku[q] <= 0;
  switch (id) {
    case 'sento': {
      const { from, to } = t || {};
      if (!validIdx(from) || !validIdx(to) || B[from].o !== p || B[to].o !== -1 || B[to].blk) return '移すマスが正しくありません';
      const c = B[from];
      B[to].o = p; B[to].sh = c.sh; B[to].dbl = c.dbl;
      clearCell(c);
      applyTile(room, p, to);
      break;
    }
    case 'sakoku': g.sakoku[p] = 2; break;
    case 'kakumei': if (!okOpp(t)) return '相手のマスを選んでください'; B[t].o = p; B[t].sh = false; break;
    case 'rensa': g.rensa[p] = true; break;
    case 'dengeki': {
      if (!okOpp(t)) return '相手のマスを選んでください';
      const r = Math.floor(t / N);
      for (let cc = 0; cc < N; cc++) if (B[r * N + cc].o === q) B[r * N + cc].sh = false;
      clearCell(B[t]);
      break;
    }
    case 'kougousei': g.kougousei[p].push(3); break;
    case 'double': g.dbl[p] = 1; break;
    case 'skip': g.skipNext[q] = true; break;
    case 'translate': g.reverseNext[q] = true; break;
    case 'kuten': if (!validIdx(t) || B[t].o !== -1 || B[t].blk) return '空いているマスを選んでください'; B[t].blk = true; B[t].tile = null; break;
    case 'kakikae': if (!okOpp(t)) return '相手のマスを選んでください'; clearCell(B[t]); break;
    case 'ondoku': g.ondoku[p] = 1; break;
    case 'baizou': g.bai[p] = true; break;
    case 'taisho': {
      if (!okOpp(t) || t === 12) return '動かせる相手のマスを選んでください';
      const s = N * N - 1 - t;
      if (B[s].o !== -1 || B[s].blk) return '点対称の位置が空いていません';
      B[s].o = q; B[s].sh = B[t].sh; B[s].dbl = B[t].dbl; B[s].tile = null;
      clearCell(B[t]);
      break;
    }
    case 'qed': {
      const cells = reachCells(g, q);
      if (!cells.length) return '相手のリーチがありません';
      cells.forEach(i => { B[i].blk = true; B[i].tile = null; });
      break;
    }
    default: return '使えないスペシャルです';
  }
  g.gauge[p] -= sp.cost; g.spUsed = true;
  const text = `${nameOf(room, p)}のスペシャル「${sp.name}」！`;
  addLog(room, text);
  emitEvent(room, { p, sp: true, text });
  if (checkWin(room, p)) return null;
  broadcastState(room);
  return null;
}

// ---------------- CPU ----------------
function scheduleCpuTurn(room) { clearTimeout(room.cpuTimer); room.cpuTimer = setTimeout(() => cpuAct(room), 1200); }
function cpuSpecialTarget(room, p) {
  const g = room.game, id = room.players[p].special, sp = SPECIALS[id];
  if (!sp || g.spUsed || g.gauge[p] < sp.cost) return undefined;
  const q = 1 - p, reach = reachCells(g, q);
  const danger = g.sakoku[q] > 0 ? [] : reachOppCells(g, q);
  const oppAny = g.board.map((c, i) => i).filter(i => g.board[i].o === q && g.sakoku[q] <= 0);
  switch (id) {
    case 'kakumei': case 'kakikae': case 'dengeki':
      if (danger.length) return danger[0];
      return g.gauge[p] >= MAX_G && oppAny.length ? shuffle(oppAny)[0] : undefined;
    case 'taisho': { const ok = danger.filter(i => i !== 12 && g.board[N * N - 1 - i].o === -1 && !g.board[N * N - 1 - i].blk); return ok.length ? ok[0] : undefined; }
    case 'qed': return reach.length ? null : undefined;
    case 'kuten': return reach.length ? reach[0] : undefined;
    default: return Math.random() < 0.6 ? null : undefined;
  }
}
function cpuChooseCell(room, p) {
  const g = room.game, q = 1 - p, acc = CPU_ACC[room.players[p].diff] || CPU_ACC.normal;
  let best = null, bestScore = -1;
  g.board.forEach((c, i) => {
    if (c.blk || c.o === p) return;
    const steal = c.o === q;
    if (steal && g.sakoku[q] > 0) return;
    let s = 1;
    for (const w of WINDOWS) {
      if (!w.includes(i)) continue;
      const cs = w.map(j => g.board[j]);
      if (cs.some(x => x.blk)) continue;
      const own = cs.filter(x => x.o === p).length, opp = cs.filter(x => x.o === q).length;
      if (!steal) {
        if (own === 3 && opp === 0) s += 1000;
        else if (opp === 3 && own === 0) s += 500;
        else if (own === 2 && opp === 0) s += 30;
        else if (opp === 2 && own === 0) s += 18;
        else if (own === 1 && opp === 0) s += 8;
        else if (own === 0 && opp === 0) s += 2;
      } else {
        if (opp === 3) s += c.sh ? 150 : 400;
        if (own === 3 && opp === 1 && !c.sh) s += 900;
        if (opp === 2 && own === 0) s += 10;
      }
    }
    if (i === 12) s += 5;
    if (c.tile) s += 6;
    const kind = steal ? 'input' : (isOuter(i) ? 'choice' : 'input');
    s *= acc[kind] * (steal ? 0.8 : 1);
    s *= 0.85 + Math.random() * 0.3;
    if (s > bestScore) { bestScore = s; best = i; }
  });
  return best;
}
function cpuAct(room) {
  const g = room.game;
  if (!g || g.over || g.phase !== 'pick') return;
  const p = g.turn;
  if (!room.players[p].isCpu) return;
  const t = cpuSpecialTarget(room, p);
  if (t !== undefined) useSpecial(room, p, t === null ? undefined : t);
  if (g.over) return;
  const i = cpuChooseCell(room, p);
  if (i == null) { endTurn(room, p); return; }
  if (doPick(room, p, i)) endTurn(room, p);
}

// -------------------------------------------------------------
//  ルーム（5桁パスワード）
// -------------------------------------------------------------
const rooms = new Map();
const code5 = () => { let c; do { c = String(10000 + Math.floor(Math.random() * 90000)); } while (rooms.has(c)); return c; };
const str = (v, n) => String(v ?? '').slice(0, n);
const int = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number(v) || 0)));

function cleanProfile(pr) {
  pr = pr || {};
  const m = pr.monster || {};
  const fam = FAMS.includes(m.fam) ? m.fam : '社会';
  return {
    name: str(pr.name, 12) || 'プレイヤー',
    monster: { line: str(m.line, 20), fam, stage: int(m.stage, 0, 2), branch: int(m.branch, 0, 1), form: str(m.form, 20), level: int(m.level, 1, 999), eff: int(m.eff, 1, 999), acc: str(m.acc, 20), fx: str(m.fx, 20) },
    specials: (Array.isArray(pr.specials) ? pr.specials : []).filter(id => SPECIALS[id] && SPECIALS[id].fam === fam).slice(0, 3),
  };
}

function view(room, idx) {
  const g = room.game;
  return {
    you: idx, turn: g.turn, phase: g.phase, turnCount: g.turnCount, maxTurns: MAX_TURNS,
    board: g.board, gauge: g.gauge, sakoku: g.sakoku, spUsed: g.spUsed,
    pending: g.pending ? { i: g.pending.i, kind: g.pending.kind, steal: g.pending.steal } : null,
    fx: { bai: g.bai, rensa: g.rensa, dbl: g.dbl, ondoku: g.ondoku, kougousei: g.kougousei.map(a => a.length), reverseNext: g.reverseNext, skipNext: g.skipNext },
    players: room.players.map(p => ({ name: p.name, monster: p.monster, special: p.special, isCpu: !!p.isCpu })),
    cells: countCells(g), log: g.log.slice(-4), over: g.over, winner: g.winner, reason: g.reason, pickSec: PICK_SEC,
  };
}
function broadcastState(room) {
  if (!room.game) return;
  room.players.forEach((pl, idx) => { if (!pl.isCpu) io.to(pl.sid).emit('state', view(room, idx)); });
}
function sendLobby(room) {
  room.players.forEach((pl, idx) => {
    if (pl.isCpu) return;
    io.to(pl.sid).emit('lobby', {
      code: room.code, you: idx, cpu: room.players.some(x => x.isCpu),
      players: room.players.map(x => ({ name: x.name, monster: x.monster, chosen: !!x.special })),
      mySpecials: pl.specials,
    });
  });
}
function startIfReady(room) {
  if (room.players.length < 2 || room.game || !room.players.every(p => p.special)) return;
  room.game = newGame(room);
  addLog(room, `${nameOf(room, room.game.turn)}の先攻でスタート！`);
  room.players.forEach((pl, idx) => { if (!pl.isCpu) io.to(pl.sid).emit('start', { you: idx }); });
  broadcastState(room);
  if (room.players[room.game.turn].isCpu) scheduleCpuTurn(room); else armPick(room);
}
function leaveRoom(socket) {
  const code = socket.data.code;
  const room = code && rooms.get(code);
  socket.data.code = null;
  if (!room) return;
  socket.leave(code);
  const idx = room.players.findIndex(p => p.sid === socket.id);
  if (room.game && !room.game.over && idx >= 0) finish(room, 1 - idx, '相手が退出しました');
  else if (!room.game) room.players.forEach(p => { if (!p.isCpu && p.sid !== socket.id) io.to(p.sid).emit('closed', '相手が退出しました'); });
  clearTimeout(room.answerTimer); clearTimeout(room.cpuTimer); clearTimeout(room.pickTimer);
  rooms.delete(code);
}

io.on('connection', socket => {
  const me = () => { const room = rooms.get(socket.data.code); if (!room) return {}; return { room, idx: room.players.findIndex(p => p.sid === socket.id) }; };

  socket.on('cpu', ({ profile, diff } = {}, cb) => {
    leaveRoom(socket);
    const pr = cleanProfile(profile);
    if (!pr.specials.length) return cb && cb({ error: 'スペシャルがありません' });
    const pick = CPU_LINES[Math.floor(Math.random() * CPU_LINES.length)];
    const lv = Math.max(1, pr.monster.level + Math.floor(Math.random() * 5) - 2);
    const sps = Object.keys(SPECIALS).filter(k => SPECIALS[k].fam === pick.fam && k !== 'sento');
    const d = CPU_ACC[diff] ? diff : 'normal';
    const cpu = {
      sid: null, isCpu: true, diff: d, name: { easy: 'CPU（やさしい）', normal: 'CPU（ふつう）', hard: 'CPU（つよい）' }[d],
      monster: { line: pick.line, fam: pick.fam, stage: lv >= 30 ? 2 : lv >= 15 ? 1 : 0, branch: Math.random() < 0.5 ? 0 : 1, form: '', level: lv, eff: lv, acc: '', fx: '' },
      specials: sps, special: sps[Math.floor(Math.random() * sps.length)],
    };
    const code = code5();
    const room = { code, players: [{ sid: socket.id, ...pr, special: null }, cpu], game: null };
    rooms.set(code, room); socket.join(code); socket.data.code = code;
    cb && cb({ code });
    sendLobby(room);
  });

  socket.on('create', ({ profile } = {}, cb) => {
    leaveRoom(socket);
    const pr = cleanProfile(profile);
    if (!pr.specials.length) return cb && cb({ error: 'スペシャルがありません' });
    const code = code5();
    const room = { code, players: [{ sid: socket.id, ...pr, special: null }], game: null };
    rooms.set(code, room); socket.join(code); socket.data.code = code;
    cb && cb({ code });
    sendLobby(room);
  });

  socket.on('join', ({ code, profile } = {}, cb) => {
    const room = rooms.get(str(code, 5));
    if (!room) return cb && cb({ error: 'そのパスワードの部屋はありません' });
    if (room.players.length >= 2 || room.game) return cb && cb({ error: 'その部屋はいっぱいです' });
    const pr = cleanProfile(profile);
    if (!pr.specials.length) return cb && cb({ error: 'スペシャルがありません' });
    leaveRoom(socket);
    room.players.push({ sid: socket.id, ...pr, special: null });
    socket.join(room.code); socket.data.code = room.code;
    cb && cb({ code: room.code });
    sendLobby(room);
  });

  socket.on('choose', ({ special } = {}) => {
    const { room, idx } = me();
    if (!room || idx < 0 || room.game) return;
    const pl = room.players[idx];
    if (!pl.specials.includes(special)) return;
    pl.special = special;
    sendLobby(room);
    startIfReady(room);
  });

  socket.on('pick', ({ i } = {}) => {
    const { room, idx } = me(); if (!room || idx < 0) return;
    const err = doPick(room, idx, i); if (err) socket.emit('toast', err);
  });
  socket.on('answer', ({ correct, timeout } = {}) => {
    const { room, idx } = me(); if (!room || idx < 0) return;
    doAnswer(room, idx, { correct: !!correct && !timeout, timeout: !!timeout });
  });
  socket.on('special', ({ t } = {}) => {
    const { room, idx } = me(); if (!room || idx < 0) return;
    const err = useSpecial(room, idx, t); if (err) socket.emit('toast', err);
  });
  socket.on('leave', () => leaveRoom(socket));
  socket.on('disconnect', () => leaveRoom(socket));
});

server.listen(PORT, () => console.log(`マナバト server: http://localhost:${PORT}`));
