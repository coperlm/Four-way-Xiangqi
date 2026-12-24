/**
 * 联机与界面里修过的问题，防止再犯。
 * 运行: node test/regress.test.js
 */
const S = require('./_sim');
const { client, table, kill, leaveAll, advance, settle, t, run, setup, net, store } = S;
const { IDLE_DISCONNECT_MS } = S.OnlineSession;

const said = [];
let asked = 0;
Utils.showMessage = text => said.push(text);
Utils.showBanner = () => {};
Utils.confirmModal = () => { asked++; return Promise.resolve(false); };
const LAST = { mode: 'team', victory: 'last_team', friendlyFire: false };
const MIN = 60 * 1000;
const back = async c => { const next = client(c.name); next.session.resumeIfAny(); await settle(20); return next; };
const colors = c => c.session.myColors.join();

run('回归测试', async () => {
  // ===== 对方整队掉线时，不能靠自己人同意就和棋 =====
  {
    const { host, guests: [mate, green, black], all } = await table(4, { settings: LAST });
    kill(green);
    kill(black);
    await settle();
    host.session.requestDraw();
    await settle();
    t('[求和] 对方全掉线：等他们回来', host.gs.gamePhase === 'playing' && !!host.session.offer && mate.gs.gamePhase === 'playing');
    const again = await back(green);
    t('[求和] 对方回来同意后才成立', host.gs.isDraw && again.gs.isDraw);
    await leaveAll([...all, again]);
  }

  // ===== 换过房主后，用原来的邀请链接也进得来 =====
  {
    const { host, guests: [heir, other], code, all } = await table(3);
    const pin = { hostKey: host.session.key, seatKeys: [] };
    host.session.leave();
    await settle();
    t('[旧链接] 前提：已经换了房主', heir.session.isHost);
    const late = client('late-link');
    late.session._open(code, false, { pin });
    await settle(20);
    t('[旧链接] 先拦下并说明', late.session._joinIssue === 'host-mismatch' && !late.session.roster && /仍然加入/.test(late.session.lobbyHint().text), late.session.lobbyHint().text);
    late.session.retryConnect();
    await settle(20);
    t('[旧链接] 点「仍然加入」后进房', !!late.session.roster && late.session.hostKey === heir.session.key && late.session._joinIssue === null);
    await leaveAll([...all, late, other]);
  }

  // ===== 大厅里掉线期间换了房主，回来还认得 =====
  for (const refresh of [true, false]) {
    const { host, guests: [heir, away], all } = await table(3, { start: false });
    const name = refresh ? '刷新页面' : '断线重连';
    const key = away.session.key;
    if (refresh) kill(away);
    else { net.__cut(away.session.selfId, host.session.selfId); net.__cut(away.session.selfId, heir.session.selfId); }
    await settle();
    host.session.leave();
    await settle();
    let returned = away;
    if (refresh) returned = await back(away);
    else { net.__heal(away.session.selfId, heir.session.selfId); await settle(20); }
    t(`[大厅/${name}] 认得接任的房主`, heir.session.isHost && returned.session.hostKey === heir.session.key && heir.session.participants.some(p => p.key === key && p.id),
      `${returned.session.hostKey === heir.session.key} ${returned.session._joinIssue}`);
    await leaveAll([...all, returned]);
  }

  // ===== 局间有人掉线，补电脑不会让别人换队 =====
  {
    const { host, guests: [blue, green, black], all } = await table(4);
    const before = [host, green, black].map(colors).join('|');
    host.session.requestResign();
    await settle();
    kill(blue);
    await settle();
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    t('[补位] 各人的颜色不变，电脑坐到缺的位置', [host, green, black].map(colors).join('|') === before && !!host.engine.botLevel(1), [host, green, black].map(colors).join('|'));
    await leaveAll(all);
  }

  // ===== 用时 =====
  {
    const { host, guests: [guest], all } = await table(2);
    await advance(5 * MIN);
    const snapshot = host.session._snapshot(), now = Date.now;
    Date.now = () => now() - 7 * MIN;   // 这台设备的时钟慢了 7 分钟
    guest.session._onState(snapshot);
    t('[用时] 设备时钟不准也对', guest.engine.getGameDuration() === '5分0秒', guest.engine.getGameDuration());
    Date.now = now;
    guest.session._onState(snapshot);
    host.session.requestResign();
    await settle();
    const at = host.engine.getGameDuration();
    await advance(3 * MIN);
    t('[用时] 终局后不再增加', at === '5分0秒' && host.engine.getGameDuration() === at && guest.engine.getGameDuration() === at, `${at} ${guest.engine.getGameDuration()}`);
    await advance(IDLE_DISCONNECT_MS + 30 * MIN);
    t('[用时] 前提：久无操作已断开', !!host.session.suspended);
    host.session.retryConnect();
    guest.session.retryConnect();
    await settle(20);
    t('[用时] 断开再连回也不变', host.engine.getGameDuration() === at && guest.engine.getGameDuration() === at, `${host.engine.getGameDuration()} ${guest.engine.getGameDuration()}`);
    const old = { ...snapshot, gameId: 'fromoldhost', played: undefined };
    guest.session._onState(JSON.parse(JSON.stringify(old)));
    t('[用时] 旧版房主的快照照常能用', guest.gs.gamePhase === 'playing' && guest.engine.gameStartTime === snapshot.startedAt);
    await leaveAll(all);

    // 2.8 及以前的房间记录只有开始时刻
    const { host: h2, all: all2 } = await table(2);
    await advance(6 * MIN);
    h2.session._saveRecord();
    const { played, ...record } = JSON.parse(store.get('room_' + h2.name));
    kill(h2);
    await advance(2 * MIN);
    store.set('room_' + h2.name, JSON.stringify({ ...record, startedAt: record.savedAt - played }));
    const resumed = await back(h2);
    t('[用时] 旧版的房间记录也算得对', resumed.gs.gamePhase === 'playing' && resumed.engine.getGameDuration() === '6分0秒', resumed.engine.getGameDuration());
    await leaveAll([...all2, resumed]);

    const solo = client('long-break');
    solo.engine.newGame();
    await advance(4 * MIN);
    solo.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    await advance(10 * 60 * MIN);
    const next = client('long-break');
    next.engine.persistence.restoreGameState(next.engine, next.engine.persistence.loadGameState());
    t('[用时] 隔了十小时再续局，中间不算', next.engine.getGameDuration() === '4分0秒', next.engine.getGameDuration());
  }

  // ===== 一人执两色：走开挡将的车，露出另一家的帅也要提醒 =====
  {
    const { host, guests: [guest], all } = await table(2, { settings: LAST });
    for (const c of [host, guest]) setup(c.gs, [['king', 0, 0, 9], ['king', 1, 9, 0], ['rook', 0, 9, 4], ['king', 2, 8, 9], ['rook', 2, 9, 8], ['king', 3, 0, 0]], 0);
    const move = (x, y) => { asked = 0; host.gs.selectPiece(9, 4); host.engine.boardRenderer.handleMove(x, y); return asked; };
    t('[提醒] 会露出自己另一家的帅：先问', move(5, 4) === 1 && host.gs.moveHistory.length === 0);
    t('[提醒] 不会露出就直接走', move(9, 5) === 0 && host.gs.moveHistory.length === 1);
    await leaveAll(all);
  }

  // ===== 我正选着子时别人认输：可走的位置要跟着变 =====
  {
    const c = client();
    c.engine.newGame(LAST);
    setup(c.gs, [['king', 0, 0, 9], ['rook', 0, 2, 5], ['king', 1, 9, 0], ['king', 2, 9, 9], ['rook', 2, 5, 5], ['king', 3, 0, 0]], 0);
    c.gs.selectPiece(2, 5);
    c.engine.perform({ type: 'resign', colors: [2] });
    const shown = c.gs.possibleMoves.map(m => `${m.x}${m.y}`).sort().join(), real = c.engine.ruleValidator.getValidMoves(2, 5).map(m => `${m.x}${m.y}`).sort().join();
    t('[选子] 可走的位置是最新的', c.gs.selectedPiece && shown === real && shown.includes('85'), shown);
  }

  // ===== 预备走子记下后棋子没了：取消 =====
  {
    const { host, guests, all } = await table(4, { settings: LAST });
    const green = guests[1], board = green.engine.boardRenderer;
    board._handlePremoveClick(9, 6);
    board._handlePremoveClick(9, 5);
    t('[预备走子] 前提：已记下', !!board.premove && !!board.premove.to);
    green.session.requestResign();
    await settle();
    t('[预备走子] 自己出局后取消', board.premove === null && host.gs.gamePhase === 'playing');
    await leaveAll(all);
  }

  // ===== 一人执两色认输：两家都写在同一条提示里 =====
  {
    const c = client();
    c.engine.newGame(LAST);
    said.length = 0;
    c.engine.perform({ type: 'resign', colors: [0, 1] });
    t('[认输] 一条提示写全', said.filter(m => /认输/.test(m)).join() === '红方认输，蓝方认输！', said.join());
  }
});
