/**
 * 测试用的最小 nostr 中继（仅监听本机，零依赖）：支持 REQ / EVENT / CLOSE。
 * 只实现 Trystero 用到的过滤条件（kinds、#x、since），让真实联机库在离线环境里完成信令。
 */
const http = require('http');
const crypto = require('crypto');

function encodeFrame(text) {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n])
    : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
  return Buffer.concat([head, payload]);
}

/** 从缓冲区取一个客户端帧；数据不够返回 null */
function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) { if (buffer.length < 4) return null; length = buffer.readUInt16BE(2); offset = 4; }
  else if (length === 127) { if (buffer.length < 10) return null; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
  return { opcode, text: data.toString(), rest: buffer.subarray(offset + 4 + length) };
}

function createRelay() {
  const clients = new Set();
  const matches = (filter, event) =>
    (!filter.kinds || filter.kinds.includes(event.kind))
    && (!filter.since || event.created_at >= filter.since)
    && (!filter['#x'] || event.tags.some(t => t[0] === 'x' && filter['#x'].includes(t[1])));

  const server = http.createServer((req, res) => res.end());
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client = { socket, subs: new Map() };
    const send = (target, message) => target.socket.write(encodeFrame(JSON.stringify(message)));
    clients.add(client);
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let frame; (frame = decodeFrame(buffer));) {
        buffer = frame.rest;
        if (frame.opcode === 8) { socket.end(); return; }
        if (frame.opcode !== 1) continue;
        const [type, a, ...rest] = JSON.parse(frame.text);
        if (type === 'REQ') { client.subs.set(a, rest); send(client, ['EOSE', a]); }
        else if (type === 'CLOSE') client.subs.delete(a);
        else if (type === 'EVENT') {
          send(client, ['OK', a.id, true, '']);
          for (const other of clients) {
            for (const [id, filters] of other.subs) if (filters.some(f => matches(f, a))) send(other, ['EVENT', id, a]);
          }
        }
      }
    });
    const drop = () => clients.delete(client);
    socket.on('close', drop);
    socket.on('error', drop);
  });
  return server;
}

module.exports = { createRelay };
