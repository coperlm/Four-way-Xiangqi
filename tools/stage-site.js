/**
 * 四人象棋 - 构建站点产物
 * 运行: npm run stage:site   （deploy-pages.yml 在注入凭据之后调用；输出到 .site/，不入库）
 *
 * - 按 index.html 里 defer 脚本的顺序合并压缩成 js/app.js，样式一并压缩
 * - 只包含运行时需要的文件（Pages 默认会发布整个仓库）
 * - 给 Service Worker 写入缓存清单和“版本号-内容摘要”：内容变了用户就会收到更新，
 *   只换了中继凭据（js/net/turn.json）则不会
 * - 校验引用的本地文件都在，漏一个就报错退出，避免上线才发现 404
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { FILES, DIRS } = require('./runtime-assets');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, '.site');
const TURN = 'js/net/turn.json';
const VENDOR = 'vendor/trystero.nostr.iife.js';   // 联机时才加载，页面里没有引用
const DEFERRED = /[ \t]*<script defer src="([^"]+)"><\/script>\r?\n/g;

const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

/** 替换恰好出现一次的内容；结构变了就报错，不产出半成品 */
function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`找不到（或不唯一）：${from}`);
  return text.replace(from, () => to);
}

function renderWorker(source, build, precache) {
  return replaceOnce(replaceOnce(source, "const BUILD = 'dev';", `const BUILD = ${JSON.stringify(build)};`),
    'const PRECACHE = [];', `const PRECACHE = ${JSON.stringify(precache)};`);
}

const integrity = content => 'sha256-' + crypto.createHash('sha256').update(content).digest('base64');

/** 页面里引用的本地文件 */
function htmlRefs(html) {
  return [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]).filter(u => !/^(?:[a-z]+:|\/\/|#)/i.test(u));
}

/** 样式里引用的本地文件（木纹、字体），路径相对站点根 */
function cssRefs(css) {
  return [...css.matchAll(/url\("?(\.\.\/[^")]+)"?\)/g)].map(m => path.posix.join('styles', m[1]));
}

function listFiles(dir, prefix = '') {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(e => {
    const rel = prefix + e.name;
    return e.isDirectory() ? listFiles(dir, rel + '/') : [rel];
  }).sort();
}

function main() {
  const { transformSync } = require('esbuild');
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(OUT, rel)), { recursive: true });
    fs.writeFileSync(path.join(OUT, rel), content);
  };
  fs.rmSync(OUT, { recursive: true, force: true });
  if (!fs.existsSync(path.join(ROOT, TURN))) {
    console.error('[stage-site] ✗ 缺少 js/net/turn.json：先跑 `npm run inject:ice`');
    process.exit(1);
  }

  for (const f of FILES) write(f, fs.readFileSync(path.join(ROOT, f)));
  for (const d of DIRS.filter(d => d !== 'js' && d !== 'styles')) fs.cpSync(path.join(ROOT, d), path.join(OUT, d), { recursive: true });
  for (const f of ['js/boot.js', TURN]) write(f, fs.readFileSync(path.join(ROOT, f)));

  // 顶层声明是各文件共用的全局名：不指定 format，esbuild 就不会改它们的名字
  let html = read('index.html');
  const scripts = [...html.matchAll(DEFERRED)].map(m => m[1]);
  if (!scripts.length) throw new Error('index.html 里找不到 defer 脚本（结构变了？）');
  const app = transformSync(scripts.map(read).join('\n;\n'), {
    minify: true, charset: 'utf8', target: 'es2022', sourcemap: true, sourcefile: 'app.src.js'
  });
  write('js/app.js', `${app.code}//# sourceMappingURL=app.js.map\n`);
  write('js/app.js.map', app.map);
  const css = read('styles/style.css');
  write('styles/style.css', transformSync(css, { loader: 'css', minify: true, charset: 'utf8' }).code);

  const { version } = JSON.parse(read('package.json'));
  let bundled = false;
  html = html.replace(DEFERRED, () => {
    if (bundled) return '';
    bundled = true;
    return '    <script defer src="js/app.js"></script>\n';
  });
  html = replaceOnce(html, '<span id="appVersion"></span>', `<span id="appVersion">v${version}</span>`);
  write('index.html', html.replace(/[ \t]*<!--[\s\S]*?-->\r?\n?/g, ''));

  const precache = ['./', ...new Set([...htmlRefs(html), ...cssRefs(css), VENDOR])];
  const wanted = [...precache.slice(1), ...JSON.parse(read('manifest.json')).icons.map(i => i.src)];
  const missing = wanted.filter(f => !fs.existsSync(path.join(OUT, f)));
  if (missing.length) {
    console.error('[stage-site] ✗ 产物缺少被引用的文件，已放弃：\n' + missing.map(m => '   - ' + m).join('\n'));
    fs.rmSync(OUT, { recursive: true, force: true });
    process.exit(1);
  }

  const digest = crypto.createHash('sha256');
  for (const f of listFiles(OUT)) if (f !== TURN) digest.update(f + '\0').update(fs.readFileSync(path.join(OUT, f)));
  const build = `${version}-${digest.digest('hex').slice(0, 8)}`;
  const entries = precache.map(f => [f, integrity(fs.readFileSync(path.join(OUT, f === './' ? 'index.html' : f)))]);
  write('service-worker.js', renderWorker(read('service-worker.js'), build, entries));

  const kb = f => (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0) + ' KB';
  console.log(`[stage-site] 已构建到 .site/（${build}）：js ${kb('js/app.js')}，css ${kb('styles/style.css')}`);
}

module.exports = { renderWorker, integrity };

if (require.main === module) main();
