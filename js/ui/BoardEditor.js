// 摆棋：在棋盘上摆一个局面，摆好后作为开局局面交给开局窗口。
// 摆的时候盖在实时对局上面（和回放一样），取消后原来的对局不受影响。
class BoardEditor {
    constructor(engine) {
        this.engine = engine;
        engine.editor = this;
        this.active = false;
        this.state = null;         // 画面上显示的局面
        this.color = 0;            // 盒子里正显示哪一方的棋子
        this._undo = [];
        this.el = null;
    }

    init() {
        if (this.el || typeof document === 'undefined') return;
        const $ = id => document.getElementById(id);
        this.el = {
            bar: $('editorBar'), hint: $('editorHint'), colors: $('editorColors'), box: $('editorBox'), first: $('editorFirst'),
            undo: $('editorUndoBtn'), remove: $('editorRemoveBtn'), clear: $('editorClearBtn'), fill: $('editorFillBtn'),
            cancel: $('editorCancelBtn'), done: $('editorDoneBtn')
        };
        const on = (el, type, fn) => { if (el) el.addEventListener(type, fn); };
        on(this.el.undo, 'click', () => this.undo());
        on(this.el.remove, 'click', () => this.remove());
        on(this.el.clear, 'click', () => this._change([], this.state.currentPlayer));
        on(this.el.fill, 'click', () => { const { pieces, cp } = StartPosition.standard(); this._change(pieces, cp); });
        on(this.el.first, 'change', () => this._change(this._pieces(), Number(this.el.first.value)));
        on(this.el.cancel, 'click', () => { this.exit(); window.gameInterface.openSetup(); });
        on(this.el.done, 'click', () => this.finish());
        on(this.el.colors, 'click', e => {
            const button = e.target.closest('button');
            if (!button) return;
            this.color = Number(button.dataset.player);
            this._hold(null);
        });
        on(this.el.box, 'click', e => {
            const button = e.target.closest('button');
            if (button) this.take(StartPosition.kinds(this.color)[button.dataset.kind]);
        });
    }

    /** @param {{pieces:Array, cp:number}} start 从这个局面开始改 */
    enter(start) {
        if (this.engine.overlay) this.engine.overlay.exit();
        this.active = true;
        this.state = new GameState();
        this._undo = [];
        this.color = start.cp;
        const { boardRenderer } = this.engine;
        boardRenderer.cancelPremove();
        boardRenderer.clearSelection();
        boardRenderer.gameState = this.state;
        boardRenderer.setEnabled(true);
        this._show(start.pieces, start.cp);
        if (!this.el) return;
        this.el.bar.classList.remove('hidden');
        boardRenderer.focus();   // 刚点的按钮随开局窗口一起关掉了
    }

    exit() {
        if (!this.active) return;
        this.active = false;
        this.state = null;
        const { engine } = this;
        engine.boardRenderer.gameState = engine.gameState;
        engine.boardRenderer.renderPieces();
        engine.updateUI();
        engine.updateMoveHistory();
        if (this.el) this.el.bar.classList.add('hidden');
    }

    /** 摆好了：局面有问题时不离开 */
    finish() {
        const start = { pieces: this._pieces(), cp: this.state.currentPlayer };
        const problem = StartPosition.problem(start);
        if (problem) { Utils.showMessage(problem, 'warning'); return; }
        this.exit();
        window.gameInterface.useStart(StartPosition.isStandard(start) ? null : start);
    }

    // ================= 拿起、放下 =================
    /** 点棋盘上的一格：有子就拿起（再点一次放回），空格就放下手里的子 */
    tap(x, y) {
        const piece = this.state.getPiece(x, y);
        if (!piece) { this.place(x, y); return; }
        const held = this.state.selectedPiece;
        this._hold(held && held.piece === piece ? null : piece);
    }

    pick(x, y) { this._hold(this.state.getPiece(x, y)); }

    /** 从盒子里拿一枚；再点一次放回 */
    take({ type, facing }) {
        const held = this.state.selectedPiece;
        const same = held && held.x < 0 && held.piece.type === type && (held.piece.facing || 0) === facing;
        this._hold(same || !this._left({ type, facing }) ? null : new ChessPiece(type, this.color, -1, -1, facing || null));
    }

    place(x, y) {
        const { selectedPiece: held, possibleMoves } = this.state;
        if (!held) return;
        const { type, player, facing } = held.piece;
        if (!possibleMoves.some(p => p.x === x && p.y === y)) {
            if (this.state.getPiece(x, y)) this._hold(null);   // 拖到了别的棋子上
            else Utils.showMessage(`${held.piece.getName()}只能放在标出的圆点上`, 'warning');
            return;
        }
        this._change([...this._pieces().filter(p => p[0] !== held.x || p[1] !== held.y), [x, y, type, player, facing || 0]], this.state.currentPlayer);
        if (held.x < 0) this.take({ type, facing: facing || 0 });   // 盒子里还有一样的就接着摆
    }

    /** 把手里的棋子收回盒子 */
    remove() {
        const held = this.state.selectedPiece;
        if (!held) return;
        if (held.x < 0) { this._hold(null); return; }
        this.color = held.piece.player;
        this._change(this._pieces().filter(p => p[0] !== held.x || p[1] !== held.y), this.state.currentPlayer);
    }

    undo() {
        const last = this._undo.pop();
        if (last) this._show(last.pieces, last.cp);
    }

    onKey(e) {
        if (e.key === 'Escape') this._hold(null);
        else if (e.key === 'Delete' || e.key === 'Backspace') this.remove();
        else if (e.ctrlKey && e.key === 'z') this.undo();
        else return;
        e.preventDefault();
    }

    // ================= 状态与界面 =================
    _pieces() { return this.state.pieceList(); }

    _left({ type, facing }) {
        const used = this._pieces().filter(p => p[2] === type && p[3] === this.color && p[4] === facing).length;
        return StartPosition.kinds(this.color).find(k => k.type === type && k.facing === facing).count - used;
    }

    _change(pieces, cp) {
        this._undo.push({ pieces: this._pieces(), cp: this.state.currentPlayer });
        this._show(pieces, cp);
    }

    _show(pieces, cp) {
        this.state.arrange({ pieces, cp });
        this.engine.boardRenderer.renderPieces();
        this.engine.updateUI();
        this._render();
    }

    /** 拿起一枚（null = 放下）：棋盘标出它能放的空格 */
    _hold(piece) {
        const gs = this.state;
        gs.selectedPiece = piece && { x: piece.x, y: piece.y, piece };
        gs.possibleMoves = piece ? [...StartPosition.spots(piece.player, piece.type, piece.facing || 0)]
            .map(n => ({ x: n / 10 | 0, y: n % 10 })).filter(p => !gs.getPiece(p.x, p.y)) : [];
        if (piece) this.color = piece.player;
        this.engine.boardRenderer.refreshMarks();
        this._render();
    }

    _render() {
        const { el, state: gs } = this;
        if (!el) return;
        const held = gs.selectedPiece;
        for (const button of el.colors.children) button.setAttribute('aria-pressed', String(Number(button.dataset.player) === this.color));
        const active = document.activeElement, focused = el.box.contains(active) ? active.dataset.kind : null;
        el.box.replaceChildren(...StartPosition.kinds(this.color).map((kind, i) => {
            const button = document.createElement('button'), left = this._left(kind), name = Config.PIECE_NAMES[this.color][kind.type];
            button.type = 'button';
            button.className = 'disc';
            button.dataset.player = this.color;
            button.dataset.kind = i;
            button.textContent = name;
            if (kind.facing) button.dataset.facing = kind.facing;
            button.disabled = !left;
            button.setAttribute('aria-label', `${name}${kind.facing ? `，${Config.FACING_NAMES[kind.facing]}` : ''}，剩 ${left} 枚`);
            button.setAttribute('aria-pressed', String(!!held && held.x < 0 && held.piece.type === kind.type && (held.piece.facing || 0) === kind.facing));
            return button;
        }));
        el.first.value = String(gs.currentPlayer);
        el.undo.disabled = !this._undo.length;
        el.remove.disabled = !held || held.x < 0;
        const problem = StartPosition.problem({ pieces: this._pieces(), cp: gs.currentPlayer });
        el.done.disabled = !!problem;
        el.hint.textContent = !held ? problem || '点棋子可以移动或拿掉；点下面的棋子放到盘上'
            : held.x < 0 ? '点盘上的圆点放下' : '点圆点移动，或点「拿掉」';
        el.hint.className = 'note' + (!held && problem ? ' note--error' : '');
        // 盒子里的按钮是重建的；刚点的按钮变灰后焦点会丢，放回棋盘
        const target = focused === null ? active : el.box.children[focused];
        if (target.disabled) this.engine.boardRenderer.focus();
        else if (focused !== null) target.focus({ preventScroll: true });
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = BoardEditor;
