/**
 * 联机时序 / 掉线重连 / 接任选举测试（虚拟时钟 + 掉线、断链钩子）
 * 运行: node test/netchaos.test.js      SEED=123 可换一组随机序列
 */
const S = require('./_sim');
const { OnlineSession, client, table, kill, reload, leaveAll, advance, settle, makeRng, sig, invariant, quietMove, legalMoves, t, run, net, store, Protocol } = S;
const { OFFLINE_WAIT_MS: WAIT, ONLINE_FAILOVER_MS: FAILOVER, ONLINE_FAILOVER_STEP_MS: STEP } = OnlineSession;

Utils.confirmModal = () => Promise.resolve(true);

const hostsOf = clients => clients.filter(c => c.session.active && c.session.isHost);
const mover = clients => clients.find(c => c.session.myColors.includes(clients[0].gs.currentPlayer));
async function play(clients) {
  const who = mover(clients);
  if (!who) return false;
  const move = quietMove(who) || legalMoves(who)[0];
  who.engine.requestMove(...move);
  await settle();
  return true;
}
const synced = clients => clients.every(c => sig(c) === sig(clients[0]));

run('联机混沌测试', async () => {
  // ===== 房主失联：首选接任者接任，所有人跟随；原房主的颜色由电脑代下 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green, black] = guests;
    await play(all);                              // 红走完，轮到绿
    kill(host);
    await settle();
    await advance(FAILOVER - 1000);
    t('时限内不接任', hostsOf(guests).length === 0);
    await advance(1000 + 500);
    await settle(20);
    t('恰好一端接任（座位顺序第一位）', hostsOf(guests).length === 1 && blue.session.isHost);
    t('其余端认新房主并同步', green.session.hostId === blue.session.selfId && black.session.hostId === blue.session.selfId && synced(guests));
    t('原房主座位保留为离线', blue.session.participants.length === 4 && blue.session.seatList().some(s => s.colors.includes(0) && !s.online));

    // 走满一圈，轮到无人的红方由电脑代下，不能卡死
    for (let i = 0; i < 3; i++) await play(guests);
    t('轮到原房主的颜色', blue.gs.currentPlayer === 0, blue.gs.currentPlayer);
    await advance(WAIT + 1000);
    t('原房主超时后由电脑代下', blue.gs.currentPlayer === 2 && blue.gs.getLastMove().player === 0 && synced(guests), blue.gs.currentPlayer);
    await leaveAll(guests);
  }

  // ===== 接任者可在本局结束后开下一局 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    kill(host);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    blue.session.requestResign();
    green.session.requestResign();
    await settle(20);
    t('本局结束', blue.gs.gamePhase === 'finished' && green.gs.gamePhase === 'finished');
    t('新房主可开下一局', blue.session.canStart() === true);
    blue.session.startMatch();
    await settle(20);
    t('下一局两端进行中且同步', blue.gs.gamePhase === 'playing' && synced(guests));
    await leaveAll(guests);
  }

  // ===== 首选接任者自己也没动静时，下一位顶上 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green, black] = guests;
    blue.session._becomeHost = () => {};          // 模拟被系统挂起的标签页
    kill(host);
    await settle();
    await advance(FAILOVER + STEP + 500);
    await settle(20);
    t('第二顺位接任', green.session.isHost && black.session.hostId === green.session.selfId);
    await leaveAll(guests);
  }

  // ===== 原房主回来：让位给继任者，始终只有一个房主 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    await play(all);
    const record = store.get('room_' + host.name);
    kill(host);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    t('已由玩家接任', blue.session.isHost);
    await play(guests);
    const progressed = sig(blue);

    store.set('room_' + host.name, record);       // 原房主带着旧记录回来
    const back = client(host.name);
    back.session.resumeIfAny();
    await settle(30);
    const room = [blue, green, back];
    t('房间里只有一个房主', hostsOf(room).length === 1 && blue.session.isHost, hostsOf(room).map(c => c.name).join());
    t('接任后的进度没有被旧房主覆盖', sig(blue) === progressed);
    t('原房主以玩家身份回到原座位并追平', !back.session.isHost && JSON.stringify(back.session.myColors) === '[0]' && sig(back) === progressed);
    await play([blue, green, back]);
    t('之后继续走子三端一致', synced(room));
    await leaveAll(room);
  }

  // ===== 只有某个玩家和房主断链：不得分裂出第二个房主 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    net.__cut(host.session.selfId, blue.session.selfId);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    t('其他玩家继续跟随原房主', green.session.hostId === host.session.selfId);
    t('原房主仍是房主', host.session.isHost === true);
    await advance(10000);
    await settle(20);
    t('无人认账的接任者退回玩家', hostsOf(all).length === 1 && host.session.isHost, hostsOf(all).length);
    await leaveAll(all);
  }

  // ===== 客户端时钟比原房主慢很多：接任后走子不丢 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    await play(all);
    host.session.seq += 1e9;                      // 原房主的序号远大于新房主
    await play(all);
    kill(host);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    await play(guests);
    t('任期内序号从头计、走子照常同步', synced(guests) && green.gs.moveHistory.length === 3, green.gs.moveHistory.length);
    await leaveAll(guests);
  }

  // ===== 观战者不接任 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    const watcher = client('watcher');
    watcher.session.join(host.session.roomId);
    await settle();
    kill(host);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    t('在座玩家接任，观战者不接任', blue.session.isHost && !watcher.session.isHost);
    t('观战者跟随新房主', watcher.session.hostId === blue.session.selfId);
    await leaveAll([blue, green, watcher]);
  }

  // ===== 两人局 + 观战者：客人只与房主断链，看得见观战者也不接任 =====
  {
    const { host, guests, all } = await table(2);
    const [blue] = guests;
    const watcher = client('watcher2');
    watcher.session.join(host.session.roomId);
    await settle();
    net.__cut(host.session.selfId, blue.session.selfId);
    await settle();
    await advance(FAILOVER * 3);
    t('观战者在场不能让单个玩家自立为房主', !blue.session.isHost && host.session.isHost);
    net.__heal(host.session.selfId, blue.session.selfId);
    await settle(20);
    await play(all);
    t('链路恢复后照常对局', synced([host, blue, watcher]) && host.gs.moveHistory.length === 1);
    await leaveAll([host, blue, watcher]);
  }

  // ===== 房主在大厅刷新过：开局后链路抖动不得让进度被覆盖 =====
  {
    const lobby = await table(3, { start: false });
    const host = reload(lobby.host);
    await settle(30);
    host.session.startMatch();
    await settle(20);
    const [blue, green] = lobby.guests;
    const all = [host, blue, green];
    await play(all);
    net.__cut(host.session.selfId, blue.session.selfId);
    await settle();
    await advance(FAILOVER + 1000);
    net.__heal(host.session.selfId, blue.session.selfId);
    await settle(30);
    await advance(10000);
    t('大厅刷新过的房主不会被当作过时', host.session.isHost && hostsOf(all).length === 1, hostsOf(all).map(c => c.name).join());
    t('进度保留且三端一致', synced(all) && host.gs.moveHistory.length === 1, all.map(c => c.gs.moveHistory.length).join());
    await leaveAll(all);
  }

  // ===== 同一身份的第二个标签页不参与接任 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    const twin = client('twin-tab');
    store.set('token_twin-tab', blue.session.token);
    twin.session.join(host.session.roomId);
    await settle();
    kill(host);
    await settle();
    await advance(FAILOVER + STEP * 2);
    await settle(20);
    t('只有一个房主且不是第二个标签页', hostsOf([blue, green, twin]).length === 1 && blue.session.isHost, hostsOf([blue, green, twin]).map(c => c.name).join());
    await leaveAll([blue, green, twin]);
  }

  // ===== 原标签页改名不能冲掉排队的第二个标签页 =====
  {
    const { host, guests } = await table(2, { start: false });
    const [blue] = guests;
    const twin = client('twin-queue');
    store.set('token_twin-queue', blue.session.token);
    twin.session.join(host.session.roomId);
    await settle();
    blue.session.rename('改名');
    await settle();
    await blue.session.leave();
    await settle(20);
    t('排队的标签页接管座位', host.session.participants.length === 2 && host.session.participants[1].id === twin.session.selfId);
    await leaveAll([host, twin]);
  }

  // ===== 一个连接换密钥也只能占一个座位 =====
  {
    const { host, guests } = await table(2, { start: false });
    const [blue] = guests;
    for (let i = 0; i < 6; i++) {
      blue.session.token = Protocol.randomKey();
      blue.session.pub = blue.session._id.publicKey(blue.session.token);
      blue.session._authSent.clear();
      blue.session._sendHello();
      await settle();
    }
    t('换密钥不新增座位', host.session.participants.length === 2, host.session.participants.length);
    await leaveAll([host, blue]);
  }

  // ===== 房主掉线时唯一的另一名玩家刷新：仍能接任 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    await play(all);
    kill(host);
    await settle();
    await advance(5000);
    const again = reload(blue);
    await settle(20);
    await advance(FAILOVER + STEP * 2 + 500);
    await settle(30);
    const room = [again, green];
    t('刷新过的玩家仍被看作在场，有人接任', hostsOf(room).length === 1 && green.session.isHost, hostsOf(room).map(c => c.name).join());
    t('两端局面一致且刷新者认回座位', synced(room) && again.session.myColors.join() === '1', again.session.myColors.join());
    await leaveAll(room);
  }

  // ===== 观战者断线期间房主刷新两次：最终重新加入跟上 =====
  {
    const { host, guests, all } = await table(2);
    const [blue] = guests;
    const watcher = client('stale-watcher');
    watcher.session.join(host.session.roomId);
    await settle();
    await play(all);
    const cut = h => [h, blue].forEach(c => net.__cut(c.session.selfId, watcher.session.selfId));
    cut(host);
    const first = reload(host);
    net.__cut(first.session.selfId, watcher.session.selfId);
    await settle(20);
    const second = reload(first);
    net.__cut(second.session.selfId, watcher.session.selfId);
    await settle(20);
    net.__heal(second.session.selfId, watcher.session.selfId);
    net.__heal(blue.session.selfId, watcher.session.selfId);
    await settle(20);
    await advance(FAILOVER + 500);
    await settle(30);
    t('观战者重新跟上房主', watcher.session.hostId === second.session.selfId && sig(watcher) === sig(second));
    await leaveAll([second, blue, watcher]);
  }

  // ===== 让位目标连不上的玩家：按失联处理，连上后归队 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green] = guests;                 // 第四人一直连着原房主
    const cut = c => net.__cut(host.session.selfId, c.session.selfId);
    const heal = c => net.__heal(host.session.selfId, c.session.selfId);
    [blue, green].forEach(cut);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    t('断开侧选出临时房主', blue.session.isHost && green.session.hostId === blue.session.selfId);
    heal(blue);
    await settle(30);
    t('接任者让位', !blue.session.isHost && blue.session.hostId === host.session.selfId);
    t('连不上原房主的玩家知道自己失联', green.session._hostGone === true);
    heal(green);
    await settle(30);
    t('链路补齐后全部归队', hostsOf(all).length === 1 && synced(all) && host.session.seatList().every(s => s.online));
    await leaveAll(all);
  }

  // ===== 客人反复续房不能抹掉“已终局”标记 =====
  {
    const { host, guests } = await table(2);
    const [blue] = guests;
    blue.session.requestResign();
    await settle();
    kill(host);
    await settle();
    const back = reload(blue);
    await settle();
    t('续房后记录仍标记为已终局', JSON.parse(store.get('room_' + back.name)).finished === true);
    const record = store.get('room_' + back.name);
    kill(back);
    store.set('room_' + back.name, record);
    await advance(11 * 60 * 1000);
    t('超过十分钟不再自动续房', client(back.name).session.resumeIfAny() === false);
  }

  // ===== 房主短暂断链后恢复：玩家重新报到 =====
  {
    const { host, guests, all } = await table(2);
    const [blue] = guests;
    net.__cut(host.session.selfId, blue.session.selfId);
    await settle();
    await advance(3000);
    net.__heal(host.session.selfId, blue.session.selfId);
    await settle(20);
    t('恢复后房主看到其在线', host.session.seatList().every(s => s.online));
    await play(all);
    t('恢复后可继续走子', synced(all) && blue.gs.moveHistory.length === 1);
    await leaveAll(all);
  }

  // ===== 某个玩家自己断网很久：不得自立为房主，恢复后归队，期间的进度不回滚 =====
  for (const size of [2, 4]) {
    const { host, guests, all } = await table(size);
    const victim = guests[guests.length - 1];
    const links = all.filter(c => c !== victim).map(c => [victim.session.selfId, c.session.selfId]);
    links.forEach(([a, b]) => net.__cut(a, b));
    await settle();
    await play(all.filter(c => c !== victim));       // 红方（房主）照常走子
    await advance(WAIT + 5000);
    t(`[${size}人] 断网者没有接任`, !victim.session.isHost && host.session.isHost);
    const progressed = sig(host);
    links.forEach(([a, b]) => net.__heal(a, b));
    await settle(30);
    t(`[${size}人] 恢复后仍只有原房主`, hostsOf(all).length === 1 && host.session.isHost, hostsOf(all).map(c => c.name).join());
    t(`[${size}人] 进度没有回滚，归队者追平`, sig(host) === progressed && synced(all));
    t(`[${size}人] 归队者显示在线`, host.session.seatList().every(s => s.online));
    await leaveAll(all);
  }

  // ===== 网络分区成两半：少数侧接任过，链路恢复后带着跟随者退回原房主 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green, black] = guests;
    const links = [[host, green], [host, black], [blue, green], [blue, black]].map(([a, b]) => [a.session.selfId, b.session.selfId]);
    links.forEach(([a, b]) => net.__cut(a, b));
    await settle();
    await play(all);                                  // 原房主一侧走子
    await advance(FAILOVER + STEP * 3);
    await settle(20);
    t('另一侧选出了临时房主', green.session.isHost && black.session.hostId === green.session.selfId);
    links.forEach(([a, b]) => net.__heal(a, b));
    await settle(30);
    t('恢复后只剩原房主', hostsOf(all).length === 1 && host.session.isHost, hostsOf(all).map(c => c.name).join());
    t('四端追平原房主', synced(all) && host.gs.moveHistory.length === 1, all.map(c => c.gs.moveHistory.length).join());
    await play(all);
    t('之后继续对局', synced(all) && host.gs.moveHistory.length === 2);
    await leaveAll(all);
  }

  // ===== 接任者自己刷新过，原房主再回来：仍然只有一个房主 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    await play(all);
    const record = store.get('room_' + host.name);
    kill(host);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    const taker = reload(blue);
    await settle(30);
    t('接任者刷新后仍是房主', taker.session.isHost && green.session.hostId === taker.session.selfId);
    store.set('room_' + host.name, record);
    const back = client(host.name);
    back.session.resumeIfAny();
    await settle(30);
    const room = [taker, green, back];
    t('原房主返场后仍只有一个房主', hostsOf(room).length === 1 && taker.session.isHost, hostsOf(room).map(c => c.name).join());
    t('三端一致', synced(room));
    await leaveAll(room);
  }

  // ===== 两人局房主离开：独自一人分不清是谁掉线，不自立为房主；房主回来即续上 =====
  {
    const { host, guests, all } = await table(2);
    const [blue] = guests;
    await play(all);
    const record = store.get('room_' + host.name);
    kill(host);
    await settle();
    await advance(FAILOVER * 3);
    t('只剩自己时不接任', !blue.session.isHost);
    store.set('room_' + host.name, record);
    const back = client(host.name);
    back.session.resumeIfAny();
    await settle(30);
    t('房主回来后续局', back.session.isHost && blue.session.hostId === back.session.selfId && sig(blue) === sig(back));
    await leaveAll([blue, back]);
  }

  // ===== 房主刷新后，没回来的当前玩家照常由电脑代下 =====
  {
    const { host, guests, all } = await table(3);
    await play(all);                                  // 轮到绿
    const green = guests.find(c => c.session.myColors.includes(2));
    const other = guests.find(c => c !== green);
    kill(green);
    await settle();
    const back = reload(host);
    await settle(20);
    await advance(WAIT + 1000);
    t('刷新后的房主仍会安排电脑代下', back.gs.currentPlayer === 1 && back.gs.moveHistory.length === 2 && sig(other) === sig(back), back.gs.currentPlayer);
    await leaveAll([back, other]);
  }

  // ===== 换房主后踢人名单仍有效 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green, black] = guests;
    host.session.kickParticipant(black.session.key);
    await settle(20);
    kill(host);
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    black.session.join(blue.session.roomId);
    await settle(20);
    t('被踢者无法经新房主回来', blue.session.isHost && black.session.active === false && !blue.session.participants.some(p => p.key === black.session.key));
    await leaveAll([blue, green]);
  }

  // ===== 房主连续刷新两次（玩家还没来得及确认）仍能认回 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    await play(all);
    const first = reload(host);                   // 还没收到任何回应就又刷新
    const second = reload(first);
    await settle(30);
    t('两次刷新后玩家认回房主', blue.session.hostId === second.session.selfId && green.session.hostId === second.session.selfId);
    await advance(FAILOVER + STEP * 2);
    t('不会有人误接任', hostsOf([second, blue, green]).length === 1 && second.session.isHost);
    await play([second, blue, green]);
    t('可继续对局', synced([second, blue, green]) && second.gs.moveHistory.length === 2);
    await leaveAll([second, blue, green]);
  }

  // ===== 房主所在标签页被系统挂起很久，恢复后让位而不是出现两个房主 =====
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    const links = [[host, blue], [host, green]].map(([a, b]) => [a.session.selfId, b.session.selfId]);
    links.forEach(([a, b]) => net.__cut(a, b));
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    t('玩家侧已接任', blue.session.isHost && green.session.hostId === blue.session.selfId);
    links.forEach(([a, b]) => net.__heal(a, b));
    await settle(30);
    t('恢复连接后旧房主让位', hostsOf(all).length === 1 && blue.session.isHost && !host.session.isHost, hostsOf(all).map(c => c.name).join());
    await play(all);
    t('三端继续同步', synced(all));
    await leaveAll(all);
  }

  // ===== 离线玩家在时限内重连：不会被电脑代下 =====
  {
    const { host, guests, all } = await table(4);
    await play(all);
    const green = guests.find(c => c.session.myColors.includes(2));
    const record = store.get('room_' + green.name);
    kill(green);
    await settle();
    await advance(WAIT - 5000);
    store.set('room_' + green.name, record);
    const back = client(green.name);
    back.session.join(host.session.roomId);
    await settle(20);
    await advance(20000);
    t('按时回来就继续自己下', host.gs.currentPlayer === 2 && !host.engine.botLevel(2) && sig(back) === sig(host));
    await leaveAll([...all, back]);
  }

  // ===== 求和：离线者不否决；过期同意不计入下一轮；出局房主也能和 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green, black] = guests;
    const answers = new Map(guests.map(c => [c, []]));
    for (const c of guests) c.session.view.promptDraw = () => new Promise(r => answers.get(c).push(r));
    host.session.view.promptDraw = () => Promise.resolve(true);

    blue.session.requestDraw();
    await settle(20);
    const stale = answers.get(green).pop();
    await play(all);                              // 走子：提议作废
    stale(true);
    await settle(20);
    blue.session.requestDraw();
    await settle(20);
    answers.get(black).pop()(true);
    await settle(20);
    t('旧弹窗的同意不计入新提议', host.gs.gamePhase === 'playing');
    answers.get(green).pop()(true);
    await settle(20);
    t('全员同意后和棋', host.gs.isDraw && synced(all));
    await leaveAll(all);
  }
  {
    const { host, guests, all } = await table(4, { settings: { mode: 'ffa' } });
    host.session.requestResign();
    await settle(20);
    t('房主已出局', host.gs.eliminationOrder.includes(0));
    guests[0].session.requestDraw();              // 其余三人默认同意
    await settle(30);
    t('房主出局后仍可和棋', host.gs.isDraw && synced(all));
    await leaveAll(all);
  }
  {
    const { host, guests, all } = await table(3);
    const [blue, green] = guests;
    blue.session.view.promptDraw = () => Promise.resolve(false);
    green.session.view.promptDraw = () => new Promise(() => {});
    let answer;
    host.session.view.promptDraw = () => new Promise(r => { answer = r; });
    green.session.requestDraw();
    await settle(20);
    answer(true);                                 // 别人已拒绝后房主才点同意
    await settle(20);
    t('拒绝后迟到的同意被忽略', host.gs.gamePhase === 'playing' && host.session.offer === null);
    await leaveAll(all);
  }
  {
    const { host, guests, all } = await table(2);
    kill(guests[0]);
    await settle();
    host.session.requestDraw();
    await settle();
    t('对手全部离线时不能单方面和棋', host.gs.gamePhase === 'playing');
    await leaveAll(all);
  }

  // ===== 拿着过期凭证的掉线玩家接任（没人认账）：返场房主不能让位、回滚进度 =====
  {
    const { host, guests } = await table(3);
    const [blue, green] = guests;
    const cut = h => net.__cut(h.session.selfId, green.session.selfId);
    cut(host);
    await settle();
    await advance(FAILOVER / 2);
    const first = reload(host); cut(first); await settle(30);
    const second = reload(first); cut(second); await settle(30);
    await play([second, blue]); await play([second, blue]);
    const moves = second.gs.moveHistory.length;
    net.__heal(second.session.selfId, green.session.selfId);
    await settle(30);
    await advance(FAILOVER + STEP + 500);
    await settle(30);
    await advance(10000);
    await settle(30);
    const all = [second, blue, green];
    t('返场房主保住房主身份', hostsOf(all).length === 1 && second.session.isHost, hostsOf(all).map(c => c.name).join());
    t('进度没有回滚', moves > 0 && second.gs.moveHistory.length === moves && synced(all), `${moves} -> ${all.map(c => c.gs.moveHistory.length).join()}`);
    await leaveAll(all);
  }

  // ===== 房主离开时关掉还开着的求和询问框 =====
  {
    const { host, guests } = await table(3);
    const [blue] = guests;
    let closed = 0;
    const original = blue.session.view.closeDrawPrompt.bind(blue.session.view);
    blue.session.view.closeDrawPrompt = () => { closed++; original(); };
    kill(host);
    await settle();
    t('房主离开即关闭求和框', closed > 0);
    await leaveAll(guests);
  }

  // ===== 让位目标与部分玩家不通：之后接任的人在原房主可达时照样让位 =====
  {
    const { host, guests, all } = await table(4);
    const [blue, green, black] = guests;
    const watcher = client('yield-watcher');
    watcher.session.join(host.session.roomId);
    await settle();
    // 房主始终连着一名在座玩家，局面没断过：回来的接任者应让位给他
    [blue, green].forEach(g => net.__cut(host.session.selfId, g.session.selfId));
    await settle();
    await advance(FAILOVER + 500);
    await settle(20);
    t('断开侧选出临时房主', blue.session.isHost && green.session.hostId === blue.session.selfId);
    net.__heal(host.session.selfId, blue.session.selfId);
    await settle(30);
    net.__cut(host.session.selfId, black.session.selfId);
    await advance(FAILOVER + STEP + 500);
    await settle(30);
    t('仍连不上原房主的一侧另选房主', !blue.session.isHost && green.session.isHost, hostsOf(all).map(c => c.name).join());
    [green, black].forEach(g => net.__heal(host.session.selfId, g.session.selfId));
    await settle(30);
    await advance(FAILOVER);
    await settle(30);
    t('链路补齐后只剩原房主', hostsOf(all).length === 1 && host.session.isHost, hostsOf(all).map(c => c.name).join());
    await play(all);
    t('让位链路走完后各端一致', synced([...all, watcher]) && host.gs.moveHistory.length === 1);
    await leaveAll([...all, watcher]);
  }

  // ===== 房主又开一个标签页：旧页让出房间，记录留给新页 =====
  {
    const { host, guests, all } = await table(2);
    const [blue] = guests;
    await play(all);
    const second = client(host.name);
    second.session.resumeIfAny();
    await settle(30);
    t('只有新页面是房主', second.session.isHost && !host.session.active && blue.session.hostId === second.session.selfId);
    await advance(FAILOVER * 2);
    await settle(30);
    await play([second, blue]);
    t('两端继续同步', hostsOf([second, blue]).length === 1 && synced([second, blue]) && second.gs.moveHistory.length === 2);
    t('房间记录仍归新页面', JSON.parse(store.get('room_' + second.name)).isHost === true);
    await leaveAll([second, blue]);
  }

  // ===== 随机 churn：掉线 / 重连 / 时钟推进，局面始终一致 =====
  {
    const seed = Number(process.env.SEED) || 20261224;
    const rng = makeRng(seed);
    const stats = { games: 0, plies: 0, bad: null };
    for (let g = 0; g < 15 && !stats.bad; g++) {
      const { host, guests } = await table(4);
      const live = new Set([host, ...guests]);
      const gone = [];
      const created = [host, ...guests];
      for (let step = 0; step < 80 && host.gs.gamePhase === 'playing'; step++) {
        const r = rng();
        if (r < 0.66) {
          const who = [...live].find(c => c.session.myColors.includes(host.gs.currentPlayer));
          if (who) {
            const moves = legalMoves(who);
            if (moves.length) { who.engine.requestMove(...moves[Math.floor(rng() * moves.length)]); stats.plies++; }
          }
        } else if (r < 0.76 && live.size > 1) {
          const candidates = [...live].filter(c => c !== host);
          const victim = candidates[Math.floor(rng() * candidates.length)];
          live.delete(victim);
          gone.push({ name: victim.name, record: store.get('room_' + victim.name) });
          kill(victim);
        } else if (r < 0.86 && gone.length) {
          const d = gone.splice(Math.floor(rng() * gone.length), 1)[0];
          store.set('room_' + d.name, d.record);
          const back = client(d.name);
          back.session.join(host.session.roomId);
          live.add(back);
          created.push(back);
        } else if (r < 0.92) {
          await advance(WAIT + 100);
        } else {
          await advance(500 + Math.floor(rng() * 3000));
        }
        await settle(10);
        const reference = sig(host);
        for (const c of live) {
          const problem = invariant(c.gs) || (sig(c) !== reference ? '失步' : null);
          if (problem) { stats.bad = `seed=${seed} 第${g}局 step=${step} ${c.name}: ${problem}`; break; }
        }
        if (stats.bad) break;
      }
      stats.games++;
      await leaveAll(created);
    }
    t('随机掉线重连下无失步、无不变量错误', !stats.bad, stats.bad);
    t('确实走了很多手', stats.plies > 100, stats.plies);
    console.log(`(churn ${stats.games} 局 / ${stats.plies} 手)`);
  }
});
