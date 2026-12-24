/**
 * 重建 vendor/trystero.nostr.iife.js —— 联机信令库，打进仓库以便免 CDN、可离线。
 * 运行: npm ci && npm run vendor:trystero
 * 升级: TRYSTERO_VERSION=x.y.z ESBUILD_VERSION=x.y.z SECP256K1_VERSION=x.y.z npm run vendor:trystero
 *       （确认无误后同步改下面的默认值与 package.json 的 devDependencies）
 *
 * 为什么锁定版本：这个文件是**快照**，它决定了联机协议可用的 API
 * （joinRoom 的第 3 个 callbacks 参数 / turnConfig / onJoinError 等）。随便换个版本
 * 可能静默改掉行为，所以重建后、写盘前会校验这几个 API 仍在产物里。
 *
 * 注意：升级后必须重新跑一遍 `npm test` + `npm run e2e` 再提交（真浏览器 E2E 用的
 * 是 test/e2e/transport.js 桩，覆盖不到本文件，但联机行为要靠上面的单测兜）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'vendor/trystero.nostr.iife.js');
const PINS = {
  trystero: process.env.TRYSTERO_VERSION || '0.26.0',
  esbuild: process.env.ESBUILD_VERSION || '0.28.2',
  // trystero 只声明 ^3.2.0，不锁的话产物会随 secp256k1 发版而漂移
  '@noble/secp256k1': process.env.SECP256K1_VERSION || '3.2.0'
};

const readPkg = dir => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

const stale = Object.entries(PINS).filter(([name, v]) => readPkg(`node_modules/${name}`)?.version !== v);
if (stale.length) {
  execSync(`npm i --no-save ${stale.map(([name, v]) => `${name}@${v}`).join(' ')}`, { cwd: ROOT, stdio: 'inherit' });
}

const result = require(path.join(ROOT, 'node_modules/esbuild')).buildSync({
  absWorkingDir: ROOT,
  // 联机库之外再导出 schnorr：应用用它做身份签名（trystero 本来就打包了同一份实现）
  stdin: {
    contents: "export * from './node_modules/trystero/dist/index.mjs';\n"
      + "export { schnorr, hashes, etc } from '@noble/secp256k1';\n",
    resolveDir: ROOT,
    sourcefile: 'entry.mjs'
  },
  bundle: true,
  format: 'iife',
  globalName: 'Trystero',
  minify: true,
  legalComments: 'none', // 许可声明统一放在文件头
  metafile: true,
  write: false
});

/** 文件头：实际打进产物的每个包的版本与版权行 + MIT 许可全文 */
function banner() {
  const dirs = [...new Set(Object.keys(result.metafile.inputs)
    .filter(file => file.includes('node_modules/'))
    .map(file => file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]))].sort();
  let permission = '';
  const packages = dirs.map(dir => {
    const pkg = readPkg(dir);
    const license = fs.readFileSync(path.join(ROOT, dir, 'LICENSE'), 'utf8').replace(/\r/g, '');
    const copyright = license.match(/^Copyright .*$/m);
    if (pkg.license !== 'MIT' || !copyright) {
      throw new Error(`${pkg.name} 不是预期的 MIT 许可，请人工确认后再更新本脚本`);
    }
    permission = license.slice(copyright.index + copyright[0].length).trim();
    return `${pkg.name}@${pkg.version} - ${copyright[0]}`;
  });
  const lines = [
    `由 tools/build-vendor.js 生成（esbuild@${PINS.esbuild}），请勿手改。`,
    '',
    ...packages,
    '',
    '以上软件包均以 MIT 许可证发布：',
    '',
    ...permission.split('\n')
  ];
  return `/*!\n${lines.map(l => ` * ${l}`.trimEnd()).join('\n')}\n */\n`;
}

const code = result.outputFiles[0].text;
// 压缩只改局部变量名，导出名与配置项属性名仍在
const api = new Function(`${code}\nreturn Trystero;`)();
const missing = ['joinRoom', 'selfId', 'schnorr', 'hashes', 'etc'].filter(name => !api[name])
  .concat(['turnConfig', 'onJoinError'].filter(name => !code.includes(name)));
if (missing.length) {
  console.error(`[build-vendor] ✗ 产物里没找到：${missing.join(', ')}`
    + '\n该版本的 API 可能已变——请检查 OnlineSession 后再提交。');
  process.exit(1);
}

const out = banner() + code;
fs.writeFileSync(OUT, out);
const sha = crypto.createHash('sha256').update(out).digest('hex').slice(0, 12);
console.log(`[build-vendor] 已重建 vendor/trystero.nostr.iife.js（${(Buffer.byteLength(out) / 1024).toFixed(0)} KB, sha256:${sha}）`);
