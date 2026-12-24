// 本地对局存档（localStorage）。局面部分就是 GameState.serialize()，与联机快照同一套格式。
// 联机对局不写这里（房主的局面随房间记录保存，见 OnlineSession），因此联机不会覆盖或清掉单机存档。
class GameStatePersistence {
    constructor() {
        this.storageKey = 'chess_game_state';
    }

    /** @param {number} played 本局已经下了多少毫秒 */
    saveGameState(gameState, played, bots) {
        try {
            localStorage.setItem(this.storageKey, JSON.stringify({
                v: 4,
                timestamp: Date.now(),
                played,
                bots,
                game: gameState.serialize()
            }));
            return true;
        } catch (error) {
            console.error('Failed to save game state:', error);
            return false;
        }
    }

    /**
     * 读取可继续的存档；超过 24 小时、已终局或损坏的存档会被清掉并返回 null。
     */
    loadGameState() {
        try {
            const raw = localStorage.getItem(this.storageKey);
            if (!raw) return null;
            let data = JSON.parse(raw);
            if (data.v === 3) data = this._fromV3(data);
            const expired = (Date.now() - (data.timestamp || 0)) > 24 * 60 * 60 * 1000;
            if (expired || !data.game || data.game.phase !== 'playing') { this.clearSavedState(); return null; }
            return data;
        } catch (error) {
            console.error('Failed to load game state:', error);
            this.clearSavedState();
            return null;
        }
    }

    /** 升级前一版本留下的存档（未记录每手回合号与被吃兵的朝向；朝向从开局沿走子记录推出来） */
    _fromV3(d) {
        const moves = d.moves || [];
        const facing = new Map();
        for (const pos of Object.values(Config.INITIAL_POSITIONS).flat()) facing.set(`${pos.x},${pos.y}`, pos.facing || 0);
        const captured = moves.map(([, , fx, fy, tx, ty, player]) => {
            const from = `${fx},${fy}`, to = `${tx},${ty}`;
            const lost = player >= 0 ? facing.get(to) || 0 : 0;
            facing.set(to, facing.get(from) || 0);
            facing.delete(from);
            return lost;
        });
        return {
            v: 4,
            timestamp: d.timestamp,
            startedAt: d.gameStartTime || null,
            online: d.online,
            game: {
                rules: d.rules, phase: d.gamePhase, cp: d.currentPlayer, turn: d.turn,
                winner: d.winner === undefined ? null : d.winner, draw: !!d.isDraw, ranking: d.ranking || null,
                elim: d.eliminationOrder || [],
                elimLog: (d.eliminationLog || []).map(e => [e.player, e.atMove]),
                out: d.outOfPlay || [],
                pieces: d.pieces || [],
                moves: moves.map((m, i) => [m[0], m[1], m[2], m[3], m[4], m[5],
                    Math.max(1, d.turn - (moves.length - i)), m[6], m[6] >= 0 ? m[7] : 0, captured[i]]),
                undos: d.undos || []
            }
        };
    }

    restoreGameState(gameEngine, savedData) {
        try {
            // 2.8 及以前存的是开始时刻：离开的这段时间不算
            const { timestamp, startedAt, played = startedAt ? timestamp - startedAt : 0 } = savedData;
            gameEngine.loadState(savedData.game, Date.now() - played, 0, savedData.bots);
            return true;
        } catch (error) {
            console.error('Failed to restore game state:', error);
            return false;
        }
    }

    /** 刚下完的一局（回放文本）：刷新或关掉页面后还能在「记录」里看 */
    saveLast(text) {
        try { localStorage.setItem(this.storageKey + '_last', text); }
        catch (error) { console.error('Failed to save last game:', error); }
    }

    loadLast() {
        try { return localStorage.getItem(this.storageKey + '_last'); } catch (error) { return null; }
    }

    clearSavedState() {
        try { localStorage.removeItem(this.storageKey); }
        catch (error) { console.error('Failed to clear saved state:', error); }
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = GameStatePersistence;
}
