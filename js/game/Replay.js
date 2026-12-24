// 对局回放：导出为单行编码文本(.xq4，内含签名防误改)、导入后逐手查看。
// 签名的盐写在公开源码里，只能发现意外改动，不能当作可信来源——导入内容一律按不可信数据校验。
const replaySha256 = typeof module !== 'undefined' && module.exports ? require('../utils/sha256.js') : sha256Hex;

const REPLAY_MAX_CHARS = 1024 * 1024;
const REPLAY_STEP_MS = 900;   // 自动播放时每手的间隔

/** 旧版在非安全上下文（局域网 http）导出的文件用的签名算法，仅用于校验旧文件 */
function cyrb53hex(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

class Replay {
    constructor(gameEngine) {
        this.ge = gameEngine;
        gameEngine.replay = this;
        this.active = false;
        this.moves = [];
        this.eliminations = [];
        this.outOfPlay = [];
        this.rules = null;
        this.start = null;         // 自己摆的开局局面；标准开局为 null
        this.index = 0;
        this.state = null;         // 画面上显示的局面：回放到的那一手
        this.descriptors = [];
        this._auto = null;         // 自动播放的定时器
        this.el = null;
    }

    init() {
        if (this.el || typeof document === 'undefined') return;
        const $ = id => document.getElementById(id);
        this.el = {
            export: $('exportReplayBtn'), import: $('importReplayBtn'), file: $('importReplayInput'),
            text: $('replayText'), copy: $('replayCopyBtn'), paste: $('replayPasteBtn'),
            controls: $('replayBar'), first: $('replayFirstBtn'), prev: $('replayPrevBtn'), next: $('replayNextBtn'),
            last: $('replayLastBtn'), auto: $('replayAutoBtn'), play: $('replayPlayBtn'), exit: $('replayExitBtn'), status: $('replayStatus'), sig: $('replaySig')
        };
        const on = (el, type, fn) => { if (el) el.addEventListener(type, fn); };
        on(this.el.export, 'click', () => this.exportFile());
        on(this.el.copy, 'click', () => this.copyText());
        on(this.el.import, 'click', () => { if (this.el.file) this.el.file.click(); });
        on(this.el.paste, 'click', () => this.importText(this.el.text ? this.el.text.value : ''));
        on(this.el.file, 'change', e => this._onFile(e));
        on(this.el.first, 'click', () => this.goto(0));
        on(this.el.prev, 'click', () => this.goto(this.index - 1));
        on(this.el.next, 'click', () => this.goto(this.index + 1));
        on(this.el.last, 'click', () => this.goto(this.moves.length));
        on(this.el.auto, 'click', () => this.toggleAuto());
        on(this.el.play, 'click', () => this.playFromHere());
        on(this.el.exit, 'click', () => this.exit());
        const labels = { first: '回到开头', prev: '上一步', next: '下一步', last: '跳到结尾', exit: '退出回放' };
        Object.keys(labels).forEach(k => { if (this.el[k]) this.el[k].setAttribute('aria-label', labels[k]); });
    }

    // ---------- 导出 ----------
    /** 当前实时对局的导出文本 <base64(JSON)>.<SHA-256>；没有走子时返回 null */
    exportText(now = new Date()) {
        const gs = this.ge.gameState;
        if (!gs.moveHistory.length) return null;
        const payload = {
            v: 1,
            t: now.toISOString(),
            r: { m: gs.rules.mode, v: gs.rules.victory, f: gs.rules.friendlyFire ? 1 : 0 },
            w: gs.isDraw ? 'draw' : gs.winner,
            g: gs.gamePhase === 'finished' ? 1 : 0,
            moves: gs.moveHistory.map(m => [m.from.x, m.from.y, m.to.x, m.to.y]),
            elim: gs.eliminationLog.map(e => [e.player, e.atMove]),
            rem: gs.outOfPlay,
            s: gs.start || undefined
        };
        const body = btoa(JSON.stringify(payload));   // payload 全为 ASCII
        return body + '.' + this._sign(body);
    }

    exportFile() {
        const now = new Date();
        const text = this.exportText(now);
        if (!text) { Utils.showMessage('还没有走子，无法导出对局', 'warning'); return; }
        const pad = n => String(n).padStart(2, '0');
        const a = document.createElement('a');
        const url = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
        a.href = url;
        a.download = `四人象棋_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.xq4`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        Utils.showMessage('已导出回放', 'success');
    }

    copyText() {
        const text = this.exportText();
        if (!text) { Utils.showMessage('还没有走子，无法导出对局', 'warning'); return; }
        const box = this.el && this.el.text;
        if (box) { box.value = text; box.select(); }
        const manual = () => Utils.showMessage('请长按文本框全选复制回放内容', 'info');
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => Utils.showMessage('回放文本已复制', 'success'), manual);
        } else manual();
    }

    _sign(body) {
        return replaySha256(Config.SIGN_SALT + '|' + body);
    }

    verify(data) {
        if (!data || !data.signature) return false;
        const expected = data.signature.length === 64 ? this._sign(data.body) : cyrb53hex(Config.SIGN_SALT + '|' + data.body);
        return expected === data.signature;
    }

    _setSigStatus(text, kind) {
        if (!this.el || !this.el.sig) return;
        this.el.sig.textContent = text;
        this.el.sig.className = 'note' + (kind === 'bad' ? ' note--error' : kind === 'ok' ? ' note--ok' : '');
    }

    // ---------- 导入 ----------
    _onFile(e) {
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;
        if (file.size > REPLAY_MAX_CHARS) { Utils.showMessage('回放文件过大', 'error'); return; }
        file.text().then(text => this.importText(text), () => Utils.showMessage('读取回放文件失败', 'error'));
    }

    importText(text) {
        if (!String(text).trim()) { Utils.showMessage('请先粘贴回放文本', 'warning'); return; }
        try {
            const data = this.parse(text);
            if (data.signature) {
                if (!this.verify(data)) {
                    this._setSigStatus('校验不通过：内容被改动过，已拒绝导入', 'bad');
                    Utils.showMessage('回放签名不匹配（内容被修改过），已拒绝导入', 'error');
                    return;
                }
                this._setSigStatus('校验通过', 'ok');
            } else {
                this._setSigStatus('无签名（旧格式，无法校验）', 'warn');
                Utils.showMessage('该回放没有签名（可能是旧格式或已被手动编辑），仅供参考', 'warning');
            }
            if (!data.moves.length) { Utils.showMessage('该对局还没有走子记录', 'info'); return; }
            this.enter(data);
        } catch (err) {
            Utils.showMessage('回放解析失败: ' + err.message, 'error');
        }
    }

    parse(text) {
        if (String(text).length > REPLAY_MAX_CHARS) throw new Error('回放内容过大');
        const single = String(text).trim().match(/^([A-Za-z0-9+/=]+)\.([0-9a-f]{8,64})$/);
        const data = single ? this._parseEncoded(single[1], single[2]) : this._parseLegacy(String(text));
        this._validate(data);
        return data;
    }

    _parseEncoded(body, signature) {
        let obj = null;
        try { obj = JSON.parse(atob(body)); } catch (e) { obj = null; }
        if (!obj || !Array.isArray(obj.moves) || !obj.moves.every(Array.isArray)
            || (obj.elim && !(Array.isArray(obj.elim) && obj.elim.every(Array.isArray)))) throw new Error('回放数据解析失败');
        const r = obj.r || {};
        return {
            meta: {},
            moves: obj.moves.map(a => ({ from: [a[0], a[1]], to: [a[2], a[3]] })),
            rules: { mode: r.m, victory: r.v, friendlyFire: !!r.f },
            eliminations: (obj.elim || []).map(a => ({ player: a[0], atMove: a[1] })),
            outOfPlay: obj.rem || [],
            start: obj.s || null,
            signature, body
        };
    }

    /** 旧版多行文本格式 */
    _parseLegacy(text) {
        let body = text;
        let signature = null;
        const nl = body.indexOf('\n');
        if (nl >= 0) {
            const sm = body.slice(0, nl).trim().match(/^签名[:：]\s*(.*)$/);
            if (sm) { signature = sm[1].trim(); body = body.slice(nl + 1); }
        }
        const meta = {};
        const moves = [];
        const eliminations = [];
        let headerSeen = false;
        for (const raw of body.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line) continue;
            if (/^四人象棋对局记录/.test(line)) { headerSeen = true; continue; }
            const m = line.match(/^(\d+)\.\s*\S+\s+\S+\s*\((\d+),(\d+)\)->\((\d+),(\d+)\)/);
            if (m) { moves.push({ from: [+m[2], +m[3]], to: [+m[4], +m[5]] }); continue; }
            const em = line.match(/^淘汰\s+(\S+)\s+(\d+)$/);
            if (em) {
                const idx = Object.keys(Config.PLAYER_COLORS).find(k => Config.PLAYER_COLORS[k].name === em[1]);
                if (idx !== undefined) eliminations.push({ player: +idx, atMove: +em[2] });
                continue;
            }
            const kv = line.match(/^([^:：]+)[:：]\s*(.*)$/);
            if (kv) {
                meta[kv[1].trim()] = kv[2].trim();
                if (kv[1].trim() === '走子数') headerSeen = true;
            }
        }
        if (!moves.length && !headerSeen) throw new Error('不是有效的对局记录');
        const rules = {
            mode: meta['模式'] === '四人混战' ? Config.MODES.FFA : Config.MODES.TEAM,
            victory: meta['胜利条件'] === '仅剩一队' ? Config.VICTORY.LAST_TEAM : Config.VICTORY.ANY_KING,
            friendlyFire: meta['友伤'] === '开'
        };
        return { meta, moves, rules, eliminations, outOfPlay: [], signature, body };
    }

    _validate(data) {
        const color = c => Number.isInteger(c) && c >= 0 && c <= 3;
        const ok = data.moves.every(m => Utils.isValidPosition(m.from[0], m.from[1]) && Utils.isValidPosition(m.to[0], m.to[1]))
            && data.eliminations.every(e => color(e.player) && Number.isInteger(e.atMove) && e.atMove >= 0)
            // 每色最多淘汰一次（回放每一手都要扫一遍这张表）
            && new Set(data.eliminations.map(e => e.player)).size === data.eliminations.length
            && Array.isArray(data.outOfPlay) && data.outOfPlay.every(color)
            && (!data.start || !StartPosition.problem(data.start));
        if (!ok) throw new Error('回放数据含非法内容');
    }

    // ---------- 回放 ----------
    /** 第 index 手之后的局面（按发生顺序叠加走子与淘汰） */
    _stateAt(index, source = this) {
        const gs = new GameState();
        if (source.start) gs.setStart(source.start);
        gs.setRules(source.rules);
        for (const color of source.outOfPlay) gs.removeColor(color);
        const eliminate = atMove => {
            for (const e of source.eliminations) if (e.atMove === atMove) gs.eliminatePlayer(e.player);
            if (!gs.hasKing(gs.currentPlayer)) gs.nextPlayer();   // 正轮到的人出局了：换下一家
        };
        eliminate(0);
        for (let k = 0; k < index; k++) {
            const { from, to } = source.moves[k];
            if (!gs.movePiece(from[0], from[1], to[0], to[1])) throw new Error(`第 ${k + 1} 手与局面不符`);
            eliminate(k + 1);
        }
        return gs;
    }

    enter(data) {
        if (!data || !data.moves || !data.moves.length) return;
        const source = {
            moves: data.moves,
            eliminations: data.eliminations || [],
            outOfPlay: data.outOfPlay || [],
            rules: data.rules || Config.DEFAULT_RULES,
            start: data.start || null
        };
        // 先全程走一遍：非法数据在此抛出，正在看的回放保持原样
        const descriptors = this._stateAt(source.moves.length, source).moveHistory;
        if (this.ge.overlay && this.ge.overlay !== this) this.ge.overlay.exit();
        Object.assign(this, source, { descriptors });
        const br = this.ge.boardRenderer;
        br.cancelPremove();
        this.ge.gameState.selectedPiece = null;
        this.active = true;
        br.setEnabled(false);
        this.goto(0);
        if (this.el) {
            if (this.el.controls) this.el.controls.classList.remove('hidden');
            if (this.el.export) this.el.export.disabled = true;
            if (this.el.import) this.el.import.disabled = true;
        }
        if (window.gameInterface) window.gameInterface.closeReplay();
        Utils.showMessage('已载入回放，可逐手查看', 'success');
    }

    /** 自动播放 / 暂停；已在末尾则从头放起 */
    toggleAuto() {
        if (this._auto) { this._stopAuto(); return; }
        if (this.index === this.moves.length) this.goto(0);
        this._auto = setInterval(() => {
            this._show(this.index + 1);
            if (this.index === this.moves.length) this._stopAuto();
        }, REPLAY_STEP_MS);
        if (this.el) this.el.auto.textContent = '暂停';
    }

    _stopAuto() {
        clearInterval(this._auto);
        this._auto = null;
        if (this.el) this.el.auto.textContent = '播放';
    }

    /** 跳到某一手；自动播放随之停下 */
    goto(index) {
        if (!this.active) return;
        this._stopAuto();
        this._show(index);
    }

    _show(index) {
        this.index = Math.max(0, Math.min(index, this.moves.length));
        this.state = this._stateAt(this.index);
        const br = this.ge.boardRenderer;
        br.gameState = this.state;
        br.renderPieces();
        this.ge.updateUI();
        if (this.el && this.el.status) {
            const last = this.index > 0 ? this.descriptors[this.index - 1] : null;
            this.el.status.textContent = `${this.index} / ${this.moves.length} · ${last ? Notation.format(last) : '初始局面'}`;
        }
        this._renderMoveList();
    }

    /** 在“走子记录”面板列出走法，高亮当前步，点击跳转 */
    _renderMoveList() {
        if (typeof document === 'undefined') return;
        const el = document.getElementById('moveHistory');
        if (!el) return;
        el.innerHTML = this.descriptors.map((d, i) => {
            const mark = i + 1 === this.index ? ' replay-move--active' : (i + 1 < this.index ? ' replay-move--past' : '');
            return `<div class="replay-move${mark} p${d.player}" data-idx="${i + 1}">`
                + `${i + 1}. ${Utils.escapeHtml(Notation.format(d))}</div>`;
        }).join('');
        el.querySelectorAll('.replay-move').forEach(node => {
            node.addEventListener('click', () => this.goto(Number(node.dataset.idx)));
        });
        // 只滚动列表本身：scrollIntoView 会连页面一起滚，手机上棋盘会被滚出屏幕
        const cur = el.querySelector('.replay-move--active');
        if (!cur) return;
        const row = cur.getBoundingClientRect(), box = el.getBoundingClientRect();
        if (row.top < box.top) el.scrollTop += row.top - box.top;
        else if (row.bottom > box.bottom) el.scrollTop += row.bottom - box.bottom;
    }

    exit() {
        if (!this.active) return;
        this._stopAuto();
        this.active = false;
        const br = this.ge.boardRenderer;
        br.gameState = this.ge.gameState;
        br.renderPieces();
        this.ge.updateUI();
        this.ge.updateMoveHistory();
        if (this.el) {
            if (this.el.controls) this.el.controls.classList.add('hidden');
            if (this.el.export) this.el.export.disabled = !this.ge.gameState.moveHistory.length;
            if (this.el.import) this.el.import.disabled = false;
            if (this.el.status) this.el.status.textContent = '';
        }
        Utils.showMessage('已退出回放', 'info');
    }

    /** 把正在看的这一手当作开局局面，去开局窗口选谁来下 */
    playFromHere() {
        if (this.ge.session.inRoom) { Utils.showMessage('联机房间里不能换开局局面，离开房间后再从这里接着下', 'warning'); return; }
        const start = StartPosition.of(this.state), { rules } = this.state;
        const problem = StartPosition.problem(start, rules.mode);
        if (problem) { Utils.showMessage(`这一手不能接着下：${problem}`, 'warning'); return; }
        this.exit();
        window.gameInterface.useStart(StartPosition.isStandard(start) ? null : start, rules);
    }
}

if (typeof module !== 'undefined' && module.exports) module.exports = Replay;
