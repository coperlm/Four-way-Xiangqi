/**
 * 引擎（本地对局）回归测试：结算、存档时机、终局、回放隔离。使用真实 GameEngine。
 * 运行: node test/engine.test.js
 */
const S = require('./_sim');
const { GameState, client, advance, settle, t, run, setup } = S;

const captures = [];
const banners = [];
Utils.showBanner = (head, type, sub) => banners.push(head + '|' + sub);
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
