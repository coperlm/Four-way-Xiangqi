/**
 * 电脑棋手测试：棋力模块与规则一致、敌友判断，本地人机与房主补位的完整流程
 * 运行: node test/bot.test.js      SEED=123 可换一组随机对局
 */
const S = require('./_sim');
const { client, table, reload, kill, leaveAll, advance, settle, t, run, sig, setup, legalMoves, quietMove, invariant, makeRng, store, net } = S;
const { OFFLINE_WAIT_MS, ONLINE_FAILOVER_MS } = S.OnlineSession;
const { BOT_DELAY_MS, OFFER_WAIT_MS } = BotDriver;

const asked = [];
Utils.confirmModal = msg => { asked.push(msg); return Promise.resolve(true); };
const messages = [];
Utils.showMessage = text => messages.push(text);

const TEAM = { mode: 'team', victory: 'any_king', friendlyFire: false };
const LAST = { mode: 'team', victory: 'last_team', friendlyFire: false };
const FFA = { mode: 'ffa', victory: 'last_team', friendlyFire: false };
const count = (n, fn) => [...Array(n).keys()].filter(fn).length;
const botTurn = () => advance(BOT_DELAY_MS + 5);
/** 让电脑一直走到轮到真人（或终局） */
async function toHuman(c) {
  for (let i = 0; i < 8 && c.gs.gamePhase === 'playing' && c.engine.botLevel(c.gs.currentPlayer); i++) await botTurn();
}
const humanMove = c => c.engine.requestMove(...quietMove(c));
const level = c => c.session.seatList().map(s => s.bot || '-').join();

run('电脑棋手测试', async () => {
  const seed = Number(process.env.SEED) || 20261224;

  // ===== 走法、吃将清场、无子可动都与正式规则一致：电脑自己下完整局 =====
  {
    const rng = makeRng(seed);
    const finished = { any_king: 0, last_team: 0, ffa: 0 };
    let bad = null, friendly = 0, plies = 0;
    for (let g = 0; g < 36 && !bad; g++) {
      const kind = Object.keys(finished)[g % 3];
      const rules = kind === 'ffa' ? FFA : { mode: 'team', victory: kind, friendlyFire: g % 2 === 0 };
      const c = client();
      c.engine.newGame(rules);
      if (g % 4 === 0) c.gs.removeColor(3);   // 三人局：少一色
      for (let i = 0; i < 260 && c.gs.gamePhase === 'playing'; i++) {
        const before = JSON.stringify(c.gs.serialize());
        const all = legalMoves(c);
        const mine = Bot.moves(c.gs, rules.friendlyFire).map(([a, b]) => [a % 10, a / 10 | 0, b % 10, b / 10 | 0]);
        if (mine.map(String).sort().join(' ') !== all.map(String).sort().join(' ')) { bad = `走法与规则不一致 第${g}局第${i}手`; break; }
        // 一部分用随机走法，走到各种奇怪的局面
        const move = rng() < 0.25 ? null : Bot.choose(c.gs, Object.keys(Bot.LEVELS)[i % 3], rng);
        if (JSON.stringify(c.gs.serialize()) !== before) { bad = '选步时改动了局面'; break; }
        const [fx, fy, tx, ty] = move ? [...move.from, ...move.to] : all[Math.floor(rng() * all.length)];
        const target = c.gs.getPiece(tx, ty);
        if (move && target && c.gs.isTeammate(target.player, c.gs.currentPlayer)) friendly++;
        if (!c.engine.perform({ type: 'move', from: [fx, fy], to: [tx, ty] })) { bad = `非法走法 ${[fx, fy, tx, ty]} 第${g}局第${i}手`; break; }
        bad = invariant(c.gs);
        if (bad) break;
        plies++;
      }
      if (c.gs.gamePhase === 'finished') finished[kind]++;
    }
    t('每个局面的走法与规则完全一致，选步不改动局面', !bad, `seed=${seed} ${bad}`);
    t('组队和混战都能下到终局', finished.any_king > 6 && finished.last_team > 2 && finished.ffa > 0, JSON.stringify(finished));
    t('不吃队友', friendly === 0, friendly);
    console.log(`共 ${plies} 手`, JSON.stringify(finished));
  }

  // ===== 棋理：各档都不错过、不白送 =====
  for (const lv of Object.keys(Bot.LEVELS)) {
    const c = client();
    c.engine.newGame(TEAM);
    const pick = (pieces, cp, rules = TEAM) => {
      c.gs.setRules(rules);
      setup(c.gs, pieces, cp);
      const r = Bot.choose(c.gs, lv);
      return [...r.from, ...r.to].join('');
    };
    const kings = [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0]];
    const every = (want, ...args) => count(20, () => want(pick(...args))) === 20;
    t(`[${lv}] 能吃对方的将就吃`, every(m => m === '0300', [...kings, ['rook', 0, 0, 3], ['pawn', 2, 5, 3, 'up']], 0));
    t(`[${lv}] 不去吃队友的帅`, every(m => m !== '9390', [...kings, ['rook', 0, 9, 3], ['pawn', 2, 5, 5, 'up']], 0));
    t(`[${lv}] 将被攻击时会躲开`, every(m => {
      c.gs.movePiece(+m[0], +m[1], +m[2], +m[3]);
      return !c.engine.pieceManager.isInCheck(0);
    }, [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 1, 0], ['rook', 3, 0, 4], ['pawn', 0, 5, 5, 'up']], 0));
    // 只剩吃队友一步可走（友伤开启）：不能卡住
    t(`[${lv}] 只剩吃队友可走时也能走`, every(m => m === '0807' && legalMoves(c).length === 1,
      [...kings, ['pawn', 0, 1, 9, 'down'], ['pawn', 0, 0, 8, 'up'], ['pawn', 1, 0, 7, 'left']], 0, { ...TEAM, friendlyFire: true }));
    t(`[${lv}] 混战没有队友，对角那家也照吃`, every(m => m === '9390', [...kings, ['rook', 0, 9, 3], ['pawn', 2, 9, 6, 'up']], 0, FFA));
  }

  // ===== 会主动进攻：不会守着不动，双方干耗到和棋 =====
  {
    const rng = makeRng(seed + 2);
    const games = 40;
    let decided = 0;
    for (let g = 0; g < games; g++) {
      const { gs } = client();
      gs.reset(); gs.setRules(TEAM); gs.startGame();
      while (gs.gamePhase === 'playing' && Bot.quietPlies(gs) < Bot.STALE_PLIES) {
        const m = Bot.choose(gs, 'normal', rng);
        gs.applyMove(...m.from, ...m.to);
      }
      if (gs.gamePhase === 'finished') decided++;
    }
    console.log(`中级互下 ${games} 局，分出胜负 ${decided}`);
    t('绝大多数对局能分出胜负', decided >= games * 0.8, decided);
  }

  // ===== 棋力分档：高一档赢得多 =====
  {
    const rng = makeRng(seed + 1);
    const wins = (a, b, games) => {
      let won = 0, lost = 0;
      for (let g = 0; g < games; g++) {
        const c = client(), gs = c.gs;
        gs.reset(); gs.setRules(TEAM); gs.startGame();
        for (let i = 0; i < 200 && gs.gamePhase === 'playing'; i++) {
          const team1 = gs.currentPlayer < 2;
          const m = Bot.choose(gs, team1 === (g % 2 === 0) ? a : b, rng);
          gs.applyMove(...m.from, ...m.to);
        }
        if (gs.winner) (gs.winner === 'TEAM1') === (g % 2 === 0) ? won++ : lost++;
      }
      return { won, lost };
    };
    const mid = wins('normal', 'easy', 40), high = wins('hard', 'normal', 24);
    console.log('中级对初级', JSON.stringify(mid), '高级对中级', JSON.stringify(high));
    t('中级强于初级', mid.won > mid.lost * 1.4, JSON.stringify(mid));
    t('高级强于中级', high.won > high.lost * 1.4, JSON.stringify(high));
  }

  // ===== 本地人机：一人执红，其余电脑 =====
  {
    const c = client('solo');
    c.engine.newGame(LAST, [], { 1: 'easy', 2: 'easy', 3: 'normal', 0: 'nope', 7: 'easy' });
    t('只接受有效的颜色与棋力', JSON.stringify(c.engine.bots) === '{"1":"easy","2":"easy","3":"normal"}', JSON.stringify(c.engine.bots));
    await advance(5000);
    t('轮到真人时电脑不动', c.gs.moveHistory.length === 0 && c.engine.boardRenderer.isMyTurn());
    humanMove(c);
    t('电脑稍等片刻才走', c.gs.moveHistory.length === 1);
    messages.length = 0;
    c.engine.boardRenderer.activateCell(9, 6);
    t('不能替电脑走子', !c.engine.boardRenderer.isMyTurn() && !c.gs.selectedPiece && messages.includes('现在不是你的回合'));
    await toHuman(c);
    t('三家电脑依次走完，轮回真人', c.gs.moveHistory.map(m => m.player).join() === '0,2,1,3' && c.gs.currentPlayer === 0, c.gs.moveHistory.map(m => m.player).join());

    // 悔棋：退到真人的上一步，电脑不会马上再走
    c.engine.undoMove();
    await settle();
    await advance(5000);
    t('悔棋退到真人的上一步', c.gs.moveHistory.length === 0 && c.gs.currentPlayer === 0 && c.gs.undoLog.length === 4);
    humanMove(c);
    await botTurn();
    c.engine.undoMove();   // 电脑还没走完一圈
    await settle();
    await advance(5000);
    t('电脑正要走时悔棋：它的下一步作废', c.gs.moveHistory.length === 0 && c.gs.currentPlayer === 0);

    // 看回放时暂停，退出后接着走
    humanMove(c);
    c.replay.importText(c.replay.exportText());
    await advance(5000);
    t('看回放时电脑暂停', c.replay.active && c.gs.moveHistory.length === 1);
    c.replay.exit();
    await toHuman(c);
    t('退出回放后电脑接着走', c.gs.moveHistory.length === 4);

    // 存档：电脑的位置与棋力一起恢复，并从中断处接着走
    humanMove(c);
    const again = client('solo');
    const saved = again.engine.persistence.loadGameState();
    c.engine.resetToReady();
    t('旧页面离开后电脑不再走', (await advance(3000), c.gs.moveHistory.length) === 0);
    again.engine.persistence.restoreGameState(again.engine, saved);
    t('读档后电脑还在', JSON.stringify(again.engine.bots) === '{"1":"easy","2":"easy","3":"normal"}');
    await toHuman(again);
    t('读档后电脑接着走', again.gs.moveHistory.length === 8 && again.gs.currentPlayer === 0, again.gs.moveHistory.length);

    // 轮到电脑时点认输：认输的是真人，不是电脑
    humanMove(again);
    asked.length = 0;
    again.engine.surrender();
    await settle();
    t('认输算在真人头上', /^红方/.test(asked[0]) && again.gs.eliminationOrder.join() === '0', `${asked} ${again.gs.eliminationOrder}`);

    // 真人出局后按钮禁用，电脑自己把棋下完
    const buttons = { undoBtn: {}, surrenderBtn: {}, drawBtn: {} };
    const lookup = document.getElementById;
    document.getElementById = id => buttons[id] || null;
    again.engine.updateButtons();
    document.getElementById = lookup;
    t('真人出局后不能悔棋、认输、求和', Object.values(buttons).every(b => b.disabled === true));
    asked.length = 0;
    again.engine.surrender();
    t('真人出局后不能替电脑认输', asked.length === 0);
    await advance(60 * 60 * 1000);
    t('只剩电脑时一定会结束', again.gs.gamePhase === 'finished', again.gs.moveHistory.length);
  }

  // ===== 电脑先手、没有真人走过棋时没有棋可悔 =====
  {
    const c = client();
    c.engine.newGame(TEAM, [], { 0: 'easy' });
    await botTurn();
    messages.length = 0;
    asked.length = 0;
    c.engine.undoMove();
    await settle();
    t('只有电脑走过时悔棋说明原因', c.gs.moveHistory.length === 1 && !asked.length && messages.includes('没有可悔棋的步数'), messages.join());
  }

  // ===== 只剩电脑又久无进展：判和 =====
  {
    const c = client();
    c.engine.newGame(LAST, [], { 0: 'normal', 1: 'normal', 2: 'normal', 3: 'normal' });
    setup(c.gs, [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0]], 0);
    c.engine.updateUI();
    await advance(10 * 60 * 1000);
    t('只剩电脑且一直没有吃子：判和，不会一直走下去', c.gs.isDraw && c.gs.moveHistory.length === Bot.STALE_PLIES, c.gs.moveHistory.length);
  }

  // ===== 求和：势均力敌时电脑不同意，明显落后才同意 =====
  {
    const c = client();
    const kings = [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0]];
    c.engine.newGame(TEAM, [], { 2: 'easy', 3: 'easy' });
    messages.length = 0;
    c.engine.draw();
    await settle();
    t('均势时电脑拒绝和棋', c.gs.gamePhase === 'playing' && messages.includes('电脑不同意和棋'));
    setup(c.gs, [...kings, ['rook', 0, 4, 6]], 0);
    c.engine.draw();
    await settle();
    t('电脑落后一个车时同意', c.gs.isDraw);

    c.engine.newGame(TEAM, [], { 1: 'easy', 3: 'easy' });
    c.engine.draw();
    await settle();
    t('两队都有真人时由真人决定', c.gs.isDraw);
  }

  // ===== 本地混战；重开时清掉上一局的电脑 =====
  {
    const c = client();
    c.engine.newGame(FFA, [], { 1: 'easy', 2: 'normal', 3: 'hard' });
    humanMove(c);
    await toHuman(c);
    t('混战里电脑也会走，轮回真人', c.gs.moveHistory.length === 4 && c.gs.currentPlayer === 0);
    messages.length = 0;
    c.engine.draw();
    await settle();
    t('混战均势时电脑不同意和棋', c.gs.gamePhase === 'playing' && messages.includes('电脑不同意和棋'));
    const kings = [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0]];
    setup(c.gs, [...kings, ['rook', 0, 4, 6], ['rook', 3, 4, 3]], 0);
    c.engine.draw();
    await settle();
    t('混战里有一家电脑不落后就不和', c.gs.gamePhase === 'playing');
    setup(c.gs, [...kings, ['rook', 0, 4, 6]], 0);
    c.engine.draw();
    await settle();
    t('混战里各家电脑都明显落后才和', c.gs.isDraw);

    c.engine.newGame(FFA, [], { 1: 'easy', 2: 'normal', 3: 'hard' });
    c.engine.surrender();
    await settle();
    await advance(60 * 60 * 1000);
    t('混战里真人出局后电脑一定会下完', c.gs.gamePhase === 'finished', c.gs.moveHistory.length);

    c.engine.newGame(TEAM, [], { 2: 'easy' });
    c.engine.newGame(TEAM);
    humanMove(c);
    await advance(5000);
    t('重开后上一局的电脑不再走', c.gs.moveHistory.length === 1);
  }

  // ===== 联机：房主一个人加三个电脑，刷新后接着下 =====
  {
    const { host } = await table(1, { start: false });
    t('一个人不能开局', !host.session.canStart());
    host.session.setBotLevel('easy');
    host.session.fillBots();
    host.session.fillBots();
    t('补满 4 个座位，不会多补', level(host) === '-,easy,easy,easy' && host.session.canStart(), level(host));
    t('电脑名字不重复', host.session.seatList().slice(1).map(s => s.name).join() === '电脑1,电脑2,电脑3');
    host.session.swapWithHost(host.session.seatList()[2].key);
    let h = reload(host);
    await settle(20);
    t('大厅里刷新后电脑和座位顺序还在', level(h) === 'easy,easy,-,easy' && h.session.fillLevel() === 'easy', level(h));
    h.session.startMatch();
    await settle();
    t('换座后房主执绿，与黑方电脑同队', h.session.myColors.join() === '2', h.session.myColors.join());
    await toHuman(h);
    t('红方电脑先走', h.gs.moveHistory.length === 1 && h.gs.currentPlayer === 2);
    humanMove(h);
    h = reload(h);
    await settle(20);
    await toHuman(h);
    t('对局中刷新后电脑接着走', h.gs.moveHistory.length === 5 && h.gs.currentPlayer === 2, h.gs.moveHistory.length);
    t('对局中不能增减电脑', (h.session.fillBots(), h.session.removeBot(h.session.seatList()[0].key), h.session.setBotLevel('hard'), level(h)) === 'easy,easy,-,easy');
    await advance(OFFLINE_WAIT_MS * 3);
    t('电脑不算离线', h.gs.turn === 6 && !h.statuses.some(s => /离线/.test(s)));
    await leaveAll([h]);
  }

  // ===== 联机：两人加两个电脑 =====
  {
    const { host, guests: [guest], code, all } = await table(2, { start: false });
    host.session.fillBots();
    await settle();
    t('玩家端看得到电脑', level(guest) === '-,-,normal,normal' && guest.session.seatList().every(s => s.online));
    t('开局前就能看出谁和谁一队', JSON.stringify(guest.session.plannedColors()) === '[[0],[1],[2],[3]]');
    host.session.startMatch();
    await settle();
    host.engine.requestMove(...quietMove(host));
    await settle();
    await botTurn();
    await settle();
    t('绿方电脑走完轮到玩家，两端一致', guest.gs.currentPlayer === 1 && guest.gs.moveHistory.length === 2 && sig(host) === sig(guest));

    // 玩家悔棋：退到上一个真人的走子
    guest.session.requestUndo();
    await settle();
    t('联机悔棋退到真人的上一步，两端一致', host.gs.moveHistory.length === 0 && host.gs.currentPlayer === 0 && sig(host) === sig(guest));
    await advance(3000);
    t('悔棋后等真人走', host.gs.moveHistory.length === 0);

    // 旧版本页面只认退一手：靠重新同步补上
    const legacy = guest.engine.perform.bind(guest.engine);
    guest.engine.perform = a => legacy(a.type === 'undo' ? { type: 'undo' } : a);
    host.engine.requestMove(...quietMove(host));
    await settle();
    await botTurn();
    await settle();
    host.session.requestUndo();
    await settle(20);
    guest.engine.perform = legacy;
    t('旧版本玩家退错手数后会重新同步', sig(host) === sig(guest) && host.gs.moveHistory.length === 0);

    // 两个真人同队、对方全是电脑：由电脑表态
    guest.statuses.length = 0;
    guest.session.requestDraw();
    await settle();
    t('均势时电脑队拒绝求和，并告诉提议的人', !host.session.offer && host.gs.gamePhase === 'playing' && guest.statuses.some(s => /电脑不同意/.test(s)));

    // 换座后两人对打
    host.session.requestResign();
    await settle();
    host.session.swapWithHost(host.session.seatList()[2].key);
    host.session.startMatch();
    await settle();
    t('换座后两个真人分在两队', host.session.myColors.join() === '2' && guest.session.myColors.join() === '1');
    t('座位变了电脑也跟着变', host.engine.botLevel(0) === 'normal' && !host.engine.botLevel(2));

    // 求和：电脑等玩家答复，不会用走子把提议冲掉
    let answer;
    guest.session.view.promptDraw = () => new Promise(r => { answer = r; });
    const bothMove = async () => { for (const c of [host, guest]) { humanMove(c); await settle(); } };
    await toHuman(host);
    await bothMove();   // 接着轮到黑方电脑
    host.session.requestDraw();
    await settle();
    await advance(OFFER_WAIT_MS / 2);
    t('有人求和时电脑先不走', host.gs.moveHistory.length === 3 && !!host.session.offer && !!answer, host.gs.moveHistory.length);
    answer(false);
    await settle();
    await advance(1500);
    t('被拒绝后电脑接着走', !host.session.offer && host.gs.moveHistory.length === 5, host.gs.moveHistory.length);
    await bothMove();
    host.session.requestDraw();
    await settle();
    await advance(OFFER_WAIT_MS + 1500);
    t('一直没人答复时电脑不再干等', !host.session.offer && host.gs.moveHistory.length === 9 && sig(host) === sig(guest), host.gs.moveHistory.length);
    guest.session.view.promptDraw = () => Promise.resolve(true);
    host.session.requestDraw();
    await settle();
    t('真人都同意就和棋，不用等电脑', host.gs.isDraw && guest.gs.isDraw);

    // 第三个人中途进来：接替一个电脑，拿到它的颜色和局面
    host.session.startMatch();
    await settle();
    await toHuman(host);
    const late = client('late');
    late.session.join(code);
    await settle(20);
    t('中途进来的人接替电脑，坐到房主的队友位置', late.session.myColors.join() === '3' && level(host) === 'normal,-,-,-' && sig(late) === sig(host), `${late.session.myColors} ${level(host)}`);
    t('通知大家谁接替了电脑', guest.statuses.some(s => /接替电脑，执黑方/.test(s)));
    humanMove(host);
    await settle();
    humanMove(guest);
    await settle();
    await advance(5000);
    t('接替之后轮到他自己走，电脑不插手', host.gs.currentPlayer === 3 && late.engine.boardRenderer.isMyTurn());
    humanMove(late);
    await settle();
    await toHuman(host);
    await settle();
    t('剩下的电脑照常走', host.gs.currentPlayer === 2 && [guest, late].every(c => sig(c) === sig(host)));

    // 房主掉线：别人接任后接着运行电脑
    kill(host);
    await advance(ONLINE_FAILOVER_MS + 200);
    await settle(20);
    const boss = [guest, late].find(c => c.session.isHost);
    t('接任的房主继续知道谁是电脑', !!boss && boss.engine.botLevel(0) === 'normal' && !boss.session._tentative);
    await advance(OFFLINE_WAIT_MS + 1000);   // 原房主（绿）由电脑代下，然后蓝、黑、红
    await settle();
    for (const c of [guest, late]) { humanMove(c); await settle(); }
    const before = boss.gs.moveHistory.length;
    await advance(BOT_DELAY_MS + 100);
    await settle();
    t('接任的房主替电脑走棋，两端一致', boss.gs.moveHistory.length === before + 1 && boss.gs.getLastMove().player === 0 && sig(guest) === sig(late),
      `${before} -> ${boss.gs.moveHistory.length}`);
    await leaveAll([...all, late]);
  }

  // ===== 一个人带电脑：求和由电脑表态；后来的人接替还在场的电脑 =====
  {
    const { host, code } = await table(1, { start: false, settings: LAST });
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    setup(host.gs, [['king', 0, 0, 9], ['king', 1, 9, 0], ['king', 2, 9, 9], ['king', 3, 0, 0], ['rook', 0, 4, 6]], 0);
    host.session.requestDraw();
    await settle();
    t('一个人对电脑，电脑落后时求和成立', host.gs.isDraw);

    host.session.startMatch();
    await settle();
    host.session._hostAct({ type: 'resign', colors: [3], reason: 'resign' });
    const late = client('late2');
    late.session.join(code);
    await settle(20);
    t('先接替房主的队友', late.session.myColors.join() === '1', late.session.myColors.join());
    const third = client('late3');
    third.session.join(code);
    await settle(20);
    t('不会接替已出局的电脑', third.session.myColors.join() === '2', third.session.myColors.join());
    await leaveAll([host, late, third]);
  }

  // ===== 先补电脑、朋友后进大厅：朋友坐到房主的队友位置 =====
  for (const hostAt of [0, 2]) {
    const { host, code } = await table(1, { start: false });
    host.session.fillBots();
    if (hostAt) host.session.swapWithHost(host.session.seatList()[hostAt].key);
    const pal = client('pal' + hostAt), foe = client('foe' + hostAt);
    pal.session.join(code);
    await settle(20);
    const team = c => c.gs.teamKey(c.session.plannedColors()[c.session.seatList().findIndex(s => s.key === c.session.key)][0]);
    t(`[房主在第 ${hostAt + 1} 位] 后进来的朋友和房主同队`, team(pal) === team(host) && level(host).split(',').filter(x => x !== '-').length === 2, level(host));
    const mine = team(host);
    foe.session.join(code);
    await settle(20);
    t(`[房主在第 ${hostAt + 1} 位] 再来的人不会挤走队友`, team(host) === mine && team(pal) === mine && team(foe) !== mine, level(host));
    await leaveAll([host, pal, foe]);
  }

  // ===== 中途主动离开：马上由电脑代下，不用等；回来归还座位 =====
  {
    const { host, guests, code, all } = await table(4);
    const order = [host, guests[1], guests[0], guests[2]];   // 红 绿 蓝 黑
    humanMove(host);
    await settle();
    order[1].session.leave();
    await settle();
    t('离开后座位标为电脑代下', host.session.seatList().some(s => s.away && s.bot && s.online && s.colors.join() === '2') && level(guests[0]) === level(host), level(host));
    t('告诉大家由电脑代下', guests[0].statuses.some(s => /离开了，由电脑代下/.test(s)));
    await botTurn();
    await settle();
    t('不用等 90 秒，电脑马上接着走', host.gs.currentPlayer === 1 && host.gs.getLastMove().player === 2 && sig(guests[0]) === sig(host));
    // 别人进来不会占走他的座位
    const other = client('other');
    other.session.join(code);
    await settle(20);
    t('代下的座位留给本人', !other.session.myColors.length && host.engine.botLevel(2) !== null);
    let h = reload(host);
    await settle(20);
    t('房主刷新后仍记得是代下', h.session.seatList().some(s => s.away && s.colors.join() === '2'));
    const back = client(order[1].name);
    back.session.join(code);
    await settle(20);
    t('本人回来接着自己下', back.session.myColors.join() === '2' && !h.engine.botLevel(2) && !h.session.seatList().some(s => s.away) && sig(back) === sig(h));
    for (const c of [guests[0], guests[2], h]) { humanMove(c); await settle(); }
    await advance(5000);
    t('归还后电脑不再替他走', h.gs.currentPlayer === 2 && back.engine.boardRenderer.isMyTurn());

    // 又离开，直到这一局结束也没回来：下一局不算他
    back.session.leave();
    other.session.leave();   // 旁观的人也走，空出一个位置
    await settle();
    for (const c of [h, guests[0]]) { c.session.requestResign(); await settle(); if (h.gs.gamePhase !== 'playing') break; }
    h.session.startMatch();
    await settle();
    t('没回来的人下一局不上场，也不留代下的电脑', h.gs.gamePhase === 'playing' && !h.session.seatList().some(s => s.bot || s.away || s.key === back.session.key), level(h));
    await leaveAll([...all, other, back, h]);
  }

  // ===== 离开的人自己就叫“电脑3”：之后补电脑仍要分得到名字，否则名册作废 =====
  {
    const { host, guests: [guest], code, all } = await table(2, { start: false, settings: TEAM });
    guest.session.rename('电脑3');
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    guest.session.leave();
    await settle();
    host.session.requestResign();
    await settle();
    host.session.fillBots();
    t('补上的电脑都有名字', host.session.seatList().every(s => typeof s.name === 'string'), host.session.seatList().map(s => s.name).join());
    const viewer = client('name-viewer');
    viewer.session.join(code);
    await settle(20);
    t('后来的人收得到名册', !!viewer.session.roster && viewer.session.seatList().length === host.session.seatList().length);
    await leaveAll([...all, viewer]);
  }

  // ===== 离开前先问：局里才问，并说清后果；点“接着下”就留下 =====
  {
    const { confirmModal } = Utils, asked = [];
    let answer = false;
    Utils.confirmModal = text => { asked.push(text); return Promise.resolve(answer); };
    const { host, guests: [guest], all } = await table(2);
    await guest.session.view.leave();
    await settle();
    t('局里点离开先问，不答应就留下', asked.length === 1 && /电脑替你下/.test(asked[0]) && guest.session.active && !host.session.seatList().some(s => s.away));
    await host.session.view.leave();
    t('房主有人接任时同样说明', asked.length === 2 && /电脑替你下/.test(asked[1]) && host.session.active);
    answer = true;
    await guest.session.view.leave();
    await settle();
    t('答应后离开，由电脑代下', !guest.session.active && host.session.seatList().some(s => s.away));
    answer = false;
    await host.session.view.leave();
    t('没人能接任时说明这一局会没', /这一局就没了/.test(asked.at(-1)) && host.session.active, asked.at(-1));
    await leaveAll(all);

    // 确认框开着时唯一的接任者走了：重新说明后果
    const pair = await table(2);
    asked.length = 0;
    let first = true;
    Utils.confirmModal = async text => {
      asked.push(text);
      if (first) { first = false; pair.guests[0].session.leave(); await settle(); return true; }
      return false;
    };
    await pair.host.session.view.leave();
    t('确认期间没人能接任了：重新问，不直接离开', asked.length === 2 && /电脑替你下/.test(asked[0]) && /这一局就没了/.test(asked[1]) && pair.host.session.active, asked.join(' | '));
    Utils.confirmModal = text => { asked.push(text); return Promise.resolve(answer); };
    await leaveAll(pair.all);

    asked.length = 0;
    const lobby = await table(2, { start: false });
    await lobby.guests[0].session.view.leave();
    t('还没开局时直接离开', asked.length === 0 && !lobby.guests[0].session.active);
    await leaveAll(lobby.all);
    Utils.confirmModal = confirmModal;
  }

  // ===== 有人求和时对手离开：代下的电脑没表过态，不能就这样和了 =====
  {
    const { host, guests: [guest], all } = await table(2);
    guest.session.view.promptDraw = () => new Promise(() => {});
    host.session.requestDraw();
    await settle();
    guest.session.leave();
    await settle();
    t('对手离开不等于同意和棋', host.gs.gamePhase === 'playing' && !host.session.offer);
    await leaveAll(all);
  }

  // ===== 房主主动离开：马上交接，两个人也不会卡住 =====
  for (const bots of [true, false]) {
    const { host, guests: [guest], code, all } = await table(2, { start: false });
    if (bots) host.session.fillBots();
    host.session.startMatch();
    await settle();
    humanMove(host);
    await settle();
    const before = sig(guest), tag = bots ? '两人加两个电脑' : '两人局';
    host.session.leave();
    await settle();
    t(`[${tag}] 房主离开后对方马上接任`, guest.session.isHost && !guest.session._tentative && sig(guest) === before && !host.session.active);
    t(`[${tag}] 原房主的座位由电脑代下`, guest.session.seatList().some(s => s.away && s.colors.includes(0)), level(guest));
    await toHuman(guest);
    if (guest.gs.currentPlayer !== 0) humanMove(guest);
    await advance(5000);
    t(`[${tag}] 对局继续`, guest.gs.moveHistory.length >= 3 && guest.engine.boardRenderer.isMyTurn(), guest.gs.moveHistory.length);
    await advance(OFFLINE_WAIT_MS);
    t(`[${tag}] 接任后一直是房主`, guest.session.isHost);
    const back = client(host.name);
    back.session.join(code);
    await settle(20);
    t(`[${tag}] 原房主回来拿回座位，但不再是房主`, back.session.myColors.includes(0) && !back.session.isHost && guest.session.isHost && sig(back) === sig(guest), back.session.myColors.join());
    await leaveAll([...all, back]);
  }

  // ===== 四人局房主离开：其他人立即跟上，不管谁的消息先到 =====
  for (const late of [false, true]) {
    const { host, guests, all } = await table(4);
    humanMove(host);
    await settle();
    const slow = guests[1], held = [];
    // 指定接任者的消息晚到：此时新房主的名册已经先到了
    if (late) net.drop = m => m.name === 'yield' && m.to === slow.session.selfId && !!held.push(m);
    const oldHost = host.session.selfId;
    host.session.room.leave = async () => { setTimeout(() => net.__drop(oldHost), 99); };   // 真实的库发完消息约 0.1 秒后才断开
    host.session.leave();
    await settle();
    if (late) {
      t('前提：名册先到时还没跟上', held.length === 1 && slow.session.hostId === oldHost);
      net.drop = null;
      net.entry(slow.session.selfId).actions.get('yield').onMessage(held[0].data, { peerId: oldHost });
      await settle();
    }
    const boss = guests[0];
    t(`[通知${late ? '晚到' : '先到'}] 其他人马上认新房主`, boss.session.isHost && guests.every(c => c.session.hostId === boss.session.selfId) && guests.every(c => sig(c) === sig(boss)));
    for (const c of [guests[1], guests[0], guests[2]]) { humanMove(c); await settle(); }
    await botTurn();
    await settle();
    t(`[通知${late ? '晚到' : '先到'}] 走完一圈，原房主的颜色由电脑走`, boss.gs.currentPlayer === 2 && boss.gs.moveHistory.length === 5 && guests.every(c => sig(c) === sig(boss)), boss.gs.moveHistory.length);
    await leaveAll(all);
  }

  // ===== 大厅里房主离开：交给下一位，房间照常能开局；还没收到局面的人不接任 =====
  {
    const { host, guests, all } = await table(3, { start: false });
    host.session.leave();
    await settle();
    const [boss, other] = guests;
    t('大厅里也马上交接', boss.session.isHost && other.session.hostId === boss.session.selfId && boss.session.seatList().length === 2, boss.session.seatList().length);
    boss.session.startMatch();
    await settle();
    t('新房主能开局', boss.session.inProgress() && sig(other) === sig(boss));
    await leaveAll(all);

    const next = await table(2);
    humanMove(next.host);
    await settle();
    let target = null;
    net.drop = m => m.name === 'state' && m.to === target;
    const blank = reload(next.guests[0]);
    target = blank.session.selfId;
    await settle(20);
    next.host.session.leave();
    await settle();
    net.drop = null;
    t('还没收到局面的人不接任', !blank.session.isHost && blank.gs.gamePhase === 'ready');
    await leaveAll([next.host, blank]);
  }

  // ===== 2.6 的页面不认识“离开前交接”：不交给它，按掉线处理 =====
  {
    const { host, guests: [guest], code, all } = await table(2, { start: false });
    const hello = guest.session._sendHello;
    guest.session._sendHello = function () {
      const { send } = this.actHello;
      this.actHello.send = (d, to) => send({ name: d.name, bots: true }, to);
      hello.call(this);
      this.actHello.send = send;
    };
    guest.session.leave();
    await settle();
    guest.session.join(code);
    await settle(20);
    host.session.startMatch();
    await settle();
    host.session.leave();
    await settle();
    t('不把房主交给旧版本页面', !guest.session.isHost && guest.session._hostGone);
    await leaveAll(all);
  }

  // ===== 大厅里房主刷新：各人回到原来的位置，没回来的不占名额 =====
  {
    const { host, guests, all } = await table(3, { start: false });
    host.session.fillBots();
    host.session.removeBot(host.session.seatList()[3].key);
    host.session.swapWithHost(host.session.seatList()[1].key);
    host.session.fillBots();
    await settle();
    const order = c => c.session.seatList().filter(s => s.online).map(s => s.name).join();
    const before = order(host);
    let h = reload(host);
    await settle(20);
    t('大厅里房主刷新后座位顺序不变', order(h) === before && h.session.seatList().length === 4 && order(guests[0]) === before, `${before} -> ${order(h)}`);
    // 房主刷新期间两位朋友都关了页面
    kill(h);
    guests.forEach(kill);
    h = client(host.name);
    h.session.resumeIfAny();
    await settle(20);
    const planned = h.session.plannedColors();
    t('没回来的人不算人数，也不占颜色', h.session.seatList().length === 4 && h.session._lineup().length === 2
      && h.session.seatList().every((s, i) => (planned[i].length > 0) === s.online), JSON.stringify(planned));
    h.session.fillBots();
    h.session.startMatch();
    await settle();
    t('没回来的人开局时不上场，空位由电脑补上', level(h).split(',').filter(x => x !== '-').length === 3 && h.session.seatList().length === 4, level(h));
    await leaveAll([...all, h]);
  }

  // ===== 旧版本页面（2.5 及以前）不认识电脑：接任后没人运行它，所以不能和电脑同局 =====
  {
    const { host, guests: [guest], code, all } = await table(2, { start: false });
    const hello = guest.session._sendHello;
    guest.session._sendHello = function () {   // 旧版本的入座请求只有昵称
      const { send } = this.actHello;
      this.actHello.send = (d, to) => send({ name: d.name }, to);
      hello.call(this);
      this.actHello.send = send;
    };
    guest.session.leave();
    await settle();
    guest.session.join(code);
    await settle(20);
    host.session.fillBots();
    messages.length = 0;
    guest.statuses.length = 0;
    host.session.startMatch();
    await settle();
    t('有旧版本玩家时不能带电脑开局，两边都有提示', !host.session.started && messages.some(m => /旧版本/.test(m)) && guest.statuses.some(s => /更新到新版本/.test(s)), messages.join());
    for (const s of host.session.seatList().filter(x => x.bot)) host.session.removeBot(s.key);
    host.session.startMatch();
    await settle();
    t('不带电脑时旧版本照常能玩', host.session.inProgress() && guest.session.myColors.length === 2);
    host.session.requestResign();
    await settle();
    guest.session.leave();
    await settle();
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    guest.statuses.length = 0;
    guest.session.join(code);
    await settle(20);
    t('旧版本中途进来只能观战，并说明原因', !guest.session.myColors.length && level(host) === '-,normal,normal,normal,-' && guest.statuses.some(s => /旧版本/.test(s)), level(host));
    guest.session.leave();
    await settle();
    const updated = client(guest.name);
    updated.session.join(code);
    await settle(20);
    t('更新后重新进来就接替电脑', updated.session.myColors.join() === '1' && sig(updated) === sig(host), updated.session.myColors.join());
    await leaveAll([...all, updated]);
  }

  // ===== 只有得到承认的房主才替电脑走 =====
  {
    const { host, guests, all } = await table(3, { start: false });
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    for (const c of [host, guests[1], guests[0]]) { humanMove(c); await settle(); }   // 红、绿、蓝；接着轮到黑方电脑
    net.drop = m => m.name === 'update';
    await botTurn();
    await settle();
    t('不是房主的一端不替电脑走，只等房主的消息', host.gs.moveHistory.length === 4 && guests.every(c => c.gs.moveHistory.length === 3),
      all.map(c => c.gs.moveHistory.length).join());
    kill(host);
    net.drop = m => m.name === 'hello';   // 新房主一直等不到别人认账
    await advance(ONLINE_FAILOVER_MS + 3000);
    const boss = guests.find(c => c.session.isHost);
    boss.engine.updateUI();   // 期间界面照常会刷新
    await botTurn();
    t('刚接任、还没人认账时电脑不走', !!boss && boss.session._tentative && boss.gs.currentPlayer === 3 && boss.gs.moveHistory.length === 3);
    net.drop = null;
    await leaveAll(all);
  }

  // ===== 人满后电脑让位；混战与切换规则 =====
  {
    const { host, guests, code, all } = await table(2, { start: false });
    host.session.fillBots();
    const more = [client('m1'), client('m2'), client('m3')];
    for (const c of more) { c.session.join(code); await settle(20); }
    t('大厅里真人进来就顶掉电脑，超过 4 人不留电脑', level(host) === '-,-,-,-,-', level(host));
    host.session.fillBots();
    t('人满时补不了电脑', level(host) === '-,-,-,-,-');
    await leaveAll(more);
    host.session.fillBots();
    t('有人走后可以再补', level(host) === '-,-,normal,normal', level(host));
    host.session.removeBot(host.session.seatList()[3].key);
    t('可以移除电脑', level(host) === '-,-,normal' && host.session.canStart());
    host.session._readSettingsFromUI = () => {};
    host.session.settings.mode = 'ffa';
    host.session.onSettingsChanged();
    await settle();
    t('改成混战时电脑还在', level(guests[0]) === '-,-,normal' && host.session.canStart());
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    humanMove(host);
    await settle();
    await toHuman(host);
    await settle();
    t('联机混战里电脑也会走，两端一致', host.gs.rules.mode === 'ffa' && host.gs.currentPlayer === 1 && sig(guests[0]) === sig(host));
    await leaveAll(all);
  }

  // ===== 房主孤身带电脑时没有真人认账：刷新后仍是房主；冒充电脑座位无效 =====
  {
    const { host, guests: [guest], all } = await table(2, { start: false });
    host.session.fillBots();
    host.session.startMatch();
    await settle();
    const bot = host.session.seatList().find(s => s.bot);
    const before = sig(host);
    guest.session.actIntent.send({ kind: 'move', from: [9, 6], to: [9, 5] }, { target: host.session.selfId });
    guest.session.actRoster.send({ ...guest.session.roster, hostKey: bot.key, term: 99 });
    await settle();
    t('玩家不能替电脑走子，也不能冒充电脑当房主', sig(host) === before && host.session.isHost && guest.session.hostId === host.session.selfId);
    kill(host);
    await advance(ONLINE_FAILOVER_MS * 3);
    t('只剩自己和电脑时不接任，等房主回来', !guest.session.isHost && guest.session.active);
    await leaveAll(all);
  }
});
