/**
 * 联机与导入数据的对抗测试：恶意房间成员 / 恶意回放文件
 * 运行: node test/security.test.js
 */
const S = require('./_sim');
const { client, table, leaveAll, settle, advance, t, run, sig, net, store, Protocol } = S;

Utils.confirmModal = () => Promise.resolve(true);

/** 一个不走应用代码、可任意发包的房间成员 */
function intruder(code) {
  const room = net.joinRoom({}, code);
  const actions = {};
  const inbox = [];
  for (const name of ['roster', 'state', 'update', 'draw', 'notice', 'kick', 'yield', 'hello', 'intent', 'chat']) {
    actions[name] = room.makeAction(name);
    actions[name].onMessage = (data, ctx) => inbox.push({ name, data, from: ctx.peerId });
  }
  const send = (name, data, target) => actions[name] && actions[name].send(data, target ? { target } : undefined);
  const auth = room.makeAction('auth');
  const secret = Protocol.randomKey();
  const id = Protocol.identity(Trystero);
  const pub = id.publicKey(secret);
  /** 用自己的密钥向某个成员出示身份（与应用的签名内容一致；内存传输没有证书指纹） */
  const prove = target => auth.send({ pub, sig: id.sign(secret, `id|${code}|${room.selfId}|${target}||`) }, { target });
  auth.onMessage = (data, ctx) => inbox.push({ name: 'auth', data, from: ctx.peerId });
  return { room, inbox, send, prove, key: Protocol.seatKey(pub), pub };
}

run('联机安全测试', async () => {
  // ===== 非房主伪造房主消息：一律无效 =====
  {
    const { host, guests: [a, b], all } = await table(3);
    const x = intruder(host.session.roomId);
    await settle();
    const before = [sig(host), sig(a), sig(b)];
    const roster = x.inbox.find(m => m.name === 'roster').data;
    const state = a.session._snapshot();
    x.send('kick', {});
    x.send('update', { term: 1, seq: 1, gameId: a.session.gameId, action: { type: 'resign', colors: [0], reason: 'kicked' }, cp: 1, turn: 2, elapsed: 0 });
    x.send('update', { term: 99, seq: 9e15, gameId: a.session.gameId, action: { type: 'draw' }, cp: 1, turn: 2, elapsed: 0 });
    x.send('state', { ...state, term: 99, seq: 9e15, game: { ...host.gs.serialize(), phase: 'finished' } });
    x.send('draw', { type: 'offer', id: 1, name: 'x', by: '0'.repeat(24) });
    x.send('notice', { text: '假通知' });
    x.send('yield', { to: x.room.selfId, key: x.key });
    x.prove(a.session.selfId);
    x.prove(b.session.selfId);
    x.send('roster', { ...roster, term: 99 });                  // 冒称原房主身份
    x.send('roster', { ...roster, term: 99, hostKey: x.key });  // 用自己的身份自立
    await settle(20);
    t('踢人/动作/快照/让位/名册伪造全部无效', [sig(host), sig(a), sig(b)].every((s, i) => s === before[i]));
    t('玩家仍认原房主', a.session.hostId === host.session.selfId && b.session.hostId === host.session.selfId);
    t('玩家仍在房间', a.session.active && b.session.active);
    t('房主的任期与身份未被改写', host.session.term === 1 && host.session.isHost && host.session.hostId === host.session.selfId);
    await leaveAll(all);
  }

  // ===== 自报颜色、抢座 =====
  {
    const { host, guests: [a], all } = await table(2);
    const x = intruder(host.session.roomId);
    await settle();
    x.send('hello', { name: 'noproof' }, host.session.selfId);
    await settle();
    t('没证明身份的入座请求无效', host.session.participants.length === 2);
    x.prove(host.session.selfId);
    x.send('hello', { name: 'evil', colors: [0, 1, 2, 3] }, host.session.selfId);
    x.send('intent', { kind: 'move', from: [0, 6], to: [0, 5] }, host.session.selfId);
    await settle();
    t('自报颜色无效，不能走别人的子', host.gs.moveHistory.length === 0
      && host.session.participants.every(p => p.name !== 'evil' || p.colors.length === 0));

    // 名册里公开的只有座位键：拿别人的公钥也签不出有效证明
    const y = intruder(host.session.roomId);
    await settle();
    y.room.makeAction('auth').send({ pub: a.session.pub, sig: 'ab'.repeat(64) }, { target: host.session.selfId });
    y.send('hello', { name: 'thief' }, host.session.selfId);
    await settle();
    t('冒充别人身份无效', host.session._byKey(a.session.key).id === a.session.selfId
      && host.session.participants.every(p => p.name !== 'thief'));

    // 对方发给我的真实证明，转给房主也不认（签名绑定了收发双方）
    const proof = y.inbox.find(m => m.name === 'auth' && m.from === a.session.selfId).data;
    y.room.makeAction('auth').send(proof, { target: host.session.selfId });
    y.send('hello', { name: 'replayer' }, host.session.selfId);
    await settle();
    t('转发别人的身份证明无效', host.session.participants.every(p => p.name !== 'replayer'));
    await leaveAll(all);
  }

  // ===== 邀请链接锁定房主：抢先应答的成员骗不了新人 =====
  {
    const { host, all } = await table(2, { start: false });
    const x = intruder(host.session.roomId);
    await settle();
    const copy = x.inbox.find(m => m.name === 'roster').data;
    const guest = client('pinned');
    global.location = { search: host.session.inviteQuery(), pathname: '/' };
    global.history = { replaceState() { global.location.search = ''; } };
    net.drop = m => m.name === 'roster' && m.from === host.session.selfId && m.to === guest.session.selfId;
    guest.session.autoJoinFromUrl();
    await settle();
    x.prove(guest.session.selfId);
    x.send('roster', { ...copy, hostKey: x.key }, guest.session.selfId);
    await settle();
    t('链接指定房主时不认别人', guest.session.hostId === null && !guest.session.roster);
    net.drop = null;
    host.session._sendRoster();
    await settle();
    t('真房主的名册到达后正常入座', guest.session.hostId === host.session.selfId);
    delete global.location;
    delete global.history;
    await leaveAll([...all, guest]);
  }

  // ===== 畸形消息：不崩溃、不卡死、不改变局面 =====
  {
    const { host, guests: [a], all } = await table(2);
    const x = intruder(host.session.roomId);
    await settle();
    x.prove(host.session.selfId);
    x.send('hello', { name: 'n' }, host.session.selfId);
    await settle();
    const before = sig(host);
    const junk = [null, 1, 'x', [], {}, { kind: 'move' }, { kind: 'move', from: [0, 6], to: [8, 6.5] },
      { kind: 'move', from: [0, 6.0001], to: [0, 5] }, { kind: 'move', from: ['0', 6], to: [0, 5] },
      { kind: 'draw-answer', id: -1, accept: 'yes' }, { name: 1 }, { pub: 'zz', sig: {} }];
    for (const data of junk) {
      for (const name of ['intent', 'hello', 'chat', 'roster', 'state', 'update', 'draw', 'notice']) x.send(name, data);
    }
    await settle(20);
    t('畸形消息全部丢弃', sig(host) === before && host.session.participants.length === 3);
    t('坐标非整数不算合法位置', !Utils.isValidPosition(8, 6.5) && !Utils.isValidPosition('1', 1));
    await leaveAll(all);
  }

  // ===== 房主被劫持后的快照/动作仍要过校验 =====
  {
    const { host, guests: [a], all } = await table(2);
    const before = sig(a);
    const state = host.session._snapshot();
    const evil = '<img src=x onerror=alert(1)>';
    const bad = [
      g => { g.moves = [[0, 'pawn', evil, 0, 0, 0, 1, -1, 0, 0]]; },
      g => { g.undos = [[0, 'pawn', evil, 0, 0, 0, 0]]; },
      g => { g.pieces[0][2] = evil; },
      g => { g.winner = evil; },
      g => { g.ranking = [evil]; },
      g => { g.pieces[0][3] = 9; },
      g => { g.cp = 7; }
    ];
    const warn = console.warn;
    console.warn = () => {};
    for (const mutate of bad) {
      const copy = JSON.parse(JSON.stringify(state));
      mutate(copy.game);
      host.session.actState.send(copy);
    }
    await settle();
    console.warn = warn;
    t('含脚本/越界值的快照整体拒收', sig(a) === before);
    await leaveAll(all);
  }

  // ===== 房间容量与字段长度 =====
  {
    const { host, all } = await table(2, { start: false });
    const x = intruder(host.session.roomId);
    await settle();
    const before = host.session.participants.length;
    x.prove(host.session.selfId);
    for (let i = 0; i < 40; i++) x.send('hello', { name: 'x'.repeat(60) + '\u202e' }, host.session.selfId);
    await settle(20);
    t('一个连接只占一个座位', host.session.participants.length === before + 1, host.session.participants.length);
    for (let i = 0; i < 20; i++) {
      const extra = intruder(host.session.roomId);
      await settle();
      extra.prove(host.session.selfId);
      extra.send('hello', { name: 'x'.repeat(60) + '\u202e' }, host.session.selfId);
    }
    await settle(20);
    t('座位数有上限', host.session.participants.length === Protocol.MAX_PARTICIPANTS);
    t('昵称限长且去掉控制字符', host.session.participants.every(p => p.name.length <= 12 && !/\u202e/.test(p.name)));
    t('设置了接收大小上限', net.entry(host.session.selfId).config.maxReceiveBytes === Protocol.MAX_RECEIVE_BYTES);
    await leaveAll(all);
  }

  // ===== 聊天署名按连接身份认定 =====
  {
    const { host, guests: [a], all } = await table(2);
    const x = intruder(host.session.roomId);
    await settle();
    const seen = [];
    a.session.view.appendChat = m => seen.push(m);
    x.send('chat', { text: '你好', name: '房主', color: 0 });
    await settle();
    t('冒名聊天显示为访客', seen.length === 1 && seen[0].name === '访客' && seen[0].color === null, JSON.stringify(seen));
    await leaveAll(all);
  }

  // ===== 回放文件是不可信输入 =====
  {
    const c = client();
    c.engine.newGame(Config.DEFAULT_RULES);
    const make = payload => {
      const body = Buffer.from(JSON.stringify(payload)).toString('base64');
      return body + '.' + sha256Hex(Config.SIGN_SALT + '|' + body);
    };
    const base = { v: 1, r: { m: 'team', v: 'any_king', f: 0 }, moves: [[0, 6, 0, 5]], elim: [], rem: [] };
    const rejected = payload => { try { c.replay.parse(make(payload)); return false; } catch (e) { return true; } };
    const evil = '<img src=x onerror=alert(1)>';
    t('签名正确但坐标含脚本：拒绝', rejected({ ...base, moves: [[evil, 0, 0, 0]] }));
    t('非整数坐标：拒绝', rejected({ ...base, moves: [[0, 6, 8, 6.5]] }));
    t('淘汰记录非法：拒绝', rejected({ ...base, elim: [[9, 0]] }) && rejected({ ...base, elim: [null] }));
    t('移除颜色非法：拒绝', rejected({ ...base, rem: [evil] }));
    t('走子起点无子：导入时拒绝', (() => {
      const data = c.replay.parse(make({ ...base, moves: [[5, 5, 5, 6]] }));
      try { c.replay.enter(data); return false; } catch (e) { return c.replay.active === false; }
    })());
    t('正常文件仍可导入', c.replay.parse(make(base)).moves.length === 1);

    // 正在回放时导入一个走不通的文件：当前回放保持可用
    c.replay.importText(make({ ...base, moves: [[0, 6, 0, 5], [9, 6, 9, 5]] }));
    c.replay.importText(make({ ...base, moves: [[0, 6, 0, 5], [5, 5, 5, 6]] }));
    c.replay.goto(2);
    t('导入失败后原回放仍可翻到末尾', c.replay.active && c.replay.moves.length === 2 && !!c.replay.replayState.getPiece(9, 5));
    c.replay.exit();
  }
});
