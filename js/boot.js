// <head> 里尽早执行（CSP 禁止内联脚本，故独立成文件）：应用主题与棋盘皮肤，避免刷新时闪一下
try {
    const { theme, skin } = JSON.parse(localStorage.getItem('chess4p_settings') || '{}');
    // 没选过就跟随系统
    if (theme ? theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.setAttribute('data-theme', 'dark');
    if (skin) document.documentElement.setAttribute('data-skin', skin);
} catch (e) { /* ignore */ }
