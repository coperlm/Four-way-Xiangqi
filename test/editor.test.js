/**
 * 摆棋与自定开局：能放在哪、局面检查、开局、存档、回放、从回放接着下。
 * 运行: node test/editor.test.js
 */
const S = require('./_sim');
const { client, table, leaveAll, advance, settle, t, run, legalMoves, makeRng, store, sig } = S;

const said = [];
Utils.showMessage = text => said.push(text);
Utils.showBanner = (head, player) => said.push(`${head}:${player}`);
Utils.confirmModal = () => Promise.resolve(true);

const KINGS = [[0, 9, 'king', 0, 0], [9, 0, 'king', 1, 0], [9, 9, 'king', 2, 0], [0, 0, 'king', 3, 0]];
const start = (pieces, cp = 0) => ({ pieces, cp });
const FFA = { mode: 'ffa' }, LAST = { mode: 'team', victory: 'last_team' };
const pieces = c => JSON.stringify(c.gs.pieceList());
const play = (c, ...m) => c.engine.perform({ type: 'move', from: m.slice(0, 2), to: m.slice(2) });

run('摆棋测试', async () => {
  // ===== 能放的位置：实战走得到的都能放，走不到的都不能 =====
  {
    const rng = makeRng(11);
    let outside = 0, seen = 0;
    for (let g = 0; g < 30; g++) {
      const c = client();
      c.engine.newGame(FFA);
      for (let i = 0; i < 150 && c.gs.gamePhase === 'playing'; i++) {
        const moves = legalMoves(c);
        play(c, ...moves[Math.floor(rng() * moves.length)]);
        for (const [x, y, type, player, facing] of c.gs.pieceList()) {
          seen++;
          if (!StartPosition.spots(player, type, facing).has(x * 10 + y)) outside++;
        }
        if (c.gs.gamePhase === 'playing' && StartPosition.problem(StartPosition.of(c.gs), 'ffa')) outside++;
      }
    }
    t('随机对局里出现过的位置都算能放', outside === 0 && seen > 50000, `${outside}/${seen}`);
    const size = (...a) => StartPosition.spots(...a).size;
    t('将 9 格、士 5 格、车马炮全盘', size(0, 'king', 0) === 9 && size(1, 'advisor', 0) === 5 && size(2, 'rook', 0) === 100 && size(3, 'horse', 0) === 100 && size(0, 'cannon', 0) === 100);
    t('象只在本方的田字点', size(0, 'elephant', 0) < 10 && [...StartPosition.spots(0, 'elephant', 0)].every(n => Utils.isInPlayerArea(n / 10 | 0, n % 10, 0)));
    t('朝上的红兵到不了起点下方', !StartPosition.spots(0, 'pawn', 'up').has(7) && !StartPosition.spots(0, 'pawn', 'up').has(27) && StartPosition.spots(0, 'pawn', 'up').has(6));
  }

  // ===== 局面检查 =====
  {
    const why = (p, cp, mode) => StartPosition.problem(start(p, cp), mode);
    t('标准开局没有问题', StartPosition.problem(StartPosition.standard(), 'team') === null && StartPosition.isStandard(StartPosition.standard()));
    t('缺将帅', /黑方还没有将/.test(why([KINGS[0], KINGS[1], [5, 5, 'rook', 3, 0]])));
    t('只有一方', /至少要摆两方/.test(why([KINGS[0]])));
    t('先走的一方不在盘上', /绿方不在盘上/.test(why([KINGS[0], KINGS[3]], 2)));
    t('组队时两边都要有人；混战不要求', /两队都要有/.test(why([KINGS[0], KINGS[1]], 0, 'team')) && why([KINGS[0], KINGS[1]], 0, 'ffa') === null && why([KINGS[0], KINGS[1]], 0) === null);
    const bad = {
      '走不到的位置': [...KINGS, [5, 5, 'advisor', 0, 0]], '同一格两枚': [...KINGS, [4, 4, 'rook', 0, 0], [4, 4, 'rook', 1, 0]],
      '多出来的车': [...KINGS, [4, 4, 'rook', 0, 0], [4, 5, 'rook', 0, 0]], '兵的朝向不对': [...KINGS, [0, 5, 'pawn', 0, 'down']],
      '兵没有朝向': [...KINGS, [0, 5, 'pawn', 0, 0]], '越界': [...KINGS, [10, 0, 'rook', 0, 0]], '不是整数': [...KINGS, [1.5, 0, 'rook', 0, 0]],
      '未知棋子': [...KINGS, [4, 4, 'queen', 0, 0]], '颜色是字符串': [...KINGS, [4, 4, 'rook', '0', 0]], '不是数组': [...KINGS, { x: 1 }], '原型属性': [...KINGS, [4, 4, 'constructor', 0, 0]]
    };
    for (const [name, p] of Object.entries(bad)) t(`拒绝：${name}`, why(p) === '局面数据无效', why(p));
    for (const junk of [null, {}, { pieces: 'x', cp: 0 }, { pieces: KINGS, cp: 7 }, { pieces: KINGS }]) t('拒绝残缺数据', StartPosition.problem(junk) === '局面数据无效');
  }

  // ===== 编辑器操作 =====
  {
    const c = client(), e = c.editor, live = pieces(c);
    c.engine.newGame(LAST);
    play(c, 0, 6, 0, 5);
    const before = sig(c), at = (x, y) => e.state.getPiece(x, y);
    e.enter(StartPosition.standard());
    t('摆棋时不能走实时对局', c.engine.canAct() === false && c.engine.requestMove(9, 6, 9, 5) === undefined && sig(c) === before);
    e._change([], 0);
    t('清空后提示要摆将帅', e.state.pieceList().length === 0);
    const kind = (color, type, facing = 0) => StartPosition.kinds(color).find(k => k.type === type && k.facing === facing);
    const put = (color, type, x, y, facing) => { e.color = color; e._hold(null); e.take(kind(color, type, facing)); e.tap(x, y); };
    put(0, 'king', 0, 9);
    put(3, 'king', 1, 1);
    t('从盒子放到盘上', at(0, 9).type === 'king' && at(1, 1).player === 3);
    put(0, 'king', 1, 9);
    t('盒子里没有了就放不出第二个', at(1, 9) === null && e.state.pieceCounts[0] === 1, e.state.pieceCounts[0]);
    said.length = 0;
    put(0, 'rook', 4, 4);
    e.tap(4, 4);
    e.tap(6, 6);
    t('盘上的棋子可以移动', at(4, 4) === null && at(6, 6).type === 'rook');
    e.tap(1, 1);
    e.tap(5, 5);
    t('放不到的位置会说明，棋子不动', at(5, 5) === null && at(1, 1).type === 'king' && said.some(m => /只能放在/.test(m)), said.join());
    e._hold(null);
    put(0, 'pawn', 0, 6, 'up');
    t('一样的兵接着摆', e.state.selectedPiece && e.state.selectedPiece.piece.type === 'pawn');
    e.tap(2, 6);
    t('两枚都摆完就放下', e.state.selectedPiece === null && at(2, 6).facing === 'up' && at(0, 6).facing === 'up');
    e.pick(6, 6);
    e.remove();
    t('拿掉', at(6, 6) === null);
    e.undo();
    t('撤销恢复拿掉的车', at(6, 6) && at(6, 6).type === 'rook');
    e.undo(); e.undo(); e.undo();
    t('一直撤销到更早', at(0, 6) === null && at(4, 4) && at(4, 4).type === 'rook', JSON.stringify(e.state.pieceList()));
    e.exit();
    t('取消后实时对局原样', sig(c) === before && c.engine.canAct() && c.engine.boardRenderer.gameState === c.gs && live !== null);
    t('退出后能继续走', play(c, 9, 6, 9, 5));
  }

  // ===== 用摆好的局面开局 =====
  {
    const c = client();
    const s = start([KINGS[0], KINGS[3], [4, 5, 'rook', 0, 0], [5, 2, 'cannon', 3, 0]], 3);
    c.engine.newGame(LAST, [], {}, s);
    t('没有将帅的颜色不上场', c.gs.outOfPlay.join() === '1,2' && c.gs.gamePhase === 'playing' && c.gs.currentPlayer === 3 && c.gs.turn === 1);
    t('棋子数对', c.gs.pieceCounts[0] === 2 && c.gs.pieceCounts[1] === 0 && c.gs.pieceCounts[3] === 2);
    t('轮流走，跳过不在场的', play(c, 5, 2, 5, 3) && c.gs.currentPlayer === 0 && play(c, 4, 5, 4, 0) && c.gs.currentPlayer === 3);
    const b = client(c.name);
    t('存档恢复后仍是这个开局', b.engine.persistence.restoreGameState(b.engine, b.engine.persistence.loadGameState()) && sig(b) === sig(c) && JSON.stringify(b.gs.start) === JSON.stringify(s));

    const text = c.replay.exportText(), data = c.replay.parse(text);
    t('回放带上开局局面', JSON.stringify(data.start) === JSON.stringify(s) && c.replay.verify(data));
    const viewer = client();
    viewer.replay.enter(data);
    t('回放从这个局面开始', JSON.stringify(viewer.replay.state.pieceList().map(String).sort()) === JSON.stringify(s.pieces.map(String).sort()));
    viewer.replay.goto(2);
    t('回放到末尾与对局一致', JSON.stringify(viewer.replay.state.pieceList()) === pieces(c));
    viewer.replay.exit();

    c.engine.newGame(LAST);
    t('再开标准局不受影响', c.gs.start === null && c.gs.pieceList().length === 40 && c.gs.outOfPlay.length === 0);
    t('标准局的存档和回放不带多余字段', !('start' in JSON.parse(JSON.stringify(c.gs.serialize()))));

    const broken = JSON.parse(store.get(c.engine.persistence.storageKey));
    broken.game.start = start([KINGS[0]]);
    const logError = console.error;
    console.error = () => {};
    t('存档里的开局局面不合法时拒绝恢复', b.engine.persistence.restoreGameState(b.engine, broken) === false);
    console.error = logError;
    const forged = JSON.parse(atob(text.split('.')[0]));
    forged.s = start([...KINGS, [5, 5, 'advisor', 0, 0]]);
    const body = btoa(JSON.stringify(forged));
    let refused = false;
    try { c.replay.parse(`${body}.${c.replay._sign(body)}`); } catch (e) { refused = true; }
    t('回放里的开局局面不合法时拒绝导入', refused);
  }

  // ===== 一开局就被将军 / 无子可动 =====
  {
    const c = client();
    said.length = 0;
    c.engine.newGame(LAST, [], {}, start([KINGS[0], KINGS[3], [0, 5, 'rook', 0, 0]], 3));
    t('一开局就被将军会提示', said.includes('将军:3') && c.gs.gamePhase === 'playing', said.join());
    said.length = 0;
    c.engine.newGame(LAST, [], {}, start([...KINGS.slice(0, 2), KINGS[2], [5, 5, 'rook', 1, 0]], 2));
    t('普通开局不误报', !said.some(m => /将军|困毙/.test(m)), said.join());

    // 先走的一方一步都走不了：开局即终局。上一局也是下完的，结算照样要弹
    const blocked = start([...KINGS, [1, 0, 'horse', 2, 0], [0, 1, 'rook', 2, 0]], 3);   // 黑将的两个出口被队友占住
    c.engine.newGame({ mode: 'team' });
    c.engine.perform({ type: 'draw' });
    await advance(1000);
    const shown = c.results.length;
    c.engine.newGame({ mode: 'team' }, [], {}, blocked);
    await advance(1000);
    t('开局即终局时也弹结算，用时从零算', c.gs.gamePhase === 'finished' && c.gs.winner === 'TEAM1' && c.results.length === shown + 1 && c.engine.getGameDuration() === '0分0秒',
      `${c.gs.gamePhase} ${c.gs.winner} ${c.results.length - shown} ${c.engine.getGameDuration()}`);
  }

  // ===== 对电脑：从摆好的局面开始，电脑正常走，走法都合规 =====
  {
    const rng = makeRng(5);
    let finished = 0, stuck = 0, positions = 0;
    for (let g = 0; g < 40; g++) {
      const colors = [0, 1, 2, 3].filter(k => k === 0 || k === 2 || rng() < 0.5);
      const taken = new Set(), list = [];
      for (const color of colors) {
        for (const k of StartPosition.kinds(color)) {
          for (let i = 0; i < k.count; i++) {
            if (k.type !== 'king' && rng() < 0.45) continue;
            const free = [...StartPosition.spots(color, k.type, k.facing)].filter(n => !taken.has(n));
            const n = free[Math.floor(rng() * free.length)];
            taken.add(n);
            list.push([n / 10 | 0, n % 10, k.type, color, k.facing]);
          }
        }
      }
      const s = start(list, colors[Math.floor(rng() * colors.length)]), rules = g % 2 ? FFA : LAST;
      if (StartPosition.problem(s, rules.mode)) { stuck++; continue; }
      const c = client();
      c.engine.newGame(rules, [], {}, s);
      for (let i = 0; i < 200 && c.gs.gamePhase === 'playing'; i++) {
        const { from, to } = Bot.choose(c.gs, 'easy', rng);
        if (!play(c, ...from, ...to)) { stuck++; break; }
        const bad = S.invariant(c.gs);
        if (bad) { stuck++; break; }
        positions++;
      }
      if (c.gs.gamePhase === 'finished') finished++;
      if (c.gs.moveHistory.length) {
        const v = client();
        v.replay.enter(v.replay.parse(c.replay.exportText()));
        v.replay.goto(9999);
        if (JSON.stringify(v.replay.state.pieceList()) !== pieces(c)) stuck++;
      }
    }
    t('随机摆的 40 个局面：电脑都能正常下，回放还原一致', stuck === 0 && finished > 20, JSON.stringify({ stuck, finished, positions }));
  }

  // ===== 从回放接着下 =====
  {
    const c = client();
    c.engine.newGame(LAST);
    play(c, 0, 6, 0, 5); play(c, 9, 6, 9, 5); play(c, 9, 3, 9, 4);
    const v = client(), got = [];
    const ui = window.gameInterface = { useStart: (...a) => got.push(a), closeReplay() {}, openSetup() {}, closeModalById() {} };
    v.replay.enter(v.replay.parse(c.replay.exportText()));
    v.replay.goto(2);
    v.replay.playFromHere();
    t('从第 2 手接着下：蓝方先走，规则沿用', got.length === 1 && got[0][0].cp === 1 && got[0][1].victory === 'last_team' && !v.replay.active, JSON.stringify(got.map(g => g[1])));
    v.engine.newGame(got[0][1], [], {}, got[0][0]);
    t('接着下的局面就是那一手', v.gs.getPiece(9, 5).type === 'pawn' && v.gs.getPiece(9, 3) && v.gs.currentPlayer === 1 && play(v, 9, 3, 9, 4));
    got.length = 0;
    v.replay.enter(v.replay.parse(c.replay.exportText()));
    v.replay.playFromHere();
    t('从第 0 手接着下就是标准开局', got[0][0] === null);

    // 已经分出胜负的那一手不能接着下
    const f = client();
    f.engine.newGame(LAST);
    play(f, 0, 6, 0, 5);
    f.engine.perform({ type: 'resign', colors: [2, 3] });
    got.length = 0;
    said.length = 0;
    v.replay.enter(v.replay.parse(f.replay.exportText()));
    v.replay.goto(1);
    v.replay.playFromHere();
    t('对手都出局了：说明原因，留在回放里', got.length === 0 && v.replay.active && said.some(m => /不能接着下/.test(m)), said.join());
    v.replay.exit();

    // 有人在自己的回合认输：回放里轮到谁走、谁出局，都和当时的对局一致
    const rng = makeRng(9);
    let wrong = 0, checked = 0;
    for (let g = 0; g < 30; g++) {
      const live = client(), turns = [];
      live.engine.newGame(FFA);
      const note = () => { turns[live.gs.moveHistory.length] = [live.gs.currentPlayer, live.gs.eliminationOrder.join()].join('/'); };
      note();
      for (let i = 0; i < 60 && live.gs.gamePhase === 'playing'; i++) {
        if (rng() < 0.05) live.engine.perform({ type: 'resign', colors: [rng() < 0.6 ? live.gs.currentPlayer : Math.floor(rng() * 4)] });
        else { const moves = legalMoves(live); play(live, ...moves[Math.floor(rng() * moves.length)]); }
        if (live.gs.gamePhase === 'playing') note();
      }
      if (!live.gs.moveHistory.length) continue;
      if (live.gs.gamePhase === 'finished') turns.length = Math.min(turns.length, live.gs.moveHistory.length);   // 终局那一手没有下一家
      const text = v.replay.parse(live.replay.exportText());
      for (let i = 0; i < turns.length; i++) {
        const s = v.replay._stateAt(i, text);
        checked++;
        if ([s.currentPlayer, s.eliminationOrder.join()].join('/') !== turns[i]) wrong++;
      }
    }
    t('有人认输后，回放里轮到谁走、谁出局都对', wrong === 0 && checked > 600, `${wrong}/${checked}`);

    // 混战回放接着下：不把混战固定的胜利条件带进以后的组队设置；文件里的规则先规整
    const r = client();
    r.session.adoptRules({ mode: 'ffa', victory: 'last_team', friendlyFire: false });
    t('混战的胜利条件不带进组队设置', r.session.settings.mode === 'ffa' && r.session.settings.victory === 'any_king');
    const odd = JSON.parse(atob(c.replay.exportText().split('.')[0]));
    odd.r = { m: 'nonsense', v: 7 };
    const oddBody = btoa(JSON.stringify(odd));
    got.length = 0;
    v.replay.enter(v.replay.parse(`${oddBody}.${v.replay._sign(oddBody)}`));
    v.replay.playFromHere();
    t('回放文件里的规则不合法时按默认规则', JSON.stringify(got[0][1]) === JSON.stringify(Config.DEFAULT_RULES), JSON.stringify(got[0][1]));

    // 联机房间里不能换开局：说明原因，不动房间的规则
    {
      delete window.gameInterface;   // 建房会用到完整的界面
      const { host, all } = await table(2, { start: false, settings: LAST });
      window.gameInterface = ui;
      got.length = 0;
      said.length = 0;
      host.replay.enter(host.replay.parse(c.replay.exportText()));
      host.replay.playFromHere();
      t('联机房间里不能从回放接着下，规则不变', got.length === 0 && host.session.settings.victory === 'last_team' && said.some(m => /联机房间里不能/.test(m)), said.join());
      delete window.gameInterface;
      await leaveAll(all);
      window.gameInterface = ui;
    }

    // 摆棋、回放互相让开
    v.editor.enter(StartPosition.standard());
    v.replay.enter(v.replay.parse(c.replay.exportText()));
    t('摆棋时打开回放：摆棋退出', !v.editor.active && v.replay.active && v.engine.overlay === v.replay);
    v.editor.enter(StartPosition.standard());
    t('回放时开始摆棋：回放退出', v.editor.active && !v.replay.active);
    v.engine.newGame(LAST);
    t('开新局时退出摆棋', !v.editor.active && v.gs.gamePhase === 'playing');
    delete window.gameInterface;
  }

  // ===== 联机：对方正在摆棋时开局，摆棋让开；电脑在本地摆棋期间暂停 =====
  {
    const { host, guests: [guest], all } = await table(2, { start: false });
    guest.editor.enter(StartPosition.standard());
    host.session.startMatch();
    await settle();
    t('联机开局时退出摆棋', !guest.editor.active && guest.gs.gamePhase === 'playing' && guest.engine.boardRenderer.gameState === guest.gs);
    await leaveAll(all);

    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES, [], { 0: 'easy', 1: 'easy', 2: 'easy' });
    c.editor.enter(StartPosition.standard());
    await advance(5000);
    t('摆棋期间电脑不走', c.gs.moveHistory.length === 0);
    c.editor.exit();
    await advance(5000);
    t('退出后电脑接着走', c.gs.moveHistory.length === 3 && c.gs.currentPlayer === 3, c.gs.moveHistory.length);
  }
});
