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
  window.__CHESS4P_TURN__ = [{ urls: 'turn:relay.example:443', username: 'u', credential: 'c' }];
  t('注入的 TURN 被合并识别', Config.iceServers().some(s => String(s.urls).includes('relay.example')) && Config.hasTurnServer());
  delete window.__CHESS4P_TURN__;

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
  console.warn = warn;
  t('建连失败给出专门提示', /无法连接到房主/.test(blocked.session.lobbyHint().text));
  await advance(OnlineSession.HOST_WAIT_MS + 100);
  t('超时不覆盖更具体的提示', /无法连接到房主/.test(blocked.session.lobbyHint().text));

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

  await leaveAll([host, lost, blocked, early, late]);
});
