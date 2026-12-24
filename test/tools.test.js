/**
 * 构建脚本与版本号：inject-ice / stage-site 都在临时副本里跑，
 * 绝不触碰仓库里真实的 js/utils/ice-secrets.js、.site/。
 */
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const SECRETS = 'js/utils/ice-secrets.js';

function tempCopy(t, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chess4p-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const entry of entries) {
    fs.cpSync(path.join(ROOT, entry), path.join(dir, entry), { recursive: true });
  }
  return dir;
}

const run = (dir, script, env = {}) => spawnSync(process.execPath, [path.join(dir, script)], {
  encoding: 'utf8',
  env: { ...process.env, CHESS4P_TURN_JSON: '', ...env }
});

// ---- inject-ice ----

function injectSetup(t) {
  const dir = tempCopy(t, ['tools/inject-ice.js']);
  fs.mkdirSync(path.join(dir, 'js/utils'), { recursive: true });
  const out = path.join(dir, SECRETS);
  return {
    dir,
    out,
    /** 执行生成的脚本，取它实际挂到 window 上的值 */
    injected() {
      const sandbox = { window: {} };
      vm.runInNewContext(fs.readFileSync(out, 'utf8'), sandbox);
      return JSON.parse(JSON.stringify(sandbox.window.__CHESS4P_TURN__));
    }
  };
}

const SERVERS = [
  { urls: 'stun:stun.relay.example:80' },
  { urls: 'turn:relay.example:443?transport=tcp', username: 'user', credential: 'p//ss]\'"}' }
];

test('inject-ice：环境变量里的 JSON 原样注入，且不打印凭据', t => {
  const s = injectSetup(t);
  const res = run(s.dir, 'tools/inject-ice.js', { CHESS4P_TURN_JSON: JSON.stringify(SERVERS) });
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(s.injected(), SERVERS);
  assert.ok(!(res.stdout + res.stderr).includes('p//ss'));
});

test('inject-ice：支持 Metered.txt 里的 JS 字面量 snippet', t => {
  const s = injectSetup(t);
  fs.writeFileSync(path.join(s.dir, 'Metered.txt'), `
    // Here's your configuration [Metered]
    var myPeerConnection = new RTCPeerConnection({
      iceServers: [
        { urls: "stun:stun.relay.example:80", },
        /* TURN */
        {
          urls: 'turn:relay.example:443?transport=tcp',
          username: "user",
          credential: 'p//ss]\\'"}',
        },
      ],
    });
  `);
  const res = run(s.dir, 'tools/inject-ice.js');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(s.injected(), SERVERS);
});

test('inject-ice：JS 专有转义按 JavaScript 语义解码', t => {
  const s = injectSetup(t);
  fs.writeFileSync(path.join(s.dir, 'Metered.txt'),
    String.raw`iceServers: [{ urls: 'turn:relay.example:443', username: "u\x41", credential: 'p\x40ss\'\u0021\u{40}' }]`);
  const res = run(s.dir, 'tools/inject-ice.js');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(s.injected(), [{ urls: 'turn:relay.example:443', username: 'uA', credential: "p@ss'!@" }]);
});

test('inject-ice：非空但不合法的来源 → 退出码 1，不产出坏 JS', t => {
  const turn = '{urls:"turn:a.example:80",username:"u",credential:"topsecret"}';
  const invalid = {
    缺逗号: `[{urls:"turn:a.example:80" username:"u",credential:"topsecret"}]`,
    缺右括号: `[${turn}`,
    多余右括号: `[${turn}], ${turn}]`,
    夹带代码: `[${turn}]; alert(1)`,
    值是表达式: `[{urls:"turn:a.example:80",username:"u",credential:atob("topsecret")}]`,
    TURN缺凭据: `[{urls:"turn:a.example:80"}]`,
    八进制转义: String.raw`[{urls:'turn:a.example:80',username:'u',credential:'topsecret\100'}]`,
    写坏的转义: String.raw`[{urls:'turn:a.example:80',username:'u',credential:'topsecret\xZZ'}]`,
    urls不是地址: `[{urls:"a.example"}]`,
    不是数组: turn
  };
  const s = injectSetup(t);
  for (const [name, source] of Object.entries(invalid)) {
    const res = run(s.dir, 'tools/inject-ice.js', { CHESS4P_TURN_JSON: source });
    assert.strictEqual(res.status, 1, name);
    assert.ok(!fs.existsSync(s.out), name);
    assert.ok(!(res.stdout + res.stderr).includes('topsecret'), name);
  }
});

test('inject-ice：没有来源时写空列表，不把旧凭据带进发布产物', t => {
  const s = injectSetup(t);
  fs.writeFileSync(s.out, 'window.__CHESS4P_TURN__ = [{urls:"turn:stale.example",username:"u",credential:"c"}];\n');
  const res = run(s.dir, 'tools/inject-ice.js');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.deepStrictEqual(s.injected(), []);
});

// ---- 版本号 ----

test('版本号：package.json 与 package-lock.json 一致', () => {
  const { version } = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.strictEqual(lock.version, version);
  assert.strictEqual(lock.packages[''].version, version);
});

// ---- 暂存脚本 ----

const RUNTIME = ['index.html', 'manifest.json', 'package.json', 'service-worker.js', 'js', 'styles', 'vendor', 'assets/icons'];

function stagingCopy(t) {
  const dir = tempCopy(t, [...RUNTIME, 'tools']);
  fs.writeFileSync(path.join(dir, SECRETS), 'window.__CHESS4P_TURN__ = [];\n');
  return dir;
}

test('stage-site：index.html / manifest / PRECACHE 引用的文件齐全', t => {
  const dir = stagingCopy(t);
  const res = run(dir, 'tools/stage-site.js');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.site/index.html')));
  const { version } = JSON.parse(read('package.json'));
  assert.ok(fs.readFileSync(path.join(dir, '.site/service-worker.js'), 'utf8').includes(`CACHE_PREFIX + '${version}'`), '缓存名应带版本号');
});

// ---- vendor 快照 ----

test('vendor/trystero：可加载、API 齐全，许可头的版本与 devDependencies 一致', () => {
  const code = read('vendor/trystero.nostr.iife.js');
  const api = new Function(`${code}\nreturn Trystero;`)();
  assert.strictEqual(typeof api.joinRoom, 'function');
  assert.strictEqual(typeof api.selfId, 'string');

  const { devDependencies } = JSON.parse(read('package.json'));
  const banner = code.slice(0, code.indexOf('*/'));
  for (const name of ['trystero', '@noble/secp256k1']) {
    assert.ok(banner.includes(` ${name}@${devDependencies[name]} - Copyright`), name);
  }
  assert.match(banner, /Permission is hereby granted/);
});

test('vendor/trystero：信令事件的时间按校正值走', async () => {
  const api = new Function(`${read('vendor/trystero.nostr.iife.js')}\nreturn Trystero;`)();
  const stamp = async () => JSON.parse(await api.createEvent('topic', 'x'))[1].created_at;
  const now = Math.floor(Date.now() / 1000);
  api.setClockOffset(47 * 60 * 1000);
  assert.ok(Math.abs(await stamp() - now - 47 * 60) <= 2);
  api.setClockOffset(0);
  assert.ok(Math.abs(await stamp() - now) <= 2);
});
