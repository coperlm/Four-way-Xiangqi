/**
 * 轮到自己时的提醒与保持亮屏。真实引擎 + 联机会话，浏览器接口用桩。
 * 运行: node test/attention.test.js
 */
const S = require('./_sim');
const { client, table, leaveAll, advance, settle, t, run, quietMove, setup } = S;
const { AWAKE_MS } = S.Attention;

let vibrations = 0;
const played = [];
const locks = [];
let refuse = false;
const nav = {
  vibrate: () => { vibrations++; return true; },
  userActivation: { hasBeenActive: true },
  wakeLock: {
    request: async () => {
      if (refuse) throw new Error('NotAllowedError');
      const lock = { released: false, release: async () => { lock.released = true; } };
      locks.push(lock);
      return lock;
    }
  }
};
Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });
const visible = [];
document.addEventListener = (type, fn) => { if (type === 'visibilitychange') visible.push(fn); };
document.title = '四人象棋';
document.visibilityState = 'visible';
window.sound = { play: name => played.push(name), setEnabled() {} };
window.settings = { vibrateEnabled: true };
Utils.showMessage = () => {};
Utils.showBanner = () => {};
Utils.confirmModal = () => Promise.resolve(true);

const show = state => {
  document.visibilityState = state;
  if (state === 'hidden') for (const l of locks) l.released = true;   // 系统收回
  for (const fn of visible) fn();
};
const held = () => locks.filter(l => !l.released).length;
const move = c => c.engine.requestMove(...quietMove(c));

run('提醒测试', async () => {
  // ===== 本地对电脑：标题随回合变化；切走后轮到自己响一声 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES, [], { 1: 'easy', 2: 'easy', 3: 'easy' });
    t('[标题] 轮到自己', document.title === '轮到你了 · 四人象棋', document.title);
    t('[震动] 对电脑时不震', vibrations === 0);
    move(c);
    t('[标题] 电脑走棋时恢复', document.title === '四人象棋', document.title);
    show('hidden');
    played.length = 0;
    await advance(5000);
    t('[声音] 切到别的页面时轮到自己会响', c.gs.currentPlayer === 0 && played.filter(n => n === 'turn').length === 1, played.join());
    t('[标题] 切走时也会变', document.title.startsWith('轮到你了'));
    show('visible');

    setup(c.gs, [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0], ['rook', 3, 5, 9]], 0);
    c.gs.turn++;
    c.engine.updateUI();
    t('[标题] 被将军时说明', document.title === '被将军，轮到你了 · 四人象棋', document.title);
    c.gs.board[5][9] = null;   // 同一回合里将军的一方离场了
    c.engine.updateUI();
    t('[标题] 不再被将军时跟着变', document.title === '轮到你了 · 四人象棋', document.title);
    c.engine.perform({ type: 'draw' });
    t('[标题] 终局后恢复', document.title === '四人象棋');
    await settle();
    t('[亮屏] 终局后放开', held() === 0);
  }

  // ===== 几个人轮流用一台设备：不提醒，但保持亮屏 =====
  {
    const c = client();
    vibrations = 0;
    c.engine.newGame(Config.DEFAULT_RULES);
    move(c);
    await settle();
    t('[标题] 轮流用一台设备时不变', document.title === '四人象棋' && vibrations === 0);
    t('[亮屏] 对局中只持有一把锁', held() === 1);
    show('hidden');
    t('[亮屏] 切走后系统收回', held() === 0);
    show('visible');
    await settle();
    t('[亮屏] 回来后重新申请', held() === 1);
    await advance(AWAKE_MS - 1000);
    t('[亮屏] 期限内一直保持', held() === 1);
    await advance(2000);
    t('[亮屏] 太久没动静就放开', held() === 0);
    show('hidden');
    show('visible');
    await settle();
    t('[亮屏] 放开后切走再回来，重新保持', held() === 1);
    await advance(AWAKE_MS + 1000);
    t('[亮屏] 回来后仍会按时放开', held() === 0);
    move(c);
    await settle();
    t('[亮屏] 再走一步又保持', held() === 1);

    for (const l of locks) l.released = true;   // 页面没切走，系统也可能收回（如电量低）
    move(c);
    await settle();
    t('[亮屏] 被系统收回后，下一步重新申请', held() === 1);

    // 申请还没回来对局就结束了：不能留下一把没人管的锁
    show('hidden');
    show('visible');
    c.engine.perform({ type: 'draw' });
    await settle();
    t('[亮屏] 申请途中终局，拿到后立即放开', held() === 0);

    refuse = true;
    c.engine.newGame(Config.DEFAULT_RULES);
    await settle();
    t('[亮屏] 被系统拒绝时照常对局', held() === 0 && c.gs.gamePhase === 'playing');
    refuse = false;
    move(c);
    await settle();
    t('[亮屏] 之后还会再试', held() === 1);
    c.engine.resetToReady();
    await settle();
    t('[亮屏] 离开对局后放开', held() === 0);
  }

  // ===== 联机：每换一个回合只震一次，由轮到的那一端震 =====
  {
    vibrations = 0;
    const { host, guests: [guest], all } = await table(2);
    t('[震动] 开局先走的一方震一次', vibrations === 1, vibrations);
    move(host);
    await settle();
    t('[震动] 轮到对方，对方震一次', vibrations === 2, vibrations);
    for (const c of all) c.engine.updateUI();
    t('[震动] 同一回合不重复', vibrations === 2, vibrations);
    window.settings.vibrateEnabled = false;
    move(guest);
    await settle();
    t('[震动] 设置里关掉后不震', vibrations === 2, vibrations);
    window.settings.vibrateEnabled = true;
    nav.userActivation.hasBeenActive = false;
    move(host);
    await settle();
    t('[震动] 还没点过页面时不调用', vibrations === 2, vibrations);
    nav.userActivation.hasBeenActive = true;
    await leaveAll(all);
  }

  // ===== 收到新的一局时正好轮到自己：也只提醒一次 =====
  {
    const { host, guests: [guest], all } = await table(2, { start: false });
    host.session.swapWithHost(guest.session.key);
    await settle();
    vibrations = 0;
    host.session.startMatch();
    await settle();
    t('[震动] 前提：客人先走', guest.session.myColors.includes(0) && guest.gs.currentPlayer === 0);
    t('[震动] 客人开局先走只震一次', vibrations === 1, vibrations);
    await leaveAll(all);
  }
});
