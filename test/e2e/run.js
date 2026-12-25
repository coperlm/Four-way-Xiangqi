/**
 * 真浏览器端到端测试（系统 chromium + 原生 CDP，零依赖）
 * 运行: npm run e2e    （CHROME=/path/to/chrome 可覆盖浏览器；SITE_ROOT=.site 改测构建产物，并加测缓存与更新）
 *
 * 起一个只监听本机的静态服务（server.js），开多个**互相隔离**的浏览器上下文（各自独立
 * localStorage → 不同身份）。联机库的脚本请求被拦截并换成 test/e2e/transport.js，
 * 页面间消息由本驱动中转，完全离线。页面本身（含 CSP、按需加载、真实 DOM 与事件）原样运行。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../../server.js');
const { integrity } = require('../../tools/stage-site.js');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const VENDOR = 'vendor/trystero.nostr.iife.js';
// 只换掉传输：身份签名用的 schnorr 仍是随站点发布的那份
const TRANSPORT = Buffer.concat([
  fs.readFileSync(path.join(__dirname, '..', '..', 'vendor/trystero.nostr.iife.js')),
  Buffer.from('\n'),
  fs.readFileSync(path.join(__dirname, 'transport.js'))
]);

let pass = 0, fail = 0; const failures = [];
const t = (name, cond, extra) => { if (cond) pass++; else { fail++; failures.push(name + (extra !== undefined ? '  -> ' + extra : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const J = JSON.stringify;

class CDP {
  constructor(url) { this.ws = new WebSocket(url); this.id = 0; this.pending = new Map(); this.handlers = []; }
  open() {
    return new Promise((res, rej) => {
      this.ws.onopen = res; this.ws.onerror = rej;
      this.ws.onmessage = e => this._on(JSON.parse(e.data));
    });
  }
  _on(m) {
    if (m.id && this.pending.has(m.id)) {
      const p = this.pending.get(m.id); this.pending.delete(m.id);
      m.error ? p.rej(new Error(J(m.error))) : p.res(m.result);
    } else for (const h of this.handlers) h(m);
  }
  send(method, params = {}, sessionId) {
    return new Promise((res, rej) => {
      const id = ++this.id; this.pending.set(id, { res, rej });
      this.ws.send(J({ id, method, params, sessionId }));
    });
  }
}

(async () => {
  // 测构建产物时用一份副本：更新用例要在运行中“发布”新版
  const site = process.env.SITE_ROOT && fs.mkdtempSync(path.join(os.tmpdir(), 'chess-site-'));
  if (site) fs.cpSync(process.env.SITE_ROOT, site, { recursive: true });
  const server = createServer(site || undefined);
  const hits = [];
  server.on('request', req => hits.push(req.url));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${server.address().port}/`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-e2e-'));
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1200,900', 'about:blank'
  ], { stdio: 'ignore' });
  let cdp = null;

  const pages = new Map();    // sessionId -> page
  const rooms = new Map();    // roomId -> Set<page>

  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = parseInt(fs.readFileSync(portFile, 'utf8').split('\n')[0], 10) || null; } catch (e) { await sleep(100); }
    }
    if (!port) throw new Error('chromium 未就绪（DevToolsActivePort 未出现）');
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    cdp = new CDP(version.webSocketDebuggerUrl);
    await cdp.open();

    const callOp = (page, expr) => cdp.send('Runtime.evaluate', { expression: expr }, page.sid).catch(() => {});

    /** 页面离开房间（主动离开 / 刷新 / 关闭） */
    const leaveRoom = (page, roomId) => {
      const members = rooms.get(roomId);
      if (!members || !members.delete(page)) return;
      page.rooms.delete(roomId);
      for (const other of members) callOp(other, `window.__t.peerLeave(${J(roomId)}, ${J(page.peer)})`);
    };
    const dropAll = page => { for (const roomId of [...page.rooms]) leaveRoom(page, roomId); };

    const handleBus = (page, m) => {
      if (m.t === 'join') {
        page.peer = m.peer;
        const members = rooms.get(m.roomId) || rooms.set(m.roomId, new Set()).get(m.roomId);
        page.rooms.add(m.roomId);
        for (const other of members) {
          callOp(other, `window.__t.peerJoin(${J(m.roomId)}, ${J(page.peer)})`);
          callOp(page, `window.__t.peerJoin(${J(m.roomId)}, ${J(other.peer)})`);
        }
        members.add(page);
      } else if (m.t === 'msg') {
        for (const other of rooms.get(m.roomId) || []) {
          if (other === page || (m.target && other.peer !== m.target)) continue;
          callOp(other, `window.__t.msg(${J(m.roomId)},${J(m.action)},${J(m.data)},${J(page.peer)})`);
        }
      } else if (m.t === 'leave') leaveRoom(page, m.roomId);
    };

    cdp.handlers.push(msg => {
      const page = pages.get(msg.sessionId);
      if (!page) return;
      const p = msg.params;
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = p.exceptionDetails || {};
        page.errors.push('exception: ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
        page.errors.push('console.error: ' + (p.args || []).map(a => a.value || a.description || '').join(' '));
      } else if (msg.method === 'Log.entryAdded' && p.entry.level === 'error') {
        page.errors.push('log: ' + p.entry.text + ' ' + (p.entry.url || ''));
      } else if (msg.method === 'Runtime.bindingCalled' && p.name === '__cdpSend') {
        handleBus(page, JSON.parse(p.payload));
      } else if (msg.method === 'Fetch.requestPaused') {
        const reply = p.request.url.endsWith(VENDOR)
          ? ['Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: TRANSPORT.toString('base64') }]
          : ['Fetch.continueRequest', { requestId: p.requestId }];
        cdp.send(reply[0], reply[1], msg.sessionId).catch(() => {});
      } else if (msg.method === 'Page.frameNavigated' && !p.frame.parentId) {
        // 刷新/跳转：旧页面的连接消失。不能用 frameStartedLoading：机器忙时它会晚到，把刚进房的新页面踢掉
        dropAll(page);
      }
    });

    const READY = 'window.onlineSession && window.gameEngine && document.querySelectorAll(".chess-cell").length === 100';

    const newPage = async (context, url = BASE, extra = {}) => {
      const browserContextId = context || (await cdp.send('Target.createBrowserContext')).browserContextId;
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const page = { sid: sessionId, targetId, context: browserContextId, peer: null, rooms: new Set(), errors: [] };
      pages.set(sessionId, page);
      for (const domain of ['Runtime.enable', 'Page.enable', 'Log.enable']) await cdp.send(domain, {}, sessionId);
      await cdp.send('Runtime.addBinding', { name: '__cdpSend' }, sessionId);
      await cdp.send('Network.enable', {}, sessionId);
      if (!extra.serviceWorker) await cdp.send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' + VENDOR }] }, sessionId);
      if (extra.viewport) await cdp.send('Emulation.setDeviceMetricsOverride', extra.viewport, sessionId);
      await cdp.send('Page.navigate', { url }, sessionId);

      page.eval = async expression => {
        const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error('页面执行异常: ' + J(r.exceptionDetails.exception || r.exceptionDetails.text));
        return r.result ? r.result.value : undefined;
      };
      page.wait = async (expr, ms = 8000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          try { if (await page.eval(`(async () => !!(await (${expr})))()`)) return true; } catch (e) { /* 页面跳转中 */ }
          await sleep(60);
        }
        return false;
      };
      page.click = async selector => {
        const box = await page.eval(`(() => { const el = document.querySelector(${J(selector)}); if (!el) return null; el.scrollIntoView({block:'center',inline:'center'}); const r = el.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; })()`);
        if (!box) throw new Error('找不到元素 ' + selector);
        for (const type of ['mousePressed', 'mouseReleased']) {
          await cdp.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 }, sessionId);
        }
      };
      page.move = async (fx, fy, tx, ty) => { await page.click(`#cell-${fx}-${fy}`); await page.click(`#cell-${tx}-${ty}`); };
      page.reload = async () => { dropAll(page); await cdp.send('Page.reload', {}, sessionId); await sleep(150); await page.wait(READY); };
      page.close = async () => { dropAll(page); pages.delete(sessionId); await cdp.send('Target.closeTarget', { targetId }); };
      await page.wait(READY);
      return page;
    };

    const STATE = 'JSON.stringify((s => [s.phase,s.cp,s.turn,s.winner,s.draw,s.elim,s.pieces,s.moves,s.undos])(window.gameEngine.gameState.serialize()))';
    const same = async list => {
      const states = await Promise.all(list.map(p => p.eval(STATE)));
      return states.every(s => s === states[0]);
    };
    const converge = async (list, ms = 4000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await same(list)) return true; await sleep(80); }
      return false;
    };
    const PIECES = 'document.querySelectorAll("#chessBoard .chess-piece").length';
    const STATE_PIECES = 'window.gameEngine.gameState.board.flat().filter(Boolean).length';
    const startLocal = async page => { await page.click('#modeLocalBtn'); await page.click('#startLocalBtn'); };
    /** 脚本运行前样式给棋盘占的位置，与生成后的实际大小之差 */
    const boardJump = page => page.eval(`(() => { const board = document.getElementById('chessBoard'), blank = board.cloneNode(false);
      const real = board.getBoundingClientRect(); blank.removeAttribute('style'); board.replaceWith(blank);
      const kept = blank.getBoundingClientRect(); blank.replaceWith(board);
      return Math.max(Math.abs(real.width - kept.width), Math.abs(real.height - kept.height)); })()`);
    const hideModals = page => page.eval('document.querySelectorAll(".modal-overlay").forEach(m => m.classList.add("hidden"))');

    // ================= 本地对局 =================
    {
      const p = await newPage();
      t('[本地] 首屏不下载联机库', (await p.eval('typeof Trystero')) === 'undefined');
      t('[设置] 显示当前版本', await p.wait('document.getElementById("settingsVersion").textContent === "v" + ' + J(require('../../package.json').version)));
      const jump = await boardJump(p);
      t('[加载] 桌面：棋盘出现时页面不跳动', jump < 1, jump);
      // 深色模式：没选过时跟随系统，选过之后以选的为准
      const system = value => cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] }, p.sid);
      const theme = 'document.documentElement.getAttribute("data-theme")';
      await system('dark');
      t('[主题] 系统切到深色时跟着变', await p.wait(`${theme} === "dark" && document.getElementById("settingDark").checked`));
      await p.reload();
      t('[主题] 刷新后仍跟随系统', (await p.eval(theme)) === 'dark');
      await p.eval('document.getElementById("settingDark").click()');
      await p.reload();
      t('[主题] 自己选了浅色就不再跟随', (await p.eval(theme)) !== 'dark' && !(await p.eval('document.getElementById("settingDark").checked')));
      await system('light');
      await startLocal(p);
      await p.move(0, 6, 0, 5);
      t('[本地] 真实点击走子', (await p.eval('window.gameEngine.gameState.moveHistory.length')) === 1);

      // 键盘走子：聚焦格子 → 回车选子 → 方向键 → 回车落子
      const key = async (name, code, keyCode) => {
        for (const type of ['rawKeyDown', 'keyUp']) {
          await cdp.send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: keyCode }, p.sid);
        }
      };
      await p.eval('document.getElementById("cell-9-6").focus()');
      await key('Enter', 'Enter', 13);
      await key('ArrowUp', 'ArrowUp', 38);
      t('[键盘] 方向键移动焦点', (await p.eval('document.activeElement.id')) === 'cell-9-5');
      await key('Enter', 'Enter', 13);
      t('[键盘] 回车选子并落子', await p.wait('window.gameEngine.gameState.moveHistory.length === 2'));
      t('[键盘] 格子有无障碍名称', /绿方/.test(await p.eval('document.getElementById("cell-9-5").getAttribute("aria-label")')));

      // 鼠标拖拽走子
      const mid = id => p.eval(`(() => { const r = document.getElementById(${J(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const mouse = (type, point, extra) => cdp.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', ...extra }, p.sid);
      const fromPoint = await p.eval('(() => { const gs = window.gameEngine.gameState; const piece = gs.board.flat().find(q => q && q.player === gs.currentPlayer && q.type === "pawn" && window.gameEngine.ruleValidator.getValidMoves(q.x, q.y).length); const m = window.gameEngine.ruleValidator.getValidMoves(piece.x, piece.y)[0]; return [piece.x, piece.y, m.x, m.y]; })()');
      const a = await mid(`cell-${fromPoint[0]}-${fromPoint[1]}`), b = await mid(`cell-${fromPoint[2]}-${fromPoint[3]}`);
      await mouse('mousePressed', a, { clickCount: 1 });
      await mouse('mouseMoved', { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, { buttons: 1 });
      await mouse('mouseMoved', b, { buttons: 1 });
      await mouse('mouseReleased', b, { clickCount: 1 });
      t('[拖拽] 按住拖到目标格走子', await p.wait('window.gameEngine.gameState.moveHistory.length === 3'));
      t('[拖拽] 落下后棋子归位', (await p.eval('[...document.querySelectorAll(".chess-piece")].filter(n => n.style.transform || n.classList.contains("dragging")).length')) === 0);

      // 重开一局造一个吃子局面走到位，刷新 → 继续 → 悔棋
      await p.eval(`(() => { const ge = window.gameEngine; ge.newGame({ mode: 'team' }); const gs = ge.gameState;
        const pawn = gs.board[9][6]; gs.board[9][6] = null; gs.setPiece(0, 4, pawn);
        ge.boardRenderer.renderPieces(); })()`);
      await hideModals(p);
      await p.move(0, 6, 0, 5);
      await p.move(9, 7, 7, 9).catch(() => {});
      await p.eval(`(() => { const ge = window.gameEngine, gs = ge.gameState; gs.currentPlayer = 0; ge.requestMove(0, 5, 0, 4); })()`);
      t('[本地] 吃子成立', (await p.eval('!!window.gameEngine.gameState.getLastMove().captured')));
      await p.reload();
      t('[读档] 弹出续局询问', await p.wait('!document.getElementById("confirmModal").classList.contains("hidden")'));
      await p.click('#confirmModalOk');
      t('[读档] 恢复后设置窗口让开', await p.wait('document.getElementById("setupModal").classList.contains("hidden")'));
      await p.click('#undoBtn');
      await p.click('#confirmModalOk');
      t('[读档] 悔棋后画面与状态一致', await p.wait(`${PIECES} === ${STATE_PIECES} && ${STATE_PIECES} === 40`), await p.eval(`${PIECES} + "/" + ${STATE_PIECES}`));
      t('[读档] 状态栏回合号正常', /第\d+回合/.test(await p.eval('document.getElementById("gameStatus").textContent')));

      // ESC 关闭续局询问后不删档
      await p.reload();
      await p.wait('!document.getElementById("confirmModal").classList.contains("hidden")');
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, p.sid);
      await p.eval('Utils.confirmModal("下一个确认框"); 1');
      t('[读档] ESC 后存档仍在', await p.eval('!!localStorage.getItem("chess_game_state")'));
      await p.eval('Utils.dismissConfirm()');

      // 混战吃将：画面上不得残留
      await hideModals(p);
      await p.eval(`(() => { const ge = window.gameEngine; ge.newGame({ mode: 'ffa' });
        const gs = ge.gameState, rook = gs.board[0][8]; gs.board[0][8] = null; gs.board[0][3] = null; gs.board[0][2] = null;
        gs.setPiece(0, 1, rook); ge.boardRenderer.renderPieces(); })()`);
      await hideModals(p);
      await p.move(0, 1, 0, 0);
      t('[吃将] 出局方棋子从画面消失', await p.wait('document.querySelectorAll("#chessBoard .chess-piece[data-player=\\"3\\"]").length === 0'));
      t('[吃将] 有横幅', /将帅被吃/.test(await p.eval('document.getElementById("eventBannerText").textContent')));
      t('[横幅] 和当事一方的棋子同色', await p.eval(`[3, 0, 1, 2].every(c => {
        if (c !== 3) Utils.showBanner('将军', c, '');
        const look = el => { const s = getComputedStyle(el); return s.color + s.backgroundImage; };
        return look(document.querySelector('#eventBanner .disc')) === look(document.querySelector('.seat__badge[data-player="' + c + '"]'));
      })`));

      // 回放：恶意文件拒收；复制/粘贴往返
      const evil = await p.eval(`(() => { const body = btoa(JSON.stringify({v:1,r:{},moves:[['<img src=x onerror="window.__pwned=1">',0,0,0]],elim:[],rem:[]}));
        const text = body + '.' + sha256Hex(Config.SIGN_SALT + '|' + body); window.replay.importText(text); return !!window.__pwned || window.replay.active; })()`);
      t('[回放] 签名正确的恶意内容不执行也不进入', evil === false);
      // 回放从标准开局重建：先开一局正常对局再导出
      await hideModals(p);
      await p.eval('window.gameEngine.newGame({ mode: "team" })');
      await p.move(0, 6, 0, 5);
      await p.eval('document.getElementById("replayModal").classList.remove("hidden")');
      await p.eval('document.getElementById("replayText").value = window.replay.exportText()');
      await p.click('#replayPasteBtn');
      t('[回放] 从文本导入进入回放', await p.wait('window.replay.active === true'));
      await p.click('#replayLastBtn');
      await p.click('#replayExitBtn');
      t('[回放] 退出后回到实时局面', (await p.eval('window.gameEngine.boardRenderer.gameState === window.gameEngine.gameState')));

      // 历史面板与棋盘都是增量更新：走子、悔棋、出入回放之后要和局面逐项一致
      const PANEL = `JSON.stringify((() => { const gs = window.gameEngine.gameState, text = s => [...document.querySelectorAll('#moveHistory > ' + s)].filter(n => n.getClientRects().length).map(n => n.textContent);
        const shown = text('div'), want = gs.moveHistory.map(m => Notation.format(m)).reverse();
        if (gs.undoLog.length) want.push('悔棋记录', ...gs.undoLog.map(m => '↩ ' + Notation.format(m)).reverse());
        const board = [...document.querySelectorAll('.chess-cell')].filter(c => {
          const q = gs.getPiece(+c.dataset.x, +c.dataset.y), el = c.querySelectorAll('.chess-piece');
          return q ? el.length !== 1 || el[0].textContent !== q.getName() || +el[0].dataset.player !== q.player
            || el[0].classList.contains('turn-active') !== (q.player === gs.currentPlayer) : el.length; }).map(c => c.id);
        return shown.join() === want.join() && !board.length ? 'ok' : { shown, want, board }; })())`;
      const auto = n => p.eval(`(() => { const ge = window.gameEngine, gs = ge.gameState;
        for (let i = 0; i < ${n}; i++) { const own = gs.board.flat().filter(q => q && q.player === gs.currentPlayer);
          ge.requestMove(...own.flatMap(q => ge.ruleValidator.getValidMoves(q.x, q.y).map(m => [q.x, q.y, m.x, m.y])).at(-1)); } })()`);
      const panel = [await p.eval(PANEL)];
      await auto(5); panel.push(await p.eval(PANEL));
      await p.eval('window.gameEngine.perform({ type: "undo" }); window.gameEngine.perform({ type: "undo" })'); panel.push(await p.eval(PANEL));
      await auto(3); panel.push(await p.eval(PANEL));
      await p.eval('window.replay.importText(window.replay.exportText()); window.replay.goto(3); window.replay.exit()'); panel.push(await p.eval(PANEL));
      await p.eval('window.gameEngine.newGame({ mode: "team" })'); panel.push(await p.eval(PANEL));
      t('[增量] 画面与历史面板始终和局面一致', panel.every(s => s === '"ok"'), panel.join(' '));

      t('[本地] 无页面报错', p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
      await p.close();
    }

    // ================= 触摸：滑动不走子，轻点走子 =================
    {
      const p = await newPage(null, BASE, { viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true }, p.sid);
      const jump = await boardJump(p);
      t('[加载] 手机：棋盘出现时页面不跳动', jump < 1, jump);
      await startLocal(p);
      const center = id => p.eval(`(() => { const r = document.getElementById(${J(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const touch = (type, point) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] }, p.sid);
      const tap = async id => { await touch('touchStart', await center(id)); await touch('touchEnd'); await sleep(80); };
      await tap('cell-0-6');
      const to = await center('cell-0-5');
      await touch('touchStart', to);
      for (let i = 1; i <= 6; i++) await touch('touchMove', { x: to.x, y: to.y - i * 30 });
      await touch('touchEnd');
      await sleep(300);
      t('[触摸] 从可走点起手上划不走子', (await p.eval('window.gameEngine.gameState.moveHistory.length')) === 0);
      await p.eval('window.scrollTo(0, 0)');
      if (!(await p.eval('!!window.gameEngine.gameState.selectedPiece'))) await tap('cell-0-6');
      await tap('cell-0-5');
      t('[触摸] 轻点走子', await p.wait('window.gameEngine.gameState.moveHistory.length === 1'));

      // 手机上看回放：逐手查看不带着页面滚动；滚到底时最后一手看得见，不被控制条挡住
      await p.eval(`(() => { const ge = window.gameEngine;
        while (ge.gameState.moveHistory.length < 30) {
          const gs = ge.gameState, own = gs.board.flat().filter(q => q && q.player === gs.currentPlayer);
          const m = own.flatMap(q => ge.ruleValidator.getValidMoves(q.x, q.y).map(to => [q.x, q.y, to.x, to.y])).find(m => !gs.getPiece(m[2], m[3]));
          ge.requestMove(...m);
        }
        window.replay.importText(window.replay.exportText()); window.scrollTo(0, 0); })()`);
      for (let i = 0; i < 25; i++) await p.eval('document.getElementById("replayNextBtn").click()');
      t('[回放] 逐手查看时页面不跟着滚', (await p.eval('window.scrollY')) === 0);
      await p.eval('document.getElementById("replayLastBtn").click(); window.scrollTo(0, 99999)');
      const seen = await p.eval(`(() => { const row = [...document.querySelectorAll('.replay-move')].pop().getBoundingClientRect();
        const list = document.getElementById('moveHistory').getBoundingClientRect(), bar = document.getElementById('replayBar').getBoundingClientRect();
        return { row: [row.top, row.bottom], list: [list.top, list.bottom], bar: [bar.top, bar.bottom], h: innerHeight,
          ok: row.top >= list.top - 1 && row.bottom <= list.bottom + 1 && row.bottom <= innerHeight && (bar.bottom <= row.top || bar.top >= row.bottom) }; })()`);
      t('[回放] 最后一手看得见，不被控制条挡住', seen.ok, J(seen));
      await p.close();
    }

    // ================= 手机横屏摆棋：「摆好了」不用滚动就看得见，其他按钮滚过去也不被它挡住 =================
    for (const [width, height] of [[844, 390], [667, 375], [1024, 600], [1280, 800]]) {
      const p = await newPage(null, BASE, { viewport: { width, height, deviceScaleFactor: 1, mobile: height < 500 } });
      await p.click('#modeLocalBtn');
      await p.click('#editStartBtn');
      await p.wait('!document.getElementById("editorBar").classList.contains("hidden")');
      const seen = await p.eval(`(() => {
        const side = document.querySelector('.side--left'), hit = id => { const e = document.getElementById(id), b = e.getBoundingClientRect(), at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return !!at && e.contains(at); };
        side.scrollTop = 0;
        const top = hit('editorDoneBtn') && hit('editorCancelBtn');
        side.scrollTop = 1e4;
        const bottom = hit('editorDoneBtn') && hit('editorFirst') && hit('editorFillBtn') && hit('editorClearBtn');
        return { top, bottom, room: side.scrollHeight - side.clientHeight }; })()`);
      t(`[摆棋/${width}×${height}] 「摆好了」一直看得见，也不挡别的按钮`, seen.top && seen.bottom, J(seen));
      await p.close();
    }

    // ================= 自己摆棋：点选、拖动、开局对电脑、刷新续局、从回放接着下 =================
    for (const [name, viewport] of [['电脑', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }], ['手机', { width: 360, height: 640, deviceScaleFactor: 1, mobile: true }]]) {
      const p = await newPage(null, BASE, { viewport });
      const place = async (color, kind, x, y) => { await p.click(`#editorColors [data-player="${color}"]`); await p.click(`#editorBox [data-kind="${kind}"]`); await p.click(`#cell-${x}-${y}`); };
      const count = 'window.gameInterface.editor.state.pieceList().length';
      await p.click('#modeLocalBtn');
      await p.click('#editStartBtn');
      t(`[摆棋/${name}] 进来后焦点在棋盘上`, await p.wait('document.activeElement.classList.contains("chess-cell")'));
      t(`[摆棋/${name}] 从标准开局开始改`, await p.wait(`${count} === 40 && !document.getElementById("editorBar").classList.contains("hidden")`));
      await p.click('#editorClearBtn');
      t(`[摆棋/${name}] 没摆好时不能完成`, await p.eval('document.getElementById("editorDoneBtn").disabled && /至少要摆两方/.test(document.getElementById("editorHint").textContent)'));
      await place(0, 0, 0, 9);
      await place(3, 0, 0, 0);
      const rook = await p.eval('StartPosition.kinds(0).findIndex(k => k.type === "rook")');
      await place(0, rook, 4, 5);
      t(`[摆棋/${name}] 摆了三枚`, (await p.eval(count)) === 3 && (await p.eval(PIECES)) === 3);
      if (!viewport.mobile) {   // 按住拖动；拖出棋盘就是拿掉
        const at = s => p.eval(`(() => { const r = document.querySelector(${J(s)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        const drag = async (from, to) => {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', clickCount: 1 }, p.sid);
          for (const k of [.5, 1]) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, button: 'left', buttons: 1 }, p.sid);
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 }, p.sid);
        };
        await drag(await at('#cell-4-5'), await at('#cell-6-6'));
        t('[摆棋/电脑] 拖动换位置', await p.eval('!!window.gameInterface.editor.state.getPiece(6, 6) && !window.gameInterface.editor.state.getPiece(4, 5)'));
        await drag(await at('#cell-6-6'), await at('.topbar__title'));
        t('[摆棋/电脑] 拖出棋盘就是拿掉', (await p.eval(count)) === 2);
        await p.click('#editorUndoBtn');
        await p.click('#editorUndoBtn');
        t('[摆棋/电脑] 撤销', await p.eval('window.gameInterface.editor.state.getPiece(4, 5).type === "rook"'));
      }
      if (!viewport.mobile) {   // 全程键盘：焦点不能丢
        const press = async (key, code, text) => { for (const type of [text ? 'keyDown' : 'rawKeyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, text }, p.sid); await sleep(60); };
        const focus = 'document.activeElement.id || document.activeElement.className';
        await p.eval('document.getElementById("cell-4-5").focus()');
        await press('Enter', 13, '\r');
        await p.eval('document.getElementById("editorRemoveBtn").focus()');
        await press('Enter', 13, '\r');
        t('[摆棋/电脑] 键盘拿掉后焦点回到棋盘', (await p.eval(count)) === 2 && (await p.eval(focus)) === 'cell-4-5', await p.eval(focus));
        await press('z', 90);
        await p.eval('document.getElementById("editorUndoBtn").focus()');
        await press('Enter', 13, '\r');
        t('[摆棋/电脑] 读屏念出兵的朝向', await p.eval('(() => { const e = window.gameInterface.editor, s = StartPosition.standard(); e._change(s.pieces, s.cp); const label = document.getElementById("cell-3-9").getAttribute("aria-label"); e.undo(); return label; })()') === '3列9行 红方兵，朝右');
      }
      await p.click('#editorDoneBtn');
      t(`[摆棋/${name}] 回到开局窗口，写明局面`, await p.wait('/红方 2 子、黑方 1 子，红方先走/.test(document.getElementById("startSummary").textContent) && document.querySelector("#localBots [data-color=\\"1\\"]").disabled'));
      await p.eval('document.querySelector("#localBots [data-color=\\"3\\"]").value = "easy"');
      await p.click('#startLocalBtn');
      await p.move(4, 5, 4, 4);
      t(`[摆棋/${name}] 电脑接着走`, await p.wait('window.gameEngine.gameState.moveHistory.length === 2 && window.gameEngine.gameState.currentPlayer === 0'));
      await p.reload();
      await p.wait('!document.getElementById("confirmModal").classList.contains("hidden")');
      await p.click('#confirmModalOk');
      t(`[摆棋/${name}] 刷新后续上这一局`, await p.wait('window.gameEngine.gameState.moveHistory.length === 2 && window.gameEngine.gameState.start.pieces.length === 3 && window.gameEngine.gameState.outOfPlay.length === 2'));
      await p.eval('window.replay.importText(window.replay.exportText()); window.replay.goto(1)');
      await p.click('#replayPlayBtn');
      t(`[摆棋/${name}] 从回放的第 1 手接着下`, await p.wait('/黑方先走/.test(document.getElementById("startSummary").textContent) && !document.getElementById("setupModal").classList.contains("hidden")'));
      await p.click('#resetStartBtn');
      await p.eval('document.querySelectorAll("#localBots select").forEach(s => { s.value = ""; })');
      await p.click('#startLocalBtn');
      await p.wait('!document.getElementById("confirmModal").classList.contains("hidden")');
      await p.click('#confirmModalOk');
      t(`[摆棋/${name}] 恢复标准开局`, await p.wait(`${STATE_PIECES} === 40 && window.gameEngine.gameState.start === null && window.gameEngine.gameState.currentPlayer === 0`));
      // 下着的时候又摆了一个局面但没开：「再来一局」仍按刚下完的这局开
      await p.move(0, 6, 0, 5);
      await p.eval('window.gameInterface.useStart({ pieces: StartPosition.standard().pieces.slice(1), cp: 0 }); window.gameInterface.closeSetup(); window.gameEngine.perform({ type: "resign", colors: [2] })');
      await p.wait('!document.getElementById("resultModal").classList.contains("hidden")');
      await p.click('#resultAgainBtn');
      t(`[摆棋/${name}] 再来一局沿用刚下完的局面`, await p.wait(`window.gameEngine.gameState.gamePhase === "playing" && window.gameEngine.gameState.moveHistory.length === 0 && ${STATE_PIECES} === 40`), await p.eval(STATE_PIECES));
      t(`[摆棋/${name}] 无页面报错`, p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
      await p.close();
    }

    // ================= 布局：各尺寸不横向溢出，横屏一屏放下；长昵称不撑破界面 =================
    {
      const p = await newPage();
      await startLocal(p);
      await p.eval(`(() => { const s = window.onlineSession, long = '一个很长很长很长的昵称';
        s.seatList = () => [0, 1, 2, 3].map(c => ({ key: 'k' + c, name: long, colors: [c], online: true })); s.active = true;
        window.gameInterface.updateOnlinePanel(); s.view.unread = 12; s.view._updateChatButton(); window.gameEngine.updateUI(); })()`);
      const layout = () => p.eval(`(() => { const box = s => document.querySelector(s).getBoundingClientRect(), board = box('#chessBoard'), d = document.documentElement;
        const bad = [];
        if (d.scrollWidth > innerWidth) bad.push('横向溢出');
        if (board.width < 200 || Math.abs(board.width - board.height) > 1) bad.push('棋盘 ' + board.width + 'x' + board.height);
        if (innerWidth > innerHeight && (d.scrollHeight > innerHeight || box('#surrenderBtn').bottom > innerHeight || box('#seat2').bottom > innerHeight)) bad.push('横屏放不下');
        const shown = s => [...document.querySelectorAll(s)].filter(n => n.getClientRects().length).map(n => n.getBoundingClientRect());
        if (shown('.topbar__status > *').some(a => shown('.topbar__tools > *').some(b => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1))) bad.push('顶栏重叠');
        for (const n of document.querySelectorAll('.seat, .btn, .ranking li')) { if (!n.getClientRects().length) continue;
          const r = n.getBoundingClientRect(), o = n.parentElement.getBoundingClientRect(); if (n.scrollWidth > n.clientWidth + 1 || r.right > innerWidth || (n.tagName === 'LI' && r.right > o.right + 1)) bad.push(n.id || n.className || n.tagName); }
        return bad.join(); })()`);
      const bad = [];
      for (const [width, height] of [[360, 640], [390, 844], [820, 1180], [667, 375], [844, 390], [1024, 768], [1280, 720], [1920, 1080]]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 900 }, p.sid);
        await sleep(120);
        await p.eval('Object.assign(window.gameEngine.gameState, { winner: "TEAM1", ranking: ["TEAM1", "TEAM2"] }); window.gameEngine.showGameResult()');
        const found = await layout();
        await hideModals(p);
        if (found) bad.push(`${width}x${height}: ${found}`);
      }
      t('[布局] 各尺寸不溢出、不重叠', !bad.length, bad.join(' | '));
      // 开局窗口在矮屏上要滚动，开始按钮始终露着
      await p.eval('Object.assign(window.onlineSession, { active: false }); window.gameInterface._setSetupMode("local"); window.gameInterface.openSetup()');
      const hidden = [];
      for (const [width, height] of [[360, 640], [390, 844], [844, 390], [667, 375], [1280, 720]]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 900 }, p.sid);
        await sleep(100);
        for (const top of [0, 9999]) {
          if (!await p.eval(`(() => { document.querySelector('#setupModal .modal-box').scrollTop = ${top}; const b = document.getElementById('startLocalBtn'), r = b.getBoundingClientRect();
            return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('button') === b; })()`)) hidden.push(`${width}x${height}@${top}`);
        }
      }
      t('[布局] 开始按钮始终可见', !hidden.length, hidden.join());
      await p.close();
    }

    // ================= 联机 =================
    {
      const host = await newPage();
      await host.click('#modeOnlineBtn');
      await host.click('#createRoomBtn');
      t('[联机] 按需加载联机库并建房', await host.wait('window.onlineSession.active && window.onlineSession.roomId'));
      const room = await host.eval('window.onlineSession.roomId');

      const guests = [];
      for (let i = 0; i < 3; i++) {
        // 第一个经邀请链接，第二个经房间号输入框
        let g;
        if (i === 1) {
          g = await newPage();
          await g.click('#modeOnlineBtn');
          await g.eval(`document.getElementById("joinRoomInput").value = ${J(room)}`);
          await g.click('#joinRoomBtn');
        } else g = await newPage(null, `${BASE}?room=${room}`);
        guests.push(g);
        const joined = await host.wait(`window.onlineSession.participants.filter(p => p.id).length === ${i + 2}`);
        const side = p => p.eval(`(s => ({ active: s.active, room: s.roomId, self: s.selfId, host: s.hostId, roster: !!s.roster, issue: s._joinIssue,
          peers: s.room ? Object.keys(s.room.getPeers()) : null, seats: s.participants.map(q => q.id), lib: typeof Trystero, hidden: document.hidden }))(window.onlineSession)`);
        t(`[联机] 玩家${i + 1} 加入`, joined, joined ? '' : J({ host: await side(host), guest: await side(g), errors: [host.errors, g.errors] }));
      }
      const all = [host, ...guests];
      await host.click('#startOnlineBtn');
      for (const g of guests) await g.wait('window.gameEngine.gameState.gamePhase === "playing"');
      t('[联机] 开局后四端一致', await converge(all));
      t('[联机] 非房主可用预备走子', await guests[0].eval('window.gameEngine.boardRenderer._premoveEnabled()'));

      // 绿方预备走子，红方走完后自动执行
      const byColor = {};
      for (const p of all) byColor[await p.eval('window.onlineSession.myColors[0]')] = p;
      await byColor[2].move(9, 6, 9, 5);
      await byColor[0].move(0, 6, 0, 5);
      t('[联机] 预备走子自动执行并同步', await byColor[0].wait('window.gameEngine.gameState.moveHistory.length === 2') && await converge(all));

      // 房主刷新
      await host.reload();
      t('[联机] 房主刷新后仍是房主、局面原样', await host.wait('window.onlineSession.isHost && window.gameEngine.gameState.moveHistory.length === 2') && await converge(all), await host.eval(STATE));
      t('[联机] 玩家认回房主', await guests[0].wait('window.onlineSession.seatList().every(s => s.online)'));

      // 邀请链接带房主指纹；进房后地址栏里的参数被去掉
      t('[联机] 邀请链接带房主指纹', /^\?room=[a-z0-9]{8}&h=[0-9a-f]{24}$/.test(await host.eval('window.onlineSession.inviteQuery()')));
      t('[联机] 进房后地址栏不留邀请参数', (await guests[0].eval('location.search')) === '');

      // 恶意成员：踢人/快照伪造无效
      await byColor[2].eval(`(() => { const s = window.onlineSession; s.actKick.send({}); s.actState.send({ term: 99, seq: 9e15, gameId: s.gameId, startedAt: null, elapsed: 0, game: Object.assign(window.gameEngine.gameState.serialize(), { phase: 'finished' }) }); })()`);
      await sleep(400);
      t('[联机] 成员伪造房主消息无效', (await host.eval('window.gameEngine.gameState.gamePhase')) === 'playing'
        && (await byColor[1].eval('window.onlineSession.active && window.gameEngine.gameState.gamePhase === "playing"')));

      // 聊天内容只当文本
      await byColor[1].eval('window.onlineSession.sendChat(\'<img src=x onerror="window.__pwned=1">\')');
      t('[联机] 未读数有无障碍名称', await host.wait('document.getElementById("chatOpenBtn").getAttribute("aria-label") === "聊天，1 条未读"'));
      t('[联机] 聊天显示为纯文本', await host.wait('document.querySelector("#chatLog .chat-line") && document.querySelector("#chatLog .chat-line").textContent.includes("<img")')
        && !(await host.eval('!!window.__pwned || !!document.querySelector("#chatLog img")')));

      // 房主关页 → 玩家接任（真实时限 20s）
      await host.close();
      const rest = all.slice(1);
      let newHost = null;
      for (let i = 0; i < 300 && !newHost; i++) {
        for (const g of rest) if (await g.eval('window.onlineSession.isHost')) newHost = g;
        await sleep(100);
      }
      t('[联机] 房主离开后有人接任', !!newHost);
      if (newHost) {
        t('[联机] 原房主座位保留为离线', await newHost.wait('window.onlineSession.seatList().filter(s => !s.online).length === 1'));
        const cp = await newHost.eval('window.gameEngine.gameState.currentPlayer');
        const actor = byColor[cp];
        if (actor && rest.includes(actor)) {
          await actor.eval(`(() => { const ge = window.gameEngine, gs = ge.gameState;
            for (let x = 0; x < 10; x++) for (let y = 0; y < 10; y++) { const p = gs.board[x][y];
              if (p && p.player === gs.currentPlayer) { const m = ge.ruleValidator.getValidMoves(x, y).find(m => !gs.getPiece(m.x, m.y)); if (m) { ge.requestMove(x, y, m.x, m.y); return; } } } })()`);
        }
        t('[联机] 接任后走子仍同步', await newHost.wait('window.gameEngine.gameState.moveHistory.length === 3') && await converge(rest));

        // 认输需确认；整局结束后结算框两端都弹
        const resigner = rest.find(g => g !== newHost);
        await resigner.eval('document.querySelectorAll(".modal-overlay").forEach(m => m.classList.add("hidden"))');
        await resigner.click('#surrenderBtn');
        t('[联机] 认输先确认', await resigner.wait('!document.getElementById("confirmModal").classList.contains("hidden")')
          && (await resigner.eval('window.gameEngine.gameState.gamePhase')) === 'playing');
        await resigner.click('#confirmModalOk');
        for (const g of rest) t('[联机] 终局结算框', await g.wait('!document.getElementById("resultModal").classList.contains("hidden")'));

        // 第二局：原房主不在，先问要不要电脑代下
        await newHost.click('#resultAgainBtn');
        t('[再来一局] 有人不在先问', await newHost.wait('!document.getElementById("confirmModal").classList.contains("hidden") && /不在房间里/.test(document.getElementById("confirmModalText").textContent)')
          && (await newHost.eval('window.gameEngine.gameState.gamePhase')) === 'finished');
        const buttons = await newHost.eval(`(() => { const list = [...document.querySelectorAll('#confirmModal .btn')].map(b => b.getBoundingClientRect());
          return { n: list.filter(b => b.width).length, fits: list.every(b => b.left >= 0 && b.right <= innerWidth), text: [...document.querySelectorAll('#confirmModal .btn')].map(b => b.textContent + (b.scrollWidth > b.clientWidth + 1 ? '!' : '')).join() }; })()`);
        t('[再来一局] 三个选择都放得下', buttons.n === 3 && buttons.fits && buttons.text === '再等等,直接开局,电脑代下', J(buttons));
        await newHost.click('#confirmModalOther');
        for (const g of rest) await g.wait('window.gameEngine.gameState.gamePhase === "playing"');
        t('[联机] 第二局历史清空且同步', (await converge(rest)) && (await resigner.eval('window.gameEngine.gameState.moveHistory.length')) === 0
          && !(await resigner.eval('!document.getElementById("resultModal").classList.contains("hidden")')));

        // 结算窗口开着时房主离开：接任者的窗口里要能直接开下一局
        const again = '!document.getElementById("resultModal").classList.contains("hidden") && !document.getElementById("resultAgainBtn").classList.contains("hidden")';
        await resigner.eval('window.onlineSession.requestResign()');
        t('[联机] 结算时只有房主能再开一局', await newHost.wait(again) && await resigner.wait('!document.getElementById("resultModal").classList.contains("hidden")') && !(await resigner.eval(again)));
        await newHost.close();
        const left = rest.filter(g => g !== newHost);
        let ready = false;
        for (let i = 0; i < 300 && !ready; i++) {
          for (const g of left) if (await g.eval(`window.onlineSession.isHost && ${again}`)) ready = true;
          await sleep(100);
        }
        t('[联机] 结算时换了房主，新房主能再开一局', ready);

        // 终局后久无操作断开：结算窗口和房间窗口都能连回，房主与座位不变
        const label = p => p.eval('document.getElementById("resultAgainBtn").getClientRects().length ? document.getElementById("resultAgainBtn").textContent.trim() : ""');
        const hostFlags = async () => (await Promise.all(left.map(g => g.eval('window.onlineSession.isHost')))).join();
        const wasHost = await hostFlags();
        for (const g of left) await g.eval('window.onlineSession._suspend()');
        t('[断开] 各端都提示重新连接', (await Promise.all(left.map(label))).every(s => s === '重新连接'), await label(left[0]));
        await left[0].click('#resultAgainBtn');
        await left[1].eval('document.getElementById("resultModal").classList.add("hidden")');
        await left[1].click('#setupOpenBtn');
        await left[1].click('#onlineRetryBtn');
        const back = await Promise.all(left.map(g => g.wait('window.onlineSession.active && window.onlineSession.seatList().filter(s => s.online).length === 2')));
        t('[断开] 点一下连回，房主不变、局面一致', back.every(Boolean) && (await hostFlags()) === wasHost && await converge(left), `${back} ${wasHost} -> ${await hostFlags()}`);
      }
      for (const p of rest) t('[联机] 无页面报错', p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
    }

    // ================= 电脑：本地人机，以及房主补位 =================
    {
      const moves = 'window.gameEngine.gameState.moveHistory.length';
      const myTurn = 'window.gameEngine.boardRenderer.isMyTurn()';
      const p = await newPage();
      await p.click('#modeLocalBtn');
      await p.click('#botPresetBtn');
      await p.click('#startLocalBtn');
      t('[人机] 玩家卡标出电脑和棋力', (await p.eval('document.getElementById("seat2").textContent')).includes('电脑中级')
        && !(await p.eval('document.getElementById("seat0").textContent')).includes('电脑'));
      t('[人机] 只有队友的卡片标出队友', (await p.eval('[0, 1, 2, 3].filter(c => document.querySelector("#seat" + c + " .seat__team").textContent === "队友").join()')) === '1');
      await p.move(0, 6, 0, 5);
      t('[人机] 三家电脑自动走完，轮回真人', await p.wait(`${moves} === 4 && ${myTurn}`), await p.eval(moves));
      await p.click('#undoBtn');
      await p.click('#confirmModalOk');
      await sleep(1000);
      t('[人机] 悔棋退到自己的上一步', (await p.eval(moves)) === 0 && await p.eval(myTurn));
      await p.move(0, 6, 0, 5);
      await p.reload();
      await p.wait('!document.getElementById("confirmModal").classList.contains("hidden")');
      await p.click('#confirmModalOk');
      t('[人机] 刷新续局后电脑接着走', await p.wait(`${moves} === 4 && ${myTurn}`), await p.eval(moves));
      await p.click('#setupOpenBtn');
      t('[人机] 续局后设置里仍是原来的安排', (await p.eval('JSON.stringify(window.gameInterface.readBots())')) === '{"1":"normal","2":"normal","3":"normal"}');
      const botsShown = () => p.eval('document.getElementById("localBots").getClientRects().length > 0');
      const setMode = v => p.eval(`(() => { const s = document.getElementById("modeSelect"); s.value = ${J(v)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      await setMode('ffa');
      t('[人机] 混战也能选电脑', await botsShown());
      // 正下着的局：开新局要先问，点“接着下”原样保留
      const asking = '!document.getElementById("confirmModal").classList.contains("hidden")';
      await p.click('#startLocalBtn');
      t('[防误触] 开新局先问', await p.wait(asking) && (await p.eval(moves)) === 4);
      await p.click('#confirmModalCancel');
      await sleep(150);
      t('[防误触] 点“接着下”保留原局', (await p.eval(moves)) === 4 && await p.eval('document.getElementById("setupModal").classList.contains("hidden")'));
      await p.click('#setupOpenBtn');
      await p.click('#startLocalBtn');
      await p.wait(asking);
      await p.click('#confirmModalOk');
      await p.wait(`${moves} === 0`);
      await p.move(0, 6, 0, 5);
      t('[人机] 混战里三家电脑自动走完', await p.wait(`${moves} === 4 && ${myTurn}`) && (await p.eval('window.gameEngine.gameState.rules.mode')) === 'ffa', await p.eval(moves));
      t('[标记] 三家刚走的落点都标出来', (await p.eval(`(() => { const want = window.gameEngine.gameState.moveHistory.slice(-3).map(m => 'cell-' + m.to.x + '-' + m.to.y).sort().join();
        return [...document.querySelectorAll('.last-move-to, .recent-move')].map(n => n.id).sort().join() === want; })()`)));

      // 结算写明输赢；直接回放本局；刷新后还能看上一局，开局安排和昵称也还在
      await p.eval('document.getElementById("playerNameInput").value = "小明"; document.getElementById("playerNameInput").dispatchEvent(new Event("change", { bubbles: true }))');
      await p.click('#surrenderBtn');
      await p.click('#confirmModalOk');
      await p.wait('!document.getElementById("resultModal").classList.contains("hidden") || window.gameEngine.gameState.gamePhase === "playing"');
      await p.eval('window.gameEngine.perform({ type: "resign", colors: [1, 2] })');
      t('[结算] 写明我的名次', await p.wait('/你是第 4 名/.test(document.getElementById("resultBody").textContent)'), await p.eval('document.getElementById("resultBody").textContent'));
      await p.click('#resultReplayBtn');
      t('[结算] 直接回放本局', await p.wait('window.replay.active && window.replay.moves.length === window.gameEngine.gameState.moveHistory.length'));
      for (const type of ['rawKeyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, p.sid);
      t('[回放] 方向键翻页', await p.wait('window.replay.index === 1'));
      await p.click('#replayLastBtn');
      t('[回放] 出局的玩家卡标出出局', (await p.eval('document.querySelector("#seat0 .seat__tag").textContent')) === '出局');
      await p.click('#replayFirstBtn');
      await p.click('#replayNextBtn');
      await p.click('#replayAutoBtn');
      t('[回放] 自动播放', await p.wait('window.replay.index === 3', 4000));
      await p.click('#replayExitBtn');
      await p.reload();
      t('[记住] 上次的安排、模式和昵称', await p.wait('JSON.stringify(window.gameInterface.readBots()) === \'{"1":"normal","2":"normal","3":"normal"}\' && document.getElementById("modeSelect").value === "ffa" && document.getElementById("playerNameInput").value === "小明"'));
      await p.eval('window.gameInterface.closeSetup()');
      await p.click('#replayOpenBtn');
      await p.click('#lastGameBtn');
      t('[记录] 刷新后回放上一局', await p.wait('window.replay.active && window.replay.moves.length >= 4'));
      await p.click('#replayExitBtn');
      t('[人机] 无页面报错', p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
      await p.close();

      const host = await newPage();
      await host.click('#modeOnlineBtn');
      await host.click('#createRoomBtn');
      await host.wait('window.onlineSession.active && window.onlineSession.roomId');
      const room = await host.eval('window.onlineSession.roomId');
      // 邀请：手机弹系统分享，关掉分享不算出错；分享不可用时退回复制链接
      t('[邀请] 电脑上是复制链接', (await host.eval('document.getElementById("inviteBtn").textContent.trim()')) === '复制邀请链接');
      const share = await host.eval(`(async () => {
        const view = window.onlineSession.view, shared = [], copied = [], said = [];
        const { showMessage } = Utils; Utils.showMessage = text => said.push(text);
        view._canShare = () => true; view._copyLink = url => copied.push(url);
        let fail = null;
        Object.defineProperty(navigator, 'share', { configurable: true, value: async data => { shared.push(data); if (fail) throw new DOMException('x', fail); } });
        const click = async () => { document.getElementById('inviteBtn').click(); await new Promise(r => setTimeout(r, 20)); };
        await click(); fail = 'AbortError'; await click(); const quiet = copied.length === 0 && said.length === 0; fail = 'NotAllowedError'; await click();
        delete view._canShare; delete view._copyLink; delete navigator.share; Utils.showMessage = showMessage;
        return { url: shared[0].url, n: shared.length, quiet, copied, want: location.origin + location.pathname + window.onlineSession.inviteQuery() };
      })()`);
      t('[邀请] 系统分享带完整链接', share.url === share.want && share.n === 3, J(share));
      t('[邀请] 自己关掉分享不提示；分享失败改为复制', share.quiet && share.copied.join() === share.want, J(share));
      t('[补位] 一个人时不能开始', await host.eval('document.getElementById("startOnlineBtn").disabled'));
      await host.click('#fillBotsBtn');
      t('[补位] 补满后名册列出三个电脑', (await host.eval('[...document.querySelectorAll("#lobbyRoster .roster__name")].map(n => n.textContent).join()')).endsWith('电脑1,电脑2,电脑3')
        && await host.eval('document.getElementById("fillBotsBtn").disabled'));
      await host.click('#startOnlineBtn');
      await host.wait('window.gameEngine.gameState.gamePhase === "playing"');
      await host.move(0, 6, 0, 5);
      t('[补位] 电脑走棋时名册不重建，点「踢出」不会落空', await host.eval(`(() => { const row = document.querySelector('#lobbyRoster .roster__row'); window.gameEngine.updateUI(); window.onlineSession.view.render(); return row.isConnected; })()`));
      t('[补位] 电脑自动走完，轮回房主', await host.wait(`${moves} === 4 && ${myTurn}`), await host.eval(moves));
      const guest = await newPage(null, `${BASE}?room=${room}`);
      t('[补位] 中途进来的人接替电脑', await guest.wait('window.onlineSession.myColors.length === 1 && window.gameEngine.gameState.gamePhase === "playing"')
        && (await host.eval('window.onlineSession.seatList().filter(s => s.bot).length')) === 2 && await converge([host, guest]));
      const color = await guest.eval('window.onlineSession.myColors[0]');
      await host.eval(`(() => { const ge = window.gameEngine, gs = ge.gameState; const q = gs.board.flat().filter(q => q && q.player === 0)
        .find(q => ge.ruleValidator.getValidMoves(q.x, q.y).some(m => !gs.getPiece(m.x, m.y))); const m = ge.ruleValidator.getValidMoves(q.x, q.y).find(m => !gs.getPiece(m.x, m.y)); ge.requestMove(q.x, q.y, m.x, m.y); })()`);
      t('[补位] 朋友坐到房主的队友位置', color === 1, color);
      t('[补位] 走到接替者时等他，不再由电脑走', await guest.wait(myTurn) && (await sleep(1200), await guest.eval('window.gameEngine.gameState.currentPlayer')) === color && await converge([host, guest]));

      // 房主点「离开房间」：对方马上接任，房主的颜色由电脑代下
      await host.click('#setupOpenBtn');
      await host.click('#leaveRoomBtn');
      await host.wait('!document.getElementById("confirmModal").classList.contains("hidden")');
      await host.click('#confirmModalOk');
      t('[离开] 对方马上接任房主', await guest.wait('window.onlineSession.isHost && !window.onlineSession._tentative', 3000));
      t('[离开] 玩家卡标出电脑代下', await guest.wait('document.getElementById("seat0").textContent.includes("电脑代下")'), await guest.eval('document.getElementById("seat0").textContent'));
      await guest.eval('document.querySelectorAll(".modal-overlay").forEach(m => m.classList.add("hidden"))');
      const at = await guest.eval(moves);
      await guest.eval(`(() => { const ge = window.gameEngine, gs = ge.gameState; const q = gs.board.flat().filter(q => q && q.player === gs.currentPlayer)
        .find(q => ge.ruleValidator.getValidMoves(q.x, q.y).some(m => !gs.getPiece(m.x, m.y))); const m = ge.ruleValidator.getValidMoves(q.x, q.y).find(m => !gs.getPiece(m.x, m.y)); ge.requestMove(q.x, q.y, m.x, m.y); })()`);
      t('[离开] 剩下一个人也能接着下', await guest.wait(`${moves} === ${at + 4} && ${myTurn} || window.gameEngine.gameState.gamePhase === "finished"`), await guest.eval(moves));
      for (const q of [host, guest]) { t('[补位] 无页面报错', q.errors.length === 0, q.errors.slice(0, 3).join(' | ')); await q.close(); }
    }

    // ================= 缓存与更新（只有构建产物才启用 Service Worker 缓存） =================
    if (site) {
      const p = await newPage(null, BASE, { serviceWorker: true });
      const version = await p.eval('document.getElementById("appVersion").textContent');
      t('[缓存] 首次打开后装好', await p.wait('navigator.serviceWorker.controller'));
      hits.length = 0;
      await p.reload();
      t('[缓存] 再次打开不重新下载', !hits.some(u => u === '/' || /\.(js|css)$/.test(u) && !u.includes('service-worker')), hits.join(' '));

      const edit = (file, from, to) => {
        const f = path.join(site, file), text = fs.readFileSync(f, 'utf8');
        fs.writeFileSync(f, text.replace(from, to));
      };
      const page = () => integrity(fs.readFileSync(path.join(site, 'index.html')));
      const before = page();
      const check = () => p.eval('navigator.serviceWorker.getRegistration().then(r => r.update()).then(() => 1)');
      edit('index.html', version, 'v99.0.0');
      edit('service-worker.js', /const BUILD = "[^"]+"/, 'const BUILD = "99.0.0-test"');
      await startLocal(p);
      await p.move(0, 6, 0, 5);
      await check();
      await p.wait('navigator.serviceWorker.getRegistration().then(r => !r.installing)');
      t('[更新] 文件与清单对不上时不安装', (await p.eval('document.getElementById("updateBar").classList.contains("hidden") && navigator.serviceWorker.getRegistration().then(r => !r.waiting)')));
      edit('service-worker.js', before, page());
      await check();
      t('[更新] 新版装好后提示', await p.wait('!document.getElementById("updateBar").classList.contains("hidden")'));
      t('[更新] 不打断正在下的棋', (await p.eval('window.gameEngine.gameState.moveHistory.length')) === 1);
      // 设置弹窗开着时，键盘也要够得到浮在上面的提示，但仍不能跑到弹窗后面
      await p.eval('window.gameInterface.openSetup()');
      const focused = [];
      for (let i = 0; i < 16; i++) {
        for (const type of ['rawKeyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, p.sid);
        focused.push(await p.eval('(n => n.closest("#updateBar") ? n.id : n.closest("#setupModal") ? "modal" : "outside " + (n.id || n.tagName))(document.activeElement)'));
      }
      t('[更新] 弹窗打开时 Tab 能到提示按钮且不出圈', ['updateNowBtn', 'updateLaterBtn', 'modal'].every(k => focused.includes(k))
        && !focused.some(k => k.startsWith('outside')), focused.join());
      await p.click('#updateNowBtn');
      t('[更新] 点刷新后换成新版', await p.wait('document.getElementById("appVersion").textContent === "v99.0.0"'));
      t('[更新] 刷新后仍可续局', await p.wait('!document.getElementById("confirmModal").classList.contains("hidden")'));
      t('[更新] 旧缓存已清掉', (await p.eval('caches.keys().then(k => k.join())')) === 'chess-4p-build-99.0.0-test');
      t('[更新] 无页面报错', p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
      await p.close();
    }
  } catch (e) {
    t('运行异常', false, e && e.stack);
  } finally {
    try { if (cdp) cdp.ws.close(); } catch (e) { /* ignore */ }
    try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    server.close();
    server.closeAllConnections();
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* 浏览器可能还在写 */ }
    if (site) fs.rmSync(site, { recursive: true, force: true });
  }

  console.log(`\n真浏览器 E2E: ${pass} 通过, ${fail} 失败`);
  if (fail) { console.log('失败项:'); failures.forEach(f => console.log('  ✗ ' + f)); process.exit(1); }
  console.log('✅ 全部通过');
  process.exit(0);
})();
