// <head> 里尽早执行（CSP 禁止内联脚本，故独立成文件）：应用主题与棋盘皮肤，避免刷新时闪一下
try {
    const { theme, skin } = JSON.parse(localStorage.getItem('chess4p_settings') || '{}');
    if (theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
    if (skin) document.documentElement.setAttribute('data-skin', skin);
} catch (e) { /* ignore */ }
