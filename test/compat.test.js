/**
 * 旧版本留下的回放和存档仍能打开。样本是用各旧版本自己的代码导出的真实文件。
 * 运行: node test/compat.test.js
 */
const S = require('./_sim');
const { client, t, run, store, legalMoves, invariant } = S;
const old = require('./fixtures/old-versions.json');

const cells = gs => gs.board.map(col => col.map(q => (q ? q.type + q.player + (q.facing || '') : '.')).join()).join('|');
Utils.showMessage = () => {};

run('旧文件兼容测试', async () => {
  for (const [version, text] of Object.entries(old.replays)) {
    const { replay } = client();
    const data = replay.parse(text);
    t(`[回放 ${version}] 校验通过`, replay.verify(data) && data.moves.length === old.moves);
    t(`[回放 ${version}] 规则还在`, data.rules.mode === 'team' && data.rules.victory === 'last_team' && data.rules.friendlyFire === true);
    replay.importText(text);
    replay.goto(old.moves);
    t(`[回放 ${version}] 末尾局面一致，出局方已离场`, replay.active && cells(replay.state) === old.board && replay.state.pieceCounts[3] === 0);
    replay.exit();
    const last = text.length - 1;
    t(`[回放 ${version}] 改过的文件仍拒收`, !replay.verify(replay.parse(text.slice(0, last) + (text[last] === '0' ? '1' : '0'))));
  }

  for (const [version, save] of Object.entries(old.saves)) {
    const c = client(), { persistence } = c.engine;
    const savedAt = Date.now() - 3600 * 1000;   // 假装下了 5 分钟，一小时前存的
    store.set(persistence.storageKey, JSON.stringify({ ...save, timestamp: savedAt, [save.v === 3 ? 'gameStartTime' : 'startedAt']: savedAt - 5 * 60 * 1000 }));
    const data = persistence.loadGameState();
    t(`[存档 ${version}] 能恢复`, !!data && persistence.restoreGameState(c.engine, data));
    t(`[存档 ${version}] 局面一致`, cells(c.gs) === old.board && c.gs.turn === old.turn && c.gs.currentPlayer === old.currentPlayer
      && c.gs.moveHistory.length === old.moves && c.gs.eliminationOrder.join() === '3' && invariant(c.gs) === null);
    t(`[存档 ${version}] 用时不算离开的一小时`, c.engine.getGameDuration() === '5分0秒', c.engine.getGameDuration());
    t(`[存档 ${version}] 能悔棋、能接着下`, c.engine.perform({ type: 'undo' }) && c.engine.perform({ type: 'move', ...firstMove(c) }));
    t(`[存档 ${version}] 再导出的回放能打开`, c.replay.verify(c.replay.parse(c.replay.exportText())));
  }
});

function firstMove(c) {
  const [fx, fy, tx, ty] = legalMoves(c)[0];
  return { from: [fx, fy], to: [tx, ty] };
}
