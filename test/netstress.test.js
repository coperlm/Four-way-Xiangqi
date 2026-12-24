/**
 * 联机随机操作压力测试：走子 / 悔棋 / 认输 / 求和 / 踢人 / 掉线重连 / 重开 / 电脑补位，多种规则与人数
 * 运行: node test/netstress.test.js      SEED=123 可换一组随机序列
 */
const S = require('./_sim');
const { client, table, kill, leaveAll, advance, settle, makeRng, sig, invariant, legalMoves, t, run, store } = S;

Utils.confirmModal = () => Promise.resolve(true);

const RULES = [
  { mode: 'team', victory: 'any_king', friendlyFire: false },
  { mode: 'team', victory: 'last_team', friendlyFire: true },
  { mode: 'ffa', victory: 'last_team', friendlyFire: false }
];

run('联机压力测试', async () => {
  const seed = Number(process.env.SEED) || 20261224;
  const rng = makeRng(seed);
  const pick = list => list[Math.floor(rng() * list.length)];
  const done = { move: 0, bot: 0, undo: 0, resign: 0, draw: 0, kick: 0, reconnect: 0, rematch: 0 };
  let failure = null;

  for (let g = 0; g < 30 && !failure; g++) {
    const settings = pick(RULES);
    const size = settings.mode === 'ffa' ? pick([3, 4]) : pick([2, 3, 4]);
    const { host, guests } = await table(size, { settings, start: false });
    if (rng() < 0.6) host.session.fillBots();
    host.session.startMatch();
    await settle();
    const live = new Set([host, ...guests]);
    const gone = [];
    const created = [host, ...guests];

    for (let step = 0; step < 120 && !failure; step++) {
      const r = rng();
      if (host.gs.gamePhase !== 'playing') {
        if (host.session.canStart()) { host.session.startMatch(); done.rematch++; } else break;
      } else if (r < 0.70) {
        const who = [...live].find(c => c.session.myColors.includes(host.gs.currentPlayer));
        if (who) {
          const moves = legalMoves(who);
          if (moves.length) { who.engine.requestMove(...pick(moves)); done.move++; }
        } else if (host.engine.botLevel(host.gs.currentPlayer)) {
          await advance(BotDriver.BOT_DELAY_MS + 50); done.bot++;
        } else await advance(S.OnlineSession.OFFLINE_WAIT_MS + 100);
      } else if (r < 0.78) {
        pick([...live]).session.requestUndo(); done.undo++;
      } else if (r < 0.80) {
        pick([...live]).session.requestResign(); done.resign++;
      } else if (r < 0.82) {
        pick([...live]).session.requestDraw(); done.draw++;
      } else if (r < 0.83 && live.size > 2) {
        const victim = pick([...live].filter(c => c !== host));
        host.session.kickParticipant(victim.session.key);
        live.delete(victim); done.kick++;
      } else if (r < 0.90 && live.size > 2) {
        const victim = pick([...live].filter(c => c !== host));
        live.delete(victim);
        gone.push({ name: victim.name, record: store.get('room_' + victim.name) });
        kill(victim);
      } else if (gone.length) {
        const d = gone.splice(Math.floor(rng() * gone.length), 1)[0];
        if (d.record) store.set('room_' + d.name, d.record);
        const back = client(d.name);
        back.session.join(host.session.roomId);
        live.add(back); created.push(back); done.reconnect++;
      } else {
        await advance(1000);
      }
      await settle(12);

      const reference = sig(host);
      for (const c of live) {
        if (!c.session.active) continue;
        const problem = invariant(c.gs) || (sig(c) !== reference ? '与房主失步' : null);
        if (problem) { failure = `seed=${seed} 第${g}局 step=${step} ${c.name}: ${problem}`; break; }
      }
    }
    await leaveAll(created);
  }

  t('全程无失步、无不变量错误', !failure, failure);
  for (const [name, count] of Object.entries(done)) t(`覆盖到操作 ${name}`, count > 0, count);
  console.log('操作次数', JSON.stringify(done));
});
