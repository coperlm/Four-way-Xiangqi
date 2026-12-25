# Four-way-Xiangqi

纯前端的支持1-4人的变体中国象棋，支持免服务器联机（基于WebRTC P2P+Trystero），已部署到 GitHub Pages。

![](assets/images/Screenshot-pc.jpg)

<img src="assets/images/Screenshot-pe.jpg" width="50%">

## 功能

- **两种对局方式**：`本地对战`（同一设备轮流操作四个颜色）、`联机对战`（创建房间后，用邀请链接或房间号加入）。
- **电脑对手**：分初、中、高三档，组队和混战都能用。本地对战时每个颜色都能换成电脑；联机时房主可以用电脑补满空位，之后进来的朋友会接替电脑（组队时优先和房主同队）。
- **两种对战模式**：`两两组队`（红蓝 vs 绿黑，对角线是队友）、`四人混战`（各自为战，按死亡顺序排 1–4 名）。
- **胜利条件**：`吃将任意一方即结束`（默认）/ `仅剩一队`。
- **友伤**：可开关`允许吃队友棋子`。
- **求和**：对局中可提议和棋（本地直接和；联机需其余玩家全部同意）。对方全是电脑时由电脑按形势决定。连续 60 手没有吃子时提醒可以求和，不强制判和。
- **回合提醒**：轮到自己时标签页标题变成「轮到你了」，页面在后台时响一声，安卓手机联机时震动（可关）；对局中保持屏幕常亮，10 分钟没有动静后恢复自动熄屏。
- **悔棋 / 吃子**：可多次悔棋，联机时要在线的对手同意；每次记入独立的「悔棋记录」；四角的玩家卡显示昵称、剩余与被吃棋子、是否轮到他。
- **设置**：深色模式（没选过时跟随系统）、音效（默认开启）、震动（安卓）、棋盘皮肤（木色 / 青玉 / 墨玉 / 湖蓝），自动保存。
- **记谱**：走子显示为两位数字坐标（如 `95` 即第 9 列第 5 行；10×10 下每位都是一位数，无需分隔符）。
- **自己摆棋**：本地对战可以自由摆一个局面再开始（残局、让子），棋子只能放在按规则走得到的位置；也可以从回放的任意一手接着下。
- **对局回放**：导出为单行编码，导入后列出走法、逐手查看、可点击跳转。
- **联机容错**：房主刷新自动续局；房主主动离开时立即由另一位玩家接任，突然掉线则约 20 秒后由仍在线的玩家接任，还没开局、或其他人都刷新过页面时也一样（除自己外没有其他玩家在线时不接任，等房主回来）；再来一局时有人不在，可以先由电脑代下；中途离开或轮到时离线满 90 秒的玩家由电脑代下，回来后归还座位；一局结束后 10 分钟没有操作会自动断开以节省中继流量，点一下即可连回。
- **响应式**：棋盘按屏幕尽量放大；电脑和手机横屏左右布局、整页不滚动，手机竖屏上下排列。
- **安装到手机（PWA）**：安卓用 Chrome 打开网页后选“安装应用 / 添加到主屏幕”，或在“设置”里点“安装到桌面”；装好后本地对战可离线使用。
- **预备走子（联机且四个座位坐满，含电脑）**：还没轮到你时，可先点自己的子再点目标格（紫色虚线框）；轮到你时自动执行，若那时已不合法或会让你被将军则自动取消。

## 联机对战（免服务器）
1. 项目已部署到 [GitHub Pages](https://coperlm.github.io/Four-way-Xiangqi/)。
2. 一人点 **新游戏 → 联机对战 → 创建房间**，点 **邀请朋友**（电脑上是 **复制邀请链接**）发给其他人。
3. 其他人 **打开该邀请链接**（`...?room=xxxx`）即自动加入房间。
4. 房主选 **对战模式 / 胜利条件 / 友伤**，点 **开始对局**。

## 规则

- 棋盘 10×10，中间横竖两条"楚河汉界"为分隔线（不可落子）；四角 5×5 为四家区域（红左下 / 蓝右上 / 绿右下 / 黑左上）。
- 棋子走法同传统象棋：帅/将（九宫直一格）、士/仕（九宫斜一格）、相/象（走田不过河、塞象眼）、马（走日、蹩马腿）、车（直线）、炮（隔一子吃）、兵/卒（**未过河只前进，过河后可前进+侧移，永不后退**；每个兵朝向由初始位置固定）。
- **命名**：红+蓝用「帅/士/相/兵」，绿+黑用「将/仕/象/卒」。
- **将军不强制应对**：被将军时仍可自由走子；若所选走法走完后本方仍/会被将军，会弹窗二次确认（能解将的走法不弹窗）。只有「将/帅被吃」或「困毙（完全无子可动）」才出局；本变体不采用「将帅照面」规则。
- 详见游戏内「游戏规则」。

## 对局回放

- 导出：`记录 → 导出文件`，得到一个单行编码文件 `.xq4`；也可「复制本局」得到一段文本直接分享。
- 导入：`记录 → 导入文件`，或粘贴后点「从文本导入」；操作按钮换成回放控制条，可逐手查看，也可点走子记录跳转。
- 文件内含加盐哈希签名：文件被改动过会校验失败、直接拒绝导入。

## 项目架构

```
index.html                 # 页面 + 弹窗
manifest.json              # PWA 清单
service-worker.js          # 整包缓存、离线可用、新版本提示后更新
styles/style.css           # 全部样式（颜色变量/棋盘皮肤/布局/弹窗）
assets/board/grain.webp    # 棋盘木纹（可无缝平铺，各皮肤共用）
assets/fonts/              # 棋子与标题用的楷体子集及其授权
js/
  boot.js                  # 最先执行：提前应用主题与棋盘皮肤
  utils/Config.js          # 棋盘/角色/命名/规则常量
  utils/Utils.js           # 工具函数
  utils/sha256.js          # SHA-256
  utils/Sound.js           # 音效
  utils/GameStatePersistence.js  # 本地存档（含规则）
  board/CoordinateMapper.js  # 坐标换算
  board/PieceManager.js    # 棋子管理
  board/BoardRenderer.js   # 棋盘渲染与交互
  game/GameState.js        # 棋盘状态、规则数据、淘汰与排名
  game/RuleValidator.js    # 走法合法性
  game/GameEngine.js       # 流程编排（UI/胜负/历史）
  game/Replay.js           # 回放导出/导入/校验
  game/StartPosition.js    # 自己摆的开局局面：能放在哪、局面检查
  ai/Bot.js                # 电脑棋手：选步（alpha-beta 搜索，自己和队友算一边）
  ai/BotDriver.js          # 电脑何时走：延时、暂停、求和时等待；联机由房主运行
  net/turn.json            # TURN 凭据（构建时生成，不入库）
  net/protocol.js          # 联机消息协议
  net/OnlineView.js        # 联机界面
  net/OnlineSession.js     # 联机（Trystero P2P，房主权威）
  ui/GameInterface.js      # 界面与弹窗
  ui/BoardEditor.js        # 摆棋
  ui/Notation.js           # 记谱
  ui/Attention.js          # 轮到自己时的提醒、对局中保持亮屏
  ui/Settings.js           # 设置
  main.js                  # 入口
  pwa.js                   # Service Worker 注册与“安装到桌面”
vendor/trystero.nostr.iife.js  # 打包后的 Trystero（无需 CDN，首次联机时加载）
server.js                  # 局域网静态服务器（可选）
tools/runtime-assets.js    # 运行时资源清单（服务器与构建脚本共用）
tools/stage-site.js        # 构建 .site/（合并压缩、写缓存清单、校验引用完整）
tools/inject-ice.js        # 构建时把 TURN 凭据写成 js/net/turn.json，并校验格式
tools/build-vendor.js      # 重建 vendor/trystero.nostr.iife.js（版本已锁定，含时钟校正补丁）
tools/check-relays.js      # 检查联机信令中继是否可用
test/                      # Node 测试 + test/e2e/ 真浏览器多端测试
.github/workflows/         # PR 检查、Pages 部署、打标签发版
```

## 开发

需要 **Node.js ≥ 22**。

```bash
npm ci                 # 安装开发依赖（网页本身零运行时依赖）
npm run serve          # 本地服务器 http://localhost:8080
npm test               # Node 测试
npm run e2e            # 真浏览器多端测试（需要 Chromium，可用 CHROME=/path/to/chrome 指定）
npm run e2e:p2p        # 同上，但走真实联机库 + WebRTC（信令用本机测试中继，不连公网）
npm run check:relays   # 检查联机用的公共中继是否还能转发（会连公网）
npm run stage:site     # 构建线上产物到 .site/（先跑一次 npm run inject:ice）
SITE_ROOT=.site npm run e2e   # 用构建产物跑真浏览器测试，并加测缓存与更新
```

`serve` 直接跑源码，不缓存，改完刷新即可。新增页面脚本时在 `index.html` 里加一行 `<script defer>`，构建会按顺序合并。

`serve` 也能让同一局域网的手机访问，但 `http://` 的局域网地址不是安全上下文，**那样打开时无法联机**（需要 HTTPS 或 `localhost`）。

### 棋子字体

棋子、标题和横幅用的是[霞鹜文楷](https://github.com/lxgw/LxgwWenKai)（SIL OFL 1.1）的子集，只含用到的几十个字，约 9 KB。界面里新增楷体字时要重新生成，否则新字会显示成别的字体：

```bash
# 需要 fonttools 与 brotli；LXGWWenKai-Medium.ttf 从霞鹜文楷的 Release 下载
pyftsubset LXGWWenKai-Medium.ttf --flavor=woff2 --layout-features= --no-hinting \
  --text="帅将士仕相象马车炮兵卒楚河汉界四人象棋将军困毙将死将帅被吃红蓝绿黑方队获胜和棋对局结束" \
  --output-file=assets/fonts/chess-kai.woff2
```

### 联机信令中继

玩家通过公共 nostr 中继互相找到对方，列表在 `js/utils/Config.js` 的 `RELAYS`。公共中继会陆续停运，联机变慢或找不到房主时先跑 `npm run check:relays`；候选中继可以直接跟在后面测试：`npm run check:relays -- wss://…`。GitHub 每周也会自动检查一次，可用的不到 8 个时开一个 issue 提醒，恢复后自动关闭。替换时保留几个旧的，新旧页面才能互通。

### TURN 中继凭据

不配置时只用 STUN，部分跨运营商网络会连不上。凭据是一个 ICE 服务器数组，来源二选一（环境变量优先）：

- 环境变量 / GitHub Secret `CHESS4P_TURN_JSON`：`[{"urls":"turn:host:443","username":"…","credential":"…"}]`
- 仓库根目录的 `Metered.txt`：Metered 控制台给的 snippet 原样保存（已在 `.gitignore`）

`serve` / `e2e` 会自动生成 `js/net/turn.json`；来源格式不对会直接报错退出。

网页要连中继就必须拿到凭据，所以它对任何访问者都可见，藏不住。被抄走的后果是中继流量被别人用掉；看不到对局内容（全程端到端加密），也动不了 Metered 账号。用量异常时到 Metered 控制台新建一份凭据、更新 `CHESS4P_TURN_JSON` 并重新部署，再删掉旧的。

列表里要有 `?transport=tcp` 或 `turns:` 地址：网页只用这两种中继（UDP 中继丢包时落子会卡几秒），只有 UDP 地址时才用 UDP。

### 发版

用 `npm version x.y.z --no-git-tag-version` 改版本号（同时更新 `package.json` 与 `package-lock.json`），推到 `main`，即自动打标签并创建 Release。

最初版本是 [coperlm](https://github.com/coperlm) 和他的小笨模型写的，然后一大堆bug，最后修不好了然后只能暂时扔一边了；于 2026/10/04 使用 Qwen 3.8 Max 大范围重构，使用 DeepSeek V4.1flash 完善细节并修复 bug，最终于 2026/10/06 完成 `v2.2.0` 可用版本。

欢迎 Pr 和 Issue。

## 许可

MIT
