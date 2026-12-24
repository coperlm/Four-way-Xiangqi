// 游戏状态管理类：棋盘 + 规则结算 + 序列化。
// 所有改变局面的操作都在这里完成并返回“事件列表”，本地对局 / 联机房主 / 联机客户端 / 回放共用同一套，
// 因此同样的输入在任何一端都得到同样的局面。
class GameState {
    constructor() {
        this.rules = Object.assign({}, Config.DEFAULT_RULES);
        this.ruleValidator = null;   // 由 RuleValidator 构造时注入
        this.reset();
    }

    /**
     * 重置到开局（保留房间规则）
     */
    reset() {
        this.board = this.initializeBoard();
        this.currentPlayer = 0;          // 从红方开始
        this.gamePhase = 'ready';        // ready, playing, finished
        this.moveHistory = [];
        this.selectedPiece = null;
        this.possibleMoves = [];
        this.winner = null;
        this.turn = 1;
        this.eliminationOrder = [];      // 被淘汰玩家的先后顺序
        this.eliminationLog = [];        // [{player, atMove}] 淘汰事件（回放用）
        this.ranking = null;             // 结算排名（从高到低）
        this.isDraw = false;
        this.undoLog = [];               // 悔棋记录（单独记录，不混入 moveHistory）
        this.start = null;               // 自己摆的开局局面 { pieces, cp }；标准开局为 null
        this.outOfPlay = [];             // 开局即被移除的颜色（如 3 人组队时多余的一方）：不算“出局”
        this.pieceCounts = { 0: 10, 1: 10, 2: 10, 3: 10 };
        this.initializePieces();
    }

    initializeBoard() {
        const board = [];
        for (let x = 0; x < Config.BOARD_SIZE; x++) {
            board[x] = new Array(Config.BOARD_SIZE).fill(null);
        }
        return board;
    }

    initializePieces() {
        for (let player = 0; player < 4; player++) {
            for (const pos of Config.INITIAL_POSITIONS[player]) {
                this.setPiece(pos.x, pos.y, new ChessPiece(pos.type, player, pos.x, pos.y, pos.facing || null));
            }
        }
    }

    setPiece(x, y, piece) {
        if (Utils.isValidPosition(x, y)) {
            this.board[x][y] = piece;
            if (piece) {
                piece.x = x;
                piece.y = y;
            }
        }
    }

    getPiece(x, y) {
        return Utils.isValidPosition(x, y) ? this.board[x][y] : null;
    }

    removePiece(x, y) {
        if (!Utils.isValidPosition(x, y)) return null;
        const piece = this.board[x][y];
        this.board[x][y] = null;
        return piece;
    }

    /**
     * 只移动棋子并记录（不校验、不结算）。对局请用 applyMove；这里供回放重建与推演使用。
     */
    movePiece(fromX, fromY, toX, toY) {
        const piece = this.getPiece(fromX, fromY);
        if (!piece) return false;
        const captured = this.getPiece(toX, toY);

        this.removePiece(fromX, fromY);
        if (captured) this.pieceCounts[captured.player]--;
        this.setPiece(toX, toY, piece);

        this.moveHistory.push({
            player: piece.player,
            piece: piece.type,
            from: { x: fromX, y: fromY },
            to: { x: toX, y: toY },
            captured,
            turn: this.turn
        });
        this.nextPlayer();
        return true;
    }

    // ================= 对局操作：返回事件数组；操作不成立返回 null =================
    // 事件：{type:'knockout', player, reason:'captured'|'checkmate'|'stalemate'|'resign'|'kicked'}
    //       {type:'check', player}（这次操作之后才被将军的）   {type:'end'}

    applyMove(fromX, fromY, toX, toY) {
        if (this.gamePhase !== 'playing' || !this.ruleValidator.isValidMove(fromX, fromY, toX, toY)) return null;
        const checked = this.checkedPlayers();
        this.movePiece(fromX, fromY, toX, toY);
        return this.settle([], checked);
    }

    /** 认输 / 被移出：整组颜色一起淘汰后再判终局（避免淘汰第一个就结束、第二个没处理） */
    resign(colors, reason = 'resign') {
        if (this.gamePhase !== 'playing') return null;
        const checked = this.checkedPlayers();
        const events = [];
        for (const player of colors) {
            if (!this.hasKing(player)) continue;
            this.eliminatePlayer(player);
            events.push({ type: 'knockout', player, reason });
        }
        return events.length ? this.settle(events, checked) : null;
    }

    /** 跳过当前方回合（2.6 及以前的房主对离线玩家的处理）：只推进回合，不动棋盘 */
    skipTurn() {
        if (this.gamePhase !== 'playing') return null;
        this.selectedPiece = null;
        const checked = this.checkedPlayers();
        this.nextPlayer();
        return this.settle([], checked);
    }

    /** 正被将军的各方，从当前行棋方数起 */
    checkedPlayers() {
        const order = Config.TURN_ORDER, at = order.indexOf(this.currentPlayer);
        return order.map((_, i) => order[(at + i) % 4]).filter(p => this.ruleValidator.pieceManager.isInCheck(p));
    }

    declareDraw() {
        if (this.gamePhase !== 'playing') return null;
        this.gamePhase = 'finished';
        this.winner = null;
        this.isDraw = true;
        this.ranking = null;
        return [{ type: 'end' }];
    }

    /**
     * 每次操作后的统一结算：将/帅被吃 或 当前方完全无子可动 → 出局（可连锁），并判终局。
     * 本变体不强制应对将军，因此没有“将死自动出局”——只有无子可动时才按是否被将军区分文案。
     * @param {number[]} [checkedBefore] 操作之前就被将军的各方：不再重复报告
     */
    settle(events = [], checkedBefore = []) {
        for (let guard = 0; guard < 8 && this.gamePhase === 'playing'; guard++) {
            for (let p = 0; p < 4; p++) {
                if (!this.hasKing(p) && !this.eliminationOrder.includes(p) && !this.outOfPlay.includes(p)) {
                    this.eliminatePlayer(p);
                    events.push({ type: 'knockout', player: p, reason: 'captured' });
                }
            }
            if (this.checkGameEnd()) break;

            const cur = this.currentPlayer;
            if (!this.hasKing(cur)) { this.nextPlayer(); continue; }
            if (this.hasLegalMove(cur)) break;
            const reason = this.ruleValidator.pieceManager.isInCheck(cur) ? 'checkmate' : 'stalemate';
            this.eliminatePlayer(cur);
            events.push({ type: 'knockout', player: cur, reason });
            if (this.checkGameEnd()) break;
            this.nextPlayer();
        }
        if (this.selectedPiece) this.selectPiece(this.selectedPiece.x, this.selectedPiece.y);
        if (this.gamePhase === 'finished') events.push({ type: 'end' });
        else for (const player of this.checkedPlayers()) if (!checkedBefore.includes(player)) events.push({ type: 'check', player });
        return events;
    }

    /** 该方是否还有任何一步可走（与是否轮到它无关） */
    hasLegalMove(player) {
        for (let x = 0; x < Config.BOARD_SIZE; x++) {
            for (let y = 0; y < Config.BOARD_SIZE; y++) {
                const pc = this.board[x][y];
                if (pc && pc.player === player && this.ruleValidator.getValidMoves(x, y, true).length) return true;
            }
        }
        return false;
    }

    // ================= 规则 =================
    setRules(rules) {
        const r = Object.assign({}, Config.DEFAULT_RULES, rules || {});
        this.rules = {
            mode: r.mode === Config.MODES.FFA ? Config.MODES.FFA : Config.MODES.TEAM,
            victory: r.victory === Config.VICTORY.LAST_TEAM || r.mode === Config.MODES.FFA   // 混战固定“仅剩一人”
                ? Config.VICTORY.LAST_TEAM : Config.VICTORY.ANY_KING,
            friendlyFire: !!r.friendlyFire
        };
    }

    /** 玩家所属阵营键：组队模式为 TEAM1/TEAM2，混战模式为 P0..P3 */
    teamKey(player) {
        if (this.rules.mode === Config.MODES.FFA) return 'P' + player;
        return Config.TEAMS.TEAM1.includes(player) ? 'TEAM1' : 'TEAM2';
    }

    isTeammate(a, b) {
        if (a === b) return false;
        if (this.rules.mode === Config.MODES.FFA) return false;
        return this.teamKey(a) === this.teamKey(b);
    }

    isEnemy(a, b) {
        return a !== b && !this.isTeammate(a, b);
    }

    /** 能否吃掉目标（友伤开启时允许吃队友） */
    canCaptureTarget(attacker, target) {
        if (attacker === target) return false;
        if (this.isEnemy(attacker, target)) return true;
        return this.isTeammate(attacker, target) && !!this.rules.friendlyFire;
    }

    /** 该方此刻出局的话，对局是否随之结束（与 checkGameEnd 同一套条件） */
    endsWithout(player) {
        if (this.rules.victory === Config.VICTORY.ANY_KING) return true;
        const rest = [0, 1, 2, 3].filter(p => p !== player && this.hasKing(p));
        return new Set(rest.map(p => this.teamKey(p))).size <= 1;
    }

    hasKing(player) {
        for (let x = 0; x < Config.BOARD_SIZE; x++) {
            for (let y = 0; y < Config.BOARD_SIZE; y++) {
                const pc = this.board[x][y];
                if (pc && pc.player === player && pc.type === Config.PIECE_TYPES.KING) return true;
            }
        }
        return false;
    }

    clearColor(player) {
        for (let x = 0; x < Config.BOARD_SIZE; x++) {
            for (let y = 0; y < Config.BOARD_SIZE; y++) {
                const pc = this.board[x][y];
                if (pc && pc.player === player) this.board[x][y] = null;
            }
        }
        this.pieceCounts[player] = 0;
    }

    /** 淘汰一名玩家（移除其全部棋子） */
    eliminatePlayer(player) {
        this.clearColor(player);
        if (!this.eliminationOrder.includes(player)) this.eliminationOrder.push(player);
        if (!this.eliminationLog.some(e => e.player === player)) {
            this.eliminationLog.push({ player, atMove: this.moveHistory.length });
        }
    }

    /**
     * 开局移除某个颜色（人数不足时去掉多余一方）：清空棋子并计入 outOfPlay，
     * **不计入出局（eliminationOrder）**，以免被胜利判定误当成“有人被淘汰”。
     */
    removeColor(player) {
        this.clearColor(player);
        if (!this.outOfPlay.includes(player)) this.outOfPlay.push(player);
    }

    /** 切换到下一个玩家（顺时针 红0→绿2→蓝1→黑3；跳过已无将者） */
    nextPlayer() {
        const order = Config.TURN_ORDER;
        const currentIndex = order.indexOf(this.currentPlayer);
        for (let step = 1; step <= 4; step++) {
            const cand = order[(currentIndex + step) % 4];
            if (step === 4 || this.hasKing(cand)) { this.currentPlayer = cand; break; }
        }
        this.selectedPiece = null;
        this.possibleMoves = [];
        this.turn++;
    }

    checkGameEnd() {
        // 将/帅被直接吃掉的玩家：彻底出局（连同残子），否则会出现“无将却有残子在场”
        for (let p = 0; p < 4; p++) {
            if (!this.hasKing(p) && !this.eliminationOrder.includes(p) && !this.outOfPlay.includes(p)) {
                this.eliminatePlayer(p);
            }
        }

        const alive = [0, 1, 2, 3].filter(p => this.hasKing(p));

        if (this.rules.mode === Config.MODES.FFA) {
            if (alive.length > 1) return false;
            this.gamePhase = 'finished';
            this.winner = alive.length === 1 ? alive[0] : null;
            this.ranking = alive.concat(this.eliminationOrder.slice().reverse());
            return true;
        }

        const other = team => (team === 'TEAM1' ? 'TEAM2' : 'TEAM1');
        if (this.rules.victory === Config.VICTORY.ANY_KING) {
            if (!this.eliminationOrder.length) return false;
            this.gamePhase = 'finished';
            this.winner = other(this.teamKey(this.eliminationOrder[0]));
            this.ranking = [this.winner, other(this.winner)];
            return true;
        }

        const aliveTeams = new Set(alive.map(p => this.teamKey(p)));
        if (aliveTeams.size > 1) return false;
        this.gamePhase = 'finished';
        this.winner = aliveTeams.size === 1 ? [...aliveTeams][0] : null;
        this.ranking = this.winner ? [this.winner, other(this.winner)] : [];
        return true;
    }

    // ================= 选子 =================
    selectPiece(x, y) {
        const piece = this.getPiece(x, y);
        if (!piece || piece.player !== this.currentPlayer) {
            this.selectedPiece = null;
            this.possibleMoves = [];
            return false;
        }
        this.selectedPiece = { x, y, piece };
        this.possibleMoves = this.ruleValidator.getValidMoves(x, y);
        return true;
    }

    startGame() {
        this.gamePhase = 'playing';
    }

    getLastMove() {
        return this.moveHistory.length > 0 ? this.moveHistory[this.moveHistory.length - 1] : null;
    }

    // ================= 悔棋 =================
    undoMove() {
        if (this.moveHistory.length === 0) return false;

        // 不允许悔棋跨过“淘汰”事件：否则会把已出局一方的棋子（甚至将/帅）复活
        if (this.eliminationLog.length) {
            const lastElimAt = this.eliminationLog[this.eliminationLog.length - 1].atMove;
            if (this.moveHistory.length <= lastElimAt) return false;
        }

        const last = this.moveHistory.pop();
        const piece = this.removePiece(last.to.x, last.to.y);
        this.setPiece(last.from.x, last.from.y, piece);
        if (last.captured) {
            this.setPiece(last.to.x, last.to.y, last.captured);
            this.pieceCounts[last.captured.player]++;
        }

        this.currentPlayer = last.player;
        this.turn = last.turn;
        this.selectedPiece = null;
        this.possibleMoves = [];
        this.undoLog.push({
            player: last.player,
            piece: last.piece,
            from: { x: last.from.x, y: last.from.y },
            to: { x: last.to.x, y: last.to.y },
            atMove: this.moveHistory.length
        });
        // 只用于着法列表展示；不设上限的话，反复悔棋会把存档撑到读不回来
        if (this.undoLog.length > 500) this.undoLog.shift();
        return true;
    }

    // ================= 摆好的局面 =================
    /** 棋盘上的棋子 [[x, y, 种类, 颜色, 朝向或 0]] */
    pieceList() {
        const pieces = [];
        for (let x = 0; x < Config.BOARD_SIZE; x++) {
            for (let y = 0; y < Config.BOARD_SIZE; y++) {
                const p = this.board[x][y];
                if (p) pieces.push([x, y, p.type, p.player, p.facing || 0]);
            }
        }
        return pieces;
    }

    /** 换成给定的棋子和先走方，其余状态回到未开局。局面是否合理由 StartPosition 检查 */
    arrange({ pieces, cp }) {
        this.reset();
        this.board = this.initializeBoard();
        this.pieceCounts = { 0: 0, 1: 0, 2: 0, 3: 0 };
        for (const [x, y, type, player, facing] of pieces) {
            this.setPiece(x, y, new ChessPiece(type, player, x, y, facing || null));
            this.pieceCounts[player]++;
        }
        this.currentPlayer = cp;
    }

    /** 从自己摆的局面开局：盘上没有的颜色不上场 */
    setStart(start) {
        this.arrange(start);
        this.start = start;
        for (let color = 0; color < 4; color++) if (!this.hasKing(color)) this.removeColor(color);
    }

    // ================= 序列化（本地存档与联机快照共用） =================
    serialize() {
        return {
            rules: Object.assign({}, this.rules),
            phase: this.gamePhase,
            cp: this.currentPlayer,
            turn: this.turn,
            winner: this.winner,
            draw: this.isDraw,
            ranking: this.ranking,
            elim: this.eliminationOrder.slice(),
            elimLog: this.eliminationLog.map(e => [e.player, e.atMove]),
            out: this.outOfPlay.slice(),
            start: this.start || undefined,
            pieces: this.pieceList(),
            moves: this.moveHistory.map(m => {
                const c = m.captured;
                return [m.player, m.piece, m.from.x, m.from.y, m.to.x, m.to.y, m.turn,
                    c ? c.player : -1, c ? c.type : 0, (c && c.facing) || 0];
            }),
            undos: this.undoLog.map(u => [u.player, u.piece, u.from.x, u.from.y, u.to.x, u.to.y, u.atMove])
        };
    }

    /**
     * 从 serialize() 的结果重建。数据可能来自网络或被手改过的存储：
     * 任何字段不合法即抛错，且当前状态保持不变。
     */
    load(data) {
        const fail = what => { throw new Error('局面数据无效：' + what); };
        const need = (ok, what) => { if (!ok) fail(what); };
        const color = c => Number.isInteger(c) && c >= 0 && c <= 3;
        const count = n => Number.isSafeInteger(n) && n >= 0;
        const types = Object.values(Config.PIECE_TYPES);
        const facing = f => f === 0 || f === 'up' || f === 'down' || f === 'left' || f === 'right';
        const team = t => t === 'TEAM1' || t === 'TEAM2';
        const list = (v, what, max = 10000) => { need(Array.isArray(v) && v.length <= max, what); return v; };
        const colors = (v, what) => list(v, what).map(c => { need(color(c), what); return c; });

        need(data && typeof data === 'object', 'data');
        need(data.phase === 'ready' || data.phase === 'playing' || data.phase === 'finished', 'phase');
        need(color(data.cp), 'cp');
        need(count(data.turn), 'turn');
        need(data.winner === null || color(data.winner) || team(data.winner), 'winner');
        const ranking = data.ranking === null ? null
            : list(data.ranking, 'ranking').map(r => { need(color(r) || team(r), 'ranking'); return r; });

        const board = this.initializeBoard();
        const pieceCounts = { 0: 0, 1: 0, 2: 0, 3: 0 };
        for (const [x, y, type, player, face] of list(data.pieces, 'pieces')) {
            need(Utils.isValidPosition(x, y) && types.includes(type) && color(player) && facing(face) && !board[x][y], 'piece');
            board[x][y] = new ChessPiece(type, player, x, y, face || null);
            pieceCounts[player]++;
        }
        // 走子记录没有上限（悔棋和回放都要完整历史），放宽到远超实际对局的手数
        const moves = list(data.moves, 'moves', 100000).map(([player, type, fx, fy, tx, ty, turn, cp, ct, cf]) => {
            need(color(player) && types.includes(type) && Utils.isValidPosition(fx, fy) && Utils.isValidPosition(tx, ty) && count(turn), 'move');
            if (cp !== -1) need(color(cp) && types.includes(ct) && facing(cf), 'captured');
            return {
                player, piece: type, from: { x: fx, y: fy }, to: { x: tx, y: ty }, turn,
                captured: cp === -1 ? null : new ChessPiece(ct, cp, tx, ty, cf || null)
            };
        });
        const undos = list(data.undos, 'undos').map(([player, type, fx, fy, tx, ty, atMove]) => {
            need(color(player) && types.includes(type) && Utils.isValidPosition(fx, fy) && Utils.isValidPosition(tx, ty) && count(atMove), 'undo');
            return { player, piece: type, from: { x: fx, y: fy }, to: { x: tx, y: ty }, atMove };
        });
        const elim = colors(data.elim, 'elim');
        const out = colors(data.out, 'out');
        const elimLog = list(data.elimLog, 'elimLog').map(([player, atMove]) => {
            need(color(player) && count(atMove), 'elimLog');
            return { player, atMove };
        });

        need(data.start === undefined || !StartPosition.problem(data.start), 'start');

        this.setRules(data.rules);
        this.start = data.start || null;
        this.board = board;
        this.pieceCounts = pieceCounts;
        this.gamePhase = data.phase;
        this.currentPlayer = data.cp;
        this.turn = data.turn;
        this.winner = data.winner;
        this.isDraw = !!data.draw;
        this.ranking = ranking;
        this.eliminationOrder = elim;
        this.eliminationLog = elimLog;
        this.outOfPlay = out;
        this.moveHistory = moves;
        this.undoLog = undos;
        this.selectedPiece = null;
        this.possibleMoves = [];
    }
}

// 棋子类
class ChessPiece {
    constructor(type, player, x, y, facing = null) {
        this.type = type;
        this.player = player;
        this.x = x;
        this.y = y;
        this.facing = facing; // 兵/卒的固定朝向：'up'|'down'|'left'|'right'（由初始格决定）
    }

    getName() {
        return Config.PIECE_NAMES[this.player][this.type];
    }
}

// 导出类（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { GameState, ChessPiece };
}
