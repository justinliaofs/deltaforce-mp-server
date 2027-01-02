// Falcon Ops - Zero-Dependency Cloud Multiplayer + Unique Callsign & Friends Server v3.0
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
const MAX_ROOM_PLAYERS = 9;
const DATA_DIR = path.join(__dirname, 'data');
const SOCIAL_DB_PATH = path.join(DATA_DIR, 'social_db.json');
const MISTAKES_DB_PATH = path.join(DATA_DIR, 'mistakes_db.json');

// ================= LIQUID ISLAND HELPER - MISTAKES CLOUD SYNC (TEXT-ONLY) =================
const mistakesByEnKey = new Map(); // en.toLowerCase() -> { zh, en, ts }
function loadMistakesDb() {
  try {
    if (!fs.existsSync(MISTAKES_DB_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(MISTAKES_DB_PATH, 'utf8'));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item.en !== 'string') continue;
        const en = item.en.trim();
        const zh = typeof item.zh === 'string' ? item.zh.trim() : '';
        if (en.length >= 1 && en.length <= 160) {
          mistakesByEnKey.set(en.toLowerCase(), {
            zh: zh || ('错题本_' + en),
            en,
            ts: Number(item.ts) || Date.now()
          });
        }
      }
    }
    console.log(`[MISTAKES] Loaded ${mistakesByEnKey.size} cloud mistake entries.`);
  } catch (e) {
    console.warn('[MISTAKES] Failed to load DB:', e.message);
  }
}
function saveMistakesDb() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const arr = Array.from(mistakesByEnKey.values());
    fs.writeFileSync(MISTAKES_DB_PATH, JSON.stringify(arr), 'utf8');
  } catch (e) {
    console.warn('[MISTAKES] Failed to save DB:', e.message);
  }
}
function upsertMistakeEntry(zhRaw, enRaw, tsRaw) {
  const en = String(enRaw || '').trim().slice(0, 160);
  const zh = String(zhRaw || '').trim().slice(0, 160);
  if (!en) return false;
  const key = en.toLowerCase();
  const prev = mistakesByEnKey.get(key);
  const finalZh = zh || (prev && prev.zh) || ('错题本_' + en);
  if (prev && prev.zh === finalZh && prev.en === en) return false;
  if (!prev && mistakesByEnKey.size >= 8000) {
    // Evict oldest entry if cap reached
    const oldestKey = mistakesByEnKey.keys().next().value;
    if (oldestKey) mistakesByEnKey.delete(oldestKey);
  }
  mistakesByEnKey.set(key, { zh: finalZh, en, ts: Number(tsRaw) || Date.now() });
  return true;
}
loadMistakesDb();

// ================= APP AUTO-UPDATE VERSION REGISTRY + CHINA-FAST APK PROXY =================
// Serves the latest APK directly from Render Singapore RAM cache (/api/download-apk) so China players download without VPN!
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'https://deltaforce-mp-server.onrender.com';
const APP_VERSION_FALLBACK = {
  versionCode: parseInt(process.env.LATEST_VERSION_CODE || '147', 10),
  versionName: process.env.LATEST_VERSION_NAME || '137.0.0',
  downloadUrl: `${PUBLIC_BASE_URL}/api/download-apk`,
  githubApkUrl: process.env.LATEST_APK_URL || 'https://github.com/justinliaofs/deltaforce-mp-server/releases/latest/download/DeltaForce-ZeroDam-latest.apk',
  releasePageUrl: 'https://github.com/justinliaofs/deltaforce-mp-server/releases/latest',
  releaseNotes: process.env.LATEST_RELEASE_NOTES || 'v137.0 场景材质与第一人称枪械光影深度打磨：1) 升级行政楼玻璃幕墙（百叶窗/暖光室内纵深/双层天光斜向反光）、沥青战术公路（双车道磨损+虚线标线）与沙袋掩体粗麻布风化贴图；2) 强化第一人称视角双点专属补光与冷色边缘轮廓光，室内暗处枪械金属倒角依然清晰锐利！',
  autoPopupInstaller: true
};
const GM_ADMIN_KEY = String(process.env.GM_ADMIN_KEY || 'DELTA666').trim();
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
      headers: { 'User-Agent': 'FalconOps-Proxy/3.6' },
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
    headers: { 'User-Agent': 'FalconOps-Server/3.6', 'Accept': 'application/vnd.github+json' },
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
const MM_WAIT_SECONDS = 10;       // Strictly 10 seconds TOTAL matchmaking window!

// Global Account, Cloud Save, Device Anchor & Mail Registry
const usersByUid = new Map();        // uid -> UserRecord
const uidByNameLower = new Map();    // nameLower -> uid
const uidByDeviceId = new Map();     // androidDeviceId -> uid (survives APK uninstall & reinstall!)
const onlineByUid = new Map();       // uid -> client
const cloudSavesByUid = new Map();   // uid -> { uid, name, deviceId, updatedAt, data }
const mailboxesByName = new Map();   // nameLower -> [MailItem]
const globalBroadcastMails = [];     // last 30 server-wide GM gift mails
const claimedGlobalByUid = new Map();// uid -> Set(mailId)
const gmDispatchLog = [];            // last 50 GM mail dispatches

// Global & Private Chat History (in-memory ring buffers)
const worldChatHistory = [];      // persisted world lobby messages (up to 150)
const privateChats = new Map();   // "uidA|uidB" -> persisted private messages (up to 100)
const playerMarketListings = [];  // Cloud Player-to-Player Auction Listings (sorted low->high!)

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

function sanitizeAvatar(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'preset:falcon';
  if (/^preset:[a-z0-9_-]{1,24}$/i.test(s)) return s;
  if (s.startsWith('data:image/') && s.length <= 36000) return s;
  return 'preset:falcon';
}

function validateCallsign(name) {
  const clean = sanitizeName(name);
  if (clean.length < 2 || clean.length > 12) {
    return { ok: false, msg: '干员代号长度需为 2~12 个字符！' };
  }
  if (/^\s+$/.test(clean)) {
    return { ok: false, msg: '干员代号不能全为空格！' };
  }
  const reserved = ['猎隼干员01', '地铁特种兵', '特战干员', '房主', '系统', 'admin'];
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
        avatar: sanitizeAvatar(u.avatar),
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
      if (u.deviceId) {
        rec.deviceId = String(u.deviceId);
        uidByDeviceId.set(rec.deviceId, rec.uid);
      }
    }
    if (parsed.cloudSaves && typeof parsed.cloudSaves === 'object') {
      Object.keys(parsed.cloudSaves).forEach(uid => {
        const s = parsed.cloudSaves[uid];
        if (s && s.data) {
          cloudSavesByUid.set(String(uid), s);
          if (s.deviceId) uidByDeviceId.set(String(s.deviceId), String(uid));
        }
      });
    }
    if (parsed.mailboxes && typeof parsed.mailboxes === 'object') {
      Object.keys(parsed.mailboxes).forEach(k => {
        if (Array.isArray(parsed.mailboxes[k])) mailboxesByName.set(k.toLowerCase(), parsed.mailboxes[k].slice(-60));
      });
    }
    if (Array.isArray(parsed.globalMails)) {
      globalBroadcastMails.push(...parsed.globalMails.slice(-30));
    }
    if (parsed.claimedGlobal && typeof parsed.claimedGlobal === 'object') {
      Object.keys(parsed.claimedGlobal).forEach(uid => {
        if (Array.isArray(parsed.claimedGlobal[uid])) claimedGlobalByUid.set(String(uid), new Set(parsed.claimedGlobal[uid]));
      });
    }
    if (Array.isArray(parsed.gmLog)) {
      gmDispatchLog.push(...parsed.gmLog.slice(-50));
    }
    if (Array.isArray(parsed.worldChat)) {
      worldChatHistory.push(...parsed.worldChat.slice(-150));
    }
    if (parsed.privateChats && typeof parsed.privateChats === 'object') {
      Object.keys(parsed.privateChats).forEach(k => {
        if (Array.isArray(parsed.privateChats[k])) privateChats.set(k, parsed.privateChats[k].slice(-100));
      });
    }
    if (Array.isArray(parsed.playerMarketListings)) {
      playerMarketListings.push(...parsed.playerMarketListings.slice(-200));
    }
    console.log(`[DB] Loaded ${usersByUid.size} operators, ${cloudSavesByUid.size} cloud saves, ${mailboxesByName.size} mailboxes, ${playerMarketListings.length} market listings`);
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
          avatar: u.avatar || 'preset:falcon',
          deviceId: u.deviceId || '',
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
      const cloudSaves = {};
      for (const [k, v] of cloudSavesByUid.entries()) cloudSaves[k] = v;
      const mailboxes = {};
      for (const [k, v] of mailboxesByName.entries()) mailboxes[k] = v.slice(-60);
      const claimedGlobal = {};
      for (const [k, v] of claimedGlobalByUid.entries()) claimedGlobal[k] = Array.from(v).slice(-60);
      const privChatObj = {};
      for (const [k, v] of privateChats.entries()) privChatObj[k] = v.slice(-100);
      fs.writeFileSync(SOCIAL_DB_PATH, JSON.stringify({
        updatedAt: Date.now(),
        worldChat: worldChatHistory.slice(-150),
        privateChats: privChatObj,
        playerMarketListings: playerMarketListings.slice(-200),
        users,
        cloudSaves,
        mailboxes,
        globalMails: globalBroadcastMails.slice(-30),
        claimedGlobal,
        gmLog: gmDispatchLog.slice(-50)
      }), 'utf8');
    } catch (e) {}
  }, 1500);
}

// ================= MAILBOX & CLOUD SAVE HELPERS =================
function makeMailId() {
  return 'MAIL-' + Date.now().toString(36).toUpperCase() + '-' + Math.floor(1000 + Math.random() * 9000);
}

function sanitizeAttachments(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const a of rawList.slice(0, 24)) {
    if (!a || typeof a !== 'object') continue;
    const type = String(a.type || '').trim();
    if (type === 'cash') {
      const amount = Math.max(1, Math.min(999999999, Math.round(Number(a.amount) || 0)));
      if (amount > 0) out.push({ type: 'cash', amount, label: `信用币 ₵${amount.toLocaleString('en-US')}`, rarity: 'gold' });
    } else if (type === 'weapon' && a.weaponId) {
      const rawQ = String(a.quality || 'masterwork').trim().toLowerCase();
      const qMap = { masterwork: 'masterwork', excellent: 'masterwork', fine: 'fine', refined: 'fine', intact: 'intact', worn: 'worn', broken: 'worn' };
      const qNorm = qMap[rawQ] || 'intact';
      const qRarity = qNorm === 'masterwork' ? 'gold' : (qNorm === 'fine' ? 'purple' : (qNorm === 'worn' ? 'common' : 'blue'));
      out.push({
        type: 'weapon',
        weaponId: String(a.weaponId).slice(0, 24),
        quality: qNorm,
        fullMod: !!a.fullMod,
        label: String(a.label || a.weaponId).slice(0, 48),
        rarity: qRarity
      });
    } else if (type === 'valuable' && a.valId) {
      const count = Math.max(1, Math.min(20, Math.round(Number(a.count) || 1)));
      out.push({ type: 'valuable', valId: String(a.valId).slice(0, 32), count, label: String(a.label || a.valId).slice(0, 48), rarity: String(a.rarity || 'red') });
    } else if ((type === 'armor' || type === 'helmet') && a.level) {
      const level = Math.max(1, Math.min(6, Math.round(Number(a.level) || 6)));
      out.push({ type, level, label: String(a.label || `${level}级${type === 'armor' ? '防弹衣' : '头盔'}`).slice(0, 48), rarity: level >= 6 ? 'red' : (level >= 5 ? 'gold' : 'purple') });
    } else if (type === 'bag' || type === 'rig') {
      out.push({ type, itemId: String(a.itemId || (type === 'bag' ? 'bag_gt6' : 'rig_gt6')).slice(0, 24), label: String(a.label || (type === 'bag' ? '顶级重装背包' : '顶级战术胸挂')).slice(0, 48), rarity: 'red' });
    } else if (type === 'ammo') {
      const tier = Math.max(1, Math.min(6, Math.round(Number(a.tier) || 6)));
      const qty = Math.max(10, Math.min(300, Math.round(Number(a.qty) || 120)));
      out.push({ type: 'ammo', tier, qty, label: String(a.label || `Lv.${tier} 穿甲弹 ×${qty}`).slice(0, 48), rarity: tier >= 6 ? 'red' : (tier >= 5 ? 'gold' : 'purple') });
    } else if (type === 'consumable' && a.kind) {
      const count = Math.max(1, Math.min(20, Math.round(Number(a.count) || 3)));
      out.push({ type: 'consumable', kind: String(a.kind).slice(0, 16), count, label: String(a.label || a.kind).slice(0, 48), rarity: 'blue' });
    } else if (type === 'gun_skin' && a.skinId) {
      out.push({ type: 'gun_skin', skinId: String(a.skinId).slice(0, 32), label: String(a.label || a.skinId).slice(0, 48), rarity: 'red' });
    } else if (type === 'knife_skin' && a.skinId) {
      out.push({ type: 'knife_skin', skinId: String(a.skinId).slice(0, 32), label: String(a.label || a.skinId).slice(0, 48), rarity: 'red' });
    } else if (type === 'all_skins') {
      out.push({ type: 'all_skins', label: String(a.label || '✨ 全图鉴皮肤大礼包（全部枪皮 + 全部刀皮）').slice(0, 56), rarity: 'red' });
    }
  }
  return out;
}

function getPlayerMailboxList(uid, name) {
  const lower = sanitizeName(name || '').toLowerCase();
  const personal = lower ? (mailboxesByName.get(lower) || []) : [];
  const claimedG = claimedGlobalByUid.get(String(uid || '')) || new Set();
  const merged = [];
  for (const gm of globalBroadcastMails) {
    merged.push(Object.assign({}, gm, { claimed: claimedG.has(gm.id), isGlobal: true }));
  }
  for (const pm of personal) {
    merged.push(Object.assign({}, pm, { isGlobal: false }));
  }
  merged.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return merged.slice(0, 60);
}

function deliverGmMail({ targetName, isAll, sender, title, body, attachments }) {
  const cleanAtts = sanitizeAttachments(attachments);
  const mail = {
    id: makeMailId(),
    sender: sanitizeName(sender || '猎隼后勤司令部').slice(0, 24) || '猎隼后勤司令部',
    title: sanitizeName(title || '战区物资补给发放').slice(0, 40) || '战区物资补给发放',
    body: String(body || '司令部已将特批战术物资发放至您的邮箱，请查收！').slice(0, 300),
    attachments: cleanAtts,
    ts: Date.now(),
    claimed: false
  };

  let pushedOnline = 0;
  let targetLabel = '全服所有干员 (ALL)';
  if (isAll) {
    globalBroadcastMails.push(mail);
    while (globalBroadcastMails.length > 30) globalBroadcastMails.shift();
    for (const [uid, c] of onlineByUid.entries()) {
      if (c && c.socket && !c.socket.destroyed) {
        sendJson(c, { type: 'mail_new', mail: Object.assign({}, mail, { isGlobal: true, claimed: false }) });
        pushedOnline++;
      }
    }
  } else {
    const cleanTarget = sanitizeName(targetName || '');
    if (!cleanTarget) return { ok: false, error: '请输入目标玩家名字（或勾选全服发放）！' };
    const lower = cleanTarget.toLowerCase();
    targetLabel = cleanTarget;
    let box = mailboxesByName.get(lower);
    if (!box) { box = []; mailboxesByName.set(lower, box); }
    box.push(mail);
    if (box.length > 60) box.splice(0, box.length - 60);
    const uid = uidByNameLower.get(lower);
    if (uid && onlineByUid.has(uid)) {
      const c = onlineByUid.get(uid);
      sendJson(c, { type: 'mail_new', mail: Object.assign({}, mail, { isGlobal: false, claimed: false }) });
      pushedOnline = 1;
    }
  }

  gmDispatchLog.unshift({
    id: mail.id,
    target: targetLabel,
    title: mail.title,
    attSummary: cleanAtts.map(a => a.label).join('、') || '纯文本通知',
    pushedOnline,
    ts: mail.ts
  });
  if (gmDispatchLog.length > 50) gmDispatchLog.length = 50;
  scheduleSaveDb();
  return { ok: true, mail, pushedOnline, target: targetLabel };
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

function broadcastRoomRaw(room, rawText, excludeId, skipIds) {
  if (!room) return;
  const skipSet = (Array.isArray(skipIds) && skipIds.length) ? new Set(skipIds) : null;
  let frame = null;
  for (const c of room.clients.values()) {
    if (excludeId && c.id === excludeId) continue;
    if (skipSet && skipSet.has(c.id)) continue;
    if (!c.socket.destroyed) {
      if (!frame) frame = encodeWsFrame(rawText);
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
    avatar: rec.avatar || 'preset:falcon',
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
      avatar: fRec ? (fRec.avatar || 'preset:falcon') : 'preset:falcon',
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
    avatar: rec.avatar || 'preset:falcon',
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
      avatar: sanitizeAvatar(meta && meta.avatar),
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

  if (meta && meta.deviceId) {
    const dev = String(meta.deviceId).trim().slice(0, 64);
    if (dev) {
      rec.deviceId = dev;
      uidByDeviceId.set(dev, uid);
    }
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
  const pool = [0, 1, 2, 3, 4, 5, 6, 7, 8];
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
    ? Math.max(2, Math.min(9, Number(targetCount) || 9))
    : Math.max(2, Math.min(9, Number(targetCount) || 9));
  const key = `${mapId}|${mapTheme}|${isSolo ? 'solo' : 'squad'}|${cleanTarget}`;
  let q = mmQueues.get(key);
  if (!q) {
    const squadCap = isSolo ? 1 : 3;
    const numSquads = isSolo ? Math.max(2, cleanTarget) : 3;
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
  const waitingMore = false;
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
    isMatchmade: true,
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
    isMatchmade: true,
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
  // Rule: Strictly 10 seconds TOTAL! Launch immediately if full real players match; at 10s launch immediately with matched real players + AI fill!
  if (q.members.size >= q.targetCount) {
    launchMatchmakingQueue(q, 'full_real_players');
    return;
  }
  if (q.elapsedSec >= MM_WAIT_SECONDS) {
    launchMatchmakingQueue(q, 'ten_second_total');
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

  if (msg.type === 'p') {
    sendJson(client, { type: 'po', t: msg.t || 0, o: onlineByUid.size });
    return;
  }
  if (msg.type === 'ping') {
    sendJson(client, { type: 'pong', cts: msg.cts || 0, ts: Date.now(), onlineCount: onlineByUid.size });
    return;
  }

  // ===== 1. ACCOUNT AUTH, DEVICE AUTO-RECOVERY & UNIQUE CALLSIGN REGISTRATION =====
  if (msg.type === 'auth_hello') {
    const uid = String(msg.uid || '').trim().slice(0, 32);
    const rawName = sanitizeName(msg.name || '');
    const deviceId = String(msg.deviceId || '').trim().slice(0, 64);
    const localUpdatedAt = Number(msg.localUpdatedAt) || 0;

    // AUTO-RECOVERY AFTER APK UNINSTALL & REINSTALL via persistent Android Device Anchor ID!
    if ((!rawName || !uid) && deviceId && uidByDeviceId.has(deviceId)) {
      const boundUid = uidByDeviceId.get(deviceId);
      const boundRec = usersByUid.get(boundUid);
      if (boundRec) {
        const rec = bindClientAccount(client, boundRec.uid, boundRec.name, Object.assign({}, msg, { deviceId }));
        const saved = cloudSavesByUid.get(rec.uid) || null;
        console.log(`[AUTO-RECOVER] Restored ${rec.name} (${rec.uid}) via deviceId after reinstall!`);
        sendJson(client, {
          type: 'auth_result',
          ok: true,
          needRegister: false,
          autoRecovered: true,
          uid: rec.uid,
          name: rec.name,
          social: buildSocialSnapshot(rec.uid),
          mailbox: getPlayerMailboxList(rec.uid, rec.name),
          cloudSave: saved ? saved.data : null,
          cloudSaveUpdatedAt: saved ? saved.updatedAt : 0,
          worldChat: worldChatHistory.slice(-25),
          latestApp: cachedLatestApp
        });
        return;
      }
    }

    if (!uid || !rawName) {
      sendJson(client, { type: 'auth_result', ok: true, needRegister: true, onlineCount: onlineByUid.size, latestApp: cachedLatestApp });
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
      // If same deviceId owns this name (reinstalled with fresh local UID), seamlessly bind to original account!
      const ownerRec = usersByUid.get(ownerUid);
      if (deviceId && ownerRec && ownerRec.deviceId === deviceId) {
        const rec = bindClientAccount(client, ownerRec.uid, ownerRec.name, Object.assign({}, msg, { deviceId }));
        const saved = cloudSavesByUid.get(rec.uid) || null;
        sendJson(client, {
          type: 'auth_result',
          ok: true,
          needRegister: false,
          autoRecovered: true,
          uid: rec.uid,
          name: rec.name,
          social: buildSocialSnapshot(rec.uid),
          mailbox: getPlayerMailboxList(rec.uid, rec.name),
          cloudSave: saved ? saved.data : null,
          cloudSaveUpdatedAt: saved ? saved.updatedAt : 0,
          worldChat: worldChatHistory.slice(-25),
          latestApp: cachedLatestApp
        });
        return;
      }
      sendJson(client, {
        type: 'auth_result',
        ok: false,
        needRegister: true,
        reason: 'duplicate',
        msg: `干员代号【${v.clean}】已被其他玩家注册，请重新设定唯一代号或点击恢复原存档！`
      });
      return;
    }
    const rec = bindClientAccount(client, uid, v.clean, Object.assign({}, msg, { deviceId }));
    const saved = cloudSavesByUid.get(rec.uid) || null;
    const sendCloudSave = (saved && saved.data && (saved.updatedAt > localUpdatedAt + 2000 || localUpdatedAt <= 0)) ? saved.data : null;
    console.log(`[AUTH] ${rec.name} (${rec.uid}) online. Users: ${usersByUid.size}, Online: ${onlineByUid.size}`);
    sendJson(client, {
      type: 'auth_result',
      ok: true,
      needRegister: false,
      uid: rec.uid,
      name: rec.name,
      social: buildSocialSnapshot(rec.uid),
      mailbox: getPlayerMailboxList(rec.uid, rec.name),
      cloudSave: sendCloudSave,
      cloudSaveUpdatedAt: saved ? saved.updatedAt : 0,
      worldChat: worldChatHistory.slice(-25),
      latestApp: cachedLatestApp
    });
    return;
  }

  // Manual Cloud Account & Save Recovery by Callsign (for switching phones or reinstalling!)
  if (msg.type === 'recover_account') {
    const clean = sanitizeName(msg.name || '');
    const deviceId = String(msg.deviceId || '').trim().slice(0, 64);
    const lower = clean.toLowerCase();
    const ownerUid = uidByNameLower.get(lower);
    if (!ownerUid || !usersByUid.has(ownerUid)) {
      sendJson(client, { type: 'recover_result', ok: false, msg: `未在云端找到干员【${clean}】的存档记录，请检查名字是否拼写正确！` });
      return;
    }
    const rec = bindClientAccount(client, ownerUid, usersByUid.get(ownerUid).name, Object.assign({}, msg, { deviceId }));
    const saved = cloudSavesByUid.get(rec.uid) || null;
    console.log(`[RECOVER] Operator ${rec.name} (${rec.uid}) recovered cloud save! hasSave=${!!saved}`);
    sendJson(client, {
      type: 'recover_result',
      ok: true,
      uid: rec.uid,
      name: rec.name,
      social: buildSocialSnapshot(rec.uid),
      mailbox: getPlayerMailboxList(rec.uid, rec.name),
      cloudSave: saved ? saved.data : null,
      cloudSaveUpdatedAt: saved ? saved.updatedAt : 0,
      worldChat: worldChatHistory.slice(-25),
      msg: saved
        ? `✅ 已成功找回【${rec.name}】的云端存档、仓库与邮件！`
        : `✅ 已登录原账号【${rec.name}】并同步好友与邮箱！`
    });
    return;
  }

  // Push Full Player Profile Save to Cloud (keeps save alive across APK uninstalls!)
  if (msg.type === 'cloud_save_push') {
    if (!client.uid || !msg.data || typeof msg.data !== 'object') return;
    const rawStr = JSON.stringify(msg.data);
    if (rawStr.length > 260 * 1024) return; // safety cap 260KB
    const rec = usersByUid.get(client.uid);
    const dev = String(msg.deviceId || (rec && rec.deviceId) || '').trim().slice(0, 64);
    if (dev && rec) {
      rec.deviceId = dev;
      uidByDeviceId.set(dev, client.uid);
    }
    const ts = Number(msg.updatedAt) || Date.now();
    cloudSavesByUid.set(client.uid, {
      uid: client.uid,
      name: (rec && rec.name) || client.name || '',
      deviceId: dev,
      updatedAt: ts,
      data: msg.data
    });
    scheduleSaveDb();
    sendJson(client, { type: 'cloud_save_ack', updatedAt: ts });
    return;
  }

  // ===== 1.2 IN-GAME MAILBOX (GET / CLAIM / DELETE) =====
  if (msg.type === 'get_mail') {
    if (!client.uid) return;
    const rec = usersByUid.get(client.uid);
    sendJson(client, {
      type: 'mail_list',
      mails: getPlayerMailboxList(client.uid, (rec && rec.name) || client.name || '')
    });
    return;
  }

  if (msg.type === 'claim_mail') {
    if (!client.uid) return;
    const rec = usersByUid.get(client.uid);
    const lower = ((rec && rec.nameLower) || sanitizeName(client.name || '').toLowerCase());
    const wantId = String(msg.mailId || '');
    const claimedNow = [];
    const personal = mailboxesByName.get(lower) || [];
    let claimedG = claimedGlobalByUid.get(client.uid);
    if (!claimedG) { claimedG = new Set(); claimedGlobalByUid.set(client.uid, claimedG); }

    for (const pm of personal) {
      if (!pm.claimed && (wantId === 'ALL' || pm.id === wantId)) {
        pm.claimed = true;
        claimedNow.push(pm);
      }
    }
    for (const gm of globalBroadcastMails) {
      if (!claimedG.has(gm.id) && (wantId === 'ALL' || gm.id === wantId)) {
        claimedG.add(gm.id);
        claimedNow.push(Object.assign({}, gm, { claimed: true, isGlobal: true }));
      }
    }
    if (claimedNow.length) scheduleSaveDb();
    sendJson(client, {
      type: 'mail_claim_result',
      ok: claimedNow.length > 0,
      claimed: claimedNow,
      mails: getPlayerMailboxList(client.uid, (rec && rec.name) || client.name || '')
    });
    return;
  }

  if (msg.type === 'delete_mail') {
    if (!client.uid) return;
    const rec = usersByUid.get(client.uid);
    const lower = ((rec && rec.nameLower) || sanitizeName(client.name || '').toLowerCase());
    const wantId = String(msg.mailId || '');
    const personal = mailboxesByName.get(lower);
    if (personal && personal.length) {
      const next = personal.filter(m => {
        if (wantId === 'READ') return !m.claimed;
        return m.id !== wantId;
      });
      mailboxesByName.set(lower, next);
      scheduleSaveDb();
    }
    sendJson(client, {
      type: 'mail_list',
      mails: getPlayerMailboxList(client.uid, (rec && rec.name) || client.name || '')
    });
    return;
  }

  if (msg.type === 'register_name') {
    const uid = String(msg.uid || '').trim().slice(0, 32);
    const deviceId = String(msg.deviceId || '').trim().slice(0, 64);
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
        msg: `❌ 干员代号【${v.clean}】已被其他玩家占用！如果这是你之前的账号，请点击下方【☁ 恢复原云端存档】直接找回！`
      });
      return;
    }
    const rec = bindClientAccount(client, uid, v.clean, Object.assign({}, msg, { deviceId }));
    console.log(`[REGISTER] New/Updated operator: ${rec.name} (${rec.uid}). Total users: ${usersByUid.size}`);
    sendJson(client, {
      type: 'register_result',
      ok: true,
      uid: rec.uid,
      name: rec.name,
      social: buildSocialSnapshot(rec.uid),
      mailbox: getPlayerMailboxList(rec.uid, rec.name),
      worldChat: worldChatHistory.slice(-25),
      msg: `✅ 干员建档成功！欢迎加入 F.S.C.，【${rec.name}】！`
    });
    return;
  }

  // ===== 1.5 GLOBAL WORLD CHAT & FRIEND PRIVATE CHAT (OUT-OF-RAID LOBBY CHAT) =====
  if (msg.type === 'get_world_chat') {
    const enriched = worldChatHistory.slice(-40).map(m => {
      const u = m && m.uid ? usersByUid.get(m.uid) : null;
      return Object.assign({}, m, { avatar: (u && u.avatar) || m.avatar || 'preset:falcon' });
    });
    sendJson(client, { type: 'world_chat_history', messages: enriched });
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
      avatar: (rec && rec.avatar) || client.avatar || 'preset:falcon',
      operatorId: rec ? rec.operatorId : (client.operatorId || 'dwolf'),
      level: rec ? rec.level : 1,
      text,
      ts: now
    };
    worldChatHistory.push(entry);
    if (worldChatHistory.length > 150) worldChatHistory.shift();
    scheduleSaveDb();
    broadcastAll(entry);
    return;
  }

  if (msg.type === 'get_private_chat') {
    if (!client.uid) return;
    const targetUid = String(msg.targetUid || '').trim();
    if (!targetUid) return;
    const key = getPrivateChatKey(client.uid, targetUid);
    const enriched = (privateChats.get(key) || []).slice(-40).map(m => {
      const u = m && m.fromUid ? usersByUid.get(m.fromUid) : null;
      return Object.assign({}, m, { fromAvatar: (u && u.avatar) || m.fromAvatar || 'preset:falcon' });
    });
    sendJson(client, {
      type: 'private_chat_history',
      targetUid,
      messages: enriched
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
      fromAvatar: selfRec.avatar || client.avatar || 'preset:falcon',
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
    if (hist.length > 100) hist.shift();
    scheduleSaveDb();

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

    const note = sanitizeName(msg.note || '请求添加你为战友，一起黑水大坝摸金！').slice(0, 30);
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
      fromAvatar: self.avatar || 'preset:falcon',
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
      msg: `⚔ 已向【${targetRec.name}】发出组队邀请（房间号 ${room.code}）！`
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
      if (msg.avatar) { rec.avatar = sanitizeAvatar(msg.avatar); scheduleSaveDb(); }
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
    // If queue just became full, auto-launch immediately!
    if (q.members.size >= q.targetCount) {
      launchMatchmakingQueue(q, 'full_real_players');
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
    const rec = client.uid ? usersByUid.get(client.uid) : null;
    broadcastRoom(room, {
      type: 'room_chat',
      id: client.id,
      uid: client.uid || '',
      name: client.name,
      avatar: (rec && rec.avatar) || client.avatar || 'preset:falcon',
      text,
      ts: Date.now()
    });
  } else if (msg.type === 'raid_chat') {
    const text = sanitizeName(msg.text || '').slice(0, 100);
    if (!text) return;
    const rec = client.uid ? usersByUid.get(client.uid) : null;
    broadcastRoom(room, {
      type: 'raid_chat',
      id: client.id,
      uid: client.uid || '',
      name: client.name,
      avatar: (rec && rec.avatar) || client.avatar || 'preset:falcon',
      scope: msg.scope === 'all' ? 'all' : 'team',
      teamId: typeof msg.teamId === 'number' ? msg.teamId : 1,
      text,
      ts: Date.now()
    });
  } else if (msg.type === 'market_get_listings') {
    const sorted = playerMarketListings.slice().sort((a, b) => (a.price || 0) - (b.price || 0));
    sendJson(client, { type: 'market_listings', listings: sorted });
    return;
  } else if (msg.type === 'market_list_item') {
    if (!client.uid || !msg.item) return;
    const baseVal = Math.max(500, Math.round(Number(msg.item.value) || 10000));
    const minP = Math.max(200, Math.round(baseVal * 0.5));
    const maxP = Math.round(baseVal * 3.0);
    const price = Math.max(minP, Math.min(maxP, Math.round(Number(msg.price) || baseVal)));
    const listing = {
      id: 'mk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      sellerUid: client.uid,
      sellerName: client.name || '特战干员',
      item: msg.item,
      price,
      baseVal,
      listedAt: Date.now()
    };
    playerMarketListings.push(listing);
    if (playerMarketListings.length > 200) playerMarketListings.shift();
    scheduleSaveDb();
    const sorted = playerMarketListings.slice().sort((a, b) => (a.price || 0) - (b.price || 0));
    sendJson(client, { type: 'market_list_result', ok: true, listing, listings: sorted });
    // Broadcast updated market to all connected lobby clients
    wss.clients.forEach(c => { if (c.readyState === 1 && c !== client) sendJson(c, { type: 'market_listings', listings: sorted }); });
    return;
  } else if (msg.type === 'market_buy_item') {
    if (!client.uid || !msg.listingId) return;
    const idx = playerMarketListings.findIndex(l => l.id === msg.listingId);
    if (idx === -1) {
      sendJson(client, { type: 'market_buy_result', ok: false, error: '该商品已被其他玩家抢先买走！' });
      return;
    }
    const listing = playerMarketListings[idx];
    if (listing.sellerUid === client.uid) {
      // Seller cancelling/reclaiming their own listing -> return item free!
      playerMarketListings.splice(idx, 1);
      scheduleSaveDb();
      const sorted = playerMarketListings.slice().sort((a, b) => (a.price || 0) - (b.price || 0));
      sendJson(client, { type: 'market_buy_result', ok: true, reclaimed: true, listing, listings: sorted });
      wss.clients.forEach(c => { if (c.readyState === 1 && c !== client) sendJson(c, { type: 'market_listings', listings: sorted }); });
      return;
    }
    playerMarketListings.splice(idx, 1);
    // Deliver sale proceeds straight to seller's in-game Mailbox so offline sellers get paid too!
    const sellerKey = String(listing.sellerName || '').trim().toLowerCase();
    if (sellerKey) {
      let box = mailboxesByName.get(sellerKey);
      if (!box) { box = []; mailboxesByName.set(sellerKey, box); }
      const mailObj = {
        id: 'sale_' + Date.now().toString(36),
        title: `💰 交易行售出：${(listing.item && listing.item.name) || '物品'}`,
        body: `玩家【${client.name || '干员'}】以 ₡${listing.price.toLocaleString()} 购买了您上架的【${(listing.item && listing.item.name) || '物资'}】，货款已送达邮箱！`,
        sender: '猎隼交易行结算中心',
        ts: Date.now(),
        claimed: false,
        rewards: { cash: listing.price }
      };
      box.push(mailObj);
      if (box.length > 60) box.shift();
      // Notify seller live if online
      const sellerClient = onlineByUid.get(listing.sellerUid);
      if (sellerClient && sellerClient.readyState === 1) {
        sendJson(sellerClient, { type: 'mail_new', mail: mailObj });
      }
    }
    scheduleSaveDb();
    const sorted = playerMarketListings.slice().sort((a, b) => (a.price || 0) - (b.price || 0));
    sendJson(client, { type: 'market_buy_result', ok: true, reclaimed: false, listing, listings: sorted });
    wss.clients.forEach(c => { if (c.readyState === 1 && c !== client) sendJson(c, { type: 'market_listings', listings: sorted }); });
    return;
  } else if (msg.type === 'match_return') {
    if (room.isMatchmade) {
      // Temporary matchmade room: leave automatically on return to lobby so matched opponents/strangers NEVER get auto-pulled into your squad!
      leaveCurrentRoom(client);
      client.status = 'lobby';
      sendJson(client, { type: 'room_left' });
      if (client.uid) notifyFriendsPresence(client.uid);
      return;
    }
    room.inMatch = false;
    client.status = 'room';
    if (client.uid) notifyFriendsPresence(client.uid);
    broadcastRoomState(room);
  } else if (msg.type === 'start_match') {
    if (client.id !== room.hostId) return;
    const mapId = msg.mapId || room.mapId || 'zerodam';
    const mapTheme = msg.mapTheme || room.mapTheme || 'normal';
    const isDuel = (mapId === 'duel_wood');

    // Enforce ALL teammates ready before host can launch!
    const notReadyNames = [];
    for (const c of room.clients.values()) {
      if (c.id !== room.hostId && !c.ready) notReadyNames.push(c.name || '队友');
    }
    if (notReadyNames.length > 0) {
      sendJson(client, { type: 'error', message: `⚠ 队友 ${notReadyNames.join('、')} 尚未准备就绪，请等待全员准备后再开启！` });
      return;
    }
    if (isDuel && room.clients.size !== 2) {
      sendJson(client, { type: 'error', message: '⚔ 木板对掏 1v1 仅支持 2 人组队真人单挑！' });
      return;
    }

    room.inMatch = true;
    const gameMode = isDuel ? 'duel' : (msg.gameMode || room.mode || 'squad');
    const spawnOrder = getRandomizedSpawnOrder(Math.max(2, room.clients.size));
    const players = [];
    let pIdx = 0;
    for (const c of room.clients.values()) {
      c.status = 'raid';
      if (c.uid) notifyFriendsPresence(c.uid);
      // In 1v1 Wood-Board Duel, split the 2 squadmates into Team 1 (Blue) vs Team 2 (Red)!
      const tid = isDuel ? (pIdx === 0 ? 1 : 2) : ((gameMode === 'solo') ? (pIdx + 1) : 1);
      const sIdx = (isDuel || gameMode === 'solo') ? spawnOrder[pIdx % spawnOrder.length] : spawnOrder[0];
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
    const botCount = isDuel ? 0 : (typeof msg.botCount === 'number' ? msg.botCount : 12);
    console.log(`[MATCH ${room.code}] ${mapId}/${mapTheme}/${gameMode} players=${players.length} bots=${botCount} seed=${seed}`);
    broadcastRoom(room, { type: 'match_start', roomCode: room.code, seed, botCount, mapId, mapTheme, gameMode, players });
  } else if (
    msg.type === 's' ||
    msg.type === 'state' ||
    msg.type === 'duel_round_end' ||
    msg.type === 'duel_round_sync' ||
    msg.type === 'inspect' ||
    msg.type === 'bs' ||
    msg.type === 'bot_sync' ||
    msg.type === 'vehicle_sync' ||
    msg.type === 'fire' ||
    msg.type === 'melee' ||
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
      msg.type === 'duel_round_end' ||
      msg.type === 'duel_round_sync' ||
      msg.type === 'bs' ||
      msg.type === 'bot_sync' ||
      msg.type === 'vehicle_sync' ||
      msg.type === 'fire' ||
      msg.type === 'melee' ||
      msg.type === 'op_skill' ||
      msg.type === 'loot_drop' ||
      msg.type === 'player_extract' ||
      msg.type === 'player_knocked' ||
      msg.type === 'throw' ||
      msg.type === 'glass_break'
    ) ? client.id : null;
    broadcastRoomRaw(room, rawText, excludeSender, msg._skip);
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

function buildGmAdminHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>猎隼后勤司令部 · 玩家邮箱物资发放台</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  body { background: radial-gradient(circle at top, #10242c 0%, #070d13 70%); color: #e8f3f8; min-height: 100vh; padding: 16px; }
  .wrap { max-width: 1060px; margin: 0 auto; }
  .top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; padding: 16px 20px; background: rgba(12,24,34,0.9); border: 1px solid rgba(30,240,163,0.35); border-radius: 14px; margin-bottom: 16px; }
  .brand h1 { font-size: 20px; color: #1ef0a3; letter-spacing: 0.5px; }
  .brand small { color: #8ab2c4; font-size: 12px; }
  .stats { display: flex; gap: 10px; flex-wrap: wrap; }
  .stat { background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 6px 12px; text-align: center; }
  .stat b { display: block; font-size: 16px; color: #1ef0a3; }
  .stat span { font-size: 11px; color: #8aa4b4; }
  .grid { display: grid; grid-template-columns: 1.25fr 0.95fr; gap: 16px; }
  @media (max-width: 820px) { .grid { grid-template-columns: 1fr; } }
  .card { background: rgba(11,20,29,0.92); border: 1px solid rgba(255,255,255,0.12); border-radius: 14px; padding: 16px; margin-bottom: 16px; }
  .card h2 { font-size: 15px; color: #ffd45e; margin-bottom: 12px; display: flex; align-items: center; gap: 6px; }
  label { display: block; font-size: 12px; color: #9db8c8; margin: 8px 0 4px; }
  input[type=text], input[type=password], input[type=number], select, textarea {
    width: 100%; background: rgba(5,10,16,0.9); color: #eef7fc; border: 1px solid rgba(30,240,163,0.3);
    border-radius: 9px; padding: 10px 12px; font-size: 14px; outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: #1ef0a3; box-shadow: 0 0 0 2px rgba(30,240,163,0.18); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .row > * { flex: 1; min-width: 110px; }
  .btn { border: none; border-radius: 9px; padding: 9px 14px; font-weight: 700; font-size: 13px; cursor: pointer; transition: 0.15s; color: #051611; background: linear-gradient(135deg, #1ef0a3, #11b981); }
  .btn:hover { filter: brightness(1.1); transform: translateY(-1px); }
  .btn.gold { background: linear-gradient(135deg, #ffd45e, #e89f24); color: #1d1202; }
  .btn.red { background: linear-gradient(135deg, #ff5468, #cc263a); color: #fff; }
  .btn.ghost { background: rgba(255,255,255,0.08); color: #d8ecf5; border: 1px solid rgba(255,255,255,0.15); }
  .btn.sm { padding: 6px 10px; font-size: 12px; flex: 0 0 auto; min-width: auto; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; max-height: 150px; overflow-y: auto; }
  .pchip { padding: 5px 10px; border-radius: 99px; font-size: 12px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14); cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
  .pchip:hover { border-color: #1ef0a3; background: rgba(30,240,163,0.14); }
  .pchip .dot { width: 7px; height: 7px; border-radius: 50%; background: #5a6c78; }
  .pchip.online .dot { background: #1ef0a3; box-shadow: 0 0 6px #1ef0a3; }
  .cart { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; min-height: 54px; padding: 10px; background: rgba(0,0,0,0.3); border-radius: 10px; border: 1px dashed rgba(30,240,163,0.3); }
  .citem { display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; border-radius: 8px; background: rgba(255,255,255,0.06); border-left: 3px solid #1ef0a3; font-size: 13px; }
  .citem.red { border-left-color: #ff445a; color: #ffd4da; }
  .citem.gold { border-left-color: #ffd45e; color: #ffefc2; }
  .citem.purple { border-left-color: #b77cff; color: #ebd9ff; }
  .citem.blue { border-left-color: #4da8ff; color: #d6ecff; }
  .citem.common { border-left-color: #9aa5b1; color: #dce3ea; }
  .citem button { background: none; border: none; color: #ff6b7c; font-size: 16px; cursor: pointer; padding: 0 4px; }
  .toast { margin-top: 10px; padding: 10px 14px; border-radius: 10px; font-size: 13px; font-weight: 700; display: none; }
  .toast.ok { display: block; background: rgba(30,240,163,0.16); border: 1px solid #1ef0a3; color: #8dffcf; }
  .toast.err { display: block; background: rgba(255,68,90,0.16); border: 1px solid #ff445a; color: #ff9da9; }
  .log-item { padding: 8px 10px; border-radius: 8px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); margin-bottom: 6px; font-size: 12px; }
  .log-item b { color: #1ef0a3; }
  .log-item small { color: #87a2b3; display: block; margin-top: 3px; }
  .tab-btns { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
  .tab-btn { padding: 6px 12px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.05); color: #cde2ee; font-size: 12px; font-weight: 700; cursor: pointer; }
  .tab-btn.active { background: rgba(30,240,163,0.2); border-color: #1ef0a3; color: #1ef0a3; }
  .pane { display: none; }
  .pane.active { display: block; }
  .check-line { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; color: #ffd45e; cursor: pointer; }
  .check-line input { width: auto; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="brand">
      <h1>▲ 猎隼后勤司令部 · 玩家邮箱物资发放控制台</h1>
      <small>《猎隼行动》实时云端发奖 · 在线玩家秒到账 · 离线玩家上线自动进邮箱</small>
    </div>
    <div class="stats">
      <div class="stat"><b id="st-online">0</b><span>当前在线</span></div>
      <div class="stat"><b id="st-users">0</b><span>建档玩家</span></div>
      <div class="stat"><b id="st-saves">0</b><span>云端存档</span></div>
    </div>
  </div>

  <div class="grid">
    <div>
      <div class="card">
        <h2>1. 目标收件人与司令部密钥</h2>
        <div class="row">
          <div>
            <label>目标玩家名字（精确输入游戏内干员代号）</label>
            <input type="text" id="target-name" placeholder="例如：神明（可点击下方已建档玩家自动填入）" />
          </div>
          <div style="flex:0.65;">
            <label>GM 管理密钥（默认 DELTA666）</label>
            <input type="password" id="gm-key" value="DELTA666" />
          </div>
        </div>
        <label class="check-line"><input type="checkbox" id="chk-all" /> 📢 勾选此项改为【全服所有玩家】统一发放全服福利邮件</label>
        <label>已建档玩家列表（点击名字快速选中，<span style="color:#1ef0a3">● 绿点 = 当前在线</span>）：</label>
        <div id="player-chips" class="chips"><span style="font-size:12px;color:#789;">正在读取服务器玩家列表...</span></div>
      </div>

      <div class="card">
        <h2>2. 选择要发放的物资附件（可自由叠加多件）</h2>
        <div class="tab-btns">
          <button class="tab-btn active" onclick="switchTab('cash',this)">💰 信用币</button>
          <button class="tab-btn" onclick="switchTab('red',this)">💎 绝世大红</button>
          <button class="tab-btn" onclick="switchTab('gun',this)">🔫 枪械武器</button>
          <button class="tab-btn" onclick="switchTab('gear',this)">🛡 头甲弹药</button>
          <button class="tab-btn" onclick="switchTab('skin',this)">✨ 传说枪皮/刀皮</button>
        </div>

        <div id="pane-cash" class="pane active">
          <div class="row" style="margin-bottom:8px;">
            <button class="btn gold sm" onclick="addCash(1000000)">+100万 信用币</button>
            <button class="btn gold sm" onclick="addCash(5000000)">+500万 信用币</button>
            <button class="btn gold sm" onclick="addCash(10000000)">+1000万 信用币</button>
            <button class="btn gold sm" onclick="addCash(50000000)">+5000万 信用币</button>
          </div>
          <div class="row">
            <input type="number" id="custom-cash" value="2000000" min="1" placeholder="输入自定义金额" />
            <button class="btn sm" onclick="addCash(Number(document.getElementById('custom-cash').value))">➕ 加入附件</button>
          </div>
        </div>

        <div id="pane-red" class="pane">
          <div class="row">
            <select id="sel-red">
              <option value="africa_heart|星核蓝钻 [绝世大红]|red">💎 星核蓝钻 [绝世大红]</option>
              <option value="ocean_tear|沧澜之心 [绝世大红]|red">💧 沧澜之心 [绝世大红]</option>
              <option value="claudius_bust|古帝金像 [大红]|red">🗿 古帝金像 [大红]</option>
              <option value="quantum_storage|量子存储 [大红]|red">⚛ 量子存储 [大红]</option>
              <option value="mandel|量子黑匣 [大红]|red">🔮 量子黑匣 [大红]</option>
              <option value="musket_replica|滑膛枪展品 [大红]|red">🏺 滑膛枪展品 [大红]</option>
              <option value="blade_server|刀片服务器 [大红]|red">🖥 刀片服务器 [大红]</option>
              <option value="sat_dish|军用卫星锅 [大红]|red">🛰 军用卫星锅 [大红]</option>
              <option value="ventilator|复苏呼吸机 [大红]|red">🩺 复苏呼吸机 [大红]</option>
              <option value="portable_radar|便携军用雷达 [大红]|red">📡 便携军用雷达 [大红]</option>
              <option value="mbt_model|主战坦克模型 [大红]|red">🛡 主战坦克模型 [大红]</option>
              <option value="flight_recorder|航空黑匣子 [大红]|red">📟 航空黑匣子 [大红]</option>
              <option value="mil_drone|军用侦察无人机 [大红]|red">🛸 军用侦察无人机 [大红]</option>
              <option value="golden_gazelle|鎏金猎隼雕像 [大红]|red">🦌 鎏金猎隼雕像 [大红]</option>
              <option value="shell|军用炮弹 [大红]|red">💣 军用炮弹 [大红]</option>
              <option value="rolex_watch|机械腕表·绿水鬼 [红]|red">⏱ 机械腕表·绿水鬼 [红]</option>
              <option value="saeed_watch|督军金怀表 [红]|red">⌚ 督军金怀表 [红]</option>
              <option value="battery|高能燃料电池 [金]|gold">🔋 高能燃料电池 [金]</option>
              <option value="gpu|军工显卡 [金]|gold">💾 军工显卡 [金]</option>
              <option value="goldbar|纯金金条 [金]|gold">🪙 纯金金条 [金]</option>
            </select>
            <input type="number" id="red-count" value="1" min="1" max="10" style="flex:0.35;" />
            <button class="btn red sm" onclick="addRed()">➕ 加入大红</button>
          </div>
        </div>

        <div id="pane-gun" class="pane">
          <div class="row">
            <select id="sel-gun">
              <option value="M250|M250 通用机枪">M250 通用机枪</option>
              <option value="AWM|AWM 狙击步枪">AWM 狙击步枪</option>
              <option value="M7|M7 战斗步枪">M7 战斗步枪</option>
              <option value="K416|K416 突击步枪">K416 突击步枪</option>
              <option value="SCARH|SCAR-H 战斗步枪">SCAR-H 战斗步枪</option>
              <option value="M4A1|M4A1 突击步枪">M4A1 突击步枪</option>
              <option value="AKM|AKM 突击步枪">AKM 突击步枪</option>
              <option value="P90|P90 冲锋枪">P90 冲锋枪</option>
              <option value="VECTOR|Vector 冲锋枪">Vector 冲锋枪</option>
              <option value="ASVAL|AS-VAL 静音步枪">AS-VAL 静音步枪</option>
              <option value="M82A1|M82A1 重型反器材狙">M82A1 重型反器材狙</option>
              <option value="ASH12|ASh-12 重型步枪">ASh-12 重型步枪</option>
              <option value="PKM|PKM 通用机枪">PKM 通用机枪</option>
              <option value="AUG|AUG 突击步枪">AUG 突击步枪</option>
              <option value="SVD|SVD 精确射手步枪">SVD 精确射手步枪</option>
              <option value="AA12|AA-12 自动霰弹枪">AA-12 自动霰弹枪</option>
              <option value="MP5|MP5 冲锋枪">MP5 冲锋枪</option>
              <option value="M870|M870 霰弹枪">M870 霰弹枪</option>
              <option value="DEAGLE|沙漠之鹰">沙漠之鹰</option>
            </select>
            <select id="sel-gun-q" style="flex:0.68;">
              <option value="masterwork">卓越品质 (金)</option>
              <option value="fine">精致品质 (紫)</option>
              <option value="intact">完好品质 (蓝)</option>
              <option value="worn">破损品质 (灰)</option>
            </select>
          </div>
          <label class="check-line"><input type="checkbox" id="chk-fullmod" checked /> 🔧 附带顶级满改配件</label>
          <div style="margin-top:8px;"><button class="btn sm" onclick="addGun()">➕ 加入武器</button></div>
        </div>

        <div id="pane-gear" class="pane">
          <div class="row" style="margin-bottom:8px;">
            <button class="btn red sm" onclick="addGear('helmet',6,'6级 钛合金防弹头盔')">⛑ 6级头盔</button>
            <button class="btn red sm" onclick="addGear('armor',6,'6级 泰坦重型防弹衣')">🛡 6级护甲</button>
            <button class="btn red sm" onclick="addGear('bag','bag_heavy','HLS-2 重型背包 (28格)')">🎒 顶级28格大包</button>
            <button class="btn red sm" onclick="addGear('rig','rig_hurricane','飓风战术胸挂 (20格)')">🦺 顶级20格胸挂</button>
            <button class="btn gold sm" onclick="addAmmo(6,120)">🔥 Lv.6 金弹×120</button>
            <button class="btn ghost sm" onclick="addCons('medkit',5,'军用急救包')">➕ 急救包×5</button>
          </div>
          <button class="btn gold sm" onclick="addFullSixPack()">⚡ 一键添加【全套六套+金弹】大礼包</button>
        </div>

        <div id="pane-skin" class="pane">
          <div class="row">
            <select id="sel-gunskin">
              <option value="val_prime|M4A1-紫金圣辉·耀光">✨ M4A1-紫金圣辉·耀光 [究极典藏·专属换弹/打击]</option>
              <option value="val_reaver|K416-掠影魔镰·幽冥">✨ K416-掠影魔镰·幽冥 [究极典藏·念力换弹/打击]</option>
              <option value="val_singularity|AKM-奇点黑洞·湮灭">✨ AKM-奇点黑洞·湮灭 [究极典藏·黑洞换弹/打击]</option>
              <option value="val_ion|SCAR-H-离子核芯·超导">✨ SCAR-H-离子核芯·超导 [究极典藏·核芯换弹/打击]</option>
              <option value="val_gaia|AWM-古树晶灵·复苏">✨ AWM-古树晶灵·复苏 [究极典藏·晶灵换弹/打击]</option>
              <option value="val_chaos|M250-混沌序曲·裂雷">✨ M250-混沌序曲·裂雷 [究极典藏·裂雷换弹/打击]</option>
              <option value="arcade_s2|M250-星穹脉冲·幻影">🔫 M250-星穹脉冲·幻影 [至臻红]</option>
              <option value="mythic_dragon|M4A1-炽焰龙鳞·焚天">🔫 M4A1-炽焰龙鳞·焚天 [至臻红]</option>
              <option value="mythic_void|K416-虚空量子·蚀影">🔫 K416-虚空量子·蚀影 [至臻红]</option>
              <option value="mythic_frost|SCAR-H-极寒霜狼·凛冬">🔫 SCAR-H-极寒霜狼·凛冬 [至臻红]</option>
              <option value="mythic_thunder|P90-雷霆宙斯·电弧">🔫 P90-雷霆宙斯·电弧 [至臻红]</option>
              <option value="mythic_mecha|M7-零号机甲·钛核">🔫 M7-零号机甲·钛核 [至臻红]</option>
              <option value="mythic_sakura|Vector-绯樱刃舞·落华">🔫 Vector-绯樱刃舞·落华 [至臻红]</option>
              <option value="mythic_jade|AKM-翡翠玉龙·青冥">🔫 AKM-翡翠玉龙·青冥 [至臻红]</option>
              <option value="mythic_solar|AWM-恒星耀斑·日蚀">🔫 AWM-恒星耀斑·日蚀 [至臻红]</option>
              <option value="mythic_venom|AS-VAL-剧毒蝰蛇·蚀骨">🔫 AS-VAL-剧毒蝰蛇·蚀骨 [至臻红]</option>
            </select>
            <button class="btn red sm" onclick="addSkin('gun_skin','sel-gunskin')">➕ 加入枪皮</button>
          </div>
          <div class="row" style="margin-top:8px;">
            <select id="sel-knifeskin">
              <option value="reforged|星锻 · 量子双刃 [神铸红]">🔪 星锻 · 量子双刃 [神铸红]</option>
              <option value="polaris|霜狼 · 寒晶爪刀 [典藏红]">🔪 霜狼 · 寒晶爪刀 [典藏红]</option>
              <option value="crimson_owl|血月 · 炽焰弯刀 [典藏红]">🔪 血月 · 炽焰弯刀 [典藏红]</option>
              <option value="mercy|金羽 · 典藏蝴蝶刀 [至臻金]">🔪 金羽 · 典藏蝴蝶刀 [至臻金]</option>
              <option value="blacksea|怒潮 · 破甲战斧 [典藏红]">🔪 怒潮 · 破甲战斧 [典藏红]</option>
              <option value="shadow_edge|夜枭 · 疾影苦无 [典藏红]">🔪 夜枭 · 疾影苦无 [典藏红]</option>
            </select>
            <button class="btn gold sm" onclick="addSkin('knife_skin','sel-knifeskin')">➕ 加入刀皮</button>
          </div>
          <div class="row" style="margin-top:10px;">
            <button class="btn red" style="width:100%;padding:10px;font-size:13.5px;" onclick="addAllSkinsPack()">🎁 一键添加【全图鉴所有枪皮 + 所有刀皮】大礼包</button>
          </div>
        </div>
      </div>
    </div>

    <div>
      <div class="card">
        <h2>3. 邮件内容与待发放附件清单</h2>
        <label>邮件标题</label>
        <input type="text" id="mail-title" value="【猎隼后勤司令部】特批战备物资补给" />
        <label>邮件正文</label>
        <textarea id="mail-body" rows="3">特战干员，司令部已为你核发专属战备物资，请及时领取附件并做好潜入准备！</textarea>
        <label>待发放附件（共 <b id="cart-cnt" style="color:#1ef0a3">0</b> 项）：</label>
        <div id="cart-list" class="cart"><span style="font-size:12px;color:#6e8899;">暂未添加附件，请在左侧选择物资...</span></div>
        <div class="row" style="margin-top:12px;">
          <button class="btn" style="padding:12px;font-size:15px;" onclick="sendMail()">📨 立即发放到玩家邮箱</button>
          <button class="btn ghost sm" onclick="clearCart()">清空</button>
        </div>
        <div id="toast" class="toast"></div>
      </div>

      <div class="card">
        <h2>📜 最近发放记录</h2>
        <div id="log-list" style="max-height:240px;overflow-y:auto;"><span style="font-size:12px;color:#789;">暂无发放记录</span></div>
      </div>
    </div>
  </div>
</div>
<script>
let cart = [];
function switchTab(id, btn) {
  document.querySelectorAll('.pane').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('pane-' + id).classList.add('active');
  if (btn) btn.classList.add('active');
}
function renderCart() {
  const el = document.getElementById('cart-list');
  document.getElementById('cart-cnt').textContent = cart.length;
  if (!cart.length) { el.innerHTML = '<span style="font-size:12px;color:#6e8899;">暂未添加附件，请在左侧选择物资...</span>'; return; }
  el.innerHTML = cart.map((c, i) => '<div class="citem ' + (c.rarity || '') + '"><span>' + c.label + '</span><button onclick="removeCart(' + i + ')">×</button></div>').join('');
}
function removeCart(i) { cart.splice(i, 1); renderCart(); }
function clearCart() { cart = []; renderCart(); }
function addCash(n) { if (!n || n <= 0) return; cart.push({ type: 'cash', amount: Math.round(n), label: '💰 信用币 ₵' + Math.round(n).toLocaleString('en-US'), rarity: 'gold' }); renderCart(); }
function addRed() {
  const [valId, name, rarity] = document.getElementById('sel-red').value.split('|');
  const cnt = Math.max(1, Math.min(10, Number(document.getElementById('red-count').value) || 1));
  cart.push({ type: 'valuable', valId, count: cnt, label: '💎 ' + name + (cnt > 1 ? ' ×' + cnt : ''), rarity });
  renderCart();
}
function addGun() {
  const [weaponId, name] = document.getElementById('sel-gun').value.split('|');
  const q = document.getElementById('sel-gun-q').value;
  const fm = document.getElementById('chk-fullmod').checked;
  const qMeta = {
    masterwork: { n: '卓越', r: 'gold' },
    fine:       { n: '精致', r: 'purple' },
    intact:     { n: '完好', r: 'blue' },
    worn:       { n: '破损', r: 'common' }
  }[q] || { n: '完好', r: 'blue' };
  cart.push({ type: 'weapon', weaponId, quality: q, fullMod: fm, label: '🔫 [' + qMeta.n + '] ' + name + (fm ? ' · 满改' : ''), rarity: qMeta.r });
  renderCart();
}
function addGear(type, val, label) {
  if (type === 'armor' || type === 'helmet') cart.push({ type, level: val, label: '🛡 ' + label, rarity: 'red' });
  else cart.push({ type, itemId: val, label: '🎒 ' + label, rarity: 'red' });
  renderCart();
}
function addAmmo(tier, qty) { cart.push({ type: 'ammo', tier, qty, label: '🔥 Lv.' + tier + ' 顶级穿甲弹 ×' + qty, rarity: 'red' }); renderCart(); }
function addCons(kind, count, name) { cart.push({ type: 'consumable', kind, count, label: '➕ ' + name + ' ×' + count, rarity: 'blue' }); renderCart(); }
function addFullSixPack() {
  addGear('helmet', 6, '6级 钛合金防弹头盔');
  addGear('armor', 6, '6级 泰坦重型防弹衣');
  addGear('bag', 'bag_heavy', 'HLS-2 重型背包 (28格)');
  addGear('rig', 'rig_hurricane', '飓风战术胸挂 (20格)');
  addAmmo(6, 120);
}
function addSkin(type, selId) {
  const [skinId, name] = document.getElementById(selId).value.split('|');
  cart.push({ type, skinId, label: (type === 'knife_skin' ? '🔪 刀皮：' : '✨ 枪皮：') + name, rarity: 'red' });
  renderCart();
}
function addAllSkinsPack() {
  if (!cart.some(c => c.type === 'all_skins')) {
    cart.push({ type: 'all_skins', label: '✨ 全图鉴皮肤大礼包（全部66款枪皮 + 全部近战刀皮）', rarity: 'red' });
    renderCart();
  }
}
function showToast(ok, msg) {
  const t = document.getElementById('toast');
  t.className = 'toast ' + (ok ? 'ok' : 'err');
  t.textContent = msg;
}
async function refreshOverview() {
  try {
    const r = await fetch('/api/gm/overview');
    const d = await r.json();
    if (!d.ok) return;
    document.getElementById('st-online').textContent = d.onlineCount;
    document.getElementById('st-users').textContent = d.users.length;
    document.getElementById('st-saves').textContent = d.cloudSavesCount;
    const pc = document.getElementById('player-chips');
    if (!d.users.length) {
      pc.innerHTML = '<span style="font-size:12px;color:#789;">暂无已建档玩家（直接手动输入名字也可预发邮箱）</span>';
    } else {
      pc.innerHTML = d.users.map(u => '<span class="pchip ' + (u.online ? 'online' : '') + '" onclick="pickPlayer(\\'' + u.name.replace(/'/g, '') + '\\')"><i class="dot"></i>' + u.name + (u.hasSave ? ' ☁' : '') + '</span>').join('');
    }
    const lg = document.getElementById('log-list');
    if (d.logs && d.logs.length) {
      lg.innerHTML = d.logs.map(l => '<div class="log-item"><b>[' + l.target + ']</b> ' + l.title + '<small>附件：' + l.attSummary + ' · ' + new Date(l.ts).toLocaleString() + (l.pushedOnline ? ' · ⚡在线秒达' : ' · 📬已存邮箱') + '</small></div>').join('');
    }
  } catch (e) {}
}
function pickPlayer(name) {
  document.getElementById('chk-all').checked = false;
  document.getElementById('target-name').value = name;
}
async function sendMail() {
  const isAll = document.getElementById('chk-all').checked;
  const targetName = document.getElementById('target-name').value.trim();
  const key = document.getElementById('gm-key').value.trim();
  const title = document.getElementById('mail-title').value.trim();
  const body = document.getElementById('mail-body').value.trim();
  if (!isAll && !targetName) { showToast(false, '❌ 请先输入目标玩家名字，或勾选【全服所有玩家】！'); return; }
  if (!cart.length) { showToast(false, '❌ 请至少添加 1 项要发放的物资附件！'); return; }
  try {
    const r = await fetch('/api/gm/send-mail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, targetName, isAll, title, body, attachments: cart })
    });
    const d = await r.json();
    if (d.ok) {
      showToast(true, '✅ 发放成功！已发送至【' + d.target + '】邮箱' + (d.pushedOnline ? '（在线玩家已实时收到弹窗提醒！）' : '（玩家上线后即可在顶部邮箱领取！）'));
      cart = []; renderCart(); refreshOverview();
    } else {
      showToast(false, '❌ ' + (d.error || '发放失败'));
    }
  } catch (e) {
    showToast(false, '❌ 网络错误：' + e.message);
  }
}
refreshOverview();
setInterval(refreshOverview, 10000);
</script>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }
  if (urlPath === '/admin' || urlPath === '/gm') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(buildGmAdminHtml());
    return;
  }
  if (urlPath === '/api/gm/overview') {
    const list = [];
    for (const u of usersByUid.values()) {
      list.push({
        uid: u.uid,
        name: u.name,
        level: u.level || 1,
        online: onlineByUid.has(u.uid),
        hasSave: cloudSavesByUid.has(u.uid),
        lastSeen: u.lastSeen || 0
      });
    }
    list.sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      ok: true,
      onlineCount: onlineByUid.size,
      cloudSavesCount: cloudSavesByUid.size,
      users: list.slice(0, 120),
      logs: gmDispatchLog.slice(0, 30)
    }));
    return;
  }
  if (urlPath === '/api/gm/send-mail' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 128 * 1024) req.destroy(); });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      try {
        const payload = JSON.parse(body || '{}');
        if (String(payload.key || '').trim() !== GM_ADMIN_KEY) {
          res.end(JSON.stringify({ ok: false, error: 'GM 管理密钥错误！' }));
          return;
        }
        const r = deliverGmMail({
          targetName: payload.targetName,
          isAll: !!payload.isAll,
          sender: payload.sender,
          title: payload.title,
          body: payload.body,
          attachments: payload.attachments
        });
        res.end(JSON.stringify(r));
      } catch (e) {
        res.end(JSON.stringify({ ok: false, error: '请求格式错误: ' + e.message }));
      }
    });
    return;
  }
  if (urlPath === '/api/download-apk' || urlPath === '/download-apk') {
    refreshGithubLatestRelease(false);
    getLatestApkBuffer((err, buf) => {
      if (err || !buf) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: false, error: 'APK cache error: ' + (err ? err.message : 'empty') }));
        return;
      }
      const fname = `FalconOps-v${cachedLatestApp.versionName || 'latest'}.apk`;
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
  if (urlPath === '/api/mistakes' || urlPath === '/mistakes') {
    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(JSON.stringify(Array.from(mistakesByEnKey.values())));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 512 * 1024) req.destroy(); });
      req.on('end', () => {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        try {
          const payload = JSON.parse(body || '{}');
          let added = 0;
          if (Array.isArray(payload.items)) {
            for (const it of payload.items) {
              if (it && upsertMistakeEntry(it.zh, it.en, it.ts || it.timestamp)) added++;
            }
          } else if (Array.isArray(payload)) {
            for (const it of payload) {
              if (it && upsertMistakeEntry(it.zh, it.en, it.ts || it.timestamp)) added++;
            }
          } else if (payload && payload.en) {
            if (upsertMistakeEntry(payload.zh, payload.en, payload.ts || payload.timestamp)) added++;
          }
          if (added > 0) saveMistakesDb();
          res.end(JSON.stringify({ ok: true, added, total: mistakesByEnKey.size }));
        } catch (e) {
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON: ' + e.message }));
        }
      });
      return;
    }
  }
  if (urlPath === '/api/ping' || urlPath === '/ping') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    });
    res.end('ok');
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
    service: 'FalconOps-Cloud-Multiplayer',
    version: '4.0.0',
    gmAdminUrl: `${PUBLIC_BASE_URL}/admin`,
    features: ['mistakes-cloud-sync', 'gm-admin-web', 'in-game-mailbox', 'cross-uninstall-cloud-save', 'rooms', 'matchmaking-10s-total', 'china-apk-proxy', 'multi-spawn-random', 'app-auto-update', 'webrtc-p2p-udp', 'public-matchmaking', 'room-chat', 'world-chat', 'private-chat', 'raid-chat', 'ready-check', 'unique-callsign', 'friends', 'search', 'team-invite', 'low-latency-sync', 'op-skills-sync', '3d-ping', 'shared-loot-drop'],
    mistakesCount: mistakesByEnKey.size,
    rooms: rooms.size,
    matchmakingQueues: mmQueues.size,
    publicRooms: buildPublicRoomsList().length,
    players: allClients.size,
    onlineOperators: onlineByUid.size,
    registeredUsers: usersByUid.size,
    cloudSaves: cloudSavesByUid.size,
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
  console.log('  猎隼行动 - 云端好友 & 多房间联机服 v3.0');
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
