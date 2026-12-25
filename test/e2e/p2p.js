/**
 * 真实联机库 + 真实 WebRTC 的端到端测试（全程只用本机）
 * 运行: npm run e2e:p2p
 *
 * 与 run.js 的区别：这里不替换 Trystero，只把它的信令中继指到本机的测试中继、去掉公网 STUN，
 * 从而验证联机协议在真实库的握手/时序下确实可用。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../../server.js');
const { createRelay } = require('./relay.js');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const VENDOR = 'vendor/trystero.nostr.iife.js';
const J = JSON.stringify;
let pass = 0, fail = 0; const failures = [];
const t = (name, cond, extra) => { if (cond) pass++; else { fail++; failures.push(name + (extra !== undefined ? '  -> ' + extra : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

(async () => {
  const app = createServer(process.env.SITE_ROOT && path.resolve(process.env.SITE_ROOT));
  const relay = createRelay();
  const BASE = `http://127.0.0.1:${await listen(app)}/`;
  const relayUrl = `ws://127.0.0.1:${await listen(relay)}`;
  const library = fs.readFileSync(path.join(__dirname, '..', '..', VENDOR), 'utf8')
    + `\n;Trystero = (real => Object.assign({}, real, { selfId: real.selfId, joinRoom: (config, id, callbacks) => real.joinRoom(
        Object.assign({}, config, { relayConfig: { urls: [${J(relayUrl)}] }, rtcConfig: { iceServers: [] } }), id, callbacks) }))(Trystero);`;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chess-p2p-'));
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions',
    '--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: 'ignore' });
  let ws = null;

  try {
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = parseInt(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'), 10) || null; } catch (e) { await sleep(100); }
    }
    if (!port) throw new Error('chromium 未就绪');
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let nextId = 0;
    const pending = new Map();
    const pages = new Map();
    const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
      const id = ++nextId;
      pending.set(id, { res, rej });
      ws.send(J({ id, method, params, sessionId }));
    });
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (p) m.error ? p.rej(new Error(J(m.error))) : p.res(m.result);
        return;
      }
      const page = pages.get(m.sessionId);
      if (!page) return;
      if (m.method === 'Fetch.requestPaused') {
        send('Fetch.fulfillRequest', {
          requestId: m.params.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/javascript; charset=utf-8' }],
          body: Buffer.from(library).toString('base64')
        }, m.sessionId).catch(() => {});
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        page.errors.push((d.exception && d.exception.description) || d.text);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        page.errors.push(m.params.args.map(a => a.value || a.description || '').join(' '));
      }
    };

    /** skewMs：把该页面的设备时钟拨快/拨慢 */
    const newPage = async (url = BASE, skewMs = 0) => {
      const { browserContextId } = await send('Target.createBrowserContext');
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const page = { sid: sessionId, errors: [] };
      pages.set(sessionId, page);
      await send('Runtime.enable', {}, sessionId);
      await send('Page.enable', {}, sessionId);
      if (skewMs) {
        const source = `{ const now = Date.now; Date.now = () => now() + ${skewMs}; }`;
        await send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
      }
      await send('Page.setBypassCSP', { enabled: true }, sessionId);   // 仅为放行本机 ws:// 中继
      await send('Network.enable', {}, sessionId);
      await send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
      await send('Fetch.enable', { patterns: [{ urlPattern: '*' + VENDOR }] }, sessionId);
      await send('Page.navigate', { url }, sessionId);
      page.eval = async expression => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(J(r.exceptionDetails.exception || r.exceptionDetails.text));
        return r.result.value;
      };
      page.wait = async (expr, ms = 30000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          try { if (await page.eval(`!!(${expr})`)) return true; } catch (e) { /* 跳转中 */ }
          await sleep(100);
        }
        return false;
      };
      page.reload = () => send('Page.reload', {}, sessionId);
      page.close = async () => { pages.delete(sessionId); await send('Target.closeTarget', { targetId }); };
      await page.wait('window.onlineSession && window.gameEngine');
      return page;
    };

    const STATE = 'JSON.stringify((s => [s.phase,s.cp,s.turn,s.elim,s.pieces,s.moves])(window.gameEngine.gameState.serialize()))';
    const converge = async list => {
      const t0 = Date.now();
      let states = [];
      while (Date.now() - t0 < 10000) {
        states = await Promise.all(list.map(p => p.eval(STATE)));
        if (states.every(s => s === states[0])) return true;
        await sleep(100);
      }
      return false;
    };
    const moveAs = page => page.eval(`(() => { const ge = window.gameEngine, gs = ge.gameState;
      for (let x = 0; x < 10; x++) for (let y = 0; y < 10; y++) { const p = gs.board[x][y];
        if (p && p.player === gs.currentPlayer && window.onlineSession.myColors.includes(p.player)) {
          const m = ge.ruleValidator.getValidMoves(x, y).find(m => !gs.getPiece(m.x, m.y));
          if (m) { ge.requestMove(x, y, m.x, m.y); return true; } } }
      return false; })()`);
    const moves = 'window.gameEngine.gameState.moveHistory.length';

    const host = await newPage();
    await host.eval('window.onlineSession.create()');
    t('[P2P] 房主建房', await host.wait('window.onlineSession.active && window.onlineSession.roomId'));
    const room = await host.eval('window.onlineSession.roomId');
    const a = await newPage(`${BASE}?room=${room}`, 10 * 60 * 1000);
    const b = await newPage(`${BASE}?room=${room}`, -10 * 60 * 1000);
    t('[P2P] 两名玩家（时钟快/慢 10 分钟）经真实 WebRTC 入座', await host.wait('window.onlineSession.participants.filter(p => p.id).length === 3', 45000),
      await host.eval('JSON.stringify(window.onlineSession.participants.map(p => !!p.id))'));
    // 身份签名绑定连接的 DTLS 证书指纹：取不到时会静默退化，这里用真实 WebRTC 核对
    const prints = async (p, peer) => JSON.parse(await p.eval(
        `JSON.stringify(window.onlineSession._fingerprints(${JSON.stringify(await peer.eval('window.onlineSession.selfId'))}))`));
    const fromHost = await prints(host, a), fromGuest = await prints(a, host);
    t('[P2P] 两端看到的证书指纹互为镜像且非空', fromHost.every(Boolean) && fromHost[0] === fromGuest[1] && fromHost[1] === fromGuest[0],
      JSON.stringify({ fromHost, fromGuest }));
    await host.eval('window.onlineSession.startMatch()');
    t('[P2P] 开局同步到各端', await a.wait('window.gameEngine.gameState.gamePhase === "playing" && window.onlineSession.myColors.length')
      && await b.wait('window.gameEngine.gameState.gamePhase === "playing" && window.onlineSession.myColors.length'));

    const all = [host, a, b];
    const byColor = {};
    for (const p of all) byColor[await p.eval('window.onlineSession.myColors[0]')] = p;
    for (const [i, color] of [0, 2, 1].entries()) {
      await moveAs(byColor[color]);
      for (const p of all) await p.wait(`${moves} === ${i + 1}`, 10000);
    }
    t('[P2P] 三端各走一手后一致', (await host.eval(moves)) === 3 && await converge(all));

    await a.eval('window.onlineSession.retryConnect()');
    t('[P2P] 同一页面退出后立刻重进同一房间', await a.wait('window.onlineSession.roster && window.onlineSession.myColors.length && window.gameEngine.gameState.gamePhase === "playing"', 45000)
      && await host.wait('window.onlineSession.seatList().every(s => s.online)', 45000) && await converge(all));

    await host.reload();
    await sleep(500);
    t('[P2P] 房主刷新后续局、玩家认回', await host.wait(`window.onlineSession && window.onlineSession.isHost && ${moves} === 3 && window.onlineSession.seatList().filter(s => s.online).length === 3`, 45000)
      && await converge(all));
    t('[P2P] 刷新后仍只有一个房主', !(await a.eval('window.onlineSession.isHost')) && !(await b.eval('window.onlineSession.isHost')));

    await host.close();
    const rest = [a, b];
    let newHost = null;
    for (let i = 0; i < 600 && !newHost; i++) {
      for (const p of rest) if (await p.eval('window.onlineSession.isHost')) newHost = p;
      await sleep(100);
    }
    t('[P2P] 房主离开后有人接任', !!newHost);
    if (newHost) {
      const other = rest.find(p => p !== newHost);
      t('[P2P] 另一端认新房主', await other.wait('window.onlineSession.seatList().filter(s => !s.online).length === 1', 20000) && await converge(rest));

      // 主动离开：交接消息要赶在连接断开之前送到
      const before = await other.eval(STATE);
      await newHost.eval('window.onlineSession.leave()');
      t('[P2P] 房主点离开后对方马上接任', await other.wait('window.onlineSession.isHost && !window.onlineSession._tentative', 3000));
      t('[P2P] 局面没有丢，离开的人由电脑代下', (await other.eval('window.gameEngine.gameState.moveHistory.length')) >= JSON.parse(before)[5].length
        && await other.eval('window.onlineSession.seatList().some(s => s.away && s.bot)'));
      await newHost.eval(`window.onlineSession.join(${J(room)})`);
      t('[P2P] 回来后归还座位', await newHost.wait('window.onlineSession.roster && window.onlineSession.myColors.length && window.gameEngine.gameState.gamePhase === "playing"', 45000)
        && await other.eval('window.onlineSession.isHost && !window.onlineSession.seatList().some(s => s.away)') && await converge(rest));
      await newHost.eval('window.onlineSession.leave()');
      t('[P2P] 玩家点离开后马上由电脑代下', await other.wait('window.onlineSession.seatList().some(s => s.away && s.bot)', 3000));
    }
    for (const p of [a, b]) t('[P2P] 无页面报错', p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
    for (const p of [a, b]) await p.close();

    // 房主突然断网：开局前，以及对局中其他人又都刷新
    const takeover = async lobby => {
      const name = lobby ? '开局前房主断网' : '房主断网后其他人都刷新', boss = await newPage();
      await boss.eval('window.onlineSession.create()');
      await boss.wait('window.onlineSession.active && window.onlineSession.roomId');
      const url = BASE + await boss.eval('window.onlineSession.inviteQuery()'), others = [await newPage(url), await newPage(url)];
      await boss.wait('window.onlineSession.participants.filter(p => p.id).length === 3', 45000);
      for (const g of others) await g.wait('window.onlineSession.roster && window.onlineSession.seatList().length === 3');
      if (!lobby) {
        await boss.eval('window.onlineSession.startMatch()');
        for (const g of others) await g.wait('window.onlineSession.myColors.length && window.gameEngine.gameState.gamePhase === "playing"');
        await moveAs(boss);
        for (const g of others) await g.wait(`${moves} === 1`);
      }
      await boss.close();
      if (!lobby) await Promise.all(others.map(g => g.reload()));
      let heir = null;
      for (let i = 0; i < 700 && !heir; i++) {
        for (const g of others) if (await g.eval('!!window.onlineSession && window.onlineSession.isHost && !window.onlineSession._tentative').catch(() => false)) heir = g;
        await sleep(100);
      }
      t(`[P2P] ${name}：有人接任`, !!heir);
      if (!heir) return;
      const other = others.find(g => g !== heir);
      t(`[P2P] ${name}：另一位跟上`, await other.wait(`window.onlineSession.hostId === ${J(await heir.eval('window.onlineSession.selfId'))} && window.onlineSession.seatList().filter(s => s.online).length === 2`));
      if (lobby) {
        await heir.eval('window.onlineSession.startMatch()');
        await other.wait('window.gameEngine.gameState.gamePhase === "playing"');
      }
      t(`[P2P] ${name}：接着下，局面还在`, (await heir.eval(moves)) === (lobby ? 0 : 1) && (await other.eval('window.onlineSession.myColors.length')) > 0 && await converge(others));
      for (const p of others) t(`[P2P] ${name}：无页面报错`, p.errors.length === 0, p.errors.slice(0, 3).join(' | '));
    };
    await Promise.all([takeover(true), takeover(false)]);
  } catch (e) {
    t('运行异常', false, e && e.stack);
  } finally {
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    child.kill('SIGKILL');
    app.close(); app.closeAllConnections();
    relay.close(); relay.closeAllConnections();
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log(`\n真实联机库 P2P E2E: ${pass} 通过, ${fail} 失败`);
  if (fail) { console.log('失败项:'); failures.forEach(f => console.log('  ✗ ' + f)); process.exit(1); }
  console.log('✅ 全部通过');
  process.exit(0);
})();
