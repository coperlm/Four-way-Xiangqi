// 棋子管理器：查将/帅、判断是否被将军
class PieceManager {
    constructor(gameState) {
        this.gameState = gameState;
        this.ruleValidator = null;   // 由 RuleValidator 构造时注入
    }

    findKing(player) {
        for (let x = 0; x < Config.BOARD_SIZE; x++) {
            for (let y = 0; y < Config.BOARD_SIZE; y++) {
                const piece = this.gameState.getPiece(x, y);
                if (piece && piece.player === player && piece.type === Config.PIECE_TYPES.KING) return piece;
            }
        }
        return null;
    }

    /** 指定位置是否被 player 的任一敌方棋子攻击（走法规则与 RuleValidator 同一套） */
    isPositionUnderAttack(x, y, player) {
        for (let px = 0; px < Config.BOARD_SIZE; px++) {
            for (let py = 0; py < Config.BOARD_SIZE; py++) {
                const piece = this.gameState.getPiece(px, py);
                if (piece && this.gameState.isEnemy(piece.player, player)
                    && this.ruleValidator.isPieceMovementValid(piece, px, py, x, y)) return true;
            }
        }
        return false;
    }

    isInCheck(player) {
        const king = this.findKing(player);
        return !!king && this.isPositionUnderAttack(king.x, king.y, player);
    }
}

// 导出类（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = PieceManager;
}
