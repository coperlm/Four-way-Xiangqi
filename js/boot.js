// <head> 里尽早执行（CSP 禁止内联脚本，故独立成文件）：应用深色模式，避免刷新时闪白
try {
    if (JSON.parse(localStorage.getItem('chess4p_settings') || '{}').theme === 'dark') {
        document.documentElement.setAttribute('data-theme', 'dark');
    }
} catch (e) { /* ignore */ }
