// 游戏引擎：持有权威 GameState。所有局面变化（本地 / 房主 / 客户端同步 / 读档）
// 最终都经 commit() 统一刷新界面、存档、联机广播与终局结算。
class GameEngine {
    constructor() {
        this.gameState = new GameState();
        this.pieceManager = new PieceManager(this.gameState);
        this.ruleValidator = new RuleValidator(this.gameState, this.pieceManager);
        this.boardRenderer = new BoardRenderer(this);
        this.persistence = new GameStatePersistence();
        this.session = null;          // OnlineSession 构造时挂入
        this.replay = null;           // Replay 构造时挂入
        this.gameStartTime = null;
        this.turnStartedAt = null;    // 本回合开始时间（本机时钟，已扣除停表的时长）
        this._pausedAt = null;        // 当前方离线而停表的时刻

        this._turnMark = null;
        this._timerKey = null;
        this._timerId = null;
        this._resultTimer = null;
        this._ended = false;
        this._historyList = null;     // “移动历史”面板里已有的行
        this._trayHtml = '';

        this.bindEvents();
        this.updateUI();
    }

    get online() { return !!(this.session && this.session.active); }
    get replaying() { return !!(this.replay && this.replay.active); }

    /** 当前是否允许悔棋/认输/求和等实时对局操作 */
    canAct() { return !this.replaying && this.gameState.gamePhase === 'playing'; }

    /** 标识当前这一局：确认框关闭时若已换局，原来的回答作废 */
    get matchKey() { return this.online ? this.session.gameId : this.gameStartTime; }

    bindEvents() {
        const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
        bind('undoBtn', () => this.undoMove());
        bind('surrenderBtn', () => this.surrender());
        bind('drawBtn', () => this.draw());
        document.addEventListener('keydown', (e) => this.handleKeyPress(e));
    }

    // ================= 开局 =================
    /** 本地新开一局（联机开局走 OnlineSession.startMatch） */
    startNewGame() {
        if (window.gameInterface && !window.gameInterface.configured) {
            window.gameInterface.openSetup();
            return;
        }
        if (this.online) { this.session.startMatch(); return; }
        if (this.session) this.session.cancelPending();
        this.newGame(this.session ? this.session.settings : Config.DEFAULT_RULES);
        Utils.showMessage('新游戏开始！红方先行', 'success');
    }

    /** @param {number[]} [removedColors] 人数不足时整色移除的颜色 */
    newGame(rules, removedColors = []) {
        if (this.replaying) this.replay.exit();
        const gs = this.gameState;
        gs.reset();
        gs.setRules(rules);
        for (const color of removedColors) gs.removeColor(color);
        gs.startGame();
        this.gameStartTime = Date.now();
        this._turnMark = null;
        this.boardRenderer.reset();
        if (window.sound) window.sound.play('start');
        this.commit();
    }

    // ================= 走子 =================
    /** 界面发起的走子：联机交给房主裁决，本地直接执行 */
    requestMove(fromX, fromY, toX, toY) {
        if (this.replaying) return;
        if (this.online) this.session.requestMove(fromX, fromY, toX, toY);
        else this.perform({ type: 'move', from: [fromX, fromY], to: [toX, toY] });
    }

    /**
     * 执行一个对局动作（本地 / 联机房主 / 客户端同步共用）。动作不成立返回 false。
     * @param {{type:'move', from:number[], to:number[]}|{type:'undo'|'skip'|'draw'}|{type:'resign', colors:number[], reason?:string}} action
     */
    perform(action) {
        const gs = this.gameState;
        let events = null;
        const fx = {};
        switch (action.type) {
            case 'move':
                fx.move = [...action.from, ...action.to];
                fx.captured = !!gs.getPiece(action.to[0], action.to[1]);
                events = gs.applyMove(...fx.move);
                break;
            case 'undo':
                if (gs.gamePhase === 'playing' && gs.undoMove()) {
                    events = [];
                    if (window.sound) window.sound.play('undo');
                    this.boardRenderer.cancelPremove();
                }
                break;
            case 'resign': events = gs.resign(action.colors, action.reason); break;
            case 'skip': events = gs.skipTurn(); break;
            case 'draw': events = gs.declareDraw(); break;
        }
        if (!events) return false;
        this.commit(events, fx);
        return true;
    }

    /**
     * 局面变化后的唯一出口。
     * @param {Array} events GameState 操作返回的事件
     * @param {{move?:number[], captured?:boolean}} [fx] 动画/提示信息
     */
    commit(events = [], fx = {}) {
        if (!this.online || this.session.isHost) this._markTurn();
        if (!this.replaying) {
            const knocked = events.filter(e => e.type === 'knockout').map(e => e.player);
            // 先抓被淘汰方的“影子”再重绘，让棋子停留一下再淡出
            if (knocked.length) this.boardRenderer.fadeOutPieces(knocked);
            const m = fx.move;
            this.boardRenderer.renderPieces(m ? { fromX: m[0], fromY: m[1], toX: m[2], toY: m[3] } : undefined);
        }
        if (fx.move) this.announceMove(fx);
        this.announce(events);
        this.updateUI();
        if (!this.replaying) this.updateMoveHistory();

        if (!this.online) this.save();
        this.syncEnd();
        // 结算、广播都完成后才执行预备走子
        if (this.online) setTimeout(() => this.boardRenderer.tryExecutePremove(), 0);
    }

    _markTurn() {
        const mark = `${this.gameState.currentPlayer}:${this.gameState.turn}`;
        if (mark !== this._turnMark) {
            this._turnMark = mark;
            this.setTurnElapsed(0);
        }
    }

    /** 本回合已用的毫秒数（当前方离线期间不走） */
    turnElapsed() {
        if (!this.turnStartedAt) return 0;
        return Math.max(0, (this._pausedAt === null ? Date.now() : this._pausedAt) - this.turnStartedAt);
    }

    setTurnElapsed(ms) {
        this.turnStartedAt = Date.now() - ms;
        this._pausedAt = null;
    }

    _pauseTurnClock(paused) {
        if (paused) {
            if (this._pausedAt === null) this._pausedAt = Date.now();
        } else if (this._pausedAt !== null) this.setTurnElapsed(this.turnElapsed());
    }

    announceMove(fx) {
        const last = this.gameState.getLastMove();
        if (last) {
            const mine = !this.online || this.session.myColors.includes(last.player);
            Utils.showMessage(Notation.format(last), mine ? 'success' : 'info');
        }
        if (window.sound) window.sound.play(fx.captured ? 'capture' : 'move');
    }

    /** 一步棋的全部事件合成一个横幅：标题取第一件（出局排在将军前），其余写进小字，不互相覆盖 */
    announce(events) {
        const banners = {
            captured: ['将帅被吃', 'danger', ' 出局'],
            checkmate: ['将死', 'danger', ' 无路可走'],
            stalemate: ['困毙', 'info', ' 无子可动'],
            check: ['将军', 'check', '被将军']
        };
        let first = null;
        const lines = [];
        for (const event of events) {
            if (event.type === 'end') continue;
            const name = Config.PLAYER_COLORS[event.player].name;
            const banner = banners[event.type === 'check' ? 'check' : event.reason];
            if (!banner) {
                Utils.showMessage(`${name}${event.reason === 'kicked' ? '被房主移出' : '认输'}！`, 'warning');
                continue;
            }
            first = first || banner;
            lines.push(name + banner[2]);
            if (event.type === 'check' && window.sound) window.sound.play('check');
        }
        if (first) Utils.showBanner(first[0], first[1], lines.join(' · '));
    }

    /** 本地对局存档：进行中保存，终局清除 */
    save() {
        const phase = this.gameState.gamePhase;
        if (phase === 'playing') this.persistence.saveGameState(this.gameState, this.gameStartTime);
        else if (phase === 'finished') this.persistence.clearSavedState();
    }

    /**
     * 载入一份序列化局面（读档 / 房主恢复 / 联机快照）。数据无效时抛错且不改变当前局面。
     * @param {number} [elapsed] 本回合已进行的毫秒数
     */
    loadState(game, startedAt, elapsed = 0) {
        this.gameState.load(game);
        this.gameStartTime = startedAt || Date.now();
        this._turnMark = `${this.gameState.currentPlayer}:${this.gameState.turn}`;
        this.setTurnElapsed(elapsed);
        // 本地读档后，下一局与规则界面沿用存档里的规则
        if (this.session && !this.online) {
            const rules = this.gameState.rules;
            // 混战的胜利条件是固定值，不能带进下一局的组队设置
            this.session.settings = Object.assign({}, rules,
                rules.mode === Config.MODES.FFA && { victory: Config.DEFAULT_RULES.victory });
            this.session._syncSettingsUI();
        }
        this.boardRenderer.reset();
        this.updateUI();
        if (!this.replaying) this.updateMoveHistory();
        this.syncEnd();
    }

    /** 回到未开局状态（离开联机房间时） */
    resetToReady() {
        if (this.replaying) this.replay.exit();
        this.gameState.reset();
        this.gameStartTime = null;
        this.boardRenderer.reset();
        this.updateUI();
        this.updateMoveHistory();
        this.syncEnd();
    }

    // ================= 悔棋 / 求和 / 认输 =================
    undoMove() {
        if (!this.canAct()) { Utils.showMessage('当前无法悔棋', 'warning'); return; }
        if (!this.gameState.moveHistory.length) { Utils.showMessage('没有可悔棋的步数', 'warning'); return; }
        const match = this.matchKey;
        Utils.confirmModal('确定要悔棋吗？').then(ok => {
            if (!ok || !this.canAct() || this.matchKey !== match) return;
            if (this.online) this.session.requestUndo();
            else if (this.perform({ type: 'undo' })) Utils.showMessage('已悔棋', 'success');
            else Utils.showMessage('悔棋失败：不能悔过出局', 'error');
        });
    }

    draw() {
        if (!this.canAct()) return;
        const online = this.online;
        const match = this.matchKey;
        Utils.confirmModal(online ? '确定要提议和棋吗？（需其他玩家同意）' : '确定要和棋吗？和棋后本局立即结束。').then(ok => {
            if (!ok || !this.canAct() || this.matchKey !== match) return;
            if (online) { this.session.requestDraw(); return; }
            Utils.showMessage('和棋', 'info');
            this.perform({ type: 'draw' });
        });
    }

    surrender() {
        if (!this.canAct()) return;
        const online = this.online;
        const player = this.gameState.currentPlayer;
        const name = Config.PLAYER_COLORS[player].name;
        const match = this.matchKey;
        Utils.confirmModal(online ? '确定要认输吗？' : `${name}确定要认输吗？`).then(ok => {
            if (!ok || !this.canAct() || this.matchKey !== match) return;
            if (online) this.session.requestResign();
            else if (this.gameState.currentPlayer === player) this.perform({ type: 'resign', colors: [player] });
        });
    }

    // ================= 终局 =================
    /** 终局只结算一次；局面回到非终局（新开局/收到新局快照）后自动复位 */
    syncEnd() {
        if (this.gameState.gamePhase !== 'finished') {
            if (this._ended && window.gameInterface) window.gameInterface.closeModalById('resultModal');
            this._ended = false;
            clearTimeout(this._resultTimer);
            return;
        }
        if (this._ended) return;
        this._ended = true;
        if (window.sound) window.sound.play('end');
        // 认输/和棋直接结束时没有换手，选中圈与可走点要在这里清掉
        this.boardRenderer.cancelPremove();
        this.boardRenderer.clearSelection();
        // 稍作停顿再弹结算面板，让“淘汰淡出”动画看得清
        this._resultTimer = setTimeout(() => this.showGameResult(), 850);
    }

    showGameResult() {
        const gs = this.gameState;
        const winner = gs.winner;
        let title = '对局结束';
        if (gs.isDraw) title = '和棋';
        else if (winner === 'TEAM1') title = '红蓝队获胜';
        else if (winner === 'TEAM2') title = '绿黑队获胜';
        else if (typeof winner === 'number') title = `${Config.PLAYER_COLORS[winner].name}获胜`;

        const el = id => document.getElementById(id);
        const t = el('resultTitle'), b = el('resultBody');
        if (t) t.textContent = title;
        if (b) {
            let html = '';
            if (gs.ranking && gs.ranking.length) {
                html += '<h4>排名</h4><ol>' + gs.ranking.map(k => `<li>${Utils.escapeHtml(this._rankLabel(k))}</li>`).join('') + '</ol>';
            }
            html += `<div>总回合数：${gs.turn - 1}</div>`;
            html += `<div>游戏时长：${Utils.escapeHtml(this.getGameDuration())}</div>`;
            b.innerHTML = html;
        }
        const rb = el('resultReplayBtn');
        if (rb) rb.classList.toggle('hidden', !gs.moveHistory.length);
        if (window.gameInterface) window.gameInterface.openModal('resultModal');
    }

    _rankLabel(key) {
        if (key === 'TEAM1') return '红蓝队';
        if (key === 'TEAM2') return '绿黑队';
        return Config.PLAYER_COLORS[key].name;
    }

    getGameDuration() {
        if (!this.gameStartTime) return '未知';
        const duration = Date.now() - this.gameStartTime;
        return `${Math.floor(duration / 60000)}分${Math.floor((duration % 60000) / 1000)}秒`;
    }

    // ================= 界面 =================
    updateUI() {
        this.updateCurrentPlayerDisplay();
        this.updateGameStatus();
        this.updatePieceCount();
        this.updateCapturedTray();
        this.updateButtons();
        this.updateBoardEnabled();
        this.updateTurnTimer();
    }

    /**
     * 每步倒计时（仅提示）：只在联机对局进行中、且不在回放时计时。60 秒，≤10s 变红。
     * 当前方离线时停表，回来后接着走（人不在，计时与催促都没意义）。
     */
    updateTurnTimer() {
        const gs = this.gameState;
        const live = gs.gamePhase === 'playing' && this.online;
        const away = live && this.session.isColorOffline(gs.currentPlayer);
        this._pauseTurnClock(away);
        const running = live && !away && !this.replaying;
        const key = running ? `${gs.currentPlayer}:${gs.turn}:${this.turnStartedAt}` : 'off';
        if (key === this._timerKey) return;
        this._timerKey = key;
        clearInterval(this._timerId);
        this._timerId = null;
        if (!running) { this._renderTurnTimer(-1); return; }
        const startedAt = this.turnStartedAt || Date.now();
        const remainOf = () => Math.max(0, Math.min(60, 60 - Math.floor((Date.now() - startedAt) / 1000)));
        this._renderTurnTimer(remainOf());
        this._timerId = setInterval(() => {
            const remain = remainOf();
            this._renderTurnTimer(remain);
            if (remain <= 0) {
                clearInterval(this._timerId);
                this._timerId = null;
                Utils.showMessage(`该 ${Config.PLAYER_COLORS[this.gameState.currentPlayer].name} 走棋了`, 'info');
            }
        }, 1000);
        if (this._timerId && this._timerId.unref) this._timerId.unref();   // Node（测试）中不因它拖住进程
    }

    _renderTurnTimer(sec) {
        const el = document.getElementById('turnTimer');
        const row = document.getElementById('turnTimerRow');
        const barRow = document.getElementById('turnBarRow');
        const bar = document.getElementById('turnBar');
        if (sec < 0) {
            if (el) { el.textContent = ''; el.classList.remove('timer--red'); }
            if (row) row.classList.add('hidden');
            if (barRow) barRow.classList.add('hidden');
            if (bar) { bar.style.width = '0%'; bar.classList.remove('timer--red'); }
            return;
        }
        if (row) row.classList.remove('hidden');
        if (barRow) barRow.classList.remove('hidden');
        if (bar) {
            bar.style.width = (sec / 60) * 100 + '%';
            bar.classList.toggle('timer--red', sec <= 10);
        }
        if (!el) return;
        el.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
        el.classList.toggle('timer--red', sec <= 10);
    }

    /** 只有对局进行中才允许操作棋盘（回放时由 Replay 接管） */
    updateBoardEnabled() {
        if (!this.replaying) this.boardRenderer.setEnabled(this.gameState.gamePhase === 'playing');
    }

    updateCurrentPlayerDisplay() {
        const el = document.getElementById('currentPlayer');
        if (!el) return;
        const player = this.gameState.currentPlayer;
        el.textContent = Config.PLAYER_COLORS[player].name;
        const pill = document.getElementById('turnPill');
        if (pill) pill.dataset.p = String(player);   // 胶囊按行棋方着色（CSS [data-p]）
    }

    updateGameStatus() {
        const el = document.getElementById('gameStatus');
        if (!el) return;
        const phase = this.gameState.gamePhase;
        el.textContent = phase === 'ready' ? '等待开始（点击『新游戏』）'
            : phase === 'playing' ? `第${this.gameState.turn}回合` : '游戏结束';
    }

    updatePieceCount() {
        ['red', 'blue', 'green', 'black'].forEach((color, index) => {
            const el = document.getElementById(`${color}Pieces`);
            if (el) el.textContent = this.gameState.pieceCounts[index];
        });
    }

    updateButtons() {
        const gs = this.gameState;
        const mine = this.online ? this.session.myColors : null;
        const spectator = !!mine && !mine.length;
        const out = !!mine && mine.length > 0 && mine.every(c => gs.eliminationOrder.includes(c));
        const playing = this.canAct() && !spectator && !out;
        const set = (id, enabled) => { const el = document.getElementById(id); if (el) el.disabled = !enabled; };
        set('undoBtn', playing && gs.moveHistory.length > 0);
        set('surrenderBtn', playing);
        set('drawBtn', playing);
    }

    updateMoveHistory() {
        const el = document.getElementById('moveHistory');
        if (!el) return;
        const { moveHistory: moves, undoLog: undos } = this.gameState;
        const make = (tag, className, text) => {
            const node = document.createElement(tag);
            node.className = className;
            node.textContent = text;
            return node;
        };
        const line = (m, extra, prefix) => make('div', `text-sm ${extra}${Config.PLAYER_COLORS[m.player].color}`, prefix + Notation.format(m));

        let list = this._historyList;
        if (!list || list.empty.parentNode !== el) {   // 首次显示，或刚退出回放（回放借用同一个面板）
            list = this._historyList = {
                empty: make('p', 'text-gray-500 text-sm', '暂无移动记录'),
                undoHead: make('div', 'move-subhead', '悔棋记录'),
                rows: [], undoRows: [], lastUndo: undefined
            };
            el.replaceChildren(list.empty, list.undoHead);
        }

        // 走子记录只在末尾增减，因此只动变化的那几行（最新在上）
        const rows = list.rows;
        while (rows.length && rows[rows.length - 1].move !== moves[rows.length - 1]) rows.pop().node.remove();
        for (const move of moves.slice(rows.length)) {
            const node = line(move, '', '');
            list.empty.after(node);
            rows.push({ move, node });
        }
        const lastUndo = undos[undos.length - 1];
        if (list.lastUndo !== lastUndo) {
            list.lastUndo = lastUndo;
            list.undoRows.forEach(node => node.remove());
            list.undoRows = undos.map(m => line(m, 'move-line--undo ', '↩ ')).reverse();
            list.undoHead.after(...list.undoRows);
        }
        list.undoHead.classList.toggle('hidden', !undos.length);
        list.empty.classList.toggle('hidden', moves.length + undos.length > 0);
        el.scrollTop = 0;
    }

    /** 吃子托盘：由走子历史派生，按被吃方颜色分组 */
    updateCapturedTray() {
        const el = document.getElementById('capturedTray');
        if (!el) return;
        const byPlayer = [[], [], [], []];
        for (const m of this.gameState.moveHistory) if (m.captured) byPlayer[m.captured.player].push(m.captured.type);
        const html = byPlayer.map((types, p) => types.length
            ? `<div class="cap-row"><span class="cap-label">${Config.PLAYER_COLORS[p].name}被吃</span>`
              + types.map(t => `<span class="cap cap--${p}">${Config.PIECE_NAMES[p][t]}</span>`).join('') + '</div>'
            : '').join('');
        if (html !== this._trayHtml) el.innerHTML = this._trayHtml = html;
    }

    handleKeyPress(e) {
        // 正在输入框里打字时不抢快捷键
        if (e.target && e.target.closest && e.target.closest('input, textarea, select')) return;
        if (e.ctrlKey && e.key === 'n') {
            e.preventDefault();
            if (window.gameInterface) window.gameInterface.openSetup();
            return;
        }
        if (!this.canAct()) return;
        if (e.key === 'Escape') this.boardRenderer.clearSelection();
        else if (e.ctrlKey && e.key === 'z') {
            e.preventDefault();
            this.undoMove();
        }
    }
}

// 导出类（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = GameEngine;
}
