// DeltaForce Zero Dam - Zero-Dependency Multi-Room Cloud WebSocket + UDP LAN Server
// Supports Render / Railway / Fly.io / Aliyun / Tencent Cloud VPS & PC!
// Usage: node server.js [port]   (or PORT env var on cloud platforms)
'use strict';

const http = require('http');
const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');

const PORT = parseInt(process.argv[2] || process.env.PORT || '8765', 10);
const LAN_PORT = 8766;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_ROOM_PLAYERS = 6;

let nextClientId = 1;
const allClients = new Map(); // id -> client
const rooms = new Map();      // roomCode (6 digits) -> { code, hostId, mode, mapId, mapTheme, clients: Map }

function getLocalIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name]) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return '127.0.0.1';
}

function generateRoomCode() {
  for (let tries = 0; tries < 50; tries++) {
    const code = String(100000 + Math.floor(Math.random() * 900000));
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-6);
}

function encodeWsFrame(text, opcode) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  const op = opcode || 0x81;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = op;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = op;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = op;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJson(client, obj) {
  if (!client || !client.socket || client.socket.destroyed) return;
  try {
    client.socket.write(encodeWsFrame(JSON.stringify(obj)));
  } catch (e) {}
}

function broadcastRoom(room, obj, excludeId) {
  if (!room) return;
  const frame = encodeWsFrame(JSON.stringify(obj));
  for (const c of room.clients.values()) {
    if (excludeId && c.id === excludeId) continue;
    if (!c.socket.destroyed) {
      try { c.socket.write(frame); } catch (e) {}
    }
  }
}

function broadcastRoomState(room) {
  if (!room) return;
  const list = [];
  for (const c of room.clients.values()) {
    list.push({
      id: c.id,
      name: c.name,
      operatorId: c.operatorId || 'dwolf',
      isHost: c.id === room.hostId
    });
  }
  broadcastRoom(room, {
    type: 'room_state',
    roomCode: room.code,
    hostId: room.hostId,
    mode: room.mode,
    mapId: room.mapId,
    mapTheme: room.mapTheme,
    players: list
  });
}

function leaveCurrentRoom(client) {
  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  client.roomCode = null;
  if (!room) return;
  room.clients.delete(client.id);
  if (room.clients.size === 0) {
    rooms.delete(room.code);
    console.log(`[ROOM ${room.code}] Closed (empty). Active rooms: ${rooms.size}`);
    return;
  }
  if (room.hostId === client.id) {
    const next = room.clients.keys().next();
    room.hostId = next.done ? null : next.value;
  }
  broadcastRoomState(room);
}

function joinOrCreateRoom(client, code, createIfMissing, opts) {
  leaveCurrentRoom(client);
  let room = rooms.get(code);
  if (!room) {
    if (!createIfMissing) {
      sendJson(client, { type: 'error', msg: `房间号 ${code} 不存在或已解散！` });
      return;
    }
    room = {
      code,
      hostId: client.id,
      mode: (opts && opts.mode) || 'squad',
      mapId: (opts && opts.mapId) || 'zerodam',
      mapTheme: (opts && opts.mapTheme) || 'normal',
      clients: new Map()
    };
    rooms.set(code, room);
    console.log(`[ROOM ${code}] Created by ${client.name} (${room.mapId}/${room.mode}). Rooms: ${rooms.size}`);
  }
  if (room.clients.size >= MAX_ROOM_PLAYERS) {
    sendJson(client, { type: 'error', msg: `房间 ${code} 人数已满（上限 ${MAX_ROOM_PLAYERS} 人）` });
    return;
  }
  room.clients.set(client.id, client);
  client.roomCode = code;
  if (!room.hostId || !room.clients.has(room.hostId)) room.hostId = client.id;
  sendJson(client, {
    type: 'welcome',
    id: client.id,
    isHost: client.id === room.hostId,
    roomCode: room.code,
    mode: room.mode,
    mapId: room.mapId,
    mapTheme: room.mapTheme
  });
  console.log(`[+] ${client.name} (${client.id}) joined room ${code}. Room size: ${room.clients.size}`);
  broadcastRoomState(room);
}

function handleMessage(client, rawText) {
  let msg;
  try { msg = JSON.parse(rawText); } catch (e) { return; }

  if (msg.type === 'ping') {
    sendJson(client, { type: 'pong', ts: Date.now() });
    return;
  }

  if (msg.type === 'create_room') {
    client.name = String(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || 'dwolf');
    const code = generateRoomCode();
    joinOrCreateRoom(client, code, true, {
      mode: msg.mode || 'squad',
      mapId: msg.mapId || 'zerodam',
      mapTheme: msg.mapTheme || 'normal'
    });
    return;
  }

  if (msg.type === 'join_room') {
    client.name = String(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || 'dwolf');
    const code = String(msg.roomCode || '').replace(/\D/g, '').slice(0, 6);
    if (code.length !== 6) {
      sendJson(client, { type: 'error', msg: '请输入正确的 6 位数字房间号！' });
      return;
    }
    joinOrCreateRoom(client, code, false);
    return;
  }

  // Legacy LAN / quick-join fallback (uses shared room '000000' if no roomCode specified)
  if (msg.type === 'join') {
    client.name = String(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || 'dwolf');
    const code = msg.roomCode ? String(msg.roomCode).replace(/\D/g, '').slice(0, 6) : '000000';
    joinOrCreateRoom(client, code || '000000', true, { mode: msg.mode, mapId: msg.mapId, mapTheme: msg.mapTheme });
    return;
  }

  const room = client.roomCode ? rooms.get(client.roomCode) : null;
  if (!room) return;

  if (msg.type === 'update_room_cfg' && client.id === room.hostId) {
    if (msg.mode) room.mode = msg.mode;
    if (msg.mapId) room.mapId = msg.mapId;
    if (msg.mapTheme) room.mapTheme = msg.mapTheme;
    broadcastRoomState(room);
  } else if (msg.type === 'start_match') {
    if (client.id !== room.hostId) return;
    const players = [];
    for (const c of room.clients.values()) {
      players.push({ id: c.id, name: c.name, operatorId: c.operatorId || 'dwolf' });
    }
    const seed = msg.seed || (Math.floor(Math.random() * 900000) + 100000);
    const botCount = typeof msg.botCount === 'number' ? msg.botCount : 12;
    const mapId = msg.mapId || room.mapId || 'zerodam';
    const mapTheme = msg.mapTheme || room.mapTheme || 'normal';
    const gameMode = msg.gameMode || room.mode || 'squad';
    console.log(`[MATCH ${room.code}] ${mapId}/${mapTheme}/${gameMode} players=${players.length} bots=${botCount} seed=${seed}`);
    broadcastRoom(room, { type: 'match_start', roomCode: room.code, seed, botCount, mapId, mapTheme, gameMode, players });
  } else if (
    msg.type === 'state' ||
    msg.type === 'vehicle_sync' ||
    msg.type === 'fire' ||
    msg.type === 'hit' ||
    msg.type === 'kill' ||
    msg.type === 'loot_taken' ||
    msg.type === 'bot_sync' ||
    msg.type === 'airdrop' ||
    msg.type === 'throw' ||
    msg.type === 'revive' ||
    msg.type === 'radio' ||
    msg.type === 'glass_break'
  ) {
    broadcastRoom(room, msg, (msg.type === 'state' || msg.type === 'vehicle_sync') ? client.id : null);
  }
}

function parseFrames(client) {
  while (client.buf.length >= 2) {
    const b0 = client.buf[0];
    const b1 = client.buf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (client.buf.length < 4) return;
      payloadLen = client.buf.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (client.buf.length < 10) return;
      payloadLen = Number(client.buf.readBigUInt64BE(2));
      offset = 10;
    }
    if (payloadLen > 1024 * 512) {
      client.socket.destroy();
      return;
    }

    const maskOffset = offset;
    if (masked) offset += 4;
    if (client.buf.length < offset + payloadLen) return;

    const payload = Buffer.alloc(payloadLen);
    if (masked) {
      const mask = client.buf.subarray(maskOffset, maskOffset + 4);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = client.buf[offset + i] ^ mask[i & 3];
      }
    } else {
      client.buf.copy(payload, 0, offset, offset + payloadLen);
    }

    client.buf = client.buf.subarray(offset + payloadLen);

    if (opcode === 0x8) {
      client.socket.end();
      return;
    } else if (opcode === 0x9) {
      const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
      try { client.socket.write(pong); } catch (e) {}
    } else if (opcode === 0x1) {
      handleMessage(client, payload.toString('utf8'));
    }
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify({
    ok: true,
    service: 'DeltaForce-ZeroDam-Cloud-Multiplayer',
    version: '2.0.0',
    rooms: rooms.size,
    players: allClients.size
  }));
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const id = 'p_' + (nextClientId++);
  const client = { id, name: '特战干员', operatorId: 'dwolf', roomCode: null, socket, buf: Buffer.alloc(0) };
  allClients.set(id, client);

  socket.on('data', (chunk) => {
    client.buf = Buffer.concat([client.buf, chunk]);
    parseFrames(client);
  });

  const cleanup = () => {
    if (!allClients.has(id)) return;
    allClients.delete(id);
    leaveCurrentRoom(client);
    console.log(`[-] ${client.name} (${id}) disconnected. Online: ${allClients.size}`);
  };

  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIp();
  console.log('====================================================');
  console.log('  三角洲行动：零号大坝 - 公网多房间远程联机服务器 v2.0');
  console.log(`  监听端口: ${PORT} (支持 6 位房间号多房间隔离)`);
  console.log(`  局域网地址: ws://${ip}:${PORT}`);
  console.log('  公网部署后填入 APK【公网服务器地址】即可 6 位房间号开黑！');
  console.log('====================================================');
});

// Optional UDP LAN broadcast when running on local PC (skipped silently on cloud VPS)
if (!process.env.RENDER && !process.env.RAILWAY_ENVIRONMENT && !process.env.FLY_APP_NAME) {
  try {
    const udp = dgram.createSocket('udp4');
    udp.bind(() => {
      udp.setBroadcast(true);
      setInterval(() => {
        const info = JSON.stringify({
          magic: 'PEACE_ELITE_BR',
          roomName: 'PC多房间联机服',
          ip: getLocalIp(),
          port: PORT,
          players: allClients.size
        });
        const buf = Buffer.from(info);
        udp.send(buf, 0, buf.length, LAN_PORT, '255.255.255.255', () => {});
      }, 1500);
    });
  } catch (e) {}
}
