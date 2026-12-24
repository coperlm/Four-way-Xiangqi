/**
 * E2E 专用“假 Trystero”（测试驱动拦截联机库请求后返回本文件，不进生产）。
 *
 * 目的：让多个**真实浏览器标签页/上下文**在**离线**情况下互相连通，从而可以在真
 * DOM/真事件环境下跑联机流程，而不依赖公共中继与真实网络。
 *
 * 消息不走页面之间直连，而是交给 CDP 驱动（test/e2e/run.js）中转：
 *   页面 → __cdpSend(binding) → 驱动 → 其它页面 window.__t.*
 * 每次页面加载生成一个新的 selfId（与真实 Trystero 一致）。
 */
var Trystero = Object.assign({}, Trystero, (function () {
  const selfId = 'peer-' + Math.random().toString(36).slice(2, 10);
  const rooms = {};

  function send(m) { try { window.__cdpSend(JSON.stringify(m)); } catch (e) { /* 驱动未接上 */ } }

  function makeRoom(roomId) {
    const r = { actions: new Map(), peers: new Set(), room: null };
    rooms[roomId] = r;
    const room = {
      selfId,
      // 模拟传输没有 DTLS 证书，指纹为空
      getPeers() { const o = {}; r.peers.forEach(id => { o[id] = {}; }); return o; },
      makeAction(name) {
        const act = {
          onMessage: null,
          send(data, opts) { send({ t: 'msg', roomId, action: name, data, target: (opts && opts.target) || null }); }
        };
        r.actions.set(name, act);
        return act;
      },
      onPeerJoin: null,
      onPeerLeave: null,
      leave() { send({ t: 'leave', roomId }); r.peers.clear(); return Promise.resolve(); }
    };
    r.room = room;
    send({ t: 'join', roomId, peer: selfId });
    return room;
  }

  // 供驱动调用
  window.__t = {
    peerJoin(roomId, id) { const r = rooms[roomId]; if (r) { r.peers.add(id); if (r.room && r.room.onPeerJoin) r.room.onPeerJoin(id); } },
    peerLeave(roomId, id) { const r = rooms[roomId]; if (r) { r.peers.delete(id); if (r.room && r.room.onPeerLeave) r.room.onPeerLeave(id); } },
    msg(roomId, action, data, from, target) {
      const r = rooms[roomId]; if (!r) return;
      const a = r.actions.get(action);
      if (a && typeof a.onMessage === 'function') a.onMessage(data, { peerId: from });
    }
  };

  return { selfId, joinRoom: (config, roomId) => makeRoom(roomId) };
})());
