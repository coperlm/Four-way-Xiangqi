// 替电脑走棋：轮到电脑时稍等片刻再走。本地对局直接执行；联机由房主执行并照常广播，其他人不用算。
const BOT_DELAY_MS = 650;          // 留出时间看清上一步
const BOT_FAST_DELAY_MS = 250;     // 场上只剩电脑：加快下完
const OFFER_WAIT_MS = 20000;       // 有人求和时最多等这么久：走子会让提议作废

class BotDriver {
    constructor(engine) {
        this.engine = engine;
        this._key = null;          // 已为哪个局面安排了走子
        this._timer = null;
    }

    /** 现在该走棋的电脑的棋力；null = 不该由本端替电脑走 */
    _level() {
        const { gameState: gs, session, online, replaying } = this.engine;
        if (gs.gamePhase !== 'playing') return null;
        // 联机：刚接任、还没人认账时先不走，这时的局面可能会被收回。本地看回放时暂停
        if (online ? !session.isHost || session._tentative : replaying) return null;
        return this.engine.botLevel(gs.currentPlayer);
    }

    /** 局面、座位或房主变化后调用：安排、保留或取消电脑的下一步 */
    update() {
        const { engine } = this, gs = engine.gameState;
        const level = this._level();
        const key = level && [engine.matchKey, gs.turn, gs.currentPlayer, gs.moveHistory.length, level].join();
        if (key === this._key) return;
        clearTimeout(this._timer);
        this._key = key;
        if (key) this._timer = setTimeout(() => this._act(), engine.humansInPlay() ? BOT_DELAY_MS : BOT_FAST_DELAY_MS);
    }

    _act() {
        const { engine } = this, { gameState: gs, session, online } = engine;
        if (online && session.offer && Date.now() - session.offer.at < OFFER_WAIT_MS) {
            this._timer = setTimeout(() => this._act(), 500);
            return;
        }
        this._key = null;
        const perform = action => (online ? session._hostAct(action) : engine.perform(action));
        // 真人都出局后没人能认输或求和：久无进展就判和，免得永远下不完
        if (!engine.humansInPlay() && Bot.quietPlies(gs) >= Bot.STALE_PLIES) {
            const text = `场上只剩电脑，且连续 ${Bot.STALE_PLIES} 手没有吃子，判为和棋`;
            if (online) session._notice(text);
            else Utils.showMessage(text, 'info');
            perform({ type: 'draw' });
            return;
        }
        perform({ type: 'move', ...Bot.choose(gs, engine.botLevel(gs.currentPlayer)) });
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = BotDriver;
    Object.assign(module.exports, { BOT_DELAY_MS, OFFER_WAIT_MS });
}
