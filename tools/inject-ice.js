/**
 * 生成 js/net/turn.json —— TURN 中继的 ICE 服务器列表，**该文件不入库**（见 .gitignore）。
 * 运行: npm run inject:ice   （npm run serve / e2e 也会自动前置执行）
 *
 * GitHub Pages 是纯静态站，没有服务端，凭据只能在部署时写进产物。来源二选一：
 *   1) CI：GitHub Secret `CHESS4P_TURN_JSON`（值是 Metered 给的数组字面量，从 '[' 到 ']'）
 *   2) 本地：仓库根的 `Metered.txt`（Metered 控制台的 RTCConfiguration snippet 原样保存）
 * 来源可以是 JSON，也可以是 JS 字面量（不带引号的键、单引号、尾逗号、注释）。这里只做解析
 * （不 eval）并校验结构。来源非空但不合法 → 退出码 1；没有任何来源 → 写空列表。
 *
 * 产物里的凭据任何访问者都能看到，被抄走只会多消耗中继流量。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'js/net/turn.json');
const LOCAL_SRC = path.join(ROOT, 'Metered.txt');

// 依次为：行注释、块注释、双引号串、单引号串、标识符、数字、其它单个字符
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|[A-Za-z_$][\w$]*|-?\d+(?:\.\d+)?|\S/g;

const ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\n': '', '\r': '', '\r\n': '' };

/** JS 字符串字面量的值（只解转义，不执行代码）；含认不出的转义返回 null */
function decodeString(literal) {
  let ok = true;
  const value = literal.slice(1, -1).replace(
    /\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|(0(?!\d))|(\r\n|[\s\S]))/g,
    (m, x, braced, u, nul, c) => {
      if (nul) return '\0';
      if (c !== undefined) {
        // 写坏的 \x、\u 和八进制：宁可报错，也不能悄悄改掉凭据
        if (/[xu0-9]/.test(c)) ok = false;
        return ESCAPES[c] ?? c;
      }
      const code = parseInt(x || braced || u, 16);
      if (code > 0x10ffff) { ok = false; return ''; }
      return String.fromCodePoint(code);
    });
  return ok ? value : null;
}

/** 取出文本里第一个数组字面量并解析；不合法返回 null */
function parseArrayLiteral(text) {
  const tokens = (text.match(TOKEN) || []).filter(t => !t.startsWith('//') && !t.startsWith('/*'));
  const start = tokens.indexOf('[');
  if (start < 0) return null;

  const json = [];
  let depth = 0;
  let i = start;
  for (; i < tokens.length; i++) {
    let t = tokens[i];
    if (t.length > 1 && (t[0] === "'" || t[0] === '"')) {
      const value = decodeString(t);
      if (value === null) return null;
      t = JSON.stringify(value);
    } else if (/^[A-Za-z_$]/.test(t) && tokens[i + 1] === ':') {
      t = `"${t}"`;
    } else if ((t === ']' || t === '}') && json[json.length - 1] === ',') {
      json.pop(); // 尾逗号
    }
    json.push(t);
    if (t === '[' || t === '{') depth++;
    else if ((t === ']' || t === '}') && --depth === 0) break;
  }
  // 整个来源本身就是数组时，后面不该还有内容（多写一个 ']' 会悄悄丢掉后半段）
  if (start === 0 && tokens.slice(i + 1).some(t => t !== ';')) return null;

  try {
    return JSON.parse(json.join(' '));
  } catch (e) {
    return null; // 不透出 e.message：里面会带凭据片段
  }
}

/** 校验并规整为 RTCIceServer 列表；任一条目不合法返回 null */
function toIceServers(list) {
  if (!Array.isArray(list)) return null;
  const servers = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') return null;
    const { urls, username, credential } = item;
    const all = [].concat(urls);
    if (!all.length || !all.every(u => typeof u === 'string' && /^(stun|turn)s?:\S+$/i.test(u))) return null;
    const isTurn = all.some(u => /^turns?:/i.test(u));
    for (const value of [username, credential]) {
      if (value !== undefined && typeof value !== 'string') return null;
      if (isTurn && !value) return null; // TURN 缺凭据时 new RTCPeerConnection 直接抛错
    }
    servers.push({ urls, username, credential });
  }
  return servers;
}

function readSource() {
  const env = (process.env.CHESS4P_TURN_JSON || '').trim();
  if (env) return { text: env, from: 'CHESS4P_TURN_JSON' };
  try {
    const t = fs.readFileSync(LOCAL_SRC, 'utf8').trim();
    if (t) return { text: t, from: 'Metered.txt' };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return null;
}

function write(servers) {
  fs.writeFileSync(OUT, JSON.stringify(servers) + '\n');
}

function fail(...lines) {
  console.error('[inject-ice] ✗ ' + lines.join('\n  '));
  process.exit(1);
}

const isTurn = server => [].concat(server.urls).some(u => /^turns?:/i.test(u));

function main() {
  const source = readSource();
  if (!source) {
    write([]);
    console.log('[inject-ice] 未配置 TURN 凭据 → 写入空列表（仅用 STUN）。');
    return;
  }

  const servers = toIceServers(parseArrayLiteral(source.text));
  if (!servers) {
    fail(`${source.from} 不是合法的 ICE 服务器列表（内容未打印）。`,
      '需要形如 [{ "urls": "turn:host:443", "username": "…", "credential": "…" }] 的数组。');
  }

  write(servers);
  console.log(`[inject-ice] 已从 ${source.from} 写入 ${servers.length} 条 ICE 服务器 → js/net/turn.json（未打印凭据）`);
  if (!servers.some(isTurn)) console.warn('[inject-ice] ⚠ 列表里没有 turn/turns 条目，跨运营商网络可能连不上。');
}

main();
