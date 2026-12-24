// 棋盘渲染与交互。画面完全由 gameState 派生：renderPieces() 可随时重复调用。
// 局面变更不在这里做，只向 GameEngine 发起 requestMove。
class BoardRenderer {
    constructor(engine) {
        this.engine = engine;
        this.gameState = engine.gameState;   // 回放时会被换成回放局面
        this.ruleValidator = engine.ruleValidator;
        this.boardElement = document.getElementById('chessBoard');
        this.premove = null;                 // 预备走子：{ from:[x,y], to:[x,y]|null }
        this.enabled = true;
        this._cursor = { x: 0, y: 9 };       // 键盘焦点所在格
        this._cells = [];                    // 每格的 DOM 与当前显示内容，重绘时只改有变化的
        this._dropped = '';                  // 刚用拖拽走的那一步（起点→终点）：棋子已经在手上，不再播放走子动画

        this.initializeBoard();
        this.bindEvents();
    }

    /** 联机时只能操作自己的颜色；本地对局里不能替电脑走 */
    isMyTurn() {
        const color = this.gameState.currentPlayer;
        return this.engine.online ? this.engine.session.myColors.includes(color) : !this.engine.botLevel(color);
    }

    /** 启用/禁用棋盘交互 */
    setEnabled(on) {
        this.enabled = !!on;
        if (this.boardElement) this.boardElement.style.pointerEvents = on ? '' : 'none';
    }

    /** 初始化棋盘 DOM。大小由样式表决定（--cell），窗口变化时不用重建 */
    initializeBoard() {
        const lines = document.createElement('div');
        lines.className = 'board-lines';
        lines.setAttribute('aria-hidden', 'true');
        lines.innerHTML = this._linesSvg();
        this.boardElement.replaceChildren(lines);

        for (let y = 0; y < Config.BOARD_SIZE; y++) {
            for (let x = 0; x < Config.BOARD_SIZE; x++) {
                const cell = this.createCell(x, y);
                this._cells[x * Config.BOARD_SIZE + y] = { x, y, el: cell, base: cell.className, marks: '', label: '', piece: null };
                this.boardElement.appendChild(cell);
            }
        }
        this.renderPieces();
    }

    createCell(x, y) {
        const cell = document.createElement('div');
        cell.id = CoordinateMapper.positionToId(x, y);
        cell.className = 'chess-cell';
        cell.dataset.x = x;
        cell.dataset.y = y;
        cell.setAttribute('role', 'button');
        cell.tabIndex = (x === this._cursor.x && y === this._cursor.y) ? 0 : -1;
        cell.style.gridArea = `${y + 1} / ${x + 1}`;
        return cell;
    }

    _cell(x, y) {
        const cell = this._cells[x * Config.BOARD_SIZE + y];
        return cell && cell.el;
    }

    /** 棋盘上的线与字：1000×1000 坐标，每格 100，棋子落在交叉点（格子中心） */
    _linesSvg() {
        const at = i => i * 100 + 50;
        const last = Config.BOARD_SIZE - 1;
        const [near, far] = [at(0), at(last)];

        // 最外两条贯通；其余在河界（第 4、5 条之间）断开
        let grid = '';
        for (let i = 0; i <= last; i++) {
            for (const [a, b] of i === 0 || i === last ? [[near, far]] : [[near, at(4)], [at(5), far]]) {
                grid += `M${a} ${at(i)}H${b}M${at(i)} ${a}V${b}`;
            }
        }

        // 九宫斜线；兵与炮的起始点画四个小折角
        let marks = '';
        for (let p = 0; p < 4; p++) {
            const { x: [x0, x1], y: [y0, y1] } = Config.PALACE_AREAS[p];
            marks += `M${at(x0)} ${at(y0)}L${at(x1)} ${at(y1)}M${at(x1)} ${at(y0)}L${at(x0)} ${at(y1)}`;
            for (const { type, x, y } of Config.INITIAL_POSITIONS[p]) {
                if (type !== 'pawn' && type !== 'cannon') continue;
                for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
                    if (!Utils.isValidPosition(x + sx, y + sy)) continue;
                    marks += `M${at(x) + sx * 9} ${at(y) + sy * 24}V${at(y) + sy * 9}H${at(x) + sx * 24}`;
                }
            }
        }

        const river = [['楚河', 190, 310], ['汉界', 690, 810]].map(([text, a, b]) =>
            `<text class="river" font-size="54" x="${a} ${b}" y="500">${text}</text>`
            + `<text class="river" font-size="54" x="500 500" y="${a} ${b}">${text}</text>`).join('');
        let axis = '';
        for (let i = 0; i <= last; i++) {
            for (const edge of [-11, 1011]) {
                axis += `<text class="axis" font-size="25" x="${at(i)}" y="${edge}">${i}</text>`
                    + `<text class="axis" font-size="25" x="${edge}" y="${at(i)}">${i}</text>`;
            }
        }
        return `<svg viewBox="0 0 1000 1000"><path class="grid" d="${grid}"/><path d="${marks}"/>`
            + `<path class="edge" d="M36 36H964V964H36z"/>${river}${axis}</svg>`;
    }

    // ================= 渲染 =================
    /**
     * 让画面与当前局面一致（棋子与全部标记）。传 move（{fromX,fromY,toX,toY}）时附带走子动画。
     */
    renderPieces(move) {
        const animate = !!move && this._animEnabled();
        const gs = this.gameState;
        const playing = gs.gamePhase === 'playing';
        const mine = this.engine.online ? this.engine.session.myColors : null;
        for (const cell of this._cells) {
            const piece = gs.getPiece(cell.x, cell.y);
            if (!piece) {
                if (cell.piece) { cell.piece.remove(); cell.piece = null; }
                continue;
            }
            if (!cell.piece || cell.player !== piece.player || cell.type !== piece.type || cell.facing !== piece.facing) {
                if (cell.piece) {   // 走子落点上原有的棋子就是被吃的那个
                    if (animate) this._leave(cell.piece, 90);
                    else cell.piece.remove();
                }
                cell.piece = this._createPiece(piece);
                cell.player = piece.player;
                cell.type = piece.type;
                cell.facing = piece.facing;
                cell.el.appendChild(cell.piece);
            }
            // 本地：高亮当前回合方；联机：高亮自己的棋子，轮到自己时再加 my-turn
            const current = playing && piece.player === gs.currentPlayer;
            const own = playing && !!mine && mine.includes(piece.player);
            cell.piece.classList.toggle('turn-active', mine ? own : current);
            cell.piece.classList.toggle('my-turn', own && current);
        }
        this.refreshMarks();
        if (!move) return;
        const dropped = this._dropped === `${move.fromX}${move.fromY}${move.toX}${move.toY}`;
        this._dropped = '';
        if (animate && !dropped) this._fly(move);
    }

    _createPiece(piece) {
        const el = document.createElement('div');
        el.className = 'disc chess-piece';
        el.dataset.player = piece.player;
        el.dataset.type = piece.type;
        if (piece.facing) el.dataset.facing = piece.facing;   // 摆棋时显示兵的朝向
        el.textContent = piece.getName();
        return el;
    }

    /** 上一步、将军、选中与可走点、预备走子，以及每格的无障碍名称 */
    refreshMarks() {
        const gs = this.gameState;
        const marks = new Map();   // 格子序号 → 标记类名
        const mark = (x, y, cls) => {
            const i = x * Config.BOARD_SIZE + y;
            marks.set(i, `${marks.get(i) || ''} ${cls}`);
        };

        const last = gs.getLastMove();
        if (last) {
            mark(last.from.x, last.from.y, 'last-move-from');
            mark(last.to.x, last.to.y, 'last-move-to');
            // 这一轮里别家刚走的几步也淡淡标出来：对电脑时三家会连着走
            const others = Math.max(1, [0, 1, 2, 3].filter(c => gs.hasKing(c)).length - 1);
            for (const { player, to } of gs.moveHistory.slice(-others, -1)) {
                const piece = gs.getPiece(to.x, to.y);
                if (piece && piece.player === player) mark(to.x, to.y, 'recent-move');
            }
        }

        if (gs === this.engine.gameState && gs.gamePhase === 'playing') {
            for (let p = 0; p < 4; p++) {
                const king = this.ruleValidator.pieceManager.findKing(p);
                if (king && this.ruleValidator.pieceManager.isInCheck(p)) mark(king.x, king.y, 'check');
            }
        }

        const sel = gs.selectedPiece;
        if (sel) {
            const glyph = Config.PIECE_NAMES[sel.piece.player][sel.piece.type];
            for (const { x, y } of gs.possibleMoves) {
                if (gs.getPiece(x, y)) {
                    mark(x, y, 'enemy-piece');
                } else {
                    mark(x, y, 'possible-move');
                    const el = this._cell(x, y);
                    el.dataset.hint = glyph;
                }
            }
        }

        if (this.premove) {
            mark(this.premove.from[0], this.premove.from[1], 'premove-from');
            if (this.premove.to) mark(this.premove.to[0], this.premove.to[1], 'premove-to');
        }

        this._cells.forEach((cell, i) => {
            const own = marks.get(i) || '';
            if (cell.marks !== own) {
                cell.marks = own;
                cell.el.className = cell.base + own;
            }
            const piece = gs.getPiece(cell.x, cell.y);
            const label = `${cell.x}列${cell.y}行 ${piece ? Config.PLAYER_COLORS[piece.player].name + piece.getName() : '空'}`
                + (this._editor && piece && piece.facing ? `，${Config.FACING_NAMES[piece.facing]}` : '')
                + (/possible-move|enemy-piece/.test(own) ? '，可走' : '');
            if (cell.label !== label) {
                cell.label = label;
                cell.el.setAttribute('aria-label', label);
            }
            if (cell.piece) cell.piece.classList.toggle('selected', !!sel && sel.x === cell.x && sel.y === cell.y);
        });
    }

    // ================= 动画（纯视觉，局面与 DOM 已经是走完之后的样子） =================
    _animEnabled() {
        return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    /** 走子：棋子从起点滑到落点，途中略微抬起 */
    _fly({ fromX, fromY, toX, toY }) {
        const cell = this._cells[toX * Config.BOARD_SIZE + toY];
        if (!cell.piece) return;   // 走完这一步自己也离场了
        const from = `translate(calc(var(--cell) * ${fromX - toX}), calc(var(--cell) * ${fromY - toY}))`;
        const near = `translate(calc(var(--cell) * ${(fromX - toX) * .12}), calc(var(--cell) * ${(fromY - toY) * .12}))`;
        cell.piece.animate([
            { transform: `${from} scale(1.04)`, zIndex: 20 },
            { transform: `${near} scale(1.1)`, zIndex: 20, offset: .65 },
            { transform: 'translate(0, 0) scale(1)', zIndex: 20 }
        ], { duration: 260, easing: 'cubic-bezier(.35,.6,.35,1)' });
    }

    /** 离场：不再算作棋子，停留 hold 毫秒后缩小淡出 */
    _leave(el, hold) {
        el.className = 'disc disc--leaving';
        el.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.5)' }],
            { duration: 280, delay: hold, easing: 'ease-in', fill: 'both' }).onfinish = () => el.remove();
    }

    /** 出局方的棋子停留一下再一起淡出。在 renderPieces() 之前调用 */
    fadeOutPieces(colors) {
        if (!this._animEnabled()) return;
        for (const cell of this._cells) {
            if (!cell.piece || !colors.includes(cell.player)) continue;
            this._leave(cell.piece, 450);
            cell.piece = null;
        }
    }

    // ================= 输入 =================
    bindEvents() {
        const board = this.boardElement;
        // 触摸也走原生 click：滑动/滚动时浏览器本就不会派发 click
        board.addEventListener('click', (e) => {
            if (this._suppressClick) { this._suppressClick = false; return; }
            const cell = e.target.closest('.chess-cell');
            if (cell) this.activateCell(+cell.dataset.x, +cell.dataset.y);
        });
        board.addEventListener('keydown', (e) => this._onKey(e));
        board.addEventListener('focusin', (e) => {
            const cell = e.target.closest('.chess-cell');
            if (cell) this._setCursor(+cell.dataset.x, +cell.dataset.y);
        });

        // 桌面端：按住拖拽走子（未超过阈值则由 click 处理）
        board.addEventListener('mousedown', (e) => this._onDragStart(e));
        document.addEventListener('mousemove', (e) => this._onDragMove(e));
        document.addEventListener('mouseup', (e) => this._onDragEnd(e));

        // 防止移动端长按菜单
        board.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    _setCursor(x, y) {
        const old = this._cell(this._cursor.x, this._cursor.y);
        if (old) old.tabIndex = -1;
        this._cursor = { x, y };
        const cell = this._cell(x, y);
        if (cell) cell.tabIndex = 0;
    }

    /** 把键盘焦点放到棋盘上 */
    focus() { this._cell(this._cursor.x, this._cursor.y).focus({ preventScroll: true }); }

    /** 方向键移动焦点，回车/空格等同点击 */
    _onKey(e) {
        if (this.engine.overlay && !this._editor) return;   // 看回放时方向键用来翻页
        const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        const { x, y } = this._cursor;
        if (step) {
            e.preventDefault();
            const nx = x + step[0], ny = y + step[1];
            if (!Utils.isValidPosition(nx, ny)) return;
            this._setCursor(nx, ny);
            this._cell(nx, ny).focus();
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            this.activateCell(x, y);
        }
    }

    _onDragStart(e) {
        this._suppressClick = false;   // 新的一次按下：上一次拖拽合成的 click 早已派发过
        if (e.button !== 0 || !this.enabled) return;
        const cell = e.target.closest && e.target.closest('.chess-cell');
        if (!cell) return;
        const x = +cell.dataset.x, y = +cell.dataset.y;
        const piece = this.gameState.getPiece(x, y);
        if (!piece || !this._editor && (piece.player !== this.gameState.currentPlayer || !this.isMyTurn())) return;
        this._dragFrom = { x, y };
        this._dragStartPt = { x: e.clientX, y: e.clientY };
        this._dragging = false;
        this._dragEl = null;
    }

    /** 移动超过 6px 才真正进入拖拽：选中，棋子跟着光标走 */
    _onDragMove(e) {
        if (!this._dragFrom) return;
        const dx = e.clientX - this._dragStartPt.x, dy = e.clientY - this._dragStartPt.y;
        if (!this._dragging) {
            if (Math.hypot(dx, dy) < 6) return;
            this._dragging = true;
            if (this._editor) this._editor.pick(this._dragFrom.x, this._dragFrom.y);
            else this.handlePieceSelection(this._dragFrom.x, this._dragFrom.y);
            this._dragEl = this._cell(this._dragFrom.x, this._dragFrom.y).querySelector('.chess-piece');
            if (this._dragEl) this._dragEl.classList.add('dragging');
        }
        if (this._dragEl) this._dragEl.style.transform = `translate(${dx}px, ${dy}px) scale(1.12)`;
    }

    _onDragEnd(e) {
        if (!this._dragFrom) return;
        const wasDragging = this._dragging;
        const from = this._dragFrom;
        this._dragFrom = null; this._dragging = false;
        if (!wasDragging) return;   // 未进入拖拽：交给 click 处理
        this._suppressClick = true;   // 紧随 mouseup 合成的 click 不能再当一次点击
        // 拖着的棋子不接收指针事件，所以这里取到的是它下面的格子
        const cell = document.elementFromPoint(e.clientX, e.clientY)?.closest('.chess-cell');
        if (this._dragEl) {
            this._dragEl.classList.remove('dragging');
            this._dragEl.style.transform = '';
            this._dragEl = null;
        }
        if (this._editor) {   // 拖出棋盘就是拿掉
            if (cell) this._editor.place(+cell.dataset.x, +cell.dataset.y);
            else this._editor.remove();
            return;
        }
        if (!cell || !this.gameState.selectedPiece) { this.clearSelection(); return; }
        const tx = +cell.dataset.x, ty = +cell.dataset.y;
        if (tx === from.x && ty === from.y) { this.clearSelection(); return; }
        this._dropped = `${from.x}${from.y}${tx}${ty}`;
        this.handleMove(tx, ty);
    }

    /** 正在摆棋时的编辑器 */
    get _editor() { return this.engine.editor && this.engine.editor.active ? this.engine.editor : null; }

    /** 点击/回车某格 */
    activateCell(x, y) {
        if (this._editor) { this._editor.tap(x, y); return; }
        if (!this.enabled || this.gameState !== this.engine.gameState || this.gameState.gamePhase !== 'playing') return;
        if (!this.isMyTurn()) {
            if (this._premoveEnabled()) { this._handlePremoveClick(x, y); return; }
            Utils.showMessage('现在不是你的回合', 'warning');
            return;
        }
        if (this.gameState.selectedPiece) this.handleMove(x, y);
        else this.handlePieceSelection(x, y);
    }

    handlePieceSelection(x, y) {
        const piece = this.gameState.getPiece(x, y);
        if (this.engine.online) {
            if (!piece || !this.engine.session.myColors.includes(piece.player)) {
                Utils.showMessage('只能选择自己的棋子', 'warning');
                return;
            }
            if (piece.player !== this.gameState.currentPlayer) {
                Utils.showMessage('还没轮到你', 'warning');
                return;
            }
        } else {
            if (!piece) return;
            if (piece.player !== this.gameState.currentPlayer) {
                Utils.showMessage(`现在轮到${Config.PLAYER_COLORS[this.gameState.currentPlayer].name}走棋`, 'warning');
                return;
            }
        }
        if (!this.gameState.selectPiece(x, y)) return;
        this.refreshMarks();
        if (!this.gameState.possibleMoves.length) Utils.showMessage(`${piece.getName()}现在没有能走的位置`, 'info');
    }

    handleMove(x, y) {
        const { x: fx, y: fy } = this.gameState.selectedPiece;
        if (fx === x && fy === y) {
            this.clearSelection();
            return;
        }
        const target = this.gameState.getPiece(x, y);
        if (target && target.player === this.gameState.currentPlayer) {
            this.clearSelection();
            this.handlePieceSelection(x, y);
            return;
        }
        if (!this.ruleValidator.isValidMove(fx, fy, x, y)) {
            Utils.showMessage('无效移动！', 'error');
            this.shakeSelected();
            return;
        }
        // 本变体不强制应对将军：走完本方会被将军时页内二次确认
        const mover = this.gameState.getPiece(fx, fy);
        const own = this.engine.online ? this.engine.session.myColors : [mover.player];   // 两人局一人执两色
        if (own.some(color => this.ruleValidator.wouldBeInCheckAfterMove(fx, fy, x, y, color))) {
            const turn = this.gameState.turn, match = this.engine.matchKey;
            Utils.confirmModal('走这步后你的将/帅会被将军（可能被吃），确定继续吗？').then(ok => {
                if (ok && this.gameState.turn === turn && this.engine.matchKey === match) this._proceedMove(fx, fy, x, y);
            });
            return;
        }
        this._proceedMove(fx, fy, x, y);
    }

    _proceedMove(fx, fy, tx, ty) {
        this.clearSelection();
        this.engine.requestMove(fx, fy, tx, ty);
    }

    /** 非法走子：让被选的棋子抖一下 */
    shakeSelected() {
        const sel = this.gameState.selectedPiece;
        const el = sel && this._cell(sel.x, sel.y)?.querySelector('.chess-piece');
        if (!el || !this._animEnabled()) return;
        el.animate([0, -14, 14, -8, 8, 0].map(x => ({ transform: `translateX(${x}%) scale(1.1)` })), { duration: 320 });
    }

    clearSelection() {
        this.gameState.selectedPiece = null;
        this.gameState.possibleMoves = [];
        this.refreshMarks();
    }

    // ===================== 预备走子（仅：联机 + 恰好四人参战） =====================
    _premoveEnabled() {
        const os = this.engine.session;
        return !!(os && os.active && os.started && os.myColors.length && os.activePlayerCount() === 4
            && this.gameState === this.engine.gameState);
    }

    /** 非己方回合的点击：设置 / 改选 / 取消预备走子 */
    _handlePremoveClick(x, y) {
        const mine = this.engine.session.myColors;
        if (this.premove && this.premove.from[0] === x && this.premove.from[1] === y) {
            this.cancelPremove();
            Utils.showMessage('已取消预备走子', 'info');
            return;
        }
        const piece = this.gameState.getPiece(x, y);
        if (piece && mine.includes(piece.player)) {
            this.premove = { from: [x, y], to: null };
            this.refreshMarks();
            return;
        }
        if (!this.premove) return;
        const [fx, fy] = this.premove.from;
        if (!this.ruleValidator.isValidMove(fx, fy, x, y, true)) {
            Utils.showMessage('这一步走不了', 'warning');
            return;
        }
        this.premove.to = [x, y];
        this.refreshMarks();
        Utils.showMessage('预备走子已记下，轮到你时自动执行', 'info');
    }

    /** 轮到自己时执行预备走子（GameEngine 在结算完成后异步调用） */
    tryExecutePremove() {
        if (!this.premove) return;
        if (!this._premoveEnabled() || this.gameState.gamePhase !== 'playing') { this.cancelPremove(); return; }
        const chosen = this.gameState.getPiece(...this.premove.from);
        if (!chosen || !this.engine.session.myColors.includes(chosen.player)) {   // 棋子被吃，或自己已出局
            this.cancelPremove();
            Utils.showMessage('预备走子已失效', 'warning');
            return;
        }
        if (!this.isMyTurn()) return;
        const { from: [fx, fy], to } = this.premove;
        this.cancelPremove();
        if (!to) {   // 只选了棋子、还没选目标：转成普通选中，接着点目标即可
            if (this.gameState.selectPiece(fx, fy)) this.refreshMarks();
            return;
        }
        const [tx, ty] = to;
        const piece = this.gameState.getPiece(fx, fy);
        const okMove = !!piece && this.engine.session.myColors.includes(piece.player)
            && this.ruleValidator.isValidMove(fx, fy, tx, ty);
        const selfCheck = okMove && this.ruleValidator.wouldBeInCheckAfterMove(fx, fy, tx, ty, piece.player);
        if (!okMove || selfCheck) {
            Utils.showMessage(selfCheck ? '预备走子会让你被将军，已取消' : '预备走子已失效', 'warning');
            return;
        }
        this._proceedMove(fx, fy, tx, ty);
    }

    cancelPremove() {
        if (!this.premove) return;
        this.premove = null;
        this.refreshMarks();
    }

    /** 新开一局：清掉选择与预备走子 */
    reset() {
        this.premove = null;
        this.gameState.selectedPiece = null;
        this.gameState.possibleMoves = [];
        this.renderPieces();
    }
}

// 导出类（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = BoardRenderer;
}
