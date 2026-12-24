// 应用设置：深色模式 / 音效 / 震动 / 棋盘皮肤（持久化到 localStorage，自动保存）
class Settings {
    constructor() {
        this.KEY = 'chess4p_settings';
        this.data = Object.assign({ sound: true, vibrate: true, skin: 'wood' }, this._load());
        this._bound = false;
        this.el = null;
    }

    _load() { try { return JSON.parse(localStorage.getItem(this.KEY) || '{}') || {}; } catch (e) { return {}; } }
    _save() { try { localStorage.setItem(this.KEY, JSON.stringify(this.data)); } catch (e) { /* ignore */ } }

    /** 玩家选过的主题；没选过就跟随系统 */
    get theme() { return this.data.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); }
    get soundEnabled() { return !!this.data.sound; }
    get vibrateEnabled() { return !!this.data.vibrate; }
    get skin() { return ['wood', 'jade', 'ink', 'lake'].includes(this.data.skin) ? this.data.skin : 'wood'; }

    init() {
        this.apply();
        if (this._bound || typeof document === 'undefined') return;
        this._bound = true;
        const $ = id => document.getElementById(id);
        this.el = { dark: $('settingDark'), sound: $('settingSound'), vibrate: $('settingVibrate'), skin: $('settingSkin'), open: $('settingsOpenBtn') };
        if (this.el.dark) {
            this.el.dark.checked = this.theme === 'dark';
            this.el.dark.addEventListener('change', () => this.setTheme(this.el.dark.checked ? 'dark' : 'light'));
            matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
                this.apply();
                this.el.dark.checked = this.theme === 'dark';
            });
        }
        if (this.el.sound) {
            this.el.sound.checked = this.soundEnabled;
            this.el.sound.addEventListener('change', () => this.setSound(this.el.sound.checked));
        }
        if (this.el.vibrate) {
            // 电脑和苹果设备震不了，不显示这一项
            if (navigator.vibrate && matchMedia('(any-pointer:coarse)').matches) this.el.vibrate.closest('.switch').classList.remove('hidden');
            this.el.vibrate.checked = this.vibrateEnabled;
            this.el.vibrate.addEventListener('change', () => { this.data.vibrate = this.el.vibrate.checked; this._save(); });
        }
        if (this.el.skin) {
            for (const radio of this.el.skin.querySelectorAll('input')) radio.checked = radio.value === this.skin;
            this.el.skin.addEventListener('change', e => this.setSkin(e.target.value));
        }
        if (this.el.open && window.gameInterface) {
            this.el.open.addEventListener('click', () => window.gameInterface.openModal('settingsModal'));
        }
    }

    apply() {
        if (typeof document === 'undefined') return;
        const root = document.documentElement;
        if (root && root.setAttribute) {
            root.setAttribute('data-theme', this.theme);
            root.setAttribute('data-skin', this.skin);
        }
        if (window.sound && window.sound.setEnabled) window.sound.setEnabled(this.soundEnabled);
    }

    setTheme(v) { this.data.theme = v === 'dark' ? 'dark' : 'light'; this.apply(); this._save(); }
    setSound(v) { this.data.sound = !!v; this.apply(); this._save(); }
    setSkin(v) { this.data.skin = ['wood', 'jade', 'ink', 'lake'].includes(v) ? v : 'wood'; this.apply(); this._save(); }
}

if (typeof module !== 'undefined' && module.exports) module.exports = Settings;
