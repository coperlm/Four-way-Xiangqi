/**
 * 回放导出/导入 + 签名 测试
 * 运行: node test/replay.test.js
 */
global.document = {
  getElementById: () => null,
  createElement: () => ({ classList: { add() {}, remove() {}, contains() {} }, style: {}, appendChild() {}, click() {}, remove() {} }),
  body: { appendChild() {} },
  addEventListener() {}
};
global.window = {};
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
global.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
global.Blob = function () {};

const path = require('path');
const ROOT = path.join(__dirname, '..');
global.Config = require(path.join(ROOT, 'js/utils/Config.js'));
global.Utils = require(path.join(ROOT, 'js/utils/Utils.js'));
global.CoordinateMapper = require(path.join(ROOT, 'js/board/CoordinateMapper.js'));
const { GameState, ChessPiece } = require(path.join(ROOT, 'js/game/GameState.js'));
global.ChessPiece = ChessPiece;
global.GameState = GameState;
global.Notation = require(path.join(ROOT, 'js/ui/Notation.js'));
global.RuleValidator = require(path.join(ROOT, 'js/game/RuleValidator.js'));
global.StartPosition = require(path.join(ROOT, 'js/game/StartPosition.js'));
const Replay = require(path.join(ROOT, 'js/game/Replay.js'));

let pass = 0, fail = 0; const failures = [];
function t(name, cond, extra) { if (cond) pass++; else { fail++; failures.push(name + (extra ? '  -> ' + extra : '')); } }

const SAMPLE = [
  '四人象棋对局记录',
  '版本: 1',
  '时间: 2026-10-05 14:30:00',
  '模式: 两两组队',
  '胜利条件: 吃将任意一方',
  '友伤: 关',
  '结果: 未结束',
  '走子数: 2',
  '走子:',
  '1. 红 兵 (0,6)->(0,5)',
  '2. 绿 卒 (9,6)->(9,5)'
].join('\n');

(async () => {
  process.exitCode = 1;   // 某个 await 永远不返回时 Node 会直接退出：默认按失败算
  const rp = new Replay({});
  global.sha256Hex = require(path.join(ROOT, 'js/utils/sha256.js'));
  const data = rp.parse(SAMPLE);
  t('解析出 2 步走子', data.moves.length === 2, JSON.stringify(data.moves));
  t('解析出时间头', data.meta['时间'] === '2026-10-05 14:30:00', data.meta['时间']);
  t('解析模式=组队', data.rules.mode === 'team');
  t('无签名文件 signature=null', data.signature === null);
  t('首步坐标正确', JSON.stringify(data.moves[0]) === JSON.stringify({ from: [0, 6], to: [0, 5] }), JSON.stringify(data.moves[0]));

  // 签名：正文 -> 哈希 -> 前置签名行 -> 解析 -> 验签
  const sig = await rp._sign(SAMPLE);
  t('签名是 64 位十六进制(SHA-256)', /^[0-9a-f]{64}$/.test(sig), sig);
  const signedText = '签名: ' + sig + '\n' + SAMPLE;
  const d2 = rp.parse(signedText);
  t('解析出签名', d2.signature === sig);
  t('正文还原一致', d2.body === SAMPLE);
  t('验签通过', (await rp.verify(d2)) === true);
  t('篡改后验签失败', (await rp.verify(rp.parse(signedText.replace('(0,5)', '(0,4)')))) === false);

  // 用假引擎做回放
  const live = new GameState();
  const br = { gameState: live, setEnabled() {}, cancelPremove() {}, renderPieces() {} };
  const ge = { gameState: live, boardRenderer: br, updateUI() {}, updateMoveHistory() {} };
  const player = new Replay(ge);
  player.enter(d2);
  t('回放进入后可控制到 2 步', player.moves.length === 2 && player.active === true);
  player.goto(1);
  t('第 1 步：红兵到 (0,5)', !!player.state.getPiece(0, 5) && player.state.getPiece(0, 6) === null);
  player.goto(2);
  t('第 2 步：绿卒到 (9,5)', !!player.state.getPiece(9, 5) && player.state.getPiece(9, 6) === null);
  player.exit();
  t('退出回放后恢复实时棋盘', br.gameState === live && player.active === false);

  // 淘汰事件回放
  const d3 = rp.parse(SAMPLE + '\n淘汰 绿方 2');
  t('解析出淘汰事件', d3.eliminations.length === 1 && d3.eliminations[0].player === 2 && d3.eliminations[0].atMove === 2, JSON.stringify(d3.eliminations));
  const player2 = new Replay(ge);
  player2.enter(d3);
  player2.goto(1);
  t('淘汰前：绿将仍在', !!player2.state.getPiece(9, 9));
  player2.goto(2);
  t('淘汰后：绿方棋子被移除', player2.state.getPiece(9, 9) === null && player2.state.getPiece(7, 6) === null);
  player2.exit();

  let threw = false;
  try { rp.parse('这不是回放文件'); } catch (e) { threw = true; }
  t('非法文件会抛错', threw);

  // 空对局（有头部标记、0 步）应被接受为空，而非报错
  const emptyTxt = ['四人象棋对局记录', '版本: 1', '走子数: 0', '走子:'].join('\n');
  const de = rp.parse(emptyTxt);
  t('空对局解析为 0 步且不报错', de.moves.length === 0);
  let threw2 = false;
  try { rp.parse('随便一段文字\n没有头部标记'); } catch (e) { threw2 = true; }
  t('完全无头部的文件仍报错', threw2);

  // 新版单行编码：<base64>.<签名> —— 解析 → 验签 → 回放
  {
    const mk = (moves) => Buffer.from(JSON.stringify({
      v: 1, t: '2026-10-05T06:30:00.000Z', r: { m: 'team', v: 'any_king', f: 0 },
      w: null, g: 0, moves, elim: []
    })).toString('base64');
    const enc = mk([[0, 6, 0, 5], [9, 6, 9, 5]]);
    const sig2 = await rp._sign(enc);
    const d4 = rp.parse(enc + '.' + sig2);
    t('单行编码：解析出 2 步', d4.moves.length === 2, JSON.stringify(d4.moves));
    t('单行编码：首步坐标正确', JSON.stringify(d4.moves[0]) === JSON.stringify({ from: [0, 6], to: [0, 5] }));
    t('单行编码：模式=组队', d4.rules.mode === 'team');
    t('单行编码：验签通过', (await rp.verify(d4)) === true);
    const tampered = mk([[0, 6, 0, 4], [9, 6, 9, 5]]) + '.' + sig2;
    t('单行编码：篡改后验签失败', (await rp.verify(rp.parse(tampered))) === false);
    const p3 = new Replay(ge); p3.enter(d4); p3.goto(2);
    t('单行编码：回放到第 2 步正确', !!p3.state.getPiece(9, 5) && p3.state.getPiece(9, 6) === null);
    p3.exit();
  }

  // 3 人组队：回放应重现“第 4 色被整色移除”
  {
    const enc = Buffer.from(JSON.stringify({ v: 1, t: 'x', r: { m: 'team', v: 'any_king', f: 0 }, w: null, g: 0, moves: [[0, 6, 0, 5]], elim: [], rem: [3] })).toString('base64');
    const sig3 = await rp._sign(enc);
    const d5 = rp.parse(enc + '.' + sig3);
    t('回放带 outOfPlay(rem)', JSON.stringify(d5.outOfPlay) === '[3]', JSON.stringify(d5.outOfPlay));
    const p5 = new Replay(ge); p5.enter(d5); p5.goto(1);
    let black = 0;
    for (let x = 0; x < 10; x++) for (let y = 0; y < 10; y++) { const q = p5.state.board[x][y]; if (q && q.player === 3) black++; }
    t('回放中第 4 色已被移除', black === 0, 'black=' + black);
    p5.exit();
  }

  // 真实导出 → 解析 → 回放到末尾：局面与实时对局一致（含淘汰与移除颜色）
  {
    const real = new GameState();
    const pm = new (require(path.join(ROOT, 'js/board/PieceManager.js')))(real);
    new (require(path.join(ROOT, 'js/game/RuleValidator.js')))(real, pm);
    real.setRules({ mode: 'ffa' });
    real.removeColor(3);
    real.startGame();
    real.applyMove(0, 6, 0, 5);
    real.resign([2]);
    real.applyMove(9, 3, 9, 4);
    const exporter = new Replay({ gameState: real });
    const text = exporter.exportText();
    const data = exporter.parse(text);
    t('导出可被解析且验签通过', exporter.verify(data) === true && data.moves.length === 2);
    const p6 = new Replay(ge); p6.enter(data); p6.goto(2);
    const cells = g => g.board.map(c => c.map(q => (q ? q.type + q.player : '.')).join()).join('|');
    t('导出往返：末尾局面一致', cells(p6.state) === cells(real));
    p6.exit();
    t('没有走子时不导出', new Replay({ gameState: new GameState() }).exportText() === null);
  }

  // 复制回放文本：放进文本框（并尝试写剪贴板），粘贴回来可导入
  {
    const game = new GameState();
    game.startGame();
    game.movePiece(0, 6, 0, 5);
    const replay = new Replay({ gameState: game });
    const box = { value: '', select() {} };
    replay.el = { text: box };
    Object.defineProperty(global, 'navigator', { value: {}, configurable: true });
    replay.copyText();
    const parsed = replay.parse(box.value);
    t('复制的回放文本写入文本框且可导回', parsed.moves.length === 1 && replay.verify(parsed) === true);
  }

  // 同一颜色的淘汰记录重复：拒收（否则回放每一手都扫全表）
  {
    let rejected = false;
    try { rp.parse(SAMPLE + '\n淘汰 绿方 1\n淘汰 绿方 2'); } catch (e) { rejected = true; }
    t('重复淘汰记录被拒收', rejected);
  }

  console.log(`\n回放测试: ${pass} 通过, ${fail} 失败`);
  if (fail) { console.log('\n失败项:'); failures.forEach(f => console.log('  ✗ ' + f)); process.exit(1); }
  console.log('✅ 全部通过');
  process.exitCode = 0;
})();
