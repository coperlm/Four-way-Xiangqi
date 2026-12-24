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
        this.editor = null;           // BoardEditor 构造时挂入
        this.bots = {};               // 本地对局：由电脑控制的颜色 { 颜色: 棋力 }（联机的在座位名册里）
        this.botDriver = new BotDriver(this);
        this.attention = new Attention(this);
        this.gameStartTime = null;    // 本机时钟；读档、重连后按已下的时长倒推
        this.gameEndTime = null;
        this.turnStartedAt = null;    // 本回合开始时间（本机时钟，已扣除停表的时长）
        this._pausedAt = null;        // 当前方离线而停表的时刻

        this._turnMark = null;
        this._timerKey = null;
        this._timerId = null;
        this._resultTimer = null;
        this._ended = false;
        this._historyList = null;     // “走子记录”面板里已有的行

        this.bindEvents();
        this.updateUI();
    }

    get online() { return !!(this.session && this.session.active); }
    /** 盖在实时对局上面的画面：回放或摆棋；没有则为 null */
    get overlay() { return [this.replay, this.editor].find(o => o && o.active) || null; }

    /** 画面上显示的局面 */
    get shown() { return (this.overlay && this.overlay.state) || this.gameState; }

    /** 当前是否允许悔棋/认输/求和等实时对局操作 */
    canAct() { return !this.overlay && this.gameState.gamePhase === 'playing'; }

    /** 本局各座位由谁控制（本地对局只列出电脑） */
    owners() {
        return this.online ? this.session.seatList()
            : Object.entries(this.bots).map(([color, bot]) => ({ name: '电脑', colors: [+color], online: true, bot }));
    }

    /** 该颜色由电脑控制时返回它的棋力，否则为 null */
    botLevel(color) {
        const seat = this.owners().find(s => s.colors.includes(color));
        return seat && seat.bot ? Bot.level(seat.bot) : null;
    }

    /** 从当前行棋方数起，第一个还在场的真人；没有则为 undefined */
    nextHuman() {
        const gs = this.gameState, order = Config.TURN_ORDER, at = order.indexOf(gs.currentPlayer);
        return [0, 1, 2, 3].map(i => order[(at + i) % 4]).find(c => gs.hasKing(c) && !this.botLevel(c));
    }

    humansInPlay() { return this.nextHuman() !== undefined; }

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
        const ui = window.gameInterface;
        this.newGame(this.session ? this.session.settings : Config.DEFAULT_RULES, [], ui ? ui.readBots() : {}, ui ? ui.start : null);
        Utils.showMessage(`新游戏开始！${Config.PLAYER_COLORS[this.gameState.currentPlayer].name}先行`, 'success');
    }

    /**
     * @param {number[]} [removedColors] 人数不足时整色移除的颜色
     * @param {Object<number,string>} [bots] 本地对局里由电脑控制的颜色
     * @param {{pieces:Array, cp:number}|null} [start] 自己摆的开局局面
     */
    newGame(rules, removedColors = [], bots = {}, start = null) {
        if (this.overlay) this.overlay.exit();
        const gs = this.gameState;
        if (start) gs.setStart(start);
        else gs.reset();
        gs.setRules(rules);
        this.bots = Bot.seats(bots);
        for (const color of removedColors) gs.removeColor(color);
        gs.startGame();
        this.gameStartTime = Date.now();
        this._turnMark = null;
        this.boardRenderer.reset();
        if (window.sound) window.sound.play('start');
        // 自己摆的局面可能一上来就有人被将军，或先走的一方无子可动
        this.commit(start ? gs.settle() : []);
    }

    // ================= 走子 =================
    /** 界面发起的走子：联机交给房主裁决，本地直接执行 */
    requestMove(fromX, fromY, toX, toY) {
        if (this.overlay) return;
        if (this.online) this.session.requestMove(fromX, fromY, toX, toY);
        else this.perform({ type: 'move', from: [fromX, fromY], to: [toX, toY] });
    }

    /**
     * 执行一个对局动作（本地 / 联机房主 / 客户端同步共用）。动作不成立返回 false。
     * @param {{type:'move', from:number[], to:number[]}|{type:'undo', plies?:number}|{type:'skip'|'draw'}|{type:'resign', colors:number[], reason?:string}} action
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
                if (gs.gamePhase !== 'playing') break;
                for (let left = action.plies ?? 1; left > 0 && gs.undoMove(); left--) events = [];
                if (events) {
                    if (window.sound) window.sound.play('undo');
                    this.boardRenderer.cancelPremove();
                }
                break;
            case 'resign': events = gs.resign(action.colors, action.reason); break;
            case 'skip': events = gs.skipTurn(); break;   // 只有 2.6 及以前的房主会发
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
        if (!this.overlay) {
            const knocked = events.filter(e => e.type === 'knockout').map(e => e.player);
            // 先抓被淘汰方的“影子”再重绘，让棋子停留一下再淡出
            if (knocked.length) this.boardRenderer.fadeOutPieces(knocked);
            const m = fx.move;
            this.boardRenderer.renderPieces(m ? { fromX: m[0], fromY: m[1], toX: m[2], toY: m[3] } : undefined);
        }
        if (fx.move) this.announceMove(fx);
        this.announce(events);
        if (fx.move) this.suggestDraw();
        this.updateUI();
        if (!this.overlay) this.updateMoveHistory();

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
        // 画面上有落点标记和走子记录，不再弹提示；读屏仍要念出来
        const live = document.getElementById('moveLive');
        if (live) live.textContent = Notation.format(this.gameState.getLastMove());
        if (window.sound) window.sound.play(fx.captured ? 'capture' : 'move');
    }

    /** 一步棋的全部事件合成一个横幅：标题和颜色取第一件（出局排在将军前），其余写进小字，不互相覆盖 */
    announce(events) {
        const banners = {
            captured: ['将帅被吃', ' 出局'],
            checkmate: ['将死', ' 无路可走'],
            stalemate: ['困毙', ' 无子可动'],
            check: ['将军', '被将军']
        };
        let first = null;
        const lines = [], left = [];
        for (const event of events) {
            if (event.type === 'end') continue;
            const name = Config.PLAYER_COLORS[event.player].name;
            const banner = banners[event.type === 'check' ? 'check' : event.reason];
            if (!banner) {
                left.push(name + (event.reason === 'kicked' ? '被房主移出' : '认输'));
                continue;
            }
            first = first || [banner[0], event.player];
            lines.push(name + banner[1]);
            if (event.type === 'check' && window.sound) window.sound.play('check');
        }
        if (left.length) Utils.showMessage(`${left.join('，')}！`, 'warning');
        if (first) Utils.showBanner(...first, lines.join(' · '));
    }

    /** 久无吃子时提醒可以求和；不强制判和，要不要继续由玩家定 */
    suggestDraw() {
        const quiet = Bot.quietPlies(this.gameState);
        if (!quiet || quiet % Bot.STALE_PLIES || !this.participating()) return;
        Utils.showMessage(`已连续 ${quiet} 手没有吃子，想结束可以点「求和」`, 'info', 6000);
    }

    /** 本地对局存档：进行中保存，终局清除 */
    save() {
        const phase = this.gameState.gamePhase;
        if (phase === 'playing') this.persistence.saveGameState(this.gameState, this.playedMs(), this.bots);
        else if (phase === 'finished') this.persistence.clearSavedState();
    }

    /**
     * 载入一份序列化局面（读档 / 房主恢复 / 联机快照）。数据无效时抛错且不改变当前局面。
     * @param {number} [elapsed] 本回合已进行的毫秒数
     * @param {Object<number,string>} [bots] 本地存档里由电脑控制的颜色
     */
    loadState(game, startedAt, elapsed = 0, bots = {}) {
        this.gameState.load(game);
        this.bots = Bot.seats(bots);
        this.gameStartTime = startedAt || Date.now();
        this.gameEndTime = null;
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
        if (!this.overlay) this.updateMoveHistory();
        this.syncEnd();
    }

    /** 回到未开局状态（离开联机房间时） */
    resetToReady() {
        if (this.overlay) this.overlay.exit();
        this.gameState.reset();
        this.bots = {};
        this.gameStartTime = null;
        this.boardRenderer.reset();
        this.updateUI();
        this.updateMoveHistory();
        this.syncEnd();
    }

    // ================= 悔棋 / 求和 / 认输 =================
    /**
     * 悔棋要执行的动作：退到真人的上一步，其间电脑走的一并退掉（只退电脑那步的话，它马上又走一遍）。
     * 没有棋可悔或会悔过出局时返回 null。
     */
    undoAction() {
        const { moveHistory: moves, eliminationLog: log } = this.gameState;
        const floor = log.length ? log[log.length - 1].atMove : 0;
        for (let plies = 1; plies <= moves.length - floor; plies++) {
            if (!this.botLevel(moves[moves.length - plies].player)) return { type: 'undo', plies };
        }
        return null;
    }

    /** 悔棋没成的原因（联机时两人同时悔棋，后到的那次可能已经没有棋可悔） */
    undoRefusal() {
        const { moveHistory: moves, eliminationLog: log } = this.gameState;
        return moves.length && log.length ? '悔棋失败：不能悔过出局' : '没有可悔棋的步数';
    }

    undoMove() {
        if (!this.canAct()) { Utils.showMessage('当前无法悔棋', 'warning'); return; }
        if (!this.undoAction()) { Utils.showMessage(this.undoRefusal(), 'warning'); return; }
        const match = this.matchKey;
        Utils.confirmModal('确定要悔棋吗？').then(ok => {
            if (!ok || !this.canAct() || this.matchKey !== match) return;
            if (this.online) { this.session.requestUndo(); return; }
            const action = this.undoAction();   // 确认框开着时电脑可能又走了一步
            if (action && this.perform(action)) Utils.showMessage('已悔棋', 'success');
            else Utils.showMessage(this.undoRefusal(), 'error');
        });
    }

    /** 电脑是否拒绝和棋 */
    botsRefuseDraw() { return Bot.refusesDraw(this.gameState, color => !!this.botLevel(color)); }

    draw() {
        if (!this.canAct()) return;
        const online = this.online;
        const match = this.matchKey;
        const question = online ? '确定要提议和棋吗？（需其他玩家同意）'
            : Object.keys(this.bots).length ? '确定要提议和棋吗？（需电脑同意）' : '确定要和棋吗？和棋后本局立即结束。';
        Utils.confirmModal(question).then(ok => {
            if (!ok || !this.canAct() || this.matchKey !== match) return;
            if (online) { this.session.requestDraw(); return; }
            if (this.botsRefuseDraw()) { Utils.showMessage('电脑不同意和棋', 'warning'); return; }
            Utils.showMessage('和棋', 'info');
            this.perform({ type: 'draw' });
        });
    }

    surrender() {
        if (!this.canAct()) return;
        const online = this.online;
        const player = this.nextHuman();   // 本地对局轮到电脑时，算接下来要走的真人认输
        if (!online && player === undefined) return;
        const match = this.matchKey;
        Utils.confirmModal(online ? '确定要认输吗？' : `${Config.PLAYER_COLORS[player].name}确定要认输吗？`).then(ok => {
            if (!ok || !this.canAct() || this.matchKey !== match) return;
            if (online) this.session.requestResign();
            else this.perform({ type: 'resign', colors: [player] });
        });
    }

    // ================= 终局 =================
    /** 终局只结算一次；局面回到非终局（新开局/收到新局快照）后自动复位 */
    syncEnd() {
        if (this.gameState.gamePhase !== 'finished') {
            this.gameEndTime = null;
            if (this._ended && window.gameInterface) window.gameInterface.closeModalById('resultModal');
            this._ended = false;
            clearTimeout(this._resultTimer);
            return;
        }
        this.gameEndTime ??= Date.now();
        if (this._ended) return;
        this._ended = true;
        const text = this.replay.exportText();
        if (text) this.persistence.saveLast(text);
        if (window.sound) window.sound.play('end');
        // 认输/和棋直接结束时没有换手，选中圈与可走点要在这里清掉
        this.boardRenderer.cancelPremove();
        this.boardRenderer.clearSelection();
        // 稍作停顿再弹结算面板，让“淘汰淡出”动画看得清
        this._resultTimer = setTimeout(() => this.showGameResult(), 850);
    }

    showGameResult() {
        const box = document.getElementById('resultBox');
        if (!box) return;
        const gs = this.gameState;
        const colorsOf = side => Config.TEAMS[side] || [side];
        const nameOf = side => Config.TEAM_NAMES[side] || Config.PLAYER_COLORS[side].name;
        const won = gs.winner !== null && !gs.isDraw;
        const place = (gs.ranking || []).findIndex(side => gs.teamKey(colorsOf(side)[0]) === this.mySide()) + 1;
        const make = (tag, className, text = '') => {
            const node = document.createElement(tag);
            node.className = className;
            node.textContent = text;
            return node;
        };

        document.getElementById('resultTitle').textContent = gs.isDraw ? '和棋' : won ? `${nameOf(gs.winner)}获胜` : '对局结束';
        if (won) box.style.setProperty('--win', `var(--p${colorsOf(gs.winner)[0]})`);
        else box.style.removeProperty('--win');

        const list = make('ol', 'ranking');
        (gs.ranking || []).forEach((side, i) => {
            const row = make('li', '');
            row.append(make('i', '', String(i + 1)), ...colorsOf(side).map(color => {
                const disc = make('span', 'disc', Config.PIECE_NAMES[color].king);
                disc.dataset.player = color;
                return disc;
            }));
            const players = this.online ? this.session.seatList().filter(s => s.colors.some(c => colorsOf(side).includes(c))) : [];
            row.append(make('span', '', [nameOf(side), players.map(s => s.name).join('、')].filter(Boolean).join(' · ')));
            list.append(row);
        });
        const mine = !won || !place ? '' : place === 1 ? '你赢了！' : gs.rules.mode === Config.MODES.FFA ? `你是第 ${place} 名` : '你输了';
        document.getElementById('resultBody').replaceChildren(make('p', 'result__mine', mine), list,
            make('p', 'result__stats', `共 ${gs.turn - 1} 回合 · 用时 ${this.getGameDuration()}`));
        document.getElementById('resultReplayBtn').classList.toggle('hidden', !gs.moveHistory.length);
        this.updateResultActions();
        if (window.gameInterface) window.gameInterface.openModal('resultModal');
    }

    /** 只有房主能开下一局；结算窗口开着时房主可能换人、连接可能因久无操作断开，所以随界面刷新 */
    updateResultActions() {
        const again = document.getElementById('resultAgainBtn');
        if (!again) return;
        const waiting = this.online && !this.session.isHost;
        const suspended = !!(this.session && this.session.suspended);
        again.classList.toggle('hidden', waiting);
        again.querySelector('span').textContent = suspended ? '重新连接' : '再来一局';
        const note = document.getElementById('resultWaiting');
        note.textContent = suspended ? '太久没有操作，已断开连接以节省流量' : '等房主开下一局';
        note.classList.toggle('hidden', !waiting && !suspended);
    }

    /** 本局下了多少毫秒；终局后不再增加 */
    playedMs() { return this.gameStartTime ? Math.max(0, (this.gameEndTime ?? Date.now()) - this.gameStartTime) : 0; }

    getGameDuration() {
        const duration = this.playedMs();
        return `${Math.floor(duration / 60000)}分${Math.floor((duration % 60000) / 1000)}秒`;
    }

    // ================= 界面 =================
    updateUI() {
        this.updateGameStatus();
        this.updateSeats();
        this.updateButtons();
        this.updateResultActions();
        this.updateBoardEnabled();
        this.updateTurnTimer();
        this.botDriver.update();
        this.attention.update();
    }

    /**
     * 每步倒计时（仅提示）：只在联机对局进行中、且没有回放或摆棋时计时。60 秒，≤10s 变红。
     * 当前方离线时停表，回来后接着走（人不在，计时与催促都没意义）。
     */
    updateTurnTimer() {
        const gs = this.gameState;
        const live = gs.gamePhase === 'playing' && this.online;
        const away = live && this.session.isColorOffline(gs.currentPlayer);
        this._pauseTurnClock(away);
        const running = live && !away && !this.overlay;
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

    /** 只有对局进行中才允许操作棋盘（回放、摆棋时由它们接管） */
    updateBoardEnabled() {
        if (!this.overlay) this.boardRenderer.setEnabled(this.gameState.gamePhase === 'playing');
    }

    /** 顶栏：轮到谁、第几回合 */
    updateGameStatus() {
        const el = document.getElementById('gameStatus');
        if (!el) return;
        const { gamePhase, currentPlayer, turn } = this.gameState;
        const { overlay } = this;
        const playing = gamePhase === 'playing' && !overlay;
        const pill = document.getElementById('turnPill');
        pill.classList.toggle('hidden', !playing);
        pill.dataset.p = String(currentPlayer);
        document.getElementById('currentPlayer').textContent = Config.PLAYER_COLORS[currentPlayer].name;
        el.textContent = overlay ? (overlay === this.editor ? '摆棋' : '回放中') : playing ? `第${turn}回合` : gamePhase === 'ready' ? '未开始' : '对局结束';
    }

    /** 四张玩家卡：昵称、状态、剩余与被吃棋子、是否轮到他 */
    updateSeats() {
        const gs = this.shown;
        const live = gs === this.gameState, players = live ? this.owners() : [], side = live && this.mySide();
        const teams = gs.rules.mode === Config.MODES.TEAM;
        const lost = [[], [], [], []];
        for (const m of gs.moveHistory) if (m.captured) lost[m.captured.player].unshift(m.captured.type);

        for (let p = 0; p < 4; p++) {
            const seat = document.getElementById(`seat${p}`);
            if (!seat) return;
            const owner = players.find(s => s.colors.includes(p));
            const mine = !!owner && this.online && owner.key === this.session.key;
            const absent = gs.outOfPlay.includes(p);
            const out = !absent && !gs.pieceCounts[p] && gs.gamePhase !== 'ready';
            const color = Config.PLAYER_COLORS[p].name;
            const set = (part, text) => {
                const el = seat.querySelector(`.seat__${part}`);
                if (el.textContent !== text) el.textContent = text;
            };
            set('name', (owner && owner.name) || color);
            set('tag', absent ? '未上场' : out ? '出局' : mine ? '你' : !owner ? '' : owner.away ? '电脑代下' : owner.bot ? Bot.label(Bot.level(owner.bot)) : owner.online ? '' : '离线');
            const mate = teams && !absent && gs.teamKey(p) === side && (this.online ? !mine : !!owner);
            set('team', mate ? '队友' : owner ? color : teams ? Config.TEAM_NAMES[gs.teamKey(p)] : '');
            set('count', `${gs.pieceCounts[p]} 子`);
            const glyphs = lost[p].map(type => Config.PIECE_NAMES[p][type]).join('');
            if (seat.dataset.lost !== glyphs) {
                seat.dataset.lost = glyphs;
                seat.querySelector('.seat__lost').innerHTML = [...glyphs].map(g => `<span>${g}</span>`).join('');
            }
            seat.classList.toggle('seat--mine', mine);
            seat.classList.toggle('seat--mate', mate);
            seat.classList.toggle('seat--out', absent || out);
            seat.classList.toggle('seat--active', gs.gamePhase === 'playing' && gs.currentPlayer === p);
        }
    }

    /** 本机的人在哪一方（阵营键）；旁观，或几个人轮流用一台设备、分属两边时为 null */
    mySide() {
        const gs = this.gameState;
        const mine = this.online ? this.session.myColors : [0, 1, 2, 3].filter(c => !this.botLevel(c) && !gs.outOfPlay.includes(c));
        const sides = new Set(mine.map(c => gs.teamKey(c)));
        return sides.size === 1 ? [...sides][0] : null;
    }

    /** 本机的人是否还在这一局里（不是旁观，也没有全部出局） */
    participating() {
        if (!this.canAct()) return false;
        return this.online ? this.session.myColors.some(c => !this.gameState.eliminationOrder.includes(c)) : this.humansInPlay();
    }

    updateButtons() {
        const playing = this.participating();
        const set = (id, enabled) => { const el = document.getElementById(id); if (el) el.disabled = !enabled; };
        set('undoBtn', playing && this.gameState.moveHistory.length > 0);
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
        const line = (m, extra, prefix) => make('div', `move-line p${m.player}${extra}`, prefix + Notation.format(m));

        let list = this._historyList;
        if (!list || list.empty.parentNode !== el) {   // 首次显示，或刚退出回放（回放借用同一个面板）
            list = this._historyList = {
                empty: make('p', 'move-empty', '还没有走子'),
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
            list.undoRows = undos.map(m => line(m, ' move-line--undo', '↩ ')).reverse();
            list.undoHead.after(...list.undoRows);
        }
        list.undoHead.classList.toggle('hidden', !undos.length);
        list.empty.classList.toggle('hidden', moves.length + undos.length > 0);
        el.scrollTop = el.scrollLeft = 0;
    }

    handleKeyPress(e) {
        // 正在输入框里打字时不抢快捷键
        if (e.target && e.target.closest && e.target.closest('input, textarea, select')) return;
        if (e.ctrlKey && e.key === 'n') {
            e.preventDefault();
            if (window.gameInterface) window.gameInterface.openSetup();
            return;
        }
        if (this.editor && this.editor.active) {
            if (!window.gameInterface._topDialog()) this.editor.onKey(e);
            return;
        }
        if (this.overlay) {   // 正在看回放
            const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
            if (step && !window.gameInterface._topDialog()) this.replay.goto(this.replay.index + step);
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
