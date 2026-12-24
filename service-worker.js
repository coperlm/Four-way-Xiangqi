// Service Worker：网络优先（保证代码更新能生效），离线时回退缓存
const CACHE_PREFIX = 'chess-4p-';   // 同一 origin 上可能还有别的站点（GitHub Pages），只动自己前缀的缓存
const CACHE_NAME = CACHE_PREFIX + 'v8';   // 发布时 tools/stage-site.js 改写为 package.json 的版本号
const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './package.json',
  './assets/icons/favicon.ico',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png',
  './assets/icons/apple-touch-icon.png',
  './styles/style.css',
  './js/boot.js',
  './js/utils/Config.js',
  './js/utils/Utils.js',
  './js/utils/sha256.js',
  './js/utils/Sound.js',
  './js/utils/GameStatePersistence.js',
  './js/board/CoordinateMapper.js',
  './js/ui/Notation.js',
  './js/game/GameState.js',
  './js/board/PieceManager.js',
  './js/game/RuleValidator.js',
  './js/board/BoardRenderer.js',
  './js/game/GameEngine.js',
  './js/ui/GameInterface.js',
  './js/net/protocol.js',
  './js/net/OnlineView.js',
  './js/net/OnlineSession.js',
  './js/game/Replay.js',
  './js/ui/Settings.js',
  './js/main.js',
  './js/pwa.js',
  './vendor/trystero.nostr.iife.js'
];
// 部署时才生成、允许缺失的文件：单独缓存，404 不能让整个安装失败
const OPTIONAL_ASSETS = ['./js/utils/ice-secrets.js'];

// no-cache：向服务器校验，避免把浏览器 HTTP 缓存里的旧代码装进新缓存
const fresh = url => new Request(url, { cache: 'no-cache' });

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => Promise.all([
        cache.addAll(PRECACHE.map(fresh)),
        ...OPTIONAL_ASSETS.map(url => cache.add(fresh(url)).catch(() => {}))
      ]))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(
      names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
        .map(name => caches.delete(name))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  // 只处理同源请求；跨域（联机信令/WebSocket 等）直接放行，绝不缓存
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const isPage = req.mode === 'navigate';
  // 邀请链接 ?room=xxx 打开的是同一个页面：导航请求去掉查询串，只占一个缓存条目
  const key = isPage ? url.origin + url.pathname : req;

  // no-cache：每次都向服务器校验（走 304），避免浏览器 HTTP 缓存把旧代码一直返回
  const network = fetch(req, { cache: 'no-cache' });

  event.waitUntil(network.then(res => {
    if (!res || res.status !== 200 || res.type !== 'basic') return;
    const copy = res.clone();
    return caches.open(CACHE_NAME).then(cache => cache.put(key, copy));
  }).catch(() => {}));

  event.respondWith(network.catch(async () => {
    const cache = await caches.open(CACHE_NAME);
    // 只有页面导航回退到 index.html；脚本/样式拿到 HTML 只会变成语法错误
    const hit = await cache.match(key) || (isPage && await cache.match('./index.html'));
    return hit || Response.error();
  }));
});
