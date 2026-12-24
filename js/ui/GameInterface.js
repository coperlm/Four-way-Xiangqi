// 游戏界面管理器
class GameInterface {
    constructor(gameEngine) {
        this.gameEngine = gameEngine;
        this.configured = false;   // 是否已做过对局设置（未设置不允许开局）
        this.start = null;         // 本地对局的开局局面；null = 标准开局
        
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

        this.editor = new BoardEditor(gameEngine);
        this.editor.init();
        this.SETUP_KEY = 'chess4p_setup';
        
        this.initialize();
    }
    
    /**
     * 初始化界面
     */
    initialize() {
        this._wireDialogs();
        this._wireSetup();
        this._wireTabs();
        this._restoreSetup();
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

    /** Tab 只在弹窗内循环；浮在弹窗之上的“有新版本”提示显示时也算在内 */
    _trapTab(e, d) {
        e.preventDefault();
        const items = [d, document.getElementById('updateBar')]
            .flatMap(box => [...box.querySelectorAll('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')])
            .filter(n => !n.disabled && n.getClientRects().length);
        if (!items.length) return;
        const at = items.indexOf(document.activeElement);
        const next = e.shiftKey ? (at < 0 ? items.length : at) - 1 : at + 1;
        items[(next + items.length) % items.length].focus();
    }

    // ================= 弹窗：设置 / 联机 / 记录 / 规则 =================
    _wireSetup() {
        const $ = id => document.getElementById(id);
        this.setupEls = {
            modal: $('setupModal'),
            local: $('modeLocalBtn'),
            online: $('modeOnlineBtn'),
            startLocal: $('startLocalBtn')
        };
        if (this.setupEls.local) this.setupEls.local.addEventListener('click', () => this._setSetupMode('local'));
        if (this.setupEls.online) this.setupEls.online.addEventListener('click', () => this._setSetupMode('online'));
        if (this.setupEls.startLocal) this.setupEls.startLocal.addEventListener('click', () => this.startLocal());

        const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
        bind('botPresetBtn', () => this.writeBots({ 1: Bot.DEFAULT_LEVEL, 2: Bot.DEFAULT_LEVEL, 3: Bot.DEFAULT_LEVEL }));
        bind('editStartBtn', () => { this.closeSetup(); this.editor.enter(this.start || StartPosition.standard()); });
        bind('resetStartBtn', () => this._setStart(null));
        bind('setupOpenBtn', () => this.openSetup());
        bind('replayOpenBtn', () => this.openReplay());
        bind('rulesOpenBtn', () => this.openRules());
        bind('resultReplayBtn', () => { this.closeModalById('resultModal'); this.replay.importText(this.replay.exportText()); });
        bind('lastGameBtn', () => this.replay.importText(this.gameEngine.persistence.loadLast()));
        bind('resultAgainBtn', () => this.playAgain());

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

    /** 规则窗口的分页：点击或左右方向键切换 */
    _wireTabs() {
        const tabs = [...document.querySelectorAll('[role="tab"]')];
        const select = tab => {
            for (const t of tabs) {
                const on = t === tab;
                t.setAttribute('aria-selected', String(on));
                t.tabIndex = on ? 0 : -1;
                document.getElementById(t.getAttribute('aria-controls')).classList.toggle('hidden', !on);
            }
            tab.closest('.modal-box').scrollTop = 0;
        };
        tabs.forEach((tab, i) => {
            tab.addEventListener('click', () => select(tab));
            tab.addEventListener('keydown', e => {
                const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
                if (!step) return;
                const next = tabs[(i + step + tabs.length) % tabs.length];
                select(next);
                next.focus();
            });
        });
    }

    openModal(id) { const m = document.getElementById(id); if (m) m.classList.remove('hidden'); }
    closeModalById(id) { const m = document.getElementById(id); if (m) m.classList.add('hidden'); }

    openSetup() {
        this.openModal('setupModal');
        if (window.onlineSession && window.onlineSession._syncSettingsUI) window.onlineSession._syncSettingsUI();
        const online = window.onlineSession && window.onlineSession.inRoom;
        this._setSetupMode(online ? 'online' : this.setupMode || null);
    }
    
    /** 进出房间时切换界面：主页面的联机卡片与聊天、开局窗口变成房间窗口 */
    updateOnlinePanel() {
        const active = !!(window.onlineSession && window.onlineSession.active);
        const inRoom = !!(window.onlineSession && window.onlineSession.inRoom);
        const show = (id, on) => { const el = document.getElementById(id); if (el) el.classList.toggle('hidden', !on); };
        const text = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
        show('onlineInfoPanel', inRoom);
        show('chatOpenBtn', active);
        show('setupModes', !inRoom);
        // 联机的规则在进房后由房主选，建房前不用管
        show('setupRulesGroup', active || this.setupMode === 'local');
        show('localBots', !inRoom && this.setupMode === 'local');
        show('localStart', !inRoom && this.setupMode === 'local');
        text('setupTitle', inRoom ? '房间' : '开始对局');
        text('setupOpenLabel', inRoom ? '房间' : '新游戏');
    }
    closeSetup() { this.closeModalById('setupModal'); }
    openReplay() {
        this.openModal('replayModal');
        document.getElementById('lastGameBtn').classList.toggle('hidden', !this.gameEngine.persistence.loadLast());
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
        if (e.local) e.local.setAttribute('aria-pressed', String(mode === 'local'));
        if (e.online) e.online.setAttribute('aria-pressed', String(mode === 'online'));
        if (e.startLocal) e.startLocal.classList.toggle('hidden', mode !== 'local');
        if (onlineSetup) onlineSetup.classList.toggle('hidden', mode !== 'online');
        this.updateOnlinePanel();
    }

    /** 本地对局各颜色由谁下：选了电脑的 { 颜色: 棋力 } */
    readBots() {
        return Object.fromEntries([...document.querySelectorAll('#localBots select')].filter(s => s.value).map(s => [s.dataset.color, s.value]));
    }

    writeBots(bots) {
        document.querySelectorAll('#localBots select').forEach(s => { s.value = bots[s.dataset.color] || ''; });
    }

    /** 记住这次本地对局的安排，下次打开时照旧 */
    _saveSetup() {
        try { localStorage.setItem(this.SETUP_KEY, JSON.stringify({ bots: this.readBots(), rules: this.onlineSession.settings })); } catch (e) { /* 存储不可用 */ }
    }

    _restoreSetup() {
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(this.SETUP_KEY)); } catch (e) { /* 存储不可用或内容损坏 */ }
        if (!saved || !saved.bots || !saved.rules) return;
        const { mode, victory, friendlyFire } = saved.rules;
        if (!Object.values(Config.MODES).includes(mode) || !Object.values(Config.VICTORY).includes(victory)) return;
        this.onlineSession.settings = { mode, victory, friendlyFire: !!friendlyFire };
        this.writeBots(Bot.seats(saved.bots));
        this.setupMode = 'local';
    }

    /** 选定开局局面，写到开局窗口里 */
    _setStart(start) {
        this.start = start;
        const counts = [0, 1, 2, 3].map(c => (start ? start.pieces.filter(p => p[3] === c).length : 10));
        document.getElementById('startSummary').textContent = !start ? '标准开局'
            : counts.map((n, c) => n && `${Config.PLAYER_COLORS[c].name} ${n} 子`).filter(Boolean).join('、') + `，${Config.PLAYER_COLORS[start.cp].name}先走`;
        document.getElementById('resetStartBtn').classList.toggle('hidden', !start);
        document.querySelectorAll('#localBots select').forEach(s => { s.disabled = !counts[s.dataset.color]; });
    }

    /** 用摆好的（或回放里的）局面开一局：回到开局窗口选谁来下 */
    useStart(start, rules) {
        this._setStart(start);
        if (rules) this.onlineSession.adoptRules(rules);
        this.setupMode = 'local';
        this.openSetup();
    }

    /** 开局局面和当前规则合不上时说明原因 */
    _startBlocked() {
        const problem = this.start && StartPosition.problem(this.start, this.onlineSession.settings.mode);
        if (problem) Utils.showMessage(problem, 'warning');
        return !!problem;
    }

    /** 续上本地存档：设置窗口让开，直接看棋盘 */
    resumeLocal() {
        this.writeBots(this.gameEngine.bots);
        this._setStart(this.gameEngine.gameState.start);
        this._setSetupMode('local');
        this.configured = true;
        this.closeSetup();
    }

    async startLocal() {
        const os = window.onlineSession;
        if (os && os.inRoom) await os.leave();
        if (os && os._readSettingsFromUI) os._readSettingsFromUI();
        if (this._startBlocked()) return;
        const { gameState: gs } = this.gameEngine;
        if (gs.gamePhase === 'playing' && gs.moveHistory.length && this.gameEngine.humansInPlay()) {
            const ok = await Utils.confirmModal('这一局还没下完。开新的一局后，它就找不回来了。', '开新的一局', '接着下');
            if (ok === false) this.closeSetup();
            if (!ok) return;
        }
        this._saveSetup();
        this._setSetupMode('local');
        this.configured = true;
        this.gameEngine.startNewGame();
        this.closeSetup();
    }

    /** 结算后按同样的规则再开一局；联机时人数不够就回到房间窗口等人 */
    playAgain() {
        this.closeModalById('resultModal');
        const os = window.onlineSession;
        if (os && os.suspended) os.retryConnect();
        else if (os && os.active) {
            if (os.canStart()) this.gameEngine.startNewGame();
            else this.openSetup();
        } else {
            this._setStart(this.gameEngine.gameState.start);   // 用刚下完那局的局面，不用后来摆了还没开的
            if (this._startBlocked()) this.openSetup();
            else this.gameEngine.startNewGame();
        }
    }
}

// 导出类（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = GameInterface;
}
