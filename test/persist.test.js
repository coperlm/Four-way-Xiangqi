/**
 * 存档 保存/恢复 测试（真实 GameEngine + 存档 + 序列化）
 * 运行: node test/persist.test.js
 */
const S = require('./_sim');
const { client, t, run, settle, store } = S;

const play = (c, moves) => moves.forEach(([a, b, x, y]) => {
  if (!c.engine.perform({ type: 'move', from: [a, b], to: [x, y] })) throw new Error('走法不成立 ' + [a, b, x, y]);
});

run('存档测试', async () => {
  // ===== 吃子后读档再悔棋：被吃子是完整棋子对象，朝向与回合号都在 =====
  {
    const a = client('p1');
    a.engine.newGame({ mode: 'team', victory: 'last_team' });
    S.setup(a.gs, [
      ['king', 0, 0, 9], ['rook', 0, 3, 6], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0],
      ['pawn', 2, 3, 4, 'left']
    ], 0);
    a.gs.turn = 7;
    play(a, [[3, 6, 3, 4]]);
    const before = a.gs.serialize();

    const b = client('p1');
    const data = b.engine.persistence.loadGameState();
    t('[读档] 有存档', !!data);
    t('[读档] 恢复成功', b.engine.persistence.restoreGameState(b.engine, data) === true);
    t('[读档] 局面逐项一致', JSON.stringify(b.gs.serialize()) === JSON.stringify(before));
    const captured = b.gs.getLastMove().captured;
    t('[读档] 被吃子是棋子对象且带朝向', captured && captured.getName() === '卒' && captured.facing === 'left');

    t('[读档] 悔棋成功', b.engine.perform({ type: 'undo' }) === true);
    const restored = b.gs.getPiece(3, 4);
    t('[读档] 悔棋复活的兵朝向正确', restored && restored.facing === 'left' && restored.getName() === '卒');
    t('[读档] 悔棋后回合号是数字', b.gs.turn === 7, String(b.gs.turn));
    t('[读档] 复活的兵可以走', b.engine.ruleValidator.getValidMoves(3, 4, true).length > 0);
  }

  // ===== 读档带回规则：下一局与导出沿用存档规则 =====
  {
    const a = client('p2');
    a.engine.newGame({ mode: 'ffa' });
    play(a, [[0, 6, 0, 5]]);
    const b = client('p2');
    b.engine.persistence.restoreGameState(b.engine, b.engine.persistence.loadGameState());
    t('[规则] 读档后局面规则为混战', b.gs.rules.mode === 'ffa');
    t('[规则] 读档后房间设置同步', b.session.settings.mode === 'ffa');
    t('[规则] 导出的回放带混战规则', b.replay.parse(b.replay.exportText()).rules.mode === 'ffa');
  }

  // ===== 3 人组队移除的颜色、淘汰记录、悔棋记录 =====
  {
    const a = client('p3');
    a.engine.newGame(Config.DEFAULT_RULES, [3]);
    play(a, [[0, 6, 0, 5], [9, 6, 9, 5]]);
    a.engine.perform({ type: 'undo' });
    const b = client('p3');
    b.engine.persistence.restoreGameState(b.engine, b.engine.persistence.loadGameState());
    t('[字段] outOfPlay 保留', JSON.stringify(b.gs.outOfPlay) === '[3]' && b.gs.pieceCounts[3] === 0);
    t('[字段] undoLog 保留', b.gs.undoLog.length === 1 && b.gs.undoLog[0].player === 2);
    t('[字段] 已下的时长保留', b.engine.playedMs() === a.engine.playedMs() && b.engine.gameStartTime === a.engine.gameStartTime);
  }

  // ===== 终局 / 过期 / 损坏的存档不再提示 =====
  {
    const c = client('p4');
    const key = c.engine.persistence.storageKey;
    c.engine.newGame(Config.DEFAULT_RULES);
    const snapshot = JSON.parse(store.get(key));
    const put = data => store.set(key, typeof data === 'string' ? data : JSON.stringify(data));

    put({ ...snapshot, game: { ...snapshot.game, phase: 'finished' } });
    t('[清理] 终局存档返回 null 并删除', c.engine.persistence.loadGameState() === null && !store.has(key));
    put({ ...snapshot, timestamp: Date.now() - 25 * 3600 * 1000 });
    t('[清理] 过期存档删除', c.engine.persistence.loadGameState() === null && !store.has(key));
    const logError = console.error;
    console.error = () => {};
    put('{坏的');
    t('[清理] 损坏存档删除', c.engine.persistence.loadGameState() === null && !store.has(key));
    console.error = logError;

    const before = JSON.stringify(c.gs.serialize());
    const bad = JSON.parse(JSON.stringify(snapshot));
    bad.game.pieces[0][0] = 3.5;
    const originalError = console.error;
    console.error = () => {};
    const ok = c.engine.persistence.restoreGameState(c.engine, bad);
    console.error = originalError;
    t('[校验] 非法坐标拒绝恢复且局面不变', ok === false && JSON.stringify(c.gs.serialize()) === before);
  }

  // ===== 上一版本（v3）存档仍可继续 =====
  {
    const c = client('p5');
    const pieces = [[0, 9, 'king', 0, 0], [9, 0, 'king', 1, 0], [9, 9, 'king', 2, 0], [0, 0, 'king', 3, 0], [0, 5, 'pawn', 0, 'up']];
    store.set(c.engine.persistence.storageKey, JSON.stringify({
      v: 3, timestamp: Date.now(), rules: Config.DEFAULT_RULES, gamePhase: 'playing', currentPlayer: 2, turn: 2,
      gameStartTime: Date.now() - 1000, winner: null, isDraw: false, ranking: null,
      eliminationOrder: [], eliminationLog: [], outOfPlay: [], pieces,
      moves: [[0, 'pawn', 0, 6, 0, 5, -1, -1]], undos: []
    }));
    const data = c.engine.persistence.loadGameState();
    t('[v3] 可读取并恢复', !!data && c.engine.persistence.restoreGameState(c.engine, data));
    t('[v3] 悔棋后回合号正确', c.engine.perform({ type: 'undo' }) && c.gs.turn === 1 && c.gs.currentPlayer === 0, String(c.gs.turn));
  }

  // ===== v3 没存被吃兵的朝向：按走子记录推出来，恢复后与原局面完全一致 =====
  {
    const a = client('p5b');
    a.engine.newGame(Config.DEFAULT_RULES);
    play(a, [[3, 7, 4, 7], [6, 7, 5, 7], [7, 3, 7, 4], [2, 3, 2, 4], [0, 6, 0, 5], [5, 7, 4, 7]]);
    const s = a.gs.serialize();
    const b = client('p5c');
    store.set(b.engine.persistence.storageKey, JSON.stringify({
      v: 3, timestamp: Date.now(), rules: s.rules, gamePhase: s.phase, currentPlayer: s.cp, turn: s.turn,
      gameStartTime: Date.now() - 1000, winner: null, isDraw: false, ranking: null,
      eliminationOrder: [], eliminationLog: [], outOfPlay: [], pieces: s.pieces,
      moves: s.moves.map(m => [...m.slice(0, 6), m[7], m[7] < 0 ? -1 : m[8]]), undos: []
    }));
    b.engine.persistence.restoreGameState(b.engine, b.engine.persistence.loadGameState());
    t('[v3] 恢复后与原局面一致（含被吃兵朝向）', JSON.stringify(b.gs.serialize()) === JSON.stringify(s), JSON.stringify(b.gs.getLastMove().captured));
  }

  // ===== 联机对局不覆盖也不清掉单机存档 =====
  {
    const solo = client('p6');
    solo.engine.newGame(Config.DEFAULT_RULES);
    play(solo, [[0, 6, 0, 5]]);
    const saved = store.get(solo.engine.persistence.storageKey);
    solo.session.create();
    const guest = client('p6-guest');
    guest.session.join(solo.session.roomId);
    await settle();
    solo.session.startMatch();
    await settle();
    solo.session.requestResign();
    await settle();
    t('[联机] 对局确已结束', solo.gs.gamePhase === 'finished');
    t('[联机] 单机存档原样保留', store.get(solo.engine.persistence.storageKey) === saved);
    await solo.session.leave();
    await guest.session.leave();
  }
});
