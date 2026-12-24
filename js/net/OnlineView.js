// 联机相关的全部 DOM：名册、房主管理、大厅、状态行、聊天、求和询问。
// 只从 session 读数据；来自网络的文本一律用 textContent 写入，不拼 HTML。
class OnlineView {
    constructor(session) {
        this.session = session;
        this.el = null;
        this.unread = 0;
        this._drawDone = null;
    }

    init() {
        if (this.el || typeof document === 'undefined') return;
        const $ = id => document.getElementById(id);
        const s = this.session;
        this.el = {
            name: $('playerNameInput'), mode: $('modeSelect'), victory: $('victorySelect'), ff: $('friendlyFireCheck'),
            create: $('createRoomBtn'), copy: $('copyInviteBtn'), join: $('joinRoomBtn'), joinInput: $('joinRoomInput'),
            status: $('onlineStatus'), roster: $('onlineRoster'), start: $('startOnlineBtn'), leave: $('leaveRoomBtn'),
            retry: $('onlineRetryBtn'), chatOpen: $('chatOpenBtn'), chatLog: $('chatLog'), chatInput: $('chatInput'),
            chatSend: $('chatSendBtn'), chatQuick: $('chatQuick'), chatEmoji: $('chatEmoji')
        };
        const on = (el, type, fn) => { if (el) el.addEventListener(type, fn); };
        const settingsChanged = () => s.onSettingsChanged();
        on(this.el.mode, 'change', settingsChanged);
        on(this.el.victory, 'change', settingsChanged);
        on(this.el.ff, 'change', settingsChanged);
        on(this.el.name, 'change', () => s.rename(this.el.name.value));
        on(this.el.create, 'click', () => s.create());
        on(this.el.copy, 'click', () => this.copyInvite());
        on(this.el.join, 'click', () => s.join(this.el.joinInput ? this.el.joinInput.value : ''));
        on(this.el.joinInput, 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); s.join(this.el.joinInput.value); } });
        on(this.el.start, 'click', () => s.startMatch());
        on(this.el.leave, 'click', () => s.leave());
        on(this.el.retry, 'click', () => s.retryConnect());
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
        this._renderRoster();
        this._renderAdmin();
        this._renderLobby();
        this.syncSettings();
    }

    _renderButtons() {
        const el = this.el;
        if (!el) return;
        const s = this.session;
        const show = (node, on) => { if (node) node.classList.toggle('hidden', !on); };
        show(el.leave, s.active);
        show(el.copy, s.active);
        show(el.create, !s.active);
        show(el.join, !s.active);
        show(el.joinInput, !s.active);
        if (el.create) el.create.disabled = s.active;
        if (el.join) el.join.disabled = s.active;
        show(el.start, s.active && s.isHost);
        show(el.retry, s.active && !s.isHost);
        if (el.start) el.start.disabled = !s.canStart();
    }

    _renderRoster() {
        const s = this.session;
        const seats = s.active ? s.seatList() : [];
        for (const id of ['onlineRoster', 'lobbyRoster']) {
            const box = document.getElementById(id);
            if (!box) continue;
            box.textContent = '';
            const line = text => { const div = document.createElement('div'); div.textContent = text; box.appendChild(div); };
            if (seats.length && !s.isHost) line(`房间内 ${seats.length} 人`);
            seats.forEach((seat, i) => {
                const tags = (seat.key === s.hostKey ? '（房主）' : '') + (seat.key === s.key ? '（你）' : '') + (seat.online ? '' : '（离线）');
                line(`#${i + 1} ${seat.name || `玩家${i + 1}`} ${tags} — ${this._roleOf(seat)}`);
            });
        }
    }

    _roleOf(seat) {
        return seat.colors.length ? seat.colors.map(c => Config.PLAYER_COLORS[c].name).join('+') : '待分配';
    }

    _renderAdmin() {
        const box = document.getElementById('roomAdmin');
        if (!box) return;
        const s = this.session;
        box.textContent = '';
        box.classList.toggle('hidden', !(s.active && s.isHost));
        if (!s.active || !s.isHost) return;
        const canSwap = !s.inProgress();
        const button = (label, cls, fn) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = cls; b.textContent = label;
            b.addEventListener('click', fn);
            return b;
        };
        s.seatList().forEach((seat, i) => {
            if (seat.key === s.key) return;
            const row = document.createElement('div');
            row.className = 'admin-row';
            const name = document.createElement('span');
            name.className = 'admin-name';
            name.textContent = `#${i + 1} ${seat.name || `玩家${i + 1}`} ${seat.online ? '' : '（离线）'} — ${this._roleOf(seat)}`;
            row.appendChild(name);
            if (canSwap) row.appendChild(button('交换', 'mini-btn', () => s.swapWithHost(seat.key)));
            row.appendChild(button('踢出', 'mini-btn mini-btn--danger', () => {
                Utils.confirmModal(`确定把「${seat.name || '该玩家'}」踢出房间吗？`).then(ok => { if (ok) s.kickParticipant(seat.key); });
            }));
            box.appendChild(row);
        });
        if (!box.firstChild) {
            const empty = document.createElement('div');
            empty.className = 'admin-empty';
            empty.textContent = '（暂无其他玩家）';
            box.appendChild(empty);
        }
    }

    _renderLobby() {
        const s = this.session;
        const code = document.getElementById('lobbyRoomCode');
        if (code) code.textContent = s.active ? s.roomId : '—';
        const hint = document.getElementById('lobbyHint');
        if (!hint) return;
        const lobby = s.lobbyHint();
        hint.textContent = lobby.text;
        hint.className = 'online-status' + (lobby.error ? ' online-status--error' : '');
    }

    setStatus(text, kind) {
        const node = this.el && this.el.status;
        if (!node) return;
        node.textContent = text;
        node.className = 'online-status ' + (kind === 'error' ? 'online-status--error' : kind === 'ok' ? 'online-status--ok' : '');
    }

    notify(text) {
        Utils.showMessage(text, 'info');
        this.setStatus(text, 'ok');
    }

    copyInvite() {
        const text = `${location.origin}${location.pathname}${this.session.inviteQuery()}`;
        const manual = () => this.setStatus(`请手动复制邀请链接：${text}`, 'ok');
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => this.setStatus(`邀请链接已复制：${text}`, 'ok')).catch(manual);
        } else manual();
    }

    // ================= 求和询问 =================
    /**
     * 页内非阻塞询问（不能用 confirm()：后台标签页里会被浏览器直接当“取消”）。
     * @returns {Promise<boolean|null>} null = 提议已作废
     */
    promptDraw(name) {
        this.closeDrawPrompt();
        const $ = id => (typeof document !== 'undefined' && document.getElementById ? document.getElementById(id) : null);
        const box = $('drawPrompt'), text = $('drawPromptText'), ok = $('drawAcceptBtn'), no = $('drawRejectBtn');
        const question = `『${name}』提议和棋，是否同意？`;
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
        line.className = 'chat-line ' + (color === null ? '' : Config.PLAYER_COLORS[color].color);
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
        const b = this.el && this.el.chatOpen;
        if (b) b.textContent = this.unread ? `聊天 (${this.unread})` : '聊天';
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = OnlineView;
