/**
 * 联机协议测试：真实 GameEngine + OnlineSession，内存传输 + 虚拟时钟
 * 运行: node test/online.test.js
 */
const S = require('./_sim');
const { client, table, leaveAll, reload, kill, advance, settle, t, run, sig, setup, quietMove, legalMoves, net, store, Protocol } = S;
const { ONLINE_FAILOVER_MS, ONLINE_FAILOVER_STEP_MS, OFFLINE_WAIT_MS, IDLE_DISCONNECT_MS } = S.OnlineSession;

const confirms = [];
Utils.confirmModal = msg => { confirms.push(msg); return Promise.resolve(true); };

const colorsOf = c => JSON.stringify(c.session.myColors);
const synced = clients => clients.every(c => sig(c) === sig(clients[0]));
/** 当前行棋方对应的客户端 */
const mover = clients => clients.find(c => c.session.myColors.includes(clients[0].gs.currentPlayer));
async function play(clients) {
  const who = mover(clients);
  who.engine.requestMove(...quietMove(who));
  await settle();
}

run('联机协议测试', async () => {
  // ===== 建房 / 加入 / 开局 =====
  {
    const { host, guests: [peer], all } = await table(2, { start: false });
    t('房间号 8 位、取自无歧义字符表', /^[a-hj-km-np-z2-9]{8}$/.test(host.session.roomId), host.session.roomId);
    t('房主看到 2 名参与者', host.session.participants.length === 2);
    t('玩家认定房主', peer.session.hostId === host.session.selfId && peer.session.seatList().length === 2);
    t('未填昵称时生成 6 位随机名', /^[a-z0-9]{6}$/.test(host.session.name));

    host.session.settings.mode = 'ffa';
    host.session.startMatch();
    await settle();
    t('混战人数不足拒绝开局', host.session.started === false && host.gs.gamePhase === 'ready');

    host.session.settings.mode = 'team';
    host.session.startMatch();
    await settle();
    t('开局后两端进行中', host.gs.gamePhase === 'playing' && peer.gs.gamePhase === 'playing');
    t('2 人局各控一队', colorsOf(host) === '[0,1]' && colorsOf(peer) === '[2,3]');
    t('两端局面一致（含兵朝向）', synced(all) && peer.gs.getPiece(9, 6).facing === 'up');
    t('客户端有本局开始时间', peer.engine.gameStartTime === host.engine.gameStartTime);

    host.engine.requestMove(0, 6, 0, 5);
    await settle();
    t('房主走子同步', !!peer.gs.getPiece(0, 5) && peer.gs.currentPlayer === 2 && synced(all));
    peer.engine.requestMove(9, 6, 9, 5);
    await settle();
    t('玩家走子经房主生效', host.gs.getPiece(9, 5).player === 2 && host.gs.currentPlayer === 1 && synced(all));
    t('客户端走子历史同步', peer.gs.moveHistory.length === 2);

    // 越权 / 非法
    const before = sig(host);
    peer.session.actIntent.send({ kind: 'move', from: [3, 9], to: [4, 9] }, { target: peer.session.hostId });
    await settle();
    t('替别人走子被拒', sig(host) === before);
    const beforeHostIllegal = sig(host);
    host.engine.requestMove(3, 7, 4, 7);
    await settle();
    t('房主的非法走子被拦', sig(host) === beforeHostIllegal);
    await leaveAll(all);
  }

  // ===== 联机认输：有二次确认；认输整队 =====
  {
    const { host, guests: [peer], all } = await table(2);
    confirms.length = 0;
    peer.engine.surrender();
    await settle();
    t('认输先弹确认', confirms.length === 1 && /认输/.test(confirms[0]), JSON.stringify(confirms));
    t('认输后整队出局并同步', host.gs.gamePhase === 'finished' && host.gs.pieceCounts[2] === 0 && synced(all));
    await advance(2000);
    t('两端各弹一次结算', host.results.length === 1 && peer.results.length === 1, `${host.results.length}/${peer.results.length}`);
    t('终局后房间记录标记为已结束', JSON.parse(store.get('room_' + host.name)).finished === true);

    // 第二局：历史清空、结算照常
    host.session.startMatch();
    await settle();
    t('第二局两端历史清空', host.gs.moveHistory.length === 0 && peer.gs.moveHistory.length === 0 && synced(all));
    await play(all);
    host.engine.draw(); await settle();
    t('和棋：对方同意后两端终局', host.gs.isDraw && peer.gs.isDraw && synced(all));
    await advance(2000);
    t('第二局两端也弹结算', host.results.length === 2 && peer.results.length === 2, `${host.results.length}/${peer.results.length}`);

    // 终局后不再接受操作
    const final = sig(host);
    peer.session.actIntent.send({ kind: 'undo' }, { target: peer.session.hostId });
    peer.session.actIntent.send({ kind: 'move', from: [9, 6], to: [9, 5] }, { target: peer.session.hostId });
    await settle();
    t('终局后悔棋/走子被忽略', sig(host) === final);
    await leaveAll(all);
  }

  // ===== 吃将：出局与结束在两端一致 =====
  {
    const { host, guests: [peer], all } = await table(2);
    const position = [
      ['king', 0, 0, 9], ['rook', 0, 0, 1], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0], ['rook', 3, 4, 3]
    ];
    setup(host.gs, position, 0);
    host.session._sendState();
    await settle();
    host.engine.requestMove(0, 1, 0, 0);
    await settle();
    t('吃将后两端终局一致', host.gs.gamePhase === 'finished' && synced(all) && peer.gs.pieceCounts[3] === 0);
    await leaveAll(all);
  }

  // ===== 预备走子：非房主可用；对局已结束则不执行 =====
  {
    const { host, guests, all } = await table(4);
    t('4 人局每一端预备走子都可用', all.every(c => c.engine.boardRenderer._premoveEnabled()));

    const green = guests.find(c => c.session.myColors.includes(2));
    green.engine.boardRenderer.activateCell(9, 6);
    green.engine.boardRenderer.activateCell(9, 5);
    t('非房主记下预备走子', JSON.stringify(green.engine.boardRenderer.premove) === JSON.stringify({ from: [9, 6], to: [9, 5] }));
    host.engine.requestMove(0, 6, 0, 5);
    await settle();
    t('轮到时自动执行', host.gs.moveHistory.length === 2 && !!host.gs.getPiece(9, 5) && synced(all));

    // 黑方吃掉蓝帅结束对局；房主（红）挂着的预备走子不得执行
    setup(host.gs, [
      ['king', 0, 0, 9], ['pawn', 0, 0, 6, 'up'], ['king', 1, 9, 0], ['rook', 3, 8, 0], ['king', 2, 9, 9], ['king', 3, 0, 0]
    ], 3);
    host.session._sendState();
    await settle();
    host.engine.boardRenderer.premove = { from: [0, 6], to: [0, 5] };
    const black = guests.find(c => c.session.myColors.includes(3));
    black.engine.requestMove(8, 0, 9, 0);
    await settle();
    await advance(100);
    t('终局后预备走子不执行', host.gs.gamePhase === 'finished' && !!host.gs.getPiece(0, 6) && !host.gs.getPiece(0, 5) && synced(all));
    await leaveAll(all);
  }

  // ===== 3 人组队 / 3 人混战 =====
  for (const mode of ['team', 'ffa']) {
    const { host, guests: [p1, p2], all } = await table(3, { settings: { mode } });
    t(`3 人${mode}：各控一色、第 4 色移除且不算出局`, colorsOf(host) === '[0]' && colorsOf(p1) === '[1]' && colorsOf(p2) === '[2]'
      && all.every(c => c.gs.pieceCounts[3] === 0 && !c.gs.eliminationOrder.includes(3) && c.gs.gamePhase === 'playing'));
    await leaveAll(all);
  }

  // ===== 房主管理：交换 / 踢人 / 大厅离开 =====
  {
    const { host, guests: [peer], all } = await table(2, { start: false });
    const peerKey = peer.session.key;
    host.session.swapWithHost(peerKey);
    host.session.startMatch();
    await settle();
    t('开局前交换生效', colorsOf(host) === '[2,3]' && colorsOf(peer) === '[0,1]');
    host.session.swapWithHost(peerKey);
    await settle();
    t('对局中禁止交换', colorsOf(host) === '[2,3]');

    host.session.kickParticipant(peerKey);
    await settle();
    t('踢人：名册只剩房主、其颜色淘汰', host.session.participants.length === 1 && host.gs.pieceCounts[0] === 0 && host.gs.pieceCounts[1] === 0);
    t('被踢者离开房间', peer.session.active === false);
    peer.session.join(host.session.roomId);
    await settle();
    t('被踢者重进仍被拒', peer.session.active === false && host.session.participants.length === 1);
    await leaveAll(all);
  }
  {
    const { host, guests: [a, b], all } = await table(3, { start: false });
    await a.session.leave();
    await settle();
    t('大厅离开即释放座位', host.session.participants.length === 2);
    host.session.startMatch();
    await settle();
    t('开局只分给在场者', colorsOf(host) === '[0,1]' && colorsOf(b) === '[2,3]');
    await leaveAll(all);
  }

  // ===== 离开后立刻重进同一房间 =====
  {
    const { host, guests: [peer], all } = await table(2);
    peer.session.retryConnect();
    await settle();
    t('重试连接后仍在座且局面同步', peer.session.active && colorsOf(peer) === '[2,3]' && synced(all));
    await leaveAll(all);
  }

  // ===== 身份：token 不外泄，重复身份不抢座 =====
  {
    const { host, guests, all } = await table(3);
    const secrets = all.map(c => c.session.token);
    const leaked = net.log.filter(m => secrets.some(key => JSON.stringify(m.data).includes(key)));
    t('身份私钥从不上网', leaked.length === 0, JSON.stringify(leaked.map(m => m.name)));

    // 同一身份开第二个标签页：旧的在线时不抢座，旧页关闭后接管
    const original = guests[0];
    const seatKey = original.session.key;
    const twin = client('twin');
    store.set('token_twin', original.session.token);
    twin.session.join(host.session.roomId);
    await settle();
    t('重复身份不抢座', host.session._byKey(seatKey).id === original.session.selfId);
    kill(original);
    await settle();
    t('旧页关闭后新页接管', host.session._byKey(seatKey).id === twin.session.selfId && colorsOf(twin) === '[1]');
    await leaveAll([...all, twin]);
  }

  // ===== 离线满时限由电脑代下：按当前离线者计时，回来归还座位 =====
  {
    const { host, guests: [a, b], all } = await table(3);
    await play(all);                     // 红走完，轮到绿(2)
    kill(b);                             // 绿离线
    await settle();
    t('非房主看到离线', a.session.isColorOffline(2) === true);
    await advance(OFFLINE_WAIT_MS - 1000);
    t('未到时限不代下', host.gs.currentPlayer === 2 && !host.engine.botLevel(2));
    await advance(2000);
    t('到点由电脑代下', host.gs.currentPlayer === 1 && host.gs.getLastMove().player === 2 && sig(a) === sig(host));

    // 第二位离线者从头计时
    kill(a);                             // 蓝(1) 正在行棋时离线
    await settle();
    await advance(OFFLINE_WAIT_MS - 2000);
    t('新的离线者重新计时', host.gs.currentPlayer === 1, host.gs.currentPlayer);
    await advance(3000);
    t('其到点也代下', host.gs.currentPlayer === 0);
    const back = client(b.name);
    back.session.join(host.session.roomId);
    await settle(20);
    t('回来后归还座位', back.session.myColors.join() === '2' && !host.engine.botLevel(2) && !!host.engine.botLevel(1) && sig(back) === sig(host));
    await leaveAll([...all, back]);
  }

  // ===== 房主刷新：出局/悔棋等结果不回滚 =====
  {
    const { host, guests: [a, b], all } = await table(3, { settings: { mode: 'ffa' } });
    await play(all);
    host.session.requestUndo();
    await settle();
    await play(all);
    b.session.requestResign();           // 绿认输
    await settle();
    const before = sig(host);
    const name = host.session.name;
    const back = reload(host);
    await settle(20);
    t('房主刷新后仍是房主且局面原样', back.session.isHost && sig(back) === before, sig(back) === before);
    t('房主刷新后保留颜色与昵称', colorsOf(back) === '[0]' && back.session.name === name);
    t('在场玩家认回原房主', a.session.hostId === back.session.selfId && b.session.hostId === back.session.selfId);
    t('认输方没有复活', back.gs.pieceCounts[2] === 0 && a.gs.pieceCounts[2] === 0);
    await play([back, a]);
    t('刷新后可继续走子并同步', sig(a) === sig(back) && back.gs.moveHistory.length === 2);
    await leaveAll([back, a, b]);
  }

  // ===== 终局后刷新：短时间内回到原房间，过久则不再自动续 =====
  {
    const { host, guests: [peer] } = await table(2);
    peer.session.requestResign();
    await settle();
    const back = reload(host);
    await settle(20);
    t('终局后房主刷新仍是房主，可直接开下一局', back.session.isHost && back.gs.gamePhase === 'finished' && back.session.canStart());
    back.session.startMatch();
    await settle();
    t('下一局两端同步', peer.gs.gamePhase === 'playing' && sig(peer) === sig(back));
    peer.session.requestResign();
    await settle();
    const record = store.get('room_' + back.name);
    kill(back);
    await advance(11 * 60 * 1000);
    store.set('room_' + back.name, record);
    const later = client(back.name);
    t('终局超过十分钟后不再自动续房', later.session.resumeIfAny() === false && !store.has('room_' + back.name));
    await leaveAll([peer, later]);
  }

  // ===== 中途离开的观战者不占座位 =====
  {
    const { host, all } = await table(2);
    const watcher = client('gone-watcher');
    watcher.session.join(host.session.roomId);
    await settle();
    t('观战者入座', host.session.participants.length === 3);
    await watcher.session.leave();
    await settle();
    t('观战者离开即移除', host.session.participants.length === 2);
    await leaveAll(all);
  }

  // ===== 迟到的旧快照不能回滚已接受的走子 =====
  {
    const { host, guests: [blue], all } = await table(2);
    const old = host.session._snapshot();
    for (let i = 0; i < 2; i++) { mover(all).engine.requestMove(...quietMove(mover(all))); await settle(); }
    host.session.actState.send(old);
    await settle();
    t('旧快照被忽略', blue.gs.moveHistory.length === 2 && sig(blue) === sig(host), blue.gs.moveHistory.length);
    await leaveAll(all);
  }

  // ===== 认输确认框开着时换了一局：旧的回答作废 =====
  {
    const { host, guests: [blue], all } = await table(2);
    const original = Utils.confirmModal;
    let reply;
    Utils.confirmModal = () => new Promise(r => { reply = r; });
    blue.engine.surrender();
    host.session.requestResign();
    await settle();
    host.session.startMatch();
    await settle();
    reply(true);
    await settle();
    Utils.confirmModal = original;
    t('上一局的认输不作用到新局', host.gs.gamePhase === 'playing' && host.gs.eliminationOrder.length === 0, host.gs.gamePhase);
    await leaveAll(all);
  }

  // ===== 恢复过一次之后新建房间，不受旧状态影响 =====
  {
    const c = client('again');
    c.session.create();
    await settle();
    const back = reload(c);
    await settle();
    await back.session.leave();
    back.session.settings.mode = 'ffa';
    back.session.create();
    await settle();
    t('恢复→离开→新建：沿用所选规则', back.session.settings.mode === 'ffa' && back.session.started === false);
    await leaveAll([back]);
  }

  // ===== 邀请链接优先于旧房间记录 =====
  {
    const c = client('link');
    c.session.create();
    await settle();
    const old = c.session.roomId;
    kill(c);
    store.set('room_link', JSON.stringify({ roomId: old, isHost: true, token: 'x', savedAt: Date.now() }));
    global.location = { search: '?room=friend23', origin: 'https://x', pathname: '/' };
    global.history = { replaceState: (state, title, url) => { global.location.search = ''; global.location.pathname = url; } };
    const next = client('link');
    const resumed = next.session.resumeIfAny();
    const joined = !resumed && next.session.autoJoinFromUrl();
    await settle();
    t('链接指向别的房间时按链接加入', resumed === false && joined === true && next.session.roomId === 'friend23' && !next.session.isHost);
    t('进房后地址栏里的邀请参数被去掉', global.location.search === '', global.location.search);
    // 离开后另建房间再刷新：回到自己的房间，不被旧链接带走
    await next.session.leave();
    next.session.create();
    await settle();
    const mine = next.session.roomId;
    const again = reload(next);
    await settle();
    t('刷新后仍回到自己建的房间', again.session.roomId === mine && again.session.isHost);
    delete global.location;
    delete global.history;
    await leaveAll([again]);
  }

  // ===== 点开带新房主的链接：指认立即写进记录（地址栏参数会被去掉） =====
  {
    const c = client('repin');
    store.set('room_repin', JSON.stringify({ roomId: 'abcd2345', isHost: false, savedAt: Date.now(), pin: { hostKey: '1'.repeat(24), seatKeys: [] } }));
    global.location = { search: '?room=abcd2345&h=' + '2'.repeat(24), pathname: '/' };
    global.history = { replaceState() { global.location.search = ''; } };
    c.session.resumeIfAny();
    await settle();
    t('新链接指定的房主立即写入记录', JSON.parse(store.get('room_repin')).pin.hostKey === '2'.repeat(24));
    delete global.location;
    delete global.history;
    await leaveAll([c]);
  }

  // ===== 房主刷新后仍凭身份认回 =====
  {
    const { host, guests: [peer], all } = await table(2);
    const back = reload(host);
    await settle(30);
    t('玩家认回刷新后的房主', peer.session.hostId === back.session.selfId && sig(peer) === sig(back));
    await leaveAll([back, peer]);
  }

  // ===== 混战存档续局后，组队模式的胜利条件仍是默认值 =====
  {
    const solo = client('rules');
    solo.engine.newGame({ mode: 'ffa' });
    solo.engine.loadState(solo.gs.serialize(), Date.now(), 0);
    solo.session.settings.mode = 'team';
    t('混战规则不串进组队', solo.session.settings.victory === Config.DEFAULT_RULES.victory, solo.session.settings.victory);
    await leaveAll([solo]);
  }

  // ===== 预备走子在结算和广播之后才执行 =====
  {
    const { host, all } = await table(4);
    const order = [];
    const original = host.engine.boardRenderer.tryExecutePremove.bind(host.engine.boardRenderer);
    host.engine.boardRenderer.tryExecutePremove = () => { order.push('premove'); original(); };
    host.engine.requestMove(...quietMove(host));
    order.push('returned');
    await settle();
    t('预备走子不在结算流程里同步执行', order[0] === 'returned' && order.includes('premove'), JSON.stringify(order));
    await leaveAll(all);
  }

  // ===== 倒计时不受两端时钟偏差影响：同步的是“已过多久” =====
  {
    const { host, guests: [peer], all } = await table(2);
    await advance(25000);
    const late = client('late');
    late.session.join(host.session.roomId);
    await settle();
    const elapsed = Date.now() - late.engine.turnStartedAt;
    t('中途加入者得到本回合已过时间', elapsed >= 25000 && elapsed < 26000, elapsed);
    t('快照里只传时长不传房主时钟', !('turnStartedAt' in host.session._snapshot()) && host.session._snapshot().elapsed >= 25000);
    t('观战者拿到完整局面与历史', sig(late) === sig(host) && late.session.myColors.length === 0);
    await leaveAll([...all, late]);
  }

  // ===== 丢消息后自动重同步 =====
  {
    const { host, guests: [peer], all } = await table(2);
    let dropped = 0;
    net.drop = m => m.name === 'update' && dropped++ === 0;
    host.engine.requestMove(0, 6, 0, 5);
    await settle();
    t('丢掉一条动作', peer.gs.moveHistory.length === 0);
    host.session.requestUndo();
    await settle();
    host.engine.requestMove(0, 6, 0, 5);
    await settle();
    t('下一条动作触发重同步追平', sig(peer) === sig(host) && peer.gs.moveHistory.length === 1);
    net.drop = null;
    await leaveAll(all);
  }

  // ===== 只剩观战者连着的房主：对手们接任后再连上，不回滚进度 =====
  {
    const { code, host, guests: [a, b], all } = await table(3, { settings: { mode: 'ffa' } });
    for (let i = 0; i < 3; i++) await play(all);
    const watcher = client('cutoff-watcher');
    watcher.session.join(code);
    await settle(20);
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(ONLINE_FAILOVER_MS + 100);
    t('房主与对手断开后由在座玩家接任', a.session.isHost && b.session.hostId === a.session.selfId);
    while (a.gs.moveHistory.length < 6) {
      if (mover([a, b])) await play([a, b]); else await advance(OFFLINE_WAIT_MS + 1000);
    }
    for (const g of [a, b]) net.__heal(host.session.selfId, g.session.selfId);
    await settle(40);
    t('重新连上后保留接任期间的进度', [...all, watcher].every(c => c.gs.moveHistory.length === 6),
      [...all, watcher].map(c => c.gs.moveHistory.length).join());
    t('仍只有一个房主', [...all, watcher].filter(c => c.session.isHost).length === 1);
    await leaveAll([...all, watcher]);
  }

  // ===== 刷新后还没收到局面的玩家不接任，否则空棋盘会覆盖所有人 =====
  {
    const { host, guests, all } = await table(3, { settings: { mode: 'ffa' } });
    for (let i = 0; i < 6; i++) await play(all);
    const next = guests[1];
    let target = null;
    net.drop = m => m.name === 'state' && m.to === target;
    const blank = reload(guests[0]);
    target = blank.session.selfId;
    await settle(20);
    kill(host);
    net.drop = null;
    await advance(ONLINE_FAILOVER_MS + ONLINE_FAILOVER_STEP_MS + 100);
    await settle(20);
    t('由有局面的下一位接任', next.session.isHost && !blank.session.isHost);
    t('进度保留并补给没收到的人', next.gs.moveHistory.length === 6 && sig(blank) === sig(next), next.gs.moveHistory.length);
    await leaveAll([next, blank]);
  }

  // ===== 快照在路上时又走了几手：收到后发现落后，自动再要一份 =====
  {
    const { all } = await table(4);
    await play(all);
    const i = all.findIndex(c => c.session.myColors.includes(3));
    const held = [];
    let target = null;
    net.drop = m => m.name === 'state' && m.to === target && !!held.push(m);
    const late = all[i] = reload(all[i]);
    target = late.session.selfId;
    await settle(20);
    await play(all);
    await play(all);
    net.drop = null;
    for (const m of held) net.entry(target).actions.get('state').onMessage(m.data, { peerId: m.from });
    await settle(20);
    t('被动作超过的快照不会让画面停在旧回合', late.gs.moveHistory.length === 3 && synced(all), late.gs.moveHistory.length);
    await leaveAll(all);
  }

  // ===== 接任→让位→再接任，任期号重复：上一次的动作序号不作数，不会反复要快照 =====
  {
    const { host, guests: [a, b, c], all } = await table(4, { settings: { mode: 'ffa' } });
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(ONLINE_FAILOVER_MS + 100);
    await advance(OFFLINE_WAIT_MS + 1000);
    await play([a, b]);
    t('前提：接任者发过动作', a.session.isHost && a.session.seq >= 2, a.session.seq);
    for (const g of [a, b]) net.__heal(host.session.selfId, g.session.selfId);
    await settle(40);
    t('前提：让回原房主', host.session.isHost && !a.session.isHost && synced(all));
    kill(host);
    await advance(ONLINE_FAILOVER_MS + 100);
    const mark = net.log.length;
    await advance(2000);
    const snapshots = net.log.slice(mark).filter(m => m.name === 'state').length;
    t('再次接任后不反复要快照', a.session.isHost && snapshots < 5 && synced([a, b, c]), snapshots);
    await leaveAll([a, b, c]);
  }

  // ===== 轮到的玩家掉线期间停表，回来后接着走 =====
  {
    const { host, guests, all } = await table(2);
    await play(all);
    await advance(10000);
    kill(guests[0]);
    await advance(70000);
    const back = client(guests[0].name);
    back.session.resumeIfAny();
    await settle(20);
    const used = [host, back].map(c => c.engine.turnElapsed());
    t('掉线的时间不计入本回合', back.session.myColors.includes(back.gs.currentPlayer) && used.every(ms => ms >= 10000 && ms < 11000), used.join());
    await advance(5000);
    t('回来后继续计时', [host, back].every(c => c.engine.turnElapsed() >= 15000));
    await leaveAll([host, back]);
  }

  // ===== 越权：客户端自己会拦，房主也必须拦（对方可能改过代码） =====
  {
    const { code, host, guests, all } = await table(4, { settings: { mode: 'ffa' } });
    const intentTo = async (to, from, data) => { from.session.actIntent.send(data, { target: to.session.selfId }); await settle(); };
    const intent = (from, data) => intentTo(host, from, data);
    let before = sig(host);
    await intent(guests[0], { kind: 'move', from: [0, 6], to: [0, 5] });
    t('轮到别人时替他走子被拒', sig(host) === before);

    await play(all);
    const watcher = client('intent-watcher');
    watcher.session.join(code);
    await settle(20);
    before = sig(host);
    for (const kind of ['undo', 'resign', 'draw-offer']) await intent(watcher, { kind });
    t('观战者的悔棋/认输/求和被拒', watcher.session.myColors.length === 0 && sig(host) === before && !host.session.offer);

    const messages = [];
    const original = Utils.showMessage;
    Utils.showMessage = text => messages.push(text);
    guests[0].session.startMatch();
    Utils.showMessage = original;
    t('非房主开局被拦并说明原因', messages.includes('只有房主能开新局') && sig(host) === before, messages.join());

    // 出局之后：悔棋说明原因，按钮禁用
    const out = all.find(c => c.session.myColors.includes(3));
    out.session.requestResign();
    await settle();
    before = sig(host);
    for (const c of [host, all.find(x => x !== host && x !== out)]) {
      c.statuses.length = 0;
      c.session.requestUndo();
      await settle();
      t('不能悔过出局时说明原因', c.statuses.some(s => /不能悔过出局/.test(s)) && sig(host) === before, c.statuses.join());
    }
    const buttons = { undoBtn: {}, surrenderBtn: {}, drawBtn: {} };
    const lookup = document.getElementById;
    const enabled = c => {
      document.getElementById = id => buttons[id] || null;
      c.engine.updateButtons();
      document.getElementById = lookup;
      return Object.values(buttons).filter(b => !b.disabled).length;
    };
    // 两人同时悔最后一手：后到的那次说明没有棋可悔，而不是“不能悔过出局”
    {
      const pair = await table(2);
      await play(pair.all);
      const guest = pair.guests[0];
      guest.statuses.length = 0;
      await intentTo(pair.host, guest, { kind: 'undo' });
      await intentTo(pair.host, guest, { kind: 'undo' });
      t('没有棋可悔时说明原因', pair.host.gs.moveHistory.length === 0 && guest.statuses.some(s => /没有可悔棋的步数/.test(s)), guest.statuses.join());
      await leaveAll(pair.all);
    }
    t('只有在场玩家能点悔棋/认输/求和', enabled(host) === 3 && enabled(out) === 0 && enabled(watcher) === 0,
      [host, out, watcher].map(enabled).join());
    await leaveAll([...all, watcher]);
  }

  // ===== 终局后久无操作自动断开，点「重新连接」回到原座位 =====
  {
    const IDLE = IDLE_DISCONNECT_MS;
    const { host, guests: [guest], all } = await table(2);
    await play(all);
    await advance(IDLE * 2);
    t('对局进行中不会因久无操作断开', all.every(c => c.session.active));

    guest.session.requestResign();
    await settle();
    await advance(IDLE - 1000);
    guest.session.sendChat('再来一局？');
    guest.session.touch();   // 界面上的点击
    await settle();
    await advance(IDLE - 1000);
    t('有人聊天或点击就重新计时', all.every(c => c.session.active));
    const seats = () => JSON.stringify(host.session.seatList().map(s => [s.key, s.colors, s.online]));
    const before = seats(), board = sig(host);
    await advance(2000);
    t('终局后久无操作：各端都断开，终局局面还在', all.every(c => !c.session.active && c.session.suspended && c.session.inRoom)
      && sig(host) === board && sig(guest) === board);

    guest.session.retryConnect();   // 谁先回来都行
    await settle();
    host.session.retryConnect();
    await settle(20);
    t('重新连接后座位和局面不变', host.session.isHost && !guest.session.isHost && seats() === before && synced(all), seats());
    host.session.startMatch();
    await settle();
    t('连回后可以直接开下一局', all.every(c => c.gs.gamePhase === 'playing' && c.session.myColors.length === 2));
    await advance(IDLE + 1000);
    t('开了新局就不再计时', all.every(c => c.session.active));

    guest.session.requestResign();
    await settle();
    await advance(IDLE + 1000);
    await guest.session.leave();
    t('断开后也能离开房间', !guest.session.inRoom && !store.has('room_' + guest.name) && guest.gs.gamePhase === 'ready');
    await leaveAll(all);
  }

  // ===== 时钟校正：每次进房都重新取，取不到就不沿用旧的偏移 =====
  {
    const c = client('clock');
    const realFetch = global.fetch;
    const offsets = [];
    net.setClockOffset = ms => offsets.push(ms);
    global.fetch = async () => ({ headers: { get: () => new Date(Date.now() + 600000).toUTCString() } });
    c.session.create();
    await settle();
    const hinted = c.session._clockHint();
    global.fetch = async () => { throw new TypeError('offline'); };
    c.session.create();
    await settle();
    global.fetch = realFetch;
    delete net.setClockOffset;
    t('按服务器时间校正', Math.abs(offsets[0] - 600000) <= 1500 && hinted === '', offsets.join());
    t('取不到时间时退回本机时间并提示', offsets.length === 2 && offsets[1] === 0 && /设备时间/.test(c.session._clockHint()), offsets.join());
    await leaveAll([c]);
  }

  // ===== 中继凭据：每次进房取最新的，取不到就沿用上一份 =====
  {
    const c = client('turn');
    const realFetch = global.fetch;
    const relay = name => ({ urls: 'turn:relay.example:443', username: name, credential: 'c' });
    const used = () => net.entry(c.session.selfId).config.rtcConfig.iceServers.filter(s => s.username).map(s => s.username).join();
    net.setClockOffset = () => {};
    const seen = [];
    for (const answer of [async () => [relay('day1')], async () => [relay('day2')], async () => { throw new SyntaxError('404 页面'); }]) {
      global.fetch = async () => ({ headers: { get: () => null }, json: answer });
      c.session.create();
      await settle();
      seen.push(used());
    }
    global.fetch = realFetch;
    delete net.setClockOffset;
    t('每次进房用最新的中继凭据，取不到时沿用上一份', seen.join('|') === 'day1|day2|day2', seen.join('|'));
    t('有中继时识别为已配置 TURN', Config.hasTurnServer());
    Config.turnServers = [];
    await leaveAll([c]);
  }

  // ===== 预备走子：只选了棋子就轮到自己 → 转成普通选中；会送将 → 取消 =====
  {
    const { host, guests, all } = await table(4);
    const green = guests.find(c => c.session.myColors.includes(2));
    const board = green.engine.boardRenderer;
    board.activateCell(9, 6);
    await play(all);
    t('只选了棋子的预备走子转成选中', !board.premove && !!green.gs.selectedPiece && green.gs.selectedPiece.y === 6, JSON.stringify(board.premove));

    setup(host.gs, [
      ['king', 0, 0, 9], ['pawn', 0, 0, 6, 'up'], ['rook', 0, 9, 2], ['king', 1, 8, 0],
      ['rook', 2, 9, 5], ['king', 2, 9, 9], ['king', 3, 0, 0]
    ], 0);
    host.session._sendState();
    await settle();
    const moves = host.gs.moveHistory.length;
    board.activateCell(9, 5);
    board.activateCell(5, 5);
    t('前提：预备走子已记下', !!board.premove && !!board.premove.to);
    host.engine.requestMove(0, 6, 0, 5);
    await settle();
    t('会让自己被将军的预备走子取消', !board.premove && host.gs.moveHistory.length === moves + 1 && !!host.gs.getPiece(9, 5));
    await leaveAll(all);
  }
});
