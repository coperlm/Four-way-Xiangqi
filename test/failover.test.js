/**
 * 房主突然断网后的接任：开局前、其他人都刷新过、原房主回来，以及随机断网下始终只有一个房主。
 * 运行: node test/failover.test.js      SEED=123 可换一组随机序列
 */
const S = require('./_sim');
const { client, table, kill, reload, leaveAll, advance, settle, makeRng, sig, invariant, legalMoves, net, store, t, run } = S;
const { ONLINE_FAILOVER_MS: FAILOVER, ONLINE_FAILOVER_STEP_MS: STEP, HOST_WAIT_MS } = S.OnlineSession;

const asked = [];
let answer = true, direct = '';   // direct：询问里“直接开局”按钮的文字，空 = 没有这个按钮
Utils.showMessage = () => {};
Utils.showBanner = () => {};
Utils.confirmModal = (text, ok, no, other = '') => { asked.push(text); direct = other; return Promise.resolve(typeof answer === 'function' ? answer() : answer); };

const hosts = list => list.filter(c => c.session.isHost);
const together = list => hosts(list).length === 1 && list.every(c => c.session.hostId === hosts(list)[0].session.selfId && sig(c) === sig(list[0]));
const crash = c => { const record = store.get('room_' + c.name); kill(c); return () => { store.set('room_' + c.name, record); const next = client(c.name); next.session.resumeIfAny(); return next; }; };
async function play(list, plies = 1) {
  for (let i = 0; i < plies; i++) {
    const who = list.find(c => c.session.myColors.includes(c.gs.currentPlayer));
    if (who) who.engine.requestMove(...legalMoves(who)[0]);
    await settle();
  }
}

run('房主断网接任测试', async () => {
  // ===== 开局前房主断网 =====
  {
    const { host, guests: [a, b], code } = await table(3, { start: false });
    const back = crash(host);
    await settle();
    t('[大厅] 房主掉线后说明在等谁', /房主掉线了.*接任/.test(a.session.lobbyHint().text), a.session.lobbyHint().text);
    await advance(FAILOVER - 1000);
    t('[大厅] 时限内不接任', !hosts([a, b]).length);
    await advance(STEP + 1500);
    t('[大厅] 有人接任，另一位跟上', together([a, b]) && a.session.isHost && !a.session._tentative);
    const late = client('lobby-late');
    late.session.join(code);
    await settle(20);
    t('[大厅] 接任后别人照常能进来', late.session.hostId === a.session.selfId && a.session.seatList().filter(s => s.online).length === 3);
    const again = back();
    await settle(30);
    t('[大厅] 还没开局时房间还给原房主，大家都跟过去', together([again, a, b, late]) && again.session.isHost, hosts([again, a, b, late]).map(c => c.name).join());
    again.session.startMatch();
    await settle();
    t('[大厅] 原房主照常开局', again.session.inProgress() && [a, b, late].every(c => sig(c) === sig(again) && c.session.myColors.length === 1));
    await leaveAll([again, a, b, late]);
  }
  {
    const { host, guests: [a, b] } = await table(3, { start: false });
    const back = crash(host);
    await advance(FAILOVER + STEP);
    a.session.startMatch();
    await play([a, b], 2);
    const before = sig(a);
    const again = back();
    await settle(30);
    t('[大厅] 接任者已经开局：原房主跟过去，不打断对局', together([a, b, again]) && a.session.isHost && sig(a) === before && a.gs.moveHistory.length === 2, hosts([a, b, again]).map(c => c.name).join());
    await leaveAll([a, b, again]);
  }
  {
    // 房主没刷新，只是网断了一阵
    const { host, guests: [a, b], all } = await table(3, { start: false });
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(FAILOVER + STEP);
    a.session.startMatch();
    await play([a, b], 1);
    for (const g of [a, b]) net.__heal(host.session.selfId, g.session.selfId);
    await settle(30);
    t('[大厅] 断网期间别人开了局：恢复后跟过去', together(all) && a.session.isHost && host.gs.moveHistory.length === 1);
    await leaveAll(all);
  }
  {
    const { host, guests: [a, b], all } = await table(3, { start: false });
    b.session._onProgress = b.session._tellProgress = () => {};   // 旧版页面不会说自己还连着房主
    net.__cut(host.session.selfId, a.session.selfId);
    await settle();
    await advance(FAILOVER + 500);
    t('[大厅] 没人认账前不能开局', a.session.isHost && a.session._tentative && !a.session.canStart());
    a.session.startMatch();
    t('[大厅] 没人认账前点开局无效', !a.session.started);
    await advance(10000);
    t('[大厅] 只有自己连不上房主：退回玩家，不分裂', hosts(all).length === 1 && host.session.isHost && b.session.hostId === host.session.selfId);
    await leaveAll(all);
  }
  {
    const { host, guests: [a] } = await table(2, { start: false });
    crash(host);
    await advance(FAILOVER * 4);
    t('[大厅] 只剩自己时不接任', !a.session.isHost && /正在等他回来。/.test(a.session.lobbyHint().text), a.session.lobbyHint().text);
    await leaveAll([a]);
  }
  {
    // 被踢的人冒充接任者
    const { host, guests: [a, b], all } = await table(3, { start: false });
    const key = b.session.key;
    host.session.kickParticipant(key);
    await settle();
    const claim = hostKey => host.session._yieldsTo({ hostKey, started: true, tentative: false, isolated: false, term: 9, seq: 9, rivals: [host.session.key] }, 'x');
    t('[大厅] 不让位给一直认着我的人', !claim(a.session.key));
    host.session._loyal.clear();
    t('[大厅] 前提：失联后让位给来过的人', claim(a.session.key));
    t('[大厅] 不让位给踢出去的人', !claim(key));
    t('[大厅] 不让位给没来过的人', !claim('f'.repeat(24)));
    await leaveAll(all);
  }

  // ===== 对局中房主断网，其他人又都刷新 =====
  for (const size of [3, 4]) {
    const { host, guests, all } = await table(size);
    await play(all, size + 1);
    const before = sig(host), colors = guests.map(g => g.session.myColors.join());
    const back = crash(host);
    await settle();
    let live = guests.map(reload);
    await settle(20);
    await advance(HOST_WAIT_MS - 1000);
    t(`[都刷新/${size}人] 等够时间才接任`, !hosts(live).length);
    await advance(STEP * 3);
    t(`[都刷新/${size}人] 有人接任，局面和座位都还在`, together(live) && sig(live[0]) === before && live.every((c, i) => c.session.myColors.join() === colors[i]),
      `${hosts(live).length} ${live.map(c => c.gs.moveHistory.length)} ${live.map(c => c.session.myColors)}`);
    t(`[都刷新/${size}人] 接任者有人认账`, hosts(live).every(c => !c.session._tentative));
    live = live.map((c, i) => (i === 1 ? reload(c) : c));
    await settle(20);
    t(`[都刷新/${size}人] 之后再刷新照常续上`, together(live));
    await play(live, 1);
    const moves = live[0].gs.moveHistory.length;
    const again = back();
    await settle(30);
    t(`[都刷新/${size}人] 原房主回来跟上新房主，进度不回滚`, together([...live, again]) && !again.session.isHost && again.gs.moveHistory.length === moves && again.session.myColors.join() === '0');
    await leaveAll([...live, again]);
  }
  {
    // 原房主先回来：还是他当房主
    const { host, guests, all } = await table(3);
    await play(all, 4);
    const before = sig(host), back = crash(host);
    const live = guests.map(reload);
    await advance(HOST_WAIT_MS / 2);
    const again = back();
    await advance(HOST_WAIT_MS * 2);
    t('[都刷新] 时限内原房主回来：没人抢着接任', together([again, ...live]) && again.session.isHost && sig(again) === before);
    await leaveAll([again, ...live]);
  }
  {
    // 有一位早就掉线了，手里的局面旧：不能让他先接任
    const { host, guests: [a, b], all } = await table(3);
    await play(all, 1);
    const oldBack = crash(a), left = b.gs.moveHistory.length;
    await settle();
    for (let i = 0; i < 6; i++) {
      await play([host, b], 1);
      await advance(S.OnlineSession.OFFLINE_WAIT_MS + BotDriver.BOT_DELAY_MS * 2);
    }
    const newest = sig(b), moves = b.gs.moveHistory.length;
    crash(host);
    await settle();
    const stale = oldBack(), fresh = reload(b);
    await settle(20);
    await advance(HOST_WAIT_MS + STEP * 2);
    t('[新旧] 局面新的人接任，进度不回滚', together([stale, fresh]) && fresh.session.isHost && fresh.gs.moveHistory.length >= moves && moves > left + 2, `${left} ${moves} -> ${stale.gs.moveHistory.length},${fresh.gs.moveHistory.length} ${newest === sig(fresh)}`);
    await leaveAll([stale, fresh]);
  }
  {
    // 上一局走了很多手后掉线的人，不能凭那一局排到新一局前面
    const { host, guests: [a, b], all } = await table(3);
    await play(all, 9);
    const oldBack = crash(a);
    await settle();
    for (const c of [host, b]) { c.session.requestResign(); await settle(); }
    for (let i = 0; i < 3 && host.gs.gamePhase !== 'finished'; i++) await advance(S.OnlineSession.OFFLINE_WAIT_MS + BotDriver.BOT_DELAY_MS * 2);
    t('[新一局] 前提：第一局下完了', host.gs.gamePhase === 'finished', host.gs.gamePhase);
    host.session.startMatch(true);
    await settle();
    const game = host.session.gameId;
    await play([host, b], 1);
    crash(host);
    await settle();
    const stale = oldBack(), fresh = reload(b);
    await settle(20);
    await advance(HOST_WAIT_MS + STEP * 2);
    t('[新一局] 接着下的是新的一局', together([stale, fresh]) && fresh.session.isHost && fresh.session.gameId === game, `${stale.session.isHost} ${fresh.session.isHost} ${fresh.session.gameId === game}`);
    await leaveAll([stale, fresh]);
  }
  {
    // 换过不认识的房主：等用户确认，不抢着接任
    const { host, guests: [a, b] } = await table(3);
    await play([host, a, b], 1);
    const back = crash(a);
    await settle();
    const c = client('stranger-heir');
    c.session.join(host.session.roomId);
    await settle(20);
    host.session.heir = () => host.session._byKey(c.session.key);
    host.session.leave();
    await settle(20);
    const again = back(), become = again.session._becomeHost;
    let grabs = 0;
    again.session._becomeHost = function (...args) { grabs++; return become.apply(this, args); };
    await settle(20);
    await advance(HOST_WAIT_MS * 3);
    t('[不认识的房主] 不抢着接任', !grabs && again.session._joinIssue === 'host-mismatch' && !again.session.isHost && c.session.isHost && b.session.hostId === c.session.selfId, again.session._joinIssue);
    again.session.retryConnect();
    await settle(20);
    t('[不认识的房主] 点「仍然加入」后回到座位', together([again, b, c]) && again.session.myColors.length === 1);
    await leaveAll([again, b, c]);
  }
  {
    // 终局后久无操作，各端都断开了：重新连接时房主不在也能继续
    const { host, guests, all } = await table(3);
    await play(all, 2);
    host.session.requestResign();
    await settle();
    for (const g of guests) { g.session.requestResign(); await settle(); }
    t('[久无操作] 前提：下完了', host.gs.gamePhase === 'finished');
    await advance(S.OnlineSession.IDLE_DISCONNECT_MS + 1000);
    for (const g of guests) g.session.retryConnect();
    await settle(20);
    await advance(HOST_WAIT_MS + STEP * 2);
    t('[久无操作] 房主没回来也有人接任', together(guests));
    const boss = hosts(guests)[0];
    boss.session.startMatch();
    await settle();
    t('[久无操作] 能开下一局', boss.session.inProgress() && together(guests));
    await leaveAll([host, ...guests]);
  }

  // ===== 两个房主碰面：任何情况下都不会同时让位 =====
  {
    const { host, guests: [a], all } = await table(3);
    const A = host.session, B = a.session, save = [A, B].map(s => ({ ...s }));
    const describe = (s, old) => ({ hostKey: s.key, started: s.started, tentative: s._tentative, isolated: s._isStale(), term: s.term, ...(old ? {} : { seq: s._sharedSeq(), rivals: s._rivals() }) });
    // 3.0 的页面怎么判断
    const oldYields = (s, d, id) => (id === s._previousHostId && d.hostKey === s._previousHostKey && !d.isolated)
      || (s._isStale() && !d.tentative && d.term > s.term && s.participants.some(p => p.key === d.hostKey && p.colors.length));
    let both = null, stuck = null, mixed = null;
    Object.assign(A, { selfId: 'a' });
    Object.assign(B, { selfId: 'b' });
    for (const s of [A, B]) { s.participants = [A, B].map(x => ({ key: x.key, id: null, name: '', colors: [0] })); s._met = new Set([A.key, B.key]); }
    const kinds = [];
    for (const loyal of [false, true]) for (const [tentative, isolated] of [[0, 0], [1, 0], [0, 1]]) for (const started of [true, false]) for (const prev of [false, true]) kinds.push({ loyal, tentative, isolated, started, prev });
    const put = (s, k, term, seq, other, id) => Object.assign(s, { _loyal: new Set(k.loyal ? [other.key] : []), _tentative: !!k.tentative, _isolated: !!k.isolated, _reconnectedAt: null, started: k.started, term, seq, _seqAlone: seq,
      _previousHostKey: k.prev ? other.key : null, _previousHostId: k.prev ? id : null });
    for (const x of kinds) for (const y of kinds) for (const [ta, tb] of [[1, 2], [2, 1], [2, 2]]) for (const [sa, sb] of [[5, 5], [5, 7], [7, 5]]) {
      if (x.loyal && y.loyal) continue;   // 当房主期间不会去认别人，所以不可能互相认过
      put(A, x, ta, sa, B, 'b');
      put(B, y, tb, sb, A, 'a');
      const p = A._yieldsTo(describe(B), 'b'), q = B._yieldsTo(describe(A), 'a'), info = JSON.stringify([x, y, ta, tb, sa, sb]);
      if (p && q) both = both || info;
      if (!p && !q && !x.tentative && !y.tentative) stuck = stuck || info;
      if (!(x.prev && y.prev) && x.started && y.started && A._yieldsTo(describe(B, true), 'b') && oldYields(B, describe(A), 'a')) mixed = mixed || info;
    }
    t('两个房主不会同时让位', !both, both);
    t('都有人认账时总有一方让位', !stuck, stuck);
    t('和 3.0 的房主碰面也不会同时让位', !mixed, mixed);
    [A, B].forEach((s, i) => Object.assign(s, save[i]));
    await leaveAll(all);
  }

  // ===== 冒充房主抢房间：认过我的人怎么谎报都没用，哪怕我曾和大家失联 =====
  for (const lobby of [true, false]) {
    const { host, guests: [first], code } = await table(2, { start: !lobby });
    let rogue = first;
    if (lobby) { kill(first); await settle(); rogue = client('rogue-lobby'); rogue.session.join(code); await settle(20); }   // 来过一位又走了，再来一位
    else rogue = reload(first);
    await settle(20);
    await advance(FAILOVER * 2);
    const s = rogue.session;
    for (const fake of [{ seq: 1e9, term: 99 }, { seq: 1e9, term: 0 }, { seq: undefined, rivals: undefined, term: 99 }]) for (const started of [true, false]) for (const rivals of [[], [host.session.key]]) {
      s.actRoster.send({ ...s.roster, hostKey: s.key, since: Date.now(), started, isolated: false, tentative: false, rivals, ...fake });
      await settle();
    }
    t(`[冒充/${lobby ? '大厅' : '对局'}] 房主不让位`, host.session.isHost && host.session.active);
    await leaveAll([host, first, rogue]);
  }

  // ===== 早就掉线的人凭旧记录接任：真正的进度回来后不回滚 =====
  {
    const { host, guests: [a, b, c], all } = await table(4, { settings: { mode: 'ffa' } });
    await play(all, 1);
    const backs = [crash(a), crash(b)];
    await settle();
    for (let i = 0; i < 6; i++) { await play([host, c], 1); await advance(S.OnlineSession.OFFLINE_WAIT_MS + BotDriver.BOT_DELAY_MS * 3); }
    const before = sig(host), moves = host.gs.moveHistory.length, back = crash(host);
    crash(c);
    await settle();
    const old = backs.map(f => f());
    await advance(HOST_WAIT_MS + STEP * 3);
    t('[旧记录] 前提：掉线的两位凭旧局面接任', hosts(old).length === 1 && old[0].gs.moveHistory.length < moves && moves > 5, `${old.map(x => x.gs.moveHistory.length)} ${moves}`);
    const again = back();
    await settle(30);
    t('[旧记录] 房主回来后以他的进度为准', together([again, ...old]) && again.session.isHost && sig(again) === before, `${again.gs.moveHistory.length} ${moves}`);
    await leaveAll([again, ...old]);
  }
  {
    // 房主断网后自己和电脑下了很多手：不能盖过别人接任后一起下的
    const { host, guests: [a, b], all } = await table(3, { settings: { mode: 'ffa' } });
    await play(all, 3);
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(FAILOVER + STEP);
    for (let i = 0; i < 12; i++) { await play([host], 1); await advance(S.OnlineSession.OFFLINE_WAIT_MS / 2); }
    const alone = host.gs.moveHistory.length, before = sig(a), moves = a.gs.moveHistory.length;
    t('[独自下] 前提：房主独自走得更多', a.session.isHost && alone > moves && moves > 3, `${alone} ${moves}`);
    for (const g of [a, b]) net.__heal(host.session.selfId, g.session.selfId);
    await settle(30);
    t('[独自下] 恢复后跟上大家一起下的那盘', together(all) && a.session.isHost && sig(a) === before, `${hosts(all).map(x => x.name)} ${host.gs.moveHistory.length}`);
    await leaveAll(all);
  }

  // ===== 房主离开时指定的接任者连不上其他人 =====
  {
    const { host, guests: [a, b, c], all } = await table(4, { settings: { mode: 'ffa' } });
    await play(all, 2);
    for (const x of [b, c]) net.__cut(a.session.selfId, x.session.selfId);
    host.session.heir = () => host.session._byKey(a.session.key);
    host.session.leave();
    await settle();
    await advance(FAILOVER + STEP * 2);
    t('[指定接任] 前提：另外两位只好自己选', a.session.isHost && hosts([b, c]).length === 1);
    for (let i = 0; i < 5; i++) { await play([b, c], 1); await advance(S.OnlineSession.OFFLINE_WAIT_MS + BotDriver.BOT_DELAY_MS * 2); }
    const moves = b.gs.moveHistory.length, mine = a.gs.moveHistory.length;
    a.session._seqAlone = a.session.seq = Math.min(a.session.seq, b.session.seq - 1);
    for (const x of [b, c]) net.__heal(a.session.selfId, x.session.selfId);
    await settle(30);
    t('[指定接任] 恢复后留进度新的', together([a, b, c]) && !a.session.isHost && b.gs.moveHistory.length === moves, `${hosts([a, b, c]).map(x => x.name)} ${mine} ${moves}`);
    await leaveAll(all);
  }

  {
    // 指定的接任者连得上所有人，但另外两位早就自己选了房主、又下了几手
    const { host, guests: [a, b, c], all } = await table(4, { settings: { mode: 'ffa' } });
    await play(all, 3);
    for (const x of [b, c]) net.__cut(host.session.selfId, x.session.selfId);
    await advance(FAILOVER + STEP);
    const boss = hosts([b, c])[0];
    await play([b, c], 1);
    await advance(S.OnlineSession.OFFLINE_WAIT_MS + BotDriver.BOT_DELAY_MS * 2);
    await play([b, c], 1);
    const before = sig(b), moves = b.gs.moveHistory.length, mine = a.gs.moveHistory.length;
    t('[指定接任] 前提：另外两位下得更多', !!boss && sig(c) === before && moves > mine, `${moves} ${mine}`);
    host.session.leave();
    await settle(30);
    for (let i = 0; i < 3 && !together([a, b, c]); i++) await advance(FAILOVER);
    t('[指定接任] 接任者跟上他们，不丢棋', together([a, b, c]) && b.gs.moveHistory.length >= moves, `${hosts([a, b, c]).map(x => x.name)} ${moves} -> ${b.gs.moveHistory.length}`);
    await leaveAll(all);
  }

  // ===== 断成两半，两边都有在座的玩家：房主那边一直有人认他，恢复后以他为准，不丢房主 =====
  {
    const { host, guests: [a, b, c], all } = await table(4, { settings: { mode: 'ffa' } });
    await play(all, 2);
    for (const x of [host, a]) for (const y of [b, c]) net.__cut(x.session.selfId, y.session.selfId);
    await advance(FAILOVER + STEP * 2);
    t('[两边都有人] 前提：另一边选出了房主', host.session.isHost && b.session.isHost && !b.session._tentative);
    for (const x of [host, a]) for (const y of [b, c]) net.__heal(x.session.selfId, y.session.selfId);
    await settle(30);
    for (let i = 0; i < 3 && !together(all); i++) await advance(FAILOVER);
    t('[两边都有人] 恢复后合成一个，能接着下', together(all), hosts(all).map(x => x.name).join());
    const n = host.gs.moveHistory.length;
    await play(all, 1);
    t('[两边都有人] 下一手各端同步', together(all) && host.gs.moveHistory.length === n + 1);
    await leaveAll(all);
  }

  // ===== 只有一个人连不上房主：不反复接任，画面不来回跳 =====
  for (const old of [false, true]) {
    const { host, guests: [a, b, c] } = await table(4);
    await play([host, a, b, c], 2);
    if (old) for (const x of [b, c]) { x.session._onProgress = () => {}; x.session._tellProgress = () => {}; }   // 3.0 的页面不懂这个消息
    let grabs = 0, blocked = true;
    const become = a.session._becomeHost, join = net.joinRoom;
    a.session._becomeHost = function (...args) { grabs++; return become.apply(this, args); };
    net.joinRoom = (...args) => { const room = join(...args); if (blocked) net.__cut(room.selfId, host.session.selfId); return room; };
    net.__cut(a.session.selfId, host.session.selfId);
    await advance(6 * 60 * 1000);
    t(`[只有我连不上${old ? '/旧版' : ''}] 不反复接任`, grabs <= (old ? 1 : 0) && host.session.isHost && !a.session.isHost, grabs);
    t(`[只有我连不上${old ? '/旧版' : ''}] 说明是自己连不上`, /找不到房主|未找到房主/.test(a.session.lobbyHint().text), a.session.lobbyHint().text);
    blocked = false;
    a.session.retryConnect();
    await settle(20);
    net.joinRoom = join;
    t(`[只有我连不上${old ? '/旧版' : ''}] 能连上后回到座位`, together([host, a, b, c]) && a.session.myColors.length === 1);
    await leaveAll([host, a, b, c]);
  }

  // ===== 3.0 的房主：开局前不接他的任，也不拿他的局面序号去比 =====
  {
    const { host, guests: [a, b], all } = await table(3, { start: false });
    const { send } = host.session.actRoster;
    host.session.actRoster.send = ({ seq, rivals, ...d }, to) => send(d, to);
    host.session._sendRoster();
    await settle();
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(FAILOVER * 3);
    t('[3.0 房主] 开局前断网：等他回来', !hosts([a, b]).length && /正在等他回来。/.test(a.session.lobbyHint().text), a.session.lobbyHint().text);
    for (const g of [a, b]) net.__heal(host.session.selfId, g.session.selfId);
    await settle(20);
    host.session.startMatch();
    await play(all, 2);
    t('[3.0 房主] 恢复后照常开局', together(all) && host.gs.moveHistory.length === 2);
    t('[3.0 房主] 玩家记录里不存局面', !JSON.parse(store.get('room_' + a.name)).roster);
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(FAILOVER + STEP);
    t('[3.0 房主] 对局中断网照常接任', a.session.isHost && together([a, b]));
    await leaveAll(all);
  }

  // ===== 踢掉原房主后，他再自称房主也不理 =====
  {
    const { host, guests: [a, b], all } = await table(3);
    await play(all, 2);
    crash(host);
    await advance(FAILOVER + STEP);
    const s = a.session, key = s._previousHostKey;
    const claim = () => s._yieldsTo({ hostKey: key, started: true, tentative: false, isolated: false, term: 1, seq: 1e9, rivals: [s.key] }, 'x');
    t('[踢原房主] 前提：踢之前会让', s.isHost && !!key && claim());
    s.kickParticipant(key);
    t('[踢原房主] 踢掉后不让位', !claim());
    await leaveAll([a, b]);
  }

  // ===== 消息交错时双方都让了位：不会变成没有房主 =====
  {
    const { host, guests: [a, b], all } = await table(3);
    await play(all, 2);
    for (const g of [a, b]) net.__cut(host.session.selfId, g.session.selfId);
    await advance(FAILOVER + STEP);
    t('[都让位] 前提：两个房主', host.session.isHost && a.session.isHost);
    for (const c of [host, a]) { c.session._yieldsTo = () => true; }
    for (const g of [a, b]) net.__heal(host.session.selfId, g.session.selfId);
    await settle(2);
    for (const c of [host, a]) delete c.session._yieldsTo;
    await settle(30);
    await advance(FAILOVER * 2);
    await play(all, 2);
    t('[都让位] 进度序号接着数', hosts(all).length === 1 && hosts(all)[0].session.seq >= 4, hosts(all).map(x => x.session.seq).join());
    t('[都让位] 其中一位接着当，照常能下', together(all) && host.gs.moveHistory.length === 4, `${hosts(all).map(x => x.name)} ${all.map(c => c.gs.moveHistory.length)}`);
    await leaveAll(all);
  }

  // ===== 原房主断网后，剩下的人又断成两半、各有房主：恢复后合成一个，留进度新的 =====
  {
    const { host, guests: [a, b, c], all } = await table(4, { settings: { mode: 'ffa' } });
    await play(all, 4);
    const back = crash(host);
    for (const x of [b, c]) net.__cut(a.session.selfId, x.session.selfId);
    await advance(FAILOVER + STEP * 3);
    a.session._becomeHost();
    Object.assign(a.session, { _followed: true, _tentative: false });   // 当作有人认账
    t('[两半] 前提：各有一个房主', a.session.isHost && b.session.isHost && !b.session._tentative && c.session.hostId === b.session.selfId);
    b.session.seq += 3;
    for (const x of [b, c]) net.__heal(a.session.selfId, x.session.selfId);
    await settle(20);
    t('[两半] 恢复后只剩进度新的那个', b.session.isHost && together([a, b, c]), hosts([a, b, c]).map(x => x.name).join());
    const again = back();
    await settle(30);
    t('[两半] 原房主回来也跟上', together([a, b, c, again]) && b.session.isHost);
    await leaveAll([a, b, c, again]);
  }
  {
    // 碰面时一方还没人认账，之后才有：过一阵再比一次，不会一直有两个房主
    const { host, guests: [a, b], all } = await table(3);
    await play(all, 4);
    crash(host);
    net.__cut(a.session.selfId, b.session.selfId);
    await settle();
    a.session._becomeHost();
    b.session._becomeHost();
    Object.assign(a.session, { _followed: true, _tentative: false, seq: a.session.seq + 3 });
    net.__heal(a.session.selfId, b.session.selfId);
    await settle(20);
    t('[再比一次] 前提：碰面时还分不出', a.session.isHost && b.session.isHost);
    Object.assign(b.session, { _followed: true, _tentative: false });
    await advance(FAILOVER + 1000);
    t('[再比一次] 过一阵就合成一个', a.session.isHost && together([a, b]), hosts([a, b]).map(x => x.name).join());
    await leaveAll([a, b]);
  }
  {
    // 接任者开了局，而原房主的大厅一直有人：回到大厅，棋盘清空
    const { host, guests: [a, b, c], all } = await table(4, { start: false });
    for (const x of [a, b]) for (const y of [host, c]) net.__cut(x.session.selfId, y.session.selfId);
    await advance(FAILOVER + STEP);
    a.session.startMatch();
    await play([a, b], 2);
    t('[两半] 前提：一边开了局，一边还在大厅', a.session.inProgress() && b.gs.moveHistory.length === 2 && host.session.isHost && !host.session.started);
    for (const x of [a, b]) for (const y of [host, c]) net.__heal(x.session.selfId, y.session.selfId);
    await settle(30);
    t('[两半] 都回到原房主的大厅', together(all) && host.session.isHost && all.every(x => !x.session.started && x.gs.gamePhase === 'ready'), hosts(all).map(x => x.name).join());
    host.session.startMatch();
    await settle();
    t('[两半] 照常开局', host.session.inProgress() && together(all) && all.every(x => x.session.myColors.length === 1));
    await leaveAll(all);
  }

  // ===== 再来一局时有人掉线 =====
  {
    const { host, guests: [a, b, c], all } = await table(4);
    await play(all, 1);
    for (const g of [b, c]) { g.session.requestResign(); await settle(); }
    t('[再来一局] 前提：下完了', host.gs.gamePhase === 'finished', host.gs.gamePhase);
    const back = crash(b);
    await settle();
    asked.length = 0;
    answer = false;
    host.engine.startNewGame();
    await settle();
    t('[再来一局] 先提醒谁不在', asked.length === 1 && asked[0].includes(b.session.name || host.session._byKey(host.session.absentees()[0].key).name) && host.gs.gamePhase === 'finished', asked.join());
    answer = null;
    host.session.view.start();
    await settle();
    t('[再来一局] 关掉询问不开局', asked.length === 2 && host.gs.gamePhase === 'finished');
    answer = true;
    host.engine.startNewGame();
    await settle();
    const seat = host.session.participants.find(p => p.away);
    t('[再来一局] 选电脑代下：还是四个人，座位留着', host.session.inProgress() && host.session.activePlayerCount() === 4 && !!seat && seat.colors.join() === '2' && !!host.engine.botLevel(2), JSON.stringify(seat));
    const again = back();
    await settle(20);
    t('[再来一局] 他回来接着下自己的颜色', again.session.myColors.join() === '2' && !host.engine.botLevel(2) && together([host, a, again, c]));
    await leaveAll([host, a, again, c]);
  }
  {
    const { host, guests: [a, b, c], all } = await table(4);
    for (const g of [b, c]) { g.session.requestResign(); await settle(); }
    crash(c);
    await settle();
    asked.length = 0;
    answer = 'other';
    host.session.view.start();
    await settle();
    t('[再来一局] 选直接开局：按在场的人开', asked.length === 1 && direct === '直接开局' && host.session.inProgress() && host.session.activePlayerCount() === 3 && !host.session.participants.some(p => p.bot));
    await leaveAll(all);
  }
  {
    // 两个人下完，对方掉线：只剩房主也能让电脑代下，但不能直接开
    const { host, guests: [a] } = await table(2);
    a.session.requestResign();
    await settle();
    const back = crash(a), before = host.session.participants.map(p => p.colors.join());
    await settle();
    asked.length = 0;
    t('[再来一局] 两人局对方不在：开始按钮可用', host.gs.gamePhase === 'finished' && host.session.canStart());
    answer = 'other';
    host.session.view.start();
    await settle();
    t('[再来一局] 人不够时不提直接开局，也开不了', asked.length === 1 && !/直接开局/.test(asked[0]) && !direct && host.gs.gamePhase === 'finished', asked.join() + direct);
    answer = true;
    host.engine.startNewGame();
    await settle();
    t('[再来一局] 电脑代下对方的两色', host.session.inProgress() && !!host.engine.botLevel(2) && !!host.engine.botLevel(3) && host.session.participants.map(p => p.colors.join()).join('|') === before.join('|'));
    const again = back();
    await settle(20);
    t('[再来一局] 对方回来拿回两色', again.session.myColors.length === 2 && !host.engine.botLevel(2) && together([host, again]));
    await leaveAll([host, again]);
  }
  {
    // 询问开着时又有一位掉线：重新问；人都回来了就不用代下
    const { host, guests: [a, b, c], all } = await table(4);
    for (const g of [b, c]) { g.session.requestResign(); await settle(); }
    const back = crash(c);
    await settle();
    asked.length = 0;
    const resolvers = [];
    answer = () => new Promise(r => resolvers.push(r));
    host.session.view.start();
    await settle();
    const backB = crash(b);
    await settle();
    resolvers[0](true);
    await settle();
    t('[再来一局] 询问时又有人掉线：重新问', asked.length === 2 && /、/.test(asked[1]) && host.gs.gamePhase === 'finished', asked.join('|'));
    const again = [back(), backB()];
    await settle(20);
    resolvers[1](true);
    await settle();
    t('[再来一局] 询问时人都回来了：正常开局', host.session.inProgress() && !host.session.participants.some(p => p.bot) && together([host, a, ...again]));
    answer = true;
    await leaveAll([...all, ...again]);
  }
  {
    const { host, guests, all } = await table(4);
    for (const g of guests.slice(1)) { g.session.requestResign(); await settle(); }
    asked.length = 0;
    host.engine.startNewGame();
    t('[再来一局] 人都在时不问，马上开', !asked.length && host.session.inProgress());
    await leaveAll(all);
  }

  // ===== 随机断网、刷新、恢复：最后只有一个房主，局面一致 =====
  {
    const seed = Number(process.env.SEED) || 20261225, rng = makeRng(seed), pick = list => list[Math.floor(rng() * list.length)];
    const stats = { rounds: 0, crash: 0, reload: 0, cut: 0, takeover: 0, lobby: 0, plies: 0 };
    let bad = null;
    for (let g = 0; g < 60 && !bad; g++) {
      const lobby = rng() < 0.4, size = pick([3, 4]);
      const { all } = await table(size, { start: !lobby });
      let live = all.slice(), gone = [];
      const cuts = [], log = [];
      const first = all[0].session.key;
      if (lobby) stats.lobby++;
      for (let step = 0; step < 25; step++) {
        const r = rng();
        if (r < 0.4) {
          const boss = pick(live);
          if (boss.session.canStart() && rng() < 0.3) { boss.session.startMatch(); log.push(`${boss.name} start`); }
          else { const n = live[0].gs.moveHistory.length; await play(live.filter(c => c.session.inProgress())); if (live[0].gs.moveHistory.length > n) stats.plies++; }
        } else if (r < 0.52 && live.length > 1) {
          const c = rng() < 0.5 ? hosts(live)[0] || pick(live) : pick(live);
          live = live.filter(x => x !== c); gone.push(crash(c)); stats.crash++; log.push(`${c.name} crash`);
        } else if (r < 0.64) {
          const c = pick(live), i = live.indexOf(c);
          live[i] = reload(c); stats.reload++; log.push(`${c.name} reload`);
        } else if (r < 0.74 && live.length > 1) {
          const [x, y] = [pick(live), pick(live)];
          if (x !== y && x.session.selfId && y.session.selfId) { net.__cut(x.session.selfId, y.session.selfId); cuts.push([x.session.selfId, y.session.selfId]); stats.cut++; log.push(`${x.name}|${y.name} cut`); }
        } else if (r < 0.84 && gone.length) {
          const c = gone.splice(Math.floor(rng() * gone.length), 1)[0](); live.push(c); log.push(`${c.name} back`);
        } else if (r < 0.9 && cuts.length) {
          net.__heal(...cuts.splice(Math.floor(rng() * cuts.length), 1)[0]); log.push('heal');
        } else await advance(pick([1000, 6000, 21000, 30000]));
        await settle(6);
        if (hosts(live).some(c => c.session.key !== first)) stats.takeover++;
        const broken = live.map(c => invariant(c.gs)).find(Boolean);
        if (broken) bad = `seed=${seed} 第${g}局: ${broken}`;
      }
      // 网络全部恢复、人都回来：应当自己收敛
      for (const c of gone) live.push(c());
      for (const c of cuts) net.__heal(...c);
      await settle(20);
      for (let i = 0; i < 12 && !together(live); i++) { await advance(FAILOVER); await settle(10); }
      if (!bad && !together(live)) bad = `seed=${seed} 第${g}局 ${lobby ? '大厅' : '对局'}: ${live.map(c => `${c.name}${c.session.isHost ? '*' : ''}→${c.session.hostId}(${c.session.selfId}) t${c.session.term} ${c.session._joinIssue || ''} ${c.gs.moveHistory.length}手`).join('；')}\n${log.join(', ')}`;
      stats.rounds++;
      await leaveAll(live);
    }
    t('随机断网后只有一个房主且各端一致', !bad, bad);
    t('覆盖到各种情况', Object.values(stats).every(n => n > 10), JSON.stringify(stats));
    console.log(JSON.stringify(stats));
  }
});
