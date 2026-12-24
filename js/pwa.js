// PWA：Service Worker 注册 + “安装到桌面”按钮（放在 body 末尾加载）

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('service-worker.js').catch(() => {});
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
