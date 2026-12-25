/**
 * 检查联机信令中继是否真的能转发（公共中继会陆续停运或改规则，Config.RELAYS 需要不时更新）。
 * 运行: npm run check:relays              检查 Config.RELAYS
 *       npm run check:relays -- wss://…   检查指定的中继（挑选替补时用）
 *       npm run check:relays -- --min=8   至少 8 个可用就算通过（每周自动检查用，坏一两个不影响联机）
 *
 * 做法与联机库一致：一条连接订阅，另一条连接发一个签过名的临时事件（kind 20000–29999，
 * 按房间散列，所以多试几种），订阅方收到才算可用。全部可用（或达到 --min）时退出码 0，否则 1。
 */
const crypto = require('crypto');
const Config = require('../js/utils/Config.js');

const ROUNDS = 4;
const TIMEOUT_MS = 12000;
const hex = bytes => Buffer.from(bytes).toString('hex');

function probe(url, schnorr, keys) {
  return new Promise(resolve => {
    const started = Date.now();
    const kind = 20000 + crypto.randomInt(10000);
    const topic = crypto.randomBytes(20).toString('hex');
    const sockets = [];
    const finish = why => {
      clearTimeout(timer);
      sockets.forEach(s => s.close());
      resolve({ ok: !why, why, ms: Date.now() - started });
    };
    const timer = setTimeout(() => finish('超时'), TIMEOUT_MS);
    const connect = onMessage => new Promise(open => {
      const socket = new WebSocket(url);
      sockets.push(socket);
      socket.onopen = () => open(socket);
      socket.onerror = () => finish('连不上');
      socket.onmessage = e => {
        let message;
        try { message = JSON.parse(e.data); } catch (err) { finish('回应格式不对'); return; }
        onMessage(message);
      };
    });
    const refused = m => {
      if (m[0] === 'OK' && m[2] === false) finish(m[3]);
      else if (m[0] === 'CLOSED') finish(m[2]);
    };

    (async () => {
      const now = () => Math.floor(Date.now() / 1000);
      let subscribed;
      const ready = new Promise(r => { subscribed = r; });
      const listener = await connect(m => {
        if (m[0] === 'EVENT') finish();
        else if (m[0] === 'EOSE') subscribed();
        else refused(m);
      });
      listener.send(JSON.stringify(['REQ', 'probe', { kinds: [kind], since: now() - 5, '#x': [topic] }]));
      const sender = await connect(refused);
      await ready;
      const event = { pubkey: hex(keys.publicKey), created_at: now(), kind, tags: [['x', topic]], content: 'probe' };
      const id = crypto.createHash('sha256')
        .update(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content])).digest();
      sender.send(JSON.stringify(['EVENT', { ...event, id: hex(id), sig: hex(await schnorr.signAsync(id, keys.secretKey)) }]));
    })();
  });
}

(async () => {
  const { schnorr } = await import('@noble/secp256k1');
  const keys = schnorr.keygen();
  const args = process.argv.slice(2), given = args.filter(a => !a.startsWith('--'));
  const urls = given.length ? given : Config.RELAYS;
  const min = Number((args.find(a => a.startsWith('--min=')) || '').slice(6)) || urls.length;
  const results = new Map(urls.map(url => [url, []]));
  for (let i = 0; i < ROUNDS; i++) {
    await Promise.all(urls.map(async url => results.get(url).push(await probe(url, schnorr, keys))));
  }
  let bad = 0;
  for (const [url, runs] of results) {
    const good = runs.filter(r => r.ok);
    if (good.length < ROUNDS) bad++;
    const slowest = good.length ? `最慢 ${Math.max(...good.map(r => r.ms))}ms` : '';
    const why = [...new Set(runs.filter(r => !r.ok).map(r => r.why))].join('；').slice(0, 90);
    console.log(`${good.length === ROUNDS ? '✓' : '✗'} ${good.length}/${ROUNDS} ${url.padEnd(36)} ${slowest} ${why}`);
  }
  console.log(`\n${urls.length - bad}/${urls.length} 个中继稳定可用`);
  process.exit(urls.length - bad < min ? 1 : 0);
})();
