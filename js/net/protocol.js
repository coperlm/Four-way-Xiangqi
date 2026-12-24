// 联机协议：消息结构校验、身份/密钥派生。网络上来的任何数据先过这里，不合格即丢弃。
//
// 消息（方向 → 内容）
//   roster  房主→全体/单人  房间名册（座位、设置、任期；接任时附带换房主凭证）
//   state   房主→全体/单人  完整局面快照（开局 / 加入 / 重同步）
//   update  房主→全体      单个对局动作（序号连续；客户端用同一套规则执行）
//   draw    房主→全体      求和：发起 / 作废
//   notice  房主→全体/单人  提示文字
//   kick    房主→单人
//   yield   房主→全体      让位给另一个房主
//   hello   玩家→房主      身份 token、昵称、接任承诺值
//   intent  玩家→房主      走子 / 悔棋 / 认输 / 求和 / 重同步请求
//   chat    任意→全体
//
// 身份：token 只定向发给房主；名册里只公开 seatKey(token)。
// 换房主：每个座位登记 commit = H(secret)；接任者/返场房主公开 secret 证明自己就是该座位。
const Protocol = (() => {
    const sha = typeof module !== 'undefined' && module.exports ? require('../utils/sha256.js') : sha256Hex;

    const MAX_PARTICIPANTS = 12;
    const MAX_NAME = 12;
    const MAX_CHAT = 100;
    const MAX_NOTICE = 120;
    const MAX_RECEIVE_BYTES = 512 * 1024;

    const obj = d => !!d && typeof d === 'object' && !Array.isArray(d);
    const uint = n => Number.isSafeInteger(n) && n >= 0;
    const color = c => Number.isInteger(c) && c >= 0 && c <= 3;
    const colors = a => Array.isArray(a) && a.length <= 4 && a.every(color) && new Set(a).size === a.length;
    const str = (s, max) => typeof s === 'string' && s.length <= max;
    const hex = (s, len) => typeof s === 'string' && s.length === len && /^[0-9a-f]+$/.test(s);
    const coord = a => Array.isArray(a) && a.length === 2 && a.every(n => Number.isInteger(n) && n >= 0 && n <= 9);

    const action = a => {
        if (!obj(a)) return false;
        switch (a.type) {
            case 'move': return coord(a.from) && coord(a.to);
            case 'undo': case 'skip': case 'draw': return true;
            case 'resign': return colors(a.colors) && (a.reason === 'resign' || a.reason === 'kicked');
            default: return false;
        }
    };
    const seat = s => obj(s) && hex(s.key, 24) && hex(s.commit, 64) && str(s.name, 64) && colors(s.colors)
        && typeof s.online === 'boolean' && (s.peerId === null || str(s.peerId, 64));
    const MAX_CLAIMS = 3;
    const MAX_BANNED = 64;
    const claim = c => c === null || (obj(c) && hex(c.key, 24) && Array.isArray(c.secrets)
        && c.secrets.length <= MAX_CLAIMS && c.secrets.every(s => str(s, 64)));

    const valid = {
        roster: d => obj(d) && uint(d.term) && hex(d.hostKey, 24) && claim(d.claim) && typeof d.started === 'boolean'
            && obj(d.settings) && Array.isArray(d.seats) && d.seats.length <= MAX_PARTICIPANTS && d.seats.every(seat)
            && typeof d.isolated === 'boolean' && typeof d.tentative === 'boolean'
            && Array.isArray(d.banned) && d.banned.length <= MAX_BANNED
            && d.banned.every(k => hex(k, 24)),
        state: d => obj(d) && uint(d.term) && uint(d.seq) && str(d.gameId, 32) && obj(d.game)
            && (d.startedAt === null || uint(d.startedAt)) && uint(d.elapsed),
        update: d => obj(d) && uint(d.term) && uint(d.seq) && str(d.gameId, 32) && action(d.action)
            && color(d.cp) && uint(d.turn) && uint(d.elapsed),
        draw: d => obj(d) && uint(d.id) && (d.type === 'void' || (d.type === 'offer' && str(d.name, 64) && hex(d.by, 24))),
        notice: d => obj(d) && str(d.text, MAX_NOTICE),
        kick: d => obj(d),
        yield: d => obj(d) && str(d.to, 64),
        hello: d => obj(d) && typeof d.token === 'string' && /^[\w-]{1,64}$/.test(d.token) && str(d.name, 64) && hex(d.commit, 64),
        intent: d => {
            if (!obj(d)) return false;
            switch (d.kind) {
                case 'move': return coord(d.from) && coord(d.to);
                case 'undo': case 'resign': case 'draw-offer': case 'resync': return true;
                case 'draw-answer': return uint(d.id) && typeof d.accept === 'boolean';
                default: return false;
            }
        },
        chat: d => obj(d) && str(d.text, MAX_CHAT * 2)
    };

    /** 去掉控制字符与双向覆盖字符，限长 */
    const clean = (s, max) => String(s == null ? '' : s)
        .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max);

    /** 密码学随机串（默认字符表去掉易混的 i l o 0 1） */
    const randomId = (length, alphabet = 'abcdefghjkmnpqrstuvwxyz23456789') => {
        const limit = 256 - (256 % alphabet.length);
        let out = '';
        while (out.length < length) {
            for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(length))) {
                if (byte < limit && out.length < length) out += alphabet[byte % alphabet.length];
            }
        }
        return out;
    };

    return {
        MAX_PARTICIPANTS, MAX_NAME, MAX_CHAT, MAX_NOTICE, MAX_RECEIVE_BYTES, MAX_CLAIMS, MAX_BANNED,
        valid, clean, randomId,
        seatKey: token => sha('seat|' + token).slice(0, 24),
        commitOf: secret => sha('succ|' + secret)
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Protocol;
