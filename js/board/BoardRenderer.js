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
        this.cellSize = 0;
        this._cursor = { x: 0, y: 9 };       // 键盘焦点所在格
        this._cells = [];                    // 每格的 DOM 与当前显示内容，重绘时只改有变化的
        this._resizeTimer = null;

        this.initializeBoard();
        this.bindEvents();
        window.addEventListener('resize', () => {
            clearTimeout(this._resizeTimer);
            this._resizeTimer = setTimeout(() => {
                // 手机地址栏收放也会触发 resize：格子尺寸没变就不重建
                if (this.calculateBoardSize().cellSize !== this.cellSize) this.initializeBoard();
            }, 200);
        });
    }

    /** 联机时只能操作自己的颜色 */
    isMyTurn() {
        return !this.engine.online || this.engine.session.myColors.includes(this.gameState.currentPlayer);
    }

    /** 启用/禁用棋盘交互 */
    setEnabled(on) {
        this.enabled = !!on;
        if (this.boardElement) this.boardElement.style.pointerEvents = on ? '' : 'none';
    }

    /** 按屏幕计算棋盘尺寸 */
    calculateBoardSize() {
        const screenWidth = window.innerWidth;
        const screenHeight = window.innerHeight;
        const isPortrait = screenHeight > screenWidth;
        let availableWidth = isPortrait ? screenWidth * 0.95 : screenWidth * 0.6;
        const availableHeight = isPortrait ? screenHeight * 0.5 : screenHeight * 0.7;

        // 以“棋盘所在栏”的实际宽度为上限，避免网格超出底板
        const holder = this.boardElement && this.boardElement.closest('#boardCol');
        if (holder && holder.clientWidth > 0) {
            availableWidth = Math.min(availableWidth, holder.clientWidth - 40);
        }
        const rawCell = Math.floor(Math.min(availableWidth, availableHeight) / Config.BOARD_SIZE);
        const cellSize = Math.max(24, Math.min(rawCell, 70));
        return {
            cellSize,
            pieceSize: Math.floor(cellSize * 0.88),
            fontSize: Math.floor(cellSize * 0.5)
        };
    }

    /** 初始化棋盘 DOM */
    initializeBoard() {
        const sizes = this.calculateBoardSize();
        const cellSize = sizes.cellSize;
        this.cellSize = cellSize;
        this.pieceSize = sizes.pieceSize;
        this.fontSize = sizes.fontSize;

        this.boardElement.innerHTML = '';
        this._cells = [];
        // 均匀网格：10×10 等距，棋子落在交叉点；河界只是“空白带”，不额外占宽
        this.boardElement.style.display = 'grid';
        this.boardElement.style.gridTemplateColumns = `repeat(${Config.BOARD_SIZE}, ${cellSize}px)`;
        this.boardElement.style.gridTemplateRows = `repeat(${Config.BOARD_SIZE}, ${cellSize}px)`;
        this.boardElement.style.gap = '0';
        // 占位尺寸（样式表里的 --cell）到此为止，之后由格子撑开
        this.boardElement.style.width = this.boardElement.style.height = 'fit-content';

        for (let y = 0; y < Config.BOARD_SIZE; y++) {
            for (let x = 0; x < Config.BOARD_SIZE; x++) {
                const cell = this.createCell(x, y);
                cell.style.gridColumn = x + 1;
                cell.style.gridRow = y + 1;
                this._cells[x * Config.BOARD_SIZE + y] = { x, y, el: cell, base: cell.className, marks: '', label: '', piece: null };
                this.boardElement.appendChild(cell);
            }
        }
        this._buildBoardOverlay();
        this.renderPieces();
        this._syncHistoryHeight();
    }

    /** 让移动历史面板高度不超过棋盘 */
    _syncHistoryHeight() {
        const mh = document.getElementById('moveHistory');
        if (!mh || !this.boardElement) return;
        const h = Math.round(this.boardElement.getBoundingClientRect().height);
        if (h > 120) mh.style.maxHeight = h + 'px';
    }

    createCell(x, y) {
        const cell = document.createElement('div');
        cell.id = CoordinateMapper.positionToId(x, y);
        cell.className = 'chess-cell';
        cell.dataset.x = x;
        cell.dataset.y = y;
        cell.setAttribute('role', 'button');
        cell.tabIndex = (x === this._cursor.x && y === this._cursor.y) ? 0 : -1;
        cell.style.width = `${this.cellSize}px`;
        cell.style.height = `${this.cellSize}px`;
        if (Utils.isPlayablePosition(x, y)) cell.classList.add('playable');
        return cell;
    }

    _cell(x, y) {
        const cell = this._cells[x * Config.BOARD_SIZE + y];
        return cell && cell.el;
    }

    // ---- 棋盘内容区坐标（等距：每格 cellSize） ----
    _xLeft(i) { return i * this.cellSize; }
    _yTop(j) { return j * this.cellSize; }
    _xCenter(i) { return this._xLeft(i) + this.cellSize / 2; }
    _yCenter(j) { return this._yTop(j) + this.cellSize / 2; }
    _contentSize() { return Config.BOARD_SIZE * this.cellSize; }

    /**
     * 棋盘装饰层：线格（交叉点棋盘，棋子落在交点）、九宫斜线、坐标 0-9、河界文字。
     * 作为跨整格的绝对定位层叠在最上（纯视觉，pointer-events:none）。
     */
    _buildBoardOverlay() {
        const cell = this.cellSize;
        const layer = document.createElement('div');
        layer.className = 'board-overlay';
        layer.style.gridColumn = '1 / -1';
        layer.style.gridRow = '1 / -1';

        const L = this._xCenter(0), R = this._xCenter(9);
        const T = this._yCenter(0), B = this._yCenter(9);
        const lw = Math.max(1, Math.round(cell * 0.03));
        const addLine = (x, y, w, h) => {
            const d = document.createElement('div');
            d.className = 'board-line';
            d.style.left = x + 'px'; d.style.top = y + 'px';
            d.style.width = w + 'px'; d.style.height = h + 'px';
            layer.appendChild(d);
        };

        // ① 横线：最外两条贯通；其余在竖河（col4↔col5 之间）处断开
        const bankLeft = this._xCenter(4), bankRight = this._xCenter(5);
        for (let j = 0; j < Config.BOARD_SIZE; j++) {
            const y = this._yCenter(j) - lw / 2;
            if (j === 0 || j === Config.BOARD_SIZE - 1) {
                addLine(L, y, R - L, lw);
            } else {
                addLine(L, y, bankLeft - L, lw);
                addLine(bankRight, y, R - bankRight, lw);
            }
        }
        // ② 竖线：最外两条贯通；其余在横河（row4↔row5 之间）处断开
        const bankTop = this._yCenter(4), bankBottom = this._yCenter(5);
        for (let i = 0; i < Config.BOARD_SIZE; i++) {
            const x = this._xCenter(i) - lw / 2;
            if (i === 0 || i === Config.BOARD_SIZE - 1) {
                addLine(x, T - lw / 2, lw, (B - T) + lw);
            } else {
                addLine(x, T - lw / 2, lw, (bankTop - T) + lw / 2);
                addLine(x, bankBottom - lw / 2, lw, (B - bankBottom) + lw);
            }
        }

        // ③ 双线外框：在线格外侧再画一圈细线（传统象棋的外框）
        const fg = Math.max(5, Math.round(cell * 0.14));
        const frame = document.createElement('div');
        frame.className = 'board-frame-line';
        frame.style.left = (L - fg) + 'px';
        frame.style.top = (T - fg) + 'px';
        frame.style.width = (R - L + 2 * fg) + 'px';
        frame.style.height = (B - T + 2 * fg) + 'px';
        frame.style.borderRadius = Math.max(3, Math.round(cell * 0.16)) + 'px';
        layer.appendChild(frame);

        // ③ 九宫斜线（每个九宫两条对角线）
        for (let p = 0; p < 4; p++) {
            const a = Config.PALACE_AREAS[p];
            const x0 = this._xCenter(a.x[0]), y0 = this._yCenter(a.y[0]);
            const x1 = this._xCenter(a.x[1]), y1 = this._yCenter(a.y[1]);
            const dx = x1 - x0, dy = y1 - y0;
            const len = Math.hypot(dx, dy);
            const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
            const deg = Math.atan2(dy, dx) * 180 / Math.PI;
            for (const sgn of [1, -1]) {
                const ln = document.createElement('div');
                ln.className = 'palace-line';
                ln.style.left = mx + 'px'; ln.style.top = my + 'px';
                ln.style.width = len + 'px';
                ln.style.transform = `translate(-50%,-50%) rotate(${deg * sgn}deg)`;
                layer.appendChild(ln);
            }
        }

        // ④ 河界文字：河界是“同底色空白带”，只用文字 + 断线标示（横竖一致，贴近真象棋）
        if (cell >= 30) {
            const rfs = Math.max(12, Math.round(cell * 0.46));
            const midHb = (this._yCenter(4) + this._yCenter(5)) / 2;   // 横河中线
            const midVb = (this._xCenter(4) + this._xCenter(5)) / 2;   // 竖河中线
            const addRiverText = (x, y, txt, vertical) => {
                const d = document.createElement('div');
                d.className = 'river-text' + (vertical ? ' river-text--v' : '');
                d.textContent = txt;
                d.style.fontSize = rfs + 'px';
                d.style.left = x + 'px'; d.style.top = y + 'px';
                layer.appendChild(d);
            };
            addRiverText(this._xCenter(2), midHb, '楚河', false);
            addRiverText(this._xCenter(7), midHb, '汉界', false);
            addRiverText(midVb, this._yCenter(2), '楚河', true);
            addRiverText(midVb, this._yCenter(7), '汉界', true);
        }

        // ⑤ 坐标标注：贴在棋盘外沿（内边距里）。上下列=第1位(列 x)，左右行=第2位(行 y)。
        const fs = Math.max(9, Math.round(cell * 0.28));
        const off = Math.max(7, Math.round(cell * 0.16));
        const size = this._contentSize();
        const addLabel = (kind, left, top, txt) => {
            const d = document.createElement('div');
            d.className = 'axis-label axis-label--' + kind;
            d.textContent = txt;
            d.style.fontSize = fs + 'px';
            d.style.left = left + 'px';
            d.style.top = top + 'px';
            layer.appendChild(d);
        };
        for (let i = 0; i < Config.BOARD_SIZE; i++) {
            const cx = this._xCenter(i), cy = this._yCenter(i);
            addLabel('col', cx, -off, String(i));
            addLabel('col', cx, size + off, String(i));
            addLabel('row', -off, cy, String(i));
            addLabel('row', size + off, cy, String(i));
        }

        this.boardElement.appendChild(layer);
    }

    // ================= 渲染 =================
    /**
     * 让画面与当前局面一致（棋子与全部标记）。传 move（{fromX,fromY,toX,toY}）时附带走子动画。
     */
    renderPieces(move) {
        let ghost = null, capGhost = null;
        if (move && this._animEnabled()) {
            ghost = this._captureMoveGhost(move);
            capGhost = this._captureCapturedGhost(move);
        }

        const gs = this.gameState;
        const playing = gs.gamePhase === 'playing';
        const mine = this.engine.online ? this.engine.session.myColors : null;
        for (const cell of this._cells) {
            const piece = gs.getPiece(cell.x, cell.y);
            if (!piece) {
                if (cell.piece) { cell.piece.remove(); cell.piece = null; }
                continue;
            }
            if (!cell.piece || cell.player !== piece.player || cell.type !== piece.type) {
                if (cell.piece) cell.piece.remove();
                cell.piece = this._createPiece(piece);
                cell.player = piece.player;
                cell.type = piece.type;
                cell.el.appendChild(cell.piece);
            }
            // 本地：高亮当前回合方；联机：高亮自己的棋子，轮到自己时再加 my-turn
            const current = playing && piece.player === gs.currentPlayer;
            const own = playing && !!mine && mine.includes(piece.player);
            cell.piece.classList.toggle('turn-active', mine ? own : current);
            cell.piece.classList.toggle('my-turn', own && current);
        }
        this.refreshMarks();

        if (ghost) this._runMoveGhost(ghost, move);
        if (capGhost) this._runCaptureGhost(capGhost);
        if (move) this._bounceLandedPiece(move);
    }

    _createPiece(piece) {
        const el = document.createElement('div');
        el.className = 'chess-piece';
        el.dataset.player = piece.player;
        el.dataset.type = piece.type;
        el.style.width = `${this.pieceSize}px`;
        el.style.height = `${this.pieceSize}px`;
        el.style.fontSize = `${this.fontSize}px`;
        el.style.lineHeight = `${this.pieceSize}px`;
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
                    el.dataset.hp = String(sel.piece.player);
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
                + (/possible-move|enemy-piece/.test(own) ? '，可走' : '');
            if (cell.label !== label) {
                cell.label = label;
                cell.el.setAttribute('aria-label', label);
            }
            if (cell.piece) cell.piece.classList.toggle('selected', !!sel && sel.x === cell.x && sel.y === cell.y);
        });
    }

    /** 落子弹跳：走子到位后棋子轻微“压一下”（等飞行动画基本结束再触发） */
    _bounceLandedPiece(move) {
        try {
            if (!this._animEnabled()) return;
            setTimeout(() => {
                try {
                    const cell = this._cell(move.toX, move.toY);
                    const el = cell && cell.querySelector('.chess-piece');
                    if (!el) return;
                    el.classList.remove('land'); void el.offsetWidth; el.classList.add('land');
                    setTimeout(() => { try { el.classList.remove('land'); } catch (e) {} }, 320);
                } catch (e) { /* ignore */ }
            }, 180);
        } catch (e) { /* 动画失败不影响对局 */ }
    }

    _animEnabled() {
        try {
            if (typeof window !== 'undefined' && window.matchMedia
                && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
        } catch (e) { /* ignore */ }
        return true;
    }

    /** 在重绘前抓取起点棋子的“影子”（DOM 仍是走子前状态）；位置也在此量好，免得重绘后再触发一次布局 */
    _captureMoveGhost(move) {
        try {
            const cell = this._cell(move.fromX, move.fromY);
            const el = cell && cell.querySelector('.chess-piece');
            if (!el) return null;
            const to = this._cell(move.toX, move.toY).getBoundingClientRect();
            return { node: el.cloneNode(true), rect: el.getBoundingClientRect(), to };
        } catch (e) { return null; }
    }

    /** 把影子从起点平移到终点；完成后移除并恢复终点棋子 */
    _runMoveGhost(ghost, move) {
        try {
            const toCell = this._cell(move.toX, move.toY);
            if (!toCell) return;
            const real = toCell.querySelector('.chess-piece');
            const tr = ghost.to;
            // 取消上一段未完成的动画
            if (this._ghost) { try { this._ghost.remove(); } catch (e) {} }
            if (this._ghostReal) { try { this._ghostReal.style.opacity = ''; } catch (e) {} }

            const g = ghost.node;
            g.style.position = 'fixed';
            g.style.left = ghost.rect.left + 'px';
            g.style.top = ghost.rect.top + 'px';
            g.style.width = ghost.rect.width + 'px';
            g.style.height = ghost.rect.height + 'px';
            g.style.margin = '0';
            g.style.pointerEvents = 'none';
            g.style.zIndex = '60';
            g.style.transition = 'transform .18s ease-out';
            document.body.appendChild(g);
            if (real) real.style.opacity = '0';
            this._ghost = g; this._ghostReal = real || null;

            const dx = (tr.left + (tr.width - ghost.rect.width) / 2) - ghost.rect.left;
            const dy = (tr.top + (tr.height - ghost.rect.height) / 2) - ghost.rect.top;
            requestAnimationFrame(() => { try { g.style.transform = `translate(${dx}px,${dy}px)`; } catch (e) {} });
            setTimeout(() => {
                try { g.remove(); } catch (e) {}
                try { if (real) real.style.opacity = ''; } catch (e) {}
                if (this._ghost === g) { this._ghost = null; this._ghostReal = null; }
            }, 200);
        } catch (e) { /* 动画失败不影响对局 */ }
    }

    /** 重绘前抓取“被吃子”的影子（DOM 仍是走子前，to 格上若还有子即为被吃子） */
    _captureCapturedGhost(move) {
        try {
            const cell = this._cell(move.toX, move.toY);
            const el = cell && cell.querySelector('.chess-piece');
            if (!el) return null;
            return { node: el.cloneNode(true), rect: el.getBoundingClientRect() };
        } catch (e) { return null; }
    }

    /** 被吃子：原地淡出并缩小旋转，最后移除 */
    _runCaptureGhost(ghost) {
        try {
            const g = ghost.node;
            g.style.position = 'fixed';
            g.style.left = ghost.rect.left + 'px';
            g.style.top = ghost.rect.top + 'px';
            g.style.width = ghost.rect.width + 'px';
            g.style.height = ghost.rect.height + 'px';
            g.style.margin = '0';
            g.style.pointerEvents = 'none';
            g.style.zIndex = '54';
            g.style.transition = 'opacity .3s ease, transform .3s ease';
            document.body.appendChild(g);
            requestAnimationFrame(() => { try { g.style.opacity = '0'; g.style.transform = 'scale(.4) rotate(22deg)'; } catch (e) {} });
            setTimeout(() => { try { g.remove(); } catch (e) {} }, 360);
        } catch (e) { /* 动画失败不影响对局 */ }
    }

    /**
     * 淘汰特效：把指定颜色的棋子克隆成“影子”，短暂停留后淡出缩小。
     * 必须在 renderPieces() 之前调用（此时 DOM 上还留着这些棋子）。纯视觉，失败不影响对局。
     */
    fadeOutPieces(colors, holdMs = 450, fadeMs = 380) {
        if (!colors || !colors.length || !this._animEnabled()) return;
        try {
            const set = new Set(colors);
            const clones = [];
            const pieces = this.boardElement.querySelectorAll('.chess-piece');
            pieces.forEach(el => {
                if (!set.has(parseInt(el.dataset.player, 10))) return;
                const rect = el.getBoundingClientRect();
                const g = el.cloneNode(true);
                g.style.position = 'fixed';
                g.style.left = rect.left + 'px';
                g.style.top = rect.top + 'px';
                g.style.width = rect.width + 'px';
                g.style.height = rect.height + 'px';
                g.style.margin = '0';
                g.style.pointerEvents = 'none';
                g.style.zIndex = '55';
                g.style.transition = `opacity ${fadeMs}ms ease, transform ${fadeMs}ms ease`;
                document.body.appendChild(g);
                clones.push(g);
            });
            if (!clones.length) return;
            setTimeout(() => {
                clones.forEach(g => { try { g.style.opacity = '0'; g.style.transform = 'scale(.35)'; } catch (e) {} });
                setTimeout(() => clones.forEach(g => { try { g.remove(); } catch (e) {} }), fadeMs + 80);
            }, holdMs);
        } catch (e) { /* 特效失败不影响对局 */ }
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

    /** 方向键移动焦点，回车/空格等同点击 */
    _onKey(e) {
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
        if (!piece || piece.player !== this.gameState.currentPlayer || !this.isMyTurn()) return;
        this._dragFrom = { x, y };
        this._dragStartPt = { x: e.clientX, y: e.clientY };
        this._dragging = false;
        this._dragEl = null; this._dragReal = null;
    }

    /** 移动超过 6px 才真正进入拖拽（选中 + 跟随光标的影子） */
    _onDragMove(e) {
        if (!this._dragFrom) return;
        if (!this._dragging) {
            if (Math.hypot(e.clientX - this._dragStartPt.x, e.clientY - this._dragStartPt.y) < 6) return;
            this._dragging = true;
            this.handlePieceSelection(this._dragFrom.x, this._dragFrom.y);
            const el = this._cell(this._dragFrom.x, this._dragFrom.y)?.querySelector('.chess-piece');
            if (el && this._animEnabled()) {
                const rect = el.getBoundingClientRect();
                const g = el.cloneNode(true);
                g.classList.add('drag-ghost');
                g.style.position = 'fixed';
                g.style.left = rect.left + 'px'; g.style.top = rect.top + 'px';
                g.style.width = rect.width + 'px'; g.style.height = rect.height + 'px';
                g.style.margin = '0'; g.style.pointerEvents = 'none';
                document.body.appendChild(g);
                this._dragEl = g; this._dragW = rect.width; this._dragH = rect.height;
                el.style.opacity = '0.35'; this._dragReal = el;
            }
        }
        if (this._dragEl) {
            this._dragEl.style.left = (e.clientX - this._dragW / 2) + 'px';
            this._dragEl.style.top = (e.clientY - this._dragH / 2) + 'px';
        }
    }

    _onDragEnd(e) {
        if (!this._dragFrom) return;
        const wasDragging = this._dragging;
        const from = this._dragFrom;
        this._dragFrom = null; this._dragging = false;
        if (this._dragEl) { this._dragEl.remove(); this._dragEl = null; }
        if (this._dragReal) { this._dragReal.style.opacity = ''; this._dragReal = null; }
        if (!wasDragging) return;   // 未进入拖拽：交给 click 处理
        this._suppressClick = true;   // 紧随 mouseup 合成的 click 不能再当一次点击
        const cell = document.elementFromPoint(e.clientX, e.clientY)?.closest('.chess-cell');
        if (!cell || !this.gameState.selectedPiece) { this.clearSelection(); return; }
        const tx = +cell.dataset.x, ty = +cell.dataset.y;
        if (tx === from.x && ty === from.y) { this.clearSelection(); return; }
        this.handleMove(tx, ty);
    }

    /** 点击/回车某格 */
    activateCell(x, y) {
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
        if (this.gameState.selectPiece(x, y)) this.refreshMarks();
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
        if (this.ruleValidator.wouldBeInCheckAfterMove(fx, fy, x, y, mover.player)) {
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
        if (!el) return;
        el.classList.remove('shake');
        void el.offsetWidth;
        el.classList.add('shake');
        setTimeout(() => el.classList.remove('shake'), 420);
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
