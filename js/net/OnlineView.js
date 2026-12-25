// 联机相关的全部 DOM：名册、房主管理、大厅、状态行、聊天、求和询问。
// 只从 session 读数据；来自网络的文本一律用 textContent 写入，不拼 HTML。
class OnlineView {
    constructor(session) {
        this.session = session;
        this.el = null;
        this.unread = 0;
        this._drawDone = null;
        this.NAME_KEY = 'chess4p_name';
    }

    init() {
        if (this.el || typeof document === 'undefined') return;
        const $ = id => document.getElementById(id);
        const s = this.session;
        this.el = {
            name: $('playerNameInput'), mode: $('modeSelect'), victory: $('victorySelect'), ff: $('friendlyFireCheck'),
            create: $('createRoomBtn'), invite: $('inviteBtn'), join: $('joinRoomBtn'), joinInput: $('joinRoomInput'),
            botRow: $('botRow'), botLevel: $('botLevelSelect'), fillBots: $('fillBotsBtn'),
            status: $('onlineStatus'), roster: $('onlineRoster'), start: $('startOnlineBtn'), leave: $('leaveRoomBtn'),
            retry: $('onlineRetryBtn'), chatOpen: $('chatOpenBtn'), chatBadge: $('chatBadge'), chatLog: $('chatLog'), chatInput: $('chatInput'),
            chatSend: $('chatSendBtn'), chatQuick: $('chatQuick'), chatEmoji: $('chatEmoji')
        };
        const on = (el, type, fn) => { if (el) el.addEventListener(type, fn); };
        const settingsChanged = () => s.onSettingsChanged();
        on(this.el.mode, 'change', settingsChanged);
        on(this.el.victory, 'change', settingsChanged);
        on(this.el.ff, 'change', settingsChanged);
        on(this.el.name, 'change', () => {
            s.rename(this.el.name.value);
            try { localStorage.setItem(this.NAME_KEY, this.typedName()); } catch (e) { /* 存储不可用 */ }
        });
        try { this.el.name.value = localStorage.getItem(this.NAME_KEY) || ''; } catch (e) { /* 存储不可用 */ }
        on(this.el.create, 'click', () => s.create());
        on(this.el.invite, 'click', () => this.invite());
        if (this.el.invite && this._canShare()) this.el.invite.querySelector('span').textContent = '邀请朋友';
        on(this.el.join, 'click', () => s.join(this.el.joinInput ? this.el.joinInput.value : ''));
        on(this.el.joinInput, 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); s.join(this.el.joinInput.value); } });
        on(this.el.start, 'click', () => this.start());
        on(this.el.fillBots, 'click', () => s.fillBots());
        on(this.el.botLevel, 'change', () => s.setBotLevel(this.el.botLevel.value));
        on(this.el.leave, 'click', () => this.leave());
        on(this.el.retry, 'click', () => s.retryConnect());
        for (const type of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(type, () => s.touch(), { passive: true });
        this._wireChat();
        this.syncSettings();
    }

    // ================= 设置 =================
    typedName() { return this.el && this.el.name ? this.el.name.value : ''; }

    readSettings(settings) {
        const el = this.el;
        if (!el) return;
        const wasFfa = settings.mode === Config.MODES.FFA;
        if (el.mode) settings.mode = el.mode.value;
        // 混战时胜利条件/友伤控件被禁用并显示固定值，不能回读（含刚从混战切回组队的这一次）
        if (wasFfa || settings.mode === Config.MODES.FFA) return;
        if (el.victory) settings.victory = el.victory.value;
        if (el.ff) settings.friendlyFire = !!el.ff.checked;
    }

    syncSettings() {
        const el = this.el;
        if (!el) return;
        const s = this.session;
        const ffa = s.settings.mode === Config.MODES.FFA;
        // 非房主始终锁定；对局进行中房主也锁定
        const locked = (s.active && !s.isHost) || s.inProgress();
        if (el.mode) { el.mode.value = s.settings.mode; el.mode.disabled = locked; }
        if (el.victory) { el.victory.value = ffa ? Config.VICTORY.LAST_TEAM : s.settings.victory; el.victory.disabled = locked || ffa; }
        if (el.ff) { el.ff.checked = !ffa && !!s.settings.friendlyFire; el.ff.disabled = locked || ffa; }
    }

    // ================= 整体刷新 =================
    render() {
        if (typeof document === 'undefined' || !document.getElementById) return;
        this._renderButtons();
        this._renderRoster('onlineRoster', false);
        this._renderRoster('lobbyRoster', this.session.isHost);
        this._renderLobby();
        this.syncSettings();
    }

    _renderButtons() {
        const el = this.el;
        if (!el) return;
        const s = this.session;
        const show = (node, on) => { if (node) node.classList.toggle('hidden', !on); };
        show(document.getElementById('roomCard'), s.active);
        show(document.getElementById('joinRow'), !s.inRoom);
        show(el.create, !s.inRoom);
        show(el.leave, s.inRoom);
        show(el.start, s.active && s.isHost);
        show(el.botRow, s.canEditBots());
        if (el.botLevel) el.botLevel.value = s.fillLevel();
        if (el.fillBots) el.fillBots.disabled = s.active && s.isHost && s._lineup().length >= 4;
        show(el.retry, s.inRoom && !s.isHost);
        if (el.retry) {
            el.retry.textContent = s.suspended ? '重新连接' : s._joinIssue === 'host-mismatch' ? '仍然加入' : '重试连接';
            el.retry.classList.toggle('btn--primary', !!s.suspended);
        }
        if (el.start) {
            el.start.disabled = !s.canStart();
            el.start.textContent = s.inProgress() ? '对局进行中' : '开始对局';
        }
    }

    /** 名册：每人一行，颜色圆点 + 昵称 + 身份；manage 为真时（房主的房间窗口）附带交换与踢出 */
    _renderRoster(id, manage) {
        const box = document.getElementById(id);
        if (!box) return;
        const s = this.session;
        const make = (tag, className, text = '') => {
            const node = document.createElement(tag);
            node.className = className;
            node.textContent = text;
            return node;
        };
        const button = (label, className, fn) => {
            const b = make('button', className, label);
            b.type = 'button';
            b.addEventListener('click', fn);
            return b;
        };
        const planned = s.active ? s.plannedColors() : [], seats = s.active ? s.seatList() : [];
        // 没变化就不重建：每走一步都会刷新界面，正要点的「踢出」不能被换掉
        const shown = JSON.stringify([seats, planned, manage, s.inProgress(), s.canEditBots(), s.started, s.hostKey, s.key]);
        if (box.dataset.shown === shown) return;
        box.dataset.shown = shown;
        box.replaceChildren(...seats.map((seat, i) => {
            const seatColors = seat.colors.length ? seat.colors : planned[i] || [];
            const row = make('div', 'roster__row' + (seat.online ? '' : ' roster__row--away'));
            const dots = make('span', 'roster__dots');
            dots.append(...(seatColors.length ? seatColors.map(c => make('i', `p${c}`)) : [make('i', 'none')]));
            const colors = seatColors.map(c => Config.PLAYER_COLORS[c].name).join('、');
            const role = [seat.away ? '电脑代下' : seat.bot && Bot.label(Bot.level(seat.bot)), colors || (s.started && !seat.bot ? '观战' : ''),
                seat.key === s.hostKey && '房主', seat.key === s.key && '你', !seat.online && '离线'];
            row.append(dots, make('span', 'roster__name', seat.name || `玩家${i + 1}`), make('span', 'roster__role', role.filter(Boolean).join(' · ')));
            if (manage && seat.key !== s.key) {
                if (!s.inProgress()) row.append(button('换座', 'btn', () => s.swapWithHost(seat.key)));
                if (seat.bot) {
                    if (s.canEditBots()) row.append(button('移除', 'btn btn--danger', () => s.removeBot(seat.key)));
                } else row.append(button('踢出', 'btn btn--danger', () => {
                    Utils.confirmModal(`确定把「${seat.name || '该玩家'}」踢出房间吗？`).then(ok => { if (ok) s.kickParticipant(seat.key); });
                }));
            }
            return row;
        }));
    }

    _renderLobby() {
        const s = this.session;
        const code = document.getElementById('lobbyRoomCode');
        if (code) code.textContent = s.active ? s.roomId : '—';
        const hint = document.getElementById('lobbyHint');
        if (!hint) return;
        const lobby = s.lobbyHint();
        hint.textContent = lobby.text;
        hint.className = 'note' + (lobby.error ? ' note--error' : '');
    }

    setStatus(text, kind) {
        const node = this.el && this.el.status;
        if (!node) return;
        const className = 'note' + (kind === 'error' ? ' note--error' : '');
        node.textContent = text;
        node.className = className;
        if (this.session.active) return;
        // 还没进房（或刚离开）：主页面的联机卡片是收起的，写到开局窗口里
        const hint = document.getElementById('lobbyHint');
        hint.textContent = text === '未联机' ? '' : text;
        hint.className = className;
        if (kind === 'error') Utils.showMessage(text, 'error');
    }

    notify(text) {
        Utils.showMessage(text, 'info');
        this.setStatus(text, 'ok');
    }

    /** 开局。有人不在时先问：直接开的话，他的位置就没了 */
    async start() {
        const s = this.session;
        let choice = false;
        const absent = () => (s.canStart() ? s.absentees() : []).map(p => p.name || '玩家').join('、');
        for (let asked = '', now; (now = absent()) && now !== asked; asked = now) {   // 确认框开着时可能又有人掉线
            const enough = s._lineup().length >= s._minPlayers();   // 不算他也够人，才能直接开
            choice = await Utils.confirmModal(`${now} 不在房间里。可以先让电脑代下，回来后归还座位${enough ? '；直接开局的话，回来可能只能观战' : ''}。`,
                '电脑代下', '再等等', enough ? '直接开局' : '');
            if (!choice) return;
        }
        s.startMatch(choice === true);
    }

    /** 还在局里时先问一句：误点一下，座位就交给电脑了 */
    async leave() {
        const s = this.session, gs = s.gameEngine.gameState;
        const question = () => (!s.inProgress() || !s.myColors.some(c => gs.hasKing(c)) ? null
            : s.isHost && !s.heir() ? '没有别人能接着当房主，离开后这一局就没了。' : '离开后由电脑替你下。用同一个房间号可以回来接着下。');
        for (let asked = null, now; (now = question()) && now !== asked; asked = now) {   // 确认框开着时别人可能走了，后果变了就重新问
            if (!await Utils.confirmModal(now, '离开', '接着下')) return;
        }
        s.leave();
    }

    /** 手机上用系统分享；电脑的系统分享不好用，还是复制链接 */
    _canShare() { return !!navigator.share && matchMedia('(hover:none) and (pointer:coarse)').matches; }

    invite() {
        const url = `${location.origin}${location.pathname}${this.session.inviteQuery()}`;
        if (!this._canShare()) { this._copyLink(url); return; }
        navigator.share({ title: '四人象棋', text: `来下四人象棋，房间号 ${this.session.roomId}`, url })
            .catch(e => { if (e.name !== 'AbortError') this._copyLink(url); });   // AbortError：自己关掉了分享
    }

    _copyLink(text) {
        const manual = () => Utils.confirmModal(`请手动复制邀请链接：\n${text}`, '好', '关闭');
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => Utils.showMessage('邀请链接已复制，发给朋友即可加入', 'success')).catch(manual);
        } else manual();
    }

    // ================= 求和询问 =================
    /**
     * 页内非阻塞询问（不能用 confirm()：后台标签页里会被浏览器直接当“取消”）。
     * @returns {Promise<boolean|null>} null = 提议已作废
     */
    promptDraw(name, undo) {
        this.closeDrawPrompt();
        const $ = id => (typeof document !== 'undefined' && document.getElementById ? document.getElementById(id) : null);
        const box = $('drawPrompt'), text = $('drawPromptText'), ok = $('drawAcceptBtn'), no = $('drawRejectBtn');
        const question = undo ? `『${name}』想悔棋，是否同意？` : `『${name}』提议和棋，是否同意？`;
        if (!box || !text || !ok || !no) return Promise.resolve(confirm(question));   // 无 DOM（测试）时退化
        text.textContent = question;
        box.classList.remove('hidden');
        return new Promise(resolve => {
            const done = value => {
                box.classList.add('hidden');
                ok.removeEventListener('click', yes);
                no.removeEventListener('click', nope);
                this._drawDone = null;
                resolve(value);
            };
            const yes = () => done(true);
            const nope = () => done(false);
            ok.addEventListener('click', yes);
            no.addEventListener('click', nope);
            this._drawDone = done;
        });
    }

    closeDrawPrompt() {
        if (this._drawDone) this._drawDone(null);
    }

    // ================= 聊天 =================
    _wireChat() {
        const QUICK = ['你好', '好棋！', '快走啦', '手下留情', '再来一局', '😂'];
        const EMOJI = ['😀', '😂', '👍', '👎', '🎉', '😭', '😡', '🤔', '👏', '😅', '😎', '🐶', '❤️', '🙏'];
        const { chatInput: input, chatSend: send, chatOpen: open, chatQuick, chatEmoji } = this.el;
        const submit = () => { this.session.sendChat(input ? input.value : ''); if (input) { input.value = ''; input.focus(); } };
        if (open) open.addEventListener('click', () => {
            this.unread = 0; this._updateChatButton();
            if (window.gameInterface) window.gameInterface.openModal('chatModal');
        });
        if (send) send.addEventListener('click', submit);
        if (input) input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
        const chip = (box, label, cls, fn) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = cls; b.textContent = label;
            b.addEventListener('click', fn);
            box.appendChild(b);
        };
        if (chatQuick) QUICK.forEach(t => chip(chatQuick, t, 'chip', () => this.session.sendChat(t)));
        if (chatEmoji) EMOJI.forEach(e => chip(chatEmoji, e, 'chip chip--emoji', () => { if (input) { input.value += e; input.focus(); } }));
    }

    appendChat({ name, color, text, mine }) {
        const log = this.el && this.el.chatLog;
        if (!log) return;
        const line = document.createElement('div');
        line.className = 'chat-line' + (color === null ? '' : ` p${color}`);
        const who = document.createElement('b');
        who.textContent = name;
        line.append(who, `：${text}`);
        log.appendChild(line);
        while (log.childElementCount > 100) log.firstElementChild.remove();
        log.scrollTop = log.scrollHeight;
        const modal = document.getElementById('chatModal');
        if (!mine && modal && modal.classList.contains('hidden')) { this.unread++; this._updateChatButton(); }
    }

    clearChat() {
        if (this.el && this.el.chatLog) this.el.chatLog.textContent = '';
        this.unread = 0;
        this._updateChatButton();
    }

    _updateChatButton() {
        const badge = this.el && this.el.chatBadge;
        if (!badge) return;
        badge.textContent = this.unread > 9 ? '9+' : String(this.unread);
        badge.classList.toggle('hidden', !this.unread);
        this.el.chatOpen.setAttribute('aria-label', this.unread ? `聊天，${this.unread} 条未读` : '聊天');
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = OnlineView;
