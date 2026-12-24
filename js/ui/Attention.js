// 借助浏览器提醒玩家：轮到自己时改标签页标题、响一声、震动；对局中保持亮屏。
const AWAKE_MS = 10 * 60 * 1000;   // 这么久没有动静就不再保持亮屏，免得忘了关页面耗光电量

class Attention {
    constructor(engine) {
        this.engine = engine;
        this._title = document.title;
        this._turn = null;         // 已经提醒过的那一回合
        this._wantAwake = false;
        this._awakeTimer = null;
        this._lock = null;         // 亮屏锁
        this._locking = false;
        // 页面切走时系统会收回亮屏锁，回来要重新申请（也重新计时）
        document.addEventListener('visibilitychange', () => this._keepAwake(engine.gameState.gamePhase === 'playing'));
    }

    /** 局面、座位变化后调用 */
    update() {
        const { engine } = this, gs = engine.gameState;
        const playing = gs.gamePhase === 'playing';
        // 本地对局被回放或摆棋盖住时是停着的，不用催
        const mine = playing && (engine.online || !engine.overlay) && this._waitedForMe();
        const turn = mine ? [engine.matchKey, gs.turn, gs.currentPlayer].join() : null;
        if (turn !== this._turn) {
            this._turn = turn;
            const checked = mine && engine.pieceManager.isInCheck(gs.currentPlayer);
            document.title = mine ? `${checked ? '被将军，' : ''}轮到你了 · ${this._title}` : this._title;
            if (mine) this._nudge();
        }
        this._keepAwake(playing);
    }

    /** 是否轮到本机的人，而且之前在等别人（几个人轮流用一台设备时不用提醒） */
    _waitedForMe() {
        const { engine } = this, color = engine.gameState.currentPlayer;
        if (engine.online) return engine.session.myColors.includes(color);
        return Object.keys(engine.bots).length > 0 && !engine.botLevel(color);
    }

    _nudge() {
        if (document.visibilityState === 'hidden') {   // 看着棋盘时落子声已经够了
            if (window.sound) window.sound.play('turn');
        } else if (this.engine.online && window.settings && window.settings.vibrateEnabled
            && navigator.vibrate && navigator.userActivation && navigator.userActivation.hasBeenActive) {   // 没点过页面时浏览器会拒绝并报错
            navigator.vibrate(200);
        }
    }

    /** 房主的手机一熄屏，整局都会停住 */
    _keepAwake(on) {
        if (!navigator.wakeLock) return;
        clearTimeout(this._awakeTimer);
        this._wantAwake = on;
        if (on) this._awakeTimer = setTimeout(() => this._keepAwake(false), AWAKE_MS);
        this._syncLock();
    }

    async _syncLock() {
        if (this._locking) return;   // 申请有结果后会再核对一次
        const want = this._wantAwake && document.visibilityState === 'visible';
        const held = !!this._lock && !this._lock.released;
        if (want === held) return;
        if (held) {
            this._lock.release().catch(() => {});
            this._lock = null;
            return;
        }
        this._locking = true;
        try { this._lock = await navigator.wakeLock.request('screen'); }
        catch (e) { return; }        // 省电模式下会被拒绝：等下一次局面变化再试
        finally { this._locking = false; }
        this._syncLock();
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = Attention;
    module.exports.AWAKE_MS = AWAKE_MS;
}
