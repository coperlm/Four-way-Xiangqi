// 自己摆的开局局面（残局）：{ pieces: [[x, y, 种类, 颜色, 兵的朝向或 0]], cp: 先走的颜色 }。
// 棋子就是一副棋的 40 枚，每枚只能放在它按规则走得到的位置，所以不会摆出实战里不可能的局面。
const StartPosition = (() => {
    const COLORS = [0, 1, 2, 3];
    const id = (x, y) => x * 10 + y;
    const nameOf = color => Config.PLAYER_COLORS[color].name;
    const reach = new Map();

    /** 一方的棋子种类 [{ type, facing, count }]：朝向不同的兵算两种 */
    function kinds(player) {
        const list = [];
        for (const { type, facing = 0 } of Config.INITIAL_POSITIONS[player]) {
            const same = list.find(k => k.type === type && k.facing === facing);
            if (same) same.count++;
            else list.push({ type, facing, count: 1 });
        }
        return list;
    }

    /** 这种棋子从开局位置出发、在空棋盘上走得到的全部格子（x * 10 + y 的集合） */
    function spots(player, type, facing) {
        const key = [player, type, facing].join();
        if (!reach.has(key)) {
            const rules = new RuleValidator({}, {});
            const queue = Config.INITIAL_POSITIONS[player].filter(p => p.type === type && (p.facing || 0) === facing);
            const seen = new Set(queue.map(p => id(p.x, p.y)));
            for (const p of queue) {   // 边走边加：走到的新格子继续往外走
                for (const q of rules.generatePossibleMoves({ type, player, facing }, p.x, p.y)) {
                    if (seen.has(id(q.x, q.y))) continue;
                    seen.add(id(q.x, q.y));
                    queue.push(q);
                }
            }
            reach.set(key, seen);
        }
        return reach.get(key);
    }

    /**
     * 局面不能用的原因；没问题返回 null。数据可能来自导入的文件或被改过的存储，所以逐项检查。
     * @param {string} [mode] 给出对战模式时，再检查这个模式下有没有对手
     */
    function problem(start, mode) {
        const invalid = '局面数据无效';
        if (!start || !Array.isArray(start.pieces) || !COLORS.includes(start.cp)) return invalid;
        const left = COLORS.map(kinds), taken = new Set(), present = new Set(), kings = new Set();
        for (const piece of start.pieces) {
            if (!Array.isArray(piece)) return invalid;
            const [x, y, type, player, facing] = piece;
            const kind = COLORS.includes(player) && left[player].find(k => k.type === type && k.facing === facing);
            if (!kind || !kind.count || !Utils.isValidPosition(x, y) || taken.has(id(x, y))
                || !spots(player, type, facing).has(id(x, y))) return invalid;
            kind.count--;
            taken.add(id(x, y));
            present.add(player);
            if (type === 'king') kings.add(player);
        }
        for (const color of present) if (!kings.has(color)) return `${nameOf(color)}还没有${Config.PIECE_NAMES[color].king}`;
        if (kings.size < 2) return '至少要摆两方的将帅';
        if (!kings.has(start.cp)) return `${nameOf(start.cp)}不在盘上，不能先走`;
        if (mode === Config.MODES.TEAM && Object.values(Config.TEAMS).some(team => !team.some(c => kings.has(c)))) {
            return '两两组队时，两队都要有将帅';
        }
        return null;
    }

    /** 把某一时刻的局面当作开局：已出局的颜色不上场 */
    function of(gs) {
        const order = Config.TURN_ORDER, at = order.indexOf(gs.currentPlayer);
        return {
            pieces: gs.pieceList().filter(p => gs.hasKing(p[3])),
            cp: order.map((_, i) => order[(at + i) % 4]).find(c => gs.hasKing(c)) ?? gs.currentPlayer
        };
    }

    const standard = () => of(new GameState());

    const isStandard = start => {
        const text = s => JSON.stringify([s.cp, s.pieces.map(p => p.join()).sort()]);
        return text(start) === text(standard());
    };

    return { kinds, spots, problem, of, standard, isStandard };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = StartPosition;
