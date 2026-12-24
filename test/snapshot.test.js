/**
 * 联机同步开销回归测试：常规对局只广播单个动作；完整快照只在开局 / 加入 / 重同步时发。
 * 运行: node test/snapshot.test.js
 */
const S = require('./_sim');
const { client, table, kill, leaveAll, settle, makeRng, sig, legalMoves, t, run, net, store } = S;

run('联机快照测试', async () => {
  const rng = makeRng(20261007);
  const { host, guests, all } = await table(3, { settings: { mode: 'team', victory: 'last_team' } });
  const mark = net.log.length;

  for (let i = 0; i < 40 && host.gs.gamePhase === 'playing'; i++) {
    const who = all.find(c => c.session.myColors.includes(host.gs.currentPlayer));
    const moves = legalMoves(who);
    who.engine.requestMove(...moves[Math.floor(rng() * moves.length)]);
    await settle();
  }
  const plies = host.gs.moveHistory.length;
  t('历史已累积（>=30 手）', plies >= 30, plies);

  const during = net.log.slice(mark);
  t('对局过程中不广播完整快照', during.every(m => m.name !== 'state'), during.filter(m => m.name === 'state').length);
  const updates = during.filter(m => m.name === 'update');
  const biggest = Math.max(...updates.map(m => JSON.stringify(m.data).length));
  t('单个动作消息恒定小于 300 字节', updates.length >= plies && biggest < 300, biggest);

  const full = JSON.stringify(host.session._snapshot()).length;
  t('长局快照远小于接收上限', full < S.Protocol.MAX_RECEIVE_BYTES / 4, full);
  t('各端局面与历史一致', all.every(c => sig(c) === sig(host)));

  // 能读回的最长对局也要发得出去，否则重连的人永远收不到棋盘
  const longest = host.session._snapshot();
  const widest = longest.game.moves.reduce((x, m) => (JSON.stringify(m).length > JSON.stringify(x).length ? m : x));
  longest.game.moves = Array.from({ length: 100000 }, (_, i) => [...widest.slice(0, 6), i + 1, ...widest.slice(7)]);
  const bytes = Buffer.byteLength(JSON.stringify(longest));
  t('允许的最长对局不超过接收上限', bytes < S.Protocol.MAX_RECEIVE_BYTES, bytes);

  // 中途加入者靠定向快照补齐
  const before = net.log.length;
  const late = client('late');
  late.session.join(host.session.roomId);
  await settle(20);
  t('中途加入者局面与历史补全', sig(late) === sig(host));
  const snapshots = net.log.slice(before).filter(m => m.name === 'state');
  t('快照只定向发给加入者', snapshots.length >= 1 && snapshots.every(m => m.to === late.session.selfId), snapshots.map(m => m.to).join());

  // 断线重连追平
  const victim = guests[0];
  const record = store.get('room_' + victim.name);
  kill(victim);
  await settle();
  for (let i = 0; i < 6 && host.gs.gamePhase === 'playing'; i++) {
    const who = [host, guests[1]].find(c => c.session.myColors.includes(host.gs.currentPlayer));
    if (!who) break;
    who.engine.requestMove(...legalMoves(who)[0]);
    await settle();
  }
  store.set('room_' + victim.name, record);
  const back = client(victim.name);
  back.session.join(host.session.roomId);
  await settle(20);
  t('重连者追平', sig(back) === sig(host));
  await leaveAll([host, guests[1], late, back]);
});
