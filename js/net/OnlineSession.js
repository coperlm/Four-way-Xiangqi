// 联机对局（Trystero 免服务器 P2P，房主权威 + 各端复核）。协议见 protocol.js，DOM 见 OnlineView.js。
// - 房主：裁决玩家请求，执行动作后广播同一个动作；序号不连续或结果不一致的一端请求快照
// - 玩家：只接受当前房主的权威消息，并用同一套规则复核每个动作
// - 房主刷新：凭本地记录回到原房间续局；房主失联超时由在座玩家按座位顺序接任
const Net = typeof module !== 'undefined' && module.exports
    ? { Protocol: require('./protocol.js'), View: require('./OnlineView.js') }
    : { Protocol, View: OnlineView };

const ONLINE_FAILOVER_MS = 20000;
const ONLINE_FAILOVER_STEP_MS = 5000;   // 首选接任者没动静时，下一位依次顶上
const OFFLINE_WAIT_MS = 90000;          // 轮到离线玩家后等这么久仍未重连，就由电脑代下
const HOST_WAIT_MS = 20000;             // 加入后这么久没收到房主名册才提示失败（联机库首次握手失败会自动重试，要容得下一次）
const RECORD_TTL_MS = 2 * 60 * 60 * 1000;          // 房间记录可续的时长
const FINISHED_RECORD_TTL_MS = 10 * 60 * 1000;     // 终局后只为“刚刷新/误关页面”保留房间
const TAKEOVER_CONFIRM_MS = 8000;       // 接任后这么久没有任何人认账：说明只是自己和房主断开了
const PREJOIN_TIMEOUT_MS = 3000;        // 进房前取服务器时间、中继凭据最多等这么久
const IDLE_DISCONNECT_MS = 10 * 60 * 1000;   // 终局后这么久没人操作就断开：中继流量主要花在保持连接上
const SUSPENDED_TEXT = `对局结束后 ${IDLE_DISCONNECT_MS / 60000} 分钟没有操作，已断开连接以节省流量。点「重新连接」回到房间。`;
const TRYSTERO_SRC = 'vendor/trystero.nostr.iife.js';
const TURN_SRC = 'js/net/turn.json';

class OnlineSession {
    constructor(gameEngine) {
        this.gameEngine = gameEngine;
        gameEngine.session = this;
        this.appId = 'chess-4people-v2';   // 协议不兼容时递增，避免新旧版本进到同一房间
        this.RECORD_KEY = 'chess_online_room';
        this.TOKEN_KEY = 'chess_online_token';
        this.view = new Net.View(this);
        this.settings = Object.assign({}, Config.DEFAULT_RULES);   // 下一局的规则
        this._fillLevel = Bot.DEFAULT_LEVEL;                        // 房主：补位电脑的棋力
        this.token = '';
        this.name = '';
        this.roomId = null;
        this._openSeq = 0;
        this._closing = new Map();   // roomId → 正在退出的旧连接
        this._clockOffset = null;    // 服务器时间 − 本机时间（毫秒）；null = 没取到
        this._resetRoomState();
    }

    _resetRoomState() {
        this.room = null;
        this.active = false;
        this.isHost = false;
        this.started = false;
        this.selfId = null;
        this.hostId = null;
        this.hostKey = null;
        this.key = null;              // 本端座位键
        this.pub = null;              // 本端身份公钥
        this.since = 0;               // 房主：本页面开始当房主的时刻（区分同一身份的新旧页面）
        this._id = null;              // 签名/验签（见 protocol.js）
        this._proven = new Map();     // 连接 ID → 该连接证明过的座位键
        this._authSent = new Set();   // 已向哪些连接出示过身份
        this._botAware = new Set();   // 房主：支持电脑的连接（2.5 及以前的页面接任房主后不会替电脑走棋）
        this._canInherit = new Set(); // 房主：能直接接过房主的连接（2.7 起）
        this._asksUndo = new Set();   // 房主：能答复悔棋请求的连接（旧版页面会把它当成求和）
        this._heir = null;            // 玩家：离开的房主指定的接任者
        this._stray = null;           // 玩家：最近一份没有采信的名册 [内容, 连接]
        this._pin = null;             // 玩家：首次认房主的依据 { hostKey, seatKeys }
        this._backup = null;          // 玩家：刷新前的名册和局面（见 _seatRecord）；收到房主的局面后作废
        this._heard = new Map();      // 玩家：没有房主时，各连接报来的进度（动作序号）；null = 他还连着房主
        this._met = new Set();        // 房主：进过房间的座位键
        this._loyal = new Set();      // 房主：认过我的座位键；和大家失联后清空。名单里的人不可能已经接任
        this._previousHostId = null;  // 接任者：原房主的连接 ID（直到对方认账）
        this._previousHostKey = null; // 接任者：原房主的座位键
        this.term = 0;                // 房主任期
        this.seq = 0;                 // 房主：已广播的动作序号；开新局、换房主都接着数，可用来比较谁的局面新
        this.gameId = null;
        this.myColors = [];
        // 房主维护：[{ key, id, name, colors, bot?, away? }]；bot 是电脑的棋力，电脑没有连接 ID；away = 真人不在，电脑代下
        this.participants = [];
        this.roster = null;           // 玩家侧：最近一次房主名册
        this.banned = new Set();
        this.offer = null;            // 房主：进行中的求和或悔棋请求 { id, by, yes:Set, message, at }
        this._offerSeq = 0;
        this._offlineWait = null;
        this._failoverTimer = null;
        this._takeoverTimer = null;
        this._rivalTimer = null;
        this._hostWaitTimer = null;
        this._hostGone = false;
        this._strayHost = false;      // 房主失联期间收到过认不出的房主名册
        this._isolated = false;       // 房主：刷新过或与全体在座玩家失联过，可能已被别人接任
        this._seqAlone = 0;           // 房主：和大家失联那一刻的动作序号
        this._reconnectedAt = null;   // 房主：失联后第一位在座玩家回来的时刻
        this._followed = false;       // 本任期是否有玩家认账
        this._tentative = false;      // 刚接任、还没有任何在座玩家认账
        this._greeted = null;
        this._lastSeq = 0;
        this._boardSeq = 0;           // 玩家：手上这盘棋走到的动作序号；换房主时不清零
        this._latest = null;          // 玩家：最近收到的动作 { term, gameId, seq }（不论是否已执行）
        this._resyncPending = false;
        this._joinIssue = null;       // null | 'no-host' | 'connect-failed' | 'host-mismatch'
        this._joinFailed = false;     // 找到过对方但没连上（联机库会自动重试）
        this.suspended = null;        // 因久无操作而断开时的房间记录，凭它连回
    }

    /** 在房间里（含因久无操作而暂时断开） */
    get inRoom() { return this.active || !!this.suspended; }

    init() {
        this.view.init();
        if (window.addEventListener) window.addEventListener('pagehide', () => this._saveRecord());
    }

    // ================= 设置 / 记录 =================
    _readSettingsFromUI() { this.view.readSettings(this.settings); }
    _syncSettingsUI() { this.view.syncSettings(); }

    /** 下一局沿用某一局的规则。混战的胜利条件是固定值，不能带进组队设置 */
    adoptRules(rules) {
        this.settings = Object.assign({}, rules, rules.mode === Config.MODES.FFA && { victory: Config.DEFAULT_RULES.victory });
        this._syncSettingsUI();
    }

    onSettingsChanged() {
        if (this.active && !this.isHost) return;
        this._readSettingsFromUI();
        if (this.active) this._sendRoster();
        this.view.render();
        if (this.active && this.started) Utils.showMessage('设置更改将在下一局生效', 'info');
    }

    rename(value) {
        this.name = Net.Protocol.clean(value, Net.Protocol.MAX_NAME) || this.name;
        if (!this.active) return;
        if (this.isHost) {
            const me = this._byKey(this.key);
            if (me) me.name = this.name;
            this._sendRoster();
            this.view.render();
            this._saveRecord();
        } else this._sendHello();
    }

    /** 身份私钥（每个浏览器一个） */
    _loadToken() {
        try {
            let t = localStorage.getItem(this.TOKEN_KEY);
            if (!t || !Net.Protocol.isKey(t)) { t = Net.Protocol.randomKey(); localStorage.setItem(this.TOKEN_KEY, t); }
            return t;
        } catch (e) { return Net.Protocol.randomKey(); }
    }

    _saveRecord() {
        if (!this.active || this._tentative) return;   // 未被认账的接任不落盘：刷新后仍以玩家身份回来
        if (!this.isHost && !this.roster) {
            // 还没见到房主：别用空白状态覆盖同一房间的玩家记录（会把“已终局”抹掉）
            const old = this._loadRecord();
            if (old && old.roomId === this.roomId && !old.isHost) {
                // 只补记链接指定的房主：地址栏参数随后会被去掉
                if (this._pin) this._writeRecord(Object.assign(old, { pin: this._pin }));
                return;
            }
        }
        this._writeRecord(this._makeRecord());
    }

    _makeRecord() {
        const gs = this.gameEngine.gameState;
        const record = {
            roomId: this.roomId, isHost: this.isHost, name: this.name,
            settings: this.settings, savedAt: Date.now(),
            finished: this.started && gs.gamePhase === 'finished'
        };
        if (!this.isHost) Object.assign(record, this._seatRecord());
        else {
            Object.assign(record, {
                previousHostId: this._previousHostId, previousHostKey: this._previousHostKey,
                term: this.term, seq: this.seq, alone: this._sharedSeq(), gameId: this.gameId, started: this.started,
                banned: [...this.banned], met: [...this._met].slice(-Net.Protocol.MAX_BANNED),
                seats: this.participants.map(p => ({ key: p.key, name: p.name, colors: p.colors, bot: p.bot, away: p.away })),
                game: this.started ? gs.serialize() : null,
                played: this.gameEngine.playedMs(),
                elapsed: this.gameEngine.turnElapsed()
            });
        }
        return record;
    }

    /** 玩家重新进房的凭据。带上名册和局面：房主没回来、在座的人又都刷新过时，凭它接任 */
    _seatRecord() {
        const ge = this.gameEngine, pin = this._currentPin();
        if (this._legacyHost()) return { pin };   // 他每局从头计数，比不出谁的局面新
        // 还没收到局面：留着刷新前的那一份
        if (!this.roster || (this.started && ge.gameState.gamePhase === 'ready')) return Object.assign({}, this._backup, { pin });
        return {
            pin, roster: this.roster, seq: this.isHost ? this.seq : this._boardSeq, gameId: this.gameId,
            game: this.started ? ge.gameState.serialize() : null, played: ge.playedMs(), elapsed: ge.turnElapsed()
        };
    }

    _writeRecord(record) {
        try { localStorage.setItem(this.RECORD_KEY, JSON.stringify(record)); } catch (e) { /* 存储不可用 */ }
    }

    _clearRecord() {
        try { localStorage.removeItem(this.RECORD_KEY); } catch (e) { /* ignore */ }
    }

    _loadRecord() {
        try { return JSON.parse(localStorage.getItem(this.RECORD_KEY) || 'null'); } catch (e) { return null; }
    }

    // ================= 进出房间 =================
    _validCode(c) { return /^[a-z0-9]{3,8}$/i.test(c || ''); }

    _urlParam(name) {
        try { return new URLSearchParams(location.search).get(name); } catch (e) { return null; }
    }

    _urlRoom() {
        const room = this._urlParam('room');
        return room && this._validCode(room) ? room.toLowerCase() : null;
    }

    /** 邀请链接里带的房主座位键：只认这位房主 */
    _linkPin() {
        const hostKey = this._urlParam('h');
        return /^[0-9a-f]{24}$/.test(hostKey || '') ? { hostKey, seatKeys: [] } : null;
    }

    /** 进房后把邀请参数从地址栏拿掉，否则以后刷新会被旧链接带回去 */
    _dropInviteFromUrl() {
        if (this._urlRoom()) history.replaceState(null, '', location.pathname);
    }

    /** 邀请链接的查询串 */
    inviteQuery() {
        const hostKey = this.isHost ? this.key : this.hostKey;
        return `?room=${this.roomId}${hostKey ? `&h=${hostKey}` : ''}`;
    }

    _currentPin() {
        if (!this.roster) return this._pin;
        const { hostKey, seats } = this.roster;
        return { hostKey, seatKeys: seats.filter(s => s.colors.length || !this.roster.started).map(s => s.key) };   // 开局前大家都还没有颜色
    }

    /** 尚未认定房主时：链接/上次记录指定的房主，或那一局的在座玩家（可能已接任） */
    _trustsFirst(d) {
        const pin = this._pin;
        return !pin || d.hostKey === pin.hostKey || pin.seatKeys.includes(d.hostKey);
    }

    /** 页面加载时：有近期的房间记录则续上。邀请链接指向别的房间时以链接为准。 */
    resumeIfAny() {
        const rec = this._loadRecord();
        if (!rec || !this._validCode(rec.roomId)) return false;
        const ttl = rec.finished ? FINISHED_RECORD_TTL_MS : RECORD_TTL_MS;
        if (Date.now() - (rec.savedAt || 0) > ttl) { this._clearRecord(); return false; }
        const invited = this._urlRoom();
        if (invited && invited !== rec.roomId) return false;
        this.settings = Object.assign({}, Config.DEFAULT_RULES, rec.settings || {});
        const linked = !rec.isHost && this._linkPin();
        // 刚点开的链接指定的房主优先，上次记录里认识的人仍然可信
        if (linked) rec.pin = { hostKey: linked.hostKey, seatKeys: rec.pin ? [rec.pin.hostKey, ...rec.pin.seatKeys] : [] };
        this._open(rec.roomId, !!rec.isHost, rec);
        return true;
    }

    autoJoinFromUrl() {
        const room = this._urlRoom();
        if (!room) return false;
        this._open(room, false, { pin: this._linkPin() });
        return true;
    }

    create() {
        this._open(Net.Protocol.randomId(8), true);
    }

    join(value) {
        const code = String(value || '').trim().toLowerCase();
        if (!this._validCode(code)) {
            this.view.setStatus('房间号无效：应为 3–8 位字母或数字', 'error');
            return;
        }
        if (this.active && this.roomId === code) return;
        this._open(code, false);
    }

    retryConnect() {
        const record = this.suspended;
        if (record) this._open(record.roomId, record.isHost, record);
        else if (this.active && !this.isHost) {
            if (this._joinIssue === 'host-mismatch') this._open(this.roomId, false);   // 等同于手动输入房间号
            else this._rejoin();
        }
    }

    // ================= 终局后久无操作：断开 =================
    /** 只在终局后计时；名册变动不算操作，否则各端会轮流把计时拖长 */
    _watchIdle() {
        const finished = this.started && this.gameEngine.gameState.gamePhase === 'finished';
        if (finished === !!this._idleTimer) return;
        clearTimeout(this._idleTimer);
        this._idleTimer = finished ? setTimeout(() => this._suspend(), IDLE_DISCONNECT_MS) : null;
    }

    /** 有人操作（点击、按键、聊天）：重新计时 */
    touch() {
        if (!this._idleTimer) return;
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
        this._watchIdle();
    }

    /** 断开连接，但保留座位、房间记录和画面上的终局局面 */
    _suspend() {
        const record = this._makeRecord();
        this._writeRecord(record);
        this._close(this._teardown(), record.roomId);
        this.suspended = record;
        this._refresh();
        this.view.setStatus(SUSPENDED_TEXT);
    }

    /** 以玩家身份重新进当前房间，沿用对房主的认定。keep：带上名册和局面，还能再接任 */
    _rejoin(keep = true) {
        this._open(this.roomId, false, keep ? this._seatRecord() : { pin: this._currentPin() });
    }

    /** 联机库首次使用时才加载（本地对局不用下载它） */
    _loadTrystero() {
        if (!this._trysteroLoading) {
            this._trysteroLoading = new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = TRYSTERO_SRC;
                script.onload = resolve;
                script.onerror = () => { this._trysteroLoading = null; script.remove(); reject(new Error('load failed')); };
                document.head.appendChild(script);
            });
        }
        return this._trysteroLoading;
    }

    /**
     * 信令中继按事件时间戳收发，设备时间差一分钟以上就互相找不到：
     * 每次进房前按网站服务器的时间校正（HEAD 请求不经过 Service Worker）。
     */
    async _syncClock() {
        this._clockOffset = null;   // 设备时间可能刚被改过，旧的偏移不能沿用
        try {
            const sent = Date.now();
            const res = await fetch('./package.json', {
                method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(PREJOIN_TIMEOUT_MS)
            });
            const server = Date.parse(res.headers.get('date'));
            if (server) this._clockOffset = server + 500 - (sent + Date.now()) / 2;   // Date 头只精确到秒
        } catch (e) { /* 取不到就按本机时间，找不到房主时再提示检查 */ }
    }

    /** 中继凭据可能更换，每次进房前都取最新的；取不到就沿用上一份 */
    async _loadTurn() {
        try {
            const res = await fetch(TURN_SRC, { cache: 'no-cache', signal: AbortSignal.timeout(PREJOIN_TIMEOUT_MS) });
            const servers = await res.json();
            if (Array.isArray(servers)) Config.turnServers = servers;
        } catch (e) { /* 没有中继时仍可尝试直连 */ }
    }

    _open(roomId, isHost, record) {
        const attempt = ++this._openSeq;
        if (globalThis.isSecureContext === false) {
            this.view.setStatus('联机需要安全连接：请用 HTTPS 或 localhost 打开（局域网 http:// 地址不支持）', 'error');
            Utils.showMessage('当前地址不是 HTTPS，无法联机', 'error');
            return;
        }
        const previous = this.roomId;
        const old = this._teardown();
        if (old) {
            this._close(old, previous);
            this.gameEngine.resetToReady();   // 重连期间不能把联机局面当本地对局继续走
        }

        const connect = () => { if (attempt === this._openSeq) this._connect(roomId, isHost, record); };
        const waits = [];
        const loaded = typeof Trystero !== 'undefined';
        if (!loaded) waits.push(this._loadTrystero());
        if (!loaded || Trystero.setClockOffset) waits.push(this._syncClock(), this._loadTurn());
        // 同一房间号须等旧连接退完：库会把尚未退出的旧 room 原样交回
        if (this._closing.has(roomId)) waits.push(this._closing.get(roomId));
        if (!waits.length) { connect(); return; }
        this.view.setStatus('正在连接…');
        Promise.all(waits).then(connect, () => this.view.setStatus('联机组件加载失败，请检查网络后重试', 'error'));
    }

    _close(room, roomId) {
        const done = Promise.resolve(room.leave()).catch(() => {});
        this._closing.set(roomId, done);
        done.then(() => { if (this._closing.get(roomId) === done) this._closing.delete(roomId); });
        return done;
    }

    _connect(roomId, isHost, record) {
        const P = Net.Protocol;
        const ge = this.gameEngine;
        this.roomId = roomId;
        this.token = this.token || this._loadToken();
        this.name = P.clean(this.view.typedName(), P.MAX_NAME) || P.clean(record && record.name, P.MAX_NAME)
            || this.name || P.randomId(6);

        try {
            if (Trystero.setClockOffset) Trystero.setClockOffset(this._clockOffset || 0);
            const cfg = {
                appId: this.appId, password: roomId, maxReceiveBytes: P.MAX_RECEIVE_BYTES,
                relayConfig: { urls: Config.RELAYS }
            };
            // 显式给出 STUN（+ 可选 TURN），否则跨网络（CGNAT/对称 NAT）常打不通
            const ice = Config.iceServers();
            if (ice.length) cfg.rtcConfig = { iceServers: ice };
            // 已离开的房间也可能迟到地报错，不能算到当前房间头上
            const room = Trystero.joinRoom(cfg, roomId, { onJoinError: info => { if (this.room === room) this._onJoinError(info); } });
            this.room = room;
        } catch (e) {
            this.room = null;
            this.view.setStatus('加入房间失败: ' + (e && e.message), 'error');
            return;
        }
        this.active = true;
        this.isHost = isHost;
        this.selfId = this.room.selfId || Trystero.selfId;
        this._id = P.identity(Trystero);
        this.pub = this._id.publicKey(this.token);
        this.key = P.seatKey(this.pub);
        this._pin = (!isHost && record && record.pin) || null;
        if (!isHost && record && record.roster) {
            const { roster, seq, gameId, game, played, elapsed } = record;
            this._backup = { roster, seq, gameId, game, played, elapsed };
        }
        this._bindRoom();
        ge.resetToReady();   // 离开本地局面（本地存档保留在存储里）
        this.view.clearChat();

        if (isHost) this._initHost(record);
        else {
            this.view.setStatus(`正在加入房间「${roomId}」…`, 'ok');
            this._startHostWait();
        }
        this._saveRecord();
        this._dropInviteFromUrl();
        this._refresh();
        const ui = window.gameInterface;
        if (ui) {
            ui.configured = true;
            ui._setSetupMode('online');
            // 续上进行中的对局时直接看棋盘
            if (isHost && record && this.started) ui.closeSetup();
            else ui.openSetup();
        }
    }

    _initHost(record) {
        const P = Net.Protocol;
        this.hostId = this.selfId;
        this.hostKey = this.key;
        this.term = 1;
        this.since = Date.now();
        const me = { key: this.key, id: this.selfId, name: this.name, colors: [] };
        this.participants = [me];
        if (!record) {
            this._readSettingsFromUI();
            this.view.setStatus(`已创建房间「${this.roomId}」。把邀请链接发给朋友即可加入。`, 'ok');
            return;
        }
        // 返场房主：身份密钥没变，仍在房间里的玩家凭签名认回自己
        this.term = record.term || 1;
        this.seq = record.seq || 0;
        this._tentative = false;
        this._previousHostId = record.previousHostId || null;
        this._previousHostKey = record.previousHostKey || null;
        this.banned = new Set(record.banned || []);
        this._met = new Set(record.met || (record.seats || []).map(s => s.key));
        // 保持原来的座位顺序：下一局的颜色按它分
        this.participants = (record.seats || []).map(seat => (seat.key === this.key ? Object.assign(me, { colors: seat.colors || [] })
            : { key: seat.key, id: null, name: seat.name, colors: seat.colors || [], bot: seat.bot && Bot.level(seat.bot), away: seat.away }));
        if (!this.participants.includes(me)) this.participants.unshift(me);
        if (record.started && record.game) {
            try {
                const { savedAt, startedAt, played = startedAt ? savedAt - startedAt : 0 } = record;   // 2.8 及以前存的是开始时刻
                this.gameEngine.loadState(record.game, Date.now() - played, record.elapsed);
                this.started = true;
                this.gameId = record.gameId;
                this.myColors = me.colors.slice();
            } catch (e) { console.error('[online] 恢复房间局面失败', e); }
        }
        // 还没开局：留着各人的位置等他们回来，到开局时仍没回来的不上场
        if (!this.started) for (const p of this.participants) p.colors = [];
        this._isolated = true;   // 离开期间可能已有人接任
        this._seqAlone = record.alone ?? this.seq;
        this.view.setStatus(`已恢复房间「${this.roomId}」，等待玩家重连…`, 'ok');
        this._checkOfflineTurn(true);   // 正轮到的玩家若不回来，照常由电脑代下
    }

    _bindRoom() {
        const room = this.room;
        const bind = (name, handler) => {
            const action = room.makeAction(name);
            action.onMessage = (data, ctx) => {
                // 旧房间的迟到消息、结构不合格的消息一律丢弃
                if (this.room === room && Net.Protocol.valid[name](data)) handler.call(this, data, ctx.peerId);
            };
            return {
                // 对端掉线会让发送中途失败：靠重连后的快照补齐，不当作页面错误
                send: (data, options) => {
                    const sent = action.send(data, options);
                    if (sent && sent.catch) sent.catch(e => console.warn(`[online] 发送 ${name} 失败`, e));
                }
            };
        };
        /** 只接受当前房主发来的消息（连接 ID 由对端自报，还要核对它证明过的身份） */
        const fromHost = handler => function (data, peerId) {
            if (!this.isHost && peerId === this.hostId && this._proven.get(peerId) === this.hostKey) handler.call(this, data);
        };
        this.actRoster = bind('roster', this._onRoster);
        this.actState = bind('state', fromHost(this._onState));
        this.actUpdate = bind('update', fromHost(this._onUpdate));
        this.actDraw = bind('draw', fromHost(this._onDraw));
        this.actNotice = bind('notice', fromHost(d => this.view.notify(Net.Protocol.clean(d.text, Net.Protocol.MAX_NOTICE))));
        this.actKick = bind('kick', fromHost(this._onKick));
        this.actYield = bind('yield', fromHost(this._onYield));
        this.actAuth = bind('auth', this._onAuth);
        this.actHello = bind('hello', this._onHello);
        this.actIntent = bind('intent', this._onIntent);
        this.actChat = bind('chat', this._onChat);
        room.onPeerJoin = id => { if (this.room === room) this._onPeerJoin(id); };
        room.onPeerLeave = id => { if (this.room === room) this._onPeerLeave(id); };
    }

    /** 同步清空会话状态并返回原 room（供异步关闭） */
    /** 放弃尚在加载组件中的进房请求 */
    cancelPending() { this._openSeq++; }

    _teardown() {
        const room = this.room;
        clearTimeout(this._takeoverTimer);
        clearTimeout(this._rivalTimer);
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
        this._clearFailoverTimer();
        this._clearOfflineTimer();
        this._clearHostWait();
        this.view.closeDrawPrompt();
        this._resetRoomState();
        return room;
    }

    // ================= 身份 =================
    /** 该连接的 DTLS 证书指纹 [本端, 对端]：签名绑定它，换一条连接重放即失效 */
    _fingerprints(peerId) {
        const pc = this.room.getPeers()[peerId];
        const of = d => (d && /a=fingerprint:(\S+ \S+)/.exec(d.sdp) || [])[1] || '';
        return [of(pc.localDescription), of(pc.remoteDescription)];
    }

    _authText(from, to, fromPrint, toPrint) { return `id|${this.roomId}|${from}|${to}|${fromPrint}|${toPrint}`; }

    /** 向对端出示身份（每条连接一次，须先于发给它的名册/入座请求） */
    _authTo(peerId) {
        if (this._authSent.has(peerId) || !this._connectedPeers().has(peerId)) return;
        this._authSent.add(peerId);
        const [mine, theirs] = this._fingerprints(peerId);
        const sig = this._id.sign(this.token, this._authText(this.selfId, peerId, mine, theirs));
        this.actAuth.send({ pub: this.pub, sig }, { target: peerId });
    }

    _onAuth(d, peerId) {
        if (this._proven.has(peerId) || !this._connectedPeers().has(peerId)) return;   // 一条连接只认一个身份
        const [mine, theirs] = this._fingerprints(peerId);
        if (this._id.verify(d.pub, this._authText(peerId, this.selfId, theirs, mine), d.sig)) {
            this._proven.set(peerId, Net.Protocol.seatKey(d.pub));
        }
    }

    /** 身份只对一条连接有效 */
    _forgetPeer(peerId) {
        this._proven.delete(peerId);
        this._authSent.delete(peerId);
        this._botAware.delete(peerId);
        this._canInherit.delete(peerId);
        this._asksUndo.delete(peerId);
        this._heard.delete(peerId);
    }

    _connectedKeys() {
        return new Set([...this._connectedPeers()].map(id => this._proven.get(id)).filter(Boolean));
    }

    async leave() {
        if (this.active) this._farewell();
        const closed = this._exit();
        this._clearRecord();
        await closed;
    }

    /** 房主离开时由谁接任：优先还在下的人，其次是已出局的，最后才是观战的 */
    heir() {
        const rank = p => (!p.colors.length ? 0 : this._eliminated(p.colors) ? 1 : 2);
        return this.participants.filter(p => p.key !== this.key && this._canInherit.has(p.id)).sort((a, b) => rank(b) - rank(a))[0] || null;
    }

    /** 主动离开前交代一声：玩家请房主安排电脑代下，房主指定谁接任 */
    _farewell() {
        if (!this.isHost) {
            if (this.roster) this.actIntent.send({ kind: 'leave' }, { target: this.hostId });
            return;
        }
        const heir = this.heir();
        if (!heir) return;
        const me = this._byKey(this.key);
        this._voidDraw();
        if (this.inProgress() && me.colors.length && !this._eliminated(me.colors)) this._standIn(me);
        else if (!this.started || !me.colors.length) this.participants = this.participants.filter(p => p !== me);
        this._sendRoster();
        this.actYield.send({ to: heir.id, key: heir.key, leaving: true });
    }

    /** 真人不在：座位交给电脑代下，本人回来时归还 */
    _standIn(p) {
        p.bot = this.fillLevel();
        p.away = true;
        p.id = null;
    }

    /** 退出当前房间并复位界面；房间记录的去留由调用方决定 */
    _exit() {
        this._openSeq++;
        const roomId = this.roomId;
        const room = this._teardown();
        const closed = room ? this._close(room, roomId) : null;
        this._dropInviteFromUrl();
        this.gameEngine.resetToReady();
        this.view.clearChat();
        this.view.render();
        this.view.setStatus('未联机');
        if (window.gameInterface) window.gameInterface.updateOnlinePanel();
        return closed;
    }

    // ================= 查询 =================
    _byKey(key) { return this.participants.find(p => p.key === key); }
    _byPeer(peerId) { return this.participants.find(p => p.id === peerId); }

    _connectedPeers() {
        const peers = this.room && this.room.getPeers ? this.room.getPeers() : {};
        return new Set(Object.keys(peers || {}));
    }

    /** 能不能走棋：自己、连着的玩家、电脑 */
    _present(p) { return p.key === this.key || !!p.id || !!p.bot; }

    _seats() {
        return this.participants.map(p => ({
            key: p.key, name: p.name, colors: p.colors.slice(),
            peerId: p.id, online: this._present(p), bot: p.bot, away: p.away
        }));
    }

    /** 下一局上场的人（按座位顺序）。真人优先：超过 4 人先减电脑；代下的电脑只管到这一局结束 */
    _lineup(seats = this.participants) {
        const present = seats.filter(p => !p.away && (p.online ?? this._present(p)));
        let vacant = 4 - present.filter(p => !p.bot).length;
        return present.filter(p => !p.bot || vacant-- > 0);
    }

    /** 房主与玩家同一形状的座位列表 */
    seatList() {
        if (this.isHost) return this._seats();
        return this.roster ? this.roster.seats : [];
    }

    activePlayerCount() {
        return this.seatList().filter(s => s.colors.length).length;
    }

    isColorOffline(color) {
        const seat = this.active && this.seatList().find(s => s.colors.includes(color));
        return !!seat && !seat.online;
    }

    inProgress() {
        return this.active && this.started && this.gameEngine.gameState.gamePhase === 'playing';
    }

    _minPlayers() { return this.settings.mode === Config.MODES.FFA ? 3 : 2; }

    canStart() {
        return this.active && this.isHost && !this._tentative && !this.inProgress()
            && this._lineup().length + this.absentees().length >= this._minPlayers();   // 人不够时可以让电脑代下不在的人
    }

    /** 空位原来的主人：上一局在座（或开局前就在房间里）、现在不在的真人 */
    absentees() {
        const lineup = this._lineup();
        return this.participants.filter(p => !lineup.includes(p) && (!p.bot || p.away) && !p.id && (p.colors.length || !this.started))
            .slice(0, Math.max(0, 4 - lineup.length));
    }

    _eliminated(colors) {
        const out = this.gameEngine.gameState.eliminationOrder;
        return !!colors.length && colors.every(c => out.includes(c));
    }

    // ================= 状态文案 =================
    _rulesSummary() {
        const s = this.settings;
        const ffa = s.mode === Config.MODES.FFA;
        const victory = ffa ? '仅剩一人' : (s.victory === Config.VICTORY.LAST_TEAM ? '仅剩一队' : '吃将即结束');
        return `${ffa ? '混战' : '两两组队'}·${victory}${!ffa && s.friendlyFire ? '·友伤开' : ''}`;
    }

    /** 第一局开始前，按目前的座位顺序各人会分到的颜色（与 seatList 一一对应） */
    plannedColors() {
        const seats = this.seatList(), lineup = this._lineup(seats);
        const groups = this.started || lineup.length < this._minPlayers() ? [] : this._groupsFor(lineup.length);
        return seats.map(s => groups[lineup.indexOf(s)] || []);
    }

    _groupsFor(n) {
        if (this.settings.mode === Config.MODES.FFA || n >= 3) return [[0], [1], [2], [3]].slice(0, Math.min(n, 4));
        if (n === 2) return [[0, 1], [2, 3]];
        return [[0, 1, 2, 3]];
    }

    _seatPreview(n) {
        const short = ['红', '蓝', '绿', '黑'];
        const count = Math.min(n, 4);
        if (this.settings.mode === Config.MODES.FFA) {
            if (!count) return '等待玩家';
            const removed = count < 4 ? `（${short.slice(count).join('/')} 移除）` : '';
            return `各控一色：${short.slice(0, count).join('/')}${removed}`;
        }
        if (count <= 1) return '等待玩家';
        if (count === 2) return '各控一队：红蓝 ｜ 绿黑';
        if (count === 3) return '红蓝(2人) vs 绿(1人)（黑移除）';
        return '各控一色：红蓝 vs 绿黑（2v2）';
    }

    _countState() {
        if (this.active && !this.isHost && !this.roster) return '正在连接房主…';
        if (this.started) return this.gameEngine.gameState.gamePhase === 'finished' ? '对局已结束' : '对局进行中';
        const n = this._lineup(this.seatList()).length;
        const min = this._minPlayers();
        if (n > 4) return `已满（4 人），多出的 ${n - 4} 人将观战`;
        if (n < min) return `还差 ${min - n} 人可开始`;
        return '人数已满足，可开始';
    }

    lobbyHint() {
        if (!this.active) return { text: this.suspended ? SUSPENDED_TEXT : '' };
        if (!this.isHost && !this.roster) {
            if (!this._joinIssue) return { text: `${this._joinFailed ? '连接不顺，正在自动重试…' : '正在连接房主…'}（房间号 ${this.roomId}）` };
            if (this._joinIssue === 'host-mismatch' || this._waitsForHeir()) return { text: this._joinIssueText(), error: true };
            const what = this._joinIssue === 'no-host' ? '未找到房主' : '无法连接到房主';
            return { text: `${what}（房间号 ${this.roomId}）· 可点「重试连接」，或确认房间号与网络${this._clockHint()}`, error: true };
        }
        if (this._hostGone) {
            const wait = this._canTakeOver() && !this._standing().alone ? `，${ONLINE_FAILOVER_MS / 1000} 秒左右没回来就由另一位玩家接任` : '';
            return { text: `房主掉线了，正在等他回来${wait}。`, error: true };
        }
        const lineup = this._lineup(this.seatList()), n = lineup.length, bots = lineup.filter(s => s.bot).length;
        return { text: `当前 ${n - bots} 人${bots ? `、${bots} 个电脑` : ''} · ${this._seatPreview(n)} · ${this._countState()}` };
    }

    _refreshStatus() {
        if (!this.active) return;
        this._watchIdle();   // 局面每次变化都会走到这里
        const issue = this._joinIssueText();
        if (issue && !this.started) { this.view.setStatus(issue, 'error'); return; }
        const gs = this.gameEngine.gameState;
        const role = !this.started ? '待分配'
            : (this.myColors.length ? this.myColors.map(c => Config.PLAYER_COLORS[c].name).join('、') : '观战');
        let turn = this.started ? '' : (!this.isHost && !this.roster ? '正在寻找房主…' : '等待房主开始');
        if (this.started) {
            if (gs.gamePhase === 'finished') turn = this.isHost ? '对局结束 · 可点「房间」重开' : '对局结束 · 等待房主重开';
            else turn = `轮到 ${Config.PLAYER_COLORS[gs.currentPlayer].name}${this.myColors.includes(gs.currentPlayer) ? '（你）' : ''}`;
        }
        this.view.setStatus(`房间 ${this.roomId} · ${this._rulesSummary()} · ${this._countState()}\n你的角色：${role} · ${turn}`, 'ok');
    }

    /** 名册/局面变化后的统一界面刷新 */
    _refresh() {
        this.view.render();
        this._refreshStatus();
        const ge = this.gameEngine;
        ge.boardRenderer.renderPieces();
        ge.updateUI();
        if (window.gameInterface) window.gameInterface.updateOnlinePanel();
    }

    // ================= 连接事件 =================
    _onPeerJoin(peerId) {
        this._forgetPeer(peerId);
        this._authTo(peerId);
        // 房主主动发名册；对方据此认定房主后再请求入座
        if (this.isHost) this._sendRoster(peerId);
        else if (peerId === this.hostId) this._sendHello();   // 与房主的链路（重新）建立
        else if (this._hostGone || (!this.roster && this._backup)) this._tellProgress(peerId);
    }

    /** 玩家：没有房主时互相报进度，局面最新的优先接任；还连着房主的如实回答 */
    _tellProgress(target, hosted) {
        this.actIntent.send({ kind: 'progress', seq: this._progress(), hosted }, target ? { target } : undefined);
    }

    _onProgress(d, peerId) {
        this._heard.set(peerId, d.hosted ? null : d.seq);
        if (this.isHost) return;
        if (this.roster && !this._hostGone) { if (!d.hosted) this._tellProgress(peerId, true); return; }
        this._refreshStatus();
        this.view.render();
    }

    /** 现在（或失联前）的房主是 3.0 及以前的页面 */
    _legacyHost() { return !!this.roster && this.roster.seq === undefined; }

    _progress() { return !this.roster ? (this._backup ? this._backup.seq : 0) : this._legacyHost() ? 0 : this._boardSeq; }

    _onPeerLeave(peerId) {
        this._forgetPeer(peerId);
        if (this.isHost) {
            const p = this._byPeer(peerId);
            if (!p) {
                for (const other of this.participants) if (other.pending === peerId) other.pending = null;
                return;
            }
            // 同身份的另一个页面在排队：由它接管座位
            p.id = p.pending || null;
            p.pending = null;
            // 在座的对手全断开了，他们之间可能已有人接任；还连着的观战者不能证明我没掉线
            const counts = x => !this.started || x.colors.length;
            if (counts(p) && !this.participants.some(x => x.key !== this.key && counts(x) && x.id)) {
                if (!this._isolated || this._reconnectedAt !== null) this._seqAlone = this.seq;
                this._isolated = true;
                this._reconnectedAt = null;
                this._loyal.clear();
            }
            // 大厅里离开的人、以及离开的观战者不占座位
            if (!p.id && (!this.started || !p.colors.length)) this.participants = this.participants.filter(x => x !== p);
            this._sendRoster();
            if (p.id) this._welcome(p.id);
            this._saveRecord();
            this._refresh();
            this._tryResolveDraw();
            this._checkOfflineTurn();
        } else if (peerId === this.hostId) {
            this._loseHost();
        }
    }

    _onJoinError(info) {
        if (!this.active || this.isHost || this.roster) return;
        if (info && info.error) console.warn('[online] join error:', info.error);
        this._joinFailed = true;
        // 库会自动重试，多半随后就连上：等到时限仍没连上才算失败
        if (this._joinIssue === 'no-host') this._joinIssue = 'connect-failed';
        this._refreshStatus();
        this.view.render();
    }

    _startHostWait() {
        this._clearHostWait();
        const t = setTimeout(() => { this._hostWaitTimer = null; this._onHostWaitTimeout(); }, HOST_WAIT_MS);
        if (t && typeof t.unref === 'function') t.unref();   // Node（测试）中不因它拖住进程
        this._hostWaitTimer = t;
    }

    _clearHostWait() {
        clearTimeout(this._hostWaitTimer);
        this._hostWaitTimer = null;
    }

    _onHostWaitTimeout() {
        if (!this.active || this.isHost || this.roster) return;
        if (this._backup) this._startFailoverTimer(0);   // 已经等过了
        if (this._joinIssue) return;   // 已有更具体的提示
        this._joinIssue = this._joinFailed ? 'connect-failed' : 'no-host';
        Utils.showMessage(this._joinFailed ? '暂时连不上房主，仍在自动重试'
            : this._waitsForHeir() ? '房主还没回来' : '找不到房主：请检查房间号与网络', 'warning');
        this._refreshStatus();
        this.view.render();
    }

    /** 刷新后房主一直不在：别的玩家在场就能接任。别人还连着他，就只是我连不上 */
    _waitsForHeir() { return this._joinIssue === 'no-host' && !!this._backup && !this._standing().hosted; }

    _joinIssueText() {
        if (this._waitsForHeir()) {
            return `房主还没回来（房间号 ${this.roomId}）。他回来就自动接上；有别的玩家在线时，会由其中一位接任。`;
        }
        if (this._joinIssue === 'host-mismatch') {
            return `房间 ${this.roomId} 的房主不是发链接的那位，可能中途换过房主。确认是朋友的房间，就点「仍然加入」；拿不准就问朋友要一个新链接。`;
        }
        if (this._joinIssue === 'no-host') {
            return `找不到房主（房间号 ${this.roomId}）。请确认房主已创建房间并保持在线；若房间号无误，`
                + `可能是双方网络无法直连——建议双方连接同一 Wi-Fi 后再点「重试连接」${this._clockHint()}。`;
        }
        if (this._joinIssue === 'connect-failed') {
            const tail = Config.hasTurnServer()
                ? '已启用中继仍失败，可能是当前网络限制了 P2P / 中继连接'
                : '当前未配置 TURN 中继，对称 NAT / 运营商网络下可能无法直连';
            return `无法连接到房主：${tail}。页面仍在自动重试，也可点「重试连接」，或双方换个网络。`;
        }
        return null;
    }

    /** 没能校正时间时才提醒：校正过就不是时间的问题 */
    _clockHint() {
        return this._clockOffset === null ? '；也请确认设备时间已设为自动（时间不准会互相找不到）' : '';
    }

    // ================= 名册与换房主 =================
    _sendRoster(target) {
        if (!this.isHost || !this.room) return;
        for (const id of target ? [target] : this._connectedPeers()) this._authTo(id);
        this.actRoster.send({
            term: this.term, hostKey: this.key, since: this.since, started: this.started, seq: this._sharedSeq(),
            settings: this.settings, seats: this._seats(), isolated: this._isStale(), tentative: this._tentative, rivals: this._rivals(),
            banned: [...this.banned].slice(-Net.Protocol.MAX_BANNED)
        }, target ? { target } : undefined);
    }

    /** 房主：有别的玩家见证过的进度。失联后独自走的不算，否则会盖过别人接任后一起下的 */
    _sharedSeq() { return this._isStale() ? this._seqAlone : this.seq; }

    /** 房主：哪些人可能已经接任。只有他们当房主时才考虑让位，其他人怎么自称都不理 */
    _rivals() {
        const keys = this.started ? [this._previousHostKey, ...this.participants.filter(p => p.colors.length).map(p => p.key)] : [...this._met];
        return keys.filter(k => k && k !== this.key && !this._loyal.has(k) && !this.banned.has(k)).slice(-Net.Protocol.MAX_BANNED);
    }

    /**
     * 房主遇到同一房间的另一个房主：该不该让位给他。两边各自判断，每一项都只会让其中一方让位。
     * 有一方还没人认账时可能都不让：过一阵再比一次。
     */
    _yieldsTo(d, peerId) {
        const key = d.hostKey, stale = this._isStale(), seq = this._sharedSeq();
        if (!this._rivals().includes(key)) return false;
        if (!d.rivals) {   // 3.0 及以前的页面
            return stale ? !d.tentative && d.term > this.term && (d.started || !this.started)
                : peerId === this._previousHostId && key === this._previousHostKey && !d.isolated;
        }
        if (d.tentative && !this._tentative) return false;   // 还没人认账的接任不算
        if (!d.rivals.includes(this.key)) return true;       // 我认过他，或他不认识我：他不会让
        if (this._tentative && !d.tentative) return false;   // 等一等，看有没有人认我
        if (d.started !== this.started) return d.started;    // 对局比大厅要紧
        if (!d.started) return d.term < this.term || (d.term === this.term && key < this.key);   // 没有局面可丢：还给更早的房主
        if (d.seq !== seq) return d.seq > seq;
        if (d.isolated !== stale) return stale;              // 一样新：刚回来的跟上一直在下的，再留后接任的（座位信息更新）
        return d.term > this.term || (d.term === this.term && key < this.key);
    }

    /** 房主：刚从刷新/全员失联中回来，手里的局面可能已经过时 */
    _isStale() {
        return this._isolated
            && (this._reconnectedAt === null || Date.now() - this._reconnectedAt < ONLINE_FAILOVER_MS);
    }

    _sendHello() {
        if (this.isHost || !this.room || !this.hostId) return;
        this._greeted = this.hostId;
        this._authTo(this.hostId);
        this.actHello.send({ name: this.name, bots: true, heir: true, undo: true }, { target: this.hostId });
    }

    _onRoster(d, peerId) {
        // 发送者必须证明过自己就是名册里写的房主
        if (this._proven.get(peerId) !== d.hostKey) return;
        if (this.isHost) {
            // 同一身份的较新页面接手了本房间：本页退出，两页共用的房间记录留给它
            if (d.hostKey === this.key) {
                if (d.since > this.since) {
                    this._exit();
                    this.view.setStatus('本房间已在另一个标签页中打开', 'error');
                }
                return;
            }
            if (!this._yieldsTo(d, peerId)) {
                if (!this._rivalTimer) this._rivalTimer = setTimeout(() => { this._rivalTimer = null; this._sendRoster(); }, ONLINE_FAILOVER_MS);
                return;
            }
            this.actYield.send({ to: peerId, key: d.hostKey });   // 连同跟随我的玩家一起过去
            this._demote();
        } else if (!this.hostId) {
            if (!this._trustsFirst(d)) {
                this._joinIssue = 'host-mismatch';
                this._refreshStatus();
                this.view.render();
                return;
            }
        } else if (peerId !== this.hostId || (this.hostKey && d.hostKey !== this.hostKey)) {
            // 原房主返场可直接认回（认较新的页面）；其他人接任须任期更新，并且由原房主指定，或原房主确已离开
            const known = d.term >= this.term && (d.hostKey === this.hostKey
                ? this._hostGone || d.since >= this.roster.since
                : d.term > this.term && (d.hostKey === this._heir
                    || (this._hostGone && this.roster.seats.some(s => s.key === d.hostKey && (s.colors.length || !this.roster.started)))));
            if (!known) {
                this._stray = [d, peerId];
                if (this._hostGone) this._strayHost = true;
                return;
            }
        }
        this._heir = null;
        this._stray = null;

        if (peerId !== this.hostId) this.view.closeDrawPrompt();
        // 换了房主或任期，动作序号重新计
        if (peerId !== this.hostId || d.term !== this.term) { this._lastSeq = 0; this._latest = null; }
        this.hostId = peerId;
        this.hostKey = d.hostKey;
        this.term = d.term;
        this.roster = d;
        if (this.started && !d.started) { this.gameId = null; this._boardSeq = 0; this.gameEngine.resetToReady(); }   // 接任者开过局，又回到原房主的大厅
        this.started = d.started;
        if (!d.started) this._backup = null;
        this._hostGone = false;
        this._strayHost = false;
        this._resyncPending = false;
        this._clearFailoverTimer();
        this._clearHostWait();
        this._joinIssue = null;
        const s = d.settings;
        this.settings = {
            mode: s.mode === Config.MODES.FFA ? Config.MODES.FFA : Config.MODES.TEAM,
            victory: s.victory === Config.VICTORY.LAST_TEAM ? Config.VICTORY.LAST_TEAM : Config.VICTORY.ANY_KING,
            friendlyFire: !!s.friendlyFire
        };
        const mine = d.seats.find(x => x.key === this.key);
        this.myColors = mine && d.started ? mine.colors.slice() : [];
        if (this._greeted !== peerId) this._sendHello();
        this._saveRecord();
        this._refresh();
    }

    _demote() {
        this.isHost = false;
        this._boardSeq = this.seq;
        this._previousHostId = null;
        this._previousHostKey = null;
        this.offer = null;
        this._isolated = false;
        this._reconnectedAt = null;
        this._tentative = false;
        clearTimeout(this._takeoverTimer);
        this._greeted = null;
        this.hostId = null;
        this.participants = [];
        this.gameId = null;
        this.view.closeDrawPrompt();
        this._clearOfflineTimer();
    }

    _onYield(d) {
        if (d.leaving) {
            if (d.to === this.selfId) {
                // 刚进来、还没收到局面的不能接：会用空棋盘覆盖所有人的对局。随后按房主失联处理
                if (!this.started || this.gameEngine.gameState.gamePhase !== 'ready') this._becomeHost(true);
            } else {
                this._heir = d.key;
                if (this._stray) this._onRoster(...this._stray);   // 接任者的名册可能先到
            }
            return;
        }
        if (d.to === this.selfId) {
            // 我让位给他，他也让位给我（消息交错）：由座位键小的接着当，另一位带着跟随者过去
            if (this.key < this.hostKey) this._becomeHost();
            else this.actYield.send({ to: this.hostId, key: this.hostKey });
            return;
        }
        this.hostId = d.to;
        this.hostKey = d.key;   // 让位目标我可能还连不上，身份以当前房主告知的为准
        this.term = 0;          // 回到原房主时任期会变小
        this.gameId = null;
        this._hostGone = false;
        this._strayHost = false;
        this._clearFailoverTimer();
        this.view.closeDrawPrompt();
        if (this._connectedPeers().has(d.to)) this._sendHello();
        else this._loseHost();  // 让位目标我连不上：按房主失联处理，连上后自动报到
    }

    _loseHost() {
        this._hostGone = true;
        this._greeted = null;   // 同一房主连接恢复后要重新报到，否则会一直显示离线
        this.view.closeDrawPrompt();
        this.view.setStatus('房主已离开，正在等待其重连…', 'error');
        this._tellProgress();
        this._startFailoverTimer();
        this.view.render();
    }

    /**
     * 在场的可接任座位，按座位顺序；seq 为 null 的还连着房主。
     * 自己按连接认座（同身份的第二个标签页不算），别人按证明过的身份认（刷新后连接 ID 变了也算在场）
     */
    _successors() {
        const { seats, started } = this.roster || this._backup.roster;
        const connected = this._connectedPeers(), mine = this._progress(), at = new Map();
        for (const [id, key] of this._proven) if (connected.has(id)) at.set(key, this._heard.has(id) ? this._heard.get(id) : mine);   // 旧版页面不报：当作一样新
        const here = s => (s.key !== this.key ? s.key !== this.hostKey && at.has(s.key)
            : this.roster ? s.peerId === this.selfId : !at.has(s.key));
        return seats.filter(s => (s.colors.length || !started) && here(s))
            .map(s => ({ me: s.key === this.key, seq: s.key === this.key ? mine : at.get(s.key) }));
    }

    /**
     * 自己接任的次序，局面新的在前：rank = -1 无资格（观战者等）；behind = 有人的局面比我新；
     * alone = 没有别人也在等房主；hosted = 有人还连着房主
     */
    _standing() {
        const seats = this._successors(), all = seats.filter(s => s.seq !== null).sort((a, b) => b.seq - a.seq), rank = all.findIndex(s => s.me);
        return { rank, behind: rank > 0 && all[0].seq > all[rank].seq, alone: all.length < 2, hosted: all.length < seats.length };
    }

    /**
     * 手里有没有能接着下的局面。刚刷新、还没收到局面的没有：用空棋盘接任会覆盖所有人的对局。
     * 开局前不接 3.0 房主的任：他回来后不会让位，房间会一直有两个房主
     */
    _canTakeOver() {
        if (!this.roster) return !this._backup.roster.started || !!this._backup.game;
        return this.started ? this.gameEngine.gameState.gamePhase !== 'ready' : !this._legacyHost();
    }

    _startFailoverTimer(wait = ONLINE_FAILOVER_MS) {
        this._clearFailoverTimer();
        if (this.isHost || !(this.roster || this._backup)) return;
        const before = this._standing();
        this._failoverTimer = setTimeout(() => {
            this._failoverTimer = null;
            if (!this.active || this.isHost || (this.roster ? !this._hostGone : this._joinIssue === 'host-mismatch')) return;   // 有房主
            const now = this._standing();
            // 除自己外看不见别的在座玩家时，分不清是房主掉了还是自己掉线：不接任
            const eligible = before.rank >= 0 && now.rank >= 0 && !now.alone && this._canTakeOver();
            // 排名靠后了说明更优先的人又连上了：把机会让给他
            if (eligible && now.rank <= before.rank && (before.behind || !now.behind)) {
                if (this.roster || this._restoreSeat()) this._becomeHost();
            }
            // 接任轮不到自己，房间里却有认不出的房主（断线期间换过房主），或者只有我连不上房主：重新加入
            else if (!eligible && (this._strayHost || (this.roster && now.rank >= 0 && now.alone && now.hosted))) this._rejoin();
            else this._startFailoverTimer();
        }, wait + Math.max(0, before.rank) * ONLINE_FAILOVER_STEP_MS + (before.behind ? ONLINE_FAILOVER_MS : 0));   // 局面旧的多等一轮
    }

    /** 刷新后一直没有房主：回到刷新前“房主失联”的状态，接着就能接任 */
    _restoreSeat() {
        const { roster, seq, gameId, game, played, elapsed } = this._backup;
        this._backup = null;
        if (roster.started) {
            try { this.gameEngine.loadState(game, Date.now() - played, elapsed); } catch (e) {
                console.error('[online] 恢复局面失败', e);
                return false;
            }
        }
        const seat = key => roster.seats.find(s => s.key === key);
        this.roster = roster;
        this.started = roster.started;
        this.term = roster.term;
        this.hostKey = roster.hostKey;
        this.hostId = (seat(roster.hostKey) || {}).peerId || null;
        this.gameId = gameId;
        this.myColors = seat(this.key).colors.slice();
        this._lastSeq = this._boardSeq = seq;
        this._joinIssue = null;
        this._clearHostWait();
        if (this.inProgress() && window.gameInterface) window.gameInterface.closeSetup();
        return true;
    }

    _clearFailoverTimer() {
        clearTimeout(this._failoverTimer);
        this._failoverTimer = null;
    }

    /** @param {boolean} [appointed] 原房主离开前指定由我接任：不用等别人认账 */
    _becomeHost(appointed = false) {
        const connected = this._connectedPeers();
        this._clearFailoverTimer();
        this._previousHostId = appointed ? null : this.hostId;
        this._previousHostKey = appointed ? null : this.hostKey;
        this.banned = new Set(this.roster.banned);
        this._met = new Set(this.roster.seats.map(s => s.key));
        this._loyal = new Set(appointed ? this._connectedKeys() : []);   // 指定接任时，在场的人都会收到通知
        this.participants = this.roster.seats.map(s => (s.key === this.key
            ? { key: s.key, name: s.name, colors: s.colors.slice(), id: this.selfId }
            : {
                key: s.key, name: s.name, colors: s.colors.slice(), bot: s.bot && Bot.level(s.bot), away: s.away,
                id: connected.has(s.peerId) ? s.peerId : null
            }));
        this.since = Date.now();
        this.isHost = true;
        this.hostId = this.selfId;
        this.hostKey = this.key;
        this.term++;
        this.seq = this._boardSeq;
        if (this.started) this.gameId = this.gameId || Net.Protocol.randomId(12);   // 让过位的人手里没有局号
        this._hostGone = false;
        this._followed = appointed;
        this._tentative = !appointed;
        // 没有任何在座玩家认这个新房主：退回普通玩家重新加入，避免出现两个房主
        if (!appointed) this._takeoverTimer = setTimeout(() => {
            if (!this.active || !this.isHost || this._followed) return;
            // 旧版页面不会说自己有没有房主，却没认我：多半房主还在，不能带着局面反复接任
            this._rejoin(![...this._proven].some(([id, key]) => !this._heard.has(id) && this._byKey(key)));
        }, TAKEOVER_CONFIRM_MS);
        this._sendRoster();
        this._sendState();
        this._saveRecord();
        this._refresh();
        this._notice(`房主${appointed ? '离开了' : '失联'}，${this.name} 接任房主`);
        this._checkOfflineTurn();
    }

    _onHello(d, peerId) {
        if (!this.isHost) return;
        const P = Net.Protocol;
        const key = this._proven.get(peerId);
        if (!key) return;
        if (this.banned.has(key)) { this.actKick.send({}, { target: peerId }); return; }
        if (d.bots) this._botAware.add(peerId);
        if (d.heir) this._canInherit.add(peerId);
        if (d.undo) this._asksUndo.add(peerId);
        let p = this._byKey(key);
        if (key === this.key) {
            this._notice('这是房主本人的身份（同一浏览器的另一个标签页），请用其他浏览器或无痕窗口加入', peerId);
            return;
        }
        if (p && p.id && p.id !== peerId && this._connectedPeers().has(p.id)) {
            // 同一身份已在线（另一个标签页，或旧连接尚未超时）：旧连接断开后自动接管
            p.pending = peerId;
            this._notice('该身份已在房间内（另一个标签页？），关闭另一处后自动接管', peerId);
            return;
        }
        const seated = !!p && (p.colors.length > 0 || !this.started);   // 刚顶替电脑的新人不算：他认的是现在的房主，证明不了什么
        const fresh = !p;
        const returned = !!p && !!p.away;
        let replaced = null;
        let outdated = false;
        if (!p) {
            // 对局中：接替一个还在场的电脑，先看房主队友的位置。替人代下的座位留给本人
            const bots = this.inProgress() ? this.participants.filter(x => x.bot && !x.away && !this._eliminated(x.colors)) : [];
            const bot = bots.find(x => this.gameEngine.gameState.isTeammate(x.colors[0], this.myColors[0])) || bots.at(-1);
            if (bot && this._botAware.has(peerId)) replaced = bot;
            else outdated = !!bot;
            if (!replaced && this.participants.length >= P.MAX_PARTICIPANTS) { this._notice('房间已满', peerId); return; }
            p = { key, id: peerId, name: '', colors: replaced ? replaced.colors : [] };
            if (replaced) this.participants[this.participants.indexOf(replaced)] = p;
            else this.participants.push(p);
        }
        if (seated) {
            this._followed = true;
            this._tentative = false;
            if (this._reconnectedAt === null) this._reconnectedAt = Date.now();
        }
        this._met.add(key);
        this._loyal.add(key);
        if (peerId === this._previousHostId) this._previousHostId = null;   // 原房主已认账
        p.id = peerId;
        if (p.pending === peerId) p.pending = null;
        if (returned) p.bot = p.away = undefined;
        p.name = P.clean(d.name, P.MAX_NAME) || p.name;
        if (!this.inProgress()) {   // 人够了，多出来的电脑让位
            if (fresh) this._seatBesideHost(p);
            const lineup = this._lineup();
            this.participants = this.participants.filter(x => !x.bot || lineup.includes(x));
        }
        this._sendRoster();
        this._welcome(peerId);
        this._saveRecord();
        this._refresh();
        this._checkOfflineTurn();
        if (replaced || (returned && this.inProgress())) {
            this._notice(`${p.name || '玩家'} ${replaced ? '接替电脑' : '回来了'}，执${p.colors.map(c => Config.PLAYER_COLORS[c].name).join('、')}`);
        }
        if (outdated) this._notice('你的页面是旧版本，暂时只能观战。刷新更新后重新进来就能接替电脑', peerId);
    }

    /** 新来的朋友默认和房主同队：下一局那个位置若是电脑，就和它对调 */
    _seatBesideHost(p) {
        if (this.settings.mode === Config.MODES.FFA) return;
        const lineup = this._lineup(), groups = this._groupsFor(lineup.length);
        const team = x => Config.TEAMS.TEAM1.includes((groups[lineup.indexOf(x)] || [])[0]);
        const me = this._byKey(this.key);
        const mate = lineup.find(x => x.bot && team(x) === team(me));
        if (!mate || team(p) === team(me)) return;
        const seats = this.participants, i = seats.indexOf(p), j = seats.indexOf(mate);
        [seats[i], seats[j]] = [mate, p];
    }

    /** 给（重新）入座的玩家补发局面与进行中的求和、悔棋请求 */
    _welcome(peerId) {
        if (this.started) this._sendState(peerId);
        const { offer } = this;
        if (offer && (!offer.message.undo || this._undoVoters(offer.by).some(p => p.id === peerId))) this.actDraw.send(offer.message, { target: peerId });
    }

    // ================= 开局 =================
    /** @param {boolean} [standIn] 不在场的人（见 absentees）由电脑代下，回来后归还座位；否则他们不上场 */
    startMatch(standIn = false) {
        if (!this.active) return;
        if (!this.isHost) { Utils.showMessage('只有房主能开新局', 'warning'); return; }
        if (this.inProgress() || this._tentative) return;
        this._readSettingsFromUI();
        const present = this._lineup(), absent = standIn ? this.absentees() : [];
        const lineup = this.participants.filter(p => present.includes(p) || absent.includes(p));
        const min = this._minPlayers();
        if (lineup.length < min) {
            this.view.setStatus(`当前模式至少需要 ${min} 名玩家（当前 ${lineup.length} 人）`, 'error');
            return;
        }
        // 旧版本页面一旦接任房主，电脑就没人运行了
        const outdated = absent.length || lineup.some(p => p.bot) ? lineup.filter(p => p.id && p.key !== this.key && !this._botAware.has(p.id)) : [];
        if (outdated.length) {
            for (const p of outdated) this._notice('这一局有电脑参加，请先刷新页面更新到新版本', p.id);
            Utils.showMessage(`${outdated.map(p => p.name || '玩家').join('、')} 的页面是旧版本，有电脑时需要先更新`, 'warning');
            return;
        }
        for (const p of absent) this._standIn(p);
        this.participants = lineup;
        const groups = this._groupsFor(lineup.length);
        lineup.forEach((p, i) => { p.colors = groups[i] ? groups[i].slice() : []; });
        const assigned = new Set(lineup.flatMap(p => p.colors));
        const removed = [0, 1, 2, 3].filter(c => !assigned.has(c));   // 人数不足：整色移除，不算出局

        this._voidDraw();
        this.myColors = this._byKey(this.key).colors.slice();
        this.started = true;
        this.gameId = Net.Protocol.randomId(12);
        this.seq++;
        this._isolated = false;       // 新的一局就是最新局面
        this._reconnectedAt = null;
        this._sendRoster();
        this.gameEngine.newGame(this.settings, removed);
        this._sendState();
        this._notice('对局开始！');
        this._saveRecord();
        this._refresh();
        if (window.gameInterface) window.gameInterface.closeSetup();
        this._checkOfflineTurn();
    }

    // ================= 快照与动作同步 =================
    _snapshot() {
        return {
            term: this.term, seq: this.seq, gameId: this.gameId || '', game: this.gameEngine.gameState.serialize(),
            startedAt: this.gameEngine.gameStartTime, played: this.gameEngine.playedMs(), elapsed: this.gameEngine.turnElapsed()
        };
    }

    _sendState(target) {
        if (this.started) this.actState.send(this._snapshot(), target ? { target } : undefined);
    }

    _onState(d) {
        if (d.term < this.term) return;
        const fresh = d.gameId !== this.gameId;
        // 大快照分片发送，可能晚于后发的动作到达：同一局里不能退回旧序号
        if (!fresh && d.term === this.term && d.seq < this._lastSeq) return;
        if (fresh && this.gameEngine.overlay) this.gameEngine.overlay.exit();
        const previous = this.gameId;
        this.gameId = d.gameId;   // 先换：载入时界面就会按它判断是不是新的一局
        try {
            this.gameEngine.loadState(d.game, d.played === undefined ? d.startedAt : Date.now() - d.played, d.elapsed);
        } catch (e) {
            this.gameId = previous;
            console.warn('[online] 丢弃无效快照', e);
            return;
        }
        this.term = d.term;
        this._lastSeq = this._boardSeq = d.seq;
        this._backup = null;
        this.started = true;
        this._resyncPending = false;
        // 等快照期间收到过更新的动作：它们没有执行，这份快照也不含，再要一份
        const latest = this._latest;
        if (latest && latest.term === d.term && latest.gameId === d.gameId && latest.seq > d.seq) this._resync();
        this._saveRecord();
        this._refresh();
        if (fresh && this.gameEngine.gameState.gamePhase === 'playing' && window.gameInterface) window.gameInterface.closeSetup();
    }

    _resync() {
        if (this._resyncPending) return;
        this._resyncPending = true;
        this.actIntent.send({ kind: 'resync' }, { target: this.hostId });
    }

    _onUpdate(d) {
        this._latest = { term: d.term, gameId: d.gameId, seq: d.seq };
        if (d.term !== this.term || d.gameId !== this.gameId) { this._resync(); return; }
        if (d.seq <= this._lastSeq) return;
        if (d.seq !== this._lastSeq + 1) { this._resync(); return; }
        this._lastSeq = d.seq;
        const ge = this.gameEngine, gs = ge.gameState;
        ge.setTurnElapsed(d.elapsed);
        if (!ge.perform(d.action)) {
            Utils.showMessage('房主的操作非法，已拒绝', 'error');
            this._resync();
            return;
        }
        this._boardSeq = d.seq;
        if (gs.currentPlayer !== d.cp || gs.turn !== d.turn) this._resync();
        this._saveRecord();
        this.view.render();
        this._refreshStatus();
    }

    /** 房主：执行一个动作并广播；不成立返回 false */
    _hostAct(action) {
        if (!this.gameEngine.perform(action)) return false;
        this._voidDraw();   // 局面变了，之前的求和同意作废
        const gs = this.gameEngine.gameState;
        this.seq++;
        this.actUpdate.send({
            term: this.term, seq: this.seq, gameId: this.gameId, action,
            cp: gs.currentPlayer, turn: gs.turn, elapsed: this.gameEngine.turnElapsed()
        });
        this._saveRecord();
        this.view.render();
        this._refreshStatus();
        this._checkOfflineTurn();
        return true;
    }

    // ================= 玩家操作 =================
    requestMove(fromX, fromY, toX, toY) {
        if (!this.inProgress()) return;
        if (!this.gameEngine.ruleValidator.isValidMove(fromX, fromY, toX, toY)) {
            this.view.setStatus('非法走法，已阻止', 'error');
            return;
        }
        const from = [fromX, fromY], to = [toX, toY];
        if (this.isHost) this._hostAct({ type: 'move', from, to });
        else this.actIntent.send({ kind: 'move', from, to }, { target: this.hostId });
    }

    /** 当前是否能以参战者身份操作（观战/已出局/未开局时提示原因） */
    _canPlay(verb) {
        if (!this.inProgress()) return false;
        if (!this.myColors.length) { this.view.setStatus(`观战者不能${verb}`, 'error'); return false; }
        if (this._eliminated(this.myColors)) { this.view.setStatus(`你已出局，不能${verb}`, 'error'); return false; }
        return true;
    }

    requestUndo() {
        if (!this._canPlay('悔棋')) return;
        if (this.isHost) this._askUndo(this._byKey(this.key));
        else this.actIntent.send({ kind: 'undo' }, { target: this.hostId });
    }

    /** 悔棋要由谁同意：还在场、在线的对手。队友和电脑不用问 */
    _undoVoters(by) {
        const gs = this.gameEngine.gameState, camp = p => gs.teamKey(p.colors[0]);
        return this.participants.filter(p => !p.bot && p.colors.length && !this._eliminated(p.colors) && camp(p) !== camp(by)
            && (p.key === this.key || this._asksUndo.has(p.id)));
    }

    _tell(p, text) {
        if (p.key === this.key) this.view.notify(text);
        else this._notice(text, p.id);
    }

    _askUndo(p) {
        const tell = text => this._tell(p, text);
        if (this.offer) { tell('还在等大家答复，稍后再试'); return; }
        if (!this.gameEngine.undoAction()) { tell(this.gameEngine.undoRefusal()); return; }
        const voters = this._undoVoters(p);
        if (!voters.length) { this._hostUndo(p.name); return; }
        tell('已请求悔棋，等对方同意…');
        this._propose(p, { undo: true }, voters);
    }

    _hostUndo(name) {
        const action = this.gameEngine.undoAction();
        if (!action || !this._hostAct(action)) return false;
        this._notice(`${name || '玩家'} 悔棋`);
        return true;
    }

    /** 认输自己控制的全部颜色（2 人组队时一人控两色） */
    requestResign() {
        if (!this._canPlay('认输')) return;
        if (this.isHost) this._hostAct({ type: 'resign', colors: this.myColors.slice(), reason: 'resign' });
        else this.actIntent.send({ kind: 'resign' }, { target: this.hostId });
    }

    _onIntent(d, peerId) {
        if (d.kind === 'progress') { this._onProgress(d, peerId); return; }
        if (!this.isHost) return;
        const p = this._byKey(this._proven.get(peerId));
        if (!p || p.id !== peerId) return;
        if (d.kind === 'resync') { this._sendState(peerId); return; }
        if (!this.inProgress()) return;
        const active = p.colors.length && !this._eliminated(p.colors);
        if (d.kind === 'leave') {
            // 同身份的另一个页面在排队时，连接断开后由它接管
            if (active && !p.pending) this._handToBot(p, '离开了');
            return;
        }
        if (!active) { this._notice('观战者和已出局者不能操作', peerId); return; }
        const gs = this.gameEngine.gameState;
        switch (d.kind) {
            case 'move': {
                const piece = gs.getPiece(d.from[0], d.from[1]);
                if (!piece || !p.colors.includes(piece.player)) this._notice('只能移动自己的棋子', peerId);
                else if (piece.player !== gs.currentPlayer) this._notice('还没轮到你', peerId);
                else if (!this._hostAct({ type: 'move', from: d.from, to: d.to })) this._notice('非法走法', peerId);
                break;
            }
            case 'undo':
                this._askUndo(p);
                break;
            case 'resign':
                this._hostAct({ type: 'resign', colors: p.colors.slice(), reason: 'resign' });
                break;
            case 'draw-offer':
                this._offerDraw(p);
                break;
            case 'draw-answer':
                this._answerDraw(p, d.id, d.accept);
                break;
        }
    }

    _notice(text, target) {
        const clipped = text.slice(0, Net.Protocol.MAX_NOTICE);
        this.actNotice.send({ text: clipped }, target ? { target } : undefined);
        if (!target) this.view.notify(clipped);
    }

    // ================= 求和 =================
    requestDraw() {
        if (!this._canPlay('求和')) return;
        Utils.showMessage('已发起求和，等待其他玩家同意…', 'info');
        if (this.isHost) this._offerDraw(this._byKey(this.key));
        else this.actIntent.send({ kind: 'draw-offer' }, { target: this.hostId });
    }

    _offerDraw(p) {
        if (this.offer) { this._tell(p, '还在等大家答复，稍后再试'); return; }
        if (this.gameEngine.botsRefuseDraw()) { this._notice(`${p.name || '玩家'} 求和，电脑不同意`); return; }
        this._propose(p, {}, this.participants.filter(q => q.id || q.key === this.key));
    }

    /** 发起求和或悔棋请求，逐个问 asked 里的人 */
    _propose(by, extra, asked) {
        const id = ++this._offerSeq;
        const message = { type: 'offer', id, name: by.name || '玩家', by: by.key, ...extra };
        this.offer = { id, by, yes: new Set([by.key]), message, at: Date.now() };
        for (const p of asked) if (p.key !== this.key) this.actDraw.send(message, { target: p.id });
        const me = this._byKey(this.key);
        if (by !== me && asked.includes(me) && me.colors.length && !this._eliminated(me.colors)) {
            this.view.promptDraw(message.name, message.undo).then(ok => { if (ok !== null) this._answerDraw(me, id, ok); });
        }
        this._tryResolveDraw();
    }

    _answerDraw(p, id, accept) {
        if (!this.offer || this.offer.id !== id || !p.colors.length || this._eliminated(p.colors)) return;
        if (!accept) {
            const what = this.offer.message.undo ? '悔棋' : '求和';
            this._voidDraw();
            this._notice(`${what}被 ${p.name || '玩家'} 拒绝`);
            return;
        }
        this.offer.yes.add(p.key);
        this._tryResolveDraw();
    }

    /** 所有仍在场且在线的真人都同意才和棋（电脑在提议时已表态）；其他在场者全部离线时不能单方面和棋 */
    _tryResolveDraw() {
        if (!this.offer || !this.inProgress()) return;
        const { by, message } = this.offer;
        if (message.undo) {
            if (this._undoVoters(by).every(p => this.offer.yes.has(p.key))) this._hostUndo(by.name);
            return;
        }
        const seated = this.participants.filter(p => !p.bot && p.colors.length && !this._eliminated(p.colors));
        const need = seated.filter(p => p.key === this.key || p.id);
        if (need.length < Math.min(2, seated.length)) return;
        const gs = this.gameEngine.gameState, camp = p => gs.teamKey(p.colors[0]);
        if (gs.rules.mode === Config.MODES.TEAM && seated.some(p => !need.some(q => camp(q) === camp(p)))) return;   // 对方整队掉线：等他们回来
        if (need.every(p => this.offer.yes.has(p.key))) this._hostAct({ type: 'draw' });
    }

    _voidDraw() {
        if (!this.offer) return;
        this.actDraw.send({ type: 'void', id: this.offer.id });
        this.offer = null;
        this.view.closeDrawPrompt();
    }

    _onDraw(d) {
        if (d.type === 'void') { this.view.closeDrawPrompt(); return; }
        if (d.by === this.key || !this.myColors.length || this._eliminated(this.myColors)) return;
        const host = this.hostId;
        this.view.promptDraw(Net.Protocol.clean(d.name, Net.Protocol.MAX_NAME), d.undo).then(ok => {
            if (ok !== null && this.hostId === host) this.actIntent.send({ kind: 'draw-answer', id: d.id, accept: ok }, { target: host });
        });
    }

    // ================= 离线与代下 =================
    _handToBot(p, why) {
        this._voidDraw();   // 换电脑来下，它还没对这次求和表过态
        this._standIn(p);
        this._sendRoster();
        this._saveRecord();
        this._refresh();
        this._checkOfflineTurn();
        this._notice(`${p.name || '玩家'} ${why}，由电脑代下，回来后归还座位`);
    }

    _checkOfflineTurn(quiet = false) {
        if (!this.isHost || !this.inProgress()) { this._clearOfflineTimer(); return; }
        const gs = this.gameEngine.gameState;
        const color = gs.currentPlayer;
        const p = this.participants.find(x => x.colors.includes(color));
        if (p && this._present(p)) { this._clearOfflineTimer(); return; }
        const turn = `${color}:${gs.turn}`;
        if (this._offlineWait && this._offlineWait.turn === turn) return;
        this._clearOfflineTimer();
        this._offlineWait = { turn, timer: setTimeout(() => this._offlineTimeout(), OFFLINE_WAIT_MS) };
        if (!quiet) this._notice(`${Config.PLAYER_COLORS[color].name}离线，${OFFLINE_WAIT_MS / 1000} 秒内没回来就由电脑代下`);
    }

    _clearOfflineTimer() {
        if (this._offlineWait) clearTimeout(this._offlineWait.timer);
        this._offlineWait = null;
    }

    _offlineTimeout() {
        this._offlineWait = null;
        if (!this.isHost || !this.inProgress()) return;
        const color = this.gameEngine.gameState.currentPlayer;
        const p = this.participants.find(x => x.colors.includes(color));
        if (!this._present(p)) this._handToBot(p, '离线太久');
    }

    // ================= 房主管理 =================
    /** 能否增减电脑：房主，且不在对局中 */
    canEditBots() { return this.active && this.isHost && !this.inProgress(); }

    /** 电脑的棋力：同一房间里的电脑都一样 */
    fillLevel() { return (this.participants.find(p => p.bot) || { bot: this._fillLevel }).bot; }

    /** 用电脑补满 4 个座位 */
    fillBots() {
        if (!this.canEditBots()) return;
        const bot = this.fillLevel();
        const lineup = this._lineup(), absent = this.participants.filter(p => !lineup.includes(p));   // 先补没来的人的位置，其他人不换队
        for (let n = lineup.length; n < 4; n++) {
            const name = ['电脑1', '电脑2', '电脑3'].find(x => !this.participants.some(p => p.bot && !p.away && p.name === x));
            // 座位键随机：没有对应的私钥，谁也冒充不了
            const at = absent.length ? this.participants.indexOf(absent.shift()) : this.participants.length;
            this.participants.splice(at, 0, { key: Net.Protocol.randomId(24, '0123456789abcdef'), id: null, name, colors: [], bot });
        }
        this._botsChanged();
    }

    removeBot(key) {
        if (!this.canEditBots()) return;
        this.participants = this.participants.filter(p => !(p.bot && p.key === key));
        this._botsChanged();
    }

    setBotLevel(level) {
        this._fillLevel = Bot.level(level);
        if (!this.canEditBots()) return;
        for (const p of this.participants) if (p.bot) p.bot = this._fillLevel;
        this._botsChanged();
    }

    _botsChanged() {
        this._sendRoster();
        this._saveRecord();
        this._refresh();
    }

    /** 与某玩家交换座位（位置 + 颜色），仅非对局中 */
    swapWithHost(key) {
        if (!this.isHost) return;
        if (this.inProgress()) { Utils.showMessage('对局进行中不能交换位置/颜色', 'warning'); return; }
        const i = this.participants.findIndex(p => p.key === this.key);
        const j = this.participants.findIndex(p => p.key === key);
        if (j < 0 || i === j) return;
        const me = this.participants[i], other = this.participants[j];
        [me.colors, other.colors] = [other.colors, me.colors];
        this.participants[i] = other;
        this.participants[j] = me;
        this.myColors = this.started ? me.colors.slice() : [];
        this._sendRoster();
        this._saveRecord();
        this._refresh();
        Utils.showMessage('已交换位置/颜色', 'info');
    }

    kickParticipant(key) {
        if (!this.isHost || key === this.key) return;
        const p = this._byKey(key);
        if (!p) return;
        this.banned.add(key);
        if (p.id) this.actKick.send({}, { target: p.id });
        this._voidDraw();
        if (this.inProgress() && p.colors.length) this._hostAct({ type: 'resign', colors: p.colors.slice(), reason: 'kicked' });
        this.participants = this.participants.filter(x => x !== p);
        this._sendRoster();
        this._saveRecord();
        this._refresh();
        this._checkOfflineTurn();
        Utils.showMessage(`已移出「${p.name || '玩家'}」`, 'info');
    }

    _onKick() {
        Utils.showMessage('你已被房主移出房间', 'warning');
        this.leave().then(() => this.view.setStatus('你已被房主移出房间', 'error'));
    }

    // ================= 聊天 =================
    sendChat(text) {
        if (!this.active) return;
        const clean = Net.Protocol.clean(text, Net.Protocol.MAX_CHAT);
        if (!clean) return;
        this.view.appendChat({ name: this.name, color: this.myColors.length ? this.myColors[0] : null, text: clean, mine: true });
        this.actChat.send({ text: clean });
    }

    /** 发送者昵称/颜色按名册里的连接身份认定，不采信消息自称 */
    _onChat(d, peerId) {
        const text = Net.Protocol.clean(d.text, Net.Protocol.MAX_CHAT);
        if (!text) return;
        this.touch();
        const key = this._proven.get(peerId);
        const seat = this.seatList().find(s => s.key === key);
        this.view.appendChat({
            name: (seat && seat.name) || '访客',
            color: seat && seat.colors.length ? seat.colors[0] : null,
            text, mine: false
        });
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = OnlineSession;
    // 供测试引用实际时限
    Object.assign(module.exports, { OFFLINE_WAIT_MS, HOST_WAIT_MS, ONLINE_FAILOVER_MS, ONLINE_FAILOVER_STEP_MS, IDLE_DISCONNECT_MS });
}
