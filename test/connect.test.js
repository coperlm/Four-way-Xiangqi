/**
 * 联机“加入阶段”回归测试：ICE 配置、找不到房主 / 连不上的反馈、安全上下文
 * 运行: node test/connect.test.js
 */
const S = require('./_sim');
const { OnlineSession, client, settle, advance, leaveAll, t, run, net } = S;

run('联机加入阶段测试', async () => {
  // ---- ICE ----
  const ice = Config.iceServers();
  t('iceServers 非空且每项有 urls', ice.length > 0 && ice.every(s => s.urls));
  t('含国内 STUN', ice.some(s => String(s.urls).includes('stun.qq.com')));
  t('默认未配置 TURN', Config.hasTurnServer() === false);

  // 中继走 UDP 时丢包会让落子卡几秒：有 TCP / TLS 地址就只用它们
  const auth = { username: 'u', credential: 'c' };
  const relays = () => Config.iceServers().slice(ice.length).flatMap(s => s.urls).join(' ');
  Config.turnServers = [
    { urls: 'stun:s.example:80' }, { urls: 'turn:r.example:80', ...auth }, { urls: ['turn:r.example:443', 'turn:r.example:80?transport=tcp'], ...auth },
    { urls: 'turn:r.example:3478?transport=udp', ...auth }, { urls: 'turns:r.example:443?transport=tcp', ...auth }
  ];
  t('中继只用 TCP / TLS 地址', relays() === 'stun:s.example:80 turn:r.example:80?transport=tcp turns:r.example:443?transport=tcp', relays());
  t('筛选后仍带凭据', Config.iceServers().slice(-1)[0].credential === 'c');
  Config.turnServers = [{ urls: 'stun:s.example:80' }, { urls: 'turn:r.example:80', ...auth }];
  t('只有 UDP 中继时照用', relays() === 'stun:s.example:80 turn:r.example:80', relays());
  Config.turnServers = [];

  const host = client();
  host.session.create();
  await settle();
  const cfg = net.entry(host.session.selfId).config;
  t('joinRoom 收到 rtcConfig 与接收上限', cfg.rtcConfig.iceServers.length === ice.length && cfg.maxReceiveBytes > 0);
  t('房主不提示“正在连接房主”', !/正在连接房主/.test(host.session.lobbyHint().text));

  // ---- 房间号不存在 ----
  const lost = client();
  lost.session.join('nobody99');
  await settle();
  t('未收到名册前提示正在连接', /正在连接房主/.test(lost.session.lobbyHint().text));
  await advance(OnlineSession.HOST_WAIT_MS + 100);
  const hint = lost.session.lobbyHint();
  t('超时提示找不到房主与房间号', hint.error === true && /未找到房主/.test(hint.text) && hint.text.includes('nobody99'));
  t('状态行同样提示', /找不到房主/.test(lost.statuses[lost.statuses.length - 1]));

  // ---- 建连失败回调 ----
  const blocked = client();
  blocked.session.join('nobody88');
  await settle();
  const warn = console.warn;
  console.warn = () => {};
  net.entry(blocked.session.selfId).callbacks.onJoinError({ error: 'could not connect after exchanging SDP' });
  let state = blocked.session.lobbyHint();
  t('首次没连上时不报错，只说正在重试', !state.error && /自动重试/.test(state.text), state.text);
  await advance(OnlineSession.HOST_WAIT_MS + 100);
  state = blocked.session.lobbyHint();
  t('到时限仍没连上才报连接失败', state.error && /无法连接到房主/.test(state.text), state.text);

  net.entry(lost.session.selfId).callbacks.onJoinError({ error: 'handshake timed out' });
  console.warn = warn;
  t('提示找不到房主后又发现连不上，换成更具体的说明', /无法连接到房主/.test(lost.session.lobbyHint().text));

  // ---- 已离开的房间迟到的报错 ----
  const moved = client();
  moved.session.join('nobody77');
  await settle();
  const stale = net.entry(moved.session.selfId).callbacks;
  moved.session.join('nobody66');
  await settle();
  stale.onJoinError({ error: 'incorrect room password when decrypting offer' });
  t('离开的房间迟到的报错不影响当前房间', /正在连接房主/.test(moved.session.lobbyHint().text), moved.session.lobbyHint().text);

  // ---- 房主出现后提示清除 ----
  const early = client();
  early.session.join('later234');
  await advance(OnlineSession.HOST_WAIT_MS + 100);
  const late = client();
  late.session._open('later234', true);
  await settle();
  t('房主到场后错误提示消失', !early.session.lobbyHint().error && /当前 2 人/.test(early.session.lobbyHint().text), early.session.lobbyHint().text);

  // ---- 房间号校验 ----
  const bad = client();
  bad.session.join('!!');
  t('非法房间号不建立会话', bad.session.active === false && /房间号无效/.test(bad.statuses[0]));

  // ---- 非安全上下文 ----
  globalThis.isSecureContext = false;
  const insecure = client();
  insecure.session.create();
  t('http 局域网地址下明确提示而非静默失败', insecure.session.active === false && /HTTPS/.test(insecure.statuses[0]));
  delete globalThis.isSecureContext;

  await leaveAll([host, lost, blocked, moved, early, late]);
});
