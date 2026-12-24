const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const os = require('os');
const { FILES, DIRS } = require('./tools/runtime-assets');

const PORT = 8080;
const HOST = '0.0.0.0'; // 监听所有网络接口，允许局域网访问

// 获取本机IP地址
function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            // 跳过内部和非IPv4地址
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return '127.0.0.1';
}

// MIME类型映射
const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.woff2': 'font/woff2',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

/**
 * 把请求 URL 映射到仓库内允许公开的文件。
 * 监听的是整个局域网，而仓库根里有 .git、Metered.txt（TURN 凭据）、签名密钥等，
 * 所以只放行运行时资源白名单，且任何以 "." 开头的路径段（含 ".."）一律拒绝。
 * @returns {{status:number, rel?:string}}
 */
function resolveAsset(url) {
    let pathname;
    try {
        // 只取路径部分（忽略 ?room=xxxx 之类的查询串）
        pathname = decodeURIComponent(url.split('?')[0]);
    } catch (e) {
        return { status: 400 };
    }
    // NUL 会让 fs.readFile 同步抛异常，直接打挂进程
    if (pathname.includes('\0')) return { status: 400 };

    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const allowed = pathname.startsWith('/')
        && !rel.includes('\\') // Windows 下反斜杠也是分隔符
        && !rel.split('/').some(seg => seg.startsWith('.'))
        && (FILES.includes(rel) || DIRS.some(dir => rel.startsWith(dir + '/')));
    return allowed ? { status: 200, rel } : { status: 404 };
}

const ERROR_PAGES = {
    400: '<h1>400 - 请求无效</h1>',
    404: '<h1>404 - 文件未找到</h1>',
    405: '<h1>405 - 方法不允许</h1>',
    500: '<h1>500 - 服务器错误</h1>'
};

function sendError(res, status) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ERROR_PAGES[status]);
}

/** @param {string} [root] 站点根目录：默认是源码，也可以是 stage-site 的产物 */
function createServer(root = __dirname) {
    return http.createServer((req, res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405);

        const { status, rel } = resolveAsset(req.url);
        if (status !== 200) return sendError(res, status);

        fs.readFile(path.join(root, rel), (err, content) => {
            if (err) {
                const missing = ['ENOENT', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG'].includes(err.code);
                return sendError(res, missing ? 404 : 500);
            }
            const type = mimeTypes[path.extname(rel).toLowerCase()] || 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': type });
            res.end(content);
        });
    });
}

function main() {
    const server = createServer();
    server.listen(PORT, HOST, () => {
        const localIP = getLocalIP();

        console.log('========================================');
        console.log('   🎮 四人象棋游戏服务器已启动！');
        console.log('========================================');
        console.log('💻 本机访问:');
        console.log(`   http://localhost:${PORT}`);
        console.log(`   http://127.0.0.1:${PORT}`);
        console.log('');
        console.log('📱 手机访问 (确保手机和电脑在同一WiFi):');
        console.log(`   http://${localIP}:${PORT}`);
        console.log('');
        console.log('📝 提示:');
        console.log('   1. 手机浏览器输入上面的地址');
        console.log('   2. 可以将地址添加到手机主屏幕');
        console.log('   3. 支持触摸操作');
        console.log('');
        console.log('⚠️  局域网的 http:// 地址不是浏览器的“安全上下文”，通过它打开时联机对战无法使用');
        console.log('   （需要 HTTPS 或 localhost）；本地对战不受影响。');
        console.log('⚠️  防火墙提示: 如果手机无法访问，请允许防火墙放行');
        console.log('');
        console.log('按 Ctrl+C 停止服务器');
        console.log('========================================\n');

        // 自动打开浏览器（CI/无头环境跳过）
        if (!process.env.CI) {
            const url = `http://localhost:${PORT}`;
            const start = process.platform === 'win32' ? 'start' :
                          process.platform === 'darwin' ? 'open' : 'xdg-open';
            exec(`${start} ${url}`);
        }
    });

    // 优雅关闭
    process.on('SIGTERM', () => {
        console.log('\n正在关闭服务器...');
        server.close(() => {
            console.log('服务器已关闭');
            process.exit(0);
        });
    });
}

module.exports = { createServer };

if (require.main === module) main();
