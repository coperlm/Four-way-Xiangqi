// 本地对局存档（localStorage）。局面部分就是 GameState.serialize()，与联机快照同一套格式。
// 联机对局不写这里（房主的局面随房间记录保存，见 OnlineSession），因此联机不会覆盖或清掉单机存档。
class GameStatePersistence {
    constructor() {
        this.storageKey = 'chess_game_state';
    }

    saveGameState(gameState, startedAt) {
        try {
            localStorage.setItem(this.storageKey, JSON.stringify({
                v: 4,
                timestamp: Date.now(),
                startedAt: startedAt || null,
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

    /** 升级前一版本留下的存档（未记录每手回合号与被吃兵的朝向） */
    _fromV3(d) {
        const moves = d.moves || [];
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
                    Math.max(1, d.turn - (moves.length - i)), m[6], m[6] >= 0 ? m[7] : 0, 0]),
                undos: d.undos || []
            }
        };
    }

    restoreGameState(gameEngine, savedData) {
        try {
            gameEngine.loadState(savedData.game, savedData.startedAt);
            return true;
        } catch (error) {
            console.error('Failed to restore game state:', error);
            return false;
        }
    }

    clearSavedState() {
        try { localStorage.removeItem(this.storageKey); }
        catch (error) { console.error('Failed to clear saved state:', error); }
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = GameStatePersistence;
}
