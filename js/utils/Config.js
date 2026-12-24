// 游戏配置文件
class Config {
    static BOARD_SIZE = 10;  // 10x10，河界为两格之间的视觉分隔线
    
    // 队伍配置（对角线队友）
    static TEAMS = {
        TEAM1: [0, 1], // 红方 + 蓝方
        TEAM2: [2, 3]  // 绿方 + 黑方
    };
    static TEAM_NAMES = { TEAM1: '红蓝队', TEAM2: '绿黑队' };
    
    // 行棋顺序（顺时针）：红 → 绿 → 蓝 → 黑
    static TURN_ORDER = [0, 2, 1, 3];

    // 对战模式
    static MODES = {
        TEAM: 'team', // 两两组队（红蓝 vs 绿黑）
        FFA: 'ffa'    // 四人混战（各自为战）
    };
    
    // 胜利条件
    static VICTORY = {
        ANY_KING: 'any_king', // 吃将任意一方即结束（默认）
        LAST_TEAM: 'last_team' // 仅剩一队/一人
    };
    
    // 默认房间规则
    static DEFAULT_RULES = { mode: 'team', victory: 'any_king', friendlyFire: false };
    
    // 回放签名用盐（写死在源码里：只防普通修改，不防专业攻击）
    static SIGN_SALT = 'chess4p::2026::lin';

    // 联机信令用的公共 nostr 中继（双方至少要有一个都连得上）。联机库自带的列表有近一半已停运或拒收，
    // 所以自选。公共中继会陆续失效：用 `npm run check:relays` 复查，替换时保留几个旧的，新旧页面才能互通。
    static RELAYS = [
        'wss://relay.agentry.com',
        'wss://relay.nostrmap.net',
        'wss://relay.piazza.today',
        'wss://relay.routstr.com',
        'wss://testr.nymble.world',
        'wss://nos.lol',
        'wss://nostr.sathoarder.com',
        'wss://nostrelay.circum.space',
        'wss://nostr.azzamo.net',
        'wss://relay.primal.net',
        'wss://relay.snort.social',
        'wss://yabu.me'
    ];

    // 联机 ICE：STUN = 发现本机公网地址、尝试打洞；TURN = 打洞失败时中继转发。
    // 同一 Wi-Fi 靠 host 候选即可连通；跨网络（尤其手机运营商 CGNAT / 对称 NAT）必须靠 STUN/TURN。
    // STUN 用公共的即可；国内地址更可靠（Google 的在国内常被干扰）。
    static ICE_STUN_SERVERS = [
        { urls: 'stun:stun.qq.com:3478' },
        { urls: 'stun:stun.miwifi.com:3478' },
        { urls: 'stun:stun.chat.bilibili.com:3478' },
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ];

    // TURN 中继：对称 NAT / 运营商 CGNAT 下唯一可靠的兜底。源码里不写凭据：部署时由 tools/inject-ice.js
    // 生成 js/net/turn.json（不入库），OnlineSession 每次进房前取最新的一份放到这里。详见 README。
    static turnServers = [];

    /**
     * 供 Trystero rtcConfig.iceServers 使用的完整 ICE 列表。
     * 中继只用 TCP / TLS 地址：浏览器会优先选 UDP 中继，而它跨境丢包可达三成，数据通道每次重传要等 1 秒以上，
     * 表现为连接超时、落子卡几秒。能直连时不经过中继，不受影响。只配了 UDP 地址时照用。
     */
    static iceServers() {
        const reliable = Config.turnServers
            .map(s => ({ ...s, urls: [].concat(s.urls).filter(u => !/^turn:/i.test(u) || /[?&]transport=tcp/i.test(u)) }))
            .filter(s => s.urls.length);
        const hasRelay = reliable.some(s => s.urls.some(u => /^turns?:/i.test(u)));
        return [...Config.ICE_STUN_SERVERS, ...(hasRelay ? reliable : Config.turnServers)];
    }

    /** 是否配置了 TURN（用于区分“无法直连”与“中继也不通”的提示文案）。 */
    static hasTurnServer() {
        return Config.turnServers.some(s => {
            const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
            return urls.some(u => /^turns?:/i.test(u || ''));
        });
    }
    
    // 玩家颜色（样式表里用 .p0 – .p3 和 data-player 区分）
    static PLAYER_COLORS = {
        0: { name: '红方' },
        1: { name: '蓝方' },
        2: { name: '绿方' },
        3: { name: '黑方' }
    };
    
    // 棋子类型
    static PIECE_TYPES = {
        KING: 'king',     // 帅/将
        ADVISOR: 'advisor', // 士/仕
        ELEPHANT: 'elephant', // 相/象
        HORSE: 'horse',   // 马
        ROOK: 'rook',     // 车
        CANNON: 'cannon', // 炮
        PAWN: 'pawn'      // 兵/卒
    };
    
    // 棋子中文名称（命名分两套，同队一致）
    // 帅/士/相/兵：红方(0) + 蓝方(1)；将/仕/象/卒：绿方(2) + 黑方(3)
    static PIECE_NAMES = {
        0: { // 红方
            king: '帅', advisor: '士', elephant: '相',
            horse: '马', rook: '车', cannon: '炮', pawn: '兵'
        },
        1: { // 蓝方
            king: '帅', advisor: '士', elephant: '相',
            horse: '马', rook: '车', cannon: '炮', pawn: '兵'
        },
        2: { // 绿方
            king: '将', advisor: '仕', elephant: '象',
            horse: '马', rook: '车', cannon: '炮', pawn: '卒'
        },
        3: { // 黑方
            king: '将', advisor: '仕', elephant: '象',
            horse: '马', rook: '车', cannon: '炮', pawn: '卒'
        }
    };
    
    // 可落子区域定义（10x10棋盘，坐标0-9）
    static PLAYABLE_AREAS = {
        0: { x: [0, 4], y: [5, 9] }, // 红方：左下
        1: { x: [5, 9], y: [0, 4] }, // 蓝方：右上
        2: { x: [5, 9], y: [5, 9] }, // 绿方：右下
        3: { x: [0, 4], y: [0, 4] }  // 黑方：左上
    };
    
    // 九宫格区域定义（10x10棋盘，坐标0-9）
    static PALACE_AREAS = {
        0: { x: [0, 2], y: [7, 9] },  // 红方九宫格
        1: { x: [7, 9], y: [0, 2] },  // 蓝方九宫格
        2: { x: [7, 9], y: [7, 9] },  // 绿方九宫格
        3: { x: [0, 2], y: [0, 2] }   // 黑方九宫格
    };
    
    // 兵/卒固定朝向：由初始格决定，指向最近的相邻敌人（4 兵 = 2 管一个邻敌 + 2 管另一个）
    // 未过河只能沿 facing 前进一格；过河后可前进 + 两侧垂直方向，永不后退
    static FACING_NAMES = { up: '朝上', down: '朝下', left: '朝左', right: '朝右' };

    // 初始棋子位置（基于旋转对称）
    static INITIAL_POSITIONS = {
        3: [ // 黑方 - 左上角（邻敌：红方↓、蓝方→）
            { type: 'king', x: 0, y: 0 },
            { type: 'advisor', x: 1, y: 1 },
            { type: 'elephant', x: 0, y: 2 },
            { type: 'rook', x: 1, y: 0 },
            { type: 'horse', x: 2, y: 2 },
            { type: 'cannon', x: 1, y: 2 },
            { type: 'pawn', x: 0, y: 3, facing: 'down' },
            { type: 'pawn', x: 2, y: 3, facing: 'down' },
            { type: 'pawn', x: 3, y: 0, facing: 'right' },
            { type: 'pawn', x: 3, y: 2, facing: 'right' }
        ],
        1: [ // 蓝方 - 右上角 (顺时针旋转90度)（邻敌：黑方←、绿方↓）
            { type: 'king', x: 9, y: 0 },
            { type: 'advisor', x: 8, y: 1 },
            { type: 'elephant', x: 7, y: 0 },
            { type: 'rook', x: 9, y: 1 },
            { type: 'horse', x: 7, y: 2 },
            { type: 'cannon', x: 7, y: 1 },
            { type: 'pawn', x: 6, y: 0, facing: 'left' },
            { type: 'pawn', x: 6, y: 2, facing: 'left' },
            { type: 'pawn', x: 9, y: 3, facing: 'down' },
            { type: 'pawn', x: 7, y: 3, facing: 'down' }
        ],
        2: [ // 绿方 - 右下角 (旋转180度)（邻敌：蓝方↑、红方←）
            { type: 'king', x: 9, y: 9 },
            { type: 'advisor', x: 8, y: 8 },
            { type: 'elephant', x: 9, y: 7 },
            { type: 'rook', x: 8, y: 9 },
            { type: 'horse', x: 7, y: 7 },
            { type: 'cannon', x: 8, y: 7 },
            { type: 'pawn', x: 9, y: 6, facing: 'up' },
            { type: 'pawn', x: 7, y: 6, facing: 'up' },
            { type: 'pawn', x: 6, y: 9, facing: 'left' },
            { type: 'pawn', x: 6, y: 7, facing: 'left' }
        ],
        0: [ // 红方 - 左下角 (逆时针旋转90度)（邻敌：黑方↑、绿方→）
            { type: 'king', x: 0, y: 9 },
            { type: 'advisor', x: 1, y: 8 },
            { type: 'elephant', x: 2, y: 9 },
            { type: 'rook', x: 0, y: 8 },
            { type: 'horse', x: 2, y: 7 },
            { type: 'cannon', x: 2, y: 8 },
            { type: 'pawn', x: 3, y: 9, facing: 'right' },
            { type: 'pawn', x: 3, y: 7, facing: 'right' },
            { type: 'pawn', x: 0, y: 6, facing: 'up' },
            { type: 'pawn', x: 2, y: 6, facing: 'up' }
        ]
    };
}

// 导出配置（如果在模块环境中）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = Config;
}
