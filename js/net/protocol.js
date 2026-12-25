// 联机协议：消息结构校验、身份/密钥派生。网络上来的任何数据先过这里，不合格即丢弃。
//
// 消息（方向 → 内容）
//   roster  房主→全体/单人  房间名册（座位、设置、任期；接任时附带换房主凭证）
//   state   房主→全体/单人  完整局面快照（开局 / 加入 / 重同步）
//   update  房主→全体      单个对局动作（序号连续；客户端用同一套规则执行）
//   draw    房主→全体      求和：发起 / 作废
//   notice  房主→全体/单人  提示文字
//   kick    房主→单人
//   yield   房主→全体      让位给另一个房主，或离开前指定谁接任
//   auth    任意→任意      连上时各自证明身份（公钥 + 签名）
//   hello   玩家→房主      昵称（入座请求）
//   intent  玩家→房主      走子 / 悔棋 / 认输 / 求和 / 重同步请求 / 离开
//           玩家→玩家      没有房主时互报进度（3.1 起；旧版页面会丢弃）
//   chat    任意→全体
//
// 身份：每个浏览器一对 schnorr 密钥，私钥从不上网。签名绑定房间号与收发双方的连接 ID，转发无效。
// 座位键 = H(公钥)；名册只有房主本人（名册里的 hostKey）发来的才算数。
const Protocol = (() => {
    const sha = typeof module !== 'undefined' && module.exports ? require('../utils/sha256.js') : sha256Hex;

    const MAX_PARTICIPANTS = 12;
    const MAX_NAME = 12;
    const MAX_CHAT = 100;
    const MAX_NOTICE = 120;
    const MAX_RECEIVE_BYTES = 4 * 1024 * 1024;   // 要装得下 GameState.load 允许的最长对局（10 万手约 3.2 MB）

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
            case 'undo': return a.plies === undefined || uint(a.plies);   // 一次退几手（2.5 及以前没有这一项）
            case 'skip': case 'draw': return true;
            case 'resign': return colors(a.colors) && (a.reason === 'resign' || a.reason === 'kicked');
            default: return false;
        }
    };
    const seat = s => obj(s) && hex(s.key, 24) && str(s.name, 64) && colors(s.colors)
        && typeof s.online === 'boolean' && (s.peerId === null || str(s.peerId, 64))
        && (s.bot === undefined || str(s.bot, 16))    // 电脑的棋力；真人没有这一项
        && (s.away === undefined || s.away === true); // 真人不在，电脑代下
    const MAX_BANNED = 64;
    const keys = a => Array.isArray(a) && a.length <= MAX_BANNED && a.every(k => hex(k, 24));

    const valid = {
        roster: d => obj(d) && uint(d.term) && hex(d.hostKey, 24) && uint(d.since) && typeof d.started === 'boolean'
            && obj(d.settings) && Array.isArray(d.seats) && d.seats.length <= MAX_PARTICIPANTS && d.seats.every(seat)
            && typeof d.isolated === 'boolean' && typeof d.tentative === 'boolean'
            // 3.1 起，两个房主碰面时比较用：局面进度、可以让位给谁
            && (d.seq === undefined || uint(d.seq)) && (d.rivals === undefined || keys(d.rivals)) && keys(d.banned),
        state: d => obj(d) && uint(d.term) && uint(d.seq) && str(d.gameId, 32) && obj(d.game)
            && (d.startedAt === null || uint(d.startedAt)) && uint(d.elapsed)
            && (d.played === undefined || uint(d.played)),   // 本局已下的毫秒数（3.0 起）：各端时钟不一定准，不能直接用房主的开始时刻
        update: d => obj(d) && uint(d.term) && uint(d.seq) && str(d.gameId, 32) && action(d.action)
            && color(d.cp) && uint(d.turn) && uint(d.elapsed),
        // undo：请求的是悔棋，不是和棋；只发给 hello 里声明过 undo 的页面
        draw: d => obj(d) && uint(d.id) && (d.undo === undefined || d.undo === true)
            && (d.type === 'void' || (d.type === 'offer' && str(d.name, 64) && hex(d.by, 24))),
        notice: d => obj(d) && str(d.text, MAX_NOTICE),
        kick: d => obj(d),
        yield: d => obj(d) && str(d.to, 64) && hex(d.key, 24)
            && (d.leaving === undefined || d.leaving === true),   // 房主离开前指定接任者
        auth: d => obj(d) && hex(d.pub, 64) && hex(d.sig, 128),
        // bots：这个页面支持电脑（2.6 起）；heir：能直接接过房主（2.7 起）；undo：能答复悔棋请求
        hello: d => obj(d) && str(d.name, 64) && [d.bots, d.heir, d.undo].every(v => v === undefined || v === true),
        intent: d => {
            if (!obj(d)) return false;
            switch (d.kind) {
                case 'move': return coord(d.from) && coord(d.to);
                case 'undo': case 'resign': case 'draw-offer': case 'resync': case 'leave': return true;
                case 'draw-answer': return uint(d.id) && typeof d.accept === 'boolean';
                case 'progress': return uint(d.seq) && (d.hosted === undefined || d.hosted === true);   // hosted：我还连着房主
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

    /** 新的身份私钥（32 字节十六进制） */
    const randomKey = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)),
        b => b.toString(16).padStart(2, '0')).join('');

    /** lib 是联机库导出的 { schnorr, hashes, etc }（首次联机时才加载） */
    const identity = ({ schnorr, hashes, etc }) => {
        const digest = data => etc.hexToBytes(sha(data));
        hashes.sha256 = digest;   // 同步签名/验签需要：消息处理必须保持收到的顺序
        return {
            publicKey: secret => etc.bytesToHex(schnorr.getPublicKey(etc.hexToBytes(secret))),
            sign: (secret, text) => etc.bytesToHex(schnorr.sign(digest(text), etc.hexToBytes(secret))),
            verify: (pub, text, sig) => {
                try { return schnorr.verify(etc.hexToBytes(sig), digest(text), etc.hexToBytes(pub)); } catch (e) { return false; }
            }
        };
    };

    return {
        MAX_PARTICIPANTS, MAX_NAME, MAX_CHAT, MAX_NOTICE, MAX_RECEIVE_BYTES, MAX_BANNED,
        valid, clean, randomId, randomKey, identity,
        isKey: s => hex(s, 64),
        seatKey: pub => sha('seat|' + pub).slice(0, 24)
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Protocol;
