// 主程序入口
class ChessGameApp {
    constructor() {
        this.gameEngine = null;
        this.gameInterface = null;
        this.isInitialized = false;
        
        // 绑定错误处理
        this.bindErrorHandlers();
        
        // 等待DOM加载完成
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => this.initialize());
        } else {
            this.initialize();
        }
    }
    
    /**
     * 初始化应用
     */
    async initialize() {
        try {
            // 检查浏览器兼容性
            if (!this.checkCompatibility()) {
                throw new Error('浏览器不兼容');
            }
            
            // 初始化游戏引擎（单机模式）
            this.gameEngine = new GameEngine();
            
            // 初始化游戏界面
            this.gameInterface = new GameInterface(this.gameEngine);
            
            // 暴露到全局作用域（用于调试）
            window.gameEngine = this.gameEngine;
            window.gameInterface = this.gameInterface;
            window.chessApp = this;

            // 音效 + 应用设置（深色模式 / 音效）
            window.sound = new Sound();
            window.settings = new Settings();
            window.settings.init();
            
            // 顶部版本号：发布版已由 stage-site 写进页面，直接跑源码时才读 package.json
            const version = document.getElementById('appVersion');
            if (!version.textContent) {
                fetch('./package.json').then(r => r.json()).then(p => { version.textContent = 'v' + p.version; }).catch(() => {});
            }
            
            // 标记为已初始化
            this.isInitialized = true;
            
            // 优先尝试恢复联机对局；否则用 ?room= 分享链接自动加入；否则检查单机自动存档
            const os = window.onlineSession;
            const resumed = os && os.resumeIfAny && os.resumeIfAny();
            const joined = !resumed && os && os.autoJoinFromUrl && os.autoJoinFromUrl();
            if (!resumed && !joined) this.checkAutoSavedGame();
            
        } catch (error) {
            console.error('❌ 游戏初始化失败:', error);
            this.handleInitializationError(error);
        }
    }
    
    /**
     * 检查浏览器兼容性
     */
    checkCompatibility() {
        // 检查必需的JavaScript特性
        const requiredFeatures = [
            'localStorage' in window,
            'JSON' in window,
            'querySelector' in document,
            'addEventListener' in document,
            'classList' in document.createElement('div')
        ];
        
        const isCompatible = requiredFeatures.every(feature => feature);
        
        if (!isCompatible) {
            alert('您的浏览器版本过低，请使用现代浏览器访问此游戏。\n推荐使用Chrome、Firefox、Safari或Edge浏览器。');
            return false;
        }
        
        return true;
    }
    
    /**
     * 处理初始化错误
     */
    handleInitializationError(error) {
        const errorContainer = document.createElement('div');
        errorContainer.className = 'fixed inset-0 bg-red-50 flex items-center justify-center p-4';
        
        errorContainer.innerHTML = `
            <div class="bg-white rounded-lg shadow-lg p-6 max-w-md text-center">
                <div class="text-red-600 text-6xl mb-4">⚠️</div>
                <h2 class="text-xl font-bold text-red-800 mb-2">游戏加载失败</h2>
                <p class="text-red-600 mb-4">抱歉，游戏无法正常启动。</p>
                <p class="init-error-detail text-sm text-gray-600 mb-4"></p>
                <button type="button" class="bg-red-500 text-white px-4 py-2 rounded hover:bg-red-600 transition-colors">
                    重新加载页面
                </button>
            </div>
        `;
        // 不依赖 Utils：加载失败的脚本可能正是它
        errorContainer.querySelector('.init-error-detail').textContent = `错误信息：${error?.message || '未知错误'}`;
        errorContainer.querySelector('button').addEventListener('click', () => location.reload());
        
        document.body.appendChild(errorContainer);
    }
    
    /**
     * 绑定错误处理
     */
    bindErrorHandlers() {
        // 全局错误处理
        window.addEventListener('error', (event) => {
            console.error('全局JavaScript错误:', event.error);
            console.error('错误详情:', {
                message: event.message,
                filename: event.filename,
                lineno: event.lineno,
                colno: event.colno,
                stack: event.error?.stack
            });
            
            if (!this.isInitialized) {
                this.handleInitializationError(event.error);
            } else {
                // 显示详细的错误信息
                const errorMsg = event.error?.message || event.message || '未知错误';
                const filename = event.filename ? event.filename.split('/').pop() : '未知文件';
                const location = event.lineno ? `行${event.lineno}` : '';
                
                const detailedMessage = `JavaScript错误: ${errorMsg}\n文件: ${filename} ${location}\n请检查控制台查看详细信息`;
                Utils.showMessage(detailedMessage, 'error');
            }
        });
        
        // Promise rejection 处理
        window.addEventListener('unhandledrejection', (event) => {
            console.error('未处理的Promise rejection:', event.reason);
            
            // 显示详细的Promise错误信息
            const reason = event.reason;
            let errorMsg = '异步错误';
            
            if (reason instanceof Error) {
                errorMsg = `Promise错误: ${reason.message}`;
                console.error('Promise错误堆栈:', reason.stack);
            } else if (typeof reason === 'string') {
                errorMsg = `Promise错误: ${reason}`;
            } else {
                errorMsg = `Promise错误: ${JSON.stringify(reason)}`;
            }
            
            Utils.showMessage(errorMsg + '\n请检查控制台查看详细信息', 'error');
        });
    }
    
    /**
     * 检查自动保存的游戏
     */
    checkAutoSavedGame() {
        try {
            const persistence = (this.gameEngine && this.gameEngine.persistence) || new GameStatePersistence();
            const savedData = persistence.loadGameState();
            if (!savedData) return;
            // 联机局由 OnlineSession 负责续局；这里只恢复“单机/本地”存档，避免把联机局当单机继续
            if (savedData.online) return;
            
            const saveTime = new Date(savedData.timestamp || Date.now());
            Utils.confirmModal(
                `发现自动保存的对局（${saveTime.toLocaleString()}）\n是否继续之前的游戏？`
            ).then(choice => {
                // 只有明确点了“取消”才删存档；ESC / 点遮罩 / 被别的确认顶掉（null）都保留
                if (choice === false) {
                    persistence.clearSavedState();
                } else if (choice && this.gameEngine) {
                    if (persistence.restoreGameState(this.gameEngine, savedData)) {
                        this.gameInterface.resumeLocal();
                        Utils.showMessage('已恢复上次对局', 'success');
                    } else {
                        Utils.showMessage('无法恢复上次对局', 'error');
                    }
                }
            });
        } catch (error) {
            console.warn('检查自动保存失败:', error);
        }
    }
}

// 创建并启动应用
new ChessGameApp();
