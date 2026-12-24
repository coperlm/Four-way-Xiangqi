// PWA：Service Worker 注册、新版本提示、“安装到桌面”按钮

if ('serviceWorker' in navigator) {
    window.addEventListener('load', async () => {
        const sw = navigator.serviceWorker;
        const bar = document.getElementById('updateBar');
        let registration;
        try { registration = await sw.register('service-worker.js'); } catch (e) { return; }

        // 新版本已装好、正等着接管。由用户决定何时刷新，不打断对局；不点则下次重新打开时生效
        const offer = () => { if (registration.waiting && sw.controller) bar.classList.remove('hidden'); };
        const watch = worker => { if (worker) worker.addEventListener('statechange', offer); };
        offer();
        watch(registration.installing);
        registration.addEventListener('updatefound', () => watch(registration.installing));

        let accepted = false;
        sw.addEventListener('controllerchange', () => {
            bar.classList.add('hidden');
            if (accepted) location.reload();
        });
        document.getElementById('updateNowBtn').addEventListener('click', () => {
            accepted = true;
            // 为空说明另一个标签页刚同意过，新版正在接管，随后的 controllerchange 会刷新
            if (registration.waiting) registration.waiting.postMessage('activate');
        });
        document.getElementById('updateLaterBtn').addEventListener('click', () => bar.classList.add('hidden'));

        // 装到桌面后可能一直不关：回到前台时查一次更新
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') registration.update().catch(() => {});
        });
    });
}

// 可安装时提供按钮，不自动弹窗打扰
(() => {
    const installBtn = document.getElementById('installAppBtn');
    if (!installBtn) return;
    let deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPrompt = e;
        installBtn.classList.remove('hidden');
    });
    installBtn.addEventListener('click', () => {
        if (!deferredPrompt) return;
        deferredPrompt.prompt();
        deferredPrompt.userChoice.finally(() => {
            deferredPrompt = null;
            installBtn.classList.add('hidden');
        });
    });
    window.addEventListener('appinstalled', () => installBtn.classList.add('hidden'));
})();
