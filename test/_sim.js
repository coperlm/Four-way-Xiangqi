/**
 * 测试公共设施（仅供 test/ 使用）。
 *
 * 加载**真实的**生产模块：GameEngine / GameState / RuleValidator / OnlineSession / Replay / 存档，
 * 只把 DOM 相关的部分桩掉（BoardRenderer 仅桩掉绘制，预备走子等逻辑仍是真的）。
 * 另含：虚拟时钟（Date.now / setTimeout / setInterval 受控）、内存版 Trystero（可靠有序、
 * 支持掉线与断链）。回调里抛出的异常会记入 errors，测试结束时必须为空。
 *
 * 被 require 时即完成初始化，必须在其它生产模块之前引入。
 */
global.document = {
  getElementById: () => null,
  createElement: () => ({ classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, style: {}, appendChild() {}, set textContent(v) { this._t = String(v); }, get innerHTML() { return String(this._t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;'); } }),
  querySelectorAll: () => [],
  addEventListener() {}
};
global.window = { addEventListener() {} };
const store = new Map();
global.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); }
};
global.confirm = () => true;   // 无 DOM 时的确认框 / 求和询问默认同意

// ---- 虚拟时钟 ----
const realSetImmediate = setImmediate;
const RealDate = Date;
let now = 1791200000000;
let timerSeq = 0;
const timers = new Map();
const errors = [];
process.on('unhandledRejection', e => errors.push(e));

global.setTimeout = (fn, delay) => {
  const id = ++timerSeq;
  timers.set(id, { id, time: now + Math.max(0, delay | 0), fn, interval: 0 });
  return id;
};
global.setInterval = (fn, delay) => {
  const id = ++timerSeq;
  timers.set(id, { id, time: now + Math.max(1, delay | 0), fn, interval: Math.max(1, delay | 0) });
  return id;
};
global.clearTimeout = global.clearInterval = id => { timers.delete(id); };
global.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(now); else super(...a); }
  static now() { return now; }
};

const drain = () => new Promise(r => realSetImmediate(r));

/** 推进虚拟时间 ms：按时间顺序执行到期的定时器（含消息投递），其间冲刷微任务 */
async function advance(ms) {
  const target = now + Math.max(0, ms | 0);
  await drain();
  for (let guard = 0; ; guard++) {
    let best = null;
    for (const t of timers.values()) {
      if (t.time <= target && (!best || t.time < best.time || (t.time === best.time && t.id < best.id))) best = t;
    }
    if (!best) break;
    if (guard > 100000) throw new Error('虚拟时钟：定时器风暴');
    now = Math.max(now, best.time);
    if (best.interval) best.time = now + best.interval; else timers.delete(best.id);
    try { best.fn(); } catch (e) { errors.push(e); }
    await drain();
  }
  now = target;
}
/** 让在途消息与微任务收敛（不触发任何长定时器） */
async function settle(k = 8) { for (let i = 0; i < k; i++) await advance(1); }

// ---- 生产模块 ----
const path = require('path');
const ROOT = path.join(__dirname, '..');
const load = p => require(path.join(ROOT, p));
global.Config = load('js/utils/Config.js');
global.Utils = load('js/utils/Utils.js');
global.sha256Hex = load('js/utils/sha256.js');
global.CoordinateMapper = load('js/board/CoordinateMapper.js');
global.Notation = load('js/ui/Notation.js');
const { GameState, ChessPiece } = load('js/game/GameState.js');
Object.assign(global, { GameState, ChessPiece });
global.PieceManager = load('js/board/PieceManager.js');
global.RuleValidator = load('js/game/RuleValidator.js');
global.StartPosition = load('js/game/StartPosition.js');
const RealBoardRenderer = load('js/board/BoardRenderer.js');
global.BoardRenderer = class extends RealBoardRenderer {
  initializeBoard() {}
  bindEvents() {}
  renderPieces() {}
  refreshMarks() {}
  fadeOutPieces(colors) { this.faded = (this.faded || []).concat(colors); }
  setEnabled(on) { this.enabled = !!on; }
};
global.GameStatePersistence = load('js/utils/GameStatePersistence.js');
global.Bot = load('js/ai/Bot.js');
global.BotDriver = load('js/ai/BotDriver.js');
global.Attention = load('js/ui/Attention.js');
const GameEngine = load('js/game/GameEngine.js');
const Protocol = load('js/net/protocol.js');
const OnlineSession = load('js/net/OnlineSession.js');
const Replay = load('js/game/Replay.js');
const BoardEditor = load('js/ui/BoardEditor.js');

// ---- 内存版 Trystero（可靠有序；__drop 掉线、__cut/__heal 断链） ----
function makeTransport() {
  const rooms = new Map();
  const byId = new Map();
  const cuts = new Set();
  const log = [];   // 每条投递记录 { to, from, name, data }
  let counter = 0;
  const pair = (a, b) => [a, b].sort().join('|');
  const linked = (a, b) => !cuts.has(pair(a.id, b.id));
  const others = e => (rooms.get(e.roomId) || []).filter(m => m !== e && linked(m, e));
  const present = e => (rooms.get(e.roomId) || []).includes(e);
  const notify = (e, hook, id) => { if (typeof e.room[hook] === 'function') e.room[hook](id); };

  const api = {
    log,
    drop: null,   // 可选过滤器 ({from,to,name,data}) => true 表示丢弃该条消息
    selfId: 'global',
    joinRoom(config, roomId, callbacks) {
      const id = 'peer' + (++counter);
      const members = rooms.get(roomId) || [];
      rooms.set(roomId, members);
      const entry = { id, roomId, actions: new Map(), config, callbacks };
      entry.room = {
        selfId: id,
        makeAction(name) {
          const action = {
            onMessage: null,
            send(data, opts) {
              if (!present(entry)) return;
              const wire = JSON.stringify(data);
              setTimeout(() => {
                for (const m of others(entry)) {
                  if (opts && opts.target && m.id !== opts.target) continue;
                  const msg = { from: id, to: m.id, name, data: JSON.parse(wire) };
                  if (api.drop && api.drop(msg)) continue;
                  log.push(msg);
                  const a = m.actions.get(name);
                  if (a && a.onMessage) a.onMessage(msg.data, { peerId: id });
                }
              }, 0);
            }
          };
          entry.actions.set(name, action);
          return action;
        },
        onPeerJoin: null,
        onPeerLeave: null,
        getPeers() { const o = {}; if (present(entry)) for (const m of others(entry)) o[m.id] = true; return o; },
        // 真实的库先把已发的消息送完才断开
        leave: async () => { setTimeout(() => api.__drop(id), 0); }
      };
      byId.set(id, entry);
      members.push(entry);
      setTimeout(() => {
        if (!present(entry)) return;
        for (const m of others(entry)) { notify(m, 'onPeerJoin', id); notify(entry, 'onPeerJoin', m.id); }
      }, 0);
      return entry.room;
    },
    entry: id => byId.get(id),
    __drop(id) {
      const e = byId.get(id);
      if (!e || !present(e)) return;
      const peers = others(e);
      const list = rooms.get(e.roomId);
      list.splice(list.indexOf(e), 1);
      for (const m of peers) notify(m, 'onPeerLeave', id);
    },
    /** 只切断两端之间的链路（双方都收到 onPeerLeave） */
    __cut(a, b) {
      cuts.add(pair(a, b));
      notify(byId.get(a), 'onPeerLeave', b);
      notify(byId.get(b), 'onPeerLeave', a);
    },
    __heal(a, b) {
      if (!cuts.delete(pair(a, b))) return;
      if (present(byId.get(a)) && present(byId.get(b))) {
        notify(byId.get(a), 'onPeerJoin', b);
        notify(byId.get(b), 'onPeerJoin', a);
      }
    }
  };
  return api;
}
const net = makeTransport();
// 身份签名用随站点发布的那份 schnorr，只把传输换成内存版
const vendor = new Function(`${require('fs').readFileSync(path.join(ROOT, 'vendor/trystero.nostr.iife.js'), 'utf8')}\nreturn Trystero;`)();
Object.assign(net, { schnorr: vendor.schnorr, hashes: vendor.hashes, etc: vendor.etc });
global.Trystero = net;

// ---- 客户端 ----
let clientSeq = 0;
/**
 * 一个“浏览器”：真实引擎 + 联机会话 + 回放。同一个 name 共享存储，用来模拟刷新页面。
 */
function client(name = 'c' + (++clientSeq)) {
  const engine = new GameEngine();
  engine.persistence.storageKey = 'save_' + name;
  const session = new OnlineSession(engine);
  session.RECORD_KEY = 'room_' + name;
  session.TOKEN_KEY = 'token_' + name;
  const replay = new Replay(engine);
  const editor = new BoardEditor(engine);
  const statuses = [];
  session.view.setStatus = text => statuses.push(String(text || ''));
  const results = [];
  engine.showGameResult = () => results.push(engine.gameState.winner);
  return { name, engine, session, replay, editor, statuses, results, get gs() { return engine.gameState; } };
}

/** 模拟刷新/关页：连接消失且旧页面的定时器不再运行 */
function kill(c) {
  if (c.session.room) net.__drop(c.session.selfId);
  c.session._teardown();
  c.engine.resetToReady();
}

/** 刷新页面：旧实例消失，新实例按本地记录续局 */
function reload(c) {
  const record = store.get('room_' + c.name);
  kill(c);
  if (record === undefined) store.delete('room_' + c.name); else store.set('room_' + c.name, record);
  const next = client(c.name);
  next.session.resumeIfAny();
  return next;
}

let roomSeq = 0;
/** 建房、依次加入、（默认）开局。返回 { code, host, guests, all } */
async function table(n, { settings, start = true } = {}) {
  const tag = 't' + (++roomSeq);
  const host = client(tag + 'h');
  if (settings) Object.assign(host.session.settings, settings);
  host.session.create();
  const code = host.session.roomId;
  await settle();
  const guests = [];
  for (let i = 1; i < n; i++) {
    const g = client(tag + 'g' + i);
    g.session.join(code);
    await settle();
    guests.push(g);
  }
  if (start) { host.session.startMatch(); await settle(); }
  return { code, host, guests, all: [host, ...guests] };
}

async function leaveAll(clients) {
  for (const c of clients) kill(c);
  await settle(2);
}

// ---- 断言与工具 ----
let pass = 0, fail = 0;
const failures = [];
function t(name, cond, extra) {
  if (cond) pass++;
  else { fail++; failures.push(name + (extra !== undefined ? '  -> ' + extra : '')); }
}

function makeRng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let v = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    v = (v + Math.imul(v ^ (v >>> 7), 61 | v)) ^ v;
    return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
  };
}

/** 局面指纹：两端一致即视为同步 */
function sig(c) {
  const s = c.gs.serialize();
  return JSON.stringify([s.phase, s.cp, s.turn, s.winner, s.draw, s.elim, s.out, s.pieces, s.moves, s.undos]);
}

function invariant(gs) {
  const counts = [0, 0, 0, 0];
  for (let x = 0; x < 10; x++) for (let y = 0; y < 10; y++) {
    const p = gs.board[x][y];
    if (!p) continue;
    if (p.x !== x || p.y !== y) return `坐标漂移 (${x},${y})`;
    counts[p.player]++;
  }
  for (let k = 0; k < 4; k++) {
    if (counts[k] !== gs.pieceCounts[k]) return `计数不符 P${k}`;
    if ((gs.eliminationOrder.includes(k) || gs.outOfPlay.includes(k)) && counts[k]) return `已离场 P${k} 仍有子`;
    if (gs.gamePhase === 'playing' && !gs.hasKing(k) && !gs.eliminationOrder.includes(k) && !gs.outOfPlay.includes(k)) return `无将未出局 P${k}`;
  }
  return null;
}

/** 当前方的全部合法走法 [fx,fy,tx,ty] */
function legalMoves(c) {
  const gs = c.gs, out = [];
  for (let x = 0; x < 10; x++) for (let y = 0; y < 10; y++) {
    const p = gs.board[x][y];
    if (p && p.player === gs.currentPlayer) for (const m of c.engine.ruleValidator.getValidMoves(x, y)) out.push([x, y, m.x, m.y]);
  }
  return out;
}
const quietMove = c => legalMoves(c).find(m => !c.gs.getPiece(m[2], m[3]));

/** 用给定棋子重摆棋盘：[type, player, x, y, facing?] */
function setup(gs, pieces, cp = 0) {
  for (let x = 0; x < 10; x++) gs.board[x].fill(null);
  gs.pieceCounts = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const [type, player, x, y, facing] of pieces) {
    gs.setPiece(x, y, new ChessPiece(type, player, x, y, facing || null));
    gs.pieceCounts[player]++;
  }
  gs.currentPlayer = cp;
  gs.gamePhase = 'playing';
}

/** 所有用例跑完后调用：汇总并断言没有漏网异常 */
function report(title) {
  t('回调中没有未捕获异常', errors.length === 0, errors.map(e => (e && e.stack) || e).slice(0, 3).join('\n'));
  console.log(`\n${title}: ${pass} 通过, ${fail} 失败`);
  if (fail) { console.log('失败项:'); failures.forEach(f => console.log('  ✗ ' + f)); process.exit(1); }
  console.log('✅ 全部通过');
  process.exit(0);
}

/** 运行异步用例体并汇总 */
function run(title, body) {
  // 某个 await 永远不返回时 Node 会直接退出：默认按失败算，report() 正常结束时改写
  process.exitCode = 1;
  // 先让事件循环转一圈：unhandledRejection 要等微任务清空后才会触发
  body().catch(e => { errors.push(e); }).then(drain).then(() => report(title));
}

module.exports = {
  GameEngine, GameState, ChessPiece, OnlineSession, Attention, Replay, Protocol, net, store,
  advance, settle, client, table, kill, reload, leaveAll, t, run, report, errors,
  makeRng, sig, invariant, legalMoves, quietMove, setup, now: () => now
};
