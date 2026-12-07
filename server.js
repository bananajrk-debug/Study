// =============================================================
//  マナバト（仮） server.js
//  勉強で育てたモンスターで戦う「5×5陣取りバトル」
//  ・Express … index.html の配信 / 写真→一問一答API
//  ・Socket.io … 5桁ルームのオンライン対戦・CPU対戦
//  ※ 写真から問題を作る機能は、Render の環境変数に
//     ANTHROPIC_API_KEY を設定すると動きます
// =============================================================
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';

app.use(express.json({ limit: '30mb' }));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/api/status', (req, res) => res.json({ ai: !!process.env.ANTHROPIC_API_KEY }));

// -------------------------------------------------------------
//  写真 → 一問一答（写真にない問題は作らせない）
// -------------------------------------------------------------
const GEN_PROMPT = (subject) => `あなたは、学習プリントや教科書の写真から一問一答を作るツールです。科目：${subject}

【必ず守るルール】
1. 問題にしてよいのは、写真の中にある「空欄（（ ① ）など）」「赤字」「マーカーや下線で強調された語句」と、それに対応する解答だけです。
2. 答えは、写真に書かれている文字をそのまま写してください。補足・別名・カッコ書き・読みがなを足してはいけません。
3. 問題文は、その語句が出てくる写真の中の文をもとに作ってください。写真に書かれていない知識・年号・人物・説明を足してはいけません。
4. 文字がかすれている・読み取れない・自信がない箇所は、推測で埋めずに作らないでください。
5. 解答欄に答えが書かれていない空欄は、作らないでください。

【出力】JSON配列だけを出力してください。説明文は不要です。
[{"q":"問題文（〜は？の形）","a":"答え","src":"もとになった写真の中の文（そのまま、80字以内）"}]`;

app.post('/api/generate', async (req, res) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ error: 'サーバーにAPIキーが設定されていません（ANTHROPIC_API_KEY）' });
  const { images, subject } = req.body || {};
  if (!Array.isArray(images) || !images.length || images.length > 4) {
    return res.status(400).json({ error: '写真は1〜4枚にしてください' });
  }
  const content = [];
  for (const d of images) {
    const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(d));
    if (!m) return res.status(400).json({ error: '画像の形式が読み取れません' });
    if (m[2].length > 7_000_000) return res.status(400).json({ error: '画像が大きすぎます' });
    content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
  }
  content.push({ type: 'text', text: GEN_PROMPT(String(subject || '').slice(0, 30)) });
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 8000, messages: [{ role: 'user', content }] }),
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'AIの呼び出しに失敗しました：' + (data.error?.message || r.status) });
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const s = text.indexOf('['), e = text.lastIndexOf(']');
    if (s < 0 || e < s) return res.json({ items: [] });
    let arr = [];
    try { arr = JSON.parse(text.slice(s, e + 1)); } catch { return res.json({ items: [] }); }
    const items = (Array.isArray(arr) ? arr : [])
      .filter(x => x && typeof x.q === 'string' && typeof x.a === 'string' && x.q.trim() && x.a.trim())
      .slice(0, 200)
      .map(x => ({ q: x.q.trim().slice(0, 300), a: x.a.trim().slice(0, 80), src: String(x.src || '').trim().slice(0, 200) }));
    res.json({ items });
  } catch (err) {
    res.status(502).json({ error: 'AIに接続できませんでした' });
  }
});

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
