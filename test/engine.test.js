/**
 * 引擎（本地对局）回归测试：结算、存档时机、终局、回放隔离。使用真实 GameEngine。
 * 运行: node test/engine.test.js
 */
const S = require('./_sim');
const { GameState, client, advance, settle, t, run, setup } = S;

const captures = [];
const banners = [];
Utils.showBanner = (head, player, sub) => banners.push([head, sub, player].join('|'));
let answer = true;
const asked = [];
Utils.confirmModal = msg => { asked.push(msg); return Promise.resolve(answer); };

/** 红车正对黑将，吃掉即出局 */
function kingCapturePosition(c) {
  setup(c.gs, [
    ['king', 0, 0, 9], ['rook', 0, 0, 1], ['king', 1, 9, 0], ['king', 2, 9, 9],
    ['king', 3, 0, 0], ['rook', 3, 4, 3], ['horse', 3, 3, 3]
  ], 0);
}

run('引擎结算测试', async () => {
  // ===== 混战中吃将：出局方残子从状态与画面一起清掉，有横幅 =====
  {
    const c = client();
    c.engine.newGame({ mode: 'ffa' });
    kingCapturePosition(c);
    c.engine.boardRenderer.faded = [];
    banners.length = 0;
    let rendered = null;
    c.engine.boardRenderer.renderPieces = () => { rendered = c.gs.board.flat().filter(p => p && p.player === 3).length; };
    t('[吃将] 走子成立', c.engine.perform({ type: 'move', from: [0, 1], to: [0, 0] }) === true);
    t('[吃将] 黑方残子清空', c.gs.pieceCounts[3] === 0 && !c.gs.board.flat().some(p => p && p.player === 3));
    t('[吃将] 重绘发生在残子清空之后', rendered === 0, String(rendered));
    t('[吃将] 淡出特效收到黑方', c.engine.boardRenderer.faded.includes(3));
    t('[吃将] 显示出局横幅', banners.some(b => b.startsWith('将帅被吃|黑方')), JSON.stringify(banners));
    t('[吃将] 混战未结束', c.gs.gamePhase === 'playing');
  }

  // ===== 一步棋同时造成出局和将军：合成一个横幅，不互相覆盖 =====
  {
    const c = client();
    c.engine.newGame({ mode: 'ffa' });
    setup(c.gs, [
      ['king', 0, 0, 9], ['rook', 0, 0, 1], ['king', 1, 8, 0], ['rook', 1, 9, 4], ['king', 2, 9, 9], ['king', 3, 0, 0]
    ], 0);
    banners.length = 0;
    c.engine.perform({ type: 'move', from: [0, 1], to: [0, 0] });
    t('[横幅] 出局与将军都看得到，早已被将军的绿方不重复报', banners.join() === '将帅被吃|黑方 出局 · 蓝方被将军|3', JSON.stringify(banners));
  }

  // ===== 将军的那一步就弹横幅，不等轮到被将军的人；没解将也不反复弹 =====
  {
    const c = client(), step = (...m) => { banners.length = 0; return c.engine.perform({ type: 'move', from: m.slice(0, 2), to: m.slice(2) }) && banners.join(); };
    c.engine.newGame();
    setup(c.gs, [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0], ['rook', 0, 3, 5], ['rook', 3, 5, 2], ['pawn', 2, 9, 6, 'up'], ['pawn', 1, 9, 3, 'down']], 0);
    t('[将军] 红方走完立即提示黑方被将军', step(3, 5, 3, 0) === '将军|黑方被将军|3');
    t('[将军] 绿、蓝走棋时不重复弹', step(9, 6, 9, 5) === '' && step(9, 3, 9, 4) === '');
    t('[将军] 黑方不解将也不再弹', step(5, 2, 5, 3) === '');
    c.engine.perform({ type: 'undo' });
    t('[将军] 解了将再被将军会重新弹', step(0, 0, 0, 1) === '' && step(3, 0, 3, 1) === '将军|黑方被将军|3', banners.join());
  }

  // ===== 连续 60 手没吃子：提醒可以求和，每 60 手一次 =====
  {
    const { showMessage } = Utils, said = [];
    Utils.showMessage = text => said.push(text);
    const c = client();
    c.engine.newGame();
    setup(c.gs, [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0], ['rook', 0, 1, 6], ['pawn', 3, 1, 5, 'down']], 0);
    const shuffle = n => { for (let i = 0; i < n; i++) { const k = c.gs.board.flat().find(p => p && p.player === c.gs.currentPlayer && p.type === 'king'); c.engine.perform({ type: 'move', from: [k.x, k.y], to: [k.x, [9, 0].includes(k.y) ? Math.abs(k.y - 1) : k.y === 1 ? 0 : 9] }); } };
    const hints = () => said.filter(m => /求和/.test(m)).length;
    shuffle(59);
    t('[求和提醒] 59 手时还没有', hints() === 0 && c.gs.moveHistory.length === 59, `${hints()} ${c.gs.moveHistory.length}`);
    shuffle(1);
    t('[求和提醒] 第 60 手提醒', hints() === 1);
    shuffle(59);
    t('[求和提醒] 之后每 60 手才再提醒，对局照常', hints() === 1 && c.gs.gamePhase === 'playing');
    shuffle(1);
    t('[求和提醒] 第 120 手再提醒一次', hints() === 2);
    Utils.showMessage = showMessage;
  }

  // ===== 下完的一局留着：刷新后还能回放；没走过子的局不覆盖它 =====
  {
    const c = client('last-game');
    c.engine.newGame({ mode: 'ffa' });
    c.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    t('[上一局] 没下完时还没有', c.engine.persistence.loadLast() === null);
    c.engine.perform({ type: 'draw' });
    const again = client('last-game');
    const text = again.engine.persistence.loadLast();
    t('[上一局] 刷新后还在，内容完整', !!text && again.replay.verify(again.replay.parse(text)) && again.replay.parse(text).moves.length === 1);
    again.engine.newGame();
    again.engine.perform({ type: 'draw' });
    t('[上一局] 一步没走就结束的不覆盖', again.engine.persistence.loadLast() === text);
  }

  // ===== 回放自动播放：逐手前进，到末尾停；手动翻页或退出就停 =====
  {
    const c = client();
    c.engine.newGame();
    for (const m of [[0, 6, 0, 5], [9, 6, 9, 5], [9, 3, 9, 4], [0, 3, 0, 4]]) c.engine.perform({ type: 'move', from: m.slice(0, 2), to: m.slice(2) });
    const r = c.replay;
    r.enter(r.parse(r.exportText()));
    r.toggleAuto();
    await advance(950);
    t('[自动播放] 每 0.9 秒走一手', r.index === 1, r.index);
    r.toggleAuto();
    await advance(5000);
    t('[自动播放] 暂停', r.index === 1, r.index);
    r.toggleAuto();
    await advance(1000);
    r.goto(1);
    await advance(5000);
    t('[自动播放] 手动翻页就停', r.index === 1, r.index);
    r.toggleAuto();
    await advance(60000);
    t('[自动播放] 到末尾停下', r.index === 4 && r._auto === null, r.index);
    r.toggleAuto();
    t('[自动播放] 在末尾再点：从头放', r.index === 0 && r._auto !== null);
    r.exit();
    await advance(1000);
    t('[自动播放] 退出后不再动，棋盘仍是实时对局', !r.active && r.index === 0 && c.engine.boardRenderer.gameState === c.gs);
  }

  // ===== 我在哪一方：对电脑时是自己那队，几个人分属两边时没有 =====
  {
    const c = client(), side = (bots, rules, start) => { c.engine.newGame(rules, [], bots, start); return c.engine.mySide(); };
    t('[我方] 一个人对电脑', side({ 1: 'easy', 2: 'easy', 3: 'easy' }) === 'TEAM1');
    t('[我方] 两个人同队对电脑', side({ 0: 'easy', 1: 'easy' }) === 'TEAM2');
    t('[我方] 混战对电脑', side({ 0: 'easy', 1: 'easy', 2: 'easy' }, { mode: 'ffa' }) === 'P3');
    t('[我方] 几个人分属两边', side({ 1: 'easy' }) === null && side({}) === null);
    const start = { pieces: [[0, 9, 'king', 0, 0], [0, 0, 'king', 3, 0]], cp: 0 };
    t('[我方] 不在场的颜色不算', side({ 3: 'easy' }, undefined, start) === 'TEAM1');
  }

  // ===== 将军横幅用被将军一方的颜色，不是走子一方的 =====
  {
    const kings = [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0]];
    for (const [by, victim] of [[0, 2], [2, 1], [1, 3], [3, 0]]) {
      const c = client(), name = Config.PLAYER_COLORS[victim].name;
      c.engine.newGame();
      setup(c.gs, [...kings, ['rook', by, 3, 5]], by);
      banners.length = 0;
      c.engine.perform({ type: 'move', from: [3, 5], to: [3, kings[victim][3]] });
      t(`[横幅] ${name}被将军，显示${name}的颜色`, banners.join() === `将军|${name}被将军|${victim}`, JSON.stringify(banners));
    }
  }

  // ===== 悔棋不能跨过出局 =====
  {
    const c = client();
    c.engine.newGame({ mode: 'ffa' });
    kingCapturePosition(c);
    c.engine.perform({ type: 'move', from: [0, 1], to: [0, 0] });
    const before = JSON.stringify(c.gs.serialize());
    t('[悔棋] 不能让出局方复活', c.engine.perform({ type: 'undo' }) === false && JSON.stringify(c.gs.serialize()) === before);
  }

  // ===== 送将提醒：按这步棋真实结算后的局面判断 =====
  {
    const act = async (rules, pieces, from, to, reply) => {
      const c = client();
      c.engine.newGame(rules);
      setup(c.gs, pieces, 0);
      asked.length = 0;
      answer = reply;
      c.engine.boardRenderer.activateCell(...from);
      c.engine.boardRenderer.activateCell(...to);
      await settle(2);
      return { warned: asked.some(m => /被将军/.test(m)), moved: c.gs.moveHistory.length === 1, gs: c.gs };
    };
    const pinned = [
      ['king', 0, 0, 9], ['rook', 0, 0, 5], ['rook', 3, 0, 2], ['king', 3, 3, 0], ['king', 1, 9, 0], ['king', 2, 9, 9]
    ];
    let r = await act({ mode: 'ffa' }, pinned, [0, 5], [5, 5], false);
    t('[送将] 先提醒，取消则不走', r.warned && !r.moved);
    r = await act({ mode: 'ffa' }, pinned, [0, 5], [5, 5], true);
    t('[送将] 确认后照走', r.warned && r.moved);

    r = await act(Config.DEFAULT_RULES, [
      ['king', 0, 0, 9], ['rook', 0, 9, 4], ['king', 2, 9, 9], ['rook', 3, 0, 5], ['king', 1, 8, 0], ['king', 3, 1, 0]
    ], [9, 4], [9, 9], false);
    t('[送将] 吃将直接获胜时不误报', !r.warned && r.gs.gamePhase === 'finished' && r.gs.winner === 'TEAM1');

    r = await act({ mode: 'ffa' }, [
      ['king', 0, 0, 9], ['rook', 0, 2, 5], ['king', 3, 2, 0], ['pawn', 3, 0, 5, 'down'],
      ['rook', 1, 0, 3], ['king', 1, 9, 0], ['king', 2, 9, 9]
    ], [2, 5], [2, 0], false);
    t('[送将] 吃将后对方棋子离场、露出自己的将时要提醒', r.warned && !r.moved);
    answer = true;
  }

  // ===== 吃将即胜：结算面板恰好弹一次，存档清掉 =====
  {
    const c = client();
    c.engine.newGame({ mode: 'team', victory: 'any_king' });
    c.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    t('[终局] 进行中有存档', !!c.engine.persistence.loadGameState());
    kingCapturePosition(c);
    c.engine.perform({ type: 'move', from: [0, 1], to: [0, 0] });
    t('[终局] 红蓝胜', c.gs.gamePhase === 'finished' && c.gs.winner === 'TEAM1');
    await advance(2000);
    c.engine.commit();
    await advance(2000);
    t('[终局] 结算面板只弹一次', c.results.length === 1, String(c.results.length));
    t('[终局] 终局后存档清除', c.engine.persistence.loadGameState() === null);
    t('[终局] 终局后不能再走', c.engine.perform({ type: 'move', from: [0, 0], to: [0, 1] }) === false);
  }

  // ===== 认输 / 悔棋 / 和棋都要落到存档上 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    c.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    const savedAfterMove = c.engine.persistence.loadGameState().game.moves.length;

    answer = true;
    c.engine.undoMove();
    await settle(2);
    t('[存档] 悔棋后存档同步', savedAfterMove === 1 && c.engine.persistence.loadGameState().game.moves.length === 0);

    c.engine.newGame({ mode: 'ffa' });
    c.engine.surrender();
    await settle(2);
    t('[存档] 认输后存档记录出局', JSON.stringify(c.engine.persistence.loadGameState().game.elim) === '[0]');

    answer = false;
    c.engine.draw();
    await settle(2);
    t('[求和] 会先弹确认', /和棋/.test(asked[asked.length - 1]));
    t('[求和] 拒绝确认不结束', c.gs.gamePhase === 'playing' && !c.gs.isDraw);
    answer = true;
    c.engine.draw();
    await settle(2);
    t('[求和] 同意后和棋', c.gs.gamePhase === 'finished' && c.gs.isDraw);
    t('[存档] 和棋后不再提示续局', c.engine.persistence.loadGameState() === null);
  }

  // ===== 确认框开着时开了新局：旧的回答作废 =====
  for (const action of ['surrender', 'draw']) {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    const original = Utils.confirmModal;
    let reply;
    Utils.confirmModal = () => new Promise(r => { reply = r; });
    c.engine[action]();
    await advance(1000);
    c.engine.newGame(Config.DEFAULT_RULES);
    reply(true);
    await settle();
    Utils.confirmModal = original;
    t(`[确认框] 旧局的 ${action} 不作用到新局`, c.gs.gamePhase === 'playing' && c.gs.eliminationOrder.length === 0, c.gs.gamePhase);
  }

  // ===== 反复悔棋后存档仍能读回 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    for (let i = 0; i < 600; i++) { c.gs.movePiece(0, 6, 0, 5); c.gs.undoMove(); }
    const copy = new GameState();
    copy.load(c.gs.serialize());
    t('[存档] 悔棋记录有上限', copy.undoLog.length === 500, String(copy.undoLog.length));

    c.gs.movePiece(0, 6, 0, 5);
    c.gs.moveHistory = Array(10001).fill(c.gs.moveHistory[0]);
    copy.load(c.gs.serialize());
    t('[存档] 超长对局仍能读回', copy.moveHistory.length === 10001, String(copy.moveHistory.length));
  }

  // ===== 选着子时认输/和棋结束：选中状态清空 =====
  for (const type of ['resign', 'draw']) {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    c.gs.selectPiece(0, 6);
    let cleared = 0;
    c.engine.boardRenderer.clearSelection = () => { cleared++; c.gs.selectedPiece = null; c.gs.possibleMoves = []; };
    c.engine.perform(type === 'draw' ? { type } : { type, colors: [0, 2], reason: 'resign' });
    t(`[终局] ${type} 结束后清掉选中与可走点`, c.gs.gamePhase === 'finished' && cleared === 1 && !c.gs.selectedPiece, c.gs.gamePhase + ' ' + cleared);
  }

  // ===== 新局清掉历史与终局状态 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    c.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    c.engine.perform({ type: 'draw' });
    await advance(2000);
    c.engine.newGame(Config.DEFAULT_RULES);
    t('[新局] 历史清空、阶段回到进行中', c.gs.moveHistory.length === 0 && c.gs.gamePhase === 'playing');
    c.engine.perform({ type: 'draw' });
    await advance(2000);
    t('[新局] 第二局照样结算', c.results.length === 2, String(c.results.length));
  }

  // ===== 回放中不得动实时对局；开新局退出回放 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    c.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    c.replay.importText(c.replay.exportText());
    t('[回放] 已进入回放', c.replay.active === true);
    asked.length = 0;
    c.engine.handleKeyPress({ ctrlKey: true, key: 'z', preventDefault() {} });
    c.engine.undoMove();
    c.engine.surrender();
    c.engine.draw();
    await settle(2);
    t('[回放] 悔棋/认输/求和无效且不弹确认', asked.length === 0 && c.gs.moveHistory.length === 1 && c.gs.gamePhase === 'playing', JSON.stringify(asked));
    c.engine.requestMove(9, 6, 9, 5);
    t('[回放] 走子无效', c.gs.moveHistory.length === 1);
    c.engine.newGame(Config.DEFAULT_RULES);
    t('[回放] 开新局自动退出回放', c.replay.active === false && c.engine.boardRenderer.gameState === c.gs);
  }

  // ===== 输入框里的快捷键不抢 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    c.engine.perform({ type: 'move', from: [0, 6], to: [0, 5] });
    asked.length = 0;
    const input = { closest: () => ({}) };
    c.engine.handleKeyPress({ target: input, ctrlKey: true, key: 'z', preventDefault() {} });
    t('[快捷键] 输入框内 Ctrl+Z 不触发悔棋', asked.length === 0);
    c.engine.handleKeyPress({ target: { closest: () => null }, ctrlKey: true, key: 'z', preventDefault() {} });
    t('[快捷键] 输入框外 Ctrl+Z 触发确认', asked.length === 1);
  }

  // ===== 胜利条件在模式来回切换后保持 =====
  {
    const el = { mode: { value: 'team' }, victory: { value: 'any_king' }, ff: { checked: true } };
    const c = client();
    c.session.view.el = el;
    const settings = c.session.settings;
    c.session._readSettingsFromUI();
    el.mode.value = 'ffa';
    c.session._readSettingsFromUI(); c.session._syncSettingsUI();
    el.mode.value = 'team';
    c.session._readSettingsFromUI(); c.session._syncSettingsUI();
    t('[设置] 组队→混战→组队后胜利条件与友伤保持', settings.victory === 'any_king' && settings.friendlyFire === true
      && el.victory.value === 'any_king' && el.ff.checked === true, JSON.stringify(settings));
  }
});
