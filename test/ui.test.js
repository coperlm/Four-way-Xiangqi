// UI 层与 Service Worker 的行为测试：node test/ui.test.js
// 用最小的 DOM / Cache 桩把浏览器脚本装进 vm 上下文执行，不依赖任何第三方库。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

// ---------- DOM 桩 ----------
class FakeEl {
    constructor(id = '', classes = '') {
        this.id = id;
        this.className = classes;
        this.style = {};
        this.textContent = '';
        this.innerHTML = '';
        this.listeners = {};
        this.firstElementChild = null;
        const names = () => this.className.split(/\s+/).filter(Boolean);
        const set = list => { this.className = list.join(' '); };
        this.classList = {
            contains: c => names().includes(c),
            add: (...c) => set([...new Set([...names(), ...c])]),
            remove: (...c) => set(names().filter(n => !c.includes(n))),
            toggle: (c, on = !names().includes(c)) => set(on ? [...new Set([...names(), c])] : names().filter(n => n !== c))
        };
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); }
    emit(type, event = {}) { for (const fn of [...(this.listeners[type] || [])]) fn({ target: this, ...event }); }
}

/** 装载 Config / Utils（以及按需的其它脚本）到一个独立的“页面” */
function page(...extra) {
    const els = {};
    const el = (id, classes) => (els[id] = new FakeEl(id, classes));
    el('confirmModal', 'modal-overlay hidden').firstElementChild = new FakeEl();
    el('confirmModalText');
    el('confirmModalOk');
    el('confirmModalCancel');
    el('setupModal', 'modal-overlay hidden');
    el('messageToast', 'bg-blue-500');
    el('messageText');

    let now = 0, seq = 0;
    const timers = new Map();
    const clock = ms => {
        const end = now + ms;
        for (;;) {
            const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            timers.delete(due[0]);
            now = due[1].at;
            due[1].fn();
        }
        now = end;
    };

    const document = new FakeEl();
    document.readyState = 'loading';
    document.getElementById = id => els[id] || null;
    document.querySelector = () => null;
    document.querySelectorAll = sel => (sel.startsWith('.modal-overlay') ? [els.confirmModal] : []);

    const window = new FakeEl();
    const ctx = vm.createContext({
        document, window, console,
        setTimeout: (fn, ms) => { timers.set(++seq, { fn, at: now + ms }); return seq; },
        clearTimeout: id => { timers.delete(id); },
        MutationObserver: class { observe() {} },
        getComputedStyle: () => ({ zIndex: '1150' })
    });
    for (const f of ['js/utils/Config.js', 'js/utils/Utils.js', ...extra]) {
        vm.runInContext(read(f), ctx, { filename: f });
    }
    const run = code => vm.runInContext(code, ctx);
    return { els, document, ctx, run, clock, Utils: run('Utils') };
}

// ---------- Utils ----------
test('escapeHtml 转义引号，结果可放进属性值', () => {
    const { Utils } = page();
    const out = Utils.escapeHtml(`x" onmouseover="a('b') <i> & `);
    assert.doesNotMatch(out, /["'<>]/);
    assert.doesNotMatch(out, /&(?!#\d+;)/);
    const decoded = out.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    assert.strictEqual(decoded, `x" onmouseover="a('b') <i> & `);
    assert.strictEqual(Utils.escapeHtml(null), '');
    assert.strictEqual(Utils.escapeHtml(0), '0');
});

test('isValidPosition 拒绝非整数坐标', () => {
    const { Utils } = page();
    assert.ok(Utils.isValidPosition(0, 0));
    assert.ok(Utils.isValidPosition(9, 9));
    for (const [x, y] of [[0.5, 0], [0, 8.999], [NaN, 0], ['1', 1], [1, null], [Infinity, 0], [-1, 0], [0, 10]]) {
        assert.strictEqual(Utils.isValidPosition(x, y), false, `${x},${y}`);
    }
});

test('confirmModal：确定 true / 取消 false / 点遮罩与 dismiss 为 null', async () => {
    const { Utils, els } = page();
    let p = Utils.confirmModal('a');
    assert.ok(!els.confirmModal.classList.contains('hidden'));
    els.confirmModalOk.emit('click');
    assert.strictEqual(await p, true);
    assert.ok(els.confirmModal.classList.contains('hidden'));

    p = Utils.confirmModal('b');
    els.confirmModalCancel.emit('click');
    assert.strictEqual(await p, false);

    p = Utils.confirmModal('c');
    els.confirmModal.emit('click', { target: els.confirmModalText }); // 点框内不算
    assert.ok(!els.confirmModal.classList.contains('hidden'));
    els.confirmModal.emit('click');
    assert.strictEqual(await p, null);

    p = Utils.confirmModal('d');
    Utils.dismissConfirm();
    assert.strictEqual(await p, null);
    assert.ok(els.confirmModal.classList.contains('hidden'));
});

test('confirmModal：被新的确认顶掉的一方得到 null，按钮只作用于新的那个', async () => {
    const { Utils, els } = page();
    const first = Utils.confirmModal('first');
    const second = Utils.confirmModal('second');
    assert.strictEqual(await first, null);
    assert.strictEqual(els.confirmModalText.textContent, 'second');
    els.confirmModalOk.emit('click');
    assert.strictEqual(await second, true);
});

test('较早提示的定时器不会提前收起较新的提示', () => {
    const { Utils, els, clock } = page();
    const shown = () => els.messageToast.style.transform === 'translateY(0)';
    Utils.showMessage('普通提示', 'info');        // 3s
    clock(2500);
    Utils.showMessage('出错了', 'error');          // 至少 6s
    clock(600);
    assert.ok(shown(), '旧定时器到点时，新提示仍应显示');
    clock(5300);
    assert.ok(shown());
    clock(200);
    assert.ok(!shown());
});

// ---------- 自动存档提示 ----------
function savedGamePrompt() {
    const p = page('js/ui/GameInterface.js', 'js/main.js');
    const calls = { cleared: 0, restored: 0 };
    const persistence = {
        loadGameState: () => ({ timestamp: 0 }),
        clearSavedState: () => { calls.cleared++; },
        restoreGameState: () => { calls.restored++; return true; }
    };
    p.ctx.persistence = persistence;
    // 真实的 GameInterface 绑定键盘事件（ESC 走它的处理器）
    p.run('var gameInterface = new GameInterface({})');
    p.run('ChessGameApp.prototype.checkAutoSavedGame.call({ gameEngine: { persistence }, gameInterface })');
    assert.ok(!p.els.confirmModal.classList.contains('hidden'));
    return { ...p, calls };
}
const settle = () => new Promise(r => setImmediate(r));

test('存档提示：ESC 关闭后保留存档，且之后的确认框不会误删', async () => {
    const { document, els, calls, Utils } = savedGamePrompt();
    document.emit('keydown', { key: 'Escape' });
    await settle();
    assert.ok(els.confirmModal.classList.contains('hidden'));
    Utils.confirmModal('确定要悔棋吗？');
    await settle();
    assert.deepStrictEqual(calls, { cleared: 0, restored: 0 });
});

test('存档提示：被别的确认顶掉时保留存档', async () => {
    const { calls, Utils } = savedGamePrompt();
    Utils.confirmModal('另一个问题');
    await settle();
    assert.deepStrictEqual(calls, { cleared: 0, restored: 0 });
});

test('存档提示：点“取消”才删除，点“确定”恢复', async () => {
    let p = savedGamePrompt();
    p.els.confirmModalCancel.emit('click');
    await settle();
    assert.deepStrictEqual(p.calls, { cleared: 1, restored: 0 });
    assert.ok(!p.els.setupModal.classList.contains('hidden'), '没有恢复对局：仍停在设置窗口');

    p = savedGamePrompt();
    p.els.confirmModalOk.emit('click');
    await settle();
    assert.deepStrictEqual(p.calls, { cleared: 0, restored: 1 });
    assert.ok(p.els.setupModal.classList.contains('hidden'), '恢复后设置窗口不能挡着棋盘');
});

// ---------- Service Worker ----------
const ORIGIN = 'https://example.github.io';
const SCOPE = `${ORIGIN}/game/`;

function worker() {
    const abs = u => new URL(typeof u === 'string' ? u : u.url, SCOPE).href;
    const stores = new Map();
    const net = { online: true, missing: new Set() };
    const respond = url => {
        const res = {
            url, type: 'basic', status: net.missing.has(url) ? 404 : 200,
            get ok() { return this.status === 200; },
            clone() { return { ...this, ok: this.ok }; }
        };
        return res;
    };
    const fetch = async req => {
        if (!net.online) throw new TypeError('offline');
        return respond(abs(req));
    };
    const open = async name => {
        if (!stores.has(name)) stores.set(name, new Map());
        const store = stores.get(name);
        const add = async req => {
            const res = await fetch(req);
            if (!res.ok) throw new TypeError('bad status ' + res.url);
            store.set(abs(req), res);
        };
        return {
            add,
            // addAll 是原子的：任何一个失败则什么都不写
            addAll: async list => {
                const all = await Promise.all(list.map(fetch));
                if (all.some(r => !r.ok)) throw new TypeError('addAll failed');
                list.forEach((req, i) => store.set(abs(req), all[i]));
            },
            put: async (req, res) => { store.set(abs(req), res); },
            match: async req => store.get(abs(req))
        };
    };
    const caches = {
        open,
        keys: async () => [...stores.keys()],
        delete: async name => stores.delete(name)
    };
    const handlers = {};
    const self = {
        location: { origin: ORIGIN },
        addEventListener: (type, fn) => { handlers[type] = fn; },
        skipWaiting: async () => {},
        clients: { claim: async () => {} }
    };
    class Request { constructor(url) { this.url = abs(url); this.method = 'GET'; this.mode = 'cors'; } }
    const ctx = vm.createContext({ self, caches, fetch, Request, Response, URL });
    vm.runInContext(read('service-worker.js'), ctx, { filename: 'service-worker.js' });

    /** 派发事件，等 waitUntil 全部结束；fetch 事件返回 respondWith 的结果（未接管则 undefined） */
    async function dispatch(type, request) {
        const waits = [];
        let response;
        handlers[type]({ request, waitUntil: p => waits.push(p), respondWith: p => { response = p; } });
        const out = await response;
        await Promise.all(waits);
        return out;
    }
    const get = (url, mode = 'cors') => dispatch('fetch', { url: abs(url), method: 'GET', mode });
    const cacheName = () => vm.runInContext('CACHE_NAME', ctx);
    return { net, stores, caches, dispatch, get, abs, cacheName };
}

/** index.html 里引用的本地资源 */
const pageAssets = () => [...read('index.html').matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/g)].map(m => m[1]);

test('安装后页面引用的每个资源（含版本号用的 package.json）离线可取', async () => {
    const w = worker();
    await w.dispatch('install');
    w.net.online = false;
    const assets = [...pageAssets(), 'package.json', 'vendor/trystero.nostr.iife.js'];
    assert.ok(assets.includes('js/utils/ice-secrets.js'));
    for (const a of assets) {
        const res = await w.get(a);
        assert.strictEqual(res.url, w.abs(a), a);
    }
});

test('可选的 ice-secrets.js 404 不影响安装；必需文件 404 则安装失败', async () => {
    let w = worker();
    w.net.missing.add(w.abs('js/utils/ice-secrets.js'));
    await w.dispatch('install');
    w.net.online = false;
    assert.strictEqual((await w.get('js/main.js')).status, 200);

    w = worker();
    w.net.missing.add(w.abs('js/main.js'));
    await assert.rejects(w.dispatch('install'));
});

test('activate 只删除本应用的旧缓存', async () => {
    const w = worker();
    for (const n of ['chess-4p-v1', 'chess-4p-v7', w.cacheName(), 'other-site-v1', 'workbox-precache']) await w.caches.open(n);
    await w.dispatch('activate');
    assert.deepStrictEqual([...w.stores.keys()].sort(), [w.cacheName(), 'other-site-v1', 'workbox-precache'].sort());
});

test('离线时只有页面导航回退到 index.html', async () => {
    const w = worker();
    await w.dispatch('install');
    w.net.online = false;
    for (const url of ['js/not-cached.js', 'styles/not-cached.css', 'data.json']) {
        const res = await w.get(url);
        assert.strictEqual(res.type, 'error', url);
    }
    assert.strictEqual((await w.get('some/page', 'navigate')).url, w.abs('index.html'));
    assert.strictEqual((await w.get('?room=abc', 'navigate')).url, w.abs('./'));
});

test('不同 ?room= 的导航共用一个缓存条目；跨域与非 GET 不接管', async () => {
    const w = worker();
    await w.get('?room=aaa', 'navigate');
    await w.get('?room=bbb', 'navigate');
    assert.deepStrictEqual([...w.stores.get(w.cacheName()).keys()], [w.abs('./')]);
    assert.strictEqual(await w.get('https://relay.example.com/x'), undefined);
    assert.strictEqual(await w.dispatch('fetch', { url: w.abs('api'), method: 'POST', mode: 'cors' }), undefined);
    assert.strictEqual(w.stores.get(w.cacheName()).size, 1);
});
