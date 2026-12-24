/**
 * server.js：只公开运行时资源，恶意请求不能打挂进程或读到敏感文件。
 * 在临时目录里放一份 server.js + 诱饵敏感文件，保证被拒的是“真实存在”的文件。
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chess4p-server-'));

function put(rel, content = 'SECRET') {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

for (const f of ['server.js', 'tools/runtime-assets.js']) put(f, fs.readFileSync(path.join(ROOT, f)));
put('index.html', '<h1>ok</h1>');
put('js/main.js', '// ok');
put('assets/icons/icon-192.png', 'png');
const SECRETS = ['.git/config', 'Metered.txt', 'release.jks', 'README.md', 'js/.env', 'assets/readme.png'];
SECRETS.forEach(f => put(f));

const server = require(path.join(dir, 'server.js')).createServer();

test.before(() => new Promise(resolve => server.listen(0, '127.0.0.1', resolve)));
test.after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 用 http.request 原样发送路径（fetch 会先把 ".." 归一化掉）
function get(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: rawPath }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('放行运行时资源（含邀请链接的查询串），带 nosniff', async () => {
  for (const url of ['/', '/index.html?room=abcd', '/js/main.js', '/assets/icons/icon-192.png']) {
    const res = await get(url);
    assert.strictEqual(res.status, 200, url);
    assert.strictEqual(res.headers['x-content-type-options'], 'nosniff', url);
  }
});

test('NUL 与非法编码返回 400，且进程仍在服务', async () => {
  for (const url of ['/%00', '/js/%00.js', '/%E0%A4%A', '/%zz']) {
    assert.strictEqual((await get(url)).status, 400, url);
  }
  assert.strictEqual((await get('/')).status, 200);
});

test('敏感文件与目录穿越一律拿不到', async () => {
  const attempts = [
    ...SECRETS.map(f => '/' + f),
    '/server.js',
    '/%2egit/config',
    '/../Metered.txt',
    '/js/../Metered.txt',
    '/js/%2e%2e/Metered.txt',
    '/js/..%2fMetered.txt',
    '/js/..%5cMetered.txt',
    '/js%2f..%2f.git%2fconfig',
    '/%2e%2e/%2e%2e/etc/passwd',
    '//etc/passwd',
    '/js/'
  ];
  for (const url of attempts) {
    const res = await get(url);
    assert.ok(res.status === 403 || res.status === 404, `${url} → ${res.status}`);
    assert.ok(!res.body.includes('SECRET'), url);
  }
});
