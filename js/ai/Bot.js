// 电脑棋手：给定局面选一步棋。只读 GameState，不改局面、不碰界面；什么时候走由 BotDriver 决定。
//
// 把棋盘换成紧凑数组，再做 alpha-beta 搜索：自己和队友算一边，对方算另一边；混战时自己一边，其余各家算另一边。
// 能走到哪些格由 CoordinateMapper / Utils 的规则算成表，不另写一套；test/bot.test.js 逐局面核对与 RuleValidator 一致。
// 搜索量按局面数限制，不按时间：同一档在快慢设备上棋力相同，结果也可复现。
const Bot = (() => {
    // depth 最多看几手；nodes 最多算多少个局面；noise 打分的随机幅度（越大越容易走出次优的棋）；trade 是否把互相吃子算到底
    const LEVELS = {
        easy: { label: '初级', depth: 1, nodes: Infinity, noise: 260, trade: true },
        normal: { label: '中级', depth: 2, nodes: Infinity, noise: 50, trade: true },
        hard: { label: '高级', depth: 8, nodes: 60000, noise: 12, trade: true }
    };
    const DEFAULT_LEVEL = 'normal';
    const STALE_PLIES = 60;       // 连续这么多手没有吃子：电脑同意和棋

    const KING = 0, PAWN = 6;
    const TYPES = ['king', 'advisor', 'elephant', 'horse', 'rook', 'cannon', 'pawn'];
    const VALUE = [2000, 200, 180, 420, 900, 450, 120];
    const FACES = ['up', 'down', 'left', 'right'];
    const NEXT = [0, 1, 2, 3].map(c => Config.TURN_ORDER[(Config.TURN_ORDER.indexOf(c) + 1) % 4]);
    const WIN = 100000;
    const MAX_PLY = 24;

    // 进攻的分量：离敌方将帅每近一格、车炮和它同线（或只差一线）、兵卒每近一步
    const NEAR = 10, IN_LINE = 20, PAWN_STEP = 10;
    const FFA_FOE = 0.5;          // 混战有三家对手，别家的子按一半算，免得为小利冒险
    const REPEAT = 40;            // 重复走或退回刚走过的一步，每次扣这么多

    // 棋子编码：128（有子）| 朝向 << 5 | 颜色 << 3 | 种类；0 = 空格。格子编号 = y * 10 + x
    const colorOf = q => q >> 3 & 3;
    let tables = null;

    function buildTables() {
        const squares = [...Array(100).keys()];
        const id = p => p.y * 10 + p.x;
        const inside = p => Utils.isValidPosition(p.x, p.y);
        const step = (s, dir, n = 1) => CoordinateMapper.getNextPosition(s % 10, s / 10 | 0, dir, n);
        const steps = (s, dirs, ok) => dirs.map(d => step(s, d)).filter(p => inside(p) && ok(p)).map(id);
        const diagonal = ['up-left', 'up-right', 'down-left', 'down-right'];
        const perColor = make => [0, 1, 2, 3].map(c => squares.map(s => make(c, s)));
        const palace = c => p => Utils.isInPalace(p.x, p.y, c);
        // 马腿、象眼：和目标格交替存放
        const horse = squares.map(s => CoordinateMapper.getHorseMoves(s % 10, s / 10 | 0).flatMap(p => {
            const dx = p.x - s % 10, dy = p.y - (s / 10 | 0);
            return [id(p), Math.abs(dx) === 2 ? s + dx / 2 : s + dy / 2 * 10];
        }));
        const elephant = perColor((c, s) => CoordinateMapper.getElephantMoves(s % 10, s / 10 | 0, c).flatMap(p => [id(p), (s + id(p)) / 2]));
        const pawn = FACES.map(face => perColor((c, s) =>
            steps(s, CoordinateMapper.getPawnMoveDirections(face, CoordinateMapper.isPawnCrossedRiver(s % 10, s / 10 | 0, c)), () => true)));
        const rays = squares.map(s => FACES.map(d => {
            const ray = [];
            for (let n = 1; inside(step(s, d, n)); n++) ray.push(id(step(s, d, n)));
            return ray;
        }));

        return {
            horse, elephant, pawn, rays,
            crossed: perColor((c, s) => CoordinateMapper.isPawnCrossedRiver(s % 10, s / 10 | 0, c)),
            king: perColor((c, s) => steps(s, FACES, palace(c))),
            advisor: perColor((c, s) => steps(s, diagonal, palace(c)))
        };
    }

    // ---- 当前正在算的局面 ----
    const board = new Uint8Array(100);
    const alive = [false, false, false, false];
    const lists = Array.from({ length: MAX_PLY + 1 }, () => new Int32Array(128));   // 每层的走法：排序分 * 10000 + 起点 * 100 + 终点
    const killers = new Int32Array(MAX_PLY + 1);
    const side = [0, 0, 1, 1];    // 各颜色算哪一边
    const worth = new Int16Array(32 * 100);   // 某色某种棋子在某格的分值
    let score = 0;                // 0 边的分减去 1 边的分
    let anyKing = true;           // 吃掉任意将帅即结束
    let over = false;             // 刚走的一步是否结束了对局
    let nodes = 0, limit = Infinity, stopped = false, trade = true;

    /**
     * 按当前局面定分：子力 + 位置。离敌方将帅越近分越高，电脑才会主动压上去，而不是守着不动。
     * 久无吃子时进攻分逐渐加大、自己的子逐渐看轻：越来越愿意换子，不会双方干耗。
     */
    function weigh(gs) {
        const quiet = Math.min(quietPlies(gs), STALE_PLIES);
        const push = 1 + quiet / 20;
        const own = 0.95 - quiet * 0.004;
        const ffa = gs.rules.mode === Config.MODES.FFA;
        const kings = gs.board.flat().filter(p => p && p.type === 'king');
        for (let c = 0; c < 4; c++) {
            let targets = kings.filter(k => gs.isEnemy(k.player, c));
            if (ffa && targets.length) {   // 混战主攻下家：不会几家一起围攻同一个人
                let next = NEXT[c];
                while (!targets.some(k => k.player === next)) next = NEXT[next];
                targets = targets.filter(k => k.player === next);
            }
            const scale = side[c] === side[gs.currentPlayer] ? own : ffa ? FFA_FOE : 1;
            for (let type = 0; type <= PAWN; type++) {
                for (let s = 0; s < 100; s++) {
                    const x = s % 10, y = s / 10 | 0;
                    let attack = 0;
                    for (const k of type >= 3 ? targets : []) {
                        const dx = Math.abs(k.x - x), dy = Math.abs(k.y - y);
                        let v;
                        if (type !== PAWN) v = Math.max(0, 9 - Math.max(dx, dy)) * NEAR + (type !== 3 && Math.min(dx, dy) <= 1 ? IN_LINE : 0);
                        else if (tables.crossed[c][s]) v = 50 + Math.max(0, 9 - dx - dy) * (PAWN_STEP + 6);
                        else v = Math.max(0, 12 - dx - dy) * PAWN_STEP;
                        if (v > attack) attack = v;
                    }
                    const middle = type === 3 ? (Math.min(x, 9 - x) + Math.min(y, 9 - y)) * 5 : 0;   // 马在边上走不开
                    worth[(c << 3 | type) * 100 + s] = VALUE[type] * (type === KING ? 1 : scale) + middle + attack * push;
                }
            }
        }
    }

    function load(gs) {
        tables = tables || buildTables();
        board.fill(0);
        alive.fill(false);
        killers.fill(0);
        score = 0;
        nodes = 0;
        stopped = false;
        anyKing = gs.rules.victory === Config.VICTORY.ANY_KING;
        const ffa = gs.rules.mode === Config.MODES.FFA;
        for (let c = 0; c < 4; c++) side[c] = (ffa ? c === gs.currentPlayer : Config.TEAMS.TEAM1.includes(c)) ? 0 : 1;
        weigh(gs);
        for (let x = 0; x < 10; x++) {
            for (let y = 0; y < 10; y++) {
                const p = gs.board[x][y];
                if (!p) continue;
                const face = p.type === 'pawn' ? FACES.indexOf(p.facing || CoordinateMapper.getDefaultPawnFacing(p.player)) : 0;
                put(y * 10 + x, 128 | face << 5 | p.player << 3 | TYPES.indexOf(p.type));
                if (p.type === 'king') alive[p.player] = true;
            }
        }
    }

    const signed = (q, s) => (side[colorOf(q)] ? -worth[(q & 31) * 100 + s] : worth[(q & 31) * 100 + s]);
    function put(s, q) { board[s] = q; score += signed(q, s); }
    function take(s) { score -= signed(board[s], s); board[s] = 0; }

    /** 生成走法到 lists[ply]，返回个数。friendly：允许吃队友（只在别无选择时用） */
    function generate(player, ply, capturesOnly, friendly = false) {
        const { king, advisor, elephant, horse, pawn, rays } = tables;
        const out = lists[ply], mySide = side[player], killer = killers[ply];
        let n = 0;
        const add = (from, to, type) => {
            const q = board[to];
            let key = 0;
            if (q) {
                const owner = colorOf(q);
                if (owner === player || (!friendly && side[owner] === mySide)) return;
                key = 1000 + VALUE[q & 7] * 4 - (VALUE[type] >> 3);   // 先看用小子吃大子
            } else if (capturesOnly) return;
            else if (from * 100 + to === killer) key = 900;
            // 插入排序：分高的在前
            const entry = key * 10000 + from * 100 + to;
            let i = n++;
            for (; i > 0 && out[i - 1] < entry; i--) out[i] = out[i - 1];
            out[i] = entry;
        };
        for (let s = 0; s < 100; s++) {
            const q = board[s];
            if (!q || colorOf(q) !== player) continue;
            const type = q & 7;
            if (type === 4 || type === 5) {
                for (const ray of rays[s]) {
                    let i = 0;
                    for (; i < ray.length && !board[ray[i]]; i++) if (!capturesOnly) add(s, ray[i], type);
                    if (type === 5) for (i++; i < ray.length && !board[ray[i]]; i++);   // 炮：隔一个子
                    if (i < ray.length) add(s, ray[i], type);
                }
            } else if (type === 2 || type === 3) {
                const jumps = type === 3 ? horse[s] : elephant[player][s];
                for (let i = 0; i < jumps.length; i += 2) if (!board[jumps[i + 1]]) add(s, jumps[i], type);
            } else {
                const table = type === KING ? king : type === 1 ? advisor : pawn[q >> 5 & 3];
                for (const to of table[player][s]) add(s, to, type);
            }
        }
        return n;
    }

    /** 走一步；返回还原所需的信息。吃掉将帅时该方棋子全部离场，和 GameState 的结算一致 */
    function play(from, to) {
        const mover = board[from], captured = board[to];
        const gone = [];
        over = false;
        if (captured) take(to);
        take(from);
        put(to, mover);
        if (captured && (captured & 7) === KING) {
            const loser = colorOf(captured);
            alive[loser] = false;
            over = anyKing || !alive.some((on, c) => on && side[c] === side[loser]);
            for (let s = 0; s < 100; s++) if (board[s] && colorOf(board[s]) === loser) { gone.push(s, board[s]); take(s); }
        }
        return { mover, captured, gone };
    }

    function unplay(from, to, { mover, captured, gone }) {
        for (let i = 0; i < gone.length; i += 2) put(gone[i], gone[i + 1]);
        take(to);
        put(from, mover);
        if (captured) {
            put(to, captured);
            if ((captured & 7) === KING) alive[colorOf(captured)] = true;
        }
    }

    function nextPlayer(player) {
        let p = NEXT[player];
        while (!alive[p]) p = NEXT[p];
        return p;
    }

    /** 走完这步之后的分数，按走子一方的角度。同队连走两次（有人出局）时不换边 */
    function after(player, from, to, depth, alpha, beta, ply) {
        const back = play(from, to);
        let v;
        if (over) v = WIN - ply;
        else {
            const next = nextPlayer(player);
            v = side[next] === side[player]
                ? search(next, depth - 1, alpha, beta, ply + 1)
                : -search(next, depth - 1, -beta, -alpha, ply + 1);
        }
        unplay(from, to, back);
        return v;
    }

    function search(player, depth, alpha, beta, ply) {
        if (++nodes > limit) { stopped = true; return 0; }
        const stand = side[player] ? -score : score;
        const leaf = depth <= 0;
        let best = -Infinity;
        if (leaf) {   // 到底后只再看吃子，免得停在“刚吃了一个、马上要被吃回来”的地方
            if (!trade || stand >= beta || ply >= MAX_PLY) return stand;
            best = stand;
            if (stand > alpha) alpha = stand;
        }
        const n = generate(player, ply, leaf), list = lists[ply];
        if (!n) return leaf ? stand : anyKing ? ply - WIN : stand - VALUE[KING];   // 无子可动 = 出局
        for (let i = 0; i < n; i++) {
            const move = list[i] % 10000, from = move / 100 | 0, to = move % 100;
            const v = after(player, from, to, depth, alpha, beta, ply);
            if (stopped) return 0;
            if (v > best) best = v;
            if (v > alpha) alpha = v;
            if (alpha >= beta) {
                if (!board[to]) killers[ply] = move;
                break;
            }
        }
        return best;
    }

    /** player 的将帅是否正被对方攻击 */
    function inCheck(player) {
        for (let c = 0; c < 4; c++) {
            if (!alive[c] || side[c] === side[player]) continue;
            const n = generate(c, MAX_PLY, true);
            for (let i = 0; i < n; i++) {
                const q = board[lists[MAX_PLY][i] % 100];
                if ((q & 7) === KING && colorOf(q) === player) return true;
            }
        }
        return false;
    }

    /** 这一方最近走过某一步（含倒着走）的次数：没有好棋可走时避免来回挪同一个子 */
    function repeats(gs, player) {
        const seen = new Map();
        for (const m of gs.moveHistory.slice(-48)) {
            if (m.player !== player) continue;
            const from = m.from.y * 10 + m.from.x, to = m.to.y * 10 + m.to.x;
            for (const move of [from * 100 + to, to * 100 + from]) seen.set(move, (seen.get(move) || 0) + 1);
        }
        return seen;
    }

    /** 载入局面，列出当前行棋方的走法 [起点格, 终点格] */
    function moves(gs, friendly) {
        load(gs);
        const n = generate(gs.currentPlayer, 0, false, friendly);
        return Array.from(lists[0].subarray(0, n), entry => [entry % 10000 / 100 | 0, entry % 100]);
    }

    /** 为当前行棋方选一步：{ from:[x,y], to:[x,y] }。rng 可替换，便于测试复现 */
    function choose(gs, level, rng = Math.random) {
        const cfg = LEVELS[level];
        const player = gs.currentPlayer;
        trade = cfg.trade;
        let options = moves(gs, false);
        if (!options.length) options = moves(gs, true);
        const seen = repeats(gs, player);
        const root = options.map(([from, to]) => {
            let bias = rng() * cfg.noise - (seen.get(from * 100 + to) || 0) * REPEAT;
            // 走在自己前面的那家对手，要隔 3 手才轮到：看不到那么远的档次单独检查自己的将帅会不会送掉
            if (cfg.depth < 4) {
                const back = play(from, to);
                if (!over && inCheck(player)) bias -= VALUE[KING];
                unplay(from, to, back);
            }
            return { from, to, bias, score: 0, next: 0 };
        });

        // 逐层加深，超过搜索量就用上一层的结果
        for (let depth = 1; depth <= cfg.depth; depth++) {
            limit = depth === 1 ? Infinity : cfg.nodes;
            let best = -Infinity;
            for (const r of root) {
                r.next = after(player, r.from, r.to, depth, best - r.bias, Infinity, 0) + r.bias;
                if (stopped) break;
                if (r.next > best) best = r.next;
            }
            if (stopped) break;
            for (const r of root) r.score = r.next;
            root.sort((a, b) => b.score - a.score);
            if (root[0].score > WIN / 2) break;   // 已经赢定
        }
        const { from, to } = root[0];
        return { from: [from % 10, from / 10 | 0], to: [to % 10, to / 10 | 0] };
    }

    /** 距上一次吃子或出局已经过了多少手 */
    function quietPlies(gs) {
        const { moveHistory: moves, eliminationLog: log } = gs;
        const floor = log.length ? log[log.length - 1].atMove : 0;
        let i = moves.length;
        while (i > floor && !moves[i - 1].captured) i--;
        return moves.length - i;
    }

    /**
     * 电脑是否拒绝和棋。有真人在场的一方由真人决定；全是电脑的一方按子力：明显落后或久无进展才同意。
     * @param {(color:number) => boolean} isBot
     */
    function refusesDraw(gs, isBot) {
        const inPlay = [0, 1, 2, 3].filter(c => gs.hasKing(c));
        if (inPlay.every(isBot) || quietPlies(gs) >= STALE_PLIES) return false;
        const camps = [...new Set(inPlay.map(c => gs.teamKey(c)))].map(key => inPlay.filter(c => gs.teamKey(c) === key));   // 混战时每人自成一方
        const power = camps.map(camp => gs.board.flat().reduce((sum, p) =>
            sum + (p && p.type !== 'king' && camp.includes(p.player) ? VALUE[TYPES.indexOf(p.type)] : 0), 0));
        const total = power.reduce((a, b) => a + b);
        return camps.some((camp, i) => camp.every(isBot) && power[i] > (total - power[i]) / (camps.length - 1) - VALUE[2]);
    }

    return {
        LEVELS, DEFAULT_LEVEL, STALE_PLIES, moves, choose, quietPlies, refusesDraw,
        label: level => (Object.hasOwn(LEVELS, level) ? LEVELS[level].label : ''),
        /** 外来数据里的棋力：不认识的（更新的版本才有）按默认档 */
        level: level => (Object.hasOwn(LEVELS, level) ? level : DEFAULT_LEVEL),
        /** 只留下有效的 { 颜色: 棋力 } */
        seats: bots => Object.fromEntries(
            Object.entries(bots || {}).filter(([color, level]) => /^[0-3]$/.test(color) && Object.hasOwn(LEVELS, level)))
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Bot;
