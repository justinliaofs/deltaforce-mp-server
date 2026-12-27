// DeltaForce Zero Dam - Zero-Dependency Cloud Multiplayer + Unique Callsign & Friends Server v3.0
// Supports Render / Railway / Fly.io / Aliyun / Tencent Cloud VPS & Local PC!
// Usage: node server.js [port]   (or PORT env var on cloud platforms)
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2] || process.env.PORT || '8765', 10);
const LAN_PORT = 8766;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_ROOM_PLAYERS = 6;
const DATA_DIR = path.join(__dirname, 'data');
const SOCIAL_DB_PATH = path.join(DATA_DIR, 'social_db.json');

// ================= APP AUTO-UPDATE VERSION REGISTRY + CHINA-FAST APK PROXY =================
// Serves the latest APK directly from Render Singapore RAM cache (/api/download-apk) so China players download without VPN!
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'https://deltaforce-mp-server.onrender.com';
const APP_VERSION_FALLBACK = {
  versionCode: parseInt(process.env.LATEST_VERSION_CODE || '59', 10),
  versionName: process.env.LATEST_VERSION_NAME || '49.0.0',
  downloadUrl: `${PUBLIC_BASE_URL}/api/download-apk`,
  githubApkUrl: process.env.LATEST_APK_URL || 'https://github.com/justinliaofs/deltaforce-mp-server/releases/latest/download/DeltaForce-ZeroDam-latest.apk',
  releasePageUrl: 'https://github.com/justinliaofs/deltaforce-mp-server/releases/latest',
  releaseNotes: process.env.LATEST_RELEASE_NOTES || 'v49.0：国内直连高速应用内自动下载更新 + 10秒硬控真人匹配 + 三角洲写实PBR干员建模重制（精细面部/贴图/战术持枪姿态）！',
  autoPopupInstaller: true
};
let cachedLatestApp = Object.assign({}, APP_VERSION_FALLBACK);
let lastGhCheckTs = 0;
let cachedApkBuf = null;
let cachedApkVersionCode = 0;
let apkFetchInFlight = null;

function downloadBufferFollowRedirects(targetUrl, maxHops, cb) {
  let hops = 0;
  function step(u) {
    if (hops++ > maxHops) return cb(new Error('Too many redirects'));
    let parsed;
    try { parsed = new URL(u); } catch (e) { return cb(e); }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      headers: { 'User-Agent': 'DeltaForce-ZeroDam-Proxy/3.6' },
      timeout: 25000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, u).toString();
        return step(nextUrl);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return cb(new Error('Upstream HTTP ' + res.statusCode));
      }
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > 25 * 1024 * 1024) { req.destroy(); return cb(new Error('APK too large')); }
        chunks.push(c);
      });
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    req.on('error', cb);
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} cb(new Error('Upstream timeout')); });
  }
  step(targetUrl);
}

function getLatestApkBuffer(cb) {
  const wantCode = cachedLatestApp.versionCode || 59;
  if (cachedApkBuf && cachedApkVersionCode === wantCode) {
    return cb(null, cachedApkBuf);
  }
  if (apkFetchInFlight) {
    apkFetchInFlight.push(cb);
    return;
  }
  apkFetchInFlight = [cb];
  const srcUrl = cachedLatestApp.githubApkUrl || APP_VERSION_FALLBACK.githubApkUrl;
  console.log(`[APK-PROXY] Caching v${cachedLatestApp.versionName} APK from ${srcUrl}`);
  downloadBufferFollowRedirects(srcUrl, 6, (err, buf) => {
    const waiters = apkFetchInFlight || [];
    apkFetchInFlight = null;
    if (!err && buf && buf.length > 100000) {
      cachedApkBuf = buf;
      cachedApkVersionCode = wantCode;
      console.log(`[APK-PROXY] Cached APK in RAM (${buf.length} bytes) for China direct download!`);
    }
    waiters.forEach(fn => { try { fn(err, buf); } catch (e) {} });
  });
}

function refreshGithubLatestRelease(force) {
  const now = Date.now();
  if (!force && now - lastGhCheckTs < 300000) return;
  lastGhCheckTs = now;
  const req = https.get({
    hostname: 'api.github.com',
    path: '/repos/justinliaofs/deltaforce-mp-server/releases/latest',
    headers: { 'User-Agent': 'DeltaForce-ZeroDam-Server/3.6', 'Accept': 'application/vnd.github+json' },
    timeout: 6000
  }, (res) => {
    if (res.statusCode !== 200) { res.resume(); return; }
    let body = '';
    res.on('data', chunk => { body += chunk; if (body.length > 256 * 1024) req.destroy(); });
    res.on('end', () => {
      try {
        const rel = JSON.parse(body);
        if (!rel || !rel.tag_name) return;
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const apkAsset = assets.find(a => a && typeof a.name === 'string' && a.name.toLowerCase().endsWith('.apk'));
        let vc = APP_VERSION_FALLBACK.versionCode;
        const tagMatch = String(rel.tag_name).match(/-(\d+)$/);
        const bodyMatch = String(rel.body || '').match(/versionCode\s*[:=]\s*(\d+)/i);
        if (tagMatch) vc = parseInt(tagMatch[1], 10);
        else if (bodyMatch) vc = parseInt(bodyMatch[1], 10);
        const vn = String(rel.tag_name).replace(/^v/i, '').replace(/-\d+$/, '');
        if (vc >= APP_VERSION_FALLBACK.versionCode) {
          const prevVc = cachedLatestApp.versionCode;
          cachedLatestApp = {
            versionCode: vc,
            versionName: vn || APP_VERSION_FALLBACK.versionName,
            downloadUrl: `${PUBLIC_BASE_URL}/api/download-apk`,
            githubApkUrl: (apkAsset && apkAsset.browser_download_url) || APP_VERSION_FALLBACK.githubApkUrl,
            releasePageUrl: rel.html_url || APP_VERSION_FALLBACK.releasePageUrl,
            releaseNotes: (rel.body || APP_VERSION_FALLBACK.releaseNotes).slice(0, 260),
            autoPopupInstaller: true
          };
          if (vc !== prevVc) { cachedApkBuf = null; cachedApkVersionCode = 0; }
          console.log(`[UPDATE] Synced GitHub Release: v${cachedLatestApp.versionName} (code ${cachedLatestApp.versionCode})`);
        }
      } catch (e) {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => { try { req.destroy(); } catch (e) {} });
}
refreshGithubLatestRelease(true);

let nextClientId = 1;
const allClients = new Map();     // connId -> client
const rooms = new Map();          // roomCode (6 digits) -> { code, hostId, mode, mapId, mapTheme, clients: Map }
const mmQueues = new Map();       // "mapId|mapTheme|mode|target" -> MatchmakingQueue
const MM_WAIT_SECONDS = 10;       // Hard 10s matchmaking countdown!
const MM_EXTENDED_AI_SECONDS = 20; // If still not full after extended 10s wait (20s total), auto-deploy with real players + AI fill!

// Global Account & Friends Registry
const usersByUid = new Map();     // uid -> UserRecord
const uidByNameLower = new Map(); // nameLower -> uid
const onlineByUid = new Map();    // uid -> client

// Global & Private Chat History (in-memory ring buffers)
const worldChatHistory = [];      // last 40 world lobby messages
const privateChats = new Map();   // "uidA|uidB" -> last 40 private messages

function getPrivateChatKey(uid1, uid2) {
  return [String(uid1 || ''), String(uid2 || '')].sort().join('|');
}

function broadcastAll(obj) {
  const frame = encodeWsFrame(JSON.stringify(obj));
  for (const c of allClients.values()) {
    if (c && c.socket && !c.socket.destroyed) {
      try { c.socket.write(frame); } catch (e) {}
    }
  }
}

let saveDbTimer = null;

function sanitizeName(raw) {
  return String(raw || '').replace(/[\r\n\t\u0000-\u001f]/g, '').trim();
}

function validateCallsign(name) {
  const clean = sanitizeName(name);
  if (clean.length < 2 || clean.length > 12) {
    return { ok: false, msg: '干员代号长度需为 2~12 个字符！' };
  }
  if (/^\s+$/.test(clean)) {
    return { ok: false, msg: '干员代号不能全为空格！' };
  }
  const reserved = ['红狼干员01', '地铁特种兵', '特战干员', '房主', '系统', 'admin'];
  if (reserved.includes(clean.toLowerCase()) || reserved.includes(clean)) {
    return { ok: false, msg: '不能使用系统默认占位名称，请起一个专属干员代号！' };
  }
  return { ok: true, clean };
}

function loadSocialDb() {
  try {
    if (!fs.existsSync(SOCIAL_DB_PATH)) return;
    const raw = fs.readFileSync(SOCIAL_DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.users)) return;
    for (const u of parsed.users) {
      if (!u || !u.uid || !u.name) continue;
      const clean = sanitizeName(u.name);
      if (!clean) continue;
      const rec = {
        uid: String(u.uid),
        name: clean,
        nameLower: clean.toLowerCase(),
        operatorId: String(u.operatorId || 'dwolf'),
        level: Number(u.level) || 1,
        extracts: Number(u.extracts) || 0,
        createdAt: Number(u.createdAt) || Date.now(),
        lastSeen: Number(u.lastSeen) || Date.now(),
        friends: new Set(Array.isArray(u.friends) ? u.friends.map(String) : []),
        incomingReqs: new Map(),
        outgoingReqs: new Set(Array.isArray(u.outgoingReqs) ? u.outgoingReqs.map(String) : [])
      };
      if (Array.isArray(u.incomingReqs)) {
        for (const r of u.incomingReqs) {
          if (r && r.fromUid) {
            rec.incomingReqs.set(String(r.fromUid), {
              fromUid: String(r.fromUid),
              fromName: String(r.fromName || '特战干员'),
              operatorId: String(r.operatorId || 'dwolf'),
              level: Number(r.level) || 1,
              note: String(r.note || '').slice(0, 30),
              ts: Number(r.ts) || Date.now()
            });
          }
        }
      }
      usersByUid.set(rec.uid, rec);
      uidByNameLower.set(rec.nameLower, rec.uid);
    }
    console.log(`[DB] Loaded ${usersByUid.size} registered operators from social_db.json`);
  } catch (e) {
    console.log('[DB] Skip load:', e.message);
  }
}

function scheduleSaveDb() {
  if (saveDbTimer) return;
  saveDbTimer = setTimeout(() => {
    saveDbTimer = null;
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const users = [];
      for (const u of usersByUid.values()) {
        users.push({
          uid: u.uid,
          name: u.name,
          operatorId: u.operatorId,
          level: u.level,
          extracts: u.extracts,
          createdAt: u.createdAt,
          lastSeen: u.lastSeen,
          friends: Array.from(u.friends),
          incomingReqs: Array.from(u.incomingReqs.values()),
          outgoingReqs: Array.from(u.outgoingReqs)
        });
      }
      fs.writeFileSync(SOCIAL_DB_PATH, JSON.stringify({ updatedAt: Date.now(), users }), 'utf8');
    } catch (e) {}
  }, 1500);
}

loadSocialDb();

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

function broadcastRoomRaw(room, rawText, excludeId) {
  if (!room) return;
  const frame = encodeWsFrame(rawText);
  for (const c of room.clients.values()) {
    if (excludeId && c.id === excludeId) continue;
    if (!c.socket.destroyed) {
      try { c.socket.write(frame); } catch (e) {}
    }
  }
}

function getUserPresence(uid) {
  const c = onlineByUid.get(uid);
  if (!c || !c.socket || c.socket.destroyed) {
    return { status: 'offline', roomCode: '' };
  }
  if (c.status === 'raid') return { status: 'raid', roomCode: c.roomCode || '' };
  if (c.roomCode) return { status: 'room', roomCode: c.roomCode };
  return { status: 'lobby', roomCode: '' };
}

function buildPublicUserInfo(rec, viewerUid) {
  const pres = getUserPresence(rec.uid);
  const viewer = viewerUid ? usersByUid.get(viewerUid) : null;
  let relation = 'none';
  if (viewer) {
    if (viewer.friends.has(rec.uid)) relation = 'friend';
    else if (viewer.outgoingReqs.has(rec.uid)) relation = 'outgoing';
    else if (viewer.incomingReqs.has(rec.uid)) relation = 'incoming';
  }
  return {
    uid: rec.uid,
    name: rec.name,
    operatorId: rec.operatorId || 'dwolf',
    level: rec.level || 1,
    extracts: rec.extracts || 0,
    status: pres.status,
    roomCode: pres.roomCode,
    lastSeen: rec.lastSeen || Date.now(),
    relation
  };
}

function buildSocialSnapshot(uid) {
  const rec = usersByUid.get(uid);
  if (!rec) return { friends: [], incoming: [], outgoing: [], onlineCount: onlineByUid.size };

  const friends = [];
  for (const fUid of rec.friends) {
    const fRec = usersByUid.get(fUid);
    if (!fRec) continue;
    friends.push(buildPublicUserInfo(fRec, uid));
  }
  const statusRank = { room: 3, lobby: 2, raid: 1, offline: 0 };
  friends.sort((a, b) => (statusRank[b.status] || 0) - (statusRank[a.status] || 0) || a.name.localeCompare(b.name));

  const incoming = [];
  for (const req of rec.incomingReqs.values()) {
    const fRec = usersByUid.get(req.fromUid);
    const pres = getUserPresence(req.fromUid);
    incoming.push({
      fromUid: req.fromUid,
      fromName: fRec ? fRec.name : req.fromName,
      operatorId: fRec ? fRec.operatorId : req.operatorId,
      level: fRec ? fRec.level : req.level,
      status: pres.status,
      note: req.note || '',
      ts: req.ts || Date.now()
    });
  }
  incoming.sort((a, b) => (b.ts || 0) - (a.ts || 0));

  const outgoing = [];
  for (const tUid of rec.outgoingReqs) {
    const tRec = usersByUid.get(tUid);
    if (!tRec) continue;
    outgoing.push(buildPublicUserInfo(tRec, uid));
  }

  return {
    friends,
    incoming,
    outgoing,
    onlineCount: onlineByUid.size
  };
}

function pushSocialUpdate(uid) {
  const c = onlineByUid.get(uid);
  if (!c) return;
  sendJson(c, { type: 'social_update', social: buildSocialSnapshot(uid) });
}

function notifyFriendsPresence(uid) {
  const rec = usersByUid.get(uid);
  if (!rec) return;
  const pres = getUserPresence(uid);
  const payload = {
    type: 'friend_presence',
    uid: rec.uid,
    name: rec.name,
    operatorId: rec.operatorId,
    level: rec.level,
    extracts: rec.extracts,
    status: pres.status,
    roomCode: pres.roomCode
  };
  for (const fUid of rec.friends) {
    const fc = onlineByUid.get(fUid);
    if (fc) sendJson(fc, payload);
  }
}

function mergeLocalFriends(rec, localFriends) {
  if (!rec || !Array.isArray(localFriends)) return;
  let changed = false;
  for (const lf of localFriends.slice(0, 60)) {
    if (!lf || !lf.uid || !lf.name) continue;
    const fUid = String(lf.uid).slice(0, 32);
    const fName = sanitizeName(lf.name).slice(0, 12);
    if (!fUid || !fName || fUid === rec.uid) continue;
    let fRec = usersByUid.get(fUid);
    if (!fRec) {
      const lower = fName.toLowerCase();
      if (!uidByNameLower.has(lower)) {
        fRec = {
          uid: fUid,
          name: fName,
          nameLower: lower,
          operatorId: String(lf.operatorId || 'dwolf'),
          level: Number(lf.level) || 1,
          extracts: Number(lf.extracts) || 0,
          createdAt: Date.now(),
          lastSeen: Date.now() - 60000,
          friends: new Set(),
          incomingReqs: new Map(),
          outgoingReqs: new Set()
        };
        usersByUid.set(fUid, fRec);
        uidByNameLower.set(lower, fUid);
        changed = true;
      } else {
        fRec = usersByUid.get(uidByNameLower.get(lower));
      }
    }
    if (fRec && fRec.uid !== rec.uid) {
      if (!rec.friends.has(fRec.uid)) { rec.friends.add(fRec.uid); changed = true; }
      if (!fRec.friends.has(rec.uid)) { fRec.friends.add(rec.uid); changed = true; }
    }
  }
  if (changed) scheduleSaveDb();
}

function bindClientAccount(client, uid, cleanName, meta) {
  const lower = cleanName.toLowerCase();
  let rec = usersByUid.get(uid);
  if (!rec) {
    rec = {
      uid,
      name: cleanName,
      nameLower: lower,
      operatorId: String((meta && meta.operatorId) || 'dwolf'),
      level: Number((meta && meta.level) || 1),
      extracts: Number((meta && meta.extracts) || 0),
      createdAt: Date.now(),
      lastSeen: Date.now(),
      friends: new Set(),
      incomingReqs: new Map(),
      outgoingReqs: new Set()
    };
    usersByUid.set(uid, rec);
    uidByNameLower.set(lower, uid);
  } else {
    if (rec.nameLower !== lower) {
      if (uidByNameLower.get(rec.nameLower) === uid) uidByNameLower.delete(rec.nameLower);
      rec.name = cleanName;
      rec.nameLower = lower;
      uidByNameLower.set(lower, uid);
    }
    if (meta && meta.operatorId) rec.operatorId = String(meta.operatorId);
    if (meta && typeof meta.level === 'number') rec.level = meta.level;
    if (meta && typeof meta.extracts === 'number') rec.extracts = meta.extracts;
    rec.lastSeen = Date.now();
  }

  if (meta && Array.isArray(meta.localFriends)) {
    mergeLocalFriends(rec, meta.localFriends);
  }

  const prevConn = onlineByUid.get(uid);
  if (prevConn && prevConn !== client) {
    prevConn.uid = null;
  }
  client.uid = uid;
  client.name = rec.name;
  client.operatorId = rec.operatorId;
  client.status = client.roomCode ? 'room' : 'lobby';
  onlineByUid.set(uid, client);
  scheduleSaveDb();
  notifyFriendsPresence(uid);
  return rec;
}

function broadcastRoomState(room) {
  if (!room) return;
  const list = [];
  for (const c of room.clients.values()) {
    list.push({
      id: c.id,
      uid: c.uid || '',
      name: c.name,
      operatorId: c.operatorId || 'dwolf',
      weaponId: c.weaponId || 'M4A1',
      gunSkinId: c.gunSkinId || 'default',
      combatPower: c.combatPower || 1520,
      ready: !!c.ready || c.id === room.hostId,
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
    isPublic: !!room.isPublic,
    inMatch: !!room.inMatch,
    players: list
  });
}

function buildPublicRoomsList() {
  const out = [];
  for (const room of rooms.values()) {
    if (!room.isPublic || room.inMatch) continue;
    if (room.clients.size === 0 || room.clients.size >= MAX_ROOM_PLAYERS) continue;
    const host = room.clients.get(room.hostId);
    out.push({
      roomCode: room.code,
      hostName: host ? host.name : '特战干员',
      hostOp: host ? (host.operatorId || 'dwolf') : 'dwolf',
      mode: room.mode || 'squad',
      mapId: room.mapId || 'zerodam',
      mapTheme: room.mapTheme || 'normal',
      players: room.clients.size,
      maxPlayers: MAX_ROOM_PLAYERS
    });
  }
  out.sort((a, b) => b.players - a.players);
  return out.slice(0, 20);
}

function getRandomizedSpawnOrder(count) {
  const pool = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
  }
  return pool.slice(0, Math.max(1, count));
}

// ================= 10s REAL-PLAYER MATCHMAKING (PRIORITY: OPPONENTS FIRST, THEN TEAMMATES!) =================
function removeClientFromMatchmaking(client, notifyOthers) {
  if (!client || !client.mmKey) return;
  const q = mmQueues.get(client.mmKey);
  client.mmKey = null;
  client.mmTeamId = 0;
  if (!q) return;
  for (let i = 0; i < q.squads.length; i++) {
    q.squads[i].members = q.squads[i].members.filter(m => m && m.id !== client.id);
  }
  q.members.delete(client.id);
  if (q.members.size === 0) {
    if (q.timer) { clearInterval(q.timer); q.timer = null; }
    mmQueues.delete(q.key);
    return;
  }
  if (notifyOthers) broadcastMatchmakingStatus(q);
}

function getOrCreateMmQueue(mapId, mapTheme, mode, targetCount) {
  const isSolo = (mode === 'solo');
  const cleanTarget = isSolo
    ? Math.max(2, Math.min(6, Number(targetCount) || 2))
    : Math.max(2, Math.min(6, Number(targetCount) || 6));
  const key = `${mapId}|${mapTheme}|${isSolo ? 'solo' : 'squad'}|${cleanTarget}`;
  let q = mmQueues.get(key);
  if (!q) {
    const squadCap = isSolo ? 1 : 3;
    const numSquads = isSolo ? Math.max(2, cleanTarget) : 2;
    const squads = [];
    for (let s = 1; s <= numSquads; s++) squads.push({ teamId: s, cap: squadCap, members: [] });
    q = {
      key,
      mapId,
      mapTheme,
      mode: isSolo ? 'solo' : 'squad',
      targetCount: cleanTarget,
      maxCount: numSquads * squadCap,
      createdAt: Date.now(),
      elapsedSec: 0,
      squads,
      members: new Map(),
      timer: null
    };
    q.timer = setInterval(() => tickMatchmakingQueue(q), 1000);
    mmQueues.set(key, q);
  }
  return q;
}

// Strict Priority Assignment: 1) Put into EMPTY opposing squad first (先对手!), 2) Once opponents exist, fill teammates (后队友!)
function assignPartyToMmQueue(q, partyClients) {
  const pLen = partyClients.length;
  // Pass 1: Prefer completely empty squad so new players become RIVALS (先对手!)
  let chosen = q.squads.find(sq => sq.members.length === 0 && sq.cap >= pLen);
  // Pass 2: Otherwise pick squad with fewest members that can fit the party (后队友!)
  if (!chosen) {
    const eligible = q.squads
      .filter(sq => (sq.cap - sq.members.length) >= pLen)
      .sort((a, b) => a.members.length - b.members.length);
    chosen = eligible[0] || null;
  }
  if (!chosen) return null;
  partyClients.forEach(c => {
    chosen.members.push(c);
    q.members.set(c.id, c);
    c.mmKey = q.key;
    c.mmTeamId = chosen.teamId;
  });
  return chosen.teamId;
}

function broadcastMatchmakingStatus(q) {
  if (!q) return;
  const realCount = q.members.size;
  const countdownSec = Math.max(0, MM_WAIT_SECONDS - q.elapsedSec);
  const activeSquads = q.squads.filter(sq => sq.members.length > 0).length;
  const waitingMore = q.elapsedSec >= MM_WAIT_SECONDS && realCount < q.targetCount;
  for (const c of q.members.values()) {
    const mySq = q.squads.find(sq => sq.teamId === c.mmTeamId);
    const teammateCount = mySq ? mySq.members.length : 1;
    const enemyCount = Math.max(0, realCount - teammateCount);
    const squadPreview = mySq ? mySq.members.map(m => ({
      id: m.id,
      uid: m.uid || '',
      name: m.name,
      operatorId: m.operatorId || 'dwolf',
      isSelf: m.id === c.id
    })) : [];
    sendJson(c, {
      type: 'mm_status',
      mapId: q.mapId,
      mapTheme: q.mapTheme,
      mode: q.mode,
      elapsedSec: q.elapsedSec,
      countdownSec,
      realCount,
      targetCount: q.targetCount,
      rivalSquads: activeSquads,
      myTeamId: c.mmTeamId || 1,
      teammateCount,
      enemyCount,
      waitingMore,
      squadPreview
    });
  }
}

function launchMatchmakingQueue(q, reason) {
  if (!q || q.members.size === 0) return;
  if (q.timer) { clearInterval(q.timer); q.timer = null; }
  mmQueues.delete(q.key);

  const code = generateRoomCode();
  const participants = Array.from(q.members.values()).filter(c => c && c.socket && !c.socket.destroyed);
  if (!participants.length) return;

  // Assign distinct randomized spawn points per squad!
  const usedTeamIds = [];
  participants.forEach(c => {
    const tid = c.mmTeamId || 1;
    if (!usedTeamIds.includes(tid)) usedTeamIds.push(tid);
  });
  const spawnOrder = getRandomizedSpawnOrder(Math.max(2, usedTeamIds.length));
  const teamSpawnMap = {};
  usedTeamIds.forEach((tid, idx) => { teamSpawnMap[tid] = spawnOrder[idx % spawnOrder.length]; });

  // Move all matched participants into a fresh unified match room so WebRTC P2P UDP + state sync work seamlessly!
  const hostClient = participants[0];
  const matchRoom = {
    code,
    hostId: hostClient.id,
    mode: q.mode,
    mapId: q.mapId,
    mapTheme: q.mapTheme,
    isPublic: false,
    inMatch: true,
    createdAt: Date.now(),
    clients: new Map()
  };
  rooms.set(code, matchRoom);

  const playersPayload = [];
  participants.forEach(c => {
    // Detach cleanly from any old lobby room without kicking others
    if (c.roomCode && rooms.has(c.roomCode) && c.roomCode !== code) {
      leaveCurrentRoom(c);
    }
    const tid = c.mmTeamId || 1;
    c.mmKey = null;
    c.roomCode = code;
    c.status = 'raid';
    c.ready = true;
    matchRoom.clients.set(c.id, c);
    sendJson(c, {
      type: 'welcome',
      id: c.id,
      isHost: c.id === matchRoom.hostId,
      roomCode: code,
      mode: q.mode,
      mapId: q.mapId,
      mapTheme: q.mapTheme,
      isPublic: false
    });
    if (c.uid) notifyFriendsPresence(c.uid);
    playersPayload.push({
      id: c.id,
      uid: c.uid || '',
      name: c.name,
      operatorId: c.operatorId || 'dwolf',
      weaponId: c.weaponId || 'M4A1',
      gunSkinId: c.gunSkinId || 'default',
      teamId: tid,
      spawnIdx: teamSpawnMap[tid]
    });
  });

  broadcastRoomState(matchRoom);
  const seed = Math.floor(Math.random() * 900000) + 100000;
  const botCount = 14;
  console.log(`[MM-LAUNCH ${code}] (${reason}) ${q.mapId}/${q.mapTheme}/${q.mode} realPlayers=${playersPayload.length} squads=${usedTeamIds.length} spawns=${JSON.stringify(teamSpawnMap)}`);
  broadcastRoom(matchRoom, {
    type: 'match_start',
    roomCode: code,
    seed,
    botCount,
    mapId: q.mapId,
    mapTheme: q.mapTheme,
    gameMode: q.mode,
    matchmade: true,
    players: playersPayload
  });
}

function tickMatchmakingQueue(q) {
  if (!mmQueues.has(q.key)) {
    if (q.timer) { clearInterval(q.timer); q.timer = null; }
    return;
  }
  q.elapsedSec += 1;
  // Rule: Hard 10-second matchmaking! At 10s, if full real players -> auto-start!
  // If NOT full at 10s -> continues matching for another 10s window; at 20s auto-deploys with real players + AI fill so solo players never soft-lock!
  if (q.elapsedSec >= MM_WAIT_SECONDS && q.members.size >= q.targetCount) {
    launchMatchmakingQueue(q, 'full_real_players');
    return;
  }
  if (q.elapsedSec >= MM_EXTENDED_AI_SECONDS) {
    launchMatchmakingQueue(q, 'extended_wait_ai_fill');
    return;
  }
  broadcastMatchmakingStatus(q);
}

function leaveCurrentRoom(client) {
  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  client.roomCode = null;
  client.ready = false;
  if (client.status !== 'offline') client.status = 'lobby';
  if (client.uid) notifyFriendsPresence(client.uid);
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
    const newHost = room.clients.get(room.hostId);
    if (newHost) newHost.ready = true;
  }
  broadcastRoomState(room);
}

function joinOrCreateRoom(client, code, createIfMissing, opts) {
  leaveCurrentRoom(client);
  let room = rooms.get(code);
  if (!room) {
    if (!createIfMissing) {
      sendJson(client, { type: 'error', msg: `房间号 ${code} 不存在或已解散！` });
      return null;
    }
    room = {
      code,
      hostId: client.id,
      mode: (opts && opts.mode) || 'squad',
      mapId: (opts && opts.mapId) || 'zerodam',
      mapTheme: (opts && opts.mapTheme) || 'normal',
      isPublic: (opts && typeof opts.isPublic === 'boolean') ? opts.isPublic : true,
      inMatch: false,
      createdAt: Date.now(),
      clients: new Map()
    };
    rooms.set(code, room);
    console.log(`[ROOM ${code}] Created by ${client.name} (${room.mapId}/${room.mode}/${room.isPublic ? 'PUBLIC' : 'PRIVATE'}). Rooms: ${rooms.size}`);
  }
  if (room.clients.size >= MAX_ROOM_PLAYERS) {
    sendJson(client, { type: 'error', msg: `房间 ${code} 人数已满（上限 ${MAX_ROOM_PLAYERS} 人）` });
    return null;
  }
  room.clients.set(client.id, client);
  client.roomCode = code;
  client.status = 'room';
  client.ready = (client.id === room.hostId);
  if (!room.hostId || !room.clients.has(room.hostId)) {
    room.hostId = client.id;
    client.ready = true;
  }
  sendJson(client, {
    type: 'welcome',
    id: client.id,
    isHost: client.id === room.hostId,
    roomCode: room.code,
    mode: room.mode,
    mapId: room.mapId,
    mapTheme: room.mapTheme,
    isPublic: !!room.isPublic
  });
  console.log(`[+] ${client.name} (${client.id}) joined room ${code}. Room size: ${room.clients.size}`);
  broadcastRoomState(room);
  if (client.uid) notifyFriendsPresence(client.uid);
  return room;
}

function handleMessage(client, rawText) {
  let msg;
  try { msg = JSON.parse(rawText); } catch (e) { return; }

  if (msg.type === 'ping') {
    sendJson(client, { type: 'pong', cts: msg.cts || 0, ts: Date.now(), onlineCount: onlineByUid.size });
    return;
  }

  // ===== 1. ACCOUNT AUTH & UNIQUE CALLSIGN REGISTRATION =====
  if (msg.type === 'auth_hello') {
    const uid = String(msg.uid || '').trim().slice(0, 32);
    const rawName = sanitizeName(msg.name || '');
    if (!uid || !rawName) {
      sendJson(client, { type: 'auth_result', ok: true, needRegister: true, onlineCount: onlineByUid.size });
      return;
    }
    const v = validateCallsign(rawName);
    if (!v.ok) {
      sendJson(client, { type: 'auth_result', ok: false, needRegister: true, msg: v.msg });
      return;
    }
    const lower = v.clean.toLowerCase();
    const ownerUid = uidByNameLower.get(lower);
    if (ownerUid && ownerUid !== uid) {
      sendJson(client, {
        type: 'auth_result',
        ok: false,
        needRegister: true,
        reason: 'duplicate',
        msg: `干员代号【${v.clean}】已被其他玩家注册，请重新设定唯一代号！`
      });
      return;
    }
    const rec = bindClientAccount(client, uid, v.clean, msg);
    console.log(`[AUTH] ${rec.name} (${rec.uid}) online. Users: ${usersByUid.size}, Online: ${onlineByUid.size}`);
    sendJson(client, {
      type: 'auth_result',
      ok: true,
      needRegister: false,
      uid: rec.uid,
      name: rec.name,
      social: buildSocialSnapshot(rec.uid),
      worldChat: worldChatHistory.slice(-25),
      latestApp: cachedLatestApp
    });
    return;
  }

  if (msg.type === 'register_name') {
    const uid = String(msg.uid || '').trim().slice(0, 32);
    if (!uid) {
      sendJson(client, { type: 'register_result', ok: false, msg: '无效账号 ID，请重启游戏重试' });
      return;
    }
    const v = validateCallsign(msg.name || '');
    if (!v.ok) {
      sendJson(client, { type: 'register_result', ok: false, reason: 'invalid', msg: v.msg });
      return;
    }
    const lower = v.clean.toLowerCase();
    const ownerUid = uidByNameLower.get(lower);
    if (ownerUid && ownerUid !== uid) {
      sendJson(client, {
        type: 'register_result',
        ok: false,
        reason: 'duplicate',
        msg: `❌ 干员代号【${v.clean}】已被其他玩家占用，请更换其他名字！`
      });
      return;
    }
    const rec = bindClientAccount(client, uid, v.clean, msg);
    console.log(`[REGISTER] New/Updated operator: ${rec.name} (${rec.uid}). Total users: ${usersByUid.size}`);
    sendJson(client, {
      type: 'register_result',
      ok: true,
      uid: rec.uid,
      name: rec.name,
      social: buildSocialSnapshot(rec.uid),
      worldChat: worldChatHistory.slice(-25),
      msg: `✅ 干员建档成功！欢迎加入 G.T.I.，【${rec.name}】！`
    });
    return;
  }

  // ===== 1.5 GLOBAL WORLD CHAT & FRIEND PRIVATE CHAT (OUT-OF-RAID LOBBY CHAT) =====
  if (msg.type === 'get_world_chat') {
    sendJson(client, { type: 'world_chat_history', messages: worldChatHistory.slice(-40) });
    return;
  }

  if (msg.type === 'world_chat') {
    const now = Date.now();
    if (client._lastWorldChatTs && now - client._lastWorldChatTs < 700) {
      sendJson(client, { type: 'chat_error', msg: '发言太快了，请稍后再试' });
      return;
    }
    const text = sanitizeName(msg.text || '').slice(0, 100);
    if (!text) return;
    client._lastWorldChatTs = now;
    const rec = client.uid ? usersByUid.get(client.uid) : null;
    const entry = {
      type: 'world_chat',
      id: client.id,
      uid: client.uid || '',
      name: rec ? rec.name : (client.name || '特战干员'),
      operatorId: rec ? rec.operatorId : (client.operatorId || 'dwolf'),
      level: rec ? rec.level : 1,
      text,
      ts: now
    };
    worldChatHistory.push(entry);
    if (worldChatHistory.length > 40) worldChatHistory.shift();
    broadcastAll(entry);
    return;
  }

  if (msg.type === 'get_private_chat') {
    if (!client.uid) return;
    const targetUid = String(msg.targetUid || '').trim();
    if (!targetUid) return;
    const key = getPrivateChatKey(client.uid, targetUid);
    sendJson(client, {
      type: 'private_chat_history',
      targetUid,
      messages: (privateChats.get(key) || []).slice(-40)
    });
    return;
  }

  if (msg.type === 'private_chat') {
    if (!client.uid || !usersByUid.has(client.uid)) {
      sendJson(client, { type: 'chat_error', msg: '请先建档后再发送私聊！' });
      return;
    }
    const targetUid = String(msg.targetUid || '').trim();
    const targetRec = usersByUid.get(targetUid);
    const selfRec = usersByUid.get(client.uid);
    if (!targetRec || targetUid === client.uid) {
      sendJson(client, { type: 'chat_error', msg: '对方干员不存在' });
      return;
    }
    const text = sanitizeName(msg.text || '').slice(0, 100);
    if (!text) return;
    const entry = {
      type: 'private_chat',
      fromUid: selfRec.uid,
      fromName: selfRec.name,
      toUid: targetRec.uid,
      toName: targetRec.name,
      operatorId: selfRec.operatorId || 'dwolf',
      text,
      ts: Date.now()
    };
    const key = getPrivateChatKey(selfRec.uid, targetRec.uid);
    let hist = privateChats.get(key);
    if (!hist) { hist = []; privateChats.set(key, hist); }
    hist.push(entry);
    if (hist.length > 40) hist.shift();

    sendJson(client, entry);
    const targetClient = onlineByUid.get(targetRec.uid);
    if (targetClient && targetClient !== client) {
      sendJson(targetClient, entry);
    }
    return;
  }

  // ===== 2. SOCIAL: SEARCH USERS, FRIEND REQUESTS, ACCEPT/REJECT, REMOVE, INVITE =====
  if (msg.type === 'search_users') {
    const query = sanitizeName(msg.query || '').toLowerCase();
    const results = [];
    for (const rec of usersByUid.values()) {
      if (client.uid && rec.uid === client.uid) continue;
      if (!query) {
        results.push(buildPublicUserInfo(rec, client.uid));
      } else {
        const nameHit = rec.nameLower.includes(query);
        const uidHit = rec.uid.toLowerCase().includes(query);
        if (nameHit || uidHit) {
          results.push(buildPublicUserInfo(rec, client.uid));
        }
      }
    }
    const statusRank = { room: 3, lobby: 2, raid: 1, offline: 0 };
    results.sort((a, b) => {
      if (query) {
        const aExact = a.name.toLowerCase() === query ? 1 : 0;
        const bExact = b.name.toLowerCase() === query ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
      }
      return (statusRank[b.status] || 0) - (statusRank[a.status] || 0) || (b.lastSeen || 0) - (a.lastSeen || 0);
    });
    sendJson(client, {
      type: 'search_users_result',
      query: sanitizeName(msg.query || ''),
      results: results.slice(0, 25),
      onlineCount: onlineByUid.size
    });
    return;
  }

  if (msg.type === 'get_social') {
    if (!client.uid) return;
    sendJson(client, { type: 'social_update', social: buildSocialSnapshot(client.uid) });
    return;
  }

  if (msg.type === 'friend_request') {
    if (!client.uid || !usersByUid.has(client.uid)) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: '请先注册干员代号后再添加好友！' });
      return;
    }
    const self = usersByUid.get(client.uid);
    let targetUid = String(msg.targetUid || '').trim();
    if (!targetUid && msg.targetName) {
      targetUid = uidByNameLower.get(sanitizeName(msg.targetName).toLowerCase()) || '';
    }
    const target = usersByUid.get(targetUid);
    if (!target) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: '未找到该干员，请确认对方名字是否正确！' });
      return;
    }
    if (target.uid === self.uid) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: '不能添加自己为好友！' });
      return;
    }
    if (self.friends.has(target.uid)) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: `【${target.name}】已经是你的好友了！` });
      return;
    }
    // If target already sent us a request, accept immediately!
    if (self.incomingReqs.has(target.uid)) {
      self.incomingReqs.delete(target.uid);
      target.outgoingReqs.delete(self.uid);
      self.friends.add(target.uid);
      target.friends.add(self.uid);
      scheduleSaveDb();
      pushSocialUpdate(self.uid);
      pushSocialUpdate(target.uid);
      const tc = onlineByUid.get(target.uid);
      if (tc) sendJson(tc, { type: 'friend_accepted', uid: self.uid, name: self.name });
      sendJson(client, { type: 'friend_action_result', ok: true, targetUid: target.uid, msg: `🎉 你们互相申请，已与【${target.name}】成为好友！` });
      return;
    }
    if (self.outgoingReqs.has(target.uid)) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: `已向【${target.name}】发送过好友申请，等待对方通过` });
      return;
    }

    const note = sanitizeName(msg.note || '请求添加你为战友，一起零号大坝摸金！').slice(0, 30);
    self.outgoingReqs.add(target.uid);
    target.incomingReqs.set(self.uid, {
      fromUid: self.uid,
      fromName: self.name,
      operatorId: self.operatorId,
      level: self.level,
      note,
      ts: Date.now()
    });
    scheduleSaveDb();
    pushSocialUpdate(self.uid);
    const tc = onlineByUid.get(target.uid);
    if (tc) {
      sendJson(tc, {
        type: 'friend_request_received',
        fromUid: self.uid,
        fromName: self.name,
        operatorId: self.operatorId,
        level: self.level,
        note
      });
      pushSocialUpdate(target.uid);
    }
    sendJson(client, { type: 'friend_action_result', ok: true, targetUid: target.uid, msg: `📨 已向【${target.name}】发送好友申请！` });
    return;
  }

  if (msg.type === 'friend_respond') {
    if (!client.uid || !usersByUid.has(client.uid)) return;
    const self = usersByUid.get(client.uid);
    const fromUid = String(msg.fromUid || '').trim();
    const accept = !!msg.accept;
    const req = self.incomingReqs.get(fromUid);
    if (!req) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: '该好友申请已处理或已过期' });
      pushSocialUpdate(self.uid);
      return;
    }
    self.incomingReqs.delete(fromUid);
    const sender = usersByUid.get(fromUid);
    if (sender) sender.outgoingReqs.delete(self.uid);

    if (accept && sender) {
      self.friends.add(sender.uid);
      sender.friends.add(self.uid);
      scheduleSaveDb();
      pushSocialUpdate(self.uid);
      pushSocialUpdate(sender.uid);
      const sc = onlineByUid.get(sender.uid);
      if (sc) sendJson(sc, { type: 'friend_accepted', uid: self.uid, name: self.name });
      sendJson(client, { type: 'friend_action_result', ok: true, msg: `✅ 已同意【${sender.name}】的好友申请！` });
    } else {
      scheduleSaveDb();
      pushSocialUpdate(self.uid);
      if (sender) pushSocialUpdate(sender.uid);
      sendJson(client, { type: 'friend_action_result', ok: true, msg: `已拒绝【${req.fromName}】的好友申请` });
    }
    return;
  }

  if (msg.type === 'friend_remove') {
    if (!client.uid || !usersByUid.has(client.uid)) return;
    const self = usersByUid.get(client.uid);
    const targetUid = String(msg.targetUid || '').trim();
    const target = usersByUid.get(targetUid);
    self.friends.delete(targetUid);
    if (target) target.friends.delete(self.uid);
    scheduleSaveDb();
    pushSocialUpdate(self.uid);
    if (target) pushSocialUpdate(target.uid);
    sendJson(client, { type: 'friend_action_result', ok: true, msg: target ? `已将【${target.name}】移出好友列表` : '已删除好友' });
    return;
  }

  if (msg.type === 'friend_invite') {
    if (!client.uid || !usersByUid.has(client.uid)) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: '请先注册干员代号后再邀请好友！' });
      return;
    }
    const self = usersByUid.get(client.uid);
    const targetUid = String(msg.targetUid || '').trim();
    const targetClient = onlineByUid.get(targetUid);
    const targetRec = usersByUid.get(targetUid);
    if (!targetClient || !targetRec) {
      sendJson(client, { type: 'friend_action_result', ok: false, msg: '对方当前离线，无法接收组队邀请' });
      return;
    }
    let room = client.roomCode ? rooms.get(client.roomCode) : null;
    if (!room) {
      const code = generateRoomCode();
      room = joinOrCreateRoom(client, code, true, {
        mode: msg.mode || 'squad',
        mapId: msg.mapId || 'zerodam',
        mapTheme: msg.mapTheme || 'normal'
      });
    }
    if (!room) return;
    sendJson(targetClient, {
      type: 'team_invite',
      fromUid: self.uid,
      fromName: self.name,
      operatorId: self.operatorId,
      roomCode: room.code,
      mapId: room.mapId,
      mapTheme: room.mapTheme,
      mode: room.mode
    });
    sendJson(client, {
      type: 'friend_action_result',
      ok: true,
      roomCode: room.code,
      msg: `⚔ 已向好友【${targetRec.name}】发出组队邀请（房间号 ${room.code}）！`
    });
    return;
  }

  if (msg.type === 'presence_update') {
    if (msg.operatorId) client.operatorId = String(msg.operatorId);
    if (msg.weaponId) client.weaponId = String(msg.weaponId);
    if (msg.gunSkinId) client.gunSkinId = String(msg.gunSkinId);
    if (msg.status === 'raid' || msg.status === 'lobby' || msg.status === 'room') {
      client.status = msg.status;
    }
    if (client.roomCode && rooms.has(client.roomCode)) broadcastRoomState(rooms.get(client.roomCode));
    if (client.uid && usersByUid.has(client.uid)) {
      const rec = usersByUid.get(client.uid);
      if (msg.operatorId) rec.operatorId = String(msg.operatorId);
      if (typeof msg.level === 'number') rec.level = msg.level;
      if (typeof msg.extracts === 'number') rec.extracts = msg.extracts;
      rec.lastSeen = Date.now();
      notifyFriendsPresence(client.uid);
    }
    return;
  }

  // ===== 2.8 REAL-PLAYER 10s MATCHMAKING (先对手后队友 · 满真人自动开局 · 多出生点随机出生) =====
  if (msg.type === 'mm_join') {
    if (!client.uid) client.name = sanitizeName(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || client.operatorId || 'dwolf');
    if (msg.weaponId) client.weaponId = String(msg.weaponId);
    if (msg.gunSkinId) client.gunSkinId = String(msg.gunSkinId);
    if (typeof msg.combatPower === 'number') client.combatPower = msg.combatPower;

    const mapId = String(msg.mapId || 'zerodam');
    const mapTheme = String(msg.mapTheme || 'normal');
    const mode = msg.mode === 'solo' ? 'solo' : 'squad';
    const targetCount = Number(msg.targetCount) || (mode === 'solo' ? 2 : 6);

    // Gather pre-formed lobby squadmates if client is squad leader in a lobby room!
    let party = [client];
    if (client.roomCode && rooms.has(client.roomCode)) {
      const lobbyRoom = rooms.get(client.roomCode);
      if (lobbyRoom && !lobbyRoom.inMatch && lobbyRoom.clients.size > 1) {
        if (lobbyRoom.hostId !== client.id) {
          sendJson(client, { type: 'error', msg: '只有小队队长可以发起行动匹配！' });
          return;
        }
        party = Array.from(lobbyRoom.clients.values()).slice(0, 3);
      }
    }
    party.forEach(c => removeClientFromMatchmaking(c, true));

    const q = getOrCreateMmQueue(mapId, mapTheme, mode, targetCount);
    const assignedTeam = assignPartyToMmQueue(q, party);
    if (!assignedTeam) {
      // Queue full -> start existing queue if full, or open a new overflow queue
      sendJson(client, { type: 'error', msg: '当前队列即将开局，请稍候 1 秒重试匹配！' });
      return;
    }
    broadcastMatchmakingStatus(q);
    // If queue already passed 10s and just became full, auto-launch immediately!
    if (q.elapsedSec >= MM_WAIT_SECONDS && q.members.size >= q.targetCount) {
      launchMatchmakingQueue(q, 'full_after_10s');
    }
    return;
  }

  if (msg.type === 'mm_cancel') {
    const q = client.mmKey ? mmQueues.get(client.mmKey) : null;
    if (q && client.roomCode && rooms.has(client.roomCode)) {
      const lobbyRoom = rooms.get(client.roomCode);
      for (const m of lobbyRoom.clients.values()) {
        removeClientFromMatchmaking(m, false);
        sendJson(m, { type: 'mm_cancelled', by: client.name });
      }
      if (mmQueues.has(q.key)) broadcastMatchmakingStatus(q);
    } else {
      removeClientFromMatchmaking(client, true);
      sendJson(client, { type: 'mm_cancelled', by: client.name });
    }
    return;
  }

  if (msg.type === 'mm_force_start') {
    const q = client.mmKey ? mmQueues.get(client.mmKey) : null;
    if (!q) return;
    launchMatchmakingQueue(q, 'manual_ai_fill');
    return;
  }

  // ===== 3. MULTIPLAYER ROOMS (PUBLIC MATCHMAKING + 6-DIGIT CODE + ROOM CHAT + READY) =====
  if (msg.type === 'list_public_rooms') {
    sendJson(client, {
      type: 'public_rooms_list',
      rooms: buildPublicRoomsList(),
      onlineCount: onlineByUid.size
    });
    return;
  }

  if (msg.type === 'quick_match') {
    if (!client.uid) client.name = sanitizeName(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || client.operatorId || 'dwolf');
    if (msg.weaponId) client.weaponId = String(msg.weaponId);
    if (msg.gunSkinId) client.gunSkinId = String(msg.gunSkinId);
    if (typeof msg.combatPower === 'number') client.combatPower = msg.combatPower;
    const prefMap = msg.mapId || 'zerodam';
    const prefMode = msg.mode || 'squad';
    let targetRoom = null;
    for (const r of rooms.values()) {
      if (!r.isPublic || r.inMatch || r.clients.size >= MAX_ROOM_PLAYERS || r.clients.size === 0) continue;
      if (r.code === client.roomCode) continue;
      if (!targetRoom) targetRoom = r;
      if (r.mapId === prefMap && r.mode === prefMode) { targetRoom = r; break; }
    }
    if (targetRoom) {
      joinOrCreateRoom(client, targetRoom.code, false);
      sendJson(client, { type: 'quick_match_result', matched: true, roomCode: targetRoom.code });
    } else {
      const code = generateRoomCode();
      joinOrCreateRoom(client, code, true, {
        mode: prefMode,
        mapId: prefMap,
        mapTheme: msg.mapTheme || 'normal',
        isPublic: true
      });
      sendJson(client, { type: 'quick_match_result', matched: false, roomCode: code });
    }
    return;
  }

  if (msg.type === 'create_room') {
    if (!client.uid) client.name = sanitizeName(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || client.operatorId || 'dwolf');
    if (typeof msg.combatPower === 'number') client.combatPower = msg.combatPower;
    const code = generateRoomCode();
    joinOrCreateRoom(client, code, true, {
      mode: msg.mode || 'squad',
      mapId: msg.mapId || 'zerodam',
      mapTheme: msg.mapTheme || 'normal',
      isPublic: typeof msg.isPublic === 'boolean' ? msg.isPublic : true
    });
    return;
  }

  if (msg.type === 'join_room') {
    if (!client.uid) client.name = sanitizeName(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || client.operatorId || 'dwolf');
    if (msg.weaponId) client.weaponId = String(msg.weaponId);
    if (msg.gunSkinId) client.gunSkinId = String(msg.gunSkinId);
    if (typeof msg.combatPower === 'number') client.combatPower = msg.combatPower;
    const code = String(msg.roomCode || '').replace(/\D/g, '').slice(0, 6);
    if (code.length !== 6) {
      sendJson(client, { type: 'error', msg: '请输入正确的 6 位数字房间号！' });
      return;
    }
    joinOrCreateRoom(client, code, false);
    return;
  }

  if (msg.type === 'leave_room') {
    leaveCurrentRoom(client);
    sendJson(client, { type: 'room_left' });
    return;
  }

  // Legacy LAN / quick-join fallback
  if (msg.type === 'join') {
    if (!client.uid) client.name = sanitizeName(msg.name || ('特战干员' + client.id)).slice(0, 14);
    client.operatorId = String(msg.operatorId || client.operatorId || 'dwolf');
    const code = msg.roomCode ? String(msg.roomCode).replace(/\D/g, '').slice(0, 6) : '000000';
    joinOrCreateRoom(client, code || '000000', true, { mode: msg.mode, mapId: msg.mapId, mapTheme: msg.mapTheme });
    return;
  }

  const room = client.roomCode ? rooms.get(client.roomCode) : null;
  if (!room) return;

  if (msg.type === 'rtc_sig' && msg.to && msg.sig) {
    const target = room.clients.get(String(msg.to));
    if (target && target.id !== client.id) {
      sendJson(target, { type: 'rtc_sig', from: client.id, sig: msg.sig });
    }
    return;
  }

  if (msg.type === 'update_room_cfg' && client.id === room.hostId) {
    if (msg.mode) room.mode = msg.mode;
    if (msg.mapId) room.mapId = msg.mapId;
    if (msg.mapTheme) room.mapTheme = msg.mapTheme;
    if (typeof msg.isPublic === 'boolean') room.isPublic = msg.isPublic;
    broadcastRoomState(room);
  } else if (msg.type === 'toggle_ready') {
    client.ready = (client.id === room.hostId) ? true : !client.ready;
    if (typeof msg.ready === 'boolean' && client.id !== room.hostId) client.ready = msg.ready;
    if (msg.operatorId) client.operatorId = String(msg.operatorId);
    if (msg.weaponId) client.weaponId = String(msg.weaponId);
    if (msg.gunSkinId) client.gunSkinId = String(msg.gunSkinId);
    if (typeof msg.combatPower === 'number') client.combatPower = msg.combatPower;
    broadcastRoomState(room);
  } else if (msg.type === 'room_chat') {
    const text = sanitizeName(msg.text || '').slice(0, 100);
    if (!text) return;
    broadcastRoom(room, {
      type: 'room_chat',
      id: client.id,
      uid: client.uid || '',
      name: client.name,
      text,
      ts: Date.now()
    });
  } else if (msg.type === 'raid_chat') {
    const text = sanitizeName(msg.text || '').slice(0, 100);
    if (!text) return;
    broadcastRoom(room, {
      type: 'raid_chat',
      id: client.id,
      uid: client.uid || '',
      name: client.name,
      scope: msg.scope === 'all' ? 'all' : 'team',
      teamId: typeof msg.teamId === 'number' ? msg.teamId : 1,
      text,
      ts: Date.now()
    });
  } else if (msg.type === 'match_return') {
    room.inMatch = false;
    client.status = 'room';
    if (client.uid) notifyFriendsPresence(client.uid);
    broadcastRoomState(room);
  } else if (msg.type === 'start_match') {
    if (client.id !== room.hostId) return;
    room.inMatch = true;
    const gameMode = msg.gameMode || room.mode || 'squad';
    const spawnOrder = getRandomizedSpawnOrder(Math.max(2, room.clients.size));
    const players = [];
    let pIdx = 0;
    for (const c of room.clients.values()) {
      c.status = 'raid';
      if (c.uid) notifyFriendsPresence(c.uid);
      const tid = (gameMode === 'solo') ? (pIdx + 1) : 1;
      const sIdx = (gameMode === 'solo') ? spawnOrder[pIdx % spawnOrder.length] : spawnOrder[0];
      players.push({
        id: c.id,
        uid: c.uid || '',
        name: c.name,
        operatorId: c.operatorId || 'dwolf',
        weaponId: c.weaponId || 'M4A1',
        gunSkinId: c.gunSkinId || 'default',
        teamId: tid,
        spawnIdx: sIdx
      });
      pIdx++;
    }
    const seed = msg.seed || (Math.floor(Math.random() * 900000) + 100000);
    const botCount = typeof msg.botCount === 'number' ? msg.botCount : 12;
    const mapId = msg.mapId || room.mapId || 'zerodam';
    const mapTheme = msg.mapTheme || room.mapTheme || 'normal';
    console.log(`[MATCH ${room.code}] ${mapId}/${mapTheme}/${gameMode} players=${players.length} bots=${botCount} seed=${seed}`);
    broadcastRoom(room, { type: 'match_start', roomCode: room.code, seed, botCount, mapId, mapTheme, gameMode, players });
  } else if (
    msg.type === 's' ||
    msg.type === 'state' ||
    msg.type === 'bs' ||
    msg.type === 'bot_sync' ||
    msg.type === 'vehicle_sync' ||
    msg.type === 'fire' ||
    msg.type === 'op_skill' ||
    msg.type === 'op_skill_hit' ||
    msg.type === 'ping_marker' ||
    msg.type === 'loot_drop' ||
    msg.type === 'player_extract' ||
    msg.type === 'player_knocked' ||
    msg.type === 'hit' ||
    msg.type === 'kill' ||
    msg.type === 'loot_taken' ||
    msg.type === 'airdrop' ||
    msg.type === 'throw' ||
    msg.type === 'revive' ||
    msg.type === 'radio' ||
    msg.type === 'glass_break'
  ) {
    const excludeSender = (
      msg.type === 's' ||
      msg.type === 'state' ||
      msg.type === 'bs' ||
      msg.type === 'bot_sync' ||
      msg.type === 'vehicle_sync' ||
      msg.type === 'fire' ||
      msg.type === 'op_skill' ||
      msg.type === 'loot_drop' ||
      msg.type === 'player_extract' ||
      msg.type === 'player_knocked' ||
      msg.type === 'throw' ||
      msg.type === 'glass_break'
    ) ? client.id : null;
    broadcastRoomRaw(room, rawText, excludeSender);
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
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/api/download-apk' || urlPath === '/download-apk') {
    refreshGithubLatestRelease(false);
    getLatestApkBuffer((err, buf) => {
      if (err || !buf) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: false, error: 'APK cache error: ' + (err ? err.message : 'empty') }));
        return;
      }
      const fname = `DeltaForce-ZeroDam-v${cachedLatestApp.versionName || 'latest'}.apk`;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': buf.length,
        'Content-Disposition': `attachment; filename="${fname}"`,
        'Cache-Control': 'public, max-age=300',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(buf);
    });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  if (urlPath === '/api/version' || urlPath === '/version') {
    refreshGithubLatestRelease(false);
    res.end(JSON.stringify(Object.assign({ ok: true, serverTime: Date.now() }, cachedLatestApp)));
    return;
  }
  res.end(JSON.stringify({
    ok: true,
    service: 'DeltaForce-ZeroDam-Cloud-Multiplayer',
    version: '3.6.0',
    features: ['rooms', 'matchmaking-10s-hard-lock', 'china-apk-proxy', 'multi-spawn-random', 'app-auto-update', 'webrtc-p2p-udp', 'public-matchmaking', 'room-chat', 'world-chat', 'private-chat', 'raid-chat', 'ready-check', 'unique-callsign', 'friends', 'search', 'team-invite', 'low-latency-sync', 'op-skills-sync', '3d-ping', 'shared-loot-drop'],
    rooms: rooms.size,
    matchmakingQueues: mmQueues.size,
    publicRooms: buildPublicRoomsList().length,
    players: allClients.size,
    onlineOperators: onlineByUid.size,
    registeredUsers: usersByUid.size,
    latestApp: cachedLatestApp
  }));
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  // Disable Nagle's algorithm immediately for real-time low-latency frame sync!
  try {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10000);
  } catch (e) {}
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const id = 'p_' + (nextClientId++);
  const client = {
    id,
    uid: null,
    name: '特战干员',
    operatorId: 'dwolf',
    status: 'lobby',
    roomCode: null,
    socket,
    buf: Buffer.alloc(0)
  };
  allClients.set(id, client);

  socket.on('data', (chunk) => {
    client.buf = Buffer.concat([client.buf, chunk]);
    parseFrames(client);
  });

  const cleanup = () => {
    if (!allClients.has(id)) return;
    allClients.delete(id);
    client.status = 'offline';
    removeClientFromMatchmaking(client, true);
    leaveCurrentRoom(client);
    if (client.uid && onlineByUid.get(client.uid) === client) {
      onlineByUid.delete(client.uid);
      const rec = usersByUid.get(client.uid);
      if (rec) rec.lastSeen = Date.now();
      notifyFriendsPresence(client.uid);
    }
    console.log(`[-] ${client.name} (${id}) disconnected. Online: ${allClients.size}`);
  };

  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIp();
  console.log('====================================================');
  console.log('  三角洲行动：零号大坝 - 云端好友 & 多房间联机服 v3.0');
  console.log(`  监听端口: ${PORT} (唯一干员代号 + 好友系统 + 6位房间号)`);
  console.log(`  局域网地址: ws://${ip}:${PORT}`);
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
