// Service Worker：发布版整包缓存。打开时直接用本地文件；新版本在后台装好后等用户点“刷新”再换（见 js/pwa.js），
// 所以同一个页面不会混用两版文件。直接跑源码（npm run serve）时不缓存任何东西，改完刷新即可看到。
const BUILD = 'dev';     // 发布时由 tools/stage-site.js 写入“版本号-内容摘要”
const PRECACHE = [];     // 同上：页面需要的全部文件 [地址, 内容校验值]

const CACHE_PREFIX = 'chess-4p-';   // 同一 origin 上可能还有别的站点（GitHub Pages），只动自己前缀的缓存
const BUILD_PREFIX = CACHE_PREFIX + 'build-';   // 2.3.x 及以前的缓存名没有 build-
const CACHE_NAME = BUILD_PREFIX + BUILD;
const SCOPE = new URL('./', self.location.href).href;
const TURN_URL = SCOPE + 'js/net/turn.json';    // 中继凭据可能更换，总是取最新的
const TURN_TIMEOUT_MS = 2500;

// no-cache：向服务器校验，避免把浏览器 HTTP 缓存里的旧文件装进新缓存。
// 部署瞬间 CDN 可能新旧混杂：内容对不上就安装失败，继续用上一版，下次打开再试
const fresh = ([url, integrity = '']) => new Request(url, { cache: 'no-cache', integrity });

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    if (BUILD !== 'dev') {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all([
        cache.addAll(PRECACHE.map(fresh)),
        cache.add(fresh([TURN_URL])).catch(() => {})
      ]);
      // 还有页面在用上一版的整包缓存：等用户同意再接管
      const names = await caches.keys();
      if (names.some(name => name.startsWith(BUILD_PREFIX) && name !== CACHE_NAME)) return;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'activate') event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function latestTurn(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(request, { cache: 'no-cache', signal: AbortSignal.timeout(TURN_TIMEOUT_MS) });
    if (res.status === 200) await cache.put(TURN_URL, res.clone()).catch(() => {});   // 存不下也要把新凭据交给页面
    return res;
  } catch (e) {
    return (await cache.match(TURN_URL)) || Response.error();
  }
}

async function cacheFirst(request, url) {
  const cache = await caches.open(CACHE_NAME);
  const isPage = request.mode === 'navigate';
  // 邀请链接 ?room=xxx 与 index.html 打开的都是同一个页面
  const path = url.origin + url.pathname;
  const key = isPage && path === SCOPE + 'index.html' ? SCOPE : path;
  const hit = await cache.match(key);
  if (hit) return hit;
  try {
    return await fetch(request);
  } catch (e) {
    // 只有页面导航回退到首页；脚本/样式拿到 HTML 只会变成语法错误
    return (isPage && await cache.match(SCOPE)) || Response.error();
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (BUILD === 'dev' || request.method !== 'GET' || !request.url.startsWith(SCOPE)) return;
  const url = new URL(request.url);
  event.respondWith(url.href === TURN_URL ? latestTurn(request) : cacheFirst(request, url));
});
