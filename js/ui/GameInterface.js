// 游戏界面管理器
class GameInterface {
    constructor(gameEngine) {
        this.gameEngine = gameEngine;
        this.configured = false;   // 是否已做过对局设置（未设置不允许开局）
        
        // 联机会话（Trystero）
        this.onlineSession = null;
        if (typeof OnlineSession !== 'undefined') {
            this.onlineSession = new OnlineSession(gameEngine);
            this.onlineSession.init();
            window.onlineSession = this.onlineSession;
        }
        
        // 对局回放
        this.replay = null;
        if (typeof Replay !== 'undefined') {
            this.replay = new Replay(gameEngine);
            this.replay.init();
            window.replay = this.replay;
        }
        
        this.initialize();
    }
    
    /**
     * 初始化界面
     */
    initialize() {
        this._addTooltips();
        this._wireDialogs();
        this._wireSetup();
        this.openSetup(); // 默认不开始，先让玩家设置
    }

    // ================= 弹窗无障碍：焦点移入 / Tab 不出框 / 关闭后还原 =================
    _wireDialogs() {
        // DOM 顺序；部分弹窗由其他模块直接增删 .hidden，所以统一监听 class 而不是只挂在 openModal 上
        this._dialogs = [...document.querySelectorAll('.modal-overlay, .draw-prompt')];
        this._openDialogs = new Set();
        this._openers = new Map(); // 弹窗 → 打开它之前的焦点元素
        const observer = new MutationObserver(records => records.forEach(r => this._syncDialog(r.target)));
        this._dialogs.forEach(d => {
            d.firstElementChild.tabIndex = -1;
            observer.observe(d, { attributes: true, attributeFilter: ['class'] });
        });
        document.addEventListener('focusin', e => {
            const d = this._dialogs.find(x => x.contains(e.target));
            // 只记最初的来源：上层弹窗关闭后焦点回落不能把它覆盖掉
            if (d && !this._openers.has(d) && e.relatedTarget && !d.contains(e.relatedTarget)) {
                this._openers.set(d, e.relatedTarget);
            }
        });
    }

    _syncDialog(d) {
        const open = !d.classList.contains('hidden');
        if (open === this._openDialogs.has(d)) return;
        const active = document.activeElement;
        if (open) {
            this._openDialogs.add(d);
            // 聚焦弹窗本体（而非首个按钮）：不会误触确认，也不会弹出手机键盘
            if (!d.contains(active)) d.firstElementChild.focus({ preventScroll: true });
            return;
        }
        this._openDialogs.delete(d);
        const opener = this._openers.get(d);
        this._openers.delete(d);
        if (active !== document.body && !d.contains(active)) return; // 焦点已被别处接手
        const top = this._topDialog();
        if (opener && opener.isConnected && opener.getClientRects().length && !opener.disabled
            && (!top || top.contains(opener))) {
            opener.focus({ preventScroll: true });
        } else if (top) {
            top.firstElementChild.focus({ preventScroll: true });
        } else if (d.contains(active)) {
            active.blur();
        }
    }

    /** 视觉上最上层的打开弹窗（z-index 相同时后出现者在上） */
    _topDialog() {
        let top = null, topZ = -Infinity;
        for (const d of this._dialogs) {
            if (d.classList.contains('hidden')) continue;
            const z = Number(getComputedStyle(d).zIndex) || 0;
            if (z >= topZ) { top = d; topZ = z; }
        }
        return top;
    }

    _trapTab(e, d) {
        const items = [...d.querySelectorAll('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
            .filter(n => !n.disabled && n.getClientRects().length);
        if (!items.length) { e.preventDefault(); return; }
        const first = items[0], last = items[items.length - 1];
        const at = items.indexOf(document.activeElement);
        if (at < 0) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
        else if (e.shiftKey && at === 0) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && at === items.length - 1) { e.preventDefault(); first.focus(); }
    }

    // ================= 弹窗：设置 / 联机 / 记录 / 规则 =================
    _wireSetup() {
        const $ = id => document.getElementById(id);
        this.setupEls = {
            modal: $('setupModal'),
            local: $('modeLocalBtn'),
            online: $('modeOnlineBtn'),
            hint: $('setupModeHint'),
            startLocal: $('startLocalBtn')
        };
        if (this.setupEls.local) this.setupEls.local.addEventListener('click', () => this._setSetupMode('local'));
        if (this.setupEls.online) this.setupEls.online.addEventListener('click', () => this._setSetupMode('online'));
        if (this.setupEls.startLocal) this.setupEls.startLocal.addEventListener('click', () => this.startLocal());

        const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
        bind('setupOpenBtn', () => this.openSetup());
        bind('roomSetupBtn', () => this.openSetup());
        bind('replayOpenBtn', () => this.openReplay());
        bind('rulesOpenBtn', () => this.openRules());
        bind('resultReplayBtn', () => { this.closeModalById('resultModal'); this.openReplay(); });

        // 统一：关闭按钮（✕ 或任意带 data-close 的按钮）+ 点击遮罩关闭 + ESC 关闭最上层弹窗
        document.querySelectorAll('[data-close]').forEach(btn => {
            if (btn.classList.contains('modal-x')) btn.setAttribute('aria-label', '关闭');
            btn.addEventListener('click', () => this.closeModalById(btn.dataset.close));
        });
        document.querySelectorAll('.modal-overlay').forEach(ov => {
            ov.addEventListener('click', (e) => { if (e.target === ov) ov.classList.add('hidden'); });
        });
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' && e.key !== 'Tab') return;
            const top = this._topDialog();
            if (e.key === 'Tab') { if (top) this._trapTab(e, top); return; }
            if (top) {
                // 二次确认必须经 dismissConfirm 关闭，否则它的 Promise 永远悬着；求和询问只能点按钮回答
                if (top.id === 'confirmModal') Utils.dismissConfirm();
                else if (top.classList.contains('modal-overlay')) top.classList.add('hidden');
                return;
            }
            // 没有弹窗时，ESC 取消预备走子
            const br = this.gameEngine && this.gameEngine.boardRenderer;
            if (br && br.cancelPremove) br.cancelPremove();
        });
    }

    openModal(id) { const m = document.getElementById(id); if (m) m.classList.remove('hidden'); }
    closeModalById(id) { const m = document.getElementById(id); if (m) m.classList.add('hidden'); }

    openSetup() {
        this.openModal('setupModal');
        if (window.onlineSession && window.onlineSession._syncSettingsUI) window.onlineSession._syncSettingsUI();
        const online = window.onlineSession && window.onlineSession.active;
        this._setSetupMode(online ? 'online' : this.setupMode || null);
    }
    
    /**
     * 主页面「联机对局」卡片：房间进行中或已选择联机时显示
     */
    updateOnlinePanel() {
        const p = document.getElementById('onlineInfoPanel');
        if (!p) return;
        const active = !!(window.onlineSession && window.onlineSession.active);
        p.classList.toggle('hidden', !(active || this.setupMode === 'online'));
    }
    closeSetup() { this.closeModalById('setupModal'); }
    openReplay() {
        this.openModal('replayModal');
        // 还没有走子则禁用「导出回放」（空回放没有意义）
        const rp = window.replay;
        if (rp && rp.el && rp.el.export) {
            rp.el.export.disabled = !((this.gameEngine.gameState.moveHistory || []).length);
        }
    }
    closeReplay() { this.closeModalById('replayModal'); }
    openRules() { this.openModal('rulesModal'); }

    _setSetupMode(mode) {
        this.setupMode = mode;
        const e = this.setupEls || {};
        const onlineSetup = document.getElementById('onlineSetup');
        if (e.local) e.local.classList.toggle('active', mode === 'local');
        if (e.online) e.online.classList.toggle('active', mode === 'online');
        if (e.startLocal) e.startLocal.classList.toggle('hidden', mode !== 'local');
        if (onlineSetup) onlineSetup.classList.toggle('hidden', mode !== 'online');
        const nameGroup = document.getElementById('nameGroup');
        if (nameGroup) nameGroup.classList.toggle('hidden', mode !== 'online');
        // 未选择对局方式前，不展示规则等后续选项
        const rulesGroup = document.getElementById('setupRulesGroup');
        if (rulesGroup) rulesGroup.classList.toggle('hidden', !mode);
        this.updateOnlinePanel();
        if (e.hint) {
            e.hint.textContent = mode === 'local'
                ? '本地对战：同一设备轮流操作四个颜色，点“开始本地对局”。'
                : mode === 'online'
                    ? '联机对战：创建房间，把「邀请链接」发给朋友加入。'
                    : '请选择对局方式。';
        }
    }

    /** 续上本地存档：设置窗口让开，直接看棋盘 */
    resumeLocal() {
        this._setSetupMode('local');
        this.configured = true;
        this.closeSetup();
    }

    async startLocal() {
        const os = window.onlineSession;
        if (os && os.active) await os.leave();
        if (os && os._readSettingsFromUI) os._readSettingsFromUI();
        this._setSetupMode('local');
        this.configured = true;
        this.gameEngine.startNewGame();
        this.closeSetup();
    }
    
    _addTooltips() {
        const tooltips = { undoBtn: '撤销上一步移动', surrenderBtn: '认输' };
        for (const [id, text] of Object.entries(tooltips)) {
            const el = document.getElementById(id);
            if (el) el.title = text;
        }
    }
}

// 导出类（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = GameInterface;
}
