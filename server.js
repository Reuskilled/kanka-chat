// Kanka Chat sunucusu (v0.4)
const MAX_ROLES = 250; // sunucu başına en fazla rol
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

// Güvenlik: tek bir hatalı istek bütün sunucuyu düşürmesin (hata kaydedilir, sunucu çalışmaya devam eder)
const errSeen = new Map();
function logCrash(where, e) {
  const k = where + '|' + String(e?.message || e).slice(0, 120), n = (errSeen.get(k) || 0) + 1; errSeen.set(k, n);
  if (errSeen.size > 500) errSeen.clear();
  if (n <= 3 || n % 100 === 0) console.error(`[hata] ${where} (${n}. kez):`, e?.stack || e);
}
process.on('uncaughtException', e => logCrash('uncaught', e));
process.on('unhandledRejection', e => logCrash('promise', e));
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 6e6 });
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const UPLOADS = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });
const OLD_UP = path.join(__dirname, 'public', 'uploads');
if (fs.existsSync(OLD_UP) && OLD_UP !== UPLOADS) for (const f of fs.readdirSync(OLD_UP)) { try { fs.renameSync(path.join(OLD_UP, f), path.join(UPLOADS, f)); } catch {} }

// ---------- Jeton kovası (token bucket) hız sınırı ----------
// Her IP'nin bir kovası var; kova saniyede sabit hızda dolar, her istek bir jeton harcar. Jeton yoksa 429 (sunucu işi yapmadan reddeder).
// Bellek O(IP sayısı), istek başına O(1). Asıl DDoS koruması ön katmanda (Cloudflare, vds/CLOUDFLARE.md); bu, tek kaynaktan gelen seli
// uygulama içinde durdurur. Mobil operatörler çok kişiyi tek IP'den çıkardığı için sınırlar cömert.
const kova = new Map();
function kovaAl(key, kap, hiz, n = 1) {
  const now = Date.now(); let b = kova.get(key);
  if (!b) { b = { t: kap, at: now, kap }; kova.set(key, b); }
  b.t = Math.min(kap, b.t + (now - b.at) / 1000 * hiz); b.at = now;
  if (b.t < n) return false;
  b.t -= n; return true;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of kova) if (now - b.at > 120e3) kova.delete(k); }, 60e3).unref();
const kovaLog = new Map(); // aynı IP için dakikada en çok bir kayıt
const kovaUyar = (tur, ip) => { const now = Date.now(); if (now - (kovaLog.get(tur + ip) || 0) < 60e3) return; kovaLog.set(tur + ip, now); if (kovaLog.size > 5000) kovaLog.clear(); try { secLog(tur, 'ip:' + ip, 'jeton kovası boşaldı, istekler 429 ile reddediliyor'); } catch {} };
const KOVA_HTTP = { kap: 600, hiz: 120 }, KOVA_API = { kap: 120, hiz: 20 }; // genel: 600 anlık, saniyede 120 dolar; /api: 120 anlık, saniyede 20
app.use((req, res, next) => {
  if (req.path.startsWith('/socket.io/')) return next(); // Socket.IO'nun kendi sınırları var (bağlantı kovası aşağıda)
  const ip = reqIp(req), api = req.path.startsWith('/api/');
  const ok = kovaAl('h|' + ip, KOVA_HTTP.kap, KOVA_HTTP.hiz) && (!api || kovaAl('a|' + ip, KOVA_API.kap, KOVA_API.hiz));
  if (ok) return next();
  kovaUyar('http-seli', ip);
  res.set('Retry-After', '5').status(429).type('text/plain').end('Çok fazla istek, biraz bekle.');
});
// Temel güvenlik başlıkları: başka sitelerin Kanka'yı çerçeve içine alıp tıklama tuzağı kurmasını ve tür tahminini engelle
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  if (!req.path.startsWith('/dosya/')) res.set('Content-Security-Policy', "frame-ancestors 'self'; object-src 'none'; base-uri 'self'");
  next();
});
app.use('/uploads', express.static(UPLOADS, { maxAge: '30d', setHeaders: res => res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox") }));
// Masaüstü sürüm dağılımı: uygulamalar 10 dakikada bir /indir/RELEASES?localVersion=x.y.z sorar.
// Son 48 saatte hangi sürümden kaç farklı bağlantı sordu, /api/surum'da görünür (güncellemelerin kullanıcılara ulaştığını görmek için).
// IP saklanmaz, sadece sayım için tuzlu özeti bellekte tutulur.
const deskSeen = new Map(), DESK_SALT = crypto.randomBytes(16);
app.use('/indir', (req, res, next) => {
  if (/^\/releases$/i.test(req.path)) { const v = String(req.query.localVersion || req.query.localversion || '').slice(0, 20); if (/^\d+\.\d+\.\d+$/.test(v)) deskSeen.set(crypto.createHmac('sha256', DESK_SALT).update(reqIp(req)).digest('hex').slice(0, 16), { v, at: Date.now() }); }
  next();
});
const deskVersions = () => { const now = Date.now(), o = {}; for (const [k, x] of deskSeen) { if (now - x.at > 48 * 3600e3) { deskSeen.delete(k); continue; } o[x.v] = (o[x.v] || 0) + 1; } return o; };
// Eski test APK'sı (Capacitor, test anahtarı) artık dağıtılmıyor: Play sürümüyle aynı paket adı, farklı imza; kuran Play'den güncelleme alamıyordu.
// Telefon uygulaması Reuskilled/kanka-chat-mobile reposunda, mağazalardan dağıtılacak.
app.get(/^\/indir\/(KankaChat\.apk|android\.json)$/i, (req, res) => res.redirect(302, '/#indir'));
app.use('/indir', express.static(path.join(__dirname, 'indir'), { setHeaders: res => res.set('Content-Disposition', 'attachment') }));
// Genel gövde sınırı 8 KB. Bot API'si (/api/v1, 128 KB) ve masaüstü etkinlik bildirimi (/api/presence, 24 KB) kendi sınırlarıyla
// okur: genel okuyucu önce çalışınca 8 KB'ı aşan bot mesajları ve oyun listeleri "request entity too large" ile düşüyordu.
const json8 = express.json({ limit: '8kb' });
app.use((req, res, next) => (req.path.startsWith('/api/v1/') || req.path === '/api/presence') ? next() : json8(req, res, next));
// Bozuk / çok büyük gövde: kayıtları yığın izleriyle doldurmadan kısa bir JSON hata dön
app.use((err, req, res, next) => { if (err?.type === 'entity.too.large') return res.status(413).json({ hata: 'İstek çok büyük' }); if (err?.type === 'entity.parse.failed' || err?.type === 'encoding.unsupported' || err?.type === 'request.aborted') return res.status(400).json({ hata: 'Geçersiz istek' }); next(err); });

// ---------- Etkinlik (oyun / müzik) ----------
// İşlem adı -> [oyun adı, durum]. Kanka Durum bu listeyi buradan indirir; yeni oyun eklemek için buraya yazmak yeter.
const GAME_PROCS = {
  'League of Legends': ['League of Legends', 'Maçta'], LeagueClientUx: ['League of Legends', 'Lobide'], LeagueClient: ['League of Legends', 'Lobide'],
  'VALORANT-Win64-Shipping': ['Valorant', 'Oyunda'], VALORANT: ['Valorant', 'Açılıyor'],
  cs2: ['Counter-Strike 2', ''], 'Minecraft.Windows': ['Minecraft', 'Bedrock'], 'FortniteClient-Win64-Shipping': ['Fortnite', ''],
  RobloxPlayerBeta: ['Roblox', ''], GTA5: ['Grand Theft Auto V', ''], GTA5_Enhanced: ['Grand Theft Auto V', ''], PlayGTAV: ['Grand Theft Auto V', 'Açılıyor'],
  r5apex: ['Apex Legends', ''], r5apex_dx12: ['Apex Legends', ''], RocketLeague: ['Rocket League', ''], Overwatch: ['Overwatch 2', ''], dota2: ['Dota 2', ''],
  'Among Us': ['Among Us', ''], FC25: ['EA FC 25', ''], FC26: ['EA FC 26', ''], RainbowSix: ['Rainbow Six Siege', ''], RainbowSix_Vulkan: ['Rainbow Six Siege', ''], RainbowSix_DX11: ['Rainbow Six Siege', ''],
  TslGame: ['PUBG', ''], 'Marvel-Win64-Shipping': ['Marvel Rivals', ''], eurotrucks2: ['Euro Truck Simulator 2', ''], amtrucks: ['American Truck Simulator', ''],
  GenshinImpact: ['Genshin Impact', ''], YuanShen: ['Genshin Impact', ''], StarRail: ['Honkai: Star Rail', ''], ZenlessZoneZero: ['Zenless Zone Zero', ''],
  Cyberpunk2077: ['Cyberpunk 2077', ''], eldenring: ['Elden Ring', ''], 'Palworld-Win64-Shipping': ['Palworld', ''], Terraria: ['Terraria', ''], 'Stardew Valley': ['Stardew Valley', ''],
  RDR2: ['Red Dead Redemption 2', ''], RustClient: ['Rust', ''], ForzaHorizon5: ['Forza Horizon 5', ''], 'Lethal Company': ['Lethal Company', ''], Phasmophobia: ['Phasmophobia', ''],
  'osu!': ['osu!', ''], witcher3: ['The Witcher 3', ''], destiny2: ['Destiny 2', ''], 'hollow_knight': ['Hollow Knight', ''], Brawlhalla: ['Brawlhalla', ''], 'Warframe.x64': ['Warframe', ''],
  PEAK: ['PEAK', ''], 'REPO': ['R.E.P.O.', ''], 'TheFinals': ['The Finals', ''], 'Discovery': ['The Finals', ''], 'MetinII': ['Metin2', ''], metin2client: ['Metin2', ''],
  'Knight OnLine': ['Knight Online', ''], KnightOnLine: ['Knight Online', ''], 'Wolfteam.bin': ['Wolfteam', ''], 'MobileLegends': ['Mobile Legends', ''], 'BlackDesert64': ['Black Desert', ''],
  'HeroesOfTheStorm_x64': ['Heroes of the Storm', ''], Hearthstone: ['Hearthstone', ''], 'Diablo IV': ['Diablo IV', ''], 'Wow': ['World of Warcraft', ''], 'Content Warning': ['Content Warning', ''],
  'Sons Of The Forest': ['Sons of the Forest', ''], Raft: ['Raft', ''], 'Dead by Daylight': ['Dead by Daylight', ''], 'DeadByDaylight-Win64-Shipping': ['Dead by Daylight', ''],
  'Fall Guys': ['Fall Guys', ''], 'FallGuys_client_game': ['Fall Guys', ''], 'Valheim': ['Valheim', ''], 'HELLDIVERS2': ['Helldivers 2', ''], 'cod': ['Call of Duty', ''], 'BlackOps6': ['Call of Duty', ''],
  RobRun: ['Rob Run', ''], 'ROB RUN': ['Rob Run', ''], 'Rob Run': ['Rob Run', ''], ROBRUN: ['Rob Run', ''], 'RobRun-Win64-Shipping': ['Rob Run', ''], 'RobRunClient': ['Rob Run', ''],
  'bf2042': ['Battlefield 2042', ''], 'bf6': ['Battlefield 6', ''], 'Minecraft Launcher': ['Minecraft', 'Başlatıcıda'],
};
app.get('/api/presence/games', (req, res) => res.json(GAME_PROCS));
// Oyun adını listedeki yazılışa çevir: masaüstü oyunu Steam klasöründen bulunca klasör adını gönderiyor ("ROB RUN", "Rob  Run")
const oyunAnahtar = s => String(s || '').toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}]/gu, '');
const GAME_CANON = new Map(Object.values(GAME_PROCS).map(v => [oyunAnahtar(v[0]), v[0]]));
const oyunAdi = s => (s && GAME_CANON.get(oyunAnahtar(s))) || s;
// Steam kapağı eski adreste (steam/apps/<id>/header.jpg) olmayan yeni oyunlar: mağazanın verdiği adres. Etkinlik kartında gösterilir (web + telefon).
const GAME_COVER = { 'Rob Run': 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4262460/db8e0cf43c9475b96fb9446b4908de79fcb9f619/header.jpg' };
const STARTED = Date.now();
// Gerçek istemci IP'si: X-Forwarded-For sadece bağlantı kendi sunucumuzdaki ters vekilden (Caddy) geliyorsa ve en son eklenen değer dikkate alınır; aksi halde sahte başlıkla limitler atlatılabilirdi
// Cloudflare arkasındayken Caddy'nin gördüğü adres Cloudflare'in sunucusudur; gerçek kullanıcı CF-Connecting-IP başlığındadır.
// Bu başlığa SADECE bağlantı gerçekten Cloudflare'den geliyorsa güvenilir (aksi halde herkes sahte başlıkla limitleri atlatırdı).
// Liste: https://www.cloudflare.com/ips/ (son değişiklik Eylül 2023)
const CF_NETS = new (require('net').BlockList)();
for (const c of ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22']) { const [a, b] = c.split('/'); CF_NETS.addSubnet(a, +b, 'ipv4'); }
for (const c of ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']) { const [a, b] = c.split('/'); CF_NETS.addSubnet(a, +b, 'ipv6'); }
const isCf = a => { const net = require('net'); try { return net.isIPv4(a) ? CF_NETS.check(a, 'ipv4') : net.isIPv6(a) ? CF_NETS.check(a, 'ipv6') : false; } catch { return false; } };
function clientIp(remote, xff, cf) {
  let r = String(remote || '').replace(/^::ffff:/, '');
  if ((r === '127.0.0.1' || r === '::1') && xff) { const hops = String(xff).split(',').map(x => x.trim()).filter(Boolean); if (hops.length) r = hops[hops.length - 1].replace(/^::ffff:/, ''); }
  if (cf && isCf(r)) { const c = String(cf).trim().replace(/^::ffff:/, ''); if (require('net').isIP(c)) return c; }
  return r || 'bilinmiyor';
}
const reqIp = req => clientIp(req.socket?.remoteAddress, req.headers['x-forwarded-for'], req.headers['cf-connecting-ip']);
// ---------- İki adımlı doğrulama (TOTP, Google Authenticator vb.) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc = buf => { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)]; return out; };
const b32dec = str => { let bits = ''; for (const c of String(str).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += B32.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
function totpAt(secret, counter) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32dec(secret)).update(c).digest(), o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
// Kod doğruysa kullanılan adımı döndürür (aynı kod iki kez kullanılamasın diye), değilse -1
function totpCheck(secret, code, last = -1) {
  code = String(code || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(code)) return -1;
  const now = Math.floor(Date.now() / 30e3);
  for (const w of [0, -1, 1]) { const ctr = now + w; if (ctr > last && totpAt(secret, ctr) === code) return ctr; }
  return -1;
}
const hashCode = c => crypto.createHash('sha256').update(String(c).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
// Kullanıcının 2FA'sı açıksa kodu (ya da yedek kodu) doğrular. Kapalıysa her zaman geçer.
function tfaPass(u, code) {
  if (!u?.tfa?.on) return true;
  const ctr = totpCheck(u.tfa.secret, code, u.tfa.last ?? -1);
  if (ctr >= 0) { u.tfa.last = ctr; return true; }
  const h = hashCode(code), i = (u.tfa.backup || []).indexOf(h);
  if (String(code || '').replace(/[^A-Za-z0-9]/g, '').length >= 8 && i >= 0) { u.tfa.backup.splice(i, 1); return true; }
  return false;
}
// Güvenlik olayları (yönetim panelinde görünür)
function secLog(kind, who, detail) {
  const l = (db.secLog ||= []); const last = l[0];
  if (last && last.kind === kind && last.who === who && Date.now() - last.at < 10 * 60e3) { last.n = (last.n || 1) + 1; last.at = Date.now(); }
  else l.unshift({ kind, who, detail: String(detail || '').slice(0, 120), at: Date.now(), n: 1 });
  l.length = Math.min(l.length, 200); save();
}
// Davet kodu tahmin etmeye çalışanları yavaşlat: kısa sürede çok geçersiz kod deneyen 1 saat engellenir
function inviteGuard(key, valid) {
  if (blockedUntil(key)) return false;
  if (!valid) {
    const k = 'invbad|' + key; const n = (limits.get(k) || []).filter(t => Date.now() - t < 3600e3); n.push(Date.now()); limits.set(k, n);
    // aynı internet bağlantısını paylaşan (okul, yurt, mobil) masumları vurmamak için IP sınırı daha yüksek
    if (n.length >= (key.startsWith('ip:') ? 40 : 12)) { limits.set('invblock|' + key, [Date.now() + 3600e3]); secLog('davet-tahmini', key, `${n.length} geçersiz davet kodu denendi, 1 saat engellendi`); }
  }
  return true;
}
const blockedUntil = key => { const b = limits.get('invblock|' + key)?.[0]; return b && b > Date.now() ? b : 0; };
const newInviteCode = () => { const A = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c = ''; const b = crypto.randomBytes(12); for (const x of b) c += A[x % A.length]; return c.slice(0, 10); };
// ---------- Davet linkleri: ana link (kalıcı) + süreli / kullanım sınırlı / geçici üyelik linkleri ----------
const invValid = i => !!i && !i.revoked && (!i.exp || i.exp > Date.now()) && (!i.max || (i.uses || 0) < i.max);
function findInvite(code) {
  if (!code || typeof code !== 'string') return null;
  for (const s of db.servers) {
    if (s.invite === code) return { s, inv: null };
    const inv = s.invites?.find(i => i.code === code); if (inv) return invValid(inv) ? { s, inv } : null;
  }
  return null;
}
// Kullanıcının yazdığı/yapıştırdığı her biçimi çözer: kod, kankahq.com/davet/kod, ?davet=kod, özel link (kankahq.com/isim ya da s:isim),
// sondaki / ? # ve boşluklar, telefon klavyesinin baş harfi büyütmesi (kodda büyük-küçük farkı tek eşleşme varsa tolere edilir).
// Dönüş: { s, inv, code, vanity } ya da { expired: true } ya da null. code: katılırken kullanılacak asıl kod.
function resolveInvite(raw) {
  if (typeof raw !== 'string') return null;
  let t = raw.trim().slice(0, 300).replace(/^https?:\/\//i, '').replace(/[?#].*$/, m => { const d = /[?&]davet=([^&#]+)/.exec(m); return d ? '/' + d[1] : ''; }).replace(/\/+$/, '');
  const vs = /^s:([a-z0-9-]{2,40})$/i.exec(t); if (vs) { const sv = vanityOf(vs[1]); return sv ? { s: sv, inv: null, code: sv.invite, vanity: true } : null; }
  const parts = t.split(/[=/]/).filter(Boolean), code = parts.pop() || ''; if (!/^[A-Za-z0-9_-]{2,40}$/.test(code)) return null;
  const fi = findInvite(code); if (fi) return { ...fi, code };
  if (db.servers.some(x => x.invites?.some(i => i.code === code))) return { expired: true };
  // özel link: sadece alan adıyla ya da tek başına yazılmış isim (davet/ yolundaki kodlar özel link sayılmaz)
  if (parts.at(-1) !== 'davet') { const sv = vanityOf(code); if (sv) return { s: sv, inv: null, code: sv.invite, vanity: true }; }
  const lc = code.toLowerCase(), hits = [];
  for (const x of db.servers) { if (x.invite?.toLowerCase() === lc) hits.push({ s: x, inv: null, code: x.invite }); for (const i of x.invites || []) if (i.code.toLowerCase() === lc && invValid(i)) hits.push({ s: x, inv: i, code: i.code }); }
  return hits.length === 1 ? hits[0] : null;
}
const invOut = i => ({ code: i.code, by: i.by, at: i.at, exp: i.exp || null, max: i.max || 0, uses: i.uses || 0, temp: !!i.temp, ok: invValid(i) });
// ---------- Güvenlik seviyesi: sunucuda yazmak / sese girmek için hesap şartları ----------
const SEC_LEVELS = ['Yok', 'Düşük', 'Orta', 'Yüksek', 'En yüksek'];
function secMissing(s, n) {
  const L = s?.secLevel || 0, u = db.users[n]; if (!L || !u || u.bot || s.owner === n || s.public) return [];
  if ((s.memberRoles?.[n] || []).length || isMod(s, n)) return []; // rolü olan (yetkililerin onayladığı) kişiler muaf
  const miss = [], now = Date.now(), age = now - (u.createdAt || 0), inSrv = now - (s.joinedAt?.[n] || 0);
  if (L >= 1 && !u.email) miss.push({ k: 'email', t: 'Hesabına e-posta ekle' });
  if (L >= 2 && L < 3 && age < 864e5) miss.push({ k: 'age', t: 'Hesabın en az 1 günlük olmalı', until: (u.createdAt || 0) + 864e5 });
  if (L >= 3 && age < 7 * 864e5) miss.push({ k: 'age', t: 'Hesabın en az 7 günlük olmalı', until: (u.createdAt || 0) + 7 * 864e5 });
  if (L >= 3 && inSrv < 10 * 60e3) miss.push({ k: 'wait', t: 'Sunucuda 10 dakika beklemelisin', until: (s.joinedAt?.[n] || 0) + 10 * 60e3 });
  if (L >= 4 && !u.tfa?.on) miss.push({ k: 'tfa', t: 'İki adımlı doğrulamayı aç' });
  return miss;
}
const secBlock = (s, n) => { const m = secMissing(s, n); return m.length ? `Bu sunucunun güvenlik seviyesi için: ${m.map(x => x.t.toLocaleLowerCase('tr')).join(', ')}` : null; };
app.get('/api/davet/:code', (req, res) => {
  const ipk = 'ip:' + reqIp(req);
  if (blockedUntil(ipk) || limited('davetapi|' + ipk, 40, 600e3)) return res.status(429).json({ error: 'Çok fazla deneme, biraz sonra tekrar dene' });
  const fi = resolveInvite(req.params.code), s = fi?.s;
  if (!fi?.vanity) inviteGuard(ipk, !!s);
  if (!s) return res.status(404).json({ error: fi?.expired ? 'Bu davetin süresi dolmuş ya da kullanım sınırına ulaşmış' : 'Davet geçersiz ya da süresi dolmuş' });
  const mem = membersOf(s), on = new Set(onlineNames());
  res.json({ code: fi.code, name: s.name, icon: s.icon, iconImg: s.iconImg || null, badges: srvBadges(s), description: s.description || '', banner: s.banner || null, bannerColor: s.bannerColor || null, members: mem.length, online: mem.filter(n => on.has(n)).length });
});
// Reklam ölçümü: kayıt olan kişinin ilk geldiği kaynak (utm / Google reklam tıklaması / yönlendiren site)
// GIF'in tekrar sayısını sonsuz yap. NETSCAPE2.0 eki varsa sayıyı 0'a çeker, yoksa ekler.
// (Ek yoksa ya da sayı 1-2 gibiyse tarayıcı GIF'i birkaç kez oynatıp son karede durdurur.)
function gifLoopForever(buf) {
  try {
    if (buf.length < 13 || buf.toString('latin1', 0, 3) !== 'GIF') return buf;
    const i = buf.indexOf('NETSCAPE2.0', 0, 'latin1');
    if (i > 0 && buf[i + 11] === 3 && buf[i + 12] === 1) { const out = Buffer.from(buf); out[i + 13] = 0; out[i + 14] = 0; return out; }
    if (i > 0) return buf;
    const packed = buf[10], gct = packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0, at = 13 + gct;
    if (at > buf.length) return buf;
    const ext = Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'latin1'), 0x03, 0x01, 0x00, 0x00, 0x00]);
    return Buffer.concat([buf.subarray(0, at), ext, buf.subarray(at)]);
  } catch { return buf; }
}
// Daha önce yüklenmiş GIF'leri de bir kere düzelt (açılışta, arka planda)
setTimeout(() => { try { let n = 0; for (const f of fs.readdirSync(UPLOADS)) { if (!f.endsWith('.gif')) continue; const p = path.join(UPLOADS, f), b = fs.readFileSync(p), o = gifLoopForever(b); if (o !== b) { fs.writeFileSync(p, o); n++; } } if (n) console.log(`[gif] ${n} GIF sonsuz döngüye alındı`); } catch (e) { console.error('[gif]', e.message); } }, 5000);
function cleanSrc(x) {
  if (!x || typeof x !== 'object') return null;
  const c = (v, n = 60) => typeof v === 'string' ? v.replace(/[^\p{L}\p{N} ._\-+/]/gu, '').trim().slice(0, n) || undefined : undefined;
  const o = { s: c(x.s), m: c(x.m), c: c(x.c), t: c(x.t, 80), g: x.g ? 1 : undefined, lp: c(x.lp), ref: c(x.ref), at: +x.at || undefined };
  Object.keys(o).forEach(k => o[k] === undefined && delete o[k]);
  return Object.keys(o).some(k => k !== 'at') ? o : null;
}
const srcLabel = s => !s ? 'Doğrudan / bilinmiyor' : s.g || /google/i.test(s.s || '') && /cpc|ads|ppc|paid/i.test(s.m || 'cpc') ? `Google reklam${s.t ? ' · ' + s.t : s.c ? ' · ' + s.c : ''}` : s.s ? `${s.s}${s.c ? ' · ' + s.c : ''}${s.t ? ' · ' + s.t : ''}` : s.ref ? s.ref : s.lp ? 'Sayfa: ' + s.lp : 'Doğrudan / bilinmiyor';
// ---- Adresler: kankahq.com tanıtım sayfası, /app uygulama, /login giriş, /register kayıt ----
const PAGE = f => path.join(__dirname, 'public', f);
const APP_QS = ['ac', 'kim', 'oda', 'davet', 'botekle', 'izin', 'rehber', 'arayuz'];
const qsOf = req => (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
app.get('/', (req, res) => {
  const q = req.query || {};
  // Eski linkler (davet, bildirim, şifre sıfırlama, masaüstü uygulaması) uygulamaya gitmeye devam etsin
  if (q.kayit !== undefined || q.kod) return res.redirect(302, '/register' + qsOf(req));
  if (q.sifirla) return res.redirect(302, '/login' + qsOf(req));
  if (APP_QS.some(k => q[k] !== undefined) || /Electron\/|KankaMobil\//.test(req.get('user-agent') || '')) return res.redirect(302, '/app' + qsOf(req));
  res.set('Cache-Control', 'no-store'); res.sendFile(PAGE('sesli-sohbet.html'));
});
// Uygulama kabuğu. /kanal/... : Discord'daki gibi her sunucu/oda/sohbetin kendi adresi (yenileyince aynı yere döner)
// Telefon uygulaması için gerçek zamanlı arena oyunları (dart, bilardo, bilek güreşi, hokey): webdeki çizim kodu
// index.html'den çıkarılıp tek sayfada sunulur; uygulama bunu WebView'de açar, hamleleri postMessage ile alır.
let arEmb = { src: null, html: '' };
function arenaEmbed() {
  let src; try { src = fs.readFileSync(INDEX, 'utf8'); } catch { return null; }
  if (src === arEmb.src) return arEmb.html;
  const a = src.indexOf('// ---- Canvas yardımcıları ----'), b = src.indexOf('// ---- Sohbetteki davet kartı ----');
  if (a < 0 || b < a) return null;
  const css = [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n');
  const shim = `var S={me:null},AR={lobby:null,rt:null,rtAt:0,mounted:null},AR_R={},NAMES={};
function post(o){try{if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(JSON.stringify(o));else parent.postMessage(o,'*');}catch(e){}}
function $(q){return document.querySelector(q);} function $$(q){return [].slice.call(document.querySelectorAll(q));}
function esc(t){return String(t==null?'':t).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function dn(n){return NAMES[n]||n;} function buzz(ms){post({t:'buzz',ms:ms});} function toast(m){post({t:'toast',m:String(m).replace(/<[^>]+>/g,'')});}
var cbs={},cbn=0; function arMove(mv,cb){if(!AR.lobby)return;var k=++cbn;if(cb)cbs[k]=cb;post({t:'move',mv:mv,k:k});}
var socket={emit:function(ev,d){if(ev==='arenaIn'){var x={};for(var p in d)if(p!=='id')x[p]=d[p];post({t:'in',d:x});}},on:function(){}};
function playSound(){} var myVoice=null; function soundOn(){return false;} // WebView'de WebAudio iPhone'da ses oturumunu değiştirip sesli odadaki mikrofonu kesebiliyor
function arIdx(){return AR.lobby&&AR.lobby.ps?AR.lobby.ps.indexOf(S.me):-1;} function arMine(){return !!(AR.lobby&&AR.lobby.ps&&AR.lobby.ps.indexOf(S.me)>=0);}`;
  const boot = `function key(L){return L.id+'|'+L.game+'|'+(L.ps||[]).join(',');}
function mountIf(){var L=AR.lobby;if(!L||!L.g||!AR_R[L.game])return;var k=key(L);if(AR.mounted&&AR.mounted.key===k){try{AR.mounted.R.update(L,AR.mounted.st);}catch(e){post({t:'err',m:String(e&&e.message)});}return;}
if(AR.mounted){try{AR.mounted.R.unmount(AR.mounted.st);}catch(e){}}var el=document.getElementById('st');el.innerHTML='';AR.rt=null;AR.mounted={key:k,R:AR_R[L.game],st:{}};
try{AR.mounted.R.mount(el,AR.mounted.st);AR.mounted.R.update(L,AR.mounted.st);}catch(e){post({t:'err',m:String(e&&e.message)});}}
function onMsg(e){var d=e.data;if(typeof d==='string'){try{d=JSON.parse(d);}catch(x){return;}}if(!d||!d.t)return;
if(d.t==='init'){S.me=d.me;NAMES=d.names||{};AR.lobby=d.lobby;mountIf();}
else if(d.t==='lobby'){AR.lobby=d.lobby;mountIf();}
else if(d.t==='rt'){if(AR.lobby&&AR.lobby.id===d.id){AR.rt=d.g;AR.rtAt=performance.now();AR.lobby.g=d.g;}}
else if(d.t==='res'){var f=cbs[d.k];delete cbs[d.k];if(f)f(d.r);}}
window.addEventListener('message',onMsg);document.addEventListener('message',onMsg);
window.onerror=function(m){post({t:'err',m:String(m)});};post({t:'ready'});`;
  const html = `<!DOCTYPE html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><style>${css}
html,body{margin:0;height:100%;background:transparent;overflow:hidden;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}
#st{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:4px}</style></head>
<body><div class="ar-stage" id="st"></div><script>${shim}\n${src.slice(a, b)}\n${boot}</script></body></html>`;
  arEmb = { src, html }; return html;
}
app.get('/arena-oyun', (req, res) => {
  const h = arenaEmbed(); if (!h) return res.status(503).send('Hazır değil');
  res.set({ 'Cache-Control': 'no-cache', 'Content-Security-Policy': "frame-ancestors *; object-src 'none'" }).type('html').send(h);
});
app.get(['/app', '/login', '/register', /^\/kanal(\/.*)?$/], (req, res) => { res.set('Cache-Control', 'no-store'); if (KB.shell) return kbSend(req, res, KB.shell); res.sendFile(PAGE('index.html')); });
app.get('/_k/:f', (req, res) => { const f = KB.files.get(req.params.f); if (!f) return res.status(404).end(); res.set('Cache-Control', 'public, max-age=31536000, immutable'); kbSend(req, res, f); });
app.get(['/giris', '/giris-yap'], (req, res) => res.redirect(301, '/login' + qsOf(req)));
app.get(['/kayit', '/kayit-ol', '/signup'], (req, res) => res.redirect(301, '/register' + qsOf(req)));
app.get('/discord-alternatifi', (req, res) => res.redirect(301, '/sesli-sohbet' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')));
// Mobil uygulama bağlantıları: Android App Links ve iOS Universal Links doğrulama dosyaları.
// Değerler gizli değildir ama imzaya bağlıdır: ANDROID_SHA256 (Play imza sertifikası SHA-256, virgülle birden fazla) ve IOS_TEAM_ID ortam değişkenleri yoksa 404 döner.
app.get('/.well-known/assetlinks.json', (req, res) => { const fp = String(process.env.ANDROID_SHA256 || '').split(',').map(x => x.trim()).filter(Boolean); if (!fp.length) return res.status(404).end();
  res.json([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: process.env.ANDROID_PACKAGE || 'com.kanka.chat', sha256_cert_fingerprints: fp } }]); });
app.get(['/.well-known/apple-app-site-association', '/apple-app-site-association'], (req, res) => { const team = String(process.env.IOS_TEAM_ID || npCfg.apns?.teamId || '4F8BWKN3W4').trim(); // Apple Team ID gizli değil; APNs ayarlanmadan da evrensel linkler çalışsın if (!team) return res.status(404).end(); // Team ID: ortam değişkeni ya da Yönetim › Mobil bildirimler'deki APNs ayarı
  res.type('application/json').send(JSON.stringify({ applinks: { details: [{ appIDs: [`${team}.${process.env.IOS_BUNDLE || npCfg.apns?.bundle || 'com.kanka.chat'}`], components: [...['/davet/*', '/kod/*', '/s/*', '/app*', '/bot-ekle/*', '/kanal/*'].map(p => ({ '/': p })), { '/': '/login', '?': { sifirla: '?*' } }] }] } })); });
app.get('/davet/:code', (req, res) => res.redirect('/app?davet=' + encodeURIComponent(req.params.code)));
// Özel davet linki (Discord'daki discord.gg/isim gibi): kankahq.com/isim.
const vanityOf = slug => db.servers.find(x => x.vanity && x.vanity === String(slug || '').toLowerCase() && vanityOk(x));
app.get('/s/:slug', (req, res) => res.redirect(301, '/' + encodeURIComponent(String(req.params.slug).toLowerCase()))); // eski biçim: önceden paylaşılan linkler kırılmasın, yeni adrese taşınır
// Kökteki isim sitedeki bir sayfa ya da dosyayla çakışmasın: genel klasör içeriği + kayıtlı yolların ilk parçası
const PUBLIC_DIR = path.join(__dirname, 'public');
function slugTaken(slug) {
  try { const f = fs.readdirSync(PUBLIC_DIR).map(x => x.toLowerCase().replace(/\.[a-z0-9]+$/, '')); if (f.includes(slug)) return true; } catch {}
  for (const l of app._router?.stack || []) { const p = l.route?.path; for (const x of Array.isArray(p) ? p : [p]) if (typeof x === 'string' && x.split('/')[1]?.toLowerCase() === slug) return true; }
  return ['app', 'api', 'uploads', 'indir', 's', 'r', 'davet', 'socket.io', 'well-known', 'admin', 'login', 'giris', 'kayit', 'ayarlar', 'yardim', 'blog', 'help', 'status', 'durum', 'www', 'mail'].includes(slug);
}
// İzlenen kısa link: kankahq.com/r/youtube-rozet → kaynak "youtube", kampanya "rozet" (video açıklamalarına koymak için)
app.get('/r/:tag', (req, res) => { const t = String(req.params.tag).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60); const [src, ...rest] = t.split('-'); res.redirect('/?utm_source=' + encodeURIComponent(src || 'link') + (rest.length ? '&utm_campaign=' + encodeURIComponent(rest.join('-')) : '') + '&utm_medium=kisalink'); });
app.get('/bot-ekle/:id', (req, res) => res.redirect('/app?botekle=' + encodeURIComponent(String(req.params.id).slice(0, 40)) + (req.query.izin ? '&izin=' + encodeURIComponent(String(req.query.izin).slice(0, 300)) : '')));
app.get('/gelistirici', (req, res) => res.sendFile(path.join(__dirname, 'public', 'gelistirici.html')));
app.get('/kod/:code', (req, res) => res.redirect('/register?kod=' + encodeURIComponent(req.params.code)));
// İndirme güvenliği: sunulan kurulum dosyasının SHA-256'sı (VirusTotal raporu bu özetle açılır)
let exeHash = { at: 0, mtime: 0, v: null };
function exeInfo() {
  const f = path.join(__dirname, 'indir', 'KankaChat-Kurulum.exe');
  try { const st = fs.statSync(f); if (exeHash.mtime !== st.mtimeMs) exeHash = { mtime: st.mtimeMs, v: { sha256: crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'), size: st.size, date: st.mtime } }; return exeHash.v; } catch { return null; }
}
// Masaüstü sürümünü GitHub Release'ten kendiliğinden al (GitHub Actions derleyip "desktop-v<sürüm>" olarak yayınlıyor)
const GH_REPO = process.env.GH_REPO || 'Reuskilled/kanka-chat', INDIR = path.join(__dirname, 'indir');
let ghTok = process.env.GITHUB_TOKEN || ''; try { ghTok ||= JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'github.json'), 'utf8')).token || ''; } catch {}
const deskState = { checking: false, last: null, err: null };
async function deskSync() {
  if (deskState.checking) return; deskState.checking = true;
  try {
    const H = { Accept: 'application/vnd.github+json', 'User-Agent': 'kanka-chat', ...(ghTok ? { Authorization: 'Bearer ' + ghTok } : {}) };
    const r = await fetch(`https://api.github.com/repos/${GH_REPO}/releases?per_page=10`, { headers: H, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('GitHub ' + r.status + (r.status === 404 ? ' (depo gizliyse DATA_DIR/github.json içine {"token":"..."} koy)' : ''));
    const rel = (await r.json()).find(x => /^desktop-v\d+\.\d+\.\d+$/.test(x.tag_name) && !x.draft && !x.prerelease);
    if (!rel) { deskState.last = Date.now(); return; }
    const cur = (() => { try { return fs.readFileSync(path.join(INDIR, '.surum'), 'utf8').trim(); } catch { return ''; } })();
    if (cur === rel.tag_name) { deskState.last = Date.now(); deskState.err = null; return; }
    // 1.2.17 ve öncesi, açıkken inen güncellemede kendini aniden kapatıp açıyordu (masaüstü main.js hatası, 1.2.18'de düzeldi).
    // Bu sürümlerden yenisine geçiş onlarda son bir kez daha kapatıp açacağı için yeni sürüm gece (04:00-07:00 İstanbul)
    // yayına alınır: seste ya da yazarken kimse kopmasın. Gece açık olmayanlar bir sonraki açılışta (açılış ekranında) alır.
    const vNo = t => (String(t).match(/(\d+)\.(\d+)\.(\d+)/) || []).slice(1).reduce((x, y) => x * 1000 + +y, 0);
    const saatTR = (new Date().getUTCHours() + 3) % 24;
    if (cur && vNo(cur) <= vNo('1.2.17') && vNo(rel.tag_name) > vNo('1.2.17') && !(saatTR >= 4 && saatTR < 7)) {
      if (deskState.gece !== rel.tag_name) { deskState.gece = rel.tag_name; console.log('Masaüstü', rel.tag_name, 'gece 04:00-07:00 arası yayına alınacak (eski sürümler güncellemede kapanıyordu)'); }
      deskState.last = Date.now(); deskState.err = null; return;
    }
    deskState.gece = null;
    const want = rel.assets.filter(a => /^(KankaChat-Kurulum\.exe|RELEASES|[\w.-]+-full\.nupkg)$/.test(a.name));
    if (!want.some(a => a.name === 'KankaChat-Kurulum.exe') || !want.some(a => a.name === 'RELEASES')) throw new Error(rel.tag_name + ': dosyalar eksik');
    fs.mkdirSync(INDIR, { recursive: true });
    for (const a of want) { // önce hepsini indir, sonra birden değiştir (yarım güncelleme olmasın)
      const d = await fetch(ghTok ? a.url : a.browser_download_url, { headers: { ...H, Accept: 'application/octet-stream' }, signal: AbortSignal.timeout(15 * 60e3) });
      if (!d.ok) throw new Error(a.name + ' indirilemedi: ' + d.status);
      const buf = Buffer.from(await d.arrayBuffer()); if (buf.length !== a.size) throw new Error(a.name + ' boyutu tutmuyor');
      fs.writeFileSync(path.join(INDIR, '.yeni-' + a.name), buf);
    }
    for (const a of want.filter(x => x.name !== 'RELEASES')) fs.renameSync(path.join(INDIR, '.yeni-' + a.name), path.join(INDIR, a.name));
    fs.renameSync(path.join(INDIR, '.yeni-RELEASES'), path.join(INDIR, 'RELEASES')); // en son: güncelleyiciler yeni sürümü ancak her şey hazırken görsün
    fs.writeFileSync(path.join(INDIR, '.surum'), rel.tag_name);
    for (const f of fs.readdirSync(INDIR)) if (/\.nupkg$/.test(f) && !want.some(a => a.name === f)) try { fs.unlinkSync(path.join(INDIR, f)); } catch {} // RELEASES artık sadece yeni paketi gösteriyor
    deskState.last = Date.now(); deskState.err = null;
    console.log('Masaüstü sürümü güncellendi:', rel.tag_name);
    for (const n of siteAdmins()) io.to('user:' + n).emit('toast', `💻 Masaüstü ${rel.tag_name.slice(9)} yayında, kullanıcılara güncelleme gidiyor`);
  } catch (e) { deskState.err = String(e.message || e).slice(0, 200); console.error('Masaüstü sürüm kontrolü:', deskState.err); }
  finally { deskState.checking = false; }
}
setTimeout(deskSync, 20e3); setInterval(deskSync, 10 * 60e3);
app.get('/api/indir-bilgi', (req, res) => res.json(exeInfo() || {}));
app.get('/guvenli', (req, res) => res.sendFile(path.join(__dirname, 'public', 'guvenli.html')));
for (const [u, f] of [['/gizlilik', 'gizlilik.html'], ['/kosullar', 'kosullar.html'], ['/kvkk', 'gizlilik.html'], ['/sesli-sohbet', 'sesli-sohbet.html'], ['/destek', 'destek.html'], ['/hesap-silme', 'hesap-silme.html'], ['/hesap-sil', 'hesap-silme.html'], ['/yayinci', 'yayinci.html'], ['/yayinci/', 'yayinci.html'], ['/partner', 'partner/index.html'], ['/partnerlik', 'partner/index.html']]) app.get(u, (req, res) => res.sendFile(path.join(__dirname, 'public', f)));
// ---------- Beta kayıt sayfası (/beta) ----------
// Sayfadan gelen kayıt uygulamanın bekleme listesine (db.waitlist) girer. Kontenjan doluysa yedekte bekler;
// değilse hemen davet kodu üretilir, ekranda gösterilir ve e-postayla da gönderilir.
const BETA_OLD = path.join(DATA_DIR, 'beta.json');
let betaMigrated = false;
function betaMigrate() { // ilk sürümün ayrı listesini bekleme listesine taşı
  if (betaMigrated) return; betaMigrated = true;
  let old = []; try { old = JSON.parse(fs.readFileSync(BETA_OLD, 'utf8')); } catch { return; }
  for (const o of old) if (!db.waitlist.some(w => w.email === o.email)) db.waitlist.push({ email: o.email, name: o.name, at: o.at, ref: 'beta-sayfa' });
  save(); try { fs.renameSync(BETA_OLD, BETA_OLD + '.tasindi'); } catch {}
}
const betaCount = () => userCount() + db.waitlist.filter(w => !w.joined).length;
app.get('/beta', (req, res) => res.sendFile(path.join(__dirname, 'public', 'beta.html')));
app.get('/api/beta', (req, res) => { betaMigrate(); res.json({ count: Math.min(betaCount(), db.beta.cap || 300), cap: db.beta.cap || 300 }); });
// Herkese açık üye sayısı (tanıtım serisi "Kanka Şehri" ve canlı sayaç için; sadece sayı, 30 sn önbellek)
let sayacOnb = { at: 0, uye: 0 };
app.get('/api/sayac', (req, res) => {
  if (Date.now() - sayacOnb.at > 30e3) sayacOnb = { at: Date.now(), uye: userCount() };
  res.set('Cache-Control', 'public, max-age=30').json({ uye: sayacOnb.uye, at: sayacOnb.at });
});
app.post('/api/beta', (req, res) => {
  betaMigrate();
  const ip = reqIp(req), cap = db.beta.cap || 300;
  if (limited('betaq|' + ip, 20, 3600e3)) return res.status(429).json({ error: 'Çok fazla deneme, biraz sonra tekrar dene.' }); // e-postanın hesabı var mı diye sınırsız sorgulanmasın
  const name = clean(req.body?.name, 24), email = clean(req.body?.email, 190).toLowerCase();
  if (name.length < 2) return res.status(400).json({ error: 'Kullanıcı adını yaz.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Geçerli bir e-posta yaz.' });
  if (req.body?.kvkk !== true) return res.status(400).json({ error: 'Aydınlatma metnini onaylaman gerekiyor.' });
  const acct = Object.values(db.users).find(u => u.email === email);
  if (acct) return res.json({ account: true, count: Math.min(betaCount(), cap), cap });
  let i = db.waitlist.findIndex(w => w.email === email); const again = i >= 0;
  if (!again) {
    if (limited('beta|' + ip, 5, 3600e3)) return res.status(429).json({ error: 'Çok fazla deneme, biraz sonra tekrar dene.' });
    db.waitlist.push({ email, name, at: Date.now(), ref: 'beta-sayfa' + (req.body?.src ? ':' + clean(req.body.src, 20) : '') }); i = db.waitlist.length - 1;
  }
  const w = db.waitlist[i];
  const inCap = !db.beta.on || !betaFull();
  let mailed = !!w.mailed;
  if (inCap) {
    if (!w.code || db.codes[w.code]?.usedBy) w.code = newCode('kanka', 'Beta sayfası: ' + email);
    w.invited ||= Date.now();
    if (!w.mailed) { w.mailed = Date.now(); mailed = true; sendInviteMail(email, w.code).then(ok => { if (!ok) { delete w.mailed; save(); } }); }
  }
  save();
  if (!again) for (const n of siteAdmins()) io.to('user:' + n).emit('waitlistNew', db.waitlist.filter(x => !x.invited).length);
  res.json({ pos: Math.min(userCount() + 1 + db.waitlist.filter((x, j) => j < i && !x.joined).length, 999999), inCap, code: inCap ? w.code : null, mailed: inCap && mailed && !!getMailer(), again: again || undefined, count: Math.min(betaCount(), cap), cap });
});
// ---------- Yedek indirme (sadece Kanka yönetimi; masaüstü uygulaması her gün bilgisayara çeker) ----------
// E-postadaki güvenlik linkleri. Link önizleyiciler (Outlook, Gmail tarayıcıları) GET ile açtığında hiçbir şey olmasın diye
// GET sadece onay sayfası gösterir; işlem butona basınca (POST) yapılır.
const secPage = (title, body, btn) => `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · Kanka</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#17120f;color:#f3e9e1;font-family:Segoe UI,Arial,sans-serif}.c{max-width:420px;margin:20px;padding:28px;border-radius:18px;background:#221b17;border:1px solid #3a2f28}h1{font-size:20px;margin:0 0 10px}p{color:#c9b8ab;line-height:1.55;font-size:15px}button{margin-top:14px;width:100%;padding:13px;border:0;border-radius:12px;background:#ff7a59;color:#17120f;font-weight:700;font-size:15px;cursor:pointer}a{color:#ff9d80}</style></head>
<body><div class="c"><h1>${title}</h1><p>${body}</p>${btn ? `<form method="post"><button>${btn}</button></form>` : ''}</div></body></html>`;
const SEC_KINDS = { kilit: ['Hesabını kilitle', 'Hesabındaki <b>tüm oturumlar</b> hemen kapatılacak (telefon, bilgisayar, tarayıcı). Ardından yeni şifre belirleyeceğin sayfaya gideceksin.', 'Tüm oturumları kapat'],
  eposta: ['E-postanı geri al', 'Hesabının e-posta adresi <b>eski adresine</b> geri alınacak ve tüm oturumlar kapatılacak. Ardından yeni şifre belirleyeceğin sayfaya gideceksin.', 'E-postamı geri al'] };
const secGet = (req) => { const t = String(req.query.t || ''); const h = /^[a-f0-9]{48}$/.test(t) ? tokH(t) : null, x = h && db.secLinks?.[h]; return x && x.exp > Date.now() && db.users[x.name] ? { h, x } : null; };
app.get('/guvenlik/:tur', (req, res) => {
  const k = SEC_KINDS[req.params.tur]; if (!k) return res.status(404).end();
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (limited('secl|' + reqIp(req), 30, 3600e3)) return res.status(429).send(secPage('Çok fazla deneme', 'Biraz sonra tekrar dene.'));
  const r = secGet(req); if (!r || r.x.kind !== req.params.tur) return res.status(410).send(secPage('Link geçersiz', 'Bu link kullanılmış ya da süresi dolmuş. Hâlâ bir sorun varsa <a href="/login">giriş sayfasından</a> "Şifremi unuttum" ile yeni şifre belirleyebilir ya da kankahq1@gmail.com adresine yazabilirsin.'));
  res.send(secPage(...k));
});
app.post('/guvenlik/:tur', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (limited('secl|' + reqIp(req), 30, 3600e3)) return res.status(429).send(secPage('Çok fazla deneme', 'Biraz sonra tekrar dene.'));
  const r = secGet(req); if (!r || r.x.kind !== req.params.tur) return res.status(410).send(secPage('Link geçersiz', 'Bu link kullanılmış ya da süresi dolmuş.'));
  const u = db.users[r.x.name]; delete db.secLinks[r.h];
  if (r.x.kind === 'eposta') {
    const taken = r.x.old && Object.values(db.users).some(o => o !== u && o.email === r.x.old);
    if (r.x.old && !taken) u.email = r.x.old;
    for (const [h, x] of Object.entries(db.secLinks)) if (x.name === u.name && x.kind === 'eposta') delete db.secLinks[h];
  }
  if (u.tfa?.on && r.x.kind === 'eposta' && r.x.tfaAt && u.tfa.at > r.x.tfaAt) { delete u.tfa; } // değişiklikten sonra başkası 2FA açtıysa sahibini dışarıda bırakmasın
  sessKillUser(u.name); for (const [t, x] of Object.entries(db.resets)) if (x.name === u.name) delete db.resets[t];
  secLog(r.x.kind === 'kilit' ? 'hesap-kilitlendi' : 'eposta-geri-alindi', u.name, 'e-postadaki güvenlik linkiyle');
  save(); res.redirect(303, '/login?sifirla=' + resetToken(u.name, 1));
});
// ---- Duyuru e-postalarından çıkma: her mailin altındaki link. GET onay sayfası, işlem POST ile ----
const mailOffGet = req => { const n = String(req.query.u || ''), t = String(req.query.t || ''), u = db.users[n]; return u && u.mailTok && /^[a-f0-9]{32}$/.test(t) && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(u.mailTok)) ? u : null; };
app.get('/eposta-iptal', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const u = mailOffGet(req); if (!u) return res.status(410).send(secPage('Link geçersiz', 'Bu link geçersiz. Hâlâ e-posta alıyorsan <b>kankahq1@gmail.com</b> adresine yaz.'));
  if (u.mailOff) return res.send(secPage('Zaten çıktın', 'Kanka Chat duyuru e-postalarını artık almıyorsun. Şifre sıfırlama gibi hesap güvenliği e-postaları gelmeye devam eder.'));
  res.send(secPage('Duyuru e-postalarından çık', `<b>${escH(u.name)}</b> hesabına Kanka Chat duyuru e-postaları gönderilmeyecek. Şifre sıfırlama gibi hesap güvenliği e-postaları gelmeye devam eder.`, 'Duyurulardan çık'));
});
app.post('/eposta-iptal', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (limited('moff|' + reqIp(req), 30, 3600e3)) return res.status(429).send(secPage('Çok fazla deneme', 'Biraz sonra tekrar dene.'));
  const u = mailOffGet(req); if (!u) return res.status(410).send(secPage('Link geçersiz', 'Bu link geçersiz.'));
  u.mailOff = Date.now(); save();
  res.send(secPage('Tamam, çıktın', 'Kanka Chat duyuru e-postalarını artık almayacaksın. Fikrini değiştirirsen <b>kankahq1@gmail.com</b> adresine yazman yeterli.'));
});
app.get('/api/yedek/:name', async (req, res) => {
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), who = sessGet(tok);
  if (!who || !siteAdmin(who)) return res.status(403).json({ error: 'Yetkin yok' });
  if (limited('yedek|' + who, 30, 3600e3)) return res.status(429).json({ error: 'Çok fazla istek' });
  let name = req.params.name;
  if (name === 'son') { await backup(); name = backupList()[0]?.name; }
  if (!name || !BACKUP_RE.test(name)) return res.status(404).json({ error: 'Yedek yok' });
  const f = path.join(BACKUPS, name); if (!fs.existsSync(f)) return res.status(404).json({ error: 'Yedek yok' });
  db.backupLog = { ...(db.backupLog || {}), download: { at: Date.now(), by: who, name, via: String(req.headers['x-kanka-via'] || 'web').slice(0, 20) } }; save();
  res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="kanka-${name}"`, 'Cache-Control': 'no-store' });
  fs.createReadStream(f).pipe(res);
});
// ---------- Bağlantı önizlemesi: mesajdaki ilk bağlantının başlığı, açıklaması ve görseli ----------
const dns = require('dns').promises, net = require('net');
const privIP = ip => net.isIPv6(ip) ? /^(::1|::|fc|fd|fe80|::ffff:(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.))/i.test(ip)
  : /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/.test(ip);
const lpCache = new Map();
// Özel/yerel ağ adreslerine istek atılmasın (SSRF). Kontrol bağlantı anında yapılır, DNS değişse bile atlatılamaz.
const PRIV = new net.BlockList();
for (const c of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/3']) { const [a, b] = c.split('/'); PRIV.addSubnet(a, +b, 'ipv4'); }
for (const c of ['::/96', 'fc00::/7', 'fe80::/10', 'fec0::/10', '64:ff9b::/96', 'ff00::/8', '2001:db8::/32']) { const [a, b] = c.split('/'); PRIV.addSubnet(a, +b, 'ipv6'); }
// IPv4'e eşlenmiş IPv6 (::ffff:127.0.0.1 ya da ::ffff:7f00:1) içindeki IPv4 adresiyle denetlenir
const mapped4 = a => { let m = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a); if (m) return m[1]; m = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(a); if (m) { const x = parseInt(m[1], 16), y = parseInt(m[2], 16); return [x >> 8, x & 255, y >> 8, y & 255].join('.'); } return null; };
const privAddr = (a, fam) => { try { const v4 = mapped4(String(a)); if (v4) return PRIV.check(v4, 'ipv4'); return PRIV.check(a, fam === 6 || net.isIPv6(a) ? 'ipv6' : 'ipv4'); } catch { return true; } };
function safeLookup(host, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  require('dns').lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some(x => privAddr(x.address, x.family))) return cb(Object.assign(new Error('Özel ağ adresi'), { code: 'EPRIV' }));
    opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
  });
}
function safeFetch(url, hops = 0) {
  return new Promise(resolve => {
    let u; try { u = new URL(url); } catch { return resolve(null); }
    if (!/^https?:$/.test(u.protocol) || hops > 3 || (u.port && !['80', '443', '8080', '8443'].includes(u.port))) return resolve(null);
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && privAddr(u.hostname.replace(/^\[|\]$/g, ''))) return resolve(null);
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const req = mod.get(u, { lookup: safeLookup, timeout: 5000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KankaChatBot/1.0; +https://kankahq.com)', Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'tr,en;q=0.8' } }, res => {
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc) { res.resume(); let nu; try { nu = new URL(loc, u).href; } catch { return resolve(null); } return resolve(safeFetch(nu, hops + 1)); }
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); return resolve(null); }
      resolve({ url: u.href, type: String(res.headers['content-type'] || ''),
        head: max => new Promise(done => { let html = '', n = 0; const end = () => { res.destroy(); done(html); };
          res.on('data', b => { n += b.length; html += b.toString('utf8'); if (n >= max || /<\/head>/i.test(html)) end(); }); res.on('end', () => done(html)); res.on('error', () => done(html)); setTimeout(end, 5000); }) });
    });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve(null));
  });
}
const unent = t => String(t || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/\s+/g, ' ').trim();
async function linkPreview(url) {
  if (lpCache.has(url)) return lpCache.get(url);
  let out = null;
  try {
    const r = await safeFetch(url);
    if (r && /text\/html|application\/xhtml/i.test(r.type)) {
      const html = await r.head(400e3);
      const meta = k => { const m = new RegExp(`<meta[^>]+(?:property|name)=["']${k}["'][^>]*>`, 'i').exec(html)?.[0]; return m && unent(/content=["']([^"']*)["']/i.exec(m)?.[1]); };
      const title = meta('og:title') || meta('twitter:title') || unent(/<title[^>]*>([^<]{1,300})<\/title>/i.exec(html)?.[1]);
      let image = meta('og:image') || meta('twitter:image'); try { image = image ? new URL(image, r.url || url).href : null; } catch { image = null; }
      if (image && !/^https:\/\//.test(image)) image = null;
      if (title) out = { url, title: title.slice(0, 140), desc: (meta('og:description') || meta('description') || '').slice(0, 220), image: image?.slice(0, 500) || null, site: (meta('og:site_name') || new URL(url).hostname.replace(/^www\./, '')).slice(0, 60) };
    }
  } catch {}
  if (lpCache.size > 500) lpCache.clear();
  lpCache.set(url, out); return out;
}
// ---------- Dosya yükleme: resim, video, PDF, zip, belge… (en çok 25 MB, günde 300 MB) ----------
const FILES = path.join(DATA_DIR, 'uploads', 'f'); fs.mkdirSync(FILES, { recursive: true });
const FILE_MAX = 25 * 1024 * 1024, FILE_DAY = 300 * 1024 * 1024;
const BAD_EXT = /\.(exe|msi|bat|cmd|com|scr|ps1|vbs|vbe|js|jse|wsf|wsh|hta|cpl|jar|lnk|reg|dll|sys|html?|xhtml|xml|php|apk|app|dmg|pkg|iso)$/i;
const fileKind = (mime, name) => /^image\/(png|jpeg|gif|webp)$/.test(mime) ? 'image' : /^video\/(mp4|webm|quicktime)$/.test(mime) || /\.(mp4|webm|mov)$/i.test(name) ? 'video' : /^audio\//.test(mime) ? 'audio' : 'file';
const safeName = n => String(n || 'dosya').normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(-120) || 'dosya';
app.post('/api/dosya', express.raw({ type: () => true, limit: FILE_MAX + 1024 }), (req, res) => {
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), me = sessGet(tok);
  if (!me || !db.users[me]) return res.status(401).json({ error: 'Giriş yapmalısın' });
  if (limited('dosya|' + me, 40, 60e3)) return res.status(429).json({ error: 'Çok fazla dosya yükledin, bir dakika bekle' });
  let name; try { name = safeName(decodeURIComponent(String(req.headers['x-file-name'] || 'dosya'))); } catch { name = 'dosya'; }
  const buf = req.body; if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'Boş dosya' });
  if (buf.length > FILE_MAX) return res.status(413).json({ error: 'Dosya en fazla 25 MB olabilir' });
  if (BAD_EXT.test(name)) return res.status(400).json({ error: 'Bu dosya türü güvenlik nedeniyle gönderilemez (.exe, .bat, .html gibi)' });
  const r = storeFile(me, name, req.headers['x-file-type'], buf);
  if (r.error) return res.status(r.code || 400).json({ error: r.error });
  res.json({ ok: true, ...r });
});
// İstemcide yaşanan ve sunucuya hiç ulaşmayan hatalar (ör. yükleme sırasında bağlantı kopması) kayda düşsün: nerede takıldığını görmek için
app.post('/api/istemci-hata', express.text({ type: () => true, limit: '2kb' }), (req, res) => {
  res.status(204).end();
  if (limited('ihata|' + reqIp(req), 10, 600e3)) return;
  let d; try { d = JSON.parse(req.body); } catch { return; }
  console.warn('[istemci-hata]', JSON.stringify({ ...d, ua: String(req.headers['user-agent'] || '').slice(0, 110) }).slice(0, 400));
});
// Kullanıcı ya da bot için dosyayı kaydet (tür içerikten doğrulanır, günlük sınır uygulanır)
function storeFile(me, name, typeHdr, buf) {
  const u = db.users[me], day = new Date().toISOString().slice(0, 10);
  if (u.upDay?.d !== day) u.upDay = { d: day, b: 0 };
  if (u.upDay.b + buf.length > FILE_DAY) return { error: 'Bugünkü yükleme sınırına ulaşıldı (300 MB). Yarın tekrar dene.', code: 429 };
  let mime = String(typeHdr || 'application/octet-stream').split(';')[0].toLowerCase().slice(0, 80); // gövde hep octet-stream gelir (json ayrıştırıcısına takılmasın)
  // İçerikten tür doğrulama: resim diyorsa gerçekten resim olsun
  const sig = buf.subarray(0, 12).toString('hex');
  const realImg = sig.startsWith('89504e47') ? 'image/png' : sig.startsWith('ffd8ff') ? 'image/jpeg' : sig.startsWith('47494638') ? 'image/gif' : sig.startsWith('52494646') && buf.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
  if (realImg) mime = realImg; // tür başlığı boş/yanlış gelse de (bazı Android galerileri) içerik resimse resimdir
  else if (mime.startsWith('image/')) mime = 'application/octet-stream';
  const kind = fileKind(mime, name), fid = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(path.join(FILES, fid), buf);
  u.upDay.b += buf.length;
  (db.files ||= {})[fid] = { owner: me, name, size: buf.length, mime, kind, at: Date.now() };
  save();
  return { id: fid, name, size: buf.length, kind, url: `/dosya/${fid}/${encodeURIComponent(name)}` };
}
app.get('/dosya/:id/:name?', (req, res) => {
  const f = /^[a-f0-9]{24}$/.test(req.params.id) && db.files?.[req.params.id];
  if (!f) return res.status(404).send('Dosya bulunamadı');
  // Tarayıcıda açılacak tür sadece gerçekten resim/video/ses olan güvenli türler olabilir (ör. ".mp4" adlı bir HTML dosyası sayfa gibi açılmasın)
  const inline = ['image', 'video', 'audio'].includes(f.kind) && /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|ogg|webm|wav|x-wav|aac|x-m4a|flac))$/.test(f.mime);
  res.set({ 'Content-Type': inline ? f.mime : 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=2592000',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}` });
  res.sendFile(path.join(FILES, req.params.id), { acceptRanges: true });
});
const SQLITE_OK = (() => { try { require('node:sqlite'); return true; } catch { return false; } })(); // SQLite'a geçiş için: sunucudaki Node bunu destekliyor mu
app.get('/api/surum', (req, res) => {
  let sha = null;
  try { sha = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'guncelleme.json'), 'utf8')).sha; } catch {}
  res.json({ surum: sha ? sha.slice(0, 7) : 'yerel', baslama: STARTED, kjs: buildParts?.kjs || null, bildirim: pushStats, node: process.version, sqlite: SQLITE_OK, kayit: saveSummary(), satirDeposu: typeof rows === 'object' && rows.on ? { goruntuMs: rows.lastSnapMs, goruntuMB: rows.lastSnapMB, yakalanan: rows.caught, sonGoruntu: rows.snapAt } : null, masaustu: { sunulan: (() => { try { return fs.readFileSync(path.join(__dirname, 'indir', '.surum'), 'utf8').trim(); } catch { return null; } })(), kullanilan48s: deskVersions() } });
});
// Albüm kapağı iTunes'tan çekilmiyor: Apple'ın şartı kapakların sadece mağaza içeriğini tanıtmak için kullanılması (müzik kartında not simgesi çıkar)
// Etkinlik gizliliği: kişi neyi, kime göstereceğini seçer (Ayarlar › Etkinlik). Varsayılan: her şey açık, herkes görür.
const ACT_DEF = { on: true, game: true, music: true, dinle: true, detail: true, time: true, kim: 'herkes', gizli: [] };
const actCfgOf = u => ({ ...ACT_DEF, ...(u.actCfg || {}) });
const actFriendsOnly = u => !u.bot && actCfgOf(u).kim === 'arkadas';
const gameHidden = (u, name) => { const c = actCfgOf(u), k = String(name || '').toLocaleLowerCase('tr'); return !c.on || !c.game || c.gizli.some(g => g.toLocaleLowerCase('tr') === k); };
function activitiesOf(u) {
  if (u.presence === 'invisible') return null; // görünmez: oyun/müzik de "çevrimiçiyim" diye ele vermesin
  if (!isOnlineName(u.name)) return null; // çevrimdışıyken masaüstü uygulaması açık kalsa da "oynuyor" görünmesin
  const c = actCfgOf(u); if (!c.on) return null;
  const auto = u.auto && Date.now() - u.auto.at < 45e3 ? u.auto : null;
  const ext = u.conn?.lastfm && u.conn.lastfm.show !== false ? lfmNow.get(u.name) : null; // Last.fm (Spotify vb.): telefonda dinlenen de gelir
  let music = c.music ? (c.dinle ? dinleMuzik(u.name) : null) || auto?.music || (ext && Date.now() - ext.at < 90e3 ? ext.music : null) : null, game = auto?.game || null;
  if (game && gameHidden(u, game.name)) game = null;
  if (game && (!c.detail || !c.time)) { game = { ...game }; if (!c.detail) { delete game.rich; game.detail = ''; } else if (game.rich?.start) game.rich = { ...game.rich, start: undefined }; if (!c.time) delete game.start; }
  if (music && !c.time) { music = { ...music }; delete music.start; delete music.dur; }
  return game || music ? { game, music, auto: true } : null;
}
// ----- Bağlantılar: Last.fm -----
// Spotify kendi API'sini 5 kişiyle sınırladığı için dinleme durumu Last.fm'den okunur: Spotify'ın Last.fm bağlantısı
// telefon dahil her cihazda çalınanı iletir. Anahtar: LASTFM_KEY ortam değişkeni ya da Yönetim › Mobil bildirimler.
const lfmNow = new Map(), lfmTry = new Map(); // ad -> { at, music }, son deneme
const lfmKey = () => String(process.env.LASTFM_KEY || npCfg.lastfm?.key || '').trim();
const ytKey = () => String(process.env.YT_KEY || npCfg.youtube?.key || '').trim(); // Birlikte dinle'de isimle arama (YouTube Data API v3)
async function lfmGet(params) {
  const key = lfmKey(); if (!key) { const e = new Error('anahtar yok'); e.code = 'nokey'; throw e; }
  const r = await fetch((process.env.LASTFM_API || 'https://ws.audioscrobbler.com/2.0/') + '?' + new URLSearchParams({ ...params, api_key: key, format: 'json' }), { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'KankaChat/1.0 (+https://kankahq.com)' } });
  const j = await r.json().catch(() => ({}));
  if (j.error || !r.ok) { const e = new Error(j.message || 'Last.fm ' + r.status); e.code = j.error || r.status; throw e; }
  return j;
}
async function lfmPoll(u) {
  const c = u.conn?.lastfm; if (!c) return;
  lfmTry.set(u.name, Date.now());
  const j = await lfmGet({ method: 'user.getrecenttracks', user: c.user, limit: 1 });
  const t = [].concat(j.recenttracks?.track || [])[0];
  let mus = null;
  if (t && t['@attr']?.nowplaying === 'true') {
    const title = clean(t.name, 120), artist = clean(t.artist?.['#text'] ?? t.artist?.name, 120);
    if (title) mus = { title, artist, album: clean(t.album?.['#text'], 120) || null, url: /^https:\/\/www\.last\.fm\//.test(t.url || '') ? String(t.url).slice(0, 300) : null, src: 'lastfm' };
  }
  const prev = lfmNow.get(u.name)?.music, same = !!(prev && mus && prev.title === mus.title && prev.artist === mus.artist);
  if (mus) { mus.start = same ? prev.start : Date.now(); mus.art = same ? prev.art : null; }
  lfmNow.set(u.name, { at: Date.now(), music: mus });
  if (same || (!prev && !mus)) return;
  pushActivity(u);
}
let lfmBusy = false;
setInterval(async () => { // çevrimiçi, bağlı kişileri 20 sn'de bir yoklar; Last.fm'i saniyede ~4 istekle sınırlar
  if (lfmBusy || !lfmKey()) return; lfmBusy = true;
  try {
    const now = Date.now();
    const due = usersWhere(u => u.conn?.lastfm && u.conn.lastfm.show !== false && u.presence !== 'invisible' && now - (lfmTry.get(u.name) || 0) > 20e3 && isOnlineName(u.name)).slice(0, 16);
    for (let i = 0; i < due.length; i += 4) { await Promise.all(due.slice(i, i + 4).map(u => lfmPoll(u).catch(() => {}))); if (i + 4 < due.length) await new Promise(r => setTimeout(r, 1000)); }
  } finally { lfmBusy = false; }
}, 4000);
const pushActivity = u => isMinor(u) || actFriendsOnly(u) ? [u.name, ...(u.friends || []).filter(f => areFriends(u.name, f))].forEach(n => io.to('user:' + n).emit('activity', { name: u.name, activities: activitiesOf(u) })) : io.emit('activity', { name: u.name, activities: activitiesOf(u) });
// Oyunun kendi servisinden gelen ayrıntılar (şampiyon, mod, derece, skor). Resimler sadece bilinen oyun kaynaklarından.
const RICH_IMG = /^https:\/\/(ddragon\.leagueoflegends\.com|media\.valorant-api\.com|cdn\.communitydragon\.org)\//;
function cleanRich(r) {
  if (!r || typeof r !== 'object') return null;
  const o = {};
  for (const k of ['phase', 'mode', 'rank', 'state', 'champ', 'map', 'extra']) if (typeof r[k] === 'string' && r[k].trim()) o[k] = clean(r[k], 80);
  if (typeof r.img === 'string' && RICH_IMG.test(r.img)) o.img = r.img.slice(0, 300);
  if (r.ranked) o.ranked = true;
  if (Array.isArray(r.kda) && r.kda.length === 3) o.kda = r.kda.map(x => Math.max(0, Math.min(999, +x || 0)));
  const st = +r.start; if (st && st > Date.now() - 6 * 3600e3 && st <= Date.now() + 5e3) o.start = st;
  return Object.keys(o).length ? o : null;
}
// ---------- Maç sonu kartı ----------
const MATCH_GAMES = ['League of Legends', 'Valorant', 'Counter-Strike 2'];
function cleanMatch(m) {
  if (!m || typeof m !== 'object' || !MATCH_GAMES.includes(m.game) || !['win', 'loss', 'draw'].includes(m.result)) return null;
  const key = clean(m.key, 90); if (!key) return null;
  const o = { key, game: m.game, result: m.result, ranked: !!m.ranked };
  for (const k of ['mode', 'map', 'champ']) if (typeof m[k] === 'string' && m[k].trim()) o[k] = clean(m[k], 40);
  for (const k of ['img', 'bg']) if (typeof m[k] === 'string' && RICH_IMG.test(m[k])) o[k] = m[k].slice(0, 300);
  if (Array.isArray(m.kda) && m.kda.length === 3) o.kda = m.kda.map(x => Math.max(0, Math.min(999, Math.round(+x) || 0)));
  if (Array.isArray(m.score) && m.score.length === 2) o.score = m.score.map(x => Math.max(0, Math.min(99, Math.round(+x) || 0)));
  if (+m.dur > 0) o.dur = Math.min(4 * 3600, Math.round(+m.dur));
  if (Array.isArray(m.extra)) o.extra = m.extra.filter(x => typeof x === 'string').slice(0, 3).map(x => clean(x, 24)).filter(Boolean);
  if (m.rank && typeof m.rank === 'object') {
    const r = {}; for (const k of ['before', 'after', 'text']) if (typeof m.rank[k] === 'string' && m.rank[k].trim()) r[k] = clean(m.rank[k], 40);
    if (Number.isFinite(+m.rank.delta) && m.rank.delta !== null) r.delta = Math.max(-999, Math.min(999, Math.round(+m.rank.delta)));
    if (['up', 'down'].includes(m.rank.dir)) r.dir = m.rank.dir;
    if (r.after) o.rank = r;
  }
  return o;
}
const voiceRoomOf = n => { for (const [ch, room] of voice) if (!ch.startsWith('call:') && [...room.values()].includes(n)) return ch; return null; };
// Kart nereye düşsün: ayardaki oda, yoksa şu an seste olduğu sunucunun oyun odası (adında oyun/maç geçen), yoksa ilk yazılı oda
function matchTarget(u) {
  const to = u.matchShare?.to || 'profile'; // varsayılan: sadece profilde
  if (to === 'profile') return null;
  const ok = (sv, c) => sv && c && c.type === 'text' && !c.news && (sv.public || sv.members.includes(u.name)) && !sv.bans?.[u.name] && chPerm(sv, c, u.name, 'send');
  if (to !== 'voice') { const f = findChannel(to); return f && ok(f.s, f.c) ? f.c.id : null; }
  const vc = voiceRoomOf(u.name), f = vc && findChannel(vc); if (!f) return null;
  const list = f.s.channels.filter(c => ok(f.s, c));
  return (list.find(c => /oyun|ma[çc]|game|gaming|valo|lol|cs|rank/i.test(c.name)) || list[0])?.id || null;
}
function deliverMatch(u, m) {
  const player = { n: u.name, champ: m.champ || null, img: m.img || null, kda: m.kda || null, extra: m.extra || [], rank: m.rank || null };
  (u.matches ||= []).unshift({ game: m.game, result: m.result, mode: m.mode || null, map: m.map || null, champ: m.champ || null, img: m.img || null, kda: m.kda || null, score: m.score || null, rank: m.rank || null, time: Date.now() });
  u.matches.length = Math.min(u.matches.length, 10);
  const chId = matchTarget(u); if (!chId) return save();
  const list = (db.messages[chId] ||= []);
  // Aynı maçta olan kankalar tek kartta toplanır
  const same = list.slice(-40).reverse().find(x => x.kind === 'match' && Date.now() - x.time < 15 * 60e3 && x.match.result === m.result && x.match.game === m.game &&
    (x.match.key === m.key || (m.score && x.match.score && x.match.map === m.map && x.match.score.join('-') === m.score.join('-'))));
  if (same) {
    if (!same.match.players.some(p => p.n === u.name)) { same.match.players.push(player); save(); io.to(chId).emit('update', { channelId: chId, msg: same }); }
    return;
  }
  const { champ, img, kda, extra, rank, ...card } = m;
  const msg = { id: id(), author: u.name, color: u.color, time: Date.now(), kind: 'match', reactions: {}, match: { ...card, players: [player] } };
  list.push(msg); if (list.length > 2000) list.shift();
  save();
  io.to(chId).emit('message', { channelId: chId, msg });
  const f = findChannel(chId);
  if (f) for (const n of membersOf(f.s)) if (n !== u.name && canAccess(n, chId)) io.to('user:' + n).emit('chanActivity', { channelId: chId, serverId: f.s.id, ...actExtra(f, u.name, msg) });
}
const autoSrc = new Map(); // kullanıcı -> (kaynak -> son bildirim)
// ---- Webhook'lar: dışarıdan bir odaya mesaj gönderme (Discord webhook biçimiyle uyumlu) ----
// POST /api/webhooks/:id/:token  { content, username?, avatar_url?, embeds?: [{ title, description, color, fields: [{ name, value }] }] }
const whHits = new Map();
app.post('/api/webhooks/:id/:token', (req, res) => {
  const w = db.webhooks?.[req.params.id];
  if (!w || !req.params.token || w.token.length !== String(req.params.token).length || !crypto.timingSafeEqual(Buffer.from(w.token), Buffer.from(String(req.params.token)))) return res.status(401).json({ error: 'Geçersiz webhook' });
  const now = Date.now(), h = (whHits.get(w.id) || []).filter(t => now - t < 60e3);
  if (h.length >= 30 || h.filter(t => now - t < 2000).length >= 5) { res.set('Retry-After', '2'); return res.status(429).json({ error: 'Çok hızlı. Dakikada en fazla 30, 2 saniyede 5 mesaj.' }); }
  h.push(now); whHits.set(w.id, h);
  const s = srvById(w.serverId), c = s?.channels.find(x => x.id === w.channelId);
  if (!s || !c || voiceLike(c.type)) return res.status(404).json({ error: 'Oda bulunamadı' });
  const b = req.body || {}, e = Array.isArray(b.embeds) ? b.embeds[0] || {} : {};
  const noPing = t => String(t || '').replace(/@(everyone|here|herkes)/gi, '@\u200b$1');
  const text = noPing(clean(b.content ?? b.text, 2000)), title = clean(e.title, 120), desc = noPing(clean(e.description, 1800));
  const fields = (Array.isArray(e.fields) ? e.fields : []).slice(0, 8).map(f => [clean(f?.name, 60), noPing(clean(f?.value, 300))]).filter(f => f[0] || f[1]);
  if (!text && !title && !desc && !fields.length) return res.status(400).json({ error: 'Boş mesaj: content ya da embeds gerekli' });
  const color = Number.isInteger(e.color) ? '#' + (e.color >>> 0 & 0xffffff).toString(16).padStart(6, '0') : /^#[0-9a-f]{6}$/i.test(e.color || '') ? e.color : null;
  const av = /^https:\/\/\S{8,300}$/i.test(b.avatar_url || '') ? b.avatar_url : w.avatar || null;
  const msg = { id: id(), kind: 'bot', time: now, wh: { id: w.id, name: (n => n && !/kanka|yönetim|yonetim|admin|moderat|sistem/i.test(n) ? n : w.name)(clean(b.username, 32)), avatar: av }, bot: { title, text: [text, desc].filter(Boolean).join('\n\n'), plain: !title && !desc && !fields.length, tone: 'info', color, fields }, reactions: {} };
  const list = (db.messages[c.id] ||= []); list.push(msg); if (list.length > 2000) list.shift();
  w.uses = (w.uses || 0) + 1; w.lastAt = now; save();
  io.to(c.id).emit('message', { channelId: c.id, msg });
  res.status(req.query.wait === 'true' ? 200 : 204); req.query.wait === 'true' ? res.json({ id: msg.id }) : res.end();
});
// Masaüstü uygulamasının anahtarından kullanıcıyı bul: her 10 saniyede gelen istekte tüm kullanıcıları taramamak için dizin
const presIdx = new Map(); let presBuilt = 0;
function presUser(key) {
  let n = presIdx.get(key);
  if (!n && Date.now() - presBuilt > 10e3) { presIdx.clear(); for (const x of Object.values(db.users)) if (x.presenceKey) presIdx.set(x.presenceKey, x.name); presBuilt = Date.now(); n = presIdx.get(key); }
  const u = n && db.users[n];
  return u && u.presenceKey === key ? u : null; // anahtar yenilendiyse ya da hesap silindiyse eski kayıt geçmez
}
app.post('/api/presence', express.json({ limit: '64kb' }), async (req, res) => {
  const { key, game, detail, music, rich } = req.body || {};
  const pip = 'presfail|' + reqIp(req);
  if ((limits.get(pip) || []).filter(t => Date.now() - t < 600e3).length >= 30) return res.status(429).json({ error: 'Çok fazla hatalı deneme' });
  const u = typeof key === 'string' && key.length >= 16 && key.length <= 100 && presUser(key);
  if (!u) { limited(pip, 1e6, 600e3); return res.status(401).json({ error: 'Anahtar geçersiz' }); }
  if (Array.isArray(req.body.matches) && u.matchShare?.on !== false) {
    const seen = (u.matchKeys ||= []);
    for (const raw of req.body.matches.slice(0, 5)) {
      const m = cleanMatch(raw); if (!m || seen.includes(m.key) || gameHidden(u, m.game)) continue;
      seen.push(m.key); if (seen.length > 30) seen.shift();
      try { deliverMatch(u, m); } catch (e) { console.error('maç kartı', e); }
    }
  }
  // Aynı hesap birden fazla bilgisayardan (ör. ev bilgisayarı + sunucu) bildirebilir: her kaynak ayrı tutulur, sonra birleştirilir.
  // Eskiden biri "oyun var", diğeri "oyun yok" deyince "Oynuyor" her 10 saniyede bir gidip geliyordu.
  const now = Date.now(), srcId = reqIp(req) + '|' + clean(req.body.dev, 40);
  const srcs = autoSrc.get(u.name) || new Map(); autoSrc.set(u.name, srcs);
  for (const [k, v] of srcs) if (now - v.at > 45e3) srcs.delete(k);
  const sp = srcs.get(srcId) || {};
  const prev = u.auto && now - u.auto.at < 45e3 && !u.auto.gone ? u.auto : {};
  let g = typeof game === 'string' && game.trim() ? oyunAdi(clean(game, 60)) : null, gDetail = clean(detail, 40), r = g ? cleanRich(rich) : null;
  // Tek seferlik algılama boşluğu (görev listesi geç cevap verdi vb.) oyunu düşürmesin: 25 sn tolerans
  if (!g && sp.game && now - sp.gameSeen < 25e3) { g = sp.game.name; gDetail = sp.game.detail; r = sp.game.rich || null; }
  // Oyunun kendi servisi bir turluk cevap vermezse (ajan, mod, skor) ayrıntı düşüp "Oynuyor" yazısıyla gidip gelmesin
  const richNow = !!r;
  if (g && !r && sp.game?.name === g && sp.game.rich && now - (sp.richSeen || 0) < 25e3) { r = sp.game.rich; if (!gDetail) gDetail = sp.game.detail; }
  const m = music && typeof music.title === 'string' && music.title.trim() ? { title: clean(music.title, 120), artist: clean(music.artist, 120), album: clean(music.album, 120) || null } : null;
  srcs.set(srcId, { at: now, game: g ? { name: g, detail: gDetail, ...(r ? { rich: r } : {}) } : null, gameSeen: typeof game === 'string' && game.trim() ? now : sp.gameSeen || 0, richSeen: richNow ? now : sp.richSeen || 0, music: m, musicRaw: m ? music : null });
  // Birleştir: oyun bildiren en yeni kaynak, müzik bildiren en yeni kaynak
  const live = [...srcs.values()];
  const gs = live.filter(x => x.game).sort((a, b) => b.gameSeen - a.gameSeen)[0];
  const ms = live.filter(x => x.music).sort((a, b) => b.at - a.at)[0];
  const mm = ms ? { ...ms.music } : null;
  if (mm) {
    const dur = +ms.musicRaw.dur, pos = +ms.musicRaw.pos, same = prev.music?.title === mm.title && prev.music?.artist === mm.artist;
    if (dur > 1000 && dur < 3600e3 && pos >= 0 && pos <= dur) { mm.dur = Math.round(dur); mm.start = now - Math.round(pos); if (same && prev.music.start && Math.abs(prev.music.start - mm.start) < 8000) mm.start = prev.music.start; } // aynı şarkı: süre izleyicide kendiliğinden ilerler; sadece ileri/geri sarınca (8 sn+) yeniden gönderilir
    else mm.start = same ? prev.music.start : now;
    mm.art = same ? prev.music.art : null;
  }
  const gg = gs?.game;
  const next = { at: now,
    game: gg ? { name: gg.name, detail: gg.detail, start: prev.game?.name === gg.name ? prev.game.start : now, ...(gg.rich ? { rich: gg.rich } : {}), ...(GAME_COVER[gg.name] ? { cover: GAME_COVER[gg.name] } : {}) } : null,
    music: mm };
  const sig = x => JSON.stringify([x.game?.name, x.game?.detail, x.game?.rich && { ...x.game.rich }, x.music?.title, x.music?.artist, x.music?.start]);
  const changed = sig(prev) !== sig(next) || !prev.at || !!u.auto?.gone;
  u.auto = next;
  if (gg && (u.gamesSeen || [])[0] !== gg.name) u.gamesSeen = [gg.name, ...(u.gamesSeen || []).filter(x => x !== gg.name)].slice(0, 30); // Etkinlik ayarındaki "son oynadıkların" listesi (sadece kişinin kendisi görür)
  if (changed) {
    pushActivity(u);
  }
  res.json({ ok: true });
});
setInterval(() => { // durumu bildirmeyi bırakanları temizle
  for (const u of usersWhere(u => u.auto && !u.auto.gone && Date.now() - u.auto.at > 45e3)) { u.auto.gone = true; pushActivity(u); }
}, 15e3);
// Yazı tipleri: değişmeyen dosyalar, uzun önbellek
app.use('/emoji', express.static(path.join(__dirname, 'public', 'emoji'), { maxAge: '365d', immutable: true, fallthrough: false, setHeaders: res => res.set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }) })); // Twemoji (sürüm klasörlü, değişmez)
app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '365d', setHeaders: (res, fp) => { if (fp.endsWith('.css')) res.set('Cache-Control', 'public, max-age=86400'); } }));
// Oyun görselleri aracısı (Steam / Riot / Valorant): tarayıcı bu servislere hiç bağlanmaz, kullanıcının IP'si yurt dışına gitmez.
// Açık vekil olmasın diye: sadece listedeki alan adları, sadece https, yönlendirme izlenmez, sadece resim, en fazla 4 MB; diske önbelleklenir.
const GIMG_HOSTS = /^https:\/\/(ddragon\.leagueoflegends\.com|media\.valorant-api\.com|cdn\.communitydragon\.org|cdn\.cloudflare\.steamstatic\.com|shared\.(?:akamai|fastly|cloudflare)\.steamstatic\.com)\/[\w\-./%]+$/;
const GIMG_DIR = path.join(DATA_DIR, 'gimg'); try { fs.mkdirSync(GIMG_DIR, { recursive: true }); } catch {}
const gimgInflight = new Map();
app.get('/gimg', async (req, res) => {
  const u = String(req.query.u || ''); if (u.length > 300 || !GIMG_HOSTS.test(u) || u.includes('..')) return res.status(400).end();
  const ip = reqIp(req);
  if (limited('gimg|' + ip, 400, 60e3)) return res.status(429).end();
  const key = crypto.createHash('sha1').update(u).digest('hex'), fp = path.join(GIMG_DIR, key), send = (ct) => { res.set({ 'Content-Type': ct, 'Cache-Control': 'public, max-age=2592000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" }); res.sendFile(fp); };
  try { const meta = JSON.parse(fs.readFileSync(fp + '.json', 'utf8')); if (fs.existsSync(fp)) return send(meta.ct); } catch {}
  try {
    let job = gimgInflight.get(key);
    if (!job) { job = (async () => {
      const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'KankaChat-ImageProxy' } });
      const ct = String(r.headers.get('content-type') || '').split(';')[0].trim();
      if (r.status !== 200 || !/^image\/(png|jpeg|webp|gif|avif)$/.test(ct)) throw new Error('kaynak ' + r.status + ' ' + ct);
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 4 * 1024 * 1024) throw new Error('büyük');
      fs.writeFileSync(fp, buf); fs.writeFileSync(fp + '.json', JSON.stringify({ ct, u, at: Date.now() })); return ct;
    })().finally(() => setTimeout(() => gimgInflight.delete(key), 1000)); gimgInflight.set(key, job); }
    send(await job);
  } catch { res.status(404).set('Cache-Control', 'public, max-age=3600').end(); }
});
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false, lastModified: false, setHeaders: res => res.set('Cache-Control', 'no-store')
}));

// ---------- Veri ----------
// Veri tek dosyada (data.json). Yazım atomik: önce data.json.tmp yazılır ve diske işlenir, sonra yerine geçer;
// bir önceki sürüm data.json.bak olarak durur. Açılışta dosya bozuksa sırayla .bak ve günlük yedeklerden kurtarılır.
const zlib = require('zlib');
const BAK_FILE = DATA_FILE + '.bak', TMP_FILE = DATA_FILE + '.tmp';
const BACKUPS = path.join(DATA_DIR, 'yedekler');
const BACKUP_RE = /^data-\d{4}-\d{2}-\d{2}\.json(\.gz)?$/;
function readDbFile(f) {
  const raw = fs.readFileSync(f), txt = f.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  const j = JSON.parse(txt);
  if (!j || typeof j !== 'object' || typeof j.users !== 'object' || !Array.isArray(j.servers)) throw new Error('beklenen alanlar yok');
  return j;
}
let dbRecovered = null, dbLoadedFrom = null;
function loadDb() {
  const backups = fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).filter(n => BACKUP_RE.test(n)).sort().reverse().map(n => path.join(BACKUPS, n)) : [];
  for (const f of [DATA_FILE, BAK_FILE, TMP_FILE, ...backups]) {
    if (!fs.existsSync(f)) continue;
    try {
      const j = readDbFile(f); dbLoadedFrom = f;
      if (f !== DATA_FILE) {
        dbRecovered = path.basename(f);
        console.error(`!!! data.json okunamadı, ${dbRecovered} dosyasından kurtarıldı`);
        if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_FILE + '.bozuk-' + Date.now());
      }
      return j;
    } catch (e) { console.error('Okunamadı:', path.basename(f), e.message); }
  }
  if (fs.existsSync(DATA_FILE)) { fs.copyFileSync(DATA_FILE, DATA_FILE + '.bozuk-' + Date.now()); console.error('!!! Hiçbir kopya okunamadı; bozuk dosya saklandı'); }
  return null;
}
let db = { users: {}, sessions: {}, servers: [], messages: {}, playlists: {} };
{ const j = loadDb(); if (j) Object.assign(db, j); }
// Sıfırlama: klasörde SIFIRLA.txt varsa her şey silinir ve uygulama sıfırdan başlar
const RESET_FLAG = path.join(DATA_DIR, 'SIFIRLA.txt');
if (fs.existsSync(RESET_FLAG)) {
  db = { users: {}, sessions: {}, servers: [], messages: {}, playlists: {} };
  for (const f of fs.readdirSync(UPLOADS)) { try { fs.unlinkSync(path.join(UPLOADS, f)); } catch {} }
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
  for (const x of ['', '-wal', '-shm']) try { fs.rmSync(path.join(DATA_DIR, 'mesajlar.db' + x), { force: true }); } catch {}
  fs.unlinkSync(RESET_FLAG);
  console.log('Tüm veriler sıfırlandı.');
}
for (const k of ['users', 'sessions', 'messages', 'playlists']) db[k] ||= {};

// ---------- Mesaj deposu (SQLite) ----------
// Mesajlar bellekte eskisi gibi db.messages içinde durur; kod aynen çalışır. Değişen kanallar her kayıtta
// mesajlar.db'ye (SQLite) anında ve tek tek yazılır. data.json'a ise mesajların tam görüntüsü 10 dakikada bir
// alınır; arada data.json'a son görüntü aynen eklenir. Böylece her kayıtta 5+ MB'lık JSON üretilmez,
// zorla kapatmada mesaj kaybolmaz ve data.json her zaman tek başına eksiksiz bir yedek olarak kalır
// (eski sürüme dönülse en fazla 10 dakikalık mesaj değişikliği data.json'da eksik olur).
// Kapatmak için: KANKA_SQLITE=0 (data.json eskisi gibi her kayıtta tam yazılır).
const MSG_DB_FILE = path.join(DATA_DIR, 'mesajlar.db');
const MSG_SNAP_EVERY = 10 * 60e3, MSG_TOUCH_KEEP = 60e3;
const msgRaw = db.messages; // gerçek nesne (Proxy'siz). Sadece OKUYAN toplu işler (okunmamış sayacı, DM listesi, istatistik, dışa aktarma) bunu kullanır; yazan kod db.messages kullanmalı ki değişiklik SQLite'a gitsin
const msgTouched = new Map(), msgDeleted = new Set(); // kanal -> son erişim zamanı · silinen kanallar
let msgDb = null, msgQ = null, msgSnapJson = null, msgSnapAt = 0, lastStamp = 0, bootSnapAt = 0, bootOurs = true, bootRowsValid = false;
// Satır deposuna giren koleksiyonlar (her kayıt ayrı satır). Geri kalan küçük ayarlar tek satır ('_', 'rest').
const ROW_DICTS = ['users', 'sessions', 'sessAt', 'sessMeta', 'files', 'e2e', 'groups', 'playlists', 'apps', 'codes', 'resets'];
const ROW_SKIP = new Set(['messages', 'servers', 'msgSnapAt', 'msgWrittenAt', ...ROW_DICTS]);
{
  const snapAt = +db.msgSnapAt || 0, wrote = +db.msgWrittenAt || 0;
  delete db.msgSnapAt; delete db.msgWrittenAt;
  if (SQLITE_OK) try {
    const { DatabaseSync } = require('node:sqlite');
    const m = new DatabaseSync(MSG_DB_FILE);
    m.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;'
      + 'CREATE TABLE IF NOT EXISTS kanal (ch TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL);'
      + 'CREATE TABLE IF NOT EXISTS silinen (ch TEXT PRIMARY KEY, at INTEGER NOT NULL);'
      + 'CREATE TABLE IF NOT EXISTS bilgi (k TEXT PRIMARY KEY, v TEXT NOT NULL);'
      + 'CREATE TABLE IF NOT EXISTS satir (t TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (t, k)) WITHOUT ROWID;'
      + 'CREATE TABLE IF NOT EXISTS silinen_satir (t TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (t, k)) WITHOUT ROWID;');
    // data.json'u en son bu sürüm mü yazdı? Her yazımdan sonra dosyanın boyutu ve zamanı SQLite'a not edilir.
    // Eski bir sürüm (geri dönüş yapılmış) sonradan yazdıysa bunlar tutmaz: data.json daha yenidir, SQLite'taki kopyalar atılır.
    let st = null; try { st = fs.statSync(dbLoadedFrom || DATA_FILE); } catch {}
    const mark = (() => { try { return JSON.parse(m.prepare("SELECT v FROM bilgi WHERE k = 'json'").get()?.v || 'null'); } catch { return null; } })();
    const same = !!st && !!mark && mark.size === st.size && Math.abs(mark.mtime - st.mtimeMs) < 1;
    // data.json bozulup .bak/yedekten kurtarıldıysa SQLite'taki daha yeni kopyalar tam tersine çok değerli: hepsi üstüne konur.
    // Yazımla not arasında kapanılmışsa dosyadaki damga nottakinden yenidir (eski sürüm damgaya dokunmaz, olduğu gibi bırakır).
    const ours = dbLoadedFrom && dbLoadedFrom !== DATA_FILE ? true : same || (!!wrote && !!mark && wrote > (mark.stamp || 0));
    bootOurs = ours;
    if (!ours && (m.prepare('SELECT COUNT(*) n FROM kanal').get().n || m.prepare('SELECT COUNT(*) n FROM silinen').get().n || m.prepare('SELECT COUNT(*) n FROM satir').get().n || m.prepare('SELECT COUNT(*) n FROM silinen_satir').get().n)) {
      console.log('mesajlar.db: data.json başka bir sürümce yazılmış, SQLite kopyası yenileniyor');
      m.exec('DELETE FROM kanal; DELETE FROM silinen; DELETE FROM satir; DELETE FROM silinen_satir;');
    } else if (ours) {
      let n = 0, d = 0;
      for (const r of m.prepare('SELECT ch, data FROM kanal WHERE at > ?').all(snapAt)) { try { msgRaw[r.ch] = JSON.parse(r.data); n++; } catch (e) { console.error('mesajlar.db okunamadı:', r.ch, e.message); } }
      for (const r of m.prepare('SELECT ch FROM silinen WHERE at > ?').all(snapAt)) { delete msgRaw[r.ch]; d++; }
      if (n || d) console.log(`mesajlar.db: ${n} kanal güncellendi, ${d} kanal silindi (data.json görüntüsünden sonraki değişiklikler)`);
      // Üyeler, sunucular, oturumlar…: data.json görüntüsünden sonra değişen satırlar (aşağıdaki "Satır deposu").
      // Günlük, sadece data.json'u en son satır deposunu bilen sürüm yazdıysa geçerlidir: arada eski bir sürüm çalışıp data.json'u
      // yazdıysa (geri dönüş) günlükteki eski satırlar o sürümün yaptığı değişikliklerin üstüne yazılmasın diye atılır.
      const base = (() => { try { return m.prepare("SELECT v FROM bilgi WHERE k = 'satirTaban'").get()?.v || null; } catch { return null; } })();
      const rowsValid = dbLoadedFrom && dbLoadedFrom !== DATA_FILE ? true : !!base && String(wrote) === base;
      bootRowsValid = rowsValid;
      if (!rowsValid && (m.prepare('SELECT COUNT(*) n FROM satir').get().n || m.prepare('SELECT COUNT(*) n FROM silinen_satir').get().n)) {
        console.log('mesajlar.db: satır günlüğü bu data.json\'a ait değil (arada başka bir sürüm yazmış), atılıyor');
        m.exec('DELETE FROM satir; DELETE FROM silinen_satir;');
      }
      let rn = 0, rd = 0, order = null;
      if (rowsValid) for (const r of m.prepare('SELECT t, k, v FROM satir WHERE at > ?').all(snapAt)) {
        try {
          const v = JSON.parse(r.v); rn++;
          if (r.t === '_' && r.k === 'rest') { for (const key of Object.keys(db)) if (!ROW_SKIP.has(key)) delete db[key]; Object.assign(db, v); }
          else if (r.t === '_' && r.k === 'servers.order') order = v;
          else if (r.t === 'servers') { const i = db.servers.findIndex(x => x.id === r.k); if (i >= 0) db.servers[i] = v; else db.servers.push(v); }
          else (db[r.t] ||= {})[r.k] = v;
        } catch (e) { console.error('mesajlar.db satırı okunamadı:', r.t, r.k, e.message); }
      }
      if (rowsValid) for (const r of m.prepare('SELECT t, k FROM silinen_satir WHERE at > ?').all(snapAt)) {
        rd++; if (r.t === 'servers') db.servers = db.servers.filter(x => x.id !== r.k); else if (db[r.t]) delete db[r.t][r.k];
      }
      if (Array.isArray(order)) { const by = new Map(db.servers.map(x => [x.id, x])); db.servers = [...order.map(i => by.get(i)).filter(Boolean), ...db.servers.filter(x => !order.includes(x.id))]; }
      if (rn || rd) console.log(`mesajlar.db: ${rn} satır güncellendi, ${rd} satır silindi (üyeler, sunucular, oturumlar)`);
    }
    bootSnapAt = snapAt;
    if (process.env.KANKA_SQLITE !== '0') {
      msgDb = m;
      msgQ = {
        up: m.prepare('INSERT INTO kanal (ch, data, at) VALUES (?, ?, ?) ON CONFLICT(ch) DO UPDATE SET data = excluded.data, at = excluded.at'),
        unTomb: m.prepare('DELETE FROM silinen WHERE ch = ?'),
        del: m.prepare('DELETE FROM kanal WHERE ch = ?'),
        tomb: m.prepare('INSERT INTO silinen (ch, at) VALUES (?, ?) ON CONFLICT(ch) DO UPDATE SET at = excluded.at'),
        mark: m.prepare("INSERT INTO bilgi (k, v) VALUES ('json', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
        rowUp: m.prepare('INSERT INTO satir (t, k, v, at) VALUES (?, ?, ?, ?) ON CONFLICT(t, k) DO UPDATE SET v = excluded.v, at = excluded.at'),
        rowUnTomb: m.prepare('DELETE FROM silinen_satir WHERE t = ? AND k = ?'),
        rowDel: m.prepare('DELETE FROM satir WHERE t = ? AND k = ?'),
        rowTomb: m.prepare('INSERT INTO silinen_satir (t, k, at) VALUES (?, ?, ?) ON CONFLICT(t, k) DO UPDATE SET at = excluded.at'),
        rowPrune: m.prepare('DELETE FROM satir WHERE at < ?'),
        rowTombPrune: m.prepare('DELETE FROM silinen_satir WHERE at < ?'),
        rowBase: m.prepare("INSERT INTO bilgi (k, v) VALUES ('satirTaban', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
      };
      // Eski kayıtları temizle: tam görüntüye girmiş silme işaretleri artık gereksiz
      m.prepare('DELETE FROM silinen WHERE at < ?').run(Date.now() - 7 * 864e5);
    } else m.close();
  } catch (e) { console.error('mesajlar.db açılamadı, sadece data.json kullanılacak:', e.message); msgDb = null; }
  if (msgDb) db.messages = new Proxy(msgRaw, {
    get(t, k) { if (typeof k === 'string' && Object.hasOwn(t, k)) msgTouched.set(k, Date.now()); return t[k]; },
    set(t, k, v) { t[k] = v; if (typeof k === 'string') { msgTouched.set(k, Date.now()); msgDeleted.delete(k); } return true; },
    deleteProperty(t, k) { delete t[k]; if (typeof k === 'string') { msgTouched.delete(k); msgDeleted.add(k); } return true; },
  });
}
// Erişilen (ve muhtemelen değişen) kanalları SQLite'a yaz. Erişimden sonra 60 sn boyunca her kayıtta yeniden yazılır:
// sonradan gelen değişiklikler (bağlantı önizlemesi vb.) de kaçmasın.
function msgPersist() {
  if (!msgDb || (!msgTouched.size && !msgDeleted.size)) return;
  const now = Date.now();
  msgDb.exec('BEGIN');
  try {
    for (const [ch, at] of msgTouched) {
      const list = msgRaw[ch];
      if (list) { msgQ.up.run(ch, JSON.stringify(list), now); msgQ.unTomb.run(ch); }
      if (now - at > MSG_TOUCH_KEEP) msgTouched.delete(ch);
    }
    for (const ch of msgDeleted) { msgQ.del.run(ch); msgQ.tomb.run(ch, now); }
    msgDb.exec('COMMIT');
    msgDeleted.clear();
  } catch (e) { try { msgDb.exec('ROLLBACK'); } catch {} throw e; }
}
// Kayıt ölçümü: her kayıtta sunucunun ne kadar donduğu (SQLite yazımı + JSON üretimi, ms). /api/surum'da görünür.
const saveStats = [];
function saveStat(x) { saveStats.push(x); if (saveStats.length > 200) saveStats.shift(); }
function saveSummary() {
  if (!saveStats.length) return null;
  const r = n => Math.round(n * 10) / 10, tot = saveStats.map(x => x.sqlite + x.json), part = saveStats.filter(x => !x.tam);
  const avg = a => a.length ? a.reduce((p, c) => p + c, 0) / a.length : 0;
  return { adet: saveStats.length, ortMs: r(avg(tot)), maxMs: r(Math.max(...tot)), ortSqliteMs: r(avg(saveStats.map(x => x.sqlite))), ortJsonMs: r(avg(part.map(x => x.json))),
    tamGoruntuMs: r(avg(saveStats.filter(x => x.tam).map(x => x.json))), ortKanal: r(avg(saveStats.map(x => x.kanal))), dosyaMB: r(saveStats.at(-1).mb) };
}
// data.json yazıldıktan sonra: boyutunu ve zamanını not et (açılışta "bu dosyayı ben mi yazdım" kontrolü için)
function msgMarkJson(stamp) { if (!msgDb) return; try { const st = fs.statSync(DATA_FILE); msgQ.mark.run(JSON.stringify({ size: st.size, mtime: st.mtimeMs, stamp })); } catch (e) { console.error('mesajlar.db notu:', e.message); } }
// data.json metni: SQLite açıksa mesajlar en fazla 10 dakikada bir yeniden JSON'a çevrilir, arada son görüntü eklenir
function dbJson(full) {
  if (!msgDb) return JSON.stringify(db);
  const now = Date.now();
  if (full || msgSnapJson === null || now - msgSnapAt > MSG_SNAP_EVERY) { msgSnapAt = now; msgSnapJson = JSON.stringify(msgRaw); }
  const { messages, ...rest } = db;
  lastStamp = Math.max(Date.now(), lastStamp + 1); // her yazımın damgası farklı ve artan
  const head = JSON.stringify({ ...rest, msgSnapAt, msgWrittenAt: lastStamp });
  return head.slice(0, -1) + (head.length > 2 ? ',' : '') + '"messages":' + msgSnapJson + '}';
}
// Oturum ve şifre sıfırlama anahtarları veritabanında açık değil, özet (SHA-256) olarak saklanır:
// yedek dosyası bir yere sızsa bile içindeki anahtarlarla kimsenin hesabına girilemez.
const tokH = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const SESS_TTL = 90 * 864e5;
if (!db.sessHashed) { const o = {}, r = {}; for (const [t, n] of Object.entries(db.sessions || {})) o[tokH(t)] = n; for (const [t, x] of Object.entries(db.resets || {})) r[tokH(t)] = x; db.sessions = o; if (db.resets) db.resets = r; db.sessHashed = true; }
db.sessAt ||= {};
const sessGet = t => { if (typeof t !== 'string' || t.length < 20 || t.length > 100) return null; const h = tokH(t); return Object.hasOwn(db.sessions, h) ? db.sessions[h] : null; };
// Oturum bilgisi (Ayarlar > Cihazlar): token her girişte yenilense de cihazın kimliği (id) aynı kalır
db.sessMeta ||= {};
function sessNew(name, meta) { const t = crypto.randomBytes(24).toString('hex'), h = tokH(t); db.sessions[h] = name; db.sessAt[h] = Date.now(); if (meta) db.sessMeta[h] = meta; return t; }
function sessDel(t) { if (typeof t !== 'string') return; const h = tokH(t); delete db.sessions[h]; delete db.sessAt[h]; delete db.sessMeta[h]; }
function sessDelH(h) { if (typeof h !== 'string') return; delete db.sessions[h]; delete db.sessAt[h]; delete db.sessMeta[h]; }
function sessDelUser(name) { for (const [h, n] of Object.entries(db.sessions)) if (n === name) { delete db.sessions[h]; delete db.sessAt[h]; delete db.sessMeta[h]; } }
// Kullanıcının oturumlarını kapat. keep: bu cihaz kimliği açık kalsın (diğerlerinden çıkış). only: sadece bu cihaz kimliği
function sessKillUser(name, { keep, only } = {}) {
  let n = 0;
  for (const [h, u] of Object.entries(db.sessions)) { if (u !== name) continue; const id = db.sessMeta[h]?.id || 'eski'; if ((keep && id === keep) || (only && id !== only)) continue; delete db.sessions[h]; delete db.sessAt[h]; delete db.sessMeta[h]; n++; }
  for (const sid of io.sockets.adapter.rooms.get('user:' + name) || []) { const so = io.sockets.sockets.get(sid); if (!so) continue; const id = so.data.sid; if ((keep && id === keep) || (only && id !== only)) continue; so.emit('forceLogout', 'Bu cihazdaki oturum kapatıldı.'); so.disconnect(true); n++; }
  return n;
}
const uaLabel = ua => { ua = String(ua || '');
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  if (/KankaApp|; wv\)/.test(ua)) return { t: 'Kanka uygulaması' + (os ? ' · ' + os : ''), k: 'phone' };
  if (/Electron\//.test(ua)) return { t: 'Kanka masaüstü' + (os ? ' · ' + os : ''), k: 'screen' };
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /YaBrowser/.test(ua) ? 'Yandex' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Tarayıcı';
  return { t: br + (os ? ' · ' + os : ''), k: /Mobi|iPhone|Android/.test(ua) ? 'phone' : 'screen' };
};
// IP'nin tamamı gösterilmez/saklanmaz: ilk iki bölüm yeter (operatör / bölge fikri verir)
const maskIp = ip => { ip = String(ip || ''); if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.split('.').slice(0, 2).join('.') + '.x.x'; if (ip.includes(':')) return ip.split(':').slice(0, 2).join(':') + ':…'; return ''; };
setInterval(() => { const now = Date.now(); let n = 0; for (const h of Object.keys(db.sessions)) { const at = db.sessAt[h] ||= now; if (now - at > SESS_TTL) { delete db.sessions[h]; delete db.sessAt[h]; delete db.sessMeta[h]; n++; } } for (const h of Object.keys(db.sessAt)) if (!db.sessions[h]) delete db.sessAt[h]; for (const h of Object.keys(db.sessMeta)) if (!db.sessions[h]) delete db.sessMeta[h]; if (n) save(); }, 3600e3);
db.servers ||= [];
if (!db.servers.find(x => x.id === 's1')) {
  db.servers.unshift({ id: 's1', name: 'Kanka HQ', icon: 'K', channels: [{ id: 'c1', name: 'genel' }, { id: 'c2', name: 'duyurular' }, { id: 'c3', name: 'oyun' }] });
}
for (const s of db.servers) {
  s.members ||= [];
  s.invite ||= newInviteCode();
  s.public = s.id === 's1' || (!s.owner && !s.members.length); // hesaplardan önce açılan sunucular herkese açık kalsın
  s.roles ||= {}; s.customRoles ||= []; s.memberRoles ||= {}; s.bans ||= {}; s.timeouts ||= {};
  for (const c of s.channels) c.type ||= 'text';
  if (s.id === 's1' && !s.channels.some(c => c.type === 'voice')) s.channels.push({ id: 'v1', name: 'Sohbet', type: 'voice' });
  // Resmi sunucunun afişi ve simgesi (bir kez uygulanır; yönetici sonra değiştirebilir)
  if (s.id === 's1' && !s.tagV1) { s.tag ||= { t: 'KHQ', i: '🦝', c: '#c8ff00', on: true, at: 0, by: null }; s.tagV1 = true; } // sunucu etiketi testi
  if (s.id === 's1' && !s.tagFix1) { if (s.tag) s.tag.on = true; s.tagFix1 = true; } // yanlışlıkla kapatılan test etiketini bir kez geri aç
  if (s.id === 's1' && !s.brandV1) { s.banner ||= '/marka/hq-afis.png'; s.iconImg ||= '/marka/hq-simge.png'; s.brandV1 = true; }
  if (s.id === 's1' && !s.brandV2) { if (s.banner === '/marka/hq-afis.png') s.banner = '/marka/hq-afis.gif'; if (s.iconImg === '/marka/hq-simge.png') s.iconImg = '/marka/hq-simge.gif'; s.brandV2 = true; } // hareketli sürüm
}

function ensureOwners() {
  const first = Object.values(db.users).filter(u => u.name !== 'Claude').sort((a, b) => a.createdAt - b.createdAt)[0];
  for (const s of db.servers) if (!s.owner && first) s.owner = first.name;
}
ensureOwners();
for (const u of Object.values(db.users)) delete u.manual; // elle etkinlik kaldırıldı


// ---------- Satır deposu (SQLite): üyeler, sunucular, oturumlar, dosyalar, gruplar… ----------
// Eskiden her kayıtta bütün veri JSON'a çevrilip data.json'a yazılıyordu: 10 bin üyede 100+ MB, her kayıtta yarım saniyeden fazla donma.
// Şimdi değişen her şey Proxy ile takip edilir; kayıtta sadece değişen satırlar mesajlar.db'ye yazılır (milisaniyeler).
// data.json yine her zaman eksiksiz bir kopyadır: 10 dakikada bir parça parça (sunucuyu dondurmadan) ve kapanırken baştan yazılır.
// Açılışta data.json okunur, üstüne ondan sonra değişen satırlar SQLite'tan uygulanır (yukarıdaki mesaj deposu bloğu).
// Takipten kaçan bir değişiklik olsa bile (Proxy'siz bir yoldan yazılan nesne) 10 dakikalık tam görüntü onu yakalar ve SQLite'a da yazar.
// Kapatmak için: KANKA_SQLITE=0 (her kayıtta tam data.json, eski yöntem).
const SNAP_EVERY = +process.env.KANKA_SNAP_MS || 10 * 60e3;
const pubDirty = new Set(); // kaydı değişen kullanıcılar: herkese açık profil listesi (usersPatch) sadece bunlar için yeniden hesaplanır
const rows = { on: false, dirty: new Map(), del: new Map(), cache: new Map(), restDirty: false, orderDirty: false, restJson: null, orderJson: null, snapAt: 0, snapBusy: null, caught: 0, lastSnapMs: 0, lastSnapMB: 0 };
let dbRaw = db;
const PRX = new WeakMap(), RAW = new WeakMap(); // nesne -> proxy · proxy -> nesne
const isPlain = v => v !== null && typeof v === 'object' && (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const unwrap = v => (v !== null && typeof v === 'object' && RAW.get(v)) || v;
// Satır deposu açıkken diziden okunan nesne bir Proxy'dir; yeni oluşturulan (ham) nesneyle === karşılaştırması tutmaz.
// Nesne kimliğiyle karşılaştırırken her zaman bunları kullan (aksi halde ör. oda listeden çıkmadan tekrar eklenip çift görünüyordu).
const sameObj = (a, b) => unwrap(a) === unwrap(b);
const idxOf = (arr, o) => arr.findIndex(x => sameObj(x, o));
const rowCache = t => { let c = rows.cache.get(t); if (!c) rows.cache.set(t, c = new Map()); return c; };
let srvMut = 0; // sunucu satırlarında (Proxy üzerinden) her değişiklikte artar: üyelik önbelleği bununla tazelenir
function rowMark(t, k) {
  if (t === 'servers') srvMut++;
  if (t === '_rest') { rows.restDirty = true; return; }
  if (t === 'users') pubDirty.add(k);
  let st = rows.dirty.get(t); if (!st) rows.dirty.set(t, st = new Set()); st.add(k);
  rows.del.get(t)?.delete(k);
}
function rowGone(t, k) { if (t === 'users') pubDirty.add(k); let st = rows.del.get(t); if (!st) rows.del.set(t, st = new Set()); st.add(k); rows.dirty.get(t)?.delete(k); }
// İç içe nesneler: içlerinde bir şey değişince ait oldukları satır "değişti" olarak işaretlenir
// Dizide includes/indexOf: aranan şey metin/sayıysa ham dizide yerel hızda (ör. 5 bin üyeli sunucuda members.includes(ad)
// her elemanda Proxy tuzağına düşüyordu). Nesne aranıyorsa eski yol: elemanlar Proxy olarak karşılaştırılır (kimlik tutsun).
const isObjV = v => v !== null && (typeof v === 'object' || typeof v === 'function');
const arrIncludes = function (v, from) { return Array.prototype.includes.call(isObjV(v) ? this : RAW.get(this) || this, v, from); };
const arrIndexOf = function (v, from) { return Array.prototype.indexOf.call(isObjV(v) ? this : RAW.get(this) || this, v, from); };
function deep(obj, t, k) {
  if (RAW.has(obj)) return obj;
  let p = PRX.get(obj); if (p) return p;
  const arr = Array.isArray(obj);
  p = new Proxy(obj, {
    get(o, key, r) { if (arr && (key === 'includes' || key === 'indexOf')) return key === 'includes' ? arrIncludes : arrIndexOf; const v = Reflect.get(o, key, r); return isPlain(v) ? deep(v, t, k) : v; },
    set(o, key, v) { o[key] = unwrap(v); rowMark(t, k); return true; },
    deleteProperty(o, key) { delete o[key]; rowMark(t, k); return true; },
    defineProperty(o, key, d) { const ok = Reflect.defineProperty(o, key, 'value' in d ? { ...d, value: unwrap(d.value) } : d); rowMark(t, k); return ok; },
  });
  PRX.set(obj, p); RAW.set(p, obj); return p;
}
function dictProxy(obj, t) {
  const p = new Proxy(obj, {
    get(o, key, r) { const v = Reflect.get(o, key, r); return typeof key === 'string' && isPlain(v) ? deep(v, t, key) : v; },
    set(o, key, v) { o[key] = unwrap(v); if (typeof key === 'string') rowMark(t, key); return true; },
    deleteProperty(o, key) { const had = Object.hasOwn(o, key); delete o[key]; if (had && typeof key === 'string') rowGone(t, key); return true; },
    defineProperty(o, key, d) { const ok = Reflect.defineProperty(o, key, 'value' in d ? { ...d, value: unwrap(d.value) } : d); if (typeof key === 'string') rowMark(t, key); return ok; },
  });
  RAW.set(p, obj); return p;
}
function serversProxy(arr) {
  const p = new Proxy(arr, {
    get(o, key, r) { const v = Reflect.get(o, key, r); return isPlain(v) && typeof v.id === 'string' ? deep(v, 'servers', v.id) : v; },
    set(o, key, v) { const x = unwrap(v); o[key] = x; rows.orderDirty = true; if (x && typeof x === 'object' && typeof x.id === 'string') rowMark('servers', x.id); return true; },
    deleteProperty(o, key) { delete o[key]; rows.orderDirty = true; return true; },
  });
  RAW.set(p, arr); return p;
}
// Sunucu ve oda arama: ham diziler üzerinde dizinli (satır deposu açıkken db.servers üzerinden her okuma bir Proxy tuzağından geçer;
// 1.500 sunucu / 15 bin odada tek bir findChannel ~10 ms sürüyordu, ses durumu her yayında bunu kişi başına çağırıyordu).
// Dizin kendini doğrular (kayıt yerinde mi, kimlik aynı mı); tutmazsa ham diziyi baştan tarar. Dönen nesneler yine takipli Proxy'dir.
const rawServers = () => unwrap(dbRaw.servers) || [];
// Bütün hesaplarda koşula uyanlar: koşul ham kayıtta denenir (10 bin hesapta Proxy üzerinden taramak her seferinde ~15 ms),
// eşleşenler takipli (Proxy) döner: üzerlerinde yapılan değişiklik kaydedilir. Koşul içinde değişiklik yapma.
const usersWhere = pred => { const R = unwrap(dbRaw.users) || {}, out = []; for (const k in R) { const u = R[k]; if (u && pred(u)) out.push(db.users[k]); } return out; };
const srvWrap = (s, x) => rows.on && x && typeof x === 'object' ? deep(x, 'servers', s.id) : x;
const srvIx = { arr: null, map: new Map() }, chIx = { arr: null, map: new Map() };
function srvById(id) {
  if (typeof id !== 'string') return undefined;
  const arr = rawServers(); if (srvIx.arr !== arr) { srvIx.arr = arr; srvIx.map.clear(); }
  let h = srvIx.map.get(id);
  if (!h || arr[h.i] !== h.s || h.s?.id !== id) {
    h = null; for (let i = 0; i < arr.length; i++) if (arr[i]?.id === id) { h = { i, s: arr[i] }; break; }
    if (!h) { srvIx.map.delete(id); return undefined; }
    if (srvIx.map.size > 50000) srvIx.map.clear(); srvIx.map.set(id, h);
  }
  return srvWrap(h.s, h.s);
}
const findChannel = chId => {
  if (typeof chId !== 'string' || !chId || chId.length > 200) return null;
  const arr = rawServers(); if (chIx.arr !== arr) { chIx.arr = arr; chIx.map.clear(); }
  let h = chIx.map.get(chId);
  if (!h || arr[h.i] !== h.s || h.c?.id !== chId || !unwrap(h.s.channels)?.includes(h.c)) {
    h = null;
    for (let i = 0; i < arr.length && !h; i++) { const s = arr[i], cs = unwrap(s?.channels); if (!Array.isArray(cs)) continue; for (const c of cs) if (c?.id === chId) { h = { i, s, c }; break; } }
    if (!h) { chIx.map.delete(chId); return null; }
    if (chIx.map.size > 200000) chIx.map.clear(); chIx.map.set(chId, h);
  }
  return { s: srvWrap(h.s, h.s), c: srvWrap(h.s, h.c) };
};
// Üyelik: büyük sunucuda (binlerce üye) Proxy'li dizide includes her elemanda tuzağa düşer; ham dizide yerel hızda
// Büyük sunucuda Set ile (her mesajda üyeler tek tek kontrol ediliyordu: 5 bin üye × 5 bin = mesaj başına 25 milyon karşılaştırma).
// Set, sunucularda bir şey değişince (srvMut) ya da dizi boyu değişince yeniden kurulur; satır deposu kapalıyken düz arama.
const memSets = new WeakMap();
const isMember = (s, n) => { if (!s) return false; const a = unwrap(s.members); if (!Array.isArray(a)) return false; if (!rows.on || a.length < 64) return a.includes(n);
  let c = memSets.get(a); if (!c || c.m !== srvMut || c.len !== a.length) memSets.set(a, c = { m: srvMut, len: a.length, set: new Set(a) }); return c.set.has(n); };
const restKeys = () => Object.keys(dbRaw).filter(k => !ROW_SKIP.has(k));
const restObj = () => { const o = {}; for (const k of restKeys()) o[k] = dbRaw[k]; return o; };
function installRows() {
  dbRaw = db;
  for (const t of ROW_DICTS) if (dbRaw[t] && typeof dbRaw[t] === 'object' && !Array.isArray(dbRaw[t])) dbRaw[t] = dictProxy(unwrap(dbRaw[t]), t);
  dbRaw.servers = serversProxy(unwrap(dbRaw.servers || []).map(unwrap));
  db = new Proxy(dbRaw, {
    get(o, key, r) { const v = Reflect.get(o, key, r); return typeof key === 'string' && !ROW_SKIP.has(key) && isPlain(v) ? deep(v, '_rest', '') : v; },
    set(o, key, v) {
      const x = unwrap(v);
      if (key === 'servers') { o.servers = serversProxy((Array.isArray(x) ? x : []).map(unwrap)); rows.orderDirty = true; for (const sv of o.servers) if (sv?.id) rowMark('servers', sv.id); return true; }
      if (ROW_DICTS.includes(key)) {
        const plainObj = x && typeof x === 'object' ? x : {};
        const old = o[key] ? Object.keys(o[key]) : [];
        o[key] = dictProxy(plainObj, key);
        for (const k of old) if (!Object.hasOwn(plainObj, k)) rowGone(key, k);
        for (const k of Object.keys(plainObj)) rowMark(key, k);
        return true;
      }
      if (key === 'messages') { o[key] = v; return true; }
      o[key] = x; rows.restDirty = true; return true;
    },
    deleteProperty(o, key) { delete o[key]; if (ROW_DICTS.includes(key)) rowCache(key).forEach((_, k) => rowGone(key, k)); else rows.restDirty = true; return true; },
  });
  rows.on = true; rows.snapAt = Date.now();
}
// Bekleyen değişen satırları SQLite'a yaz (tek işlem). Döndürür: yazılan satır sayısı
function rowsPersist() {
  if (!rows.on || !msgDb) return 0;
  if (!rows.dirty.size && !rows.del.size && !rows.restDirty && !rows.orderDirty) return 0;
  const now = Date.now(), Q = msgQ; let n = 0;
  if (process.env.KANKA_TEST_DUMP === '1') { const tot = [...rows.dirty.values()].reduce((p, x) => p + x.size, 0); if (tot > 300) console.log('çok satır:', [...rows.dirty].map(([t, x]) => t + '=' + x.size).join(' '), new Error().stack.split('\n').slice(2, 4).join(' | ')); }
  let byId = null; const srv = id => (byId ||= new Map(unwrap(dbRaw.servers).map(x => [x.id, x]))).get(id);
  msgDb.exec('BEGIN');
  try {
    for (const [t, st] of rows.dirty) {
      const c = rowCache(t), src = t === 'servers' ? null : unwrap(dbRaw[t]);
      for (const k of st) {
        const v = t === 'servers' ? srv(k) : src?.[k];
        if (v === undefined) { if (c.has(k) || t !== 'servers') { Q.rowDel.run(t, k); Q.rowTomb.run(t, k, now); c.delete(k); } continue; }
        const j = JSON.stringify(v); if (j === undefined || c.get(k) === j) continue;
        Q.rowUp.run(t, k, j, now); Q.rowUnTomb.run(t, k); c.set(k, j); n++;
      }
      st.clear();
    }
    for (const [t, st] of rows.del) { for (const k of st) { Q.rowDel.run(t, k); Q.rowTomb.run(t, k, now); rowCache(t).delete(k); n++; } st.clear(); }
    if (rows.orderDirty) {
      rows.orderDirty = false;
      const ids = unwrap(dbRaw.servers).filter(x => x && typeof x.id === 'string').map(x => x.id), oj = JSON.stringify(ids);
      if (oj !== rows.orderJson) {
        rows.orderJson = oj; Q.rowUp.run('_', 'servers.order', oj, now); n++;
        const live = new Set(ids), c = rowCache('servers');
        for (const id of ids) if (!c.has(id)) { const j = JSON.stringify(srv(id)); Q.rowUp.run('servers', id, j, now); Q.rowUnTomb.run('servers', id); c.set(id, j); n++; }
        for (const id of [...c.keys()]) if (!live.has(id)) { Q.rowDel.run('servers', id); Q.rowTomb.run('servers', id, now); c.delete(id); n++; }
      }
    }
    if (rows.restDirty) { rows.restDirty = false; const j = JSON.stringify(restObj()); if (j !== rows.restJson) { rows.restJson = j; Q.rowUp.run('_', 'rest', j, now); n++; } }
    msgDb.exec('COMMIT');
  } catch (e) { try { msgDb.exec('ROLLBACK'); } catch {} throw e; }
  return n;
}
// data.json tam görüntüsü. Her satır taze olarak JSON'a çevrilir ve önbellekle karşılaştırılır: takipten kaçan bir değişiklik varsa
// SQLite'a da yazılır (güvenlik ağı). Eşzamansız sürüm ~8 ms'lik parçalarla çalışır, arada sunucu diğer işlere bakar.
function* snapPieces(snapAt, stamp, caught) {
  const rest = restObj();
  const head = JSON.stringify({ ...rest, msgSnapAt: snapAt, msgWrittenAt: stamp });
  yield head.slice(0, -1) + (head.length > 2 ? ',' : '');
  for (const t of ROW_DICTS) {
    const src = unwrap(dbRaw[t]); if (!src || typeof src !== 'object') continue;
    const c = rowCache(t); let first = true;
    yield JSON.stringify(t) + ':{';
    for (const k of Object.keys(src)) {
      const j = JSON.stringify(src[k]); if (j === undefined) continue;
      if (c.has(k) && c.get(k) !== j) { caught.n++; caught.keys.push(t + '/' + k); caught.rows.push([t, k, j]); }
      c.set(k, j);
      yield (first ? '' : ',') + JSON.stringify(k) + ':' + j; first = false;
    }
    yield '},';
  }
  { const c = rowCache('servers'); let first = true; yield '"servers":[';
    for (const sv of unwrap(dbRaw.servers)) { const j = JSON.stringify(sv); if (j === undefined) continue;
      if (sv && typeof sv.id === 'string') { if (c.has(sv.id) && c.get(sv.id) !== j) { caught.n++; caught.keys.push('servers/' + sv.id); caught.rows.push(['servers', sv.id, j]); } c.set(sv.id, j); }
      yield (first ? '' : ',') + j; first = false; }
    yield '],'; }
  { let first = true; yield '"messages":{';
    for (const ch of Object.keys(msgRaw)) { const j = JSON.stringify(msgRaw[ch]); if (j === undefined) continue; yield (first ? '' : ',') + JSON.stringify(ch) + ':' + j; first = false; }
    yield '}}'; }
}
// Tam görüntü sırasında takipten kaçmış bulunan satırlar: SQLite günlüğüne de yaz (tek işlem)
function caughtSave(caught) {
  if (!msgDb || !caught.rows.length) return;
  const now = Date.now();
  msgDb.exec('BEGIN');
  try { for (const [t, k, j] of caught.rows) { msgQ.rowUp.run(t, k, j, now); msgQ.rowUnTomb.run(t, k); } msgDb.exec('COMMIT'); }
  catch (e) { try { msgDb.exec('ROLLBACK'); } catch {} console.error('yakalanan satırlar yazılamadı:', e.message); }
}
async function snapshotAsync() {
  if (!rows.on) return;
  if (rows.snapBusy) return rows.snapBusy;
  rows.snapBusy = (async () => {
    const t0 = performance.now(); let work = 0;
    try {
      try { msgPersist(); } catch (e) { console.error('mesajlar.db yazılamadı:', e.message); }
      rowsPersist();
      const snapAt = Date.now(); lastStamp = Math.max(Date.now(), lastStamp + 1); const stamp = lastStamp, gen = syncGen;
      const caught = { n: 0, keys: [], rows: [] };
      const fh = await fs.promises.open(TMP_ASYNC, 'w'); let size = 0;
      try {
        let buf = [], bl = 0, slice = performance.now();
        for (const piece of snapPieces(snapAt, stamp, caught)) {
          buf.push(piece); bl += piece.length;
          if (bl > 4 << 20) { const b = buf.join(''); buf = []; bl = 0; size += b.length; await fh.write(b); }
          if (performance.now() - slice > 8) { work += performance.now() - slice; await new Promise(r => setImmediate(r)); slice = performance.now(); if (gen !== syncGen) throw new Error('vazgeçildi'); }
        }
        work += performance.now() - slice;
        caughtSave(caught);
        const b = buf.join(''); size += b.length; await fh.write(b); await fh.sync();
      } finally { await fh.close(); }
      if (gen !== syncGen) return; // bu arada senkron bir tam yazım oldu
      try { await fs.promises.copyFile(DATA_FILE, BAK_FILE); } catch {}
      for (let tries = 0; ; tries++) { try { await fs.promises.rename(TMP_ASYNC, DATA_FILE); break; } catch (e) { if (tries >= 5) throw e; await new Promise(r => setTimeout(r, 40)); } }
      msgSnapAt = snapAt; msgMarkJson(stamp); rows.snapAt = snapAt;
      if (msgDb) { msgQ.rowBase.run(String(stamp)); msgQ.rowPrune.run(snapAt); msgQ.rowTombPrune.run(snapAt); } // görüntüye giren satırlar artık gereksiz
      rows.caught += caught.n; rows.lastSnapMs = Math.round(work); rows.lastSnapMB = Math.round(size / 1e5) / 10;
      if (caught.n) console.warn(`Tam görüntü: takipten kaçan ${caught.n} değişiklik yakalandı ve kaydedildi (${caught.keys.slice(0, 5).join(', ')})`);
    } catch (e) { if (e.message !== 'vazgeçildi') console.error('Tam görüntü yazılamadı:', e.message); }
    finally { rows.snapBusy = null; }
  })();
  return rows.snapBusy;
}
// Senkron tam görüntü: kapanırken ve kurtarmadan sonra (her şey diske inmeden süreç bitmesin)
function snapshotSync() {
  try { msgPersist(); } catch (e) { console.error('mesajlar.db yazılamadı:', e.message); }
  try { rowsPersist(); } catch (e) { console.error('satırlar yazılamadı:', e.message); }
  const snapAt = Date.now(); lastStamp = Math.max(Date.now(), lastStamp + 1); const stamp = lastStamp;
  syncGen++; const caught = { n: 0, keys: [], rows: [] };
  const fd = fs.openSync(TMP_FILE, 'w');
  try {
    let buf = [], bl = 0;
    for (const piece of snapPieces(snapAt, stamp, caught)) { buf.push(piece); bl += piece.length; if (bl > 4 << 20) { fs.writeSync(fd, buf.join('')); buf = []; bl = 0; } }
    fs.writeSync(fd, buf.join('')); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  caughtSave(caught);
  if (fs.existsSync(DATA_FILE)) { try { fs.copyFileSync(DATA_FILE, BAK_FILE); } catch {} }
  let tries = 0;
  for (;;) { try { fs.renameSync(TMP_FILE, DATA_FILE); break; } catch (e) { if (++tries > 5) throw e; const t = Date.now() + 40; while (Date.now() < t); } }
  msgSnapAt = snapAt; msgMarkJson(stamp); rows.snapAt = snapAt;
  if (msgDb) { msgQ.rowBase.run(String(stamp)); msgQ.rowPrune.run(snapAt); msgQ.rowTombPrune.run(snapAt); }
  rows.caught += caught.n;
}
if (msgDb && process.env.KANKA_SATIR !== '0') {
  installRows(); console.log('Satır deposu açık: kayıtta sadece değişenler yazılır, data.json 10 dakikada bir');
}
setInterval(() => { if (rows.on && Date.now() - rows.snapAt > SNAP_EVERY) snapshotAsync(); }, 30e3).unref();
// Sadece testte: SIGUSR2 → bellekteki her şeyi data.dump.json'a yaz (SQLite günlüğünün eksiksizliğini doğrulamak için)
if (process.env.KANKA_TEST_DUMP === '1') process.on('SIGUSR2', () => { try { fs.writeFileSync(path.join(DATA_DIR, 'data.dump.json'), JSON.stringify(db)); console.log('dump yazıldı'); } catch (e) { console.error('dump', e.message); } });
setInterval(() => { if (rows.on && (rows.dirty.size || rows.del.size || rows.restDirty || rows.orderDirty)) save(); }, 20e3).unref(); // save() çağrılmayan bir değişiklik de en geç 20 sn'de yazılsın

// ---------- Günlük yedek: sıkıştırılmış kopya, son 14 gün saklanır ----------
let lastBackup = null, backupBusy = null;
// Yedek akışla sıkıştırılır: büyük veride sunucuyu dondurmaz. Satır deposu açıksa önce taze bir tam görüntü yazılır.
function backup(force) {
  if (backupBusy) return backupBusy;
  backupBusy = (async () => {
    try {
      if (!fs.existsSync(DATA_FILE)) return null;
      fs.mkdirSync(BACKUPS, { recursive: true });
      const name = `data-${new Date().toISOString().slice(0, 10)}.json.gz`, f = path.join(BACKUPS, name);
      if (force || !fs.existsSync(f)) {
        if (rows.on) await snapshotAsync();
        else { if (saveTimer || dbDirty || dbWriting || msgDb) { writeDbNow(); dbDirty = false; } readDbFile(DATA_FILE); } // bozuk veriyi yedeğe koyma
        await require('stream/promises').pipeline(fs.createReadStream(DATA_FILE), zlib.createGzip({ level: 6 }), fs.createWriteStream(f + '.tmp'));
        await fs.promises.rename(f + '.tmp', f);
        console.log('Yedek alındı:', name, Math.round(fs.statSync(f).size / 1024) + ' KB');
        if (!force) mailBackup(f, name).catch(() => {});
      }
      const all = fs.readdirSync(BACKUPS).filter(n => BACKUP_RE.test(n)).sort();
      for (const old of all.slice(0, Math.max(0, all.length - 14))) fs.unlinkSync(path.join(BACKUPS, old));
      lastBackup = { name, at: Date.now() };
      return name;
    } catch (e) { console.error('Yedek alınamadı', e.message); return null; }
    finally { backupBusy = null; }
  })();
  return backupBusy;
}
// Her gün yedeğin bir kopyası yöneticinin e-postasına gider (e-posta çalışıyorsa).
// E-posta sağlayıcıları ~25 MB sınırı koyar ve ek base64 ile %33 büyür: 18 MB'tan büyük yedek parçalara bölünüp ayrı e-postalarla gider
// (en fazla 10 parça). Parçalar birleştirilince aynı .gz dosyası olur. Gönderilemezse nedeni yönetim panelinde görünür.
const MAIL_PART = 18 * 1024 * 1024, MAIL_MAX_PARTS = 10;
async function mailBackup(f, name) {
  if (db.backupCfg?.mail === false || !mailCfg?.ok) return false;
  const size = fs.statSync(f).size, owner = srvById('s1')?.owner, to = db.users[owner]?.email || mailCfg.user;
  const day = name.slice(5, 15), parts = Math.max(1, Math.ceil(size / MAIL_PART)), log = r => { db.backupLog = { ...(db.backupLog || {}), mail: { at: Date.now(), to, ...r } }; save(); return r.ok; };
  if (parts > MAIL_MAX_PARTS) return log({ ok: false, note: `yedek çok büyük (${Math.round(size / 1048576)} MB): e-postayla gönderilmedi, Yönetim paneli › Yedekler'den indir` });
  if (parts === 1) {
    const ok = await sendMail(to, `Kanka yedeği · ${day}`, mailHtml('Günlük yedek', `Kanka Chat'in ${day} tarihli veritabanı yedeği ekte (${Math.round(size / 1024)} KB). Sunucuya bir şey olursa bu dosyadan geri yüklenebilir. Bu e-postayı silme.`, null, null, null), [{ filename: 'kanka-' + name, path: f }]);
    return log({ ok });
  }
  let sent = 0;
  const fh = await fs.promises.open(f, 'r');
  try {
    for (let i = 0; i < parts; i++) {
      const len = Math.min(MAIL_PART, size - i * MAIL_PART), buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, i * MAIL_PART);
      const fn = `kanka-${name}.parca${i + 1}`;
      const how = `Yedek ${Math.round(size / 1048576)} MB olduğu için ${parts} parçaya bölündü, bu ${i + 1}. parça. Hepsini aynı klasöre indirip birleştir:<br>`
        + `<b>Windows:</b> <code>copy /b ${Array.from({ length: parts }, (_, k) => `kanka-${name}.parca${k + 1}`).join('+')} kanka-${name}</code><br>`
        + `<b>Mac/Linux:</b> <code>cat kanka-${name}.parca* &gt; kanka-${name}</code>`;
      if (await sendMail(to, `Kanka yedeği · ${day} · parça ${i + 1}/${parts}`, mailHtml('Günlük yedek', `Kanka Chat'in ${day} tarihli veritabanı yedeği. ${how}<br>Bu e-postaları silme.`, null, null, null), [{ filename: fn, content: buf }])) sent++;
    }
  } finally { await fh.close(); }
  return log({ ok: sent === parts, parts, sent, ...(sent === parts ? {} : { note: `${parts} parçadan ${sent} tanesi gönderilebildi` }) });
}
const backupList = () => fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).filter(n => BACKUP_RE.test(n)).sort().reverse().map(n => ({ name: n, size: fs.statSync(path.join(BACKUPS, n)).size, at: fs.statSync(path.join(BACKUPS, n)).mtimeMs })) : [];

// ---------- Kötüye kullanım koruması ----------
const limits = new Map();
// key için pencere içinde en fazla max deneme; aşılırsa kalan bekleme süresini (sn) döndürür
// Mesaj seli: hız sınırına 1 dakikada 3 kez takılan geçici olarak yazamaz (5 dk → 15 dk → 1 saat, 24 saatte sıfırlanır).
// Ceza sadece selin olduğu yerde geçerli: o sunucu ya da o DM/grup. Başka sunucular ve DM'ler etkilenmez.
// Sunucunun sahibi ve yönetim ekibi kendi sunucusunda ceza almaz, sadece "biraz yavaşla" uyarısı görür.
// Yetkililer sunucudaki "susturmayı kaldır" ile üyenin bu cezasını da kaldırabilir.
const floodPen = new Map(); // isim|yer -> { until, lvl, at, strikes: [] }
const floodScope = chId => { const sv = serverOf(chId); return sv ? 's:' + sv.id : 'c:' + chId; };
function msgFlood(me, chId) {
  const now = Date.now(), sc = chId ? floodScope(chId) : 'genel', key = me + '|' + sc, sv = chId ? serverOf(chId) : null;
  const p = floodPen.get(key) || { until: 0, lvl: 0, at: 0, strikes: [] };
  if (p.until > now) return `Burada çok fazla mesaj attığın için ${Math.ceil((p.until - now) / 60e3)} dakika yazamazsın. Diğer sunucular ve DM'ler etkilenmez`;
  if (sv && timedOut(sv, me)) return `Bu sunucuda susturuldun (${Math.ceil(((sv.timeouts?.[me] || now) - now) / 60e3)} dk). Diğer sunucular ve DM'ler etkilenmez`; // susturulmuşken yeni ceza/yayın üretmesin (her 3 mesajda bütün üyelere liste gidiyordu)
  const over = limited('msg|' + key, 8, 5000), all = limited('msgall|' + me, 20, 5000); // tüm yerler toplamı: bot gibi her yere birden basmayı keser
  if (!over && !all) return null;
  if (sv && isStaff(sv, me)) return 'Çok hızlı yazıyorsun, biraz yavaşla 🙂';
  p.strikes = p.strikes.filter(t => now - t < 60e3); p.strikes.push(now);
  if (p.strikes.length >= 3) {
    if (now - p.at > 864e5) p.lvl = 0;
    const dk = [5, 15, 60][Math.min(p.lvl, 2)]; p.lvl++; p.at = now; p.until = now + dk * 60e3; p.strikes = [];
    secLog('mesaj-seli', me, `hız sınırını zorladı (${sv ? sv.name : 'DM'}), ${dk} dk yazma cezası`);
    if (sv) { // sunucuda normal susturma olarak: yetkililer üye listesinde görür, "susturmayı kaldır" ile açar
      sv.timeouts ||= {}; sv.timeouts[me] = Math.max(sv.timeouts[me] || 0, p.until); p.until = 0; floodPen.set(key, p);
      audit(sv, BOT_NAME, 'Mesaj seli: susturdu', `${me} · ${dk} dk`); save(); pushServersSoon(membersOf(sv));
      return `Çok hızlı ve çok fazla mesaj attın, bu sunucuda ${dk} dakika susturuldun. Diğer sunucular ve DM'ler etkilenmez`;
    }
    floodPen.set(key, p);
    return `Çok hızlı ve çok fazla mesaj attın, burada ${dk} dakika yazamazsın. Diğer sunucular ve DM'ler etkilenmez`;
  }
  floodPen.set(key, p); return 'Çok hızlı yazıyorsun, biraz yavaşla 🙂';
}
const floodClear = (s, n) => floodPen.delete(n + '|s:' + s.id);
setInterval(() => { const now = Date.now(); for (const [k, v] of floodPen) if (v.until < now && now - v.at > 864e5 && !v.strikes.some(t => now - t < 60e3)) floodPen.delete(k); }, 600e3);
function limited(key, max, windowMs) {
  const now = Date.now(), arr = (limits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { limits.set(key, arr); return Math.ceil((windowMs - (now - arr[0])) / 1000); }
  arr.push(now); limits.set(key, arr); return 0;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of limits) if (!v.length || now - v[v.length - 1] > 3600e3) limits.delete(k); }, 600e3);

// ---------- TURN: farklı ağlardaki kişiler sesli odada birbirini duysun ----------
const TURN_FILE = path.join(DATA_DIR, 'turn.json');
let turnInfo = null, turnStats = () => null;
// Röle portları: her sesli bağlantı (iki kişi arası ya da bot → dinleyici) TURN'de bir port tutar. Odada N kişi varsa N×(N-1) bağlantı olur;
// eskiden 201 port (50000-50200) vardı ve 15 kişilik bir oda tek başına doldurabiliyordu → yeni gelen 508 alıyordu. Şimdi 1000 port.
const TURN_MIN = +process.env.TURN_MIN_PORT || 50000, TURN_MAX = +process.env.TURN_MAX_PORT || 50999;
const turnLog = { fails: [], peak: 0, lastWarn: 0 };
async function startTurn(attempt = 1) {
  if (process.env.TURN === 'off' || (process.platform !== 'win32' && process.env.TURN !== 'on')) return;
  try {
    const Turn = require('node-turn');
    let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(TURN_FILE, 'utf8')); } catch {}
    if (!cfg.pass) { cfg = { user: 'kanka', pass: crypto.randomBytes(16).toString('hex') }; fs.writeFileSync(TURN_FILE, JSON.stringify(cfg)); }
    let ip = process.env.PUBLIC_IP;
    // Genel IP: bulunamazsa (açılışta internet geç gelebilir) son bilinen IP kullanılır
    if (!ip) { try { const r = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(8000) }); ip = (await r.text()).trim(); } catch (e) { if (!cfg.ip) throw e; ip = cfg.ip; console.log('TURN: genel IP alınamadı, son bilinen kullanılıyor'); } }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip) && cfg.ip !== ip) { cfg.ip = ip; try { fs.writeFileSync(TURN_FILE, JSON.stringify(cfg)); } catch {} }
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error('Genel IP bulunamadı');
    if (process.platform === 'win32') { // güvenlik duvarında TURN portlarını aç (bir kez)
      const { execFileSync } = require('child_process');
      try { execFileSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=Kanka Chat TURN'], { stdio: 'ignore' }); }
      catch { try { execFileSync('netsh', ['advfirewall', 'firewall', 'add', 'rule', 'name=Kanka Chat TURN', 'dir=in', 'action=allow', 'protocol=UDP', 'localport=3478,50000-50200'], { stdio: 'ignore' }); } catch {} }
      const rn = `name=Kanka Chat TURN ${TURN_MIN}-${TURN_MAX}`; // genişletilmiş röle aralığı (ayrı kural, eskisi de kalır)
      try { execFileSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', rn], { stdio: 'ignore' }); }
      catch { try { execFileSync('netsh', ['advfirewall', 'firewall', 'add', 'rule', rn, 'dir=in', 'action=allow', 'protocol=UDP', `localport=${TURN_MIN}-${TURN_MAX}`], { stdio: 'ignore' }); console.log('TURN: güvenlik duvarında', TURN_MIN + '-' + TURN_MAX, 'açıldı'); } catch (e) { console.error('TURN güvenlik duvarı kuralı eklenemedi:', e.message); } }
    }
    const server = new Turn({ authMech: 'long-term', credentials: { [cfg.user]: cfg.pass }, realm: 'kanka', listeningPort: 3478, minPort: TURN_MIN, maxPort: TURN_MAX, externalIps: ip, debugLevel: process.env.TURN_DEBUG || 'OFF' });
    // node-turn 0.0.6 hatası: yenileme (Refresh) isteği tanımsız ayar adlarını (defaultLifetime, maxAllocateTimeout) okuyor,
    // süre NaN çıkıyor ve ayrılan röle 1 ms sonra siliniyor. Sonuç: TURN üzerinden giden sesli görüşme ilk yenilemede
    // (birkaç dakika sonra) kopuyordu. Günlükteki "TimeoutNaNWarning" bundandı.
    server.defaultLifetime = server.defaultAllocatetLifetime || 600;
    server.maxAllocateTimeout = server.maxAllocateLifetime || 3600;
    try { // Allocate tekrarında da süre verilmeden çağrılıyor: mevcut süreyi kullan
      const Alloc = require('node-turn/lib/allocation'), upd = Alloc.prototype.update;
      if (!upd.kankaFix) { Alloc.prototype.update = function (l) { return upd.call(this, l === 0 ? 0 : Number.isFinite(+l) && +l > 0 ? +l : this.lifetime); }; Alloc.prototype.update.kankaFix = true; }
    } catch (e) { console.error('TURN yaması uygulanamadı:', e.message); }
    // node-turn'ün port seçimi: rastgele port dener, doluysa aynı soketi yeniden bağlamaya çalışır (Windows'ta bu başarısız olabiliyor)
    // ve çakışmada hiç boş port denemeden 508 dönebiliyordu. Yerine: kullanımdaki portları bil, sırayla boş olanı dene, her denemede yeni soket.
    try {
      const AllocM = require('node-turn/lib/methods/allocate'), dgram = require('dgram');
      let next = TURN_MIN;
      const used = () => { const u = new Set(); for (const a of Object.values(server.allocations)) for (const sk of a?.sockets || []) { try { u.add(sk.address().port); } catch {} } return u; };
      const bindOne = (addr, port) => new Promise((ok, no) => { const sk = dgram.createSocket(String(addr).includes(':') ? 'udp6' : 'udp4');
        sk.once('listening', () => { sk.removeAllListeners('error'); ok(sk); }); sk.once('error', e => { try { sk.close(); } catch {} no(e); }); sk.bind({ address: addr, port, exclusive: true }); });
      const pick = async (addr, even) => {
        const u = used(), n = TURN_MAX - TURN_MIN + 1;
        for (let i = 0; i < n; i++) {
          const port = TURN_MIN + ((next - TURN_MIN + i) % n); if (u.has(port) || (even && port % 2)) continue;
          try { const sk = await bindOne(addr, port); next = port + 1 > TURN_MAX ? TURN_MIN : port + 1; return [sk]; } catch {}
        }
        const now = Date.now(); turnLog.fails.push(now); turnLog.fails = turnLog.fails.filter(t => t > now - 864e5).slice(-5000);
        if (now - turnLog.lastWarn > 600e3) { turnLog.lastWarn = now; console.error(`TURN dolu: ${Object.keys(server.allocations).length} röle açık, ${n} port; yeni bağlantılar 508 alıyor`); }
        throw new Error('no available port in range');
      };
      AllocM.prototype.allocateUdp = function (msg) { return pick(this.getRelayIp(msg), false); };
      AllocM.prototype.allocateUdpEven = function (msg) { return pick(this.getRelayIp(msg), true); }; // R bitiyle port ayırma (rezervasyon) desteklenmez, tek port verilir
    } catch (e) { console.error('TURN port ayırıcı yaması uygulanamadı:', e.message); }
    // node-turn 0.0.6 hatası: istemciden gelen ChannelData (kanal biçimli veri) hiç işlenmiyor. WebRTC, ChannelBind'dan sonra
    // sesi bu biçimle göndermeye geçiyor; sunucu paketi tanımayıp attığı için TURN üzerinden giden ses birkaç saniye ile birkaç dakika
    // arasında kesiliyordu ("telefonda seste 5 dakika sonra ses kesiliyor": mobil veride bağlantı hep TURN üzerinden).
    // Çözüm: ChannelData'yı (ilk iki bit 01) yakala, kanala bağlı karşı tarafa röle soketinden gönder.
    try {
      const Msg = require('node-turn/lib/message'), ChanMsg = require('node-turn/lib/channelMessage'), rd = Msg.prototype.read;
      if (!rd.kankaFix) {
        Msg.prototype.read = function (buf) {
          if (Buffer.isBuffer(buf) && buf.length >= 4 && (buf[0] & 0xC0) === 0x40) {
            try {
              const cm = new ChanMsg();
              if (cm.read(buf)) {
                const a = this.server.allocations[this.transport.get5Tuple()], peer = a?.channelBindings?.[cm.channelNumber];
                if (peer && a.permissions[peer.address] >= Date.now() && !a.kankaFreed) a.sockets[0].send(cm.data, peer.port, peer.address, () => {});
              }
            } catch {}
            return false;
          }
          return rd.call(this, buf);
        };
        Msg.prototype.read.kankaFix = true;
      }
    } catch (e) { console.error('TURN kanal yaması uygulanamadı:', e.message); }
    // node-turn 0.0.6 hatası: ChannelBind başarı cevabına MESSAGE-INTEGRITY eklemiyor. WebRTC imzasız cevabı kabul etmeyip isteği
    // tekrar tekrar gönderiyor, sonunda zaman aşımıyla TURN bağlantısını düşürüyordu (yerel denemede ~45 sn'de "failed").
    try {
      const CB = require('node-turn/lib/methods/channelBind'), cb0 = CB.prototype.channelBind;
      if (!cb0.kankaFix) {
        CB.prototype.channelBind = function (msg, reply) {
          const res = reply.resolve, srv = this.server;
          reply.resolve = function (...a) { try { this.addAttribute('software', srv.software); this.addAttribute('message-integrity'); } catch {} return res.apply(this, a); };
          return cb0.call(this, msg, reply);
        };
        CB.prototype.channelBind.kankaFix = true;
      }
    } catch (e) { console.error('TURN kanal bağlama yaması uygulanamadı:', e.message); }
    // node-turn 0.0.6 hatası: bir röle (allocation) silindiğinde (süre doldu, istemci kapattı ya da aynı adresten yenisi geldi)
    // açtığı UDP soketini kapatmıyor. 50000-50200 arasındaki 201 port, sunucu açıldıktan sonraki 201. bağlantıda doluyor ve
    // her yeni istek 508 Insufficient Capacity alıyordu: farklı ağdaki kullanıcılar ve genel IP'si olmayan botlar sese bağlanamıyordu.
    // Çözüm: röle kaydı silinince ya da üzerine yazılınca soketini ve zamanlayıcısını kapat.
    const freeAlloc = a => { if (!a || a.kankaFreed) return; a.kankaFreed = true; clearTimeout(a.timer); for (const sk of a.sockets || []) { try { sk.removeAllListeners('message'); sk.close(); } catch {} } };
    server.allocations = new Proxy({}, {
      set(t, k, v) { const o = t[k]; if (o && o !== v) freeAlloc(o); t[k] = v; return true; },
      deleteProperty(t, k) { freeAlloc(t[k]); delete t[k]; return true; },
    });
    // Yedek süpürge: süresi dolduğu halde kalmış röle olursa (zamanlayıcı kaçarsa) kapat
    setInterval(() => { const now = Date.now(); for (const [k, a] of Object.entries(server.allocations)) if (a?.timeToExpiry && a.timeToExpiry + 60e3 < now) delete server.allocations[k]; }, 60e3).unref();
    turnStats = () => { const relays = Object.keys(server.allocations).length; turnLog.peak = Math.max(turnLog.peak, relays); return { relays, ports: TURN_MAX - TURN_MIN + 1, peak: turnLog.peak, fails24: turnLog.fails.filter(t => t > Date.now() - 864e5).length }; };
    setInterval(() => turnStats(), 30e3).unref(); // en yüksek doluluğu takip et
    server.start();
    turnInfo = { urls: [`turn:${ip}:3478?transport=udp`], username: cfg.user, credential: cfg.pass };
    console.log('TURN sunucusu çalışıyor:', ip + ':3478');
    if (attempt > 1) try { io.emit('ice', iceServers()); } catch {} // geç açıldıysa bağlı olanlara da bildir
  } catch (e) {
    console.error('TURN başlatılamadı:', e.message);
    // farklı ağlardaki kişiler birbirini duyamaz; birkaç kez yeniden dene (bilgisayar yeni açıldıysa internet geç gelebilir)
    if (attempt < 6) setTimeout(() => startTurn(attempt + 1), Math.min(300e3, 20e3 * attempt));
  }
}
startTurn();
// Kendi TURN sunucumuz STUN'u da cevaplar (bağlanma isteği kimlik istemez): çalışıyorsa IP adresleri Google'a hiç gitmez.
// Sadece TURN açılamadıysa Google STUN'a düşülür (yoksa farklı ağlardaki kişiler birbirini duyamaz).
// Ayrı ses sunucusu (coturn, use-auth-secret): Yönetim › Mobil bildirimler › Ses sunucusu. Her istemciye 2 günlük şifre üretilir
// (kullanıcı adı = bitiş zamanı, şifre = HMAC-SHA1(gizli, kullanıcı adı)); dış sunucu varsa önce o, yanında yedek olarak iç TURN.
const extIce = () => {
  let t; try { t = npCfg.turnExt; } catch { return null; }
  if (!t?.host || !t?.secret) return null;
  const username = Math.floor(Date.now() / 1000 + 2 * 86400) + ':kanka';
  const credential = crypto.createHmac('sha1', t.secret).update(username).digest('base64');
  return [{ urls: [`stun:${t.host}:3478`] }, { urls: [`turn:${t.host}:3478?transport=udp`, `turn:${t.host}:3478?transport=tcp`], username, credential }];
};
// Dış ses sunucusu (coturn) sağlıklıyken iç TURN dağıtılmaz: iç TURN bu uygulama sunucusunun içinde çalışır, Kanka her
// güncellendiğinde yeniden başlar ve üzerinden giden sesli bağlantılar (çoğu mobil veri) kopardı. Dış sunucu 2 kez üst üste
// (2 dakikada bir denenir) cevap vermezse iç TURN yine yedek olarak verilir. Durum değişince bağlı herkese yeni liste gider.
// Sadece STUN cevabı yetmez: coturn ayakta olup röle açamıyorsa (gizli anahtar uyuşmuyor, röle portları 50000-60000 kapalı)
// doğrudan bağlanamayan çiftler (ikisi de mobil veri / sıkı modem) birbirini hiç duymaz, diğerleri sorunsuz. Bu yüzden 10 dakikada bir
// gerçek röle denenir (turnRelayTest: kimlikli Allocate + izin + röle portundan geri dönen paket); olmazsa iç TURN yedek verilir.
let extOk = null, extFail = 0, extRelay = null, extRelayAt = 0;
async function extCheck() {
  let t; try { t = npCfg.turnExt; } catch { return; }
  if (!t?.host || !t?.secret) { extOk = null; extFail = 0; extRelay = null; return; }
  const was = extOk; let r = await stunPing(t.host).catch(() => ({ ok: false }));
  if (r.ok && (Date.now() - extRelayAt > 10 * 60e3 || extRelay?.ok === false)) {
    extRelayAt = Date.now(); const u = Math.floor(Date.now() / 1000 + 600) + ':kanka-denetim';
    extRelay = await turnRelayTest(t.host, u, crypto.createHmac('sha1', t.secret).update(u).digest('base64')).catch(e => ({ ok: false, error: e.message }));
    extRelay.at = Date.now(); if (!extRelay.ok) { console.error('Dış ses sunucusu röle açamıyor:', extRelay.error); r = extRelay; }
  } else if (r.ok && extRelay?.ok === false) r = extRelay;
  if (r.ok) { extFail = 0; extOk = true; } else if (++extFail >= 2) extOk = false;
  if (was !== extOk) { if (extOk === false) console.error('Dış ses sunucusu cevap vermiyor, iç TURN yedek olarak veriliyor'); try { io.emit('ice', iceServers()); } catch {} }
}
setTimeout(extCheck, 5e3).unref?.(); setInterval(extCheck, 2 * 60e3).unref?.();
const iceServers = () => {
  const e = extIce(); if (e) return turnInfo && extOk !== true ? [...e, turnInfo] : e;
  return turnInfo ? [{ urls: [turnInfo.urls[0].replace(/^turn:/, 'stun:').replace(/\?transport=udp$/, '')] }, turnInfo] : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
};
setInterval(() => { if (extIce()) try { io.emit('ice', iceServers()); } catch {} }, 12 * 3600e3).unref(); // 2 günlük şifreler eskimeden yenilensin
// Dış ses sunucusu ayakta mı: STUN bağlanma isteği gönderip cevap bekler (UDP 3478)
function stunPing(host, ms = 3000) {
  return new Promise(res => {
    const dgram = require('dgram'), sock = dgram.createSocket('udp4'), tid = crypto.randomBytes(12), t0 = Date.now();
    const done = r => { clearTimeout(tm); try { sock.close(); } catch {} res(r); };
    const tm = setTimeout(() => done({ ok: false, error: 'Cevap yok (UDP 3478 kapalı ya da coturn çalışmıyor)' }), ms);
    sock.on('error', e => done({ ok: false, error: e.message }));
    sock.on('message', m => { if (m.length >= 20 && m.readUInt16BE(0) === 0x0101 && m.subarray(8, 20).equals(tid)) done({ ok: true, ms: Date.now() - t0 }); });
    const req = Buffer.alloc(20); req.writeUInt16BE(0x0001, 0); req.writeUInt16BE(0, 2); req.writeUInt32BE(0x2112A442, 4); tid.copy(req, 8);
    sock.send(req, 3478, host, e => { if (e) done({ ok: false, error: e.message }); });
  });
}

// TURN rölesi gerçekten çalışıyor mu: kimlikli Allocate → kendi adresimize izin (CreatePermission) → ikinci soketten röle adresine
// paket → aynı paket Data göstergesiyle geri gelmeli. Sonunda röle bırakılır (Refresh, ömür 0). { ok, ms } ya da { ok:false, error, adim }
function turnRelayTest(host, user, pass, ms = 5000) {
  return new Promise(res => {
    const dgram = require('dgram'), s1 = dgram.createSocket('udp4'), s2 = dgram.createSocket('udp4'), t0 = Date.now(), MC = 0x2112A442;
    let realm = null, nonce = null, key = null, relay = null, mapped = null, adim = 'baglanti', bitti = false;
    const done = r => { if (bitti) return; bitti = true; clearTimeout(tm);
      if (key && relay) try { s1.send(msg(0x0004, [[0x000D, u32(0)]], true), 3478, host); } catch {}
      setTimeout(() => { try { s1.close(); } catch {} try { s2.close(); } catch {} }, 200); res(r); };
    const tm = setTimeout(() => done({ ok: false, adim, error: { baglanti: 'Cevap yok', allocate: 'Röle açılamadı (cevap yok)', izin: 'İzin cevabı yok', role: 'Röle portundan paket geri gelmedi (50000-60000 kapalı olabilir)' }[adim] || 'Zaman aşımı' }), ms);
    const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };
    const xaddr = (ip, port) => { const b = Buffer.alloc(8); b[1] = 1; b.writeUInt16BE(port ^ (MC >>> 16), 2); ip.split('.').forEach((x, i) => { b[4 + i] = (+x) ^ ((MC >>> (24 - 8 * i)) & 255); }); return b; };
    const rdaddr = v => ({ port: v.readUInt16BE(2) ^ (MC >>> 16), ip: [0, 1, 2, 3].map(i => v[4 + i] ^ ((MC >>> (24 - 8 * i)) & 255)).join('.') });
    function msg(type, attrs, auth) {
      const tid = crypto.randomBytes(12), all = auth ? [[0x0006, Buffer.from(user)], [0x0014, Buffer.from(realm)], [0x0015, Buffer.from(nonce)], ...attrs] : attrs;
      const body = Buffer.concat(all.map(([t, v]) => { const h = Buffer.alloc(4); h.writeUInt16BE(t); h.writeUInt16BE(v.length, 2); return Buffer.concat([h, v, Buffer.alloc((4 - v.length % 4) % 4)]); }));
      const head = Buffer.alloc(20); head.writeUInt16BE(type); head.writeUInt32BE(MC, 4); tid.copy(head, 8);
      if (!auth) { head.writeUInt16BE(body.length, 2); return Buffer.concat([head, body]); }
      head.writeUInt16BE(body.length + 24, 2);
      const mi = crypto.createHmac('sha1', key).update(Buffer.concat([head, body])).digest(), mh = Buffer.alloc(4); mh.writeUInt16BE(0x0008); mh.writeUInt16BE(20, 2);
      return Buffer.concat([head, body, mh, mi]);
    }
    const attrs = m => { const o = {}; for (let i = 20; i + 4 <= m.length;) { const t = m.readUInt16BE(i), l = m.readUInt16BE(i + 2); o[t] = m.subarray(i + 4, i + 4 + l); i += 4 + l + (4 - l % 4) % 4; } return o; };
    const TR = [[0x0019, Buffer.from([17, 0, 0, 0])]];
    s1.on('error', e => done({ ok: false, adim, error: e.message })); s2.on('error', () => {});
    s1.on('message', m => {
      if (m.length < 20) return; const type = m.readUInt16BE(0), a = attrs(m);
      if (type === 0x0113) { // Allocate hata
        const code = a[0x0009] ? a[0x0009][2] * 100 + a[0x0009][3] : 0;
        if ((code === 401 || code === 438) && a[0x0014] && a[0x0015] && (!key || code === 438)) { realm = a[0x0014].toString(); nonce = a[0x0015].toString(); key = crypto.createHash('md5').update(`${user}:${realm}:${pass}`).digest(); adim = 'allocate'; s1.send(msg(0x0003, TR, true), 3478, host); return; }
        return done({ ok: false, adim: 'allocate', error: code === 401 ? 'Kimlik reddedildi (gizli anahtar uyuşmuyor)' : `Röle açılamadı (${code} ${a[0x0009] ? a[0x0009].subarray(4).toString() : ''})` });
      }
      if (type === 0x0103) { // Allocate başarılı
        if (!a[0x0016] || !a[0x0020]) return done({ ok: false, adim: 'allocate', error: 'Röle adresi yok' });
        relay = rdaddr(a[0x0016]); mapped = rdaddr(a[0x0020]); adim = 'izin';
        return s1.send(msg(0x0008, [[0x0012, xaddr(mapped.ip, 0)]], true), 3478, host);
      }
      if (type === 0x0118) return done({ ok: false, adim: 'izin', error: 'İzin verilmedi' });
      if (type === 0x0108) { adim = 'role'; const p = () => { if (!bitti) { s2.send(Buffer.from('kanka-role'), relay.port, relay.ip === '0.0.0.0' ? host : relay.ip); setTimeout(p, 400); } }; return p(); }
      if (type === 0x0017 && a[0x0013]?.toString() === 'kanka-role') return done({ ok: true, ms: Date.now() - t0, role: relay.ip + ':' + relay.port });
    });
    s2.bind(0, () => s1.send(msg(0x0003, TR, false), 3478, host, e => { if (e) done({ ok: false, adim, error: e.message }); }));
  });
}

let saveTimer = null, saveFails = 0, syncGen = 0, dbDirty = false, dbWriting = false;
// Atomik yazım: yarım kalan bir yazım asla data.json'u bozamaz
function writeDbNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (rows.on) { try { snapshotSync(); saveFails = 0; } catch (e) { saveFails++; console.error('Kayıt yazılamadı (' + saveFails + '):', e.message); setTimeout(save, Math.min(30e3, 1000 * saveFails)); } return; }
  try {
    try { msgPersist(); } catch (e) { console.error('mesajlar.db yazılamadı:', e.message); }
    const txt = dbJson(true), stamp = lastStamp;
    const fd = fs.openSync(TMP_FILE, 'w');
    try { fs.writeSync(fd, txt); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (fs.existsSync(DATA_FILE)) { try { fs.copyFileSync(DATA_FILE, BAK_FILE); } catch {} }
    syncGen++; // süren bir asenkron yazım varsa artık eski: onu data.json'un üstüne koyma
    let tries = 0;
    for (;;) { try { fs.renameSync(TMP_FILE, DATA_FILE); break; } catch (e) { if (++tries > 5) throw e; const t = Date.now() + 40; while (Date.now() < t); } } // Windows'ta dosya anlık kilitli olabilir
    msgMarkJson(stamp);
    saveFails = 0;
  } catch (e) { saveFails++; console.error('Kayıt yazılamadı (' + saveFails + '):', e.message); setTimeout(save, Math.min(30e3, 1000 * saveFails)); }
}
// Erişimi kalkan (atılan, yasaklanan, gruptan çıkan, odayı görme izni alınan) kişi açık tuttuğu odanın canlı akışından düşsün
let roomCheckQ = false;
function roomCheck() {
  roomCheckQ = false;
  for (const sk of io.sockets.sockets.values()) {
    const c = sk.data.cur; if (!c || canAccess(sk.data.name, c)) continue;
    sk.leave(c); sk.data.cur = null; sk.emit('roomLost', c);
  }
}
// Normal kayıt asenkron: diske yazarken sunucu donmaz (sesli sohbet, mesajlar takılmaz).
// Yazım sürerken gelen değişiklikler bitince tek seferde yazılır; aynı anda iki yazım olmaz.
const TMP_ASYNC = DATA_FILE + '.tmpa';
// data.json büyüdükçe her yazım (JSON'a çevirme) sunucuyu onlarca ms kilitliyor; bu sırada mesajlar ve ping bekliyor.
// Yazım pahalıysa değişiklikleri daha uzun biriktir (kapanışta bekleyenler yine senkron yazılır, veri kaybolmaz).
let lastSaveCost = 0;
// Sunucunun olay döngüsü gecikmesi (ms): ping penceresinde "sunucu yoğunluğu" olarak görünür
const loopLag = { ort: 0, max: 0 };
{ try { const h = require('perf_hooks').monitorEventLoopDelay({ resolution: 10 }); h.enable(); // ölçüm aralığı (10 ms) ortalamaya eklenir, çıkarıyoruz
  setInterval(() => { loopLag.ort = Math.max(0, Math.round(h.mean / 1e6 - 10)); loopLag.max = Math.max(0, Math.round(h.max / 1e6 - 10)); h.reset(); }, 10000).unref(); } catch {} }
const saveDelay = () => lastSaveCost > 60 ? 3000 : lastSaveCost > 25 ? 1500 : 300;
async function writeDbAsync() {
  saveTimer = null;
  if (rows.on) { // satır deposu: sadece değişen satırlar SQLite'a (data.json 10 dakikada bir, parça parça)
    dbDirty = false;
    const t0 = performance.now(), nCh = msgTouched.size;
    try { msgPersist(); } catch (e) { console.error('mesajlar.db yazılamadı:', e.message); }
    const t1 = performance.now(); let n = 0;
    try { n = rowsPersist(); saveFails = 0; } catch (e) { saveFails++; dbDirty = true; console.error('Kayıt yazılamadı (' + saveFails + '):', e.message); }
    saveStat({ sqlite: t1 - t0, json: performance.now() - t1, kanal: nCh, satir: n, mb: rows.lastSnapMB, tam: false }); lastSaveCost = performance.now() - t0;
    if (Date.now() - rows.snapAt > SNAP_EVERY) snapshotAsync();
    if (dbDirty && !saveTimer) saveTimer = setTimeout(writeDbAsync, Math.min(30e3, 1000 * saveFails));
    return;
  }
  if (dbWriting) { dbDirty = true; return; }
  dbWriting = true; dbDirty = false;
  const gen = syncGen;
  try {
    const t0 = performance.now(), nCh = msgTouched.size;
    try { msgPersist(); } catch (e) { console.error('mesajlar.db yazılamadı:', e.message); }
    const t1 = performance.now(), snap0 = msgSnapAt;
    const txt = dbJson(false), stamp = lastStamp;
    saveStat({ sqlite: t1 - t0, json: performance.now() - t1, kanal: nCh, mb: txt.length / 1e6, tam: msgSnapAt !== snap0 }); lastSaveCost = performance.now() - t0;
    const fh = await fs.promises.open(TMP_ASYNC, 'w');
    try { await fh.writeFile(txt); await fh.sync(); } finally { await fh.close(); }
    // bu arada senkron (daha yeni) bir yazım olduysa bu eski kopyayı data.json'un üstüne koyma
    if (gen === syncGen) { try { await fs.promises.copyFile(DATA_FILE, BAK_FILE); } catch {} }
    for (let tries = 0; gen === syncGen; tries++) { try { await fs.promises.rename(TMP_ASYNC, DATA_FILE); msgMarkJson(stamp); break; } catch (e) { if (tries >= 5) throw e; await new Promise(r => setTimeout(r, 40)); } } // Windows'ta dosya anlık kilitli olabilir
    saveFails = 0;
  } catch (e) { saveFails++; dbDirty = true; console.error('Kayıt yazılamadı (' + saveFails + '):', e.message); await new Promise(r => setTimeout(r, Math.min(30e3, 1000 * saveFails))); }
  finally { dbWriting = false; }
  if (dbDirty && !saveTimer) saveTimer = setTimeout(writeDbAsync, saveDelay());
}
function save() {
  if (!roomCheckQ) { roomCheckQ = true; setImmediate(roomCheck); }
  dbDirty = true;
  if (saveTimer || dbWriting) return; // 300 ms içindeki tüm değişiklikler tek yazımda; yazım sürüyorsa bitince yazılır
  saveTimer = setTimeout(writeDbAsync, saveDelay());
}
// Kapanırken bekleyen değişiklikleri senkron yaz (süren asenkron yazım yarım kalsa da data.json hep sağlam kalır)
let finalFlushed = false;
const flushDb = () => {
  if (rows.on) { // kapanış: data.json eksiksiz yazılsın (eski bir sürüme dönülse bile hiçbir şey eksik kalmasın)
    if (finalFlushed && !rows.dirty.size && !rows.del.size && !rows.restDirty && !rows.orderDirty && !msgTouched.size && !msgDeleted.size) return;
    writeDbNow(); dbDirty = false; finalFlushed = true; return;
  }
  if (saveTimer || dbDirty || dbWriting) { writeDbNow(); dbDirty = false; }
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => { if (typeof gracefulShutdown === 'function') gracefulShutdown(sig); else { flushDb(); process.exit(0); } }); } catch {} }
process.on('exit', flushDb);
if (dbRecovered) { try { fs.unlinkSync(DATA_FILE); } catch {} writeDbNow(); } // kurtarılan veriyi hemen sağlam dosyaya yaz (bozuk kopya .bozuk-… olarak saklandı)
// data.json'u bu kopya yazmadıysa (ilk geçiş, elle kopyalama, eski sürümden dönüş) hemen tam görüntü al: sonraki açılışlar SQLite günlüğüne güvenebilsin
// Satır günlüğü de bu data.json'a bağlanmamışsa (ilk açılış, eski sürümden dönüş) aynı şekilde: yoksa bu oturumda yazılan satırlar bir sonraki açılışta "başkasının" sayılırdı
if (rows.on && (!bootOurs || !bootRowsValid) && !dbRecovered) { const t = Date.now(); writeDbNow(); console.log(`İlk tam görüntü yazıldı (${Date.now() - t} ms)`); }
setTimeout(() => backup(), 5000); setInterval(backup, 60 * 60e3);

// ---------- Yardımcılar ----------
const id = () => crypto.randomBytes(5).toString('hex');
const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const MSG_MAX = 4000;
const cleanMsg = s => String(s ?? '').trim().slice(0, MSG_MAX); // mesaj metinleri en çok 4000 karakter (çok büyük mesajla sunucuyu şişirmeyi engeller)
const COLORS = ['#ff7a59', '#f6c445', '#4cc38a', '#4aa8ff', '#b07cff', '#ff6b9a', '#2fd3c3', '#ff9f43'];
const NAME_RE = /^[\p{L}\p{N}_.-]{2,20}$/u;
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
// Girişte şifre kontrolü asenkron: scrypt iş parçacığında çalışır, çok sayıda giriş denemesi sunucuyu dondurmaz. Karşılaştırma sabit sürede.
const hashPwAsync = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const DUMMY_SALT = crypto.randomBytes(16).toString('hex');
const pwOk = async (u, pw) => {
  const h = await hashPwAsync(String(pw ?? ''), u?.salt || DUMMY_SALT); // kullanıcı yoksa da aynı süre: var/yok tahmin edilemesin
  return !!u?.hash && h.length === u.hash.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(u.hash));
};
const level = xp => Math.floor(Math.sqrt((xp || 0) / 5)) + 1;
// ---- Adil XP ----
// Mesaj: dakikada en fazla bir kez 3-6 XP (hızlı yazmak/spam avantaj değil); çok kısa ya da aynı mesaj XP vermez.
// Ses: odada en az 2 kişi varken dakikada 2 XP (mikrofon kapalıysa 1), sağırlaştırılmış/AFK değilse; günde en fazla 240 XP.
// XP her yerden addXp ile verilir: seviye atlanınca kişiye kutlama gider.
function addXp(name, n, why, srv, chId) {
  const u = db.users[name]; if (!u || !(n > 0)) return 0;
  const b = level(u.xp); u.xp = (u.xp || 0) + n; const a = level(u.xp);
  { const gunTR = t => new Date(t + 3 * 3600e3).toISOString().slice(0, 10), d = gunTR(Date.now()), H = (u.xpGun ||= {}); if (!H[d]) { H[d] = {}; const cut = gunTR(Date.now() - 14 * 864e5); for (const k of Object.keys(H)) if (k < cut) delete H[k]; } // XP geçmişi: gün gün kaynağına göre (son 14 gün)
    const k = XP_KAYNAK.includes(why) ? why : 'diger'; H[d][k] = (H[d][k] || 0) + n; }
  if (a > b) setTimeout(() => io.to('user:' + name).emit('levelUp', { level: a, from: b, why: why || null }), 300);
  if (srv && !srv.public && srv.levels?.on !== false) srvXp(srv, name, n, chId);
  return a - b;
}
const XP_KAYNAK = ['mesaj', 'ses', 'seri', 'gorev', 'arena', 'davet'];
// ---- Görevler: her gün 3 günlük, her hafta (pazartesi başlar) 2 haftalık görev; herkese aynı, gün/hafta anahtarından seçilir.
// İlerleme u.gorev = { d, p, k (bugün yazılan odalar), b (bitenler), w, wp, wb }. Bitince XP kendiliğinden verilir (gorevBitti).
const GOREV_GUN = [
  { id: 'ses10', ad: '10 dakika seste kal', tip: 'ses', hedef: 10, xp: 20 },
  { id: 'mesaj5', ad: '5 farklı dakikada sohbet et', tip: 'mesaj', hedef: 5, xp: 15 },
  { id: 'kanal3', ad: '3 farklı odada yaz', tip: 'kanal', hedef: 3, xp: 15 },
  { id: 'tepki5', ad: '5 mesaja tepki ver', tip: 'tepki', hedef: 5, xp: 10 },
  { id: 'arena1', ad: '1 Arena oyunu bitir', tip: 'arena', hedef: 1, xp: 20 },
  { id: 'arkses', ad: 'Bir arkadaşınla 5 dakika seste kal', tip: 'arkses', hedef: 5, xp: 20 },
];
const GOREV_HAFTA = [
  { id: 'ses60', ad: '60 dakika seste kal', tip: 'ses', hedef: 60, xp: 60 },
  { id: 'gun4', ad: '4 farklı gün gel', tip: 'gun', hedef: 4, xp: 50 },
  { id: 'arena3', ad: '3 Arena oyunu bitir', tip: 'arena', hedef: 3, xp: 60 },
  { id: 'mesaj30', ad: '30 farklı dakikada sohbet et', tip: 'mesaj', hedef: 30, xp: 50 },
];
const haftaAnah = (t = Date.now()) => { const d = new Date(t + 3 * 3600e3), g = (d.getUTCDay() + 6) % 7; return new Date(+d - g * 864e5).toISOString().slice(0, 10); };
function secGorev(havuz, anah, k) { let h = 7; for (const c of anah) h = (h * 31 + c.charCodeAt(0)) >>> 0; const l = [...havuz], out = []; while (out.length < k && l.length) { h = (Math.imul(h, 1103515245) + 12345) >>> 0; out.push(l.splice(h % l.length, 1)[0]); } return out; }
function gorevDurum(u) {
  const d = ymd(), w = haftaAnah(); let g = u.gorev;
  if (!g || g.d !== d) { const ayniHafta = g?.w === w; u.gorev = g = { d, p: {}, k: [], b: [], w, wp: ayniHafta ? { ...g.wp } : {}, wb: ayniHafta ? [...(g.wb || [])] : [] }; }
  if (g.w !== w) { g.w = w; g.wp = {}; g.wb = []; }
  return g;
}
const gorevListe = g => [...secGorev(GOREV_GUN, g.d, 3).map(x => [false, x]), ...secGorev(GOREV_HAFTA, g.w, 2).map(x => [true, x])];
function gorevler(u) { const g = gorevDurum(u); return gorevListe(g).map(([hafta, x]) => ({ id: x.id, ad: x.ad, hedef: x.hedef, xp: x.xp, hafta, n: Math.min(x.hedef, (hafta ? g.wp : g.p)[x.id] || 0), bitti: (hafta ? g.wb : g.b).includes(x.id) })); }
function gorevIlerle(name, tip, n = 1, oda) {
  const u = db.users[name]; if (!u || u.bot) return; const g = gorevDurum(u);
  if (tip === 'kanal') { if (!oda || g.k.includes(oda)) return; g.k.push(oda); if (g.k.length > 20) g.k.shift(); }
  for (const [hafta, x] of gorevListe(g)) {
    if (x.tip !== tip) continue; const P = hafta ? g.wp : g.p, B = hafta ? g.wb : g.b; if (B.includes(x.id)) continue;
    P[x.id] = (P[x.id] || 0) + n;
    if (P[x.id] >= x.hedef) { B.push(x.id); addXp(name, x.xp, 'gorev'); io.to('user:' + name).emit('gorevBitti', { id: x.id, ad: x.ad, xp: x.xp, hafta }); }
  }
}
// ---- Sunucu seviyeleri: her sunucunun kendi XP'si, sıralaması ve rol ödülleri ----
// s.levels = { on, announce: 'same' | 'channel' | 'off', channel, rewards: [{ level, role }], stack }
function srvXp(s, name, n, chId) {
  s.xp ||= {}; const b = level(s.xp[name]); s.xp[name] = (s.xp[name] || 0) + n; const a = level(s.xp[name]);
  if (a <= b) return;
  const cfg = s.levels || {}, rw = (cfg.rewards || []).filter(r => r.level <= a && s.customRoles?.some(x => x.id === r.role && !x.perms?.length)) /* sonradan yetki eklenen ödül rolü verilmez */.sort((x, y) => x.level - y.level);
  let got = null;
  if (rw.length) { s.memberRoles ||= {}; const l = new Set(s.memberRoles[name] || []), top = rw[rw.length - 1];
    if (cfg.stack === false) for (const r of rw) if (r !== top) l.delete(r.role);
    for (const r of cfg.stack === false ? [top] : rw) if (!l.has(r.role)) { l.add(r.role); if (r.level === a || r === top) got = s.customRoles.find(x => x.id === r.role); }
    s.memberRoles[name] = [...l]; setTimeout(() => pushServers(membersOf(s)), 50); }
  const mode = cfg.announce || 'same'; if (mode === 'off' || !s.bot?.added) return; // duyuruyu Kanka Bot yapar: sunucuya eklenmemişse sessiz
  const to = mode === 'channel' && s.channels.some(c => c.id === cfg.channel) ? cfg.channel : chId;
  if (!to || voiceLike(findChannel(to)?.c?.type)) return;
  setTimeout(() => botPost(to, { title: `🎉 ${db.users[name]?.displayName || name} bu sunucuda seviye ${a} oldu!`, text: got ? `Yeni rol kazandı: ${got.name}` : 'Sohbet etmeye devam, sıradaki seviye seni bekliyor.', tone: 'ok', fields: got ? [['Sunucu seviyesi', String(a)], ['Ödül', got.name]] : null }), 400);
}
// Profil: çerçeveler (seviyeyle açılır) ve sosyal bağlantılar
const isPisago = n => typeof n === 'string' && n.toLowerCase() === 'pisago';
const FRAMES = { halka: 2, gokkusagi: 5, ates: 10, neon: 15, altin: 25, okyanus: 30, zumrut: 35, geceyarisi: 40, prizma: 45, elmas: 50, kuzey: 60, karadelik: 75, efsane: 100, kurucu: 0 }; // Sv 30-50 çerçeveleri seviye panelindeki ödül yolunu doldurur
const FRAMES_SOON = ['kitsune', 'sakuramoon', 'minikhayalet', 'kankaasit', 'ikizkoi', 'altinas', 'kozmik', 'korcelik', 'yinyang', 'gunesay', 'buzalev', 'isikgolge', 'zamancark']; // şimdilik sadece pisago'da aktif (yakında mağazada)
const PEFFECTS = ['glitch', 'matrix', 'starry', 'embers', 'lightning', 'snow', 'rain', 'sakura', 'sparkles'];
const PEFFECTS_OWNER = ['yin_yang', 'sun_moon', 'frost_flame', 'light_shadow', 'chrono_gear', 'acid_volt', 'koi_ripple', 'gold_ace', 'cosmic_orbit', 'ember_blade', 'ghost_wisp', 'sakura_moon', 'kitsune_cyber', 'dragon_crimson', 'dragon_jade', 'dragon_frost', 'vfx_inferno', 'vfx_volt', 'vfx_rift', 'vfx_blackhole', 'vfx_aurora'];
const PEFFECTS_PISAGO = ['kitsune_cyber', 'sakura_moon', 'ghost_wisp', 'acid_volt', 'koi_ripple', 'gold_ace', 'cosmic_orbit', 'ember_blade', 'yin_yang', 'sun_moon', 'frost_flame', 'light_shadow', 'chrono_gear'];
const NAME_BANNERS = ['cyberlime', 'embers', 'magma', 'frostbite', 'deepsea', 'thunder', 'nebula', 'eclipse', 'prism', 'sakura', 'goldsilk'];
const NAME_BANNERS_SOON = ['kitsune', 'sakuramoon', 'minikhayalet', 'kankaasit', 'ikizkoi', 'altinas', 'kozmik', 'korcelik', 'yinyang', 'gunesay', 'buzalev', 'isikgolge', 'zamancark']; // şimdilik sadece pisago'da aktif (yakında mağazada)
const SOCIALS = ['instagram', 'tiktok', 'youtube', 'x', 'twitch', 'steam', 'spotify'];
const kurucuOk = u => earlierCount(u.createdAt || 0) < 100;
const frameOk = (u, f) => f === 'none' || (FRAMES_SOON.includes(f) ? isPisago(u.name) : (f in FRAMES && (f === 'kurucu' ? kurucuOk(u) : level(u.xp) >= FRAMES[f])));
const effectOk = (u, ef) => !ef || ef === 'none' || PEFFECTS.includes(ef) || (PEFFECTS_PISAGO.includes(ef) ? isPisago(u.name) : (PEFFECTS_OWNER.includes(ef) && staffRank(u.name) === 'owner'));
const nameBannerOk = (u, nb) => !nb || nb === 'none' || NAME_BANNERS.includes(nb) || (NAME_BANNERS_SOON.includes(nb) && isPisago(u.name));
const NS_FONTS = ['default', 'serif', 'cinzel', 'rounded', 'script', 'pixel', 'cyber', 'mono'];
const NS_MODES = ['none', 'solid', 'gradient'];
const NS_ANIMS = ['none', 'flow', 'shimmer', 'glow', 'rainbow'];
const HEX = /^#[0-9a-f]{6}$/i;
const cleanNameStyle = ns => {
  if (!ns || typeof ns !== 'object') return null;
  const font = NS_FONTS.includes(ns.font) ? ns.font : 'default';
  const mode = NS_MODES.includes(ns.mode) ? ns.mode : 'none';
  const anim = NS_ANIMS.includes(ns.anim) ? ns.anim : 'none';
  const c1 = HEX.test(ns.c1) ? ns.c1 : '#d4ff00';
  const c2 = HEX.test(ns.c2) ? ns.c2 : '#ec4899';
  return font === 'default' && mode === 'none' && anim === 'none' ? null : { font, mode, c1, c2, anim };
};
// ---- Kalıcı kullanıcı kimliği ----
// Ad değişse de değişmeyen sayısal kimlik (Discord'daki gibi). Hesabın açıldığı zamandan türetilir: (ms - 2025-01-01) << 12 | sıra.
// Botlar ve geliştiriciler kullanıcıyı bununla saklar; ad değişince bağ kopmaz.
const UID_EPOCH = 1735689600000n;
let uidSeq = 0, uidIdx = null;
function uidIndex() { if (!uidIdx) { uidIdx = new Map(); for (const [n, u] of Object.entries(db.users)) if (u?.id) uidIdx.set(u.id, n); } return uidIdx; }
function mkUid(t) {
  const idx = uidIndex(), base = BigInt(Math.max(0, Math.floor(Number(t) || Date.now()))) - UID_EPOCH;
  let v; do v = (((base < 0n ? 0n : base) << 12n) | BigInt(uidSeq++ & 4095)).toString(); while (idx.has(v));
  return v;
}
function uidOf(u) {
  if (!u) return null;
  if (!u.id) { u.id = mkUid(u.createdAt); if (u.name) uidIndex().set(u.id, u.name); save(); }
  return u.id;
}
const isUid = x => typeof x === 'string' && /^\d{12,20}$/.test(x);
function userById(id) {
  id = String(id || ''); if (!isUid(id)) return null;
  let n = uidIndex().get(id);
  if (n && db.users[n]?.id === id) return db.users[n];
  uidIdx = null; n = uidIndex().get(id); // ad değişti ya da hesap silindi: dizini yeniden kur
  return n && db.users[n]?.id === id ? db.users[n] : null;
}
// Kimlik ya da ad verilir, kullanıcı adı döner (önce kimlik denenir)
const nameOfRef = ref => { ref = String(ref || ''); const byId = userById(ref); return byId ? byId.name : db.users[ref] ? ref : null; };
function migrateUids() { // eski hesaplara, açılış sırasına göre kimlik ver
  const miss = Object.entries(db.users).filter(([, u]) => u && !u.id).sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
  for (const [n, u] of miss) { u.name ||= n; u.id = mkUid(u.createdAt); uidIndex().set(u.id, n); }
  if (miss.length) { save(); console.log(`Kullanıcı kimliği: ${miss.length} hesaba kalıcı kimlik verildi`); }
  const pu = Object.values(db.users).find(u => u && isPisago(u.name));
  // Gece Kedisi seti kaldırıldı (Dreamina ücretsiz planıyla üretilmişti, ticari kullanım izni yok): takanlardan çıkar
  let kedi = 0;
  for (const u of Object.values(db.users)) {
    if (!u) continue;
    if (u.frame === 'gecekedi') { u.frame = null; kedi++; }
    if (u.effect === 'cat_midnight') { u.effect = null; kedi++; }
    if (u.nameBanner === 'gecekedi') { u.nameBanner = null; kedi++; }
    if (u.catMidnightV1) delete u.catMidnightV1;
  }
  if (kedi) { save(); console.log(`Gece Kedisi seti ${kedi} yerden çıkarıldı`); }
}
// ---------- Sunucu etiketi (Discord'daki gibi isim yanında küçük etiket) ----------
// Test aşamasında: sadece TAG.cfg.servers listesindeki sunucular etiket açabilir (başta Kanka HQ),
// TAG.cfg.who = 'ekip' ise sadece Kanka ekibi, 'uye' ise o sunucunun tüm üyeleri takabilir. Ayar site yöneticisinde.
// Sunucu: s.tag = { t: 'KHQ', i: '🦝', c: '#c8ff00', on: true, at, by } · Kullanıcı: u.tag = sunucu id
const TAG_ICONS = ['🦝', '🔥', '⚡', '🎮', '👑', '💎', '🌙', '⭐', '🍀', '🐺', '🦊', '🐉', '🎧', '🎯', '🏆', '🚀', '💀', '❤️', '🌊', '🍕', '🎵', '🌸', '🛡️', '⚔️'];
const TAG_PX_PACKS = {
  cay: 0, kahve: 0, kulaklik: 0, rakun: 0, kivilcim: 0,
  nazar: 2, sokakkedisi: 2, galata: 2, simit: 2, durum: 2,
  nisangah: 3, katana: 3, clutch: 3, mvp: 3, zar: 3,
  vizor: 3, kaset: 3, kankabot: 3, disk: 3, neonkalp: 3,
  ejderha: 5, anka: 5, buz: 5, oni: 5, kurt: 5,
  saturn: 5, astronot: 5, ufo: 5, goktasi: 5, portal: 5,
};
const TAG_STYLES = ['soft', 'neon', 'duo'];
const TAG_FX = ['none', 'shimmer', 'pulse', 'bounce'];
const TAG_COLORS = ['#c8ff00', '#ff7a59', '#4aa8ff', '#b07cff', '#ff6b9a', '#2fd3c3', '#f6c445', '#4cc38a', '#e5484d', '#e4e4e7'];
const TAG_RESERVED = ['ADMN', 'ADMIN', 'KNKA', 'EKIP', 'EKİP', 'MOD', 'RESMI', 'RESMİ', 'KHQ', 'STAF', 'DEV'];
const tagPxCost = i => typeof i === 'string' && i.startsWith('px:') && (i.slice(3) in TAG_PX_PACKS) ? TAG_PX_PACKS[i.slice(3)] : null;
const tagAllFree = (s, n) => s?.id === 's1' || isStar(s) || siteAdmin(n);
const TAG = {
  cfg() { return (db.tagCfg ||= { servers: ['s1'], who: 'ekip' }); },
  allowedServer: s => !!s && TAG.cfg().servers.includes(s.id),
  defOf(s) { return s && TAG.allowedServer(s) && s.tag?.on && s.tag.t ? { t: s.tag.t, i: s.tag.i, c: s.tag.c, st: TAG_STYLES.includes(s.tag.st) ? s.tag.st : 'soft', fx: TAG_FX.includes(s.tag.fx) ? s.tag.fx : 'none', ad: s.name, simge: s.icon || null, simgeImg: s.iconImg || null } : null; },
  defs() { const o = {}; for (const s of db.servers) { const d = TAG.defOf(s); if (d) o[s.id] = d; } return o; },
  canUse(n, s) { const u = db.users[n]; if (!u || u.bot || !s || !TAG.defOf(s)) return false; if (!(s.public || s.members.includes(n)) || s.bans?.[n]) return false; return TAG.cfg().who === 'uye' || !!staffRank(n); },
  canList: n => db.servers.filter(s => TAG.canUse(n, s)).map(s => s.id),
  of(u) { if (!u?.tag) return null; const s = srvById(u.tag); return TAG.canUse(u.name, s) ? s.id : null; },
  push() { const d = TAG.defs(); io.emit('tagDefs', d); for (const [sid, n] of online) io.to(sid).emit('tagCan', TAG.canList(n)); pushUsers(); },
};
const MSG_FONTS = ['klasik', 'italik', 'kraliyet', 'yuvarlak', 'elyazisi', 'imza', 'kalem', 'retro', 'poster', 'cizgi', 'piksel', 'siber', 'daktilo', 'kucuk']; // kalıcı mesaj yazı tipi (Spark)
const pubUser0 = u => ({ sp: sparkOn(u) ? u.spark.since : null, mf: u.msgFont && MSG_FONTS.includes(u.msgFont) && (sparkOn(u) || staffRank(u.name) === 'owner') ? u.msgFont : null, id: uidOf(u), displayName: u.displayName || '', pronouns: u.pronouns || '', theme: u.theme && (sparkOn(u) || staffRank(u.name) === 'owner') ? u.theme : null, intro: u.intro && (sparkOn(u) || staffRank(u.name) === 'owner') ? u.intro : null, bannerImg: u.bannerImg || null, frame: u.frame && (!FRAMES_SOON.includes(u.frame) || isPisago(u.name)) ? u.frame : null, effect: u.effect && (PEFFECTS_PISAGO.includes(u.effect) ? isPisago(u.name) : (!PEFFECTS_OWNER.includes(u.effect) || staffRank(u.name) === 'owner')) ? u.effect : null, nameBanner: u.nameBanner && (!NAME_BANNERS_SOON.includes(u.nameBanner) || isPisago(u.name)) ? u.nameBanner : null, nameStyle: staffRank(u.name) === 'owner' ? (u.nameStyle || null) : null, socials: u.socials || {}, kurucu: kurucuOk(u), name: u.name, color: u.color, xp: u.xp || 0, level: level(u.xp), avatar: u.avatar || null, status: u.status || '', bio: u.bio || '', banner: u.banner || null, createdAt: u.createdAt || null,
  birthday: u.birthday || null, music: u.music || null, ...(u.bot ? { bot: { app: u.bot.app, dogrulandi: !!db.apps?.[u.bot.app]?.verified, sahip: db.apps?.[u.bot.app]?.owner || null } } : {}), activities: actFriendsOnly(u) ? null : activitiesOf(u), ...(actFriendsOnly(u) ? { aktArk: true } : {}), tg: u.bot ? null : TAG.of(u), badges: shownBadges(u), ach: u.bot ? undefined : achOf(u), betaNo: betaNoOf(u), streak: u.streak?.count || 0, friendCount: (u.friends || []).length });
// 18 altı gizli hesap: kişisel profil alanları herkese gitmez; sadece kendisi ve arkadaşları 'privProfiles' ile alır
const PRIV_KEYS = ['pronouns', 'socials', 'bio', 'birthday', 'music', 'activities', 'friendCount'];
const privOf = u => ({ pronouns: u.pronouns || '', socials: u.socials || {}, bio: u.bio || '', birthday: u.birthday || null, music: u.music || null, activities: activitiesOf(u), friendCount: (u.friends || []).length });
const pubUserMinorSafe = u => !u.bot && isMinor(u) ? { ...pubUser0(u), pronouns: '', socials: {}, bio: '', birthday: null, music: null, activities: null, friendCount: 0, gizli: true } : pubUser0(u);
const social = n => { const u = db.users[n] || {}; return { friends: u.friends || [], reqIn: u.reqIn || [], reqOut: u.reqOut || [], blocked: u.blocked || [] }; };
const pushSocial = (...names) => names.forEach(n => io.to('user:' + n).emit('social', social(n)));
const pubUser = u => pubUserMinorSafe(u);
const allUsers = () => Object.values(db.users).map(pubUser);

const serversFor = name => { const out = []; for (const s of rawServers()) { if (!s) continue; const m = s.members; if ((s.public || (Array.isArray(m) && m.includes(name))) && !(s.bans && s.bans[name])) out.push(srvWrap(s, s)); } return out; }; // ham sunucuda members/bans düz dizi/nesne (Proxy yalnız dışarıdan erişimde)
// ---------- Roller ve izinler ----------
const PERMS = ['administrator', 'manageServer', 'manageRoles', 'manageChannels', 'manageEmojis', 'manageWebhooks', 'viewAudit', 'manageMessages', 'pinMessages', 'slowBypass', 'mentionEveryone', 'kick', 'ban', 'timeout', 'voiceMute', 'voiceMove', 'manageSounds', 'manageMusic'];
const MOD_PERMS = ['manageChannels', 'manageEmojis', 'manageSounds', 'viewAudit', 'manageMessages', 'pinMessages', 'slowBypass', 'kick', 'timeout', 'mentionEveryone', 'voiceMute', 'voiceMove', 'manageMusic'];
function permsOf(s, n) {
  if (s.owner === n) return new Set(PERMS);
  const p = new Set(s.roles?.[n] === 'mod' ? MOD_PERMS : []);
  for (const rid of s.memberRoles?.[n] || []) for (const x of s.customRoles.find(r => r.id === rid)?.perms || []) p.add(x);
  return p.has('administrator') ? new Set(PERMS) : p; // Yönetici: her yetki + odalardaki tüm kısıtlamaları aşar
}
const can = (s, n, perm) => permsOf(s, n).has(perm);
const rankOf = (s, n) => s.owner === n ? 1e9 : Math.max(s.roles?.[n] === 'mod' ? 500 : 0, ...(s.memberRoles?.[n] || []).map(rid => { const i = s.customRoles.findIndex(r => r.id === rid); return i < 0 ? 0 : 1000 - i; }));
const outranks = (s, a, b) => s.owner === a || rankOf(s, a) > rankOf(s, b);
const timedOut = (s, n) => s.owner !== n && (s.timeouts?.[n] || 0) > Date.now(); // sahip hiçbir zaman susturulmuş sayılmaz
// ---------- Kategoriler ve oda izinleri ----------
// Her oda/kategori: perms = { '@everyone' | rolId: { view, send, connect } } (true izin, false yasak, yoksa devral)
// Eşitlenmiş oda (sync) kategorisinin izinlerini kullanır.
const CH_KEYS = ['view', 'send', 'history', 'connect', 'attach', 'embed', 'react', 'mention', 'apps', 'thread', 'manage', 'video', 'stream', 'speak', 'soundboard', 'muzik', 'muzikYonet'];
// 'video' (kamera) eskiden 'stream' ile birlikteydi: bir katmanda video yazılmamışsa o katmandaki stream değeri geçerli
const ovGet = (o, k) => o?.[k] !== undefined ? o[k] : k === 'video' ? o?.stream : undefined;
const voiceLike = t => t === 'voice' || t === 'stage';
// chanActivity ek bilgisi: sadece sesli oda sohbetinde (oda görünümündeki "N yeni mesaj · Ad: önizleme" şeridi için)
const actExtra = (f, from, msg) => !f || !voiceLike(f.c.type) ? {} : { from, p: String(rkSil(msg?.text || '') || (msg?.files?.length ? '📎 dosya' : msg?.embeds?.length ? 'kart' : 'görsel')).replace(/\s+/g, ' ').slice(0, 90) };
const stage = new Map(); // sahne odası: chId -> { speakers: Set, hands: Set }
const stageOf = ch => { if (!stage.has(ch)) stage.set(ch, { speakers: new Set(), hands: new Set() }); return stage.get(ch); };
const stageView = ch => { const st = stageOf(ch); return { speakers: [...st.speakers], hands: [...st.hands] }; };
const catOf = (s, c) => c.cat ? (s.categories || []).find(k => k.id === c.cat) : null;
const ovOf = (s, c) => { const k = catOf(s, c); return (c.sync && k ? k.perms : c.perms) || {}; };
function chPermWith(s, ov, n, key) {
  if (s.owner === n || can(s, n, 'manageChannels')) return true;
  if (key === 'send' && can(s, n, 'manageMessages')) return true;
  const def = k => k === 'manage' ? can(s, n, 'manageMessages') : k === 'mention' ? can(s, n, 'mentionEveryone') : k === 'muzikYonet' ? can(s, n, 'manageMusic') || can(s, n, 'voiceMove') : true;
  const val = k => { let v = def(k); const e = ovGet(ov['@everyone'], k); if (e !== undefined) v = e;
    const rs = s.memberRoles?.[n] || [];
    if (rs.some(r => ovGet(ov[r], k) === false)) v = false;
    if (rs.some(r => ovGet(ov[r], k) === true)) v = true;
    const u = ovGet(ov['u:' + n], k); if (u !== undefined) v = u;
    return v; };
  if (!val('view')) return false;
  return key === 'view' ? true : val(key);
}
const chPerm = (s, c, n, key) => {
  if (key === 'speak' && c.type === 'stage') return s.owner === n || can(s, n, 'manageChannels') || chPermWith(s, ovOf(s, c), n, 'manage') || !!stage.get(c.id)?.speakers.has(n);
  return chPermWith(s, ovOf(s, c), n, key) || (key === 'view' && (c.allowUsers || []).includes(n));
};
const seesChannel = (s, c, n) => chPerm(s, c, n, 'view');
// Bir kişinin bir odadaki bütün izinleri: chPerm ile aynı sonuç, ama yetki kümesi ve rol listesi bir kez hesaplanır
// (oda görünümünde 16 izin × her biri için yetki kümesi baştan kuruluyordu; büyük sunucuda her 'servers' yayınının çoğu buydu).
function chPermFn(s, c, n, perms) {
  const ov = ovOf(s, c), P = perms || permsOf(s, n), canP = k => P.has(k);
  const big = s.owner === n || canP('manageChannels'), rs = s.memberRoles?.[n] || [];
  const def = k => k === 'manage' ? canP('manageMessages') : k === 'mention' ? canP('mentionEveryone') : k === 'muzikYonet' ? canP('manageMusic') || canP('voiceMove') : true;
  const val = k => { let v = def(k); const e = ovGet(ov['@everyone'], k); if (e !== undefined) v = e;
    if (rs.some(r => ovGet(ov[r], k) === false)) v = false;
    if (rs.some(r => ovGet(ov[r], k) === true)) v = true;
    const u = ovGet(ov['u:' + n], k); if (u !== undefined) v = u;
    return v; };
  let gor; const withK = key => { if (big) return true; if (key === 'send' && canP('manageMessages')) return true; if (gor === undefined) gor = !!val('view'); if (!gor) return false; return key === 'view' ? true : val(key); };
  return key => key === 'speak' && c.type === 'stage' ? s.owner === n || canP('manageChannels') || withK('manage') || !!stage.get(c.id)?.speakers.has(n)
    : withK(key) || (key === 'view' && (c.allowUsers || []).includes(n));
}
function cleanPerms(s, p) {
  const out = {};
  if (!p || typeof p !== 'object') return out;
  for (const [t, v] of Object.entries(p)) {
    if (t !== '@everyone' && !s.customRoles.some(r => r.id === t) && !(t.startsWith('u:') && db.users[t.slice(2)] && (s.public || s.members.includes(t.slice(2))))) continue;
    const o = {}; for (const k of CH_KEYS) if (v?.[k] === true || v?.[k] === false) o[k] = v[k];
    if (Object.keys(o).length) out[t] = o;
  }
  return out;
}
const PERM_TR = { view: 'görme', send: 'yazma', history: 'geçmişi okuma', connect: 'bağlanma', attach: 'dosya', embed: 'bağlantı ve GIF', react: 'tepki', mention: '@herkes', apps: 'anket ve oyun', thread: 'yanıt dizisi', manage: 'mesaj yönetimi', video: 'kamera', stream: 'ekran paylaşma', speak: 'konuşma' , muzik: 'şarkı ekleme', muzikYonet: 'müziği yönetme'};
function permDiff(s, a = {}, b = {}) {
  const nm = t => t === '@everyone' ? '@herkes' : t.startsWith('u:') ? t.slice(2) : (s.customRoles.find(r => r.id === t)?.name || '?');
  const out = [];
  for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) for (const k of CH_KEYS) {
    const x = a[t]?.[k], y = b[t]?.[k];
    if (x !== y) out.push(`${nm(t)} ${PERM_TR[k]} ${y === true ? '✓' : y === false ? '✗' : '⧸'}`);
  }
  return out.slice(0, 6).join(', ') + (out.length > 6 ? ` +${out.length - 6}` : '');
}
// Eski "kategori adı / özel / salt okunur" verisini yeni modele taşı
function migrateCats(s) {
  if (s.categories) return;
  s.categories = [];
  const byName = {}, hasCats = s.channels.some(c => c.category);
  for (const c of s.channels) {
    c.type ||= 'text';
    const nm = c.category || (hasCats ? null : c.type === 'voice' ? 'Sesli odalar' : 'Yazılı odalar');
    if (nm) { if (!byName[nm]) { byName[nm] = { id: id(), name: nm, perms: {} }; s.categories.push(byName[nm]); } c.cat = byName[nm].id; }
    delete c.category;
    c.perms ||= {};
    if (c.private) { c.perms['@everyone'] = { ...c.perms['@everyone'], view: false }; for (const r of c.allow || []) c.perms[r] = { ...c.perms[r], view: true }; }
    if (c.readonly) c.perms['@everyone'] = { ...c.perms['@everyone'], send: false };
    delete c.private; delete c.readonly; delete c.allow;
    c.sync = !Object.keys(c.perms).length && !!c.cat;
  }
  // düzen: kategorisizler üstte, sonra kategori sırasıyla
  s.channels = [...s.channels.filter(c => !c.cat), ...s.categories.flatMap(k => s.channels.filter(c => c.cat === k.id))];
}
// Oda görünümü (izleyene göre)
const everyoneDenied = (ov, k) => ov['@everyone']?.[k] === false;
// Oda izin ayarları bot görünümü: [{ hedef, tur: 'herkes'|'rol'|'kisi', izin: { view: false, ... } }]
const ovView = ov => Object.entries(ov || {}).map(([k, v]) => k === '@everyone' ? { hedef: 'herkes', tur: 'herkes', izin: v } : k.startsWith('u:') ? { hedef: k.slice(2), tur: 'kisi', id: db.users[k.slice(2)] ? uidOf(db.users[k.slice(2)]) : null, izin: v } : { hedef: k, tur: 'rol', izin: v });
// Görme izni kısıtlı odayı kimler görebiliyor? Herkese açık (çok üyeli) sunucuda da hızlı olsun diye 2 sn önbellek
const viewersCache = new Map();
function viewersOf(s, c) {
  const k = s.id + '|' + c.id, hit = viewersCache.get(k), now = Date.now();
  if (hit && now - hit.t < 2000) return hit.v;
  const v = membersOf(s).filter(n => seesChannel(s, c, n)); viewersCache.set(k, { t: now, v }); return v;
}
// Oda simgesi (test: sadece etiket testindeki sunucular, yani şimdilik Kanka HQ). c.icon: emoji | ':ozelEmoji:' | '/uploads/...'
const CHICON = {
  allowed: s => TAG.allowedServer(s) || perkOn(s, 'chIcon'),
  EMO_RE: /^(?=.*\p{Extended_Pictographic}|.*\p{Regional_Indicator}|.*\u20e3)[\p{Extended_Pictographic}\p{Emoji_Component}\p{Regional_Indicator}\u200d\ufe0f\u20e3]+$/u,
  clean(s, v) {
    if (v === null || v === '' || v === undefined) return { ok: true, v: undefined };
    v = String(v).trim();
    if (UPLOAD_RE.test(v)) return { ok: true, v };
    const m = /^:([a-z0-9_]{2,24}):$/.exec(v); if (m) return s.emojis?.[m[1]] ? { ok: true, v } : { error: 'Bu özel emoji sunucuda yok' };
    if (v.length <= 24 && [...v].length <= 10 && CHICON.EMO_RE.test(v)) return { ok: true, v };
    return { error: 'Simge tek bir emoji, sunucunun özel emojisi ya da yüklenen bir resim olmalı' };
  },
  view(s, c) {
    if (!c.icon || !CHICON.allowed(s)) return null;
    if (c.icon.startsWith('/uploads/')) return { u: c.icon };
    const m = /^:([a-z0-9_]+):$/.exec(c.icon); if (m) return s.emojis?.[m[1]] ? { u: s.emojis[m[1]] } : null;
    return { e: c.icon };
  },
};
function chView(s, c, viewer, manager, perms) {
  const ov = ovOf(s, c), pf = viewer ? chPermFn(s, c, viewer, perms) : null;
  const P = k => pf ? pf(k) : true;
  const v = { id: c.id, name: c.name, type: c.type || 'text', cat: c.cat || null, sync: !!c.sync, icon: CHICON.view(s, c), color: c.color || null, color2: c.color2 || null, font: c.font || null, iconRaw: manager && CHICON.allowed(s) ? c.icon || null : undefined,
    topic: c.topic || '', slow: c.slow || 0, limit: c.limit || 0, bitrate: c.bitrate === 'studio' && !energyPerk(s, 'studio') ? 'high' : c.bitrate || 'std', news: !!c.news, followers: (c.followers || []).length,
    stage: c.type === 'stage' && stage.has(c.id) ? stageView(c.id) : undefined,
    canAttach: P('attach'), canReact: P('react'), canMention: P('mention'), canManage: P('manage'), canStream: P('stream'), canSpeak: P('speak'), canSound: P('soundboard'), canMuzik: P('muzik'), canMuzikYonet: P('muzikYonet'),
    canVideo: P('video'), canEmbed: P('embed'), canApps: P('apps'), canThread: P('thread'), canHistory: P('history'),
    private: everyoneDenied(ov, 'view'), ann: everyoneDenied(ov, 'send'), locked: voiceLike(c.type) && everyoneDenied(ov, 'connect'),
    readonly: viewer ? !P('send') : false, canConnect: viewer ? P('connect') : true,
    ticket: c.ticket ? { no: c.ticket.no, by: c.ticket.by, claimedBy: c.ticket.claimedBy || null, closed: !!c.ticket.closedAt } : undefined };
  if (manager) v.perms = c.perms || {};
  // Görme izni kısıtlı odada üye listesi sadece odayı görebilenleri göstersin
  if (c.allowUsers?.length || Object.values(ov).some(o => o && o.view !== undefined)) v.viewers = viewersOf(s, c);
  return v;
}
for (const s of db.servers) migrateCats(s);
// Resmi sunucu düzeni (bir kez uygulanır). Var olan odalar silinmez: adı eşleşen oda yerinde kullanılır, eksikler eklenir.
(function hqLayout() {
  const s = srvById('s1'); if (!s || s.hqLayoutV1) return;
  const RO = { '@everyone': { send: false } };
  const PLAN = [
    ['📌 BAŞLARKEN', [
      ['kurallar', 'text', 'Okumadan geçme. Kısa, söz.', RO, ['kurallar']],
      ['duyurular', 'text', 'Kanka\'daki yenilikler ve duyurular', RO, ['duyurular']],
      ['nasıl-kullanılır', 'text', 'Telefonda, masaüstünde ve tarayıcıda Kanka', RO, ['nasıl-kullanılır']],
    ]],
    ['💬 SOHBET', [
      ['genel', 'text', 'Her şeyden konuş. Hoş geldin kanka!', null, ['genel']],
      ['tanışma', 'text', 'Kendini tanıt: adın, oynadığın oyunlar, nereden geldin', null, ['tanışma', 'tanisma']],
      ['medya', 'text', 'Ekran görüntüleri, klipler, capsler', null, ['medya']],
    ]],
    ['🎮 OYUN', [
      ['oyun', 'text', 'Oyun sohbeti', null, ['oyun']],
      ['takım-arıyorum', 'text', 'Oyun, rank ve saat yaz; takımını bul', null, ['takım-arıyorum', 'takim-ariyorum']],
      ['Oyun Odası 1', 'voice', '', null, ['oyun odası 1']],
      ['Oyun Odası 2', 'voice', '', null, ['oyun odası 2']],
    ]],
    ['🧪 GELİŞTİRME', [
      ['yorumlarla-yapıyorum', 'text', 'Ne eklenmeli? Yaz, en çok tepki alan fikir sıradaki videoda yapılıyor', null, ['yorumlarla-yapıyorum', 'fikirler', 'öneriler']],
      ['hata-bildir', 'text', 'Bir şey bozuksa buraya: ne yaptın, ne oldu, telefon mu bilgisayar mı', null, ['hata-bildir', 'hatalar', 'bug']],
    ]],
    ['🔊 SESLİ', [
      ['Sohbet', 'voice', '', null, ['sohbet']],
      ['Müzik', 'voice', '', null, ['müzik']],
    ]],
  ];
  const norm = x => String(x || '').toLocaleLowerCase('tr').trim();
  const used = new Set(), cats = [], ordered = [];
  for (const [catName, chans] of PLAN) {
    let k = s.categories.find(x => norm(x.name).replace(/^[^a-zçğıöşü]+/u, '') === norm(catName).replace(/^[^a-zçğıöşü]+/u, ''));
    if (!k) k = { id: id(), name: catName, perms: {} }; else k.name = catName;
    cats.push(k);
    for (const [name, type, topic, perms, alias] of chans) {
      let c = s.channels.find(x => !used.has(x) && (x.type || 'text') === type && alias.includes(norm(x.name)));
      if (!c) c = { id: id(), name, type, perms: {}, sync: true };
      used.add(c); c.cat = k.id;
      if (topic && !c.topic) c.topic = topic;
      if (perms) { c.perms = { ...(c.perms || {}), '@everyone': { ...(c.perms?.['@everyone'] || {}), ...perms['@everyone'] } }; c.sync = false; }
      if (name === 'duyurular') c.news = true;
      ordered.push(c);
    }
  }
  const rest = s.channels.filter(c => !used.has(c)); // planda olmayan odalar korunur, sohbet kategorisinin sonuna
  const chat = cats[1];
  for (const c of rest) { if (!c.cat || !cats.some(k => k.id === c.cat)) c.cat = (s.categories.find(k => k.id === c.cat) ? c.cat : chat.id); }
  s.categories = [...cats, ...s.categories.filter(k => !cats.includes(k) && rest.some(c => c.cat === k.id))];
  s.channels = s.categories.flatMap(k => [...ordered, ...rest].filter(c => c.cat === k.id));
  // Kurallar ve nasıl kullanılır odalarına ilk mesajlar (oda boşsa)
  const owner = s.owner && db.users[s.owner];
  const post = (name, text) => {
    const c = s.channels.find(x => x.name === name); if (!c || !owner || (msgRaw[c.id] || []).length) return;
    (db.messages[c.id] ||= []).push({ id: id(), author: owner.name, color: owner.color, time: Date.now(), kind: 'text', text, reactions: {} });
  };
  post('kurallar', [
    '**Kanka HQ kuralları** 🦝',
    '1. Saygı. Hakaret, taciz, nefret söylemi yok.',
    '2. Spam ve reklam yok. Sunucu davetini sormadan atma.',
    '3. +18, şiddet ve yasa dışı içerik yok.',
    '4. Kimsenin kişisel bilgisini paylaşma.',
    '5. Hata bulursan #hata-bildir, fikrin varsa #yorumlarla-yapıyorum.',
    'Kurallara uymayan uyarılır, tekrar ederse çıkarılır. İyi sohbetler kanka!',
  ].join('\n'));
  post('nasıl-kullanılır', [
    '**Kanka\'yı nereden kullanırım?**',
    '📱 **Telefon:** kankahq.com\'u tarayıcıda aç → Paylaş → "Ana Ekrana Ekle". Uygulama gibi açılır, bildirim gelir.',
    '💻 **Bilgisayar:** Tarayıcıdan kankahq.com ya da masaüstü uygulaması.',
    '🎙️ **Sesli oda:** Soldaki 🔊 odalara tıkla, bağlan. Ekran paylaşımı da orada.',
  ].join('\n'));
  s.hqLayoutV1 = true; save();
})();
// App Store incelemesi (6 Aralık 2026): Kanka HQ'da incelemecinin gördüğü "beta" ifadeleri (kategori adı, oda konusu, nasıl-kullanılır notu) bir kez sadeleşir
(function hqIos() {
  const s = srvById('s1'); if (!s || s.hqIosV1) return; s.hqIosV1 = true;
  for (const k of s.categories || []) if (/^\s*(?:🧪)?\s*BETA\s*$/iu.test(k.name)) k.name = '🧪 GELİŞTİRME';
  for (const c of s.channels) if (c.topic === 'Kanka\'daki yenilikler ve beta haberleri') c.topic = 'Kanka\'daki yenilikler ve duyurular';
  const n = s.channels.find(c => c.name === 'nasıl-kullanılır');
  for (const m of (n && db.messages[n.id]) || []) if (typeof m.text === 'string' && m.text.includes('🧪 **Beta:**')) m.text = m.text.split('\n').filter(l => !l.startsWith('🧪 **Beta:**')).join('\n');
  save();
})();
// ---------- Sunucu şablonları ----------
const MOD = ['manageChannels', 'manageMessages', 'kick', 'timeout', 'mentionEveryone'];
const TEMPLATES = {
  bos: { channels: [{ n: 'genel' }, { n: 'Sohbet', v: 1 }] },
  oyun: {
    roles: [{ name: 'Kaptan', color: '#ff4655', perms: MOD, hoist: true }, { name: 'Takım', color: '#4aa8ff', perms: [], hoist: true }],
    channels: [{ n: 'duyurular', cat: 'Bilgi', ro: 1 }, { n: 'kurallar', cat: 'Bilgi', ro: 1 }, { n: 'genel', cat: 'Sohbet' }, { n: 'klip-ve-ekran', cat: 'Sohbet' }, { n: 'takım-arıyorum', cat: 'Sohbet' },
      { n: 'strateji', cat: 'Takım', priv: ['Kaptan', 'Takım'] }, { n: 'Lobi', cat: 'Sesli', v: 1 }, { n: 'Maç 1', cat: 'Sesli', v: 1 }, { n: 'Maç 2', cat: 'Sesli', v: 1 }, { n: 'AFK', cat: 'Sesli', v: 1 }],
    welcome: { message: 'Takıma hoş geldin! Önce kuralları oku, sonra #takım-arıyorum odasında kendini tanıt.', rules: ['Küfür, hakaret ve taciz yok.', 'Hile, hile satışı ve hesap paylaşımı yasak.', 'Spam ve izinsiz reklam yapma.', 'Maç sırasında sesli odada sessiz olmaya özen göster.'],
      channels: [['duyurular', 'Turnuva ve maç saatleri'], ['takım-arıyorum', 'Kendini tanıt, takım bul'], ['klip-ve-ekran', 'En iyi anlarını paylaş']] } },
  arkadas: {
    roles: [{ name: 'Kanka', color: '#ffb347', perms: [], hoist: false }],
    channels: [{ n: 'genel', cat: 'Takılma' }, { n: 'mimler', cat: 'Takılma' }, { n: 'fotoğraflar', cat: 'Takılma' }, { n: 'planlar', cat: 'Takılma' }, { n: 'müzik', cat: 'Takılma' },
      { n: 'Muhabbet', cat: 'Sesli', v: 1 }, { n: 'Oyun', cat: 'Sesli', v: 1 }, { n: 'Film gecesi', cat: 'Sesli', v: 1 }] },
  okul: {
    roles: [{ name: 'Öğretmen', color: '#2fd3c3', perms: MOD, hoist: true }, { name: 'Sınıf başkanı', color: '#b07cff', perms: ['manageMessages', 'mentionEveryone'], hoist: true }],
    channels: [{ n: 'duyurular', cat: 'Okul', ro: 1 }, { n: 'ödevler', cat: 'Okul' }, { n: 'sınav-takvimi', cat: 'Okul', ro: 1 }, { n: 'soru-cevap', cat: 'Dersler' }, { n: 'notlar', cat: 'Dersler' }, { n: 'sohbet', cat: 'Teneffüs' },
      { n: 'Etüt', cat: 'Sesli', v: 1 }, { n: 'Grup çalışması', cat: 'Sesli', v: 1 }],
    welcome: { message: 'Sınıfımıza hoş geldin! Duyuruları takip et, takıldığın soruları #soru-cevap odasına yaz.', rules: ['Birbirimize saygılı olalım.', 'Ödev cevaplarını doğrudan paylaşma, birbirine yardım et.', 'Ders dışı konular için #sohbet odasını kullan.'],
      channels: [['duyurular', 'Okul ve ders duyuruları'], ['ödevler', 'Teslim tarihleri ve ödevler'], ['soru-cevap', 'Takıldığın yerleri sor']] } },
  robrun: {
    roles: [{ name: 'Patron', color: '#f5c542', perms: MOD, hoist: true, icon: '👑' }, { name: 'Sağ Kol', color: '#ff6b3d', perms: ['manageMessages', 'mentionEveryone', 'timeout'], hoist: true, icon: '🗝️' },
      { name: 'Tetikçi', color: '#ff3b5c', perms: [], hoist: true, icon: '🎯' }, { name: 'Şoför', color: '#3dd6ff', perms: [], hoist: true, icon: '🏎️' },
      { name: 'Hacker', color: '#7dff6b', perms: [], hoist: true, icon: '💻' }, { name: 'Çaylak', color: '#a7a3b8', perms: [], hoist: true, icon: '🐣' }],
    channels: [{ n: 'aile-kuralları', cat: 'Karargâh', ro: 1 }, { n: 'duyurular', cat: 'Karargâh', ro: 1 }, { n: 'genel', cat: 'Sokak' }, { n: 'ganimet', cat: 'Sokak' }, { n: 'klipler', cat: 'Sokak' }, { n: 'ihbar-hattı', cat: 'Sokak' },
      { n: 'soygun-planı', cat: 'Aile içi', priv: ['Patron', 'Sağ Kol', 'Tetikçi', 'Şoför', 'Hacker'] }, { n: 'Sığınak', cat: 'Sesli', v: 1 }, { n: 'Soygun', cat: 'Sesli', v: 1 }, { n: 'Kaçış Aracı', cat: 'Sesli', v: 1 }, { n: 'Nezarethane', cat: 'Sesli', v: 1 }],
    welcome: { message: 'Aileye hoş geldin. Çaylak olarak başlarsın; sadakatini gösteren yükselir. Önce kuralları oku.', rules: ['Aile içinde konuşulan aile içinde kalır.', 'Ganimet adil bölünür, kimse kimseyi satmaz.', 'Soygun sırasında seste sadece plan konuşulur.', 'Hile ve hile satışı yapan aileden atılır.'],
      channels: [['genel', 'Sokağın nabzı'], ['ganimet', 'Vurgunları paylaş'], ['klipler', 'En iyi kaçışlar']] } },
  // Albion Online guild'i (Farchas'ın isteğiyle): rütbeler, ZvZ / gank / dungeon / toplama odaları, loot bölüşümü, başvuru
  albion: {
    roles: [{ name: 'Guild Master', color: '#f5c542', perms: [...MOD, 'manageRoles', 'ban', 'voiceMute', 'voiceMove', 'pinMessages'], hoist: true, icon: '👑' },
      { name: 'Right Hand', color: '#ff6b3d', perms: [...MOD, 'voiceMute', 'voiceMove', 'pinMessages'], hoist: true, icon: '🗡️' },
      { name: 'Left Hand', color: '#ff9f43', perms: [...MOD, 'voiceMute', 'voiceMove', 'pinMessages'], hoist: true, icon: '🛡️' },
      { name: 'Recruiter', color: '#4aa8ff', perms: ['manageMessages', 'kick', 'mentionEveryone'], hoist: true, icon: '📜' },
      { name: 'Sentinel', color: '#4cc38a', perms: [], hoist: true, icon: '⚔️' },
      { name: 'Çaylak', color: '#a7a3b8', perms: [], hoist: true, icon: '🐣' }],
    channels: [{ n: 'duyurular', cat: 'Guild', ro: 1 }, { n: 'kurallar', cat: 'Guild', ro: 1 }, { n: 'etkinlik-takvimi', cat: 'Guild', ro: 1 },
      { n: 'genel', cat: 'Sohbet' }, { n: 'build-paylaşım', cat: 'Sohbet' }, { n: 'market-ve-fiyatlar', cat: 'Sohbet' }, { n: 'loot-ve-split', cat: 'Sohbet' }, { n: 'klipler', cat: 'Sohbet' },
      { n: 'başvuru', cat: 'Katıl' }, { n: 'zvz-çağrı', cat: 'Savaş', priv: ['Guild Master', 'Right Hand', 'Left Hand', 'Recruiter', 'Sentinel'] },
      { n: 'yönetim', cat: 'Yönetim', priv: ['Guild Master', 'Right Hand', 'Left Hand'] },
      { n: 'Lobi', cat: 'Sesli', v: 1 }, { n: 'ZvZ', cat: 'Sesli', v: 1 }, { n: 'Gank', cat: 'Sesli', v: 1 }, { n: 'Dungeon', cat: 'Sesli', v: 1 }, { n: 'Toplama', cat: 'Sesli', v: 1 }, { n: 'AFK', cat: 'Sesli', v: 1 }],
    welcome: { message: 'Guild\'e hoş geldin! Çaylak olarak başlarsın. Kuralları oku, katılmak için #başvuru odasına karakter adını ve oynadığın rolü yaz.', rules: ['Guild üyelerine ve diğer oyunculara saygılı ol.', 'Loot adil bölünür, split kurallarına uy.', 'ZvZ çağrısında seste sadece çağrıyı yapan konuşur.', 'Hile, bot ve hesap paylaşımı yasak.'],
      channels: [['başvuru', 'Karakter adın ve rolün'], ['build-paylaşım', 'Build ve setler'], ['loot-ve-split', 'Ganimet bölüşümü']] } },
  topluluk: {
    roles: [{ name: 'Moderatör', color: '#4cc38a', perms: MOD, hoist: true }, { name: 'Destekçi', color: '#ff6b9a', perms: [], hoist: true }],
    channels: [{ n: 'duyurular', cat: 'Başla', ro: 1 }, { n: 'kurallar', cat: 'Başla', ro: 1 }, { n: 'kendini-tanıt', cat: 'Başla' }, { n: 'genel', cat: 'Topluluk' }, { n: 'öneriler', cat: 'Topluluk' }, { n: 'paylaşımlar', cat: 'Topluluk' },
      { n: 'mod-odası', cat: 'Yönetim', priv: ['Moderatör'] }, { n: 'Sohbet', cat: 'Sesli', v: 1 }, { n: 'Etkinlik', cat: 'Sesli', v: 1 }],
    welcome: { message: 'Topluluğumuza hoş geldin! Kuralları kabul ettikten sonra #kendini-tanıt odasında selam ver.', rules: ['Herkese saygılı ol, ayrımcılık ve nefret söylemi yok.', 'Spam, izinsiz reklam ve davet linki paylaşma.', 'Konuya uygun odayı kullan.', 'Moderatörlerin uyarılarına uy.'],
      channels: [['kendini-tanıt', 'Kendinden bahset'], ['genel', 'Ana sohbet'], ['öneriler', 'Fikirlerini paylaş']] } },
};
// Kanka'nın kendi şablonları mevcut sunucuya da uygulanabilir: Discord şablonuyla aynı biçime çevrilir (dcMerge kullanır)
const TPL_NAMES = { arkadas: 'Arkadaş grubu', oyun: 'Oyun ekibi', robrun: 'Rob Run ailesi', albion: 'Albion guild\'i', okul: 'Okul / sınıf', topluluk: 'Topluluk' };
function builtinConvert(key) {
  const tpl = Object.hasOwn(TPL_NAMES, key) && TEMPLATES[key]; if (!tpl) return null;
  const s = { customRoles: (tpl.roles || []).map(r => ({ id: id(), ...r, perms: [...(r.perms || [])] })), channels: [] };
  for (const c of tpl.channels) {
    const ch = { id: id(), name: c.n, type: c.v ? 'voice' : 'text' };
    if (c.cat) ch.category = c.cat; if (c.ro) ch.readonly = true;
    if (c.priv) { ch.private = true; ch.allow = s.customRoles.filter(r => c.priv.includes(r.name)).map(r => r.id); }
    s.channels.push(ch);
  }
  migrateCats(s);
  return { name: TPL_NAMES[key], roles: s.customRoles, categories: s.categories, channels: s.channels, afk: null, skipped: [], lockChannels: false, welcome: tpl.welcome || null };
}
const CATS = ['Oyun', 'Sohbet', 'Müzik', 'Eğitim', 'Yazılım', 'Anime', 'Film ve dizi', 'Spor', 'Sanat', 'Diğer'];
// ---------- Discord şablonundan sunucu kurma ----------
// discord.new/KOD linkindeki şablonu Discord'un açık API'sinden okur; odalar, kategoriler, roller ve izinler Kanka modeline çevrilir
const DC_PERM_BITS = { administrator: 3n, manageWebhooks: 29n, pinMessages: 13n, slowBypass: 13n, manageServer: 5n, manageRoles: 28n, manageChannels: 4n, manageEmojis: 30n, viewAudit: 7n, manageMessages: 13n, mentionEveryone: 17n, kick: 1n, ban: 2n, timeout: 40n, voiceMute: 22n, voiceMove: 24n, manageSounds: 30n, manageMusic: 24n };
const DC_CH_BITS = { view: 10n, send: 11n, history: 16n, connect: 20n, attach: 15n, embed: 14n, react: 6n, mention: 17n, apps: 39n, thread: 38n, manage: 13n, video: 9n, stream: 9n, speak: 21n };
const DC_TYPES = { 0: 'text', 2: 'voice', 5: 'text', 13: 'stage', 15: 'forum' };
const DC_TYPE_TR = { 14: 'rehber odası', 16: 'medya odası' };
const SLOW_STEPS = [0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 3600];
const nearest = (list, x) => list.reduce((a, b) => Math.abs(b - x) < Math.abs(a - x) ? b : a);
function dcCode(link) {
  const s = String(link ?? '').trim();
  const m = s.includes('/') ? s.match(/(?:discord\.new|discord(?:app)?\.com\/template)\/([A-Za-z0-9]{2,32})/i) : s.match(/^([A-Za-z0-9]{2,32})$/);
  return m ? m[1] : null;
}
const dcCache = new Map();
async function dcFetch(code) {
  const hit = dcCache.get(code); if (hit && Date.now() - hit.t < 600e3) return hit.v;
  let r;
  try { r = await fetch('https://discord.com/api/v10/guilds/templates/' + encodeURIComponent(code), { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'KankaChat (https://kankahq.com, 1.0)' } }); }
  catch { return { error: 'Şablona ulaşılamadı, biraz sonra tekrar dene' }; }
  if (r.status === 404) return { error: 'Şablon bulunamadı. Linkin doğru olduğundan ve şablonun silinmediğinden emin ol.' };
  if (r.status === 429) return { error: 'Şablon servisi şu an yoğun, bir dakika sonra tekrar dene' };
  if (!r.ok) return { error: `Şablon okunamadı (${r.status})` };
  const d = await r.json().catch(() => null);
  if (!d?.serialized_source_guild) return { error: 'Şablon okunamadı' };
  const v = { code, name: d.name || '', guild: d.serialized_source_guild };
  dcCache.set(code, { t: Date.now(), v }); if (dcCache.size > 200) dcCache.delete(dcCache.keys().next().value);
  return v;
}
function dcConvert(t) {
  const g = t.guild || {}, skipped = [];
  const big = v => { try { return BigInt(v || 0); } catch { return 0n; } };
  const has = (p, b) => ((p >> b) & 1n) === 1n;
  const allRoles = Array.isArray(g.roles) ? g.roles : [];
  const everyone = allRoles.find(r => String(r.id) === '0') || allRoles.find(r => r.name === '@everyone');
  const evP = big(everyone?.permissions);
  // Discord şablonunda roller alttan üste sıralı; Kanka'da ilk rol en yüksek
  const src = allRoles.filter(r => r !== everyone).reverse();
  if (src.length > MAX_ROLES) skipped.push(`${src.length - MAX_ROLES} rol (en fazla ${MAX_ROLES} rol olabilir)`);
  if (src.some(r => r.icon && !r.unicode_emoji)) skipped.push('rol resim simgeleri');
  const roleMap = new Map();
  const roles = src.slice(0, MAX_ROLES).map(r => {
    const p = big(r.permissions), admin = has(p, 3n);
    const color = r.color ? '#' + (Number(r.color) & 0xffffff).toString(16).padStart(6, '0') : '#99aab5';
    const icon = r.unicode_emoji ? [...clean(r.unicode_emoji, 16)].slice(0, 2).join('') : null;
    const kr = { id: id(), name: clean(r.name, 30) || 'rol', color, perms: PERMS.filter(k => admin || has(p, DC_PERM_BITS[k])), hoist: !!r.hoist, icon, mentionable: !!r.mentionable };
    roleMap.set(String(r.id), { kr, p, admin });
    return kr;
  });
  let memberOv = false;
  const BASE_KEYS = ['view', 'send', 'history', 'connect', 'attach', 'embed', 'react', 'apps', 'thread', 'video', 'stream', 'speak', 'soundboard', 'muzik']; // Kanka'da varsayılanı "açık" olanlar
  const conv = ows => {
    const list = Array.isArray(ows) ? ows : [], out = {}, ev = {};
    if (list.some(o => o.type === 1)) memberOv = true;
    const evo = list.find(o => o.type === 0 && everyone && String(o.id) === String(everyone.id));
    const baseOff = new Set();
    for (const [k, b] of Object.entries(DC_CH_BITS)) {
      const allow = evo && has(big(evo.allow), b), deny = evo && has(big(evo.deny), b);
      if (allow) ev[k] = true;
      else if (deny) ev[k] = false;
      else if (BASE_KEYS.includes(k) && !has(evP, b) && !has(evP, 3n)) { ev[k] = false; baseOff.add(k); }
      else if (!BASE_KEYS.includes(k) && (has(evP, b) || has(evP, 3n))) ev[k] = true; // @everyone'ın sunucu genelindeki @herkes / mesaj yönetimi yetkisi
    }
    if (Object.keys(ev).length) out['@everyone'] = ev;
    for (const o of list) {
      if (o.type !== 0) continue; const m = roleMap.get(String(o.id)); if (!m) continue;
      const x = {}; for (const [k, b] of Object.entries(DC_CH_BITS)) { if (has(big(o.allow), b)) x[k] = true; else if (has(big(o.deny), b)) x[k] = false; }
      if (Object.keys(x).length) out[m.kr.id] = x;
    }
    // Sunucu genelinde @everyone'a kapalı ama rolde açık olan yetki odada role izin olarak yazılır
    // Odada bir rol bu yetkiyi yasaklıyorsa eklenmez: Kanka'da rol izni rol yasağını ezer, Discord'da ezmez
    const roleDenied = new Set(Object.entries(out).filter(([t]) => t !== '@everyone').flatMap(([, x]) => Object.keys(x).filter(k => x[k] === false)));
    for (const { kr, p, admin } of roleMap.values()) for (const k of baseOff) if (!admin && !roleDenied.has(k) && has(p, DC_CH_BITS[k]) && out[kr.id]?.[k] === undefined) (out[kr.id] ||= {})[k] = true;
    return out;
  };
  const canon = o => JSON.stringify(Object.keys(o).sort().map(t => [t, Object.keys(o[t]).sort().map(k => [k, o[t][k]])]));
  const chans = (Array.isArray(g.channels) ? g.channels : []).slice().sort((a, b) => (a.position || 0) - (b.position || 0) || (a.id || 0) - (b.id || 0));
  const categories = [], catMap = new Map();
  const srcCats = chans.filter(c => c.type === 4);
  if (srcCats.length > 50) skipped.push(`${srcCats.length - 50} kategori (en fazla 50)`);
  for (const c of srcCats.slice(0, 50)) { const k = { id: id(), name: clean(c.name, 30) || 'Kategori', perms: conv(c.permission_overwrites) }; categories.push(k); catMap.set(String(c.id), k); }
  const items = [], unsupported = {}; let over = 0, nsfw = 0;
  for (const c of chans) {
    if (c.type === 4) continue;
    const type = DC_TYPES[c.type];
    if (!type) { const nm = DC_TYPE_TR[c.type] || 'desteklenmeyen oda'; unsupported[nm] = (unsupported[nm] || 0) + 1; continue; }
    if (items.length >= 200) { over++; continue; }
    if (c.nsfw) nsfw++;
    let name = clean(c.name, 30); if (type === 'text' || type === 'forum') name = name.toLowerCase().replace(/\s+/g, '-');
    if (!name) name = voiceLike(type) ? 'Sesli' : 'oda';
    const k = c.parent_id != null ? catMap.get(String(c.parent_id)) || null : null;
    const perms = conv(c.permission_overwrites), sync = !!k && canon(perms) === canon(k.perms);
    const ch = { id: id(), name, type, perms: sync ? {} : perms, sync };
    if (k) ch.cat = k.id;
    const topic = clean(c.topic, 160); if (topic) ch.topic = topic; else if (type === 'stage') ch.topic = 'Sahne';
    if (c.rate_limit_per_user) ch.slow = nearest(SLOW_STEPS, c.rate_limit_per_user);
    if (voiceLike(type)) { if (c.user_limit) ch.limit = Math.min(99, c.user_limit); if ((c.bitrate || 0) > 64000) ch.bitrate = 'high'; }
    if (c.type === 5) ch.news = true;
    items.push({ ch, src: c, ci: k ? idxOf(categories, k) : -1 });
  }
  for (const [nm, n] of Object.entries(unsupported)) skipped.push(`${n} ${nm}`);
  if (over) skipped.push(`${over} oda (en fazla 200 oda olabilir)`);
  if (memberOv) skipped.push('kişiye özel oda izinleri');
  if (nsfw) skipped.push(`${nsfw} odanın yaş sınırı (NSFW) işareti`);
  // Discord düzeni: kategorisizler üstte; kategori içinde önce yazılı, sonra sesli odalar
  items.sort((a, b) => a.ci - b.ci || (voiceLike(a.ch.type) ? 1 : 0) - (voiceLike(b.ch.type) ? 1 : 0) || (a.src.position || 0) - (b.src.position || 0) || (a.src.id || 0) - (b.src.id || 0));
  const afkSrc = g.afk_channel_id != null && items.find(x => String(x.src.id) === String(g.afk_channel_id) && x.ch.type === 'voice');
  const afk = afkSrc ? { ch: afkSrc.ch.id, min: nearest([1, 5, 10, 15, 30, 60], (g.afk_timeout || 600) / 60) } : null;
  const sysSrc = g.system_channel_id != null && items.find(x => String(x.src.id) === String(g.system_channel_id) && (x.ch.type || 'text') === 'text');
  return { name: clean(t.name || g.name, 40), roles, categories, channels: items.map(x => x.ch), afk, sysCh: sysSrc ? sysSrc.ch.id : null, skipped, lockChannels: !has(evP, 4n) && !has(evP, 3n) };
}
function dcPreview(c, code) {
  const row = ch => ({ name: ch.name, type: ch.type, news: !!ch.news, private: ovOfPreview(c, ch) });
  return { code, name: c.name, roles: c.roles.map(r => ({ name: r.name, color: r.color, icon: r.icon, admin: r.perms.length === PERMS.length })),
    top: c.channels.filter(ch => !ch.cat).map(row),
    categories: c.categories.map(k => ({ name: k.name, channels: c.channels.filter(ch => ch.cat === k.id).map(row) })),
    counts: { channels: c.channels.length, categories: c.categories.length, roles: c.roles.length }, skipped: c.skipped };
}
const ovOfPreview = (c, ch) => { const k = ch.cat && c.categories.find(x => x.id === ch.cat); return (ch.sync && k ? k.perms : ch.perms)?.['@everyone']?.view === false; };
// ---------- Mevcut sunucuya şablon uygulama ----------
// Adı tutan kategori, aynı türde oda ve rol korunur (kimliği, mesajları, üye atamaları), izin ve ayarları şablondakiyle güncellenir.
// Şablondaki yeniler eklenir, hiçbir şey silinmez. Önceki düzen 24 saat geri alınabilir.
const TPL_UNDO_MS = 864e5;
const tplKey = n => String(n || '').toLocaleLowerCase('tr').trim().replace(/[\s_-]+/g, '-');
function dcMerge(s, c, who) {
  const copy = x => JSON.parse(JSON.stringify(x || []));
  // Sahip olmayan (Yönetici yetkili) uygulayınca: şablon kimseye "Yönetici" yetkisi veremez, uygulayandan yüksek ya da eşit rollere dokunamaz
  const top = !who || s.owner === who, myRank = top ? Infinity : rankOf(s, who);
  const lim = r => { r = JSON.parse(JSON.stringify(r)); if (!top) r.perms = (r.perms || []).filter(p => p !== 'administrator'); return r; };
  const roles = copy(s.customRoles), cats = copy(s.categories), chans = copy(s.channels);
  const view = { roles: r => ({ name: r.name, color: r.color }), categories: k => ({ name: k.name }), channels: ch => ({ name: ch.name, type: ch.type, news: !!ch.news }) };
  const diff = {}; for (const g of ['add', 'update', 'keep']) diff[g] = { roles: [], categories: [], channels: [] };
  const added = { roles: [], categories: [], channels: [] }, over = { roles: 0, categories: 0, channels: 0 };
  const put = (g, kind, x) => { diff[g][kind].push(view[kind](x)); if (g === 'add') added[kind].push(x.id); };
  // Yeni roller en alta eklenir: mevcut rollerin sırası ve üstünlüğü değişmez
  const rid = {}, usedR = new Set();
  for (const r0 of c.roles) {
    const r = lim(r0);
    const m = roles.find(x => !x.bot && !usedR.has(x) && tplKey(x.name) === tplKey(r.name));
    if (m && !top && myRank <= 1000 - s.customRoles.findIndex(x => x.id === m.id)) { usedR.add(m); put('keep', 'roles', m); continue; } // senden yüksek/eşit rol: olduğu gibi kalır, odalardaki izinlerine de dokunulmaz
    if (m) { usedR.add(m); rid[r.id] = m.id; Object.assign(m, { color: r.color, perms: r.perms, hoist: r.hoist, icon: r.icon, mentionable: r.mentionable }); put('update', 'roles', m); }
    else if (roles.length >= MAX_ROLES) over.roles++;
    else { roles.push(r); usedR.add(r); rid[r.id] = r.id; put('add', 'roles', r); }
  }
  // Şablonun izinleri sunucudaki rol kimliklerine çevrilir; şablonda geçmeyen rol ve kişilerin mevcut izinleri kalır
  const mapPerms = p => Object.fromEntries(Object.entries(p || {}).filter(([t]) => t === '@everyone' || rid[t]).map(([t, v]) => [t === '@everyone' ? t : rid[t], { ...v }]));
  const merged = (old, p) => ({ ...(old || {}), ...mapPerms(p) });
  const kid = {}, usedK = new Set(), tplCats = [];
  for (const k of c.categories) {
    const m = cats.find(x => !usedK.has(x) && tplKey(x.name) === tplKey(k.name));
    if (m) { usedK.add(m); kid[k.id] = m.id; m.perms = merged(m.perms, k.perms); tplCats.push(m); put('update', 'categories', m); }
    else if (cats.length >= 50) over.categories++;
    else { const n = { ...k, perms: mapPerms(k.perms) }; cats.push(n); usedK.add(n); kid[k.id] = n.id; tplCats.push(n); put('add', 'categories', n); }
  }
  const oldOv = Object.fromEntries(s.channels.map(ch => [ch.id, ovOf(s, ch)]));
  const cid = {}, usedC = new Set(), placed = [];
  for (const t of c.channels) {
    const cat = t.cat ? kid[t.cat] : undefined, tp = t.sync ? c.categories.find(k => k.id === t.cat)?.perms : t.perms;
    const m = chans.find(x => !usedC.has(x) && x.type === t.type && tplKey(x.name) === tplKey(t.name));
    let ch;
    if (m) {
      ch = m; put('update', 'channels', m);
      for (const f of ['slow', 'limit', 'bitrate']) if (t[f] !== undefined) m[f] = t[f]; else delete m[f];
      if (t.topic) m.topic = t.topic;
      if (t.news) m.news = true;
    } else if (chans.length >= 200) { over.channels++; continue; }
    else { ch = { ...t, perms: {} }; chans.push(ch); put('add', 'channels', ch); }
    usedC.add(ch); cid[t.id] = ch.id;
    if (cat) ch.cat = cat; else delete ch.cat;
    if (t.sync && cat) { ch.sync = true; ch.perms = {}; }
    else { ch.sync = false; ch.perms = m ? merged(oldOv[m.id], tp) : mapPerms(tp); }
    placed.push(ch);
  }
  // Düzen: önce şablondakiler şablon sırasıyla, sonra dokunulmayan mevcutlar kendi yerlerinde
  const rest = chans.filter(x => !usedC.has(x));
  const order = [...tplCats, ...cats.filter(k => !tplCats.includes(k))], catIds = new Set(order.map(k => k.id));
  const grp = k => [...placed, ...rest].filter(x => (x.cat && catIds.has(x.cat) ? x.cat : null) === k);
  const channels = [...grp(null), ...order.flatMap(k => grp(k.id))];
  for (const r of roles) if (!usedR.has(r) && !r.bot) put('keep', 'roles', r);
  for (const k of cats) if (!usedK.has(k)) put('keep', 'categories', k);
  for (const ch of rest) put('keep', 'channels', ch);
  const skipped = [...c.skipped];
  if (over.roles) skipped.push(`${over.roles} rol (sunucuda en fazla ${MAX_ROLES} rol olabilir)`);
  if (over.categories) skipped.push(`${over.categories} kategori (en fazla 50)`);
  if (over.channels) skipped.push(`${over.channels} oda (en fazla 200 oda olabilir)`);
  const afk = c.afk && cid[c.afk.ch] ? { ch: cid[c.afk.ch], min: c.afk.min } : s.afk || null;
  return { roles, categories: order, channels, afk, lockChannels: !!c.lockChannels, added, diff, skipped };
}

// ---------- Sunucu rozetleri ----------
// resmi: Kanka HQ · dogrulanmis/partner: site yöneticisi verir · topluluk: 15+ üye ve 7+ gün
// ---- Kanka ekibi: rütbeler ----
// owner: Kurucu (her şey + ekibi yönetir) · admin: Yönetici (her şey, ekip hariç) · isbirligi: İş Birliği Sorumlusu (partnerler, sunucu rozetleri,
// bot geliştiriciler ve botlar; şikayet/ceza yok) · mod: Moderatör (şikayet, uyarı, askıya alma) · destek: Rehber (şikayetleri görür, uyarır, üyelere yol gösterir)
// Not: 'destek' anahtarı eski kayıtlar bozulmasın diye aynı kaldı, görünen adı Rehber.
const STAFF_RANKS = { owner: 'Kurucu', admin: 'Yönetici', isbirligi: 'İş Birliği Sorumlusu', mod: 'Moderatör', destek: 'Rehber' };
const CO_OWNERS = new Set(['babayim']);
const isCoOwner = n => !!n && CO_OWNERS.has(String(n).toLowerCase());
const coOwnerNames = () => Object.keys(db.users || {}).filter(isCoOwner);
// Renkli yazı ([kırmızı]...[/]) Spark'a özel. Spark satışı açılana kadar kapalı: açmak için true yap (web ve telefon girişte okur).
const RENKLI_YAZI = true;
// Bildirim, gelen kutusu ve yanıt önizlemesinde renk etiketleri görünmesin: [kırmızı]yazı[/] -> yazı
const RK_ADLAR = new Set(['kirmizi', 'kırmızı', 'red', 'turuncu', 'orange', 'sari', 'sarı', 'yellow', 'yesil', 'yeşil', 'green', 'mavi', 'blue', 'mor', 'purple', 'pembe', 'pink', 'gri', 'gray', 'grey', 'gokkusagi', 'gökkuşağı', 'rainbow', 'parla', 'parlak', 'glow',
  // yazı tipleri (Spark): [imza]yazı[/] (önizleme ve bildirimlerde etiket görünmesin)
  'klasik', 'italik', 'kraliyet', 'yuvarlak', 'elyazısı', 'elyazisi', 'imza', 'kalem', 'retro', 'poster', 'çizgi', 'cizgi', 'piksel', 'siber', 'daktilo', 'geniş', 'genis', 'küçük', 'kucuk',
  'serif', 'italic', 'royal', 'rounded', 'script', 'signature', 'hand', 'comic', 'pixel', 'cyber', 'mono', 'typewriter', 'wide', 'smallcaps']);
const rkSil = t => String(t ?? '').replace(/\[\/?(#[0-9A-Fa-f]{6}|#[0-9A-Fa-f]{3}|[A-Za-zÇĞİÖŞÜçğıöşü]*)\]/g, (m, w) => !w || w.startsWith('#') || RK_ADLAR.has(w.toLocaleLowerCase('tr')) ? '' : m);
const staffRank = n => !n || !db.users?.[n] ? null : (srvById('s1')?.owner === n || isCoOwner(n)) ? 'owner' : db.staff?.[n]?.rank || ((db.siteAdmins || []).includes(n) ? 'admin' : null);
const siteAdmin = n => ['owner', 'admin'].includes(staffRank(n));
const siteMod = n => !!staffRank(n);
const ALL_STAFF = ['owner', 'admin', 'isbirligi', 'mod', 'destek'], MOD_STAFF = ['owner', 'admin', 'mod', 'destek'];
const STAFF_CAN = { warn: MOD_STAFF, reports: MOD_STAFF, lookup: ALL_STAFF, isbirligi: ['owner', 'admin', 'isbirligi'], suspend: ['owner', 'admin', 'mod'], ban: ['owner', 'admin'], del: ['owner', 'admin'], email: ['owner', 'admin'], reset: ['owner', 'admin'] };
const canStaff = (n, act) => (STAFF_CAN[act] || []).includes(staffRank(n));
const staffList = () => [...new Set([srvById('s1')?.owner, ...coOwnerNames(), ...Object.keys(db.staff || {}), ...(db.siteAdmins || [])])].filter(n => n && db.users[n] && staffRank(n));
function staffLog(by, action, target, detail) { (db.staffLog ||= []).unshift({ at: Date.now(), by, action, target: target || null, detail: String(detail || '').slice(0, 200) }); if (db.staffLog.length > 1500) db.staffLog.length = 1500; }
const isBanned = u => { if (!u?.siteBan) return false; if (u.siteBan.until && u.siteBan.until < Date.now()) { delete u.siteBan; save(); return false; } return true; };
// Yıldız: kademelerin sonu (şartlı başvuru). Partner: ekibin elle seçtiği iş birlikleri (şartsız). Partner, Yıldız'ın tüm ayrıcalıklarını da alır.
const isStar = s => !!(s?.badges?.yildiz || s?.badges?.partner);
setTimeout(() => { try { // eski partnerler Yıldız da olsun, bekleyen partner başvuruları Yıldız başvurusuna dönsün
  let ch = false; for (const x of db.servers) if (x.badges?.partner && !x.badges.yildiz) { x.badges.yildiz = { ...x.badges.partner }; ch = true; }
  for (const A of Object.values(db.srvApps || {})) if (A.partner && !A.yildiz) { A.yildiz = A.partner; delete A.partner; ch = true; }
  if (ch) save(); partnerPerks(); } catch (e) { console.error('[yildiz]', e.message); } }, 4000);
// Yıldız ve Partner sahiplerine Kanka HQ'da rol ve sadece onların gördüğü yildiz-salonu odası
// HQ rol/oda düzeni değişmediyse herkese sunucu listesi gönderilmez (açılışta her güncellemeden sonra bütün bağlananlara iki kez gidiyordu)
const perkSig = hq => JSON.stringify([unwrap(hq.customRoles), unwrap(hq.memberRoles), (unwrap(hq.channels) || []).map(c => [c.id, c.name, c.topic, c.perms])]);
function partnerPerks() {
  const hq = srvById('s1'); if (!hq) return; const sig0 = perkSig(hq);
  hq.customRoles ||= []; hq.memberRoles ||= {};
  let role = hq.customRoles.find(r => r.id === db.partnerRoleId);
  if (!role) { role = { id: id(), name: 'Kanka Partner', color: '#7c5cff', perms: [], hoist: true, icon: '🤝', mentionable: false }; hq.customRoles.push(role); db.partnerRoleId = role.id; }
  let star = hq.customRoles.find(r => r.id === db.starRoleId);
  if (!star) { star = { id: id(), name: 'Yıldız Sunucu', color: '#ffc23d', perms: [], hoist: true, icon: '⭐', mentionable: false }; hq.customRoles.push(star); db.starRoleId = star.id; }
  const salon = hq.channels.find(c => c.id === db.partnerChId);
  if (salon) { if (salon.name === 'partner-salonu') { salon.name = 'yildiz-salonu'; salon.topic = 'Yıldız ve Partner sunucu sahipleri ile Kanka ekibi. Fikirler, etkinlikler, iş birlikleri.'; } salon.perms = { ...salon.perms, [star.id]: { view: true } }; }
  if (!salon) {
    const ch = { id: id(), name: 'yildiz-salonu', type: 'text', topic: 'Yıldız ve Partner sunucu sahipleri ile Kanka ekibi. Fikirler, etkinlikler, iş birlikleri.', sync: false, perms: { '@everyone': { view: false }, [role.id]: { view: true }, [star.id]: { view: true } } };
    const last = hq.channels.findLastIndex(c => c.type !== 'voice'); hq.channels.splice(last + 1, 0, ch); db.partnerChId = ch.id;
    (db.messages[ch.id] ||= []).push({ id: id(), author: BOT_NAME, color: '#ff8a4c', time: Date.now(), kind: 'text', text: '⭐ yıldız salonuna hoş geldiniz! burası yıldız ve partner sunucu sahipleri ile kanka ekibi için. fikirlerinizi, etkinliklerinizi ve iş birliği tekliflerinizi buraya yazabilirsiniz.', reactions: {} });
  }
  for (const [r, key] of [[role, 'partner'], [star, 'yildiz']]) { const owners = new Set(db.servers.filter(x => x.badges?.[key]).map(x => x.owner));
    for (const n of Object.keys(db.users)) { const l = hq.memberRoles[n] || [], has = l.includes(r.id), want = owners.has(n);
      if (want && !has) hq.memberRoles[n] = [...l, r.id];
      else if (!want && has) { hq.memberRoles[n] = l.filter(x => x !== r.id); if (!hq.memberRoles[n].length) delete hq.memberRoles[n]; } } }
  if (perkSig(hq) !== sig0) { save(); pushServers(membersOf(hq)); } pushUsers(); // sahibin profil rozeti güncellensin
}
// ================= Uçtan uca şifreleme (DM ve grup DM) =================
// Sunucu anahtarları hiç görmez: her hesabın ECDH (P-256) anahtar çifti cihazda üretilir; gizli anahtar kullanıcının
// şifresiyle (PBKDF2) kilitlenip burada saklanır. Her sohbetin rastgele bir "sohbet anahtarı" (dönem/epoch) vardır,
// üyelerin açık anahtarlarına sarılır (wraps). Mesajlar sadece bu anahtarla şifreli metin olarak tutulur.
const B64 = /^[A-Za-z0-9+/=_-]+$/;
const b64ok = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max && B64.test(x);
const e2eChat = chId => isPrivateChat(chId) && !chatMembers(chId).some(n => n === 'Claude' || n === BOT_NAME || db.users[n]?.bot);
const e2eKid = pubB64 => crypto.createHash('sha256').update(Buffer.from(pubB64, 'base64')).digest('hex').slice(0, 16);
const e2eCur = n => db.users[n]?.e2e || null;
function e2ePubs(names) { const o = {}; for (const n of names) { const u = db.users[n]; if (!u) continue; if (u.e2e) o[u.e2e.kid] = { n, pub: u.e2e.pub }; for (const k of u.e2eOld || []) o[k.kid] = { n, pub: k.pub, old: true }; } return o; }
function e2eConvView(chId) {
  const c = db.e2e?.[chId], mem = chatMembers(chId);
  return { chId, cid: c?.cid || chId, eligible: e2eChat(chId), members: mem.map(n => ({ n, kid: e2eCur(n)?.kid || null, was: (db.users[n]?.oldNames || []).map(o => o.n) })), eps: c?.eps || [], keys: e2ePubs(mem) };
}
// Bu kişinin açabildiği ama başka bir üyenin güncel anahtarına henüz sarılmamış dönemler (yeniden paylaşım işi)
function e2eTodo(me) {
  const out = [], myKids = new Set([e2eCur(me)?.kid, ...(db.users[me]?.e2eOld || []).map(k => k.kid)].filter(Boolean));
  for (const [chId, c] of Object.entries(db.e2e || {})) {
    const mem = chatMembers(chId); if (!mem.includes(me)) continue;
    for (const ep of c.eps) { if (![...myKids].some(k => ep.wraps[k])) continue;
      for (const n of mem) { const k = e2eCur(n)?.kid; if (k && !ep.wraps[k]) out.push({ chId, ep: ep.id, kid: k }); } }
    if (out.length > 400) break;
  }
  return out;
}
function e2eNudge(name) { // anahtarı değişen kişinin sohbet arkadaşlarına: "geçmişi ona yeniden paylaş"
  const peers = new Set(); for (const chId of Object.keys(db.e2e || {})) { const mem = chatMembers(chId); if (mem.includes(name)) mem.forEach(n => peers.add(n)); }
  for (const n of peers) io.to('user:' + n).emit('e2eNeed');
}
// Şikayet için mesaj mühürü: gönderen HMAC(fk, düz metin) taahhüdünü mesajla birlikte yollar; şikayet eden fk ve metni açınca doğrulanır
const e2eFrankOk = (msg, plain, fk) => { try { return typeof plain === 'string' && plain.length <= 40000 && b64ok(fk, 64) && msg?.fc && crypto.createHmac('sha256', Buffer.from(fk, 'base64')).update(plain).digest('base64') === msg.fc; } catch { return false; } };
// ---- Kanka Bot'tan özel mesaj (sadece okunur bildirim kanalı) ----
function botDm(name, o) {
  if (!db.users[name]) return; const chId = dmId(BOT_NAME, name);
  const msg = botPost(chId, o); io.to('user:' + name).emit('dms', dmsFor(name));
  io.to('user:' + name).emit('message', { channelId: chId, msg }); // DM odasına girmemiş olsa da gelsin (okunmadı noktası)
  notifyUser(name, { from: BOT_NAME, text: o.title || 'Yeni mesaj', channelId: chId, dm: true }); // sesli bildirim + telefona/masaüstüne bildirim
}
function u15Notice() {
  if (Date.now() > U15_END) return; let n = 0;
  for (const u of Object.values(db.users)) if (u && !u.bot && !u.banned && under15(u) && !u.u15Dm) {
    u.u15Dm = Date.now(); n++;
    botDm(u.name, { title: '📢 Yaş sınırı 15 oldu', tone: 'info', text: `selam kanka! yeni yasa (5651 sayılı Kanun ve 1 Kasım 2026'da yürürlüğe giren yönetmelik) gereği sosyal platformlar artık 15 yaşından küçüklere hizmet veremiyor; veli izni de bunu değiştirmiyor.\n\nbu yüzden hesabın **31 Mart 2027'ye kadar** açık kalacak, o tarihten sonra kapanacak. **hiçbir verin silinmez:** 15 yaşına girdiğin gün (${u15OpenDate(u)}) hesabın kendiliğinden yeniden açılır, kaldığın yerden devam edersin.\n\no zamana kadar hesabın gizli hesap olarak çalışıyor: sadece arkadaşlarınla mesajlaşabilirsin ve sunucularda kamera ya da yayın açamazsın. sorun olursa kankahq1@gmail.com'a yazabilirsin 🧡` });
  }
  if (n) { save(); console.log(`15 yaş altı duyurusu: ${n} hesaba gönderildi`); }
}
setTimeout(u15Notice, 20e3); setInterval(u15Notice, 6 * 3600e3);
// ---- Bot geliştiriciler: kabul edilen → aday (HQ'da rol + oda); rozet → botu gerçekten kullanılınca ----
const DEV_GOAL = { servers: 3, cmds: 50 };
function devPerks() {
  const hq = srvById('s1'); if (!hq) return; const sig0 = perkSig(hq);
  hq.customRoles ||= []; hq.memberRoles ||= {};
  let role = hq.customRoles.find(r => r.id === db.devRoleId);
  if (!role) { role = { id: id(), name: 'Bot Geliştirici', color: '#5b8cff', perms: [], hoist: true, icon: '🛠️', mentionable: true }; hq.customRoles.push(role); db.devRoleId = role.id; }
  if (!hq.channels.some(c => c.id === db.devChId)) {
    const ch = { id: id(), name: 'bot-gelistirici', type: 'text', topic: 'Bot geliştirici adayları ve Kanka ekibi. Sorular, fikirler, hata bildirimleri, duyurular.', sync: false, perms: { '@everyone': { view: false }, [role.id]: { view: true } } };
    const last = hq.channels.findLastIndex(c => c.type !== 'voice'); hq.channels.splice(last + 1, 0, ch); db.devChId = ch.id;
    (db.messages[ch.id] ||= []).push({ id: id(), author: BOT_NAME, color: '#ff8a4c', time: Date.now(), kind: 'text', text: '🛠️ bot geliştirici odasına hoş geldiniz! bot sistemiyle ilgili duyurular, sorular ve fikirler burada. kanka ekibi de burada, takıldığınız yeri yazın.', reactions: {} });
  }
  for (const n of Object.keys(db.users)) { const u = db.users[n], want = !!(u.devBeta || u.devEarned), l = hq.memberRoles[n] || [], has = l.includes(role.id);
    if (want && !hq.members.includes(n) && !hq.public) continue;
    if (want && !has) hq.memberRoles[n] = [...l, role.id]; else if (!want && has) { hq.memberRoles[n] = l.filter(x => x !== role.id); if (!hq.memberRoles[n].length) delete hq.memberRoles[n]; } }
  if (perkSig(hq) !== sig0) { save(); pushServers(membersOf(hq)); }
}
// ---------- Android kapalı testi (Google Play: en az 12 testçi × 14 gün) ----------
// Kanka HQ kanal listesinin üstünde bar → katılım penceresi (Gmail + 14 gün onayı). Ekip (İş Birliği ve üstü) Yönetim › Android test'te
// adresleri kopyalayıp Play Console'daki e-posta listesine yapıştırır, "Listeye ekledim" deyince herkese Kanka Bot'tan katılım bağlantısı gider.
// 3. ve 10. günde hatırlatma, 14. günde Android Öncüsü rozeti (u.awards.android) kendiliğinden.
const AT_GUN = 14;
const atDb = () => (db.androidTest ||= { on: false, cap: 25, link: '', list: {} });
const atMailOk = m => typeof m === 'string' && m.length <= 120 && /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(m);
function atMine(n) { const t = atDb(), e = t.list[n]; if (!e) return null;
  return { mail: e.mail, at: e.at, added: e.added || 0, gun: e.added ? Math.min(AT_GUN, Math.floor((Date.now() - e.added) / 864e5)) : 0, link: e.added ? t.link : '', bitti: !!e.bitti }; }
const atPub = n => { const t = atDb(); return { on: !!t.on, cap: t.cap, count: Object.keys(t.list).length, mine: n ? atMine(n) : null, android: !!(n && db.users[n]?.npush?.some(d => d.p === 'android')) }; };
const atYay = () => { const t = atDb(); io.emit('atSayi', { on: !!t.on, cap: t.cap, count: Object.keys(t.list).length }); };
function atTick() {
  const t = atDb(); let ch = false;
  for (const [n, e] of Object.entries(t.list)) {
    const u = db.users[n]; if (!u || !e.added) continue;
    const gun = Math.floor((Date.now() - e.added) / 864e5);
    if (gun >= 3 && !e.h3) { e.h3 = 1; ch = true; botDm(n, { title: '📱 Android testi: 3. gün', tone: 'info', text: `selam kanka! android testinin 3. günündesin 🙌 testten çıkmadan devam et, arada uygulamayı açıp bir iki mesaj atman yeter. ${AT_GUN - gun} gün kaldı.` }); }
    if (gun >= 10 && !e.h10) { e.h10 = 1; ch = true; botDm(n, { title: '📱 Android testi: son 4 gün', tone: 'info', text: `az kaldı kanka! 4 gün sonra android testi tamamlanıyor ve **Android Öncüsü** rozetin geliyor 🤖 bu arada testten çıkma, uygulamayı silsen bile kaydın kalsın.` }); }
    if (gun >= AT_GUN && !e.bitti) { e.bitti = Date.now(); ch = true; (u.awards ||= {}).android = { by: BOT_NAME, time: Date.now() };
      botDm(n, { title: '🤖 Android Öncüsü', tone: 'ok', text: `14 günü tamamladın kanka, teşekkürler! 🧡 **Android Öncüsü** rozetin profiline eklendi. kanka chat'in play store'a çıkmasında senin de payın var.` }); pushUsers(); }
  }
  if (ch) save();
}
setInterval(() => { try { atTick(); } catch (e) { console.error('[android test]', e.message); } }, 3600e3); setTimeout(() => { try { atTick(); } catch {} }, 30e3);
// ---- Kanka ekibi rütbesi → Kanka HQ'da rütbe rolü + Kanka Geliştiriciler'de yetki ----
// Rol ilk seferde oluşturulur (HQ'da aynı adlı rol varsa o kullanılır), sonra adını/rengini/yetkisini sunucu sahibi değiştirebilir.
// Sadece buradan verilen roller geri alınır (db.staffGiven): elle verilmiş rollere dokunulmaz.
const STAFF_HQ_ROL = {
  owner: { color: '#ff5c6c', icon: '👑', perms: ['administrator'] },
  admin: { color: '#ff8a4c', icon: '🛡️', perms: ['administrator'] },
  isbirligi: { color: '#b07cff', icon: '🤝', perms: ['manageMessages', 'pinMessages', 'mentionEveryone', 'slowBypass'] },
  mod: { color: '#4cc38a', icon: '🔨', perms: MOD_PERMS },
  destek: { color: '#38bdf8', icon: '🧭', perms: ['manageMessages', 'pinMessages', 'timeout', 'slowBypass'] },
};
const STAFF_DEV = ['owner', 'admin', 'isbirligi']; // Kanka Geliştiriciler'de "Kanka Ekibi" rolü alanlar (botları ve geliştiricileri yönetenler)
function staffPerks() {
  const hq = srvById('s1'); if (!hq) return; const sig0 = perkSig(hq);
  hq.customRoles ||= []; hq.memberRoles ||= {}; db.staffRoleIds ||= {}; db.staffGiven ||= {};
  const ids = {};
  for (const k of ALL_STAFF) {
    let r = hq.customRoles.find(x => x.id === db.staffRoleIds[k]) || hq.customRoles.find(x => x.name === STAFF_RANKS[k]);
    if (!r) { r = { id: id(), name: STAFF_RANKS[k], color: STAFF_HQ_ROL[k].color, perms: [...STAFF_HQ_ROL[k].perms], hoist: true, icon: STAFF_HQ_ROL[k].icon, mentionable: false };
      const at = ALL_STAFF.slice(0, ALL_STAFF.indexOf(k)).map(x => hq.customRoles.findIndex(y => y.id === ids[x])).filter(i => i >= 0);
      hq.customRoles.splice(at.length ? Math.max(...at) + 1 : 0, 0, r); } // rütbe sırasıyla en üste
    db.staffRoleIds[k] = ids[k] = r.id;
  }
  // İş Birliği Sorumlusu partner/yıldız salonunu ve bot geliştirici odasını görür
  for (const cid of [db.partnerChId, db.devChId]) { const c = hq.channels.find(x => x.id === cid); if (c && !c.perms?.[ids.isbirligi]?.view) c.perms = { ...c.perms, [ids.isbirligi]: { view: true } }; }
  const dev = db.devServer && srvById(db.devServer), devR = dev?.customRoles?.find(x => x.name === DEV_ROLES.ekip);
  if (devR) { const need = ['manageRoles', ...MOD_PERMS].filter(x => !devR.perms?.includes(x)); if (need.length) devR.perms = [...(devR.perms || []), ...need]; }
  let devCh = false;
  const names = new Set([...staffList(), ...Object.keys(db.staffGiven)]);
  for (const n of names) {
    if (!db.users[n]) { delete db.staffGiven[n]; continue; }
    const rank = staffRank(n), g = db.staffGiven[n] || {}, want = rank ? ids[rank] : null;
    // HQ rütbe rolü
    if (g.hq && g.hq !== want) { const l = (hq.memberRoles[n] || []).filter(x => x !== g.hq); if (l.length) hq.memberRoles[n] = l; else delete hq.memberRoles[n]; delete g.hq; }
    if (want && (hq.public || hq.members.includes(n))) { const l = hq.memberRoles[n] || []; if (!l.includes(want)) { hq.memberRoles[n] = [...l, want]; g.hq = want; } }
    // Kanka Geliştiriciler
    if (dev && devR) {
      const wantDev = STAFF_DEV.includes(rank), l = dev.memberRoles[n] || [];
      if (wantDev && !l.includes(devR.id)) { if (!dev.members.includes(n)) { dev.members.push(n); (dev.joinedAt ||= {})[n] = Date.now(); } dev.memberRoles[n] = [...l, devR.id]; g.dev = true; devCh = true; }
      else if (!wantDev && g.dev) { const k = l.filter(x => x !== devR.id); if (k.length) dev.memberRoles[n] = k; else delete dev.memberRoles[n]; delete g.dev; devCh = true; }
    }
    if (g.hq || g.dev) db.staffGiven[n] = g; else delete db.staffGiven[n];
  }
  if (devCh) pushServers(dev.members);
  if (perkSig(hq) !== sig0) { save(); pushServers(membersOf(hq)); } else if (devCh) save();
}
setTimeout(() => { try { staffPerks(); } catch (e) { console.error('[ekip rolleri]', e.message); } }, 6000);
// Bot API sayaçları (u.devStats) güncellenince çağrılır: şart tamamsa rozet + tebrik mesajı
function devCheck(name) {
  const u = db.users[name]; if (!u || !u.devBeta || u.devEarned) return;
  const st = u.devStats || {}; if ((st.servers || 0) < DEV_GOAL.servers || (st.cmds || 0) < DEV_GOAL.cmds) return;
  devAward(name, 'otomatik');
}
function devAward(name, by) {
  const u = db.users[name]; if (!u) return; u.devEarned = true; (u.badgeAt ||= {}).dev = Date.now(); const a = db.devApps?.[name]; if (a) { a.earnedAt = Date.now(); a.earnedBy = by; }
  save(); pushUsers(); devPerks();
  botDm(name, { title: '🛠️ Bot Geliştirici rozeti senin!', tone: 'good', text: 'botun gerçekten kullanılıyor, eline sağlık! profilinde artık bot geliştirici rozeti var. kanka\'yı birlikte büyütüyoruz 🧡' });
}
setTimeout(() => { // bir kerelik: eski kuralla rozet alanlar rozetlerini korur
  if (!db.devRule2) { for (const u of Object.values(db.users)) if (u.devBeta) u.devEarned = true; db.devRule2 = Date.now(); save(); }
  devPerks();
}, 5000);
// ---- Partner yolu: Topluluk (otomatik) → Yükselen (otomatik) → Kanka Partner (başvuru, ekip karar verir) ----
const PT = { topluluk: { members: 15, days: 7 }, yukselen: { members: 30, days: 7, active: 10, rules: true }, yildiz: { members: 100, days: 21, active: 30, rules: true } };
const activeCache = new Map();
// Son 7 günde sunucunun yazı odalarında en az bir mesaj yazan farklı üye sayısı (botlar sayılmaz), 5 dk önbellek
function activeWeek(s) {
  const c = activeCache.get(s.id); if (c && Date.now() - c.t < 300e3) return c.n;
  const since = Date.now() - 7 * 864e5, who = new Set();
  for (const ch of s.channels || []) { const l = msgRaw[ch.id]; if (!l) continue;
    for (let i = l.length - 1; i >= 0 && l[i].time > since; i--) { const a = l[i].author; if (a && a !== BOT_NAME && a !== 'Claude' && db.users[a] && !db.users[a].bot) who.add(a); } }
  activeCache.set(s.id, { t: Date.now(), n: who.size }); return who.size;
}
const hasRules = s => !!(s.welcome?.rules?.length || (s.channels || []).some(c => /kural|rules/i.test(c.name)));
const srvStats = s => ({ members: membersOf(s).length, days: Math.floor((Date.now() - (s.createdAt || Date.now())) / 864e5), active: activeWeek(s), rules: hasRules(s) });
const meets = (st, r) => st.members >= r.members && st.days >= r.days && (!r.active || st.active >= r.active) && (!r.rules || st.rules);
const emojiLimit = s => (isStar(s) || s.id === 's1' ? 200 : srvBadges(s).some(b => b.id === 'yukselen') ? 100 : 50) + energyPerk(s, 'emoji');
function srvBadges(s) {
  const b = [];
  if (s.id === 's1' || (db.devServer && s.id === db.devServer)) b.push({ id: 'resmi', since: s.createdAt || null });
  for (const id of ['dogrulanmis', 'partner', 'yildiz']) if (s.badges?.[id]) b.push({ id, by: s.badges[id].by, since: s.badges[id].time });
  const age = Date.now() - (s.createdAt || 0);
  if (s.id !== 's1' && membersOf(s).length >= 15 && (!s.createdAt || age > 7 * 864e5)) b.push({ id: 'topluluk' });
  if (s.id !== 's1' && !isStar(s) && membersOf(s).length >= PT.yukselen.members && meets(srvStats(s), PT.yukselen)) b.push({ id: 'yukselen' });
  return b;
}
// Aynı kimlikli oda / kategori / rol tekrarlarını yerinde temizler (4 Aralık hatasından kalanlar; görünüm her hazırlandığında ucuz kontrol)
function dedupeSrv(s) {
  for (const key of ['channels', 'categories', 'customRoles']) {
    const l = s[key]; if (!Array.isArray(l) || l.length < 2) continue;
    const ids = new Set(); let dup = false; for (const x of l) { if (ids.has(x?.id)) { dup = true; break; } ids.add(x?.id); }
    if (!dup) continue;
    const seen = new Set(); s[key] = l.filter(x => x && !seen.has(x.id) && seen.add(x.id));
    console.log(`Onarım: "${s.name}" sunucusunda tekrarlanan ${key} temizlendi (${l.length} → ${s[key].length})`); save();
  }
}
const serverView = (s, viewer, lite) => (dedupeSrv(s), s.customRoles ||= [], s.memberRoles ||= {}, s.bans ||= {}, s.timeouts ||= {}, {
  id: s.id, name: s.name, icon: s.icon, iconImg: s.iconImg || null, banner: s.banner || null, bannerColor: s.bannerColor || null, owner: s.owner || null, invite: s.invite, vanity: vanityOk(s) ? s.vanity || null : null, energy: { total: energyTotal(s), level: energyLevel(s) }, public: s.public, roles: s.roles,
  go4k: !!s.go4k, emojis: s.emojis || {}, emojiMeta: s.emojiMeta || {}, sounds: s.sounds || [], tag: s.tag || null, tagAllowed: TAG.allowedServer(s), chIconAllowed: CHICON.allowed(s), perks: perksOf(s), perkLv: PERK_LV,
  theme: s.theme || null, chatBg: s.chatBg || null, chatBgDim: s.chatBgDim ?? 0.6, sbAll: s.sbAll !== false, filter: !!s.filter, slow: s.slow || 0,
  ...(() => { const P = viewer ? permsOf(s, viewer) : null, man = !!P && P.has('manageChannels'), gor = viewer ? s.channels.filter(c => chPermFn(s, c, viewer, P)('view')) : s.channels; // yetki kümesi bir kez
    return { channels: gor.map(c => chView(s, c, viewer, man, P)) }; })(),
  categories: (s.categories || []).filter(k => !viewer || can(s, viewer, 'manageChannels') || s.channels.some(c => c.cat === k.id && seesChannel(s, c, viewer)))
    .map(k => ({ id: k.id, name: k.name, ...(viewer && can(s, viewer, 'manageChannels') ? { perms: k.perms || {} } : {}) })), members: s.public ? (lite ? [] : Object.keys(db.users)) : s.members, ...(s.public && lite ? { uyeTum: true } : {}),
  customRoles: s.customRoles, memberRoles: s.memberRoles, timeouts: Object.fromEntries(Object.entries(s.timeouts || {}).filter(([, t]) => t > Date.now())),
  bans: viewer && (s.owner === viewer || can(s, viewer, 'ban')) ? s.bans : {}, myPerms: viewer ? [...permsOf(s, viewer)] : [],
  badges: srvBadges(s), createdAt: s.createdAt || null, siteAdmin: siteAdmin(viewer), partnerCamp: !!s.partnerCamp && (s.owner === viewer || siteAdmin(viewer)), lockChannels: !!s.lockChannels,
  discoverable: !!s.discoverable, description: s.description || '', category: s.category || null,
  setup: viewer && s.owner === viewer ? setupOf(s) : null,
  afk: s.afk || null, sys: sysCfg(s),
  tplUndo: viewer && (s.owner === viewer || can(s, viewer, 'administrator')) && s.tplUndo && Date.now() - s.tplUndo.t < TPL_UNDO_MS ? { t: s.tplUndo.t, channels: s.tplUndo.added.channels.length, categories: s.tplUndo.added.categories.length, roles: s.tplUndo.added.roles.length } : null,
  bot: viewer && can(s, viewer, 'manageServer') ? botCfg(s) : { added: !!s.bot?.added, mod: { on: botOn(s, 'mod') }, welcome: { on: botOn(s, 'welcome') }, ticket: { on: botOn(s, 'ticket'), askReason: s.bot?.ticket?.askReason !== false }, muzik: { on: botOn(s, 'muzik'), oylama: s.bot?.muzik?.oylama !== false } },
  myTicketStaff: viewer ? isTicketStaff(s, viewer) : false, appCmds: cmdsFor(s, viewer),
  welcome: s.welcome || null, accepted: !s.welcome?.enabled || !!s.accepted?.[viewer] || s.owner === viewer,
  picks: picksOut(s), picksCfg: viewer && can(s, viewer, 'manageServer') ? s.picks || null : null, myPicks: viewer && picksOut(s) ? s.pickDone?.[viewer] || null : null,
  secLevel: s.secLevel || 0, sec: viewer ? secMissing(s, viewer) : [], gate: s.gate || null, apply: viewer ? s.applications?.[viewer]?.st || null : null,
  appsWaiting: viewer && isMod(s, viewer) ? Object.values(s.applications || {}).filter(a => a.st === 'bekliyor').length : 0, temp: !!s.temp?.[viewer]
});
const dmId = (a, b) => 'dm:' + [a, b].sort().join('|');
const dmPeers = chId => chId.slice(3).split('|');
const groupOf = chId => chId?.startsWith('g:') ? db.groups?.[chId.slice(2)] : null;
const chatMembers = chId => chId.startsWith('dm:') ? dmPeers(chId) : groupOf(chId)?.members || [];
const isPrivateChat = chId => chId?.startsWith('dm:') || chId?.startsWith('g:');
function canAccess(name, chId) {
  if (!name || !chId) return false;
  if (typeof chId !== 'string') return false;
  if (chId.startsWith('dm:')) { const p = dmPeers(chId); return p.length === 2 && chId === dmId(p[0], p[1]) && p.includes(name) && p.every(n => Object.hasOwn(db.users, n) || n === BOT_NAME); }
  if (chId.startsWith('g:')) return !!groupOf(chId)?.members.includes(name);
  const f = findChannel(chId);
  return !!f && (f.c.type === 'text' || f.c.type === 'forum' || voiceLike(f.c.type)) && (f.s.public || isMember(f.s, name)) && !f.s.bans?.[name] && seesChannel(f.s, f.c, name);
}
// Mesaj silinince/temizlenince okunmamış sayaçlarını geri al: silinenlerin zamanları + kanalda kalan son mesajın zamanı
function unActivity(chId, gone) {
  const times = (gone || []).map(m => m?.time || 0), last = (msgRaw[chId] || []).at(-1)?.time || 0;
  if (!times.length) return;
  const to = isPrivateChat(chId) ? chatMembers(chId) : (() => { const f = findChannel(chId); return f ? membersOf(f.s).filter(n => canAccess(n, chId)) : []; })();
  for (const n of to) io.to('user:' + n).emit('chanUnact', { channelId: chId, last, times });
}
// Sohbet listesindeki son mesaj önizlemesi (telefon uygulaması).
function dmPrev(m) {
  if (!m) return null;
  const t = m.enc ? null : m.kind === 'call' ? (m.call?.state === 'missed' ? 'Cevapsız arama' : 'Arama') : m.kind === 'system' ? m.text : m.text || m.embeds?.[0]?.baslik || m.bot?.title || m.bot?.text || m.plan?.title || m.poll?.question || m.song?.title || (m.gif ? 'GIF' : m.audio ? 'Sesli mesaj' : m.files?.length || m.image ? 'Dosya' : m.game ? 'Oyun' : '');
  // Şifreli mesaj: içeriği sunucu bilmez; şifreli hali gider, telefon kendi anahtarıyla açıp önizlemeyi kendisi yazar
  return { a: m.author || null, t: t ? String(t).slice(0, 90) : null, e: m.enc ? 1 : 0, ...(m.enc ? { em: { id: m.id, author: m.author, enc: m.enc, fc: m.fc } } : {}) };
}
function dmsFor(name) {
  const dms = Object.keys(msgRaw)
    .filter(k => k.startsWith('dm:') && dmPeers(k).includes(name) && msgRaw[k].length)
    .map(k => { const w = dmPeers(k).find(n => n !== name) || name, last = msgRaw[k].at(-1).time, req = dmReqFor(name, k);
      return { id: k, with: w, last, prev: dmPrev(msgRaw[k].at(-1)), ...(req ? { req: true } : {}), ...(dmReqFor(w, k) ? { bekliyor: true } : {}), sil: req && (db.users[name]?.dmSil?.[k] || 0) >= last }; })
    .filter(d => !d.sil).map(({ sil, ...d }) => d);
  const groups = Object.values(db.groups || {}).filter(g => g.members.includes(name))
    .map(g => ({ id: 'g:' + g.id, group: true, name: g.name, members: g.members, owner: g.owner, last: msgRaw['g:' + g.id]?.at(-1)?.time || g.created, prev: dmPrev(msgRaw['g:' + g.id]?.at(-1)) }));
  return [...dms, ...groups].sort((a, b) => b.last - a.last);
}
// Her odanın, kullanıcı dışındaki biri tarafından yazılmış son mesajının zamanı (okunmamış noktaları için)
function lastMsgTimes(name) {
  const o = {}, lastOther = ch => { const l = msgRaw[ch]; if (!l) return 0; for (let i = l.length - 1; i >= Math.max(0, l.length - 50); i--) if (l[i].author && l[i].author !== name) return l[i].time; return 0; };
  for (const sv of serversFor(name)) for (const c of sv.channels) if (!voiceLike(c.type) && seesChannel(sv, c, name)) { const t = lastOther(c.id); if (t) o[c.id] = t; }
  for (const d of dmsFor(name)) { if (d.req) continue; const t = lastOther(d.id); if (t) o[d.id] = t; } // mesaj istekleri okunmamış sayılmaz (ayrı sayaç)
  return o;
}
const groupTitle = g => g.name || g.members.slice(0, 4).join(', ');
const findMsg = (chId, msgId) => (db.messages[chId] || []).find(m => m.id === msgId);
const roleOf = (s, n) => s.roles?.[n] || 'member';
// Sahiplik role bağlı değildir: sahip rolü ne olursa olsun tüm yetkilere sahiptir
const isAdmin = (s, n) => s.owner === n || roleOf(s, n) === 'admin';
// Üye sunucudan çıkınca (ayrılma, atılma, yasak, geçici üyelik, ret) sunucudaki rolleri ve kabul bilgisi silinir;
// geri gelirse yeni üye gibi başlar. Susturma (kaçmak için çık-gir yapılmasın) ve seviye (XP) korunur.
// ================= Kanka Spark & Energy =================
// Spark aboneliği her ay 2 Energy verir; her 3 kesintisiz ayda +1 bonus. Energy sunuculara gönderilir, istenince geri çekilir.
// Abonelik biterse tüm Energy'ler (sunuculardakiler dahil) silinir, sadakat sayacı sıfırlanır.
const SPARK_MONTH = 30 * 864e5, SPARK_PER_MONTH = 2, SPARK_BONUS_EVERY = 3;
const ENERGY_LV = [0, 2, 7, 14]; // Energy Level eşikleri (Total Energy)
// Görünüm avantajları seviyeyle birikir (üst seviye alttakileri de içerir)
const EP1 = { chIcon: true, chColor: true, roleEmoji: true }, EP2 = { ...EP1, theme: true, roleGrad: true, roleFont: true, chFont: true }, EP3 = { ...EP2, chatBg: true, chGrad: true };
const ENERGY_PERKS = [null,
  { emoji: 50, sb: 10, ...EP1, items: ['+50 özel emoji yeri', '+10 ses paneli yeri', 'Sunucu listesinde Energy rozeti', 'Oda simgeleri (emoji)', 'Oda adı rengi', 'Rollere özel emoji simgesi'] },
  { emoji: 100, sb: 20, studio: true, ...EP2, items: ['+100 özel emoji yeri', '+20 ses paneli yeri', 'Stüdyo ses kalitesi (256 kbps)', 'Sunucu renk teması', 'Oda adı yazı tipi', 'Rol renk geçişi ve yazı tipi'] },
  { emoji: 150, sb: 30, studio: true, vanity: true, ...EP3, items: ['+150 özel emoji yeri', '+30 ses paneli yeri', 'Özel davet linki (kankahq.com/…)', 'Sohbet arka plan fotoğrafı', 'Oda adı renk geçişi'] }];
const PERK_KEYS = ['chIcon', 'chColor', 'chGrad', 'chFont', 'theme', 'chatBg', 'roleGrad', 'roleFont', 'roleEmoji'];
const PERK_LV = Object.fromEntries(PERK_KEYS.map(k => [k, ENERGY_PERKS.findIndex(p => p?.[k])]));
const perkOn = (s, k) => !!energyPerk(s, k) || isStar(s) || s?.id === 's1'; // Yıldız sunucular ve Kanka HQ hepsini kullanır
const perksOf = s => Object.fromEntries(PERK_KEYS.map(k => [k, perkOn(s, k)]));
const perkErr = k => `Bu özellik Energy Level ${PERK_LV[k]} ile açılır. Üyeler sunucuya Energy gönderdikçe seviye artar.`;
const FONT_IDS = ['serif', 'cinzel', 'rounded', 'script', 'pixel', 'cyber', 'mono'];
const INTROS = ['burst', 'portal', 'confetti', 'hearts', 'neon', 'flame', 'glitch', 'stars'];
// Google Play aboneliğinde yenileme bildirimi birkaç saat gecikebilir: bitişten sonra 6 saat açık kalır, kesin kararı playSync verir
const sparkOn = u => !!(u?.spark && u.spark.until + (u.spark.play || u.spark.apple ? 6 * 3600e3 : 0) > Date.now());
const energyTotal = s => Object.values(s?.energy || {}).reduce((a, b) => a + b, 0);
const energyLevel = s => { const t = energyTotal(s); let l = 0; for (let i = 1; i < ENERGY_LV.length; i++) if (t >= ENERGY_LV[i]) l = i; return l; };
const energyPerk = (s, k) => { const l = energyLevel(s); return l ? ENERGY_PERKS[l][k] || 0 : 0; };
const vanityOk = s => isStar(s) || !!energyPerk(s, 'vanity');
function energyView(s, viewer) {
  const t = energyTotal(s), l = energyLevel(s), u = db.users[viewer];
  return { total: t, level: l, next: ENERGY_LV[l + 1] ?? null, levels: ENERGY_LV, perks: ENERGY_PERKS.map(p => p?.items || []),
    mine: s.energy?.[viewer] || 0, free: (u?.spark?.energy || []).filter(x => !x.srv).length, spark: sparkOn(u),
    by: Object.entries(s.energy || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 50).map(([name, n]) => ({ name, n })) };
}
function sparkView(u) {
  const sp = u?.spark; if (!sp) return { active: false };
  const e = sp.energy || [], placed = {}; for (const x of e) if (x.srv) placed[x.srv] = (placed[x.srv] || 0) + 1;
  const done = sp.credited || 0;
  return { active: sparkOn(u), since: sp.since, until: sp.until, months: done, play: !!sp.play, apple: !!sp.apple, nextBonusIn: SPARK_BONUS_EVERY - (done % SPARK_BONUS_EVERY),
    nextCredit: sp.since + done * SPARK_MONTH < sp.until ? sp.since + done * SPARK_MONTH : null, energy: e.length, free: e.filter(x => !x.srv).length,
    placed: Object.entries(placed).map(([sid, n]) => { const sv = srvById(sid); return { sid, n, name: sv?.name || 'Silinmiş sunucu', icon: sv?.icon || '', iconImg: sv?.iconImg || null, level: sv ? energyLevel(sv) : 0, total: sv ? energyTotal(sv) : 0 }; }) };
}
function energyTouch(sids) { for (const sid of new Set(sids)) { const s = srvById(sid); if (s) pushServers(membersOf(s)); } }
function energyMove(u, s, d) { // d>0: sunucuya gönder, d<0: geri çek
  const e = u.spark?.energy || []; let moved = 0;
  if (d > 0) for (const x of e) { if (moved >= d) break; if (!x.srv) { x.srv = s.id; x.sentAt = Date.now(); moved++; } }
  else for (const x of e) { if (moved >= -d) break; if (x.srv === s.id) { delete x.srv; delete x.sentAt; moved++; } }
  if (!moved) return 0;
  s.energy ||= {}; s.energy[u.name] = (s.energy[u.name] || 0) + (d > 0 ? moved : -moved); if (s.energy[u.name] <= 0) delete s.energy[u.name];
  botEnergy(s, u.name, d > 0 ? moved : -moved);
  return moved;
}
function energyRelease(name, sid) { // üye sunucudan çıkınca / sunucu silinince Energy sahibine geri döner (boşta kalır)
  const u = db.users[name], s = srvById(sid) || { id: sid };
  for (const x of u?.spark?.energy || []) if (x.srv === sid) { delete x.srv; delete x.sentAt; }
  const had = s.energy?.[name] || 0; if (s.energy) delete s.energy[name]; if (had && s.members) botEnergy(s, name, -had);
}
function sparkCredit(u) { // vadesi gelen ayların Energy'sini ekle (her ay 2, her 3 ayda +1 bonus)
  const sp = u.spark; if (!sp) return false; sp.energy ||= []; let ch = false;
  while (sp.since + (sp.credited || 0) * SPARK_MONTH <= Date.now() && sp.since + (sp.credited || 0) * SPARK_MONTH < sp.until) {
    sp.credited = (sp.credited || 0) + 1; ch = true;
    for (let i = 0; i < SPARK_PER_MONTH; i++) sp.energy.push({ id: id(), at: Date.now(), src: 'ay' });
    if (sp.credited % SPARK_BONUS_EVERY === 0) { sp.energy.push({ id: id(), at: Date.now(), src: 'bonus' });
      botDm(u.name, { title: '⚡ Sadakat bonusu!', tone: 'good', text: `${sp.credited} aydır kesintisiz Kanka Spark'tasın. Teşekkürler! Hesabına 1 bonus Energy eklendi.` }); }
  }
  return ch;
}
function sparkExpire(u, why = 'Kanka Spark aboneliğin sona erdi') {
  const sids = (u.spark?.energy || []).map(x => x.srv).filter(Boolean);
  for (const sid of new Set(sids)) { const s = srvById(sid); if (s?.energy) delete s.energy[u.name]; }
  delete u.spark; save(); energyTouch(sids); io.to('user:' + u.name).emit('spark', sparkView(u)); pushUsers();
  botDm(u.name, { title: '⚡ Kanka Spark sona erdi', tone: 'info', text: `${why}. Spark avantajların kaldırıldı; sunuculara gönderdiğin Energy'ler de silindi. Yeniden abone olduğunda her şey sıfırdan başlar.` });
}
function sparkGrant(u, months, by) { // ödeme/yenileme ya da ekip tarafından verilen abonelik süresi
  if (u.spark && !sparkOn(u)) sparkExpire(u, 'Önceki Kanka Spark aboneliğin bitmişti');
  const fresh = !u.spark;
  if (fresh) u.spark = { since: Date.now(), until: Date.now(), credited: 0, energy: [] };
  u.spark.until += months * SPARK_MONTH; (u.spark.log ||= []).push({ at: Date.now(), months, by }); u.spark.log = u.spark.log.slice(-30);
  sparkCredit(u); save(); io.to('user:' + u.name).emit('spark', sparkView(u)); pushUsers();
  if (fresh) botDm(u.name, { title: '⚡ Kanka Spark\'a hoş geldin!', tone: 'good', text: `Aboneliğin başladı. Hesabına ${SPARK_PER_MONTH} Energy eklendi: bir sunucunun sayfasında "Sunucuya Energy Gönder" ile destekleyebilirsin. Her ay ${SPARK_PER_MONTH} Energy daha gelir, her 3 ayda bir de bonus.` });
}
setInterval(() => { try { // abonelik sayacı: ay dolunca Energy ver, süresi bitince sonlandır
  let ch = false;
  for (const u of usersWhere(u => u.spark)) { if (!u.spark) continue; if (!sparkOn(u)) sparkExpire(u); else if (sparkCredit(u)) { ch = true; io.to('user:' + u.name).emit('spark', sparkView(u)); } }
  if (ch) save();
} catch (e) { console.error('spark', e); } }, 5 * 60e3);
// ================= Google Play Faturalandırma (Kanka Spark aboneliği, Android uygulaması) =================
// Satın alma telefonda Google Play ekranında olur. Uygulama purchaseToken'ı gönderir; sunucu Google Play Developer API
// (purchases.subscriptionsv2) ile doğrular, Spark'ı Google'ın verdiği bitiş tarihine kadar açar ve satın almayı onaylar
// (3 gün içinde onaylanmayan satın almayı Google iade eder). Yenileme, iptal, askı ve iadeler Google'ın gerçek zamanlı
// bildirimleriyle (/play/rtdn, Pub/Sub push) ve 30 dakikalık kontrolle güncellenir. Kart bilgisi Kanka'ya hiç gelmez.
const PLAY_PKG = 'com.kanka.chat', PLAY_SPARK = ['kanka_spark'];
const PLAY_ON = ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED'];
const playAcct = name => crypto.createHash('sha256').update('kanka-play|' + (uidOf(db.users[name]) || name)).digest('hex').slice(0, 48);
const playReady = () => !!npCfg.play?.private_key;
let playTok = null;
async function playAccess() {
  const sa = npCfg.play; if (!sa?.private_key) throw new Error('Google Play hizmet hesabı ayarlı değil');
  if (playTok && playTok.exp > Date.now() + 60e3) return playTok.t;
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
    body = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = b64u(crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key));
  const r = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + body + '.' + sig }) });
  const j = await r.json(); if (!j.access_token) throw new Error('Google Play giriş: ' + (j.error_description || j.error || r.status));
  playTok = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return playTok.t;
}
const PLAY_API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PLAY_PKG}/purchases/subscriptions`;
async function playGet(token) {
  const r = await fetch(`${PLAY_API}v2/tokens/${encodeURIComponent(token)}`, { headers: { Authorization: 'Bearer ' + await playAccess() } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 404 || r.status === 410) return { gone: true };
  if (!r.ok) throw new Error('Google Play: ' + (j.error?.message || r.status));
  return j;
}
async function playAck(productId, token) {
  const r = await fetch(`${PLAY_API}/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`, { method: 'POST', headers: { Authorization: 'Bearer ' + await playAccess(), 'Content-Type': 'application/json' }, body: '{}' });
  if (!r.ok) throw new Error('Google Play onay: ' + r.status);
}
function sparkPlay(u, until, token) { // Google Play aboneliği: bitiş tarihini Google belirler
  if (!u.spark || !sparkOn(u)) sparkGrant(u, 0, 'google-play'); // yeni abonelik: hoş geldin mesajı ve sayaç
  const sp = u.spark;
  if (until > sp.until) sp.until = until;
  if (sp.play !== token) { sp.play = token; (sp.log ||= []).push({ at: Date.now(), months: 0, by: 'google-play' }); sp.log = sp.log.slice(-30); }
  sparkCredit(u); save(); io.to('user:' + u.name).emit('spark', sparkView(u)); pushUsers();
}
async function playSync(token, claimer = null) { // Google'dan güncel durumu al, Spark'ı aç/kapat, gerekiyorsa onayla
  db.playSubs ||= {};
  const info = await playGet(token), rec = db.playSubs[token];
  if (info.gone) { if (rec) { const u = db.users[rec.u]; if (u?.spark?.play === token) sparkExpire(u, 'Google Play aboneliğin bulunamadı (iade edilmiş ya da silinmiş olabilir)'); delete db.playSubs[token]; save(); } return { error: 'Satın alma Google Play\'de bulunamadı' }; }
  const li = (info.lineItems || []).find(l => PLAY_SPARK.includes(l.productId));
  if (!li) return { error: 'Bu satın alma Kanka Spark değil' };
  const acct = info.externalAccountIdentifiers?.obfuscatedExternalAccountId || '';
  let owner = rec?.u || null;
  if (!owner && acct) owner = (claimer && playAcct(claimer) === acct) ? claimer : Object.keys(db.users).find(n => playAcct(n) === acct) || null;
  if (!owner && claimer && !acct) owner = claimer; // hesap kimliği olmadan yapılmış satın alma (Play Console test satın alması)
  if (claimer && owner && owner !== claimer) return { error: 'Bu abonelik başka bir Kanka hesabına bağlı. O hesapla giriş yap.' };
  if (!owner || !db.users[owner]) { if (rec) { delete db.playSubs[token]; save(); } return { error: 'Aboneliğin bağlı olduğu Kanka hesabı bulunamadı' }; }
  if (info.linkedPurchaseToken && db.playSubs[info.linkedPurchaseToken]?.u === owner) delete db.playSubs[info.linkedPurchaseToken]; // yenilenen/yükseltilen eski abonelik
  const exp = Date.parse(li.expiryTime || '') || 0, st = info.subscriptionState || '', on = PLAY_ON.includes(st) && exp > Date.now();
  db.playSubs[token] = { u: owner, p: li.productId, at: rec?.at || Date.now(), st, exp, chk: Date.now(), test: !!info.testPurchase, yenile: !!li.autoRenewingPlan?.autoRenewEnabled };
  const u = db.users[owner];
  if (on) sparkPlay(u, exp, token);
  else if (u.spark?.play === token) sparkExpire(u, st === 'SUBSCRIPTION_STATE_ON_HOLD' ? 'Google Play ödemen alınamadığı için aboneliğin beklemeye alındı. Ödeme yöntemini Google Play\'den güncelleyince Spark geri açılır'
    : st === 'SUBSCRIPTION_STATE_PAUSED' ? 'Google Play aboneliğin duraklatıldı' : 'Google Play aboneliğin sona erdi');
  if (on && info.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') { try { await playAck(li.productId, token); } catch (e) { console.error('play ack', e.message); } }
  save();
  return { ok: true, active: on, until: exp, state: st, pending: st === 'SUBSCRIPTION_STATE_PENDING', me: sparkView(u) };
}
app.post('/play/rtdn', express.json({ limit: '16kb' }), (req, res) => { // Google Play gerçek zamanlı geliştirici bildirimleri (Pub/Sub push)
  if (npCfg.playRtdnKey && req.query.k !== npCfg.playRtdnKey) return res.status(403).end();
  res.status(204).end();
  if (!playReady() || limited('play-rtdn', 600, 60e3)) return;
  let d; try { d = JSON.parse(Buffer.from(String(req.body?.message?.data || ''), 'base64').toString('utf8')); } catch { return; }
  if (d?.packageName !== PLAY_PKG) return;
  const pr = d.pendingRefundReviewNotification; // ters ibraz (chargeback) incelemesi: 24 saat içinde görüş bildir. Kanka tarafsız kalır, karar Google'ın
  if (pr?.pendingRefundToken && pr.orderId) { playAccess().then(at => fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PLAY_PKG}/orders/${encodeURIComponent(pr.orderId)}:reviewrefund`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json' }, body: JSON.stringify({ pendingRefundToken: pr.pendingRefundToken, sampleContentProvided: true, refundPreference: 'NEUTRAL' }) }))
    .then(r => { if (!r.ok) console.error('play reviewrefund', r.status); }).catch(e => console.error('play reviewrefund', e.message)); return; }
  const token = d.subscriptionNotification?.purchaseToken || d.voidedPurchaseNotification?.purchaseToken; // sahte bildirim zararsız: durum hep Google'dan okunur
  if (token && String(token).length < 400) playSync(String(token)).catch(e => console.error('play rtdn', e.message));
});
setInterval(async () => { // bildirim kaçarsa: bitişi yaklaşan / beklemedeki abonelikleri yokla
  if (!playReady()) return;
  for (const [t, r] of Object.entries(db.playSubs || {})) {
    if (Date.now() - (r.chk || 0) < 30 * 60e3) continue;
    const due = r.st === 'SUBSCRIPTION_STATE_PENDING' ? Date.now() - r.at < 4 * 864e5 : PLAY_ON.includes(r.st) || r.st === 'SUBSCRIPTION_STATE_ON_HOLD' ? r.exp < Date.now() + 3 * 3600e3 || r.st === 'SUBSCRIPTION_STATE_ON_HOLD' : false;
    if (!due) { if (!PLAY_ON.includes(r.st) && r.st !== 'SUBSCRIPTION_STATE_ON_HOLD' && Date.now() - (r.chk || 0) > 90 * 864e5) delete db.playSubs[t]; continue; }
    try { await playSync(t); } catch (e) { console.error('play sync', e.message); r.chk = Date.now(); }
  }
}, 10 * 60e3);
// ================= App Store aboneliği (Kanka Spark, iPhone uygulaması) =================
// StoreKit 2: satın alma iPhone'da Apple'ın ekranında olur. Uygulama Apple'ın imzaladığı işlemi (JWS) gönderir; sunucu imzayı,
// sertifika zincirinin Apple Root CA - G3'e dayandığını, paket ve ürün kimliğini ve işlemin bu Kanka hesabına (appAccountToken)
// ait olduğunu doğrular. Yenileme, iptal, iade ve ödeme sorunları App Store sunucu bildirimleriyle (/apple/bildirim, V2) gelir.
// Apple incelemesi test ortamında (Sandbox) satın aldığı için Sandbox işlemleri de kabul edilir. Kart bilgisi Kanka'ya hiç gelmez.
const APPLE_SPARK = ['kanka_spark'];
const APPLE_BUNDLE = () => String(npCfg.apple?.bundle || process.env.IOS_BUNDLE || 'com.kanka.chat');
const APPLE_ROOT_G3 = '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179'; // Apple'ın kök sertifika listesindeki SHA-256
const APPLE_OID_LEAF = Buffer.from('060a2a864886f76364060b01', 'hex'), APPLE_OID_MID = Buffer.from('060a2a864886f76364060201', 'hex'); // 1.2.840.113635.100.6.11.1 / .6.2.1
const appleReady = () => !!npCfg.apple?.on;
const appleAcct = name => { // StoreKit appAccountToken bir UUID olmalı; kullanıcıdan türetilir, Apple'a kim olduğunu söylemez
  const h = crypto.createHash('sha256').update('kanka-apple|' + (uidOf(db.users[name]) || name)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${(8 + (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
function appleJws(jws) { // Apple'ın imzaladığı JWS'yi doğrula, içeriğini döndür (sahteyse hata)
  const parts = String(jws || '').split('.'); if (parts.length !== 3 || parts.some(x => !x) || jws.length > 20000) throw new Error('Geçersiz imzalı veri');
  const [h, p, sig] = parts, head = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  if (head.alg !== 'ES256' || !Array.isArray(head.x5c) || head.x5c.length !== 3) throw new Error('Beklenmeyen imza biçimi');
  const [leaf, mid, root] = head.x5c.map(c => new crypto.X509Certificate(Buffer.from(String(c), 'base64')));
  if (crypto.createHash('sha256').update(root.raw).digest('hex') !== APPLE_ROOT_G3) throw new Error('Apple kök sertifikası değil');
  const now = Date.now(); for (const c of [leaf, mid, root]) if (Date.parse(c.validFrom) > now || Date.parse(c.validTo) < now) throw new Error('Sertifika süresi geçersiz');
  if (!mid.ca || !mid.checkIssued(root) || !mid.verify(root.publicKey) || !leaf.checkIssued(mid) || !leaf.verify(mid.publicKey)) throw new Error('Sertifika zinciri doğrulanamadı');
  if (!mid.raw.includes(APPLE_OID_MID) || !leaf.raw.includes(APPLE_OID_LEAF)) throw new Error('App Store sertifikası değil');
  if (!crypto.verify('sha256', Buffer.from(h + '.' + p), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))) throw new Error('İmza geçersiz');
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}
function sparkApple(u, until, key) { // App Store aboneliği: bitiş tarihini Apple belirler
  if (!u.spark || !sparkOn(u)) sparkGrant(u, 0, 'app-store');
  const sp = u.spark;
  if (until > sp.until) sp.until = until;
  if (sp.apple !== key) { sp.apple = key; (sp.log ||= []).push({ at: Date.now(), months: 0, by: 'app-store' }); sp.log = sp.log.slice(-30); }
  sparkCredit(u); save(); io.to('user:' + u.name).emit('spark', sparkView(u)); pushUsers();
}
function appleApply(tx, claimer = null, renew = null) { // doğrulanmış işlemi uygula: Spark'ı aç/uzat/kapat
  if (tx.bundleId !== APPLE_BUNDLE()) return { error: 'Bu satın alma Kanka uygulamasına ait değil' };
  if (!APPLE_SPARK.includes(tx.productId)) return { error: 'Bu satın alma Kanka Spark değil' };
  const key = String(tx.originalTransactionId || ''); if (!/^\d{1,30}$/.test(key)) return { error: 'Geçersiz satın alma' };
  db.appleSubs ||= {};
  const rec = db.appleSubs[key], acct = String(tx.appAccountToken || '').toLowerCase(), sandbox = tx.environment === 'Sandbox';
  let owner = rec?.u || null;
  if (!owner && acct) owner = (claimer && appleAcct(claimer) === acct) ? claimer : Object.keys(db.users).find(n => appleAcct(n) === acct) || null;
  if (!owner && claimer && !acct && sandbox) owner = claimer; // hesap bağı olmadan yapılmış test satın alması (sadece Sandbox)
  if (claimer && owner && owner !== claimer) return { error: 'Bu abonelik başka bir Kanka hesabına bağlı. O hesapla giriş yap.' };
  if (!owner || !db.users[owner]) return { error: 'Aboneliğin bağlı olduğu Kanka hesabı bulunamadı' };
  const signed = +tx.signedDate || Date.now();
  if (rec && rec.sd && rec.sd > signed && !renew) { const u = db.users[owner]; return { ok: true, active: sparkOn(u) && u.spark?.apple === key, until: rec.exp, me: sparkView(u) }; } // eski işlem yeniyi ezmesin
  let exp = +tx.expiresDate || 0; const grace = +renew?.gracePeriodExpiresDate || 0; if (grace > exp) exp = grace; // ödeme sorununda ek süre
  const revoked = !!tx.revocationDate, on = !revoked && exp > Date.now();
  db.appleSubs[key] = { u: owner, p: tx.productId, at: rec?.at || Date.now(), exp, sd: signed, env: tx.environment || '', iade: revoked,
    yenile: renew && renew.autoRenewStatus !== undefined ? renew.autoRenewStatus === 1 : rec?.yenile ?? true };
  const u = db.users[owner];
  if (on) sparkApple(u, exp, key);
  else if (u.spark?.apple === key) sparkExpire(u, revoked ? 'App Store aboneliğin iade edildiği için sona erdi' : 'App Store aboneliğin sona erdi');
  save();
  return { ok: true, active: on, until: exp, test: sandbox, me: sparkView(u) };
}
app.post('/apple/bildirim', express.json({ limit: '64kb' }), (req, res) => { // App Store sunucu bildirimleri V2 (yenileme, iptal, iade…)
  res.status(200).end(); // içerik her zaman Apple'ın imzasıyla doğrulanır; sahte bildirim zararsız
  if (limited('apple-bildirim', 600, 60e3)) return;
  try {
    const n = appleJws(req.body?.signedPayload);
    if (n.data?.bundleId && n.data.bundleId !== APPLE_BUNDLE()) return;
    if (n.notificationType === 'TEST') { db.appleTest = Date.now(); save(); return; }
    const tx = n.data?.signedTransactionInfo ? appleJws(n.data.signedTransactionInfo) : null;
    const rn = n.data?.signedRenewalInfo ? appleJws(n.data.signedRenewalInfo) : {};
    if (tx) { const r = appleApply(tx, null, rn); if (r.error) console.warn('apple bildirim', n.notificationType, r.error); }
  } catch (e) { console.error('apple bildirim', e.message); }
});
function wipeMember(s, n) {
  if (s.energy?.[n]) energyRelease(n, s.id); // çıkan üyenin Energy'si kendisine geri döner
  if (db.users[n]?.tag === s.id) delete db.users[n].tag; // sunucudan çıkan etiketini de bırakır
  delete s.roles?.[n]; delete s.memberRoles?.[n]; delete s.joinedAt?.[n]; delete s.accepted?.[n]; delete s.temp?.[n]; delete s.pickDone?.[n];
  for (const x of [...(s.channels || []), ...(s.categories || [])]) { if (x.perms?.['u:' + n]) delete x.perms['u:' + n]; if (x.allowUsers?.includes(n)) x.allowUsers = x.allowUsers.filter(y => y !== n); } // kişiye özel oda izinleri de gider
  if (s.applications?.[n]?.st !== 'ret') delete s.applications?.[n];
  if (s.bot?.autorole?.pending) delete s.bot.autorole.pending[n];
}
const isMod = (s, n) => isAdmin(s, n) || roleOf(s, n) === 'mod' || can(s, n, 'manageChannels');
const serverOf = chId => chId && !isPrivateChat(chId) ? findChannel(chId)?.s : null;
const UPLOAD_RE = /^\/uploads\/[a-f0-9]+\.(png|jpe?g|gif|webp)$/;
// Hazır K6 Noir Monogram profil avatarları (public/avatar)
const PRESET_AV = ['asit', 'turkuaz', 'kizil', 'mor', 'altin', 'buzul', 'zumrut', 'pembe', 'turuncu', 'indigo', 'krom', 'ters-asit'].map(k => `/avatar/k6-${k}.svg`);
const pickPresetAv = () => PRESET_AV.length ? PRESET_AV[crypto.randomInt(PRESET_AV.length)] : null;
const AVATAR_OK = a => UPLOAD_RE.test(a) || PRESET_AV.includes(a);
// Eski kaldırılan rakun avatarlarını kullanan hesapları yeni K6 Noir setine geçir
for (const u of Object.values(db.users || {})) { if (typeof u?.avatar === 'string' && u.avatar.startsWith('/avatar/rakun-')) u.avatar = pickPresetAv(); }
// Başlangıç rehberi: bu tarihten önce açılmış hesaplara gösterilmez
const ONB_SINCE = Date.parse('2026-11-11T15:00:00Z');
const onbPush = (name, ob) => io.to('user:' + name).emit('onb', ob);
// Rehber adımı: rehber gizlenmiş olsa bile kaydedilir; beş adım bitince Çaylak rozeti ve +100 XP kendiliğinden verilir
const onbFlag = (name, k) => { const u = db.users[name]; if (!u) return; const ob = onbOf(u); if (!ob[k]) { ob[k] = true; save(); if (!ob.done) onbPush(name, ob); } onbAward(name); };
// Rehber adımları. Ucuz olanlar önce; pahalı taramalar (bütün sunucular / bütün üyeler) ham dizilerde ve sadece gerekince.
// Eskiden açılıştaki tarama her hesap için bütün hesapları Proxy üzerinden geziyordu: 10 bin hesapta ~2 dakika donma (her güncellemeden sonra).
let onbInviters = null; // davet koduyla birini getirenler (ilk gerekince bir kez kurulur, yeni kayıtta eklenir)
const onbInvited = n => { if (!onbInviters) { onbInviters = new Set(); for (const x of Object.values(unwrap(dbRaw.users) || {})) if (x?.invitedBy) onbInviters.add(x.invitedBy); } return onbInviters.has(n); };
const onbJoined = n => rawServers().some(x => x && x.id !== 's1' && (x.owner === n || (unwrap(x.members) || []).includes(n)));
function onbSteps(u, all) {
  const ob = u.onb || {}, n = u.name;
  const st = { msg: !!(ob.msg || u.msgs > 0), voice: !!(ob.voice || Object.keys(u.vmin || {}).length), profile: !!(ob.profile || u.bio || u.status) };
  if (all && !(st.msg && st.voice && st.profile)) return null; // ödül için hepsi gerekli: biri eksikse pahalılara bakma
  st.invite = !!ob.invite || onbInvited(n); if (all && !st.invite) return null;
  st.join = onbJoined(n);
  return st;
}
// Sıralama önbellekleri (herkese açık listeler; her istekte bütün üyeleri sıralamak yerine kısa süre saklanır)
const kacBuyuk = (desc, v) => { let lo = 0, hi = desc.length; while (lo < hi) { const m = (lo + hi) >> 1; if (desc[m] > v) lo = m + 1; else hi = m; } return lo; }; // azalan dizide v'den büyük kaç tane
const hqRow = u => ({ name: u.name, level: level(u.xp), xp: u.xp || 0, streak: u.streak?.count || 0 });
let hqTopsC = null;
function hqTopsData() {
  if (hqTopsC && Date.now() - hqTopsC.at < 30e3) return hqTopsC;
  const hq = srvById('s1'); if (!hq) return null;
  const U = unwrap(dbRaw.users) || {}, us = (hq.public ? Object.keys(U) : unwrap(hq.members) || []).map(n => U[n]).filter(u => u && !u.siteBan);
  const lvl = [...us].sort((a, b) => (b.xp || 0) - (a.xp || 0)).slice(0, 10).map(hqRow);
  const stk = us.filter(u => (u.streak?.count || 0) > 0).sort((a, b) => (b.streak?.count || 0) - (a.streak?.count || 0) || (b.xp || 0) - (a.xp || 0)).slice(0, 10).map(hqRow);
  return hqTopsC = { at: Date.now(), lvl, stk, xps: us.map(u => u.xp || 0).sort((a, b) => b - a), sts: us.map(u => u.streak?.count || 0).sort((a, b) => b - a) };
}
const lbC = new Map();
function lbData(s) {
  const c = lbC.get(s.id); if (c && Date.now() - c.at < 20e3) return c;
  if (lbC.size > 500) lbC.clear();
  const U = unwrap(dbRaw.users) || {}, mem = s.public ? Object.keys(U) : unwrap(s.members) || [];
  let out;
  if (!s.public && s.levels?.on !== false) { const X = unwrap(s.xp) || {}, all = mem.filter(n => U[n]).sort((a, b) => (X[b] || 0) - (X[a] || 0));
    out = { srv: true, top: all.slice(0, 25).map(n => ({ name: n, xp: X[n] || 0, level: level(X[n]), streak: U[n].streak?.count || 0, srv: true })), pos: new Map(all.map((n, i) => [n, i])) }; }
  else out = { top: mem.map(n => U[n]).filter(Boolean).sort((a, b) => (b.xp || 0) - (a.xp || 0)).slice(0, 25).map(u => ({ name: u.name, xp: u.xp || 0, level: level(u.xp), streak: u.streak?.count || 0 })) };
  out.at = Date.now(); lbC.set(s.id, out); return out;
}
let tagTakanC = null;
const tagTakan = sid => { if (!tagTakanC || Date.now() - tagTakanC.at > 30e3) { const m = new Map(); for (const u of Object.values(unwrap(dbRaw.users) || {})) { if (!u?.tag) continue; const k = TAG.of(u); if (k) m.set(k, (m.get(k) || 0) + 1); } tagTakanC = { at: Date.now(), m }; } return tagTakanC.m.get(sid) || 0; };
const onbAllDone = u => { const st = onbSteps(u, true); return !!st && Object.values(st).every(Boolean); };
function onbAward(name) {
  const u = db.users[name]; if (!u) return; const ob = onbOf(u); if (ob.rewarded) return;
  if (!onbAllDone(u)) return;
  ob.rewarded = true; addXp(u.name, 100, 'rehber'); save();
  io.to('user:' + name).emit('onbReward', {}); pushUsers();
}
// Eski hesaplar da hak ettiyse alsın: parça parça (olay döngüsü 20 ms'den uzun kilitlenmesin)
setTimeout(() => { const names = Object.keys(db.users); let i = 0; const adim = () => { const t0 = performance.now(); while (i < names.length && performance.now() - t0 < 20) onbAward(names[i++]); if (i < names.length) setImmediate(adim); }; adim(); }, 5000);
const setupOf = s => { if (!s.setup) s.setup = (s.createdAt || 0) < ONB_SINCE || s.public ? { done: true } : {}; return s.setup; };
const onbOf = u => { if (!u.onb) u.onb = (u.createdAt || 0) < ONB_SINCE ? { done: true } : {}; return u.onb; };

const QUESTIONS = ['Issız bir adaya düşsen yanına alacağın 3 şey ne?', 'Hayatında izlediğin en iyi film hangisi?', 'Süper gücün olsa ne olurdu?', 'En sevdiğin yemek ne, kim yapıyor en iyisini?',
  'Zaman makinen olsa hangi yıla giderdin?', 'Bu aralar hangi şarkıyı dinlemeden duramıyorsun?', 'Çocukken ne olmak istiyordun?', 'Bir gün başka biri olabilsen kim olurdun?',
  'En komik anın hangisi?', 'Hiç unutamadığın bir oyun var mı?', 'Bir milyon kazansan ilk ne yapardın?', 'En sevdiğin mevsim hangisi, neden?', 'Sabah insanı mısın gece kuşu mu?',
  'Gitmek istediğin bir ülke?', 'Son okuduğun kitap neydi?', 'Kahve mi çay mı?', 'Hiç denemediğin ama denemek istediğin bir şey?', 'Bu hafta seni en çok ne mutlu etti?',
  'Bir dizinin içinde yaşayabilsen hangisi olurdu?', 'Kendine 10 yıl önce bir tavsiye verebilsen ne derdin?'];
const today = () => new Date().toISOString().slice(0, 10);
function birthdays(s) {
  const md = ymd().slice(5);
  if (s.bday === ymd()) return;
  const ch = s.channels.find(c => c.type === 'text' && !c.news && !everyoneDenied(ovOf(s, c), 'send')) || s.channels.find(c => c.type === 'text'); if (!ch) return;
  const who = membersOf(s).filter(n => db.users[n]?.birthday === md);
  s.bday = ymd();
  for (const n of who) {
    const msg = { id: id(), kind: 'birthday', time: Date.now(), text: n, reactions: {} };
    (db.messages[ch.id] ||= []).push(msg);
    io.to(ch.id).emit('message', { channelId: ch.id, msg });
  }
  if (who.length) save();
}
function dailyQuestion(s) {
  birthdays(s);
  const ch = s.channels.find(c => c.type === 'text' && !c.news && !everyoneDenied(ovOf(s, c), 'send')) || s.channels.find(c => c.type === 'text');
  if (!ch || s.daily === today()) return;
  s.daily = today();
  const q = QUESTIONS[Math.floor(Date.now() / 864e5) % QUESTIONS.length];
  const msg = { id: id(), kind: 'daily', time: Date.now(), text: q, reactions: {} };
  (db.messages[ch.id] ||= []).push(msg); save();
  io.to(ch.id).emit('message', { channelId: ch.id, msg });
}
function winnerOf(b) {
  for (const [a, c, d] of [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]]) if (b[a] !== '.' && b[a] === b[c] && b[a] === b[d]) return b[a];
  return b.includes('.') ? null : 'draw';
}
const watch = new Map(); // kanal -> {videoId, playing, time, at, by}
// ----- Birlikte dinle (sesli oda) -----
// Telif: Kanka ses ÇALMAZ ve YouTube'dan ses çekmez. Herkes kendi cihazındaki resmi YouTube oynatıcısıyla dinler
// (video görünür, reklamlar YouTube'un); sunucu sadece ortak sırayı ve "şu şarkı, şu saniye" bilgisini tutar.
// Spotify için de sadece kullanıcının açtığı Spotify Jam bağlantısı paylaşılır.
const dinle = new Map(); // ses odası -> { q: [{id, vid, t, kanal, by}], cur: {…, start, dur, paused, pos}, oy: Set, jam: {url, by}, tm }
const DINLE_SIRA = 50, DINLE_KISI = 10;
// Birlikte dinle durumda: oynatıcısı gerçekten çalan kişi (istemci bildirir), şarkı durdurulmamışsa. Oda/sunucu adı gösterilmez.
const dinleAkt = new Map(), dinleAktSig = new Map(); // ad → oda · ad → son gönderilen şarkı imzası
function dinleMuzik(n) {
  const ch = dinleAkt.get(n), c = ch && dinle.get(ch)?.cur; if (!c || c.paused || !voice.get(ch) || ![...voice.get(ch).values()].includes(n)) return null;
  return { title: c.t, artist: c.kanal || null, art: `https://i.ytimg.com/vi/${c.vid}/mqdefault.jpg`, url: 'https://www.youtube.com/watch?v=' + c.vid, src: 'kanka', start: c.start, ...(c.dur ? { dur: c.dur * 1000 } : {}) };
}
function dinleAktGuncelle(ch) { // şarkı değişti / durdu: o odada dinleyenlerin durumu
  for (const [n, c] of dinleAkt) { if (c !== ch) continue; const m = dinleMuzik(n), sig = m ? m.title + '|' + m.start + '|' + (m.dur || 0) : '';
    if (dinleAktSig.get(n) === sig) continue; dinleAktSig.set(n, sig); if (!m) dinleAkt.delete(n); const u = db.users[n]; if (u) pushActivity(u); } }
const dinleKim = ch => [...new Set(voice.get(ch)?.values() || [])].filter(n => db.users[n] && !db.users[n].bot);
const dinleGerek = ch => Math.max(1, Math.ceil(dinleKim(ch).length / 2));
function dinleOut(ch) { const d = dinle.get(ch); if (!d) return null; return { q: d.q, cur: d.cur, oy: [...d.oy], gerek: dinleGerek(ch), jam: d.jam || null, now: Date.now() }; }
function dinleYay(ch) { io.to('v:' + ch).emit('dinle', { ch, d: dinleOut(ch) }); dinleAktGuncelle(ch); if (typeof pushDinleState === 'function') pushDinleState(); }
function dinleBos(ch) { const d = dinle.get(ch); if (!d) return; clearTimeout(d.tm); dinle.delete(ch); dinleYay(ch); }
function dinleZaman(ch) { const d = dinle.get(ch); if (!d?.cur) return; clearTimeout(d.tm); if (!d.cur.dur || d.cur.paused) return;
  d.tm = setTimeout(() => dinleSonraki(ch), Math.max(500, d.cur.start + d.cur.dur * 1000 - Date.now() + 1500)); }
function dinleSonraki(ch) {
  const d = dinle.get(ch); if (!d) return; clearTimeout(d.tm); d.oy.clear();
  const n = d.q.shift(); d.cur = n ? { ...n, start: Date.now() + 1500, dur: 0, paused: false, pos: 0 } : null; // 1,5 sn: herkesin oynatıcısı yüklensin
  if (!d.cur && !d.jam) return dinleBos(ch);
  dinleYay(ch);
}
function dinleCikti(ch, n) {
  if (dinleAkt.get(n) === ch) { dinleAkt.delete(n); dinleAktSig.delete(n); const u = db.users[n]; if (u) pushActivity(u); }
  const d = dinle.get(ch); if (!d) return;
  if (!dinleKim(ch).length) return dinleBos(ch);
  if (!dinleKim(ch).includes(n)) { d.oy.delete(n); if (d.jam?.by === n) d.jam = null; }
  if (!d.cur && !d.jam && !d.q.length) return dinleBos(ch);
  if (d.cur && d.oy.size >= dinleGerek(ch)) return dinleSonraki(ch);
  dinleYay(ch);
}
// /çal (/play) sohbette kullanılınca Kanka Bot komutun yazıldığı odaya kart bırakır (sunucuda Kanka Bot ekli ve Müzik modülü açıksa)
function dinleDuyur(by, from, ch, it, sira) {
  const t = findChannel(from), v = findChannel(ch); if (!t || !v || (t.c.type || 'text') !== 'text' || t.s.id !== v.s.id) return;
  if (!botOn(t.s, 'muzik') || !chPerm(t.s, t.c, by, 'send') || timedOut(t.s, by) || limited('dnduyur|' + by, 6, 60e3)) return;
  const msg = { id: id(), author: BOT_NAME, kind: 'bot', time: Date.now(),
    bot: { title: sira ? `🎵 Sıraya eklendi · ${sira}.` : '🎵 Çalıyor', text: `**${it.t}**${it.kanal ? ' · ' + it.kanal : ''}\n🔊 ${v.c.name} · @${by} açtı`, tone: 'ok' },
    dinle: { vid: it.vid, t: it.t, kanal: it.kanal || '', ch, oda: v.c.name, by, sira }, reactions: {} };
  const list = (db.messages[from] ||= []); list.push(msg); if (list.length > 2000) list.shift();
  save(); io.to(from).emit('message', { channelId: from, msg });
}
// Video adı (YouTube oEmbed, anahtar gerekmez). Sahibi başka sitelerde oynatılmasını kapattıysa 401/403 döner.
// İsimle arama: YouTube Data API (search.list = 100 birim, günlük ücretsiz kota 10.000 → ~100 arama). Aynı arama 24 saat önbellekten gelir.
const ytAraOnb = new Map(); let ytKotaBitti = 0; const ytGun = { gun: '', n: 0, onb: 0 };
const ytHtml = s => String(s || '').replace(/&(amp|lt|gt|quot|#39|#x27);/g, (m, x) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" })[x]);
async function ytAra(q) {
  const key = ytKey(); if (!key) return { error: 'İsimle arama henüz açık değil. YouTube linki yapıştır.' };
  const n = String(q || '').toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim().slice(0, 100); if (n.length < 2) return { error: 'Şarkı adı yaz ya da YouTube linki yapıştır' };
  const gun = new Date().toISOString().slice(0, 10); if (ytGun.gun !== gun) Object.assign(ytGun, { gun, n: 0, onb: 0 });
  const o = ytAraOnb.get(n); if (o && Date.now() - o.at < 864e5) { ytGun.onb++; return { sonuc: o.r }; }
  if (Date.now() < ytKotaBitti) return { error: 'Bugünlük arama hakkı doldu. YouTube linki yapıştırarak ekleyebilirsin.' };
  try {
    const r = await fetch('https://www.googleapis.com/youtube/v3/search?' + new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '5', regionCode: 'TR', q: n, key }), { signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const why = j.error?.errors?.[0]?.reason || '';
      if (/quota/i.test(why)) { ytKotaBitti = Date.now() + 3600e3; return { error: 'Bugünlük arama hakkı doldu. YouTube linki yapıştırarak ekleyebilirsin.' }; }
      console.warn('[yt-ara]', r.status, why); return { error: 'Arama şu an çalışmıyor. YouTube linki yapıştır.' }; }
    ytGun.n++;
    const res = (j.items || []).filter(x => /^[\w-]{11}$/.test(x.id?.videoId || '') && x.snippet?.liveBroadcastContent !== 'live')
      .map(x => ({ vid: x.id.videoId, t: clean(ytHtml(x.snippet.title), 120), kanal: clean(ytHtml(x.snippet.channelTitle), 60) }));
    if (ytAraOnb.size > 1000) ytAraOnb.delete(ytAraOnb.keys().next().value);
    ytAraOnb.set(n, { at: Date.now(), r: res });
    return res.length ? { sonuc: res } : { error: 'Bulunamadı. Başka bir şekilde yaz ya da link yapıştır.' };
  } catch { return { error: 'Arama şu an çalışmıyor. YouTube linki yapıştır.' }; }
}
async function ytBilgi(vid) {
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + vid), { signal: AbortSignal.timeout(5000) });
    if (r.status === 401 || r.status === 403) return { gomulemez: true };
    if (r.status === 404 || r.status === 400) return { yok: true };
    if (!r.ok) return null;
    const j = await r.json(); return { t: clean(String(j.title || ''), 120), kanal: clean(String(j.author_name || ''), 60) };
  } catch { return null; }
}
const AUDIO_RE = /^\/uploads\/[a-f0-9]+\.(webm|ogg|m4a|mp4)$/;
// ---------- Ses paneli ----------
// Hazır sesler herkese açık; her sunucu en çok SB_MAX ses ekleyebilir (en fazla 5 sn, WAV olarak yüklenir: tarayıcı kırpıp dönüştürür).
const SB_DEFAULTS = [['korna', 'Korna', '📯'], ['ba-dum-tss', 'Ba dum tss', '🥁'], ['alkis', 'Alkış', '👏'], ['tada', 'Tada', '🎉'], ['yanlis', 'Yanlış', '❌'], ['dramatik', 'Dramatik', '😱'],
  ['kriket', 'Sessizlik', '🦗'], ['ding', 'Ding', '🔔'], ['boing', 'Boing', '🤸'], ['vuuu', 'Vuuu', '💨'], ['seviye', 'Seviye atladı', '🆙'], ['pop', 'Pop', '🫧']]
  .map(([f, name, emoji]) => ({ id: 'd:' + f, name, emoji, vol: 0.8, url: `/ses-paneli/${f}.mp3`, def: true }));
const SB_MAX = 30, SB_MAX_SEC = 5.2, SB_MAX_BYTES = 520 * 1024;
// Gelen WAV gerçekten kısa, düz PCM bir ses mi? (süre başlıktaki veri boyutundan hesaplanır)
function wavInfo(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let i = 12, fmt = null, data = 0;
  while (i + 8 <= buf.length) {
    const id = buf.toString('ascii', i, i + 4), n = buf.readUInt32LE(i + 4);
    if (id === 'fmt ') fmt = { pcm: buf.readUInt16LE(i + 8), ch: buf.readUInt16LE(i + 10), rate: buf.readUInt32LE(i + 12), bits: buf.readUInt16LE(i + 22) };
    else if (id === 'data') { data = Math.min(n, buf.length - i - 8); break; }
    i += 8 + n + (n & 1);
  }
  if (!fmt || fmt.pcm !== 1 || ![1, 2].includes(fmt.ch) || fmt.rate < 8000 || fmt.rate > 48000 || ![8, 16].includes(fmt.bits) || !data) return null;
  return { sec: data / (fmt.rate * fmt.ch * fmt.bits / 8) };
}
const sbFind = (s, sid) => typeof sid !== 'string' ? null : sid.startsWith('d:') ? SB_DEFAULTS.find(x => x.id === sid) : (s?.sounds || []).find(x => x.id === sid);
const sbCanManage = (s, n) => s.owner === n || can(s, n, 'manageSounds');
const sbCanAdd = (s, n) => s.members.includes(n) && (sbCanManage(s, n) || (!s.public && s.sbAll !== false));
const slowMap = new Map();
const BAD = ['amk', 'aq', 'orospu', 'piç', 'siktir', 'sik', 'yarrak', 'göt', 'ananı', 'amına', 'oç', 'pezevenk', 'kahpe', 'gavat', 'fuck', 'shit', 'bitch'];
const BAD_RE = new RegExp(`(?<![\\p{L}])(${BAD.join('|')})(?![\\p{L}])`, 'giu');
const filterText = t => t.replace(BAD_RE, w => '★'.repeat([...w].length));
function audit(s, by, action, target = '') {
  (s.audit ||= []).unshift({ time: Date.now(), by, action, target });
  s.audit.length = Math.min(s.audit.length, 200);
  if (s.bot?.mod?.on && s.bot.mod.logCh && by !== BOT_NAME && !/^Mesaj sildi$/.test(action)) setTimeout(() => modLog(s, { title: action, text: by + (target ? ' → ' + target : ''), tone: /Yasak|attı|Sustur|sildi|aldı/i.test(action) ? 'warn' : 'info' }), 0);
}
// ---------- Kanka Bot ----------
// Sunucuya özel hazır bot modülleri. Her sunucuda s.bot = { mod: {...}, ... }
const BOT_NAME = 'Kanka Bot';
const BOT_MODS = {
  mod: { on: false, antinuke: true, invites: true, links: false, spam: true, mentions: true, caps: false, words: '', logCh: null, warnLimit: 3 },
  welcome: { on: false, ch: null, text: '{üye} aramıza katıldı! 🎉 Kendini #tanışma odasında tanıt.', count: true, role: null, bye: false, byeText: '{üye} aramızdan ayrıldı. Yolun açık olsun 👋' },
  autorole: { on: false, roles: [], when: 'join', delayMin: 10, pending: {} },
  muzik: { on: true, oylama: true, kisi: 10 }, // Birlikte dinle: /çal duyurusu (Kanka Bot ekliyse), atlama oyu, kişi başı sıra
  ticket: { on: false, panelCh: null, role: null, askReason: true, panelText: 'Bir sorunun mu var? Talebini aç, yetkililer en kısa sürede ilgilenecek.', welcome: 'Merhaba {üye}! Talebini buraya yazabilirsin. Yetkililer en kısa sürede bakacak.', cooldownMin: 10, seq: 0 },
};
const WELCOME_TITLES = ['👋 Aramıza hoş geldin!', '🎉 Yeni kanka geldi!', '🦝 Bir kanka daha!', '🚀 Ekibe katıldı!', '✨ Selam, yeni yüz!'];
const ordinalTr = n => n + '.';
// Karşılama modülü: yeni üyeyi seçilen odada kartla karşılar, sırasını söyler, istersen rol verir
function welcomeChannel(s, w) {
  return s.channels.find(c => c.id === w.ch && (c.type || 'text') === 'text')
    || s.channels.find(c => (c.type || 'text') === 'text' && !c.news && !everyoneDenied(ovOf(s, c), 'send'));
}
function welcomeFill(s, t, name, count) {
  return String(t || '').replace(/\{(üye|uye|kullanıcı)\}/gi, '@' + name).replace(/\{sunucu\}/gi, s.name).replace(/\{(sayı|sayi)\}/gi, String(count));
}
// ---- Partner kampanyası: partnerin davetiyle gelen ve aktif kalan üyeler (ödeme hesabı için)
// s.partnerCamp = { start, end, rate, bonusAt, bonus, minDays, onlyNew, by, at } · s.actDays[n] = ['2026-12-03', ...] (sadece kampanya sürerken tutulur)
function partnerAct(s, n) {
  const c = s.partnerCamp, now = Date.now(); if (!c || now < c.start || now > c.end + 864e5 || n === s.owner || db.users[n]?.bot) return;
  const d = dayKeyTR(), a = ((s.actDays ||= {})[n] ||= []); if (a[a.length - 1] !== d) { a.push(d); if (a.length > 62) a.splice(0, a.length - 62); }
}
// ==== Kanka Kalkan: partner kampanyasında yan hesap koruması (12 Aralık 2026) ====
// Kural bu andan sonra katılanlara uygulanır; önceki davetler eskisi gibi sayılır (kullanıcı kararı: "haksızlık olmasın").
const DUP_KURAL = Date.parse('2026-12-12T00:25:00+03:00');
// Gerçek aktivite: o gün sunucuda mesaj yazmak ya da seste, odada en az 2 kişi varken mikrofonu açık en az 10 dakika durmak.
// (Eski kuralda seste sadece durmak da sayılıyordu; yan hesaplar sessizce bekletilerek gün dolduruluyordu.)
function partnerReal(s, n) {
  const c = s.partnerCamp, now = Date.now(); if (!c || now < c.start || now > c.end + 864e5 || n === s.owner || db.users[n]?.bot) return;
  const d = dayKeyTR(), a = ((s.actReal ||= {})[n] ||= []); if (a[a.length - 1] !== d) { a.push(d); if (a.length > 62) a.splice(0, a.length - 62); }
}
function partnerVoiceMin(s, n) { // dakikalık ses döngüsünden: mikrofonu açık bir dakika
  const d = dayKeyTR(), v = ((s.actVm ||= {})[n] ||= { d, m: 0 }); if (v.d !== d) { v.d = d; v.m = 0; }
  if (++v.m === 10) partnerReal(s, n);
}
// Geçici (tek kullanımlık) e-posta alan adları
const GECICI_MAIL = new Set(['mailinator.com', 'yopmail.com', 'yopmail.fr', 'yopmail.net', '10minutemail.com', '10minutemail.net', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamail.biz', 'guerrillamailblock.com', 'grr.la', 'sharklasers.com', 'pokemail.net', 'spam4.me',
  'temp-mail.org', 'temp-mail.io', 'tempmail.com', 'tempmail.net', 'tempmail.plus', 'tempmailo.com', 'tempmail.dev', 'tempail.com', 'tempr.email', 'tmpmail.org', 'tmpmail.net', 'tmpeml.com', 'emltmp.com', 'trashmail.com', 'trashmail.de', 'trashmail.net', 'getnada.com', 'nada.email',
  'dispostable.com', 'maildrop.cc', 'mohmal.com', 'emailondeck.com', 'fakeinbox.com', 'throwawaymail.com', 'mintemail.com', 'burnermail.io', 'discard.email', 'discardmail.com', 'spamgourmet.com', 'mailnesia.com', 'moakt.com', 'moakt.cc', 'emailfake.com', 'email-fake.com',
  '1secmail.com', '1secmail.org', '1secmail.net', 'inboxkitten.com', 'mail.tm', 'minuteinbox.com', 'dropmail.me', 'byom.de', 'cmail.club', 'mailpoof.com', 'mytemp.email', 'tempinbox.com', 'mail7.io', 'linshiyouxiang.net', 'mvrht.net', 'mailcatch.com', 'fexbox.org', 'rover.info',
  'tempmailaddress.com', 'temporary-mail.net', 'spambox.us', 'mailforspam.com', 'wegwerfmail.de', 'jetable.org', 'harakirimail.com', 'anonbox.net', 'mailsac.com', 'luxusmail.org', 'zetmail.com', 'smailpro.com', 'emailtemporanea.net', 'disposablemail.com', 'gufum.com', 'tmail.ws']);
const geciciMail = e => { const d = String(e || '').toLowerCase().split('@')[1] || ''; return GECICI_MAIL.has(d) || [...GECICI_MAIL].some(x => d.endsWith('.' + x)); };
// Bütün hesapların cihaz izleri: tür:özet → hesaplar (60 sn önbellek). d: tarayıcı/uygulama kimliği, n: telefonun donanım kimliği, f: tarayıcı izi
let idxCache = { at: 0, m: null };
function idIndex() {
  if (idxCache.m && Date.now() - idxCache.at < 60e3) return idxCache.m;
  const m = new Map(), add = (k, n) => { let st = m.get(k); if (!st) m.set(k, st = new Set()); st.add(n); };
  for (const u of Object.values(db.users)) { if (!u || u.bot) continue; const S = u.idSeen || {}, R = u.reg || {};
    for (const t of ['d', 'n', 'f']) { for (const x of S[t] || []) add(t + ':' + x.h, u.name); if (R[t]) add(t + ':' + R[t], u.name); } }
  idxCache = { at: Date.now(), m }; return m;
}
const idsOf = (n, t) => { const u = db.users[n]; const st = new Set((u?.idSeen?.[t] || []).map(x => x.h)); if (u?.reg?.[t]) st.add(u.reg[t]); return st; };
const nm3 = a => a.slice(0, 3).join(', ') + (a.length > 3 ? ` +${a.length - 3}` : '');
// Her katılan için durum: ok (sayılır) · inceleme (ekip bakana kadar sayılmaz) · red (sayılmaz) · eski (kural öncesi, eskisi gibi)
function kalkan(s, rows) {
  const idx = idIndex(), owner = s.owner, O = { d: idsOf(owner, 'd'), n: idsOf(owner, 'n'), f: idsOf(owner, 'f'), s: idsOf(owner, 's'), i: idsOf(owner, 'i') };
  const R = new Set(rows.map(r => r.name)), rev = s.partnerReview || {};
  const fCnt = new Map(); for (const r of rows) for (const h of idsOf(r.name, 'f')) fCnt.set(h, [...(fCnt.get(h) || []), r.name]);
  // yaygın iz: aynı model telefon/tarayıcıda iz herkeste aynı çıkabilir; kampanya dışında 8+ hesapta görülen iz kimseyi işaretlemez
  const yaygin = h => [...(idx.get('f:' + h) || [])].filter(o => !R.has(o) && o !== owner).length >= 8;
  const iCnt = new Map(); for (const r of rows) for (const h of idsOf(r.name, 'i')) iCnt.set(h, [...(iCnt.get(h) || []), r.name]);
  const regI = new Map(); for (const r of rows) { const g = db.users[r.name]?.reg; if (g?.i) regI.set(g.i, [...(regI.get(g.i) || []), { n: r.name, at: g.at || 0 }]); }
  for (const r of rows) {
    const u = db.users[r.name], red = [], inc = [], D = idsOf(r.name, 'd'), N = idsOf(r.name, 'n'), F = idsOf(r.name, 'f'), Sn = idsOf(r.name, 's'), I = idsOf(r.name, 'i');
    // 1) sert kurallar: cihaz ortaklığı
    if ([...D].some(h => O.d.has(h)) || [...N].some(h => O.n.has(h))) red.push('sahiple aynı cihaz');
    const others = new Set(); for (const [t, H] of [['d', D], ['n', N]]) for (const h of H) for (const o of idx.get(t + ':' + h) || []) if (o !== r.name && o !== owner) others.add(o);
    if (others.size) red.push(`başka hesapla aynı cihaz: ${nm3([...others])}`);
    const fOwn = [...F].some(h => O.f.has(h) && !yaygin(h)), iOwn = [...I].some(h => O.i.has(h));
    if (fOwn && iOwn) red.push('sahiple aynı tarayıcı ve bağlantı');
    // 2) şüphe: ekip inceleyip onaylayana kadar sayılmaz
    if (fOwn && !iOwn) inc.push(`sahiple aynı tarayıcı izi${[...Sn].some(h => O.s.has(h)) ? ' ve ağ' : ''}`);
    if (iOwn && !fOwn) inc.push('sahiple aynı bağlantı');
    const fSame = new Set(); for (const h of F) if (!yaygin(h)) for (const o of fCnt.get(h) || []) if (o !== r.name) fSame.add(o);
    if (fSame.size) inc.push(`aynı tarayıcı izi: ${nm3([...fSame])}`);
    const g = u?.reg; if (g?.i) { const near = (regI.get(g.i) || []).filter(x => x.n !== r.name && Math.abs(x.at - (g.at || 0)) <= 2 * 3600e3); if (near.length >= 2) inc.push(`aynı bağlantıdan toplu kayıt: ${nm3(near.map(x => x.n))}`); }
    const iSame = new Set(); for (const h of I) for (const o of iCnt.get(h) || []) if (o !== r.name) iSame.add(o);
    if (iSame.size >= 3 && !inc.some(x => x.startsWith('aynı bağlantıdan'))) inc.push(`${iSame.size + 1} katılan aynı bağlantıda: ${nm3([...iSame])}`);
    if (geciciMail(u?.email)) inc.push('geçici e-posta');
    if (g && g.k === 'w' && !g.f && !g.n) inc.push('kayıtta cihaz izi yok');
    r.why = [...red, ...inc];
    if (r.joined < DUP_KURAL) { r.st = 'eski'; continue; }
    const ov = rev[r.name]?.v;
    r.st = ov === 'ok' ? 'ok' : ov === 'red' ? 'red' : red.length ? 'red' : inc.length ? 'inceleme' : 'ok';
    if (ov) r.ovBy = rev[r.name].by;
  }
}
function partnerStats(s, admin = false) {
  const c = s.partnerCamp; if (!c) return null;
  const from = dayKeyTR(c.start), to = dayKeyTR(c.end), now = Date.now(), kDay = dayKeyTR(DUP_KURAL);
  // ayrılan da listede kalsın (ödemeye sayılmaz ama görünür): kampanya içindeki ilk katılış
  const joins = { ...Object.fromEntries(Object.entries(s.joinedAt || {}).filter(([n, t]) => t >= c.start && t <= c.end)), ...(s.partnerJoins || {}) };
  const rows = Object.entries(joins).filter(([n, t]) => t >= c.start && t <= c.end && n !== s.owner && db.users[n] && !db.users[n].bot && !staffRank(n)) /* Kanka ekibi (rozet vermek için katılan) sayılmaz */.map(([n, t]) => {
    const u = db.users[n], isNew = (u.createdAt || 0) >= c.start - 6e5, still = s.members.includes(n);
    // kural öncesi katılan: her türlü aktivite; sonrası: kural gününe kadar eski, sonra gerçek aktivite
    const old = (s.actDays?.[n] || []).filter(d => d >= from && d <= to), real = (s.actReal?.[n] || []).filter(d => d >= from && d <= to);
    const days = t < DUP_KURAL ? old.length : new Set([...old.filter(d => d < kDay), ...real]).size;
    return { name: n, joined: t, isNew, still, days };
  }).sort((a, b) => b.joined - a.joined);
  kalkan(s, rows);
  for (const r of rows) { r.ok = r.still && r.days >= c.minDays && (!c.onlyNew || r.isNew) && (r.st === 'ok' || r.st === 'eski'); r.dup = r.st === 'red'; r.rev = r.st === 'inceleme'; }
  const paid = rows.filter(r => r.ok).length, bonus = paid >= c.bonusAt ? c.bonus : 0;
  const daily = {}; for (const r of rows) { const k = dayKeyTR(r.joined); daily[k] = (daily[k] || 0) + 1; }
  // partner sebepleri görmez (kuralların nasıl atlatılacağı öğrenilmesin); sadece durum
  const out = rows.slice(0, 500).map(r => { const o = { name: r.name, joined: r.joined, isNew: r.isNew, still: r.still, days: r.days, ok: r.ok, dup: r.dup, rev: r.rev, st: r.st };
    if (admin) { if (r.why?.length) o.sus = r.why; if (r.ovBy) o.ovBy = r.ovBy; } return o; });
  return { camp: { start: c.start, end: c.end, rate: c.rate, bonusAt: c.bonusAt, bonus: c.bonus, minDays: c.minDays, onlyNew: c.onlyNew }, now, ended: now > c.end,
    sum: { joined: rows.length, fresh: rows.filter(r => r.isNew).length, stayed: rows.filter(r => r.still).length, paid, bonus, total: paid * c.rate + bonus,
      dup: rows.filter(r => r.dup).length, review: rows.filter(r => r.rev && r.still).length, dupFrom: DUP_KURAL, ...(admin ? { sus: 1 } : {}) }, daily, rows: out };
}

// ---- İlgi alanı seçimi (Discord'daki "onboarding" gibi): üye katılınca ne ile ilgilendiğini seçer, seçeneğe bağlı roller verilir.
// Odaların kimde görüneceğini rollerin oda izinleri belirler; burada sadece rol dağıtılır. Yetkisi olan roller seçeneğe bağlanamaz.
// İlgi alanı → kategori bağlantısı izinlere yazılır: bağlı kategoride @everyone görmez, seçeneğin rolleri görür.
// Kendi izni olan (kategoriyle eşitlenmemiş) odalara da aynısı yazılır. Bağlantı kalkınca sadece bizim eklediğimiz izinler geri alınır.
function picksCatPerms(s, oldOpts, newOpts) {
  const grants = opts => { const m = new Map(); for (const o of opts) for (const k of o.cats || []) { const st = m.get(k) || new Set(); for (const r of o.roles) st.add(r); m.set(k, st); } return m; };
  const before = grants(oldOpts), after = grants(newOpts);
  const targets = k => [(s.categories || []).find(c => c.id === k), ...(s.channels || []).filter(ch => ch.cat === k && !ch.sync)].filter(Boolean);
  const setView = (x, who, v) => { x.perms ||= {}; const o = { ...(x.perms[who] || {}) }; if (v === undefined) delete o.view; else o.view = v; if (Object.keys(o).length) x.perms[who] = o; else delete x.perms[who]; };
  for (const [k, rs] of before) for (const x of targets(k)) {
    for (const r of rs) if (!after.get(k)?.has(r)) setView(x, r, undefined);
    if (!after.has(k)) setView(x, '@everyone', undefined);
  }
  for (const [k, rs] of after) for (const x of targets(k)) { setView(x, '@everyone', false); for (const r of rs) setView(x, r, true); }
}
const pickRole = (s, id) => (s.customRoles || []).find(r => r.id === id && !r.bot && !r.perms?.length);
const picksOut = s => s.picks?.enabled && s.picks.options?.length ? { title: s.picks.title || 'Neyle ilgileniyorsun?', multi: s.picks.multi !== false,
  options: s.picks.options.map(o => ({ id: o.id, emoji: o.emoji || '', label: o.label, desc: o.desc || '', roles: o.roles.filter(r => pickRole(s, r)) })) } : null;
function picksApply(s, name, ids) {
  const p = picksOut(s); if (!p || !s.members.includes(name)) return false;
  ids = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(i => p.options.some(o => o.id === i)); if (!p.multi) ids = ids.slice(0, 1);
  const all = new Set(p.options.flatMap(o => o.roles)), want = new Set(p.options.filter(o => ids.includes(o.id)).flatMap(o => o.roles).filter(rid => s.customRoles?.some(r => r.id === rid && !r.bot && !r.perms?.length))); // sonradan yetki eklenen rol seçimle alınamaz
  s.memberRoles ||= {}; s.memberRoles[name] = [...(s.memberRoles[name] || []).filter(r => !all.has(r)), ...want];
  (s.pickDone ||= {})[name] = ids; return true;
}
// ---- Oto-rol: yeni gelene (hemen / kuralları kabul edince / X dakika sonra) roller ver ----
const autoRoleList = s => (s.bot?.autorole?.roles || []).map(id => (s.customRoles || []).find(r => r.id === id && !r.bot)).filter(Boolean);
const botCanGive = (s, r) => { const br = botRole(s); return !br || idxOf(s.customRoles, r) > idxOf(s.customRoles, br); };
function autoRoleGive(s, name, { log = true, push = true } = {}) {
  if (!botOn(s, 'autorole') || s.public || name === BOT_NAME || !s.members.includes(name) || s.bans?.[name]) return [];
  const gave = [], blocked = [];
  s.memberRoles ||= {}; const l = (s.memberRoles[name] ||= []);
  for (const r of autoRoleList(s)) {
    if (l.includes(r.id)) continue;
    if (r.perms?.length) { blocked.push(r.name + ' (yetkili rol)'); continue; }
    if (!botCanGive(s, r)) { blocked.push(r.name); continue; }
    l.push(r.id); gave.push(r.name);
  }
  if (blocked.length && log) modLog(s, { title: '🏷️ Oto-rol: bazı roller verilemedi', text: `${blocked.join(', ')} verilemedi. Roller sekmesinde Kanka Bot rolünü bu rollerin üstüne taşı; yetkisi olan roller otomatik verilmez.`, tone: 'warn' });
  if (gave.length && push) { save(); pushServers(membersOf(s)); }
  return gave;
}
// Katılınca çağrılır: hemen ver ya da sıraya koy. Karşılama kartında gösterilsin diye verilen rollerin adını döner.
function autoRoleOnJoin(s, name) {
  if (!botOn(s, 'autorole') || s.public) return [];
  const a = s.bot.autorole, rulesGate = a.when === 'rules' && s.welcome?.enabled && s.owner !== name && !s.accepted?.[name];
  if (a.when === 'delay' && a.delayMin > 0) { (a.pending ||= {})[name] = Date.now() + a.delayMin * 60e3; save(); return []; }
  if (rulesGate) return [];
  return autoRoleGive(s, name, { push: false });
}
setInterval(() => { // gecikmeli oto-rol
  const now = Date.now();
  for (const s of db.servers) { const p = s.bot?.autorole?.pending; if (!p) continue;
    for (const [n, t] of Object.entries(p)) if (t <= now) { delete p[n]; if (botOn(s, 'autorole') && s.members.includes(n)) autoRoleGive(s, n); } }
}, 30e3);
for (const sv of db.servers || []) if (sv.bot?.welcome?.role) botCfg(sv); // karşılamadaki eski tek rolü oto-role taşı
// ---- Sistem mesajları: biri katılınca / uygulama eklenince seçilen odaya tek satır (bot gerekmez) ----
// s.sys = { join, ch, apps, wave }. Yeni sunucularda açık, eski sunucularda sahibi açana kadar kapalı.
const SYS_YENI = { join: true, ch: null, apps: true, wave: true };
const sysCfg = s => ({ join: false, ch: null, apps: false, wave: true, ...(s.sys || {}) });
const SYS_GELDI = ['{ad} geldi, herkes bir selam çaksın!', '{ad} kapıdan girdi, çaylar ondan!', 'Bir {ad} ekibe katıldı.', '{ad} aramıza katıldı, yer açın kankalar!',
  'Selam {ad}, hoş geldin!', '{ad} ışınlandı. Hoş geldin!', '{ad} geldi, sohbet şenlendi.', 'Kapı çaldı, gelen {ad}!', '{ad} sunucuya adım attı.', 'Bakın kim geldi: {ad}!',
  '{ad} uğradı, kalsın bence.', '{ad} burada, parti başlasın!', 'Hoş geldin {ad}, kendini evinde hisset.', '{ad} yolu bulmuş, hoş geldin!', 'Ekibe yeni oyuncu: {ad}.',
  '{ad} lobiye katıldı.', '{ad} geldi, simitler bizden!', 'Yeni kanka alarmı: {ad}!', '{ad} paraşütle indi.', '{ad} sahneye çıktı, alkışlar!',
  'Hoş geldin {ad}, umarız çekirdek getirmişsindir.', '{ad} geldi, şimdi tam olduk.', 'Merhaba {ad}! Seni bekliyorduk.', '{ad} sunucuya giriş yaptı.', '{ad} aramızda, gözünüz aydın!',
  'Bir kanka daha: {ad}.', '{ad} geldi, ortam ısındı.', '{ad} kervana katıldı.', 'İşte geldi: {ad}!', '{ad} sohbete daldı, hoş geldin!'];
function sysKanal(s) {
  const txt = c => c && (c.type || 'text') === 'text' && !c.ticket && !everyoneDenied(ovOf(s, c), 'view');
  const c = sysCfg(s).ch && s.channels.find(x => x.id === sysCfg(s).ch);
  return txt(c) ? c : s.channels.find(x => txt(x) && /^genel$/i.test(x.name)) || s.channels.find(x => txt(x) && !x.news && !everyoneDenied(ovOf(s, x), 'send')) || s.channels.find(txt) || null;
}
function sysPost(chId, sj, text) {
  const msg = { id: id(), kind: 'system', time: Date.now(), text: clean(text, 300), sj, reactions: {} };
  const list = (db.messages[chId] ||= []); list.push(msg); if (list.length > 2000) list.shift();
  save(); io.to(chId).emit('message', { channelId: chId, msg });
}
const sysBurst = new Map(); // baskın: 10 sn'de 4'ten fazla katılım tek satırda toplanır
function sysJoin(s, name) {
  const c = sysCfg(s); if (!c.join || !name || name === BOT_NAME || db.users[name]?.bot) return;
  const ch = sysKanal(s); if (!ch) return;
  if (botOn(s, 'welcome') && welcomeChannel(s, s.bot.welcome)?.id === ch.id) return; // Kanka Bot aynı odada kartla karşılıyor
  const b = sysBurst.get(s.id) || { at: [], pend: [], t: null }; sysBurst.set(s.id, b);
  const now = Date.now(); b.at = b.at.filter(t => now - t < 10e3);
  if (b.at.length < 4 && !b.t) { b.at.push(now); const t = SYS_GELDI[Math.floor(Math.random() * SYS_GELDI.length)]; return sysPost(ch.id, { n: name, t }, t.replace('{ad}', name)); }
  b.pend.push(name);
  b.t ||= setTimeout(() => { const list = b.pend.splice(0); b.t = null; b.at = []; if (!list.length) return; const ch2 = sysKanal(s); if (!ch2) return;
    if (list.length === 1) { const t = SYS_GELDI[Math.floor(Math.random() * SYS_GELDI.length)]; return sysPost(ch2.id, { n: list[0], t }, t.replace('{ad}', list[0])); }
    const ilk = list.slice(0, 3), more = list.length - ilk.length;
    sysPost(ch2.id, { list: ilk, more }, `${ilk.join(', ')}${more ? ` ve ${more} kişi daha` : ''} geldi.`); }, 10e3);
}
function sysApp(s, botName) {
  const c = sysCfg(s); if (!c.apps) return; const ch = sysKanal(s); if (!ch) return;
  sysPost(ch.id, { n: botName, app: true }, `${botName} uygulaması sunucuya eklendi.`);
}
function botWelcome(s, name, arGave = []) {
  if (!botOn(s, 'welcome') || name === BOT_NAME) return;
  const w = s.bot.welcome, ch = welcomeChannel(s, w); if (!ch) return;
  const count = s.public ? userCount() : s.members.length;
  const u = db.users[name], fields = [];
  if (w.count) fields.push(['Üye', `${ordinalTr(count)} kanka`]);
  if (u && badgesOf(u).includes('beta')) fields.push(['Rozet', '🧪 Beta Tester']);
  const gave = arGave.join(', ') || null;
  if (gave) fields.push(['Rol', gave]);
  const txt = welcomeFill(s, w.text, name, count) || `@${name} aramıza katıldı!`;
  botPost(ch.id, { title: WELCOME_TITLES[count % WELCOME_TITLES.length], text: txt, tone: 'ok', fields });
  if (txt.includes('@' + name)) notifyUser(name, { from: BOT_NAME, text: txt, channelId: ch.id, where: `${s.name} · #${ch.name}`, mention: true });
}
// ---- Kanka HQ: sık sorulanlara Kanka Bot'tan hazır cevap ----
// Sadece soru gibi duran mesajlara cevap verir; aynı konuyu bir odada 3 dk, aynı kişiye 30 dk içinde tekrar anlatmaz.
const HQ_FAQ = [
  { id: 'amac', q: /(amac[ıi]|ama[çc]\s*ne|ne\s*i[şs]e\s*yar|bura(s[ıi])?\s*(ne|neresi)|kanka\s*(chat\s*|hq\s*)?(ne|nedir|neyin)|bu\s*(site|uygulama|platform)\s*ne)/,
    title: 'Kanka Chat ne? 🦝', text: 'Türk yapımı bir topluluk ve sesli sohbet uygulaması: sunucular, sesli odalar, ekran yayını, arkadaşlar, botlar. Türkiye\'de sorunsuz çalışır, tamamen ücretsiz. Yorumlara göre her gün geliştiriliyor. Nasıl kullanılacağı #nasıl-kullanılır odasında.' },
  { id: 'mobil', q: /(mobil|telefon|android|ios|iphone|play\s*store|app\s*store|apk)/,
    title: 'Telefonda var mı? 📱', text: 'Var! Telefonun tarayıcısından kankahq.com\'u aç, menüden "Ana ekrana ekle" de. Uygulama gibi açılır, bildirimler de gelir. Play Store sürümü beta bitince geliyor.' },
  { id: 'pc', q: /(windows|masa\s*[üu]st[üu]|bilgisayar\s*uygulama|pc\s*(uygulama|s[üu]r[üu]m)|\.exe|indir(ebilir|eyim|ece[ğg]|mek))/,
    title: 'Windows uygulaması 💻', text: 'Var: kankahq.com/indir/KankaChat-Kurulum.exe ya da sitenin üstündeki şeritten "Ücretsiz indir". Oyun içi bildirimler, oyun katmanı ve "Oynuyor" durumu uygulamada.' },
  { id: 'bildirim', q: /bildirim/,
    title: 'Bildirimler 🔔', text: 'Bir sunucuyu sessize almak için soldaki simgesine sağ tıkla (telefonda basılı tut) → "Sunucuyu sessize al". Tek bir oda için odanın üstündeki menüden bildirim ayarını seç. Hepsini birden: sol alttaki ⚙️ → Bildirim ve uygulama.' },
  { id: 'sunucu', q: /(sunucu|server)\w*\s*(nas[ıi]l\s*)?(kur|a[çc]|olu[şs]tur|yap)/,
    title: 'Sunucu kurmak 🏠', text: 'Soldaki çubukta + simgesine bas, adını yaz, hazır. Arkadaşlarını davet linkiyle çağırırsın, roller ve odalar sunucu ayarlarında. Herkese açık yapıp Keşfet\'te de çıkabilirsin.' },
  { id: 'discord', q: /(discord(dan|tan|la)?\s*(ne\s*)?fark|neden\s*discord\s*de[ğg]il|discord\s*var\s*(zaten|ya)|discord\s*(dururken|varken))/,
    title: 'Farkınız ne? ⚔️', text: 'Türkiye\'de erişim sorunu yok, Türkçe ve Türk kullanıcılar için yapılıyor. Ekran yayını, yüksek ses kalitesi gibi şeyler için ücretli abonelik gerekmez, hepsi ücretsiz. Bir de istekleriniz gerçekten ekleniyor: #yorumlarla-yapıyorum.' },
  { id: 'ucret', q: /([üu]cretli|[üu]cretsiz|bedava|para\s*(l[ıi]|m[ıi]|ister)|nitro|premium)/,
    title: 'Ücretli mi? 💸', text: 'Hayır, tamamen ücretsiz. Yayın kalitesi, ses kalitesi, yükleme gibi şeyler için ücretli paket yok.' },
  { id: 'ses', q: /(ses(im)?\s*(gelmiyor|gitmiyor|yok|duyulmuyor)|mikrofon(um)?\s*(çal[ıi][şs]m[ıi]yor|gitmiyor|yok|alm[ıi]yor)|beni\s*duym|duyam[ıi]yor)/, noQ: true,
    title: 'Ses sorunu 🎙️', text: 'Önce tarayıcının mikrofon iznini kontrol et (adres çubuğundaki 🔒 simgesi). Sonra sol alttaki ⚙️ → Ses ve görüntü bölümünden doğru mikrofonu seç, orada test de edebilirsin. Hâlâ olmuyorsa #hata-bildir\'e yaz.' },
  { id: 'yayin', q: /(yay[ıi]n|ekran\s*payla[şs])\w*\s*(nas[ıi]l|a[çc])/,
    title: 'Yayın açmak 📺', text: 'Bir sesli odaya gir, alttaki ses çubuğunda ekran simgesine bas. Kaliteyi (720p\'den 1440p 60 FPS\'e kadar) ve oyun sesini orada seçersin. İzleyenler "Yayını izle"ye basınca görür.' },
  { id: 'partner', q: /(partner|reklam\s*(yap|ver|al))/,
    title: 'Partnerlik 🤝', text: 'Kanka Partner rozeti alan sunucular Keşfet\'te üst sıralarda çıkar, Yıldız ayrıcalıklarını da alır. Ayrıntılar ve başvuru: kankahq.com/partner · Aktif bir sunucun varsa @Pisago\'ya da yazabilirsin.' },
  { id: 'kim', q: /(kim\s*yapt[ıi]|yapan\s*kim|kim\s*(geli[şs]tir|kodla)|sahibi\s*kim|kurucu(su)?\s*kim)/,
    title: 'Kim yapıyor? 🛠️', text: 'Kanka Chat\'i @Pisago geliştiriyor, yapım sürecini Instagram\'da paylaşıyor. Fikrin varsa #yorumlarla-yapıyorum\'a yaz.' },
  { id: 'hata', q: /((hata|bug)\s*(buldum|var|ald[ıi]m|veriyor)|çal[ıi][şs]m[ıi]yor|bozuk)/, noQ: true,
    title: 'Hata mı buldun? 🐞', text: 'Ne yaptığını ve ne olduğunu #hata-bildir odasına yazar mısın? Ekran görüntüsü varsa çok işe yarar. Genelde aynı gün düzeltiyoruz.' },
];
const faqSeen = new Map();
const looksQuestion = t => /\?/.test(t) || /(\s|^)(m[ıiuü]|m[ıiuü]s[ıiuü]n|m[ıiuü]y[ıiuü]z|m[ıiuü]d[ıiuü]r)(\s|$|\W)/.test(t) || /(^|\s)(ne|neden|nas[ıi]l|nerede|nereden|niye|kim|hangi|nedir|ne\s*zaman)(\s|$|\W)/.test(t);
function hqFaq(s, chId, name, text) {
  if (s.id !== 's1' || !s.bot?.added || s.bot.faqOff || name === BOT_NAME || siteAdmin(name)) return;
  const c = s.channels.find(x => x.id === chId); if (!c || (c.type || 'text') !== 'text' || /hata|yorum/.test(c.name)) return;
  const t = String(text || '').toLocaleLowerCase('tr').trim(); if (t.length < 6 || t.length > 220 || /^\//.test(t) || /https?:\/\//.test(t)) return;
  const q = looksQuestion(t), now = Date.now();
  const hit = HQ_FAQ.find(f => (q || f.noQ) && f.q.test(t)); if (!hit) return;
  const kc = chId + '|' + hit.id, ku = name + '|' + hit.id;
  if (now - (faqSeen.get(kc) || 0) < 3 * 60e3 || now - (faqSeen.get(ku) || 0) < 30 * 60e3) return;
  faqSeen.set(kc, now); faqSeen.set(ku, now);
  if (faqSeen.size > 5000) for (const [k, v] of faqSeen) if (now - v > 60 * 60e3) faqSeen.delete(k);
  setTimeout(() => botPost(chId, { title: hit.title, text: `@${name} ${hit.text.replace(/@Pisago/g, '@' + s.owner)}`, tone: 'info' }), 900);
}
function botBye(s, name) {
  if (!botOn(s, 'welcome') || !s.bot.welcome.bye) return;
  const ch = welcomeChannel(s, s.bot.welcome); if (!ch) return;
  botPost(ch.id, { title: '👋 Görüşürüz', text: welcomeFill(s, s.bot.welcome.byeText, name, s.members.length).replace('@' + name, name), tone: 'info' });
}
function botCfg(s) {
  s.bot ||= {};
  for (const [k, def] of Object.entries(BOT_MODS)) s.bot[k] = { ...def, ...(s.bot[k] || {}) };
  if (s.bot.welcome.role) { if (!s.bot.autorole.roles.length) { s.bot.autorole.roles = [s.bot.welcome.role]; s.bot.autorole.on = !!s.bot.welcome.on; } s.bot.welcome.role = null; } // eski: karşılamanın içindeki tek rol
  return s.bot;
}
const botOn = (s, mod) => !!s?.bot?.added && !!s.bot[mod]?.on;
const botRole = s => (s.customRoles || []).find(r => r.bot);
// Kanka Bot otomatik işlemi bu kişiye uygulayabilir mi? (rol sırası: botun rolü kişinin en yüksek rolünden üstte olmalı)
const botOutranks = (s, n) => { if (s.owner === n) return false; const r = botRole(s); const br = r ? 1000 - idxOf(s.customRoles, r) : 600; return br > rankOf(s, n); };
function botAddTo(s, by, withMod = true) {
  const b = botCfg(s); if (b.added) return false;
  b.added = true; b.addedBy = by; b.addedAt = Date.now(); if (withMod) b.mod.on = true;
  s.customRoles ||= [];
  if (!botRole(s)) s.customRoles.unshift({ id: id(), name: 'Kanka Bot', color: '#ff8a4c', perms: [], hoist: false, bot: true });
  setupOf(s).bot = true;
  audit(s, by, 'Kanka Bot\'u ekledi', withMod ? 'Mod modülü açık' : ''); sysApp(s, BOT_NAME);
  const ch = s.channels.find(c => (c.type || 'text') === 'text' && !everyoneDenied(ovOf(s, c), 'send')) || s.channels.find(c => (c.type || 'text') === 'text');
  if (ch) botPost(ch.id, { title: '🤖 Kanka Bot sunucuya katıldı!', text: `Selam ${s.name}! ${by} beni ekledi. Komutlarımı görmek için /yardım yaz${withMod ? ', moderasyon benden 🛡️' : ''}.`, tone: 'ok' });
  return true;
}
for (const s0 of db.servers) if (s0.bot?.mod?.on && s0.bot.added === undefined) s0.bot.added = true; // eski kurulum
// Resmi sunucuda Kanka Bot karşılama modülüyle gelir (bir kez)
(function hqBot() {
  const hq = srvById('s1'); if (!hq || hq.hqBotV1) return;
  const b = botCfg(hq); b.added = true; b.addedBy ||= hq.owner || BOT_NAME; b.addedAt ||= Date.now();
  b.welcome.on = true;
  b.welcome.ch = (hq.channels.find(c => c.name === 'genel' && (c.type || 'text') === 'text') || {}).id || null;
  b.welcome.text = '{üye} Kanka HQ\'ya katıldı! 🎉 Kendini #tanışma odasında tanıt, takım arıyorsan #takım-arıyorum.';
  hq.customRoles ||= [];
  if (!(hq.customRoles || []).some(r => r.bot)) hq.customRoles.unshift({ id: id(), name: 'Kanka Bot', color: '#ff8a4c', perms: [], hoist: false, bot: true });
  hq.hqBotV1 = true; save();
  if (b.welcome.ch) setTimeout(() => botPost(b.welcome.ch, { title: '🤖 Kanka Bot burada!', text: 'Bundan sonra Kanka HQ\'ya gelen her yeni kankayı ben karşılayacağım. Sunucuna eklemek için: Keşfet → Botlar.', tone: 'ok' }), 3000);
})();
// Kanka HQ karşılamada sade sistem satırına geçti (6 Aralık 2026): Kanka Bot kartı kapanır, aynı odaya tek satır düşer (bir kez)
(() => { const hq = srvById('s1'); if (!hq || hq.sysV1) return; hq.sysV1 = true;
  const b = botCfg(hq), ch = b.welcome.on ? welcomeChannel(hq, b.welcome)?.id : null;
  hq.sys = { join: true, ch: ch || null, apps: true, wave: true }; b.welcome.on = false; save(); })();
function botPost(chId, { title, text, tone = 'info', fields } = {}) {
  const msg = { id: id(), author: BOT_NAME, kind: 'bot', time: Date.now(), bot: { title: clean(title, 80), text: clean(text, 900), tone, fields: (fields || []).slice(0, 6).map(([a, b]) => [clean(a, 40), clean(b, 120)]) }, reactions: {} };
  const list = (db.messages[chId] ||= []); list.push(msg); if (list.length > 2000) list.shift();
  save(); io.to(chId).emit('message', { channelId: chId, msg });
  return msg;
}
// Değişiklik günlüğü: depodaki degisiklik-gunlugu.json'a eklenen her kayıt, geliştirici sunucusunun #değişiklik-günlüğü odasına
// Kanka Bot tarafından bir kez yazılır (yayınlananlar db.clPosted'da). Dosya dakikada bir kontrol edilir; sunucuyu yeniden başlatmaya gerek yok.
const CL_FILE = path.join(__dirname, 'public', 'degisiklik-gunlugu.json'); let clMtime = 0; // VDS güncelleyicisi sadece server.js, package*.json ve public/ kopyalar
function changelogSync(force) {
  let st; try { st = fs.statSync(CL_FILE); } catch { return; } if (!force && st.mtimeMs === clMtime) return;
  let list; try { list = JSON.parse(fs.readFileSync(CL_FILE, 'utf8')); } catch (e) { console.error('degisiklik-gunlugu.json okunamadı:', e.message); return; }
  const norm = x => String(x || '').toLocaleLowerCase('tr').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');
  const targets = db.servers.filter(s => s.id === db.devServer || s.template === 'gelistirici').flatMap(s => { const t = s.channels.filter(c => (c.type || 'text') === 'text');
    const exact = t.filter(c => c.name === 'değişiklik-günlüğü'); return (exact.length ? exact : t.filter(c => /degisiklik|gunlug|changelog/.test(norm(c.name)))).slice(0, 1).map(c => c.id); });
  if (!targets.length) { if (!changelogSync.warned) { changelogSync.warned = 1; console.log('Değişiklik günlüğü: geliştirici sunucusunda günlük odası bulunamadı'); } return; }
  clMtime = st.mtimeMs;
  const done = (db.clPosted ||= []); let any = false;
  for (const e of Array.isArray(list) ? list : []) { if (!e?.id || done.includes(e.id)) continue;
    for (const ch of targets) botPost(ch, { title: e.baslik || 'Güncelleme', text: e.metin || '', tone: e.ton || 'info' }); done.push(e.id); any = true; }
  if (any) { db.clPosted = done.slice(-500); save(); }
}
setTimeout(() => changelogSync(true), 20e3); setInterval(changelogSync, 60e3);
// Sadece komutu yazana görünen cevap (kaydedilmez)
const botWhisper = (sock, chId, o) => sock.emit('message', { channelId: chId, msg: { id: 'w' + id(), author: BOT_NAME, kind: 'bot', time: Date.now(), ephemeral: true, bot: { title: clean(o.title, 80), text: clean(o.text, 1500), tone: o.tone || 'info', fields: o.fields || [] }, reactions: {} } });
function modLog(s, o) {
  const m = s.bot?.mod; if (!m?.on || !m.logCh) return;
  if (!s.channels.some(c => c.id === m.logCh && (c.type || 'text') === 'text')) return;
  botPost(m.logCh, o);
}
// ---------- Destek (ticket) ----------
function isTicketStaff(s, n) {
  if (!n) return false;
  if (s.owner === n || can(s, n, 'manageChannels')) return true;
  const r = s.bot?.ticket?.role;
  return !!(r && (s.memberRoles?.[n] || []).includes(r));
}
function ticketStaff(s) {
  const t = s.bot?.ticket || {}, out = new Set();
  if (s.owner) out.add(s.owner);
  const pool = s.public ? onlineNames() : membersOf(s);
  for (const n of pool) if (can(s, n, 'manageChannels')) out.add(n);
  if (t.role) for (const [n, rs] of Object.entries(s.memberRoles || {})) if ((rs || []).includes(t.role) && (s.public || s.members.includes(n))) out.add(n);
  return [...out];
}
function ticketCats(s) {
  s.categories ||= [];
  let cat = s.categories.find(k => k.ticketCat);
  if (!cat) { cat = { id: id(), name: 'Destek Talepleri', perms: { '@everyone': { view: false } }, ticketCat: true }; s.categories.push(cat); }
  let arch = s.categories.find(k => k.ticketArchive);
  if (!arch) { arch = { id: id(), name: 'Kapatılan Destekler', perms: { '@everyone': { view: false } }, ticketArchive: true }; s.categories.push(arch); }
  return { cat, arch };
}
function ticketCardFields(c) {
  const t = c.ticket, f = [['Açan', t.by]];
  if (t.claimedBy) f.push(['Yetkili', t.claimedBy]);
  f.push(['Durum', t.closedAt ? 'Kapatıldı' : t.claimedBy ? 'Üstlenildi' : 'Açık']);
  return f;
}
function ticketCardUpdate(s, c) {
  if (!c.ticket?.cardId) return;
  const m = (db.messages[c.id] || []).find(x => x.id === c.ticket.cardId);
  if (!m) return;
  m.ticket = { no: c.ticket.no, by: c.ticket.by, claimedBy: c.ticket.claimedBy || null, closed: !!c.ticket.closedAt };
  m.bot.fields = ticketCardFields(c);
  m.bot.text = c.ticket.closedAt ? 'Talep kapatıldı. Yazışma yetkililer için arşivde duruyor.' : c.ticket.claimedBy ? `${c.ticket.claimedBy} bu taleple ilgileniyor.` : 'Yetkililer en kısa sürede ilgilenecek. Talebi kapatmak için aşağıdaki butona basabilirsin.';
  save();
  io.to(c.id).emit('update', { channelId: c.id, msg: m });
}
function openTicket(s, by, reason) {
  const t = s.bot?.ticket;
  if (!s.bot?.added || !t?.on) return { error: 'Destek modülü bu sunucuda açık değil' };
  if (!(s.public || s.members.includes(by))) return { error: 'Önce sunucuya katıl' };
  if (s.bans?.[by]) return { error: 'Sunucudan yasaklısın' };
  const open = s.channels.find(c => c.ticket && !c.ticket.closedAt && c.ticket.by === by);
  if (open) return { error: 'Zaten açık bir destek talebin var: #' + open.name, channelId: open.id };
  const cool = Math.max(0, Math.min(1440, t.cooldownMin ?? 10));
  const last = s.channels.filter(c => c.ticket && c.ticket.by === by && c.ticket.closedAt).sort((a, b) => b.ticket.closedAt - a.ticket.closedAt)[0];
  if (cool && last && Date.now() - last.ticket.closedAt < cool * 60e3) return { error: `Yeni talep için ${Math.ceil((cool * 60e3 - (Date.now() - last.ticket.closedAt)) / 60e3)} dakika bekle` };
  const rs = clean(reason, 200);
  if (t.askReason && rs.length < 2) return { error: 'Talebinin konusunu kısaca yaz' };
  t.seq ||= 0;
  let name;
  do { t.seq++; name = 'destek-' + String(t.seq).padStart(4, '0'); } while (s.channels.some(c => c.name === name));
  const { cat } = ticketCats(s);
  const perms = { '@everyone': { view: false, send: false }, ['u:' + by]: { view: true, send: true, attach: true, react: true } };
  if (t.role) perms[t.role] = { view: true, send: true, attach: true, react: true };
  const c = { id: id(), name, type: 'text', cat: cat.id, sync: false, perms, topic: `Destek talebi #${t.seq} · ${by}`, ticket: { no: t.seq, by, at: Date.now(), reason: rs, claimedBy: null, claimedAt: null, closedAt: null, closedBy: null } };
  const lastIdx = s.channels.map(x => x.cat || null).lastIndexOf(cat.id);
  if (lastIdx >= 0) s.channels.splice(lastIdx + 1, 0, c); else s.channels.push(c);
  botPost(c.id, { title: 'Destek talebi açıldı', text: (t.welcome || 'Merhaba {üye}! Talebini buraya yazabilirsin.').replace(/\{üye\}/g, '@' + by).replace(/\{sunucu\}/g, s.name), tone: 'ok', fields: [['Açan', by], ...(rs ? [['Konu', rs]] : [])] });
  const list = (db.messages[c.id] ||= []);
  const card = { id: id(), author: BOT_NAME, kind: 'bot', time: Date.now() + 1, ticket: { no: t.seq, by, claimedBy: null, closed: false }, bot: { title: 'Destek durumu', text: 'Yetkililer en kısa sürede ilgilenecek. Talebi kapatmak için aşağıdaki butona basabilirsin.', tone: 'info', fields: ticketCardFields(c) }, reactions: {} };
  list.push(card); if (list.length > 2000) list.shift();
  c.ticket.cardId = card.id;
  io.to(c.id).emit('message', { channelId: c.id, msg: card });
  audit(s, by, 'Destek talebi açtı', '#' + name);
  save(); pushServers(membersOf(s));
  for (const n of ticketStaff(s)) if (n !== by) io.to('user:' + n).emit('toast', `Yeni destek talebi: #${name} · ${by}`);
  return { ok: true, channelId: c.id, name };
}
function claimTicket(s, c, by) {
  if (!c?.ticket) return { error: 'Destek talebi bulunamadı' };
  if (!isTicketStaff(s, by)) return { error: 'Talepleri üstlenme yetkin yok' };
  if (c.ticket.closedAt) return { error: 'Bu talep kapatıldı' };
  if (c.ticket.claimedBy) return { error: 'Bu talebi zaten ' + c.ticket.claimedBy + ' üstlendi' };
  c.ticket.claimedBy = by; c.ticket.claimedAt = Date.now();
  botPost(c.id, { title: 'Talep üstlenildi', text: `${by} bu talebi üstlendi, artık o ilgilenecek.`, tone: 'ok' });
  ticketCardUpdate(s, c);
  audit(s, by, 'Destek talebini üstlendi', '#' + c.name);
  save(); pushServers(membersOf(s));
  return { ok: true };
}
function closeTicket(s, c, by) {
  if (!c?.ticket) return { error: 'Destek talebi bulunamadı' };
  if (!(c.ticket.by === by || isTicketStaff(s, by))) return { error: 'Bu talebi kapatma yetkin yok' };
  if (c.ticket.closedAt) return { error: 'Bu talep zaten kapatıldı' };
  c.ticket.closedAt = Date.now(); c.ticket.closedBy = by;
  c.sync = false; c.perms ||= {};
  delete c.perms['u:' + c.ticket.by];
  c.perms['@everyone'] = { ...(c.perms['@everyone'] || {}), view: false, send: false };
  const { arch } = ticketCats(s);
  c.cat = arch.id;
  s.channels = s.channels.filter(x => !sameObj(x, c));
  const idx = s.channels.map(x => x.cat || null).lastIndexOf(arch.id);
  if (idx >= 0) s.channels.splice(idx + 1, 0, c); else s.channels.push(c);
  const mins = Math.max(1, Math.round((Date.now() - c.ticket.at) / 60e3));
  botPost(c.id, { title: 'Talep kapatıldı', text: `${by} talebi kapattı. Yazışma arşivde duruyor.`, tone: 'info', fields: [['Süre', dur(mins)], ['Açan', c.ticket.by]] });
  ticketCardUpdate(s, c);
  audit(s, by, 'Destek talebini kapattı', '#' + c.name);
  save();
  const panel = s.bot?.ticket?.panelCh && s.channels.find(x => x.id === s.bot.ticket.panelCh && (x.type || 'text') === 'text');
  const goCh = (panel && seesChannel(s, panel, c.ticket.by) ? panel.id : null) || s.channels.find(x => (x.type || 'text') === 'text' && seesChannel(s, x, c.ticket.by))?.id || null;
  io.to('user:' + c.ticket.by).emit('ticketClosed', { channelId: c.id, goCh });
  io.to('user:' + c.ticket.by).emit('toast', `${s.name} sunucusundaki destek talebin kapatıldı`);
  pushServers(membersOf(s));
  return { ok: true, goCh };
}
// Anti-nuke: yetkili kısa sürede çok fazla yıkıcı işlem yaparsa yetkileri alınır
const nukeMap = new Map();
function nukeCheck(s, actor, what) {
  if (!botOn(s, 'mod') || !s.bot.mod.antinuke || s.owner === actor) return false;
  const k = s.id + '|' + actor, now = Date.now();
  const arr = (nukeMap.get(k) || []).filter(t => now - t < 60e3); arr.push(now); nukeMap.set(k, arr);
  if (arr.length < 4) return false; // 1 dakikada 3 işleme kadar normal, 4.sü durdurulur
  const can0 = botOutranks(s, actor), had = can0 && (s.roles?.[actor] || (s.memberRoles?.[actor] || []).length);
  if (can0) { delete s.roles[actor]; delete s.memberRoles?.[actor]; }
  else io.to('user:' + s.owner).emit('toast', `🛡️ Kanka Bot: ${actor} kısa sürede çok fazla ${what} yapmaya çalıştı, işlem durduruldu. Rolü botun rolünden yüksek olduğu için yetkilerini alamadım.`);
  nukeMap.delete(k);
  modLog(s, { title: '🛡️ Anti-nuke devrede', text: `${actor} 1 dakikada çok fazla ${what} yapmaya çalıştı. İşlem durduruldu${had ? ' ve yetkileri alındı' : ''}.`, tone: 'danger' });
  if (had) {
    audit(s, BOT_NAME, 'Anti-nuke: yetkilerini aldı', `${actor} · 1 dakikada çok fazla ${what}`);
    save(); pushServers(membersOf(s));
    io.to('user:' + s.owner).emit('toast', `🛡️ Kanka Bot: ${actor}, ${s.name} sunucusunda 1 dakikada çok fazla ${what} yaptı. Yetkileri alındı.`);
    sendPush?.(s.owner, { title: `🛡️ ${s.name}: anti-nuke devrede`, body: `${actor} kısa sürede çok fazla ${what} yaptı, yetkileri alındı.`, tag: 'nuke' + s.id });
    io.to('user:' + actor).emit('toast', 'Kanka Bot: Kısa sürede çok fazla işlem yaptığın için yetkilerin alındı. Sunucu sahibine danış.');
  }
  return true;
}
// Otomatik moderasyon: engellenirse hata metni döner
const spamMap = new Map();
// Yönetim ekibi: sahip, yönetici, moderatör ya da herhangi bir yönetim yetkisi olan. Otomatik moderasyon (spam dahil) bunlara hiç dokunmaz.
const STAFF_PERMS = ['administrator', 'manageServer', 'manageRoles', 'manageChannels', 'manageMessages', 'kick', 'ban', 'timeout'];
const isStaff = (s, n) => s.owner === n || isMod(s, n) || STAFF_PERMS.some(p => can(s, n, p));
const LINK_RE = /https?:\/\/|www\.[^\s]+\.[a-z]{2,}/i, INV_RE = /discord\.(gg|com\/invite)\/|\/davet\/[a-z0-9]+|[?&]davet=/i;
function automod(s, chId, me, text) {
  const m = s.bot?.mod; if (!m?.on || isStaff(s, me)) return null;
  text = String(text || '');
  const block = (why, label) => { modLog(s, { title: 'Otomatik moderasyon', text: `${me} adlı üyenin mesajı engellendi: ${label}`, tone: 'warn', fields: [['Oda', '#' + (s.channels.find(c => c.id === chId)?.name || '?')], ['Mesaj', text.slice(0, 110) || '—']] }); return 'Kanka Bot: ' + why; };
  if (m.invites && INV_RE.test(text) && !text.includes('/davet/' + s.invite)) return block('Bu sunucuda başka sunucuların davet linkleri paylaşılamaz.', 'davet linki');
  if (m.links && LINK_RE.test(text)) return block('Bu sunucuda link paylaşmak kapalı.', 'link');
  if (m.mentions && (text.match(/@[\p{L}\p{N}_.-]+/gu) || []).length > 5) return block('Bir mesajda en fazla 5 kişiyi etiketleyebilirsin.', 'toplu etiket');
  if (m.caps) { const L = text.replace(/[^\p{L}]/gu, ''); if (L.length >= 12 && L.replace(/[^\p{Lu}]/gu, '').length / L.length > .75) return block('Lütfen BÜYÜK HARFLE bağırma 🙂', 'büyük harf'); }
  if (m.words) {
    const ws = m.words.split(',').map(w => w.trim().toLocaleLowerCase('tr')).filter(Boolean);
    const low = text.toLocaleLowerCase('tr'); const hit = ws.find(w => low.includes(w));
    if (hit) return block('Mesajında bu sunucuda yasaklanmış bir kelime var.', 'yasaklı kelime');
  }
  if (m.spam) {
    const k = s.id + '|' + me, now = Date.now(), arr = (spamMap.get(k) || []).filter(x => now - x.t < 15e3);
    arr.push({ t: now, x: text.trim().toLocaleLowerCase('tr') }); spamMap.set(k, arr);
    const same = arr.filter(a => a.x && a.x === arr.at(-1).x).length, fast = arr.filter(a => now - a.t < 6e3).length;
    if ((same >= 4 || fast >= 6) && botOutranks(s, me)) {
      s.timeouts ||= {}; s.timeouts[me] = now + 5 * 60e3; spamMap.delete(k);
      audit(s, BOT_NAME, 'Spam yüzünden susturdu', `${me} · 5 dk`);
      botPost(chId, { title: 'Spam engellendi', text: `${me} çok hızlı ya da aynı mesajı tekrar tekrar gönderdiği için 5 dakika susturuldu.`, tone: 'warn' });
      save(); pushServers(membersOf(s));
      io.to('user:' + me).emit('toast', `${s.name} sunucusunda spam yüzünden 5 dakika susturuldun`);
      return 'Kanka Bot: Spam yaptığın için 5 dakika susturuldun.';
    }
  }
  return null;
}
const dur = mn => mn >= 1440 ? Math.round(mn / 1440) + ' gün' : mn >= 60 ? Math.round(mn / 60) + ' saat' : mn + ' dk';
// Gün Türkiye saatine göre değişir (UTC+3; eskiden UTC'ydi, gece 03:00'te dönüyordu)
const ymd = (d = new Date()) => new Date(+d + 3 * 3600e3).toISOString().slice(0, 10);
// Günlük seri: o gün Kanka'da bulunduysan sayılır. Eskiden sadece giriş yaparken bakılıyordu;
// uygulama/sekme gece boyunca açık kalınca ertesi gün sayılmıyor, seri sıfırlanıyordu.
function markActive(u, t = ymd()) { u.seen = Date.now(); const a = (u.act ||= []); if (a[a.length - 1] !== t) { a.push(t); if (a.length > 180) a.splice(0, a.length - 180); } }
function touchStreak(name) {
  const u = db.users[name]; if (!u) return null;
  const t = ymd(), y = ymd(new Date(Date.now() - 864e5)); markActive(u, t);
  if (u.streak?.last === t) return null;
  gorevIlerle(name, 'gun');
  const count = u.streak?.last === y ? (u.streak.count || 0) + 1 : 1;
  const bonus = 5 + Math.min(count, 10) * 2;
  u.streak = { last: t, count, best: Math.max(count, u.streak?.best || 0) };
  addXp(name, bonus, 'seri');
  setTimeout(() => pushUsers(), 100);
  return { count, bonus };
}
// Seri hatırlatma: serisi olan ama bugün hiç girmemiş kişiye akşam bir kez telefon bildirimi (Türkiye saatiyle 20:00 sonrası)
setInterval(() => {
  const h = new Date(Date.now() + 3 * 3600e3).getUTCHours(); if (h < 20 || h > 22) return;
  const t = ymd(), y = ymd(new Date(Date.now() - 864e5)), on = new Set(online.values());
  let n = 0;
  for (const u of Object.values(db.users)) {
    if (n >= 500 || u.bot || u.siteBan || on.has(u.name) || u.streak?.last !== y || (u.streak.count || 0) < 2 || u.streakRem === t) continue;
    if (!u.npush?.length && !u.push?.length) continue;
    u.streakRem = t; n++;
    sendPush(u.name, { title: `🔥 ${u.streak.count} günlük serin bitmek üzere`, body: 'Gece yarısından önce Kanka\'ya bir uğra, serin devam etsin.', tag: 'seri' });
  }
  if (n) save();
}, 10 * 60e3).unref?.();
setInterval(() => { // açık kalan bağlantılar da yeni günü saysın
  let any = false;
  for (const n of new Set(online.values())) { const r = touchStreak(n); if (r) { any = true; io.to('user:' + n).emit('toast', `🔥 ${r.count} günlük seri! +${r.bonus} XP`); } }
  if (any) save();
}, 5 * 60e3);
// Analiz için bir kerelik geçmiş doldurma: hangi günler aktif, ilk mesaj zamanı (mesajlardan, ses kayıtlarından ve yedeklerden)
setTimeout(() => { try {
  if (db.anFill1) return;
  const days = {}, first = {}, add = (n, d) => (days[n] ||= new Set()).add(d);
  for (const list of Object.values(msgRaw)) for (const m of list || []) if (m.author && m.time) { add(m.author, ymd(new Date(m.time))); if (!first[m.author] || m.time < first[m.author]) first[m.author] = m.time; }
  try { for (const f of fs.readdirSync(BACKUPS).filter(n => BACKUP_RE.test(n))) { const j = readDbFile(path.join(BACKUPS, f)); for (const [n, u] of Object.entries(j.users || {})) if (u.streak?.last) add(n, u.streak.last); } } catch {}
  for (const u of Object.values(db.users)) {
    const d = days[u.name] ||= new Set(); if (u.createdAt) d.add(ymd(new Date(u.createdAt))); for (const k of Object.keys(u.vmin || {})) d.add(k); if (u.streak?.last) d.add(u.streak.last);
    for (const x of u.act || []) d.add(x); u.act = [...d].sort().slice(-180);
    if (first[u.name] && !u.firstMsgAt) u.firstMsgAt = first[u.name];
    if (!u.firstVoiceAt && Object.keys(u.vmin || {}).length) u.firstVoiceAt = new Date(Object.keys(u.vmin).sort()[0] + 'T12:00:00Z').getTime();
    if (!u.vtot && u.vmin) u.vtot = Object.values(u.vmin).reduce((a, b) => a + b, 0);
  }
  db.anFill1 = Date.now(); save();
} catch (e) { console.error('analiz doldurma', e); } }, 6000);
// Bir kerelik onarım: yukarıdaki hata yüzünden kırılan serileri mesaj geçmişinden geri hesapla
setTimeout(() => { try {
  if (db.streakFix2) return;
  const days = {};
  // Günlük yedeklerdeki seri bilgisi: o gün "son gün" ve öncesinde kaç gün üst üste geldiği yazıyor
  try { for (const f of fs.readdirSync(BACKUPS).filter(n => BACKUP_RE.test(n))) { const j = readDbFile(path.join(BACKUPS, f));
    for (const [n, u] of Object.entries(j.users || {})) { const st = u.streak; if (!st?.last) continue; let c = new Date(st.last + 'T12:00:00Z');
      for (let i = 0; i < Math.min(st.count || 1, 400); i++) { (days[n] ||= new Set()).add(c.toISOString().slice(0, 10)); c = new Date(+c - 864e5); } } } } catch (e) { console.error('seri yedek', e.message); }
  for (const list of Object.values(msgRaw)) for (const m of list || []) if (m.author && m.time) (days[m.author] ||= new Set()).add(ymd(new Date(m.time)));
  const today = ymd(), yest = ymd(new Date(Date.now() - 864e5)); let fixed = 0;
  for (const u of Object.values(db.users)) {
    const d = days[u.name] ||= new Set(); if (u.streak?.last) { let c = new Date(u.streak.last + 'T12:00:00Z'); for (let i = 0; i < Math.min(u.streak.count || 1, 400); i++) { d.add(c.toISOString().slice(0, 10)); c = new Date(+c - 864e5); } }
    let start = d.has(today) ? today : d.has(yest) ? yest : null; if (!start) continue;
    let n = 0, cur = new Date(start + 'T12:00:00Z');
    while (d.has(cur.toISOString().slice(0, 10))) { n++; cur = new Date(+cur - 864e5); }
    if (n > (u.streak?.count || 0)) { u.streak = { last: start, count: n, best: Math.max(n, u.streak?.best || 0) }; fixed++; }
  }
  db.streakFix2 = Date.now(); save(); if (fixed) { console.log(`Seri onarımı: ${fixed} kişinin serisi düzeltildi`); pushUsers(); }
} catch (e) { console.error('seri onarımı', e); } }, 4000);
const BADGES = {
  erken: ['🌱', 'Erken kanka', 'İlk 100 üyeden biri'],
  gece: ['🦉', 'Gece kuşu', 'Gece 00:00-05:00 arası mesaj attı'],
  sohbet: ['💬', 'Geveze', '100+ mesaj'],
  efsane: ['👑', 'Efsane', '1000+ mesaj'],
  xox: ['⭕', 'XOX şampiyonu', '3 XOX oyunu kazandı'],
  seri7: ['🔥', 'Ateşli seri', '7 gün üst üste giriş'],
  kurucu: ['🏰', 'Kurucu', 'Bir sunucu kurdu'],
  sosyal: ['🦋', 'Sosyal kelebek', '5+ arkadaş'],
  caylak: ['🐣', 'Çaylak', 'Başlangıç rehberini bitirdi'],
  beta: ['🧪', 'Beta Tester', 'Kanka betasındaki ilk 300 kişiden biri'],
  ekip: ['🛡️', 'Kanka Ekibi', 'Kanka Chat moderasyon ekibinde'],
  avci: ['🐞', 'Hata Avcısı', 'Kanka HQ\'da önemli bir hatayı bulup ekibe bildirdi'],
  dev: ['🤖', 'Bot Geliştirici', 'Kanka bot sisteminin beta geliştiricisi'],
  partner: ['🤝', 'Kanka Partner', 'Kanka\'nın iş birliği yaptığı bir sunucunun sahibi'],
  yildiz: ['⭐', 'Yıldız Sunucu', 'Yıldız kademesine ulaşmış bir sunucunun sahibi'],
  arena: ['🏆', 'Arena Şampiyonu', 'Kanka Arena genel sıralamasında ilk 10'],
  mobil: ['📱', 'Mobil Öncü', 'Mobil uygulamayı mağaza açılışından önce deneyen ilk kankalardan'],
  android: ['🤖', 'Android Öncüsü', 'Android uygulamasının Play Store testini 14 gün boyunca tamamladı'],
};
// Mobil Öncü: telefon uygulamasına (Android/iPhone) mağaza açılışından önce giriş yapan herkes alır. Açılışta MOBIL_ONCU_KAPALI=1 ile kapatılır.
const mobilOncuAcik = () => process.env.MOBIL_ONCU_KAPALI !== '1';
// Elle verilen rozetler (Kanka ekibi verir): u.awards = { avci: { by, time } }
const AWARDS = ['avci', 'android'];
// Katılım sırası: Claude ve bot hesapları sayılmaz; kayıt tarihi olmayan eski hesaplar en başta, kendi kayıt sıralarıyla
const joinOrder = () => Object.values(db.users).filter(x => x.name !== 'Claude' && x.name !== BOT_NAME && !x.bot).map((x, i) => [x, i]).sort((a, b) => (a[0].createdAt || 0) - (b[0].createdAt || 0) || a[1] - b[1]).map(([x]) => x.name);
// Beta Tester sıra numarası (1-300): kayıt sırası, gizlenmişse gönderilmez
let badgeStatsCache = null;
// Katılım sırası önbelleği. Eskiden her kullanıcının rozeti için bütün liste yeniden sıralanıyordu (kullanıcı sayısının karesi kadar iş):
// 10 bin kişide kullanıcı listesini hazırlamak sunucuyu dakikalarca kilitliyordu. Sıra en fazla 15 sn'de bir, kişi sayısı değişince yeniden hesaplanır;
// yeni kayıtta hemen yenilenir (joinReset).
let joinCache = { at: 0, n: -1, rank: new Map(), cAt: [] };
function joinInfo() {
  const now = Date.now();
  if (now - joinCache.at > 15e3) {
    const n = Object.keys(db.users).length;
    if (n !== joinCache.n || now - joinCache.at > 600e3) {
      const order = joinOrder();
      joinCache = { at: now, n, rank: new Map(order.map((x, i) => [x, i])), cAt: Object.values(db.users).map(x => x.createdAt || 0).sort((a, b) => a - b) };
    } else joinCache.at = now;
  }
  return joinCache;
}
const joinReset = () => { joinCache.at = 0; joinCache.n = -1; };
// Kendisinden önce kayıt olmuş kişi sayısı (ikili arama)
function earlierCount(t) { const a = joinInfo().cAt; let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < t) lo = m + 1; else hi = m; } return lo; }
function betaNoOf(u) {
  if ((u.hideBadges || []).includes('beta')) return undefined;
  const i = joinInfo().rank.get(u.name) ?? -1; return i >= 0 && i < 300 ? i + 1 : undefined;
}
// Sunucu sahipliğinden gelen rozetler: her kullanıcı için bütün sunucuları taramak yerine (kullanıcı × sunucu) 2 sn'lik önbellek
let ownerFlagsC = { at: 0, m: new Map() };
function ownerFlags() {
  if (Date.now() - ownerFlagsC.at < 2000) return ownerFlagsC.m;
  const m = new Map();
  for (const s of (typeof unwrap === 'function' ? unwrap(db.servers) : db.servers)) { if (!s?.owner) continue; const f = (s.public ? 0 : 1) | (s.badges?.partner ? 2 : 0) | (s.badges?.yildiz ? 4 : 0); if (f) m.set(s.owner, (m.get(s.owner) || 0) | f); }
  ownerFlagsC = { at: Date.now(), m }; return m;
}
function badgesOf(u) {
  if (u.bot) return AWARDS.filter(k => u.awards?.[k]); // botlar otomatik rozet almaz, sadece ekibin elle verdikleri
  const idx = joinInfo().rank.get(u.name) ?? -1;
  const b = [];
  if (idx >= 0 && idx < 100) b.push('erken');
  if (idx >= 0 && idx < 300) b.push('beta');
  if (u.night) b.push('gece');
  if ((u.msgs || u.xp || 0) >= 100) b.push('sohbet');
  if ((u.msgs || u.xp || 0) >= 1000) b.push('efsane');
  if ((u.xoxWins || 0) >= 3) b.push('xox');
  if ((u.streak?.best || 0) >= 7) b.push('seri7');
  const own = ownerFlags().get(u.name) || 0;
  if (own & 1) b.push('kurucu');
  if (u.mobilOncu) b.push('mobil');
  if (own & 2) b.push('partner');
  if (own & 4) b.push('yildiz');
  if ((u.friends || []).length >= 5) b.push('sosyal');
  if (u.onb?.rewarded) b.push('caylak');
  if (staffRank(u.name)) b.unshift('ekip');
  for (const k of AWARDS) if (u.awards?.[k]) b.push(k);
  if (u.devEarned) b.push('dev');
  try { if (arenaChampions().has(u.name)) b.push('arena'); } catch {} // rozet: bot gerçekten kullanılınca (kabul edilmek yetmez)
  if (db.users[u.name] === u) { const first = !u.badgeAt; u.badgeAt ||= {}; let ch = first; for (const k of b) if (!(k in u.badgeAt)) { u.badgeAt[k] = first ? 0 : Date.now(); ch = true; } if (ch) save(); } // ilk geçişte eski rozetlerin tarihi bilinmiyor (0)
  return b;
}
// Profilde görünen rozetler: kişinin gizlediklerini çıkar
// Başarımlar: kolay kazanılanlar rozet değil, profilde kademeli (1 bronz, 2 gümüş, 3 altın) gösterilir. Değer: [kademe, şu anki, sonraki eşik]
const ACH = { sohbet: [100, 1000, 10000], xox: [3, 25, 100], seri7: [7, 30, 100], sosyal: [5, 25, 100], kurucu: [1, 10, 50], gece: [1], caylak: [1] };
let ownCache = null; // sunucu sahibi -> sahip olduğu en kalabalık sunucunun üye sayısı (her kullanıcı için tüm sunucuları taramamak için)
function achOf(u) {
  if (!ownCache || Date.now() - ownCache.t > 30e3) { const m = new Map(); for (const s of db.servers) if (!s.public) m.set(s.owner, Math.max(m.get(s.owner) || 0, s.members.length, 1)); ownCache = { t: Date.now(), m }; }
  const val = { sohbet: u.msgs || u.xp || 0, xox: u.xoxWins || 0, seri7: u.streak?.best || 0, sosyal: (u.friends || []).length, kurucu: ownCache.m.get(u.name) || 0, gece: u.night ? 1 : 0, caylak: u.onb?.rewarded ? 1 : 0 };
  const o = {}; for (const [k, t] of Object.entries(ACH)) { const v = val[k], tier = t.filter(x => v >= x).length; o[k] = [tier, v, t[tier] ?? null]; }
  return o;
}
const shownBadges = u => { const h = new Set(u.hideBadges || []); return badgesOf(u).filter(k => !h.has(k)); };

// ---------- Çevrimiçi ve ses durumu ----------
const online = new Map();            // socket.id -> kullanıcı adı
const voice = new Map();             // kanal id -> Map(socket.id -> ad)
const voicePass = new Map();         // socket.id -> { ch, until }: yetkili taşımasıyla kilitli odaya geçici giriş izni
const onlineNames = () => [...new Set(online.values())];
let onSetCache = { t: 0, set: new Set() }; // listelerde her kişi için tüm bağlantıları taramamak için kısa önbellek
function isOnlineName(n) { if (Date.now() - onSetCache.t > 1000) onSetCache = { t: Date.now(), set: new Set(online.values()) }; return onSetCache.set.has(n); }
const idleSockets = new Set();
// Telefondan bağlı oturumlar: kişinin bütün açık oturumları telefondaysa durum noktası telefon simgesi olur
const mobileSockets = new Set();
const desktopSockets = new Set();         // masaüstü uygulamasından bağlananlar (bildirimi kendisi gösterir)
const isMobileUA = ua => /Android|iPhone|iPod|iPad|Mobile/i.test(ua || '') && !/Electron|KankaChat/i.test(ua || '');
const onMobile = name => { const socks = [...online].filter(([, n]) => n === name).map(([sid]) => sid); return socks.length > 0 && socks.every(sid => mobileSockets.has(sid)); };
function statusOf(name) {
  const chosen = db.users[name]?.presence || 'online';
  if (chosen === 'invisible') return null;
  if (chosen === 'online') {
    const socks = [...online].filter(([, n]) => n === name).map(([sid]) => sid);
    if (socks.length && socks.every(sid => idleSockets.has(sid))) return 'idle';
  }
  return chosen;
}
// ---------- Telefona bildirim (Web Push) ----------
// Kullanıcının görünür (açık ve önde) bir Kanka penceresi yoksa bildirim telefona/tarayıcıya push olarak gider
const visibleSockets = new Set();
let webpush = null, vapid = null;
try {
  webpush = require('web-push');
  const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
  try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch { vapid = webpush.generateVAPIDKeys(); fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid)); }
  webpush.setVapidDetails('mailto:kankahq1@gmail.com', vapid.publicKey, vapid.privateKey);
} catch (e) { console.warn('Web Push kapalı:', e.message); webpush = null; }
// Hesapta saklanan bildirim tercihleri (her cihazda aynı): notif=false hepsi kapalı; muted=susturulan sunucular; ch={odaId:'all'|'mentions'|'none'}
const prefsOf = u => u?.prefs || {};
const EMO_KEY_RE = /^(?:[a-z0-9]{1,32}\/[a-z0-9_]{2,24}|[^\s/<>"'&]{1,40})$/u;
// İstemci bir ara art arda yazılan emojileri tek anahtar olarak gönderiyordu; tek tek ayır
const EMO_SEG = (() => { try { return new Intl.Segmenter('tr', { granularity: 'grapheme' }); } catch { return null; } })();
const emoSplit = k => EMO_SEG ? [...EMO_SEG.segment(k)].map(x => x.segment) : [k];
// Sunucu klasörleri (sol şerit): [{ id, name, color (0-7 ya da null), open, ids }]. Bir sunucu tek klasörde olabilir,
// yalnızca üye olunan sunucular girer, 2'den az sunucusu kalan klasör dağılır.
function saneFolders(list, me) {
  const mine = new Set(serversFor(me).map(s => s.id)), used = new Set(), out = [];
  for (const f of (Array.isArray(list) ? list : []).slice(0, 50)) {
    if (!f || typeof f !== 'object' || !/^[a-z0-9]{4,16}$/.test(f.id || '')) continue;
    const fids = (Array.isArray(f.ids) ? f.ids : []).filter(x => typeof x === 'string' && mine.has(x) && !used.has(x)).slice(0, 100);
    if (fids.length < 2) continue;
    fids.forEach(x => used.add(x));
    out.push({ id: f.id, name: clean(f.name, 32), color: Number.isInteger(f.color) && f.color >= 0 && f.color < 8 ? f.color : null, open: !!f.open, ids: fids });
  }
  return out;
}
function saneEmojiPrefs(e) {
  const out = { fav: [], use: {} };
  if (!e || typeof e !== 'object') return out;
  if (Array.isArray(e.fav)) {
    const seen = new Set();
    for (const k of e.fav) {
      if (typeof k !== 'string' || k.length > 40 || !EMO_KEY_RE.test(k) || seen.has(k)) continue;
      if (!k.includes('/') && emoSplit(k).length !== 1) continue;
      seen.add(k); out.fav.push(k);
      if (out.fav.length >= 48) break;
    }
  }
  if (e.use && typeof e.use === 'object') {
    const put = (k, n, t) => {
      if (!k || k.length > 40 || !EMO_KEY_RE.test(k)) return;
      const c = out.use[k];
      out.use[k] = { n: Math.min(9999, Math.max(c?.n || 0, n)), t: Math.max(c?.t || 0, t) };
    };
    for (const [k, v] of Object.entries(e.use).slice(0, 200)) {
      if (typeof k !== 'string' || !v) continue;
      const n = Math.floor(+v.n); if (!(n > 0)) continue;
      const t = Math.min(Date.now(), Math.max(0, +v.t || 0));
      if (k.includes('/')) put(k, n, t);
      else for (const p of emoSplit(k)) put(p, n, t);
    }
    const ks = Object.keys(out.use);
    if (ks.length > 64) ks.sort((a, b) => out.use[b].n - out.use[a].n).slice(64).forEach(k => delete out.use[k]);
  }
  return out;
}
function pushAllowed(u, n) {
  const pr = prefsOf(u); if (pr.notif === false) return false;
  const chId = n.channelId || n.ch;
  if (n.dm || n.friend || !chId) return true;
  const f = findChannel(chId); if (!f) return true;
  if ((pr.muted || []).includes(f.s.id) && !n.direct) return false;
  const cm = (pr.ch || {})[chId]; if (cm === 'none') return false;
  return !(cm == null && pr.srv?.[f.s.id]?.lvl === 'none');
}
// Bildirim gönderim sayaçları (/api/surum'da görünür): sorun olduğunda nerede takıldığını görmek için
const pushStats = { gonderildi: 0, hata: 0, gorunur: 0, masaustu: 0, sonHata: null };
function pushOne(u, sub, body, tag) {
  // Apple, Topic başlığını kabul etmiyor (BadWebPushTopic → iPhone'a hiç bildirim gitmiyordu); ona konu gönderme
  const apple = /push\.apple\.com/.test(sub.endpoint || '');
  return webpush.sendNotification(sub, body, { TTL: 3600, urgency: 'high', topic: apple ? undefined : (tag || 'kanka').replace(/[^\w-]/g, '').slice(0, 32) || undefined }).then(r => { pushStats.gonderildi++; return { ok: true, status: r?.statusCode }; }).catch(err => {
    const st = err?.statusCode || 0;
    if (st === 404 || st === 410) { u.push = (u.push || []).filter(x => x.endpoint !== sub.endpoint); save(); }
    else { pushStats.hata++; pushStats.sonHata = { at: Date.now(), status: st, host: (() => { try { return new URL(sub.endpoint).host; } catch { return '?'; } })(), msg: String(err?.body || err?.message || '').slice(0, 160) }; if (pushStats.hata % 20 === 1) console.warn('Bildirim gönderilemedi', pushStats.sonHata); }
    return { ok: false, status: st };
  });
}
// ================= Mobil uygulama bildirimleri (Android: FCM HTTP v1, iOS: APNs) =================
// Anahtarlar depoda değil, sunucunun veri klasöründe (veri/mobil-bildirim.json): Yönetim paneli › Mobil bildirimler'den yüklenir.
const NPUSH_FILE = path.join(DATA_DIR, 'mobil-bildirim.json');
let npCfg = {}; try { npCfg = JSON.parse(fs.readFileSync(NPUSH_FILE, 'utf8')); } catch {}
const npStats = { fcm: 0, apns: 0, hata: 0, sonHata: null };
const b64u = b => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
let fcmTok = null; // { t, exp }
async function fcmAccess() {
  const sa = npCfg.fcm; if (!sa?.private_key) throw new Error('FCM hesabı yok');
  if (fcmTok && fcmTok.exp > Date.now() + 60e3) return fcmTok.t;
  const now = Math.floor(Date.now() / 1000), head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
    body = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = b64u(crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key));
  const r = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + body + '.' + sig }) });
  const j = await r.json(); if (!j.access_token) throw new Error('FCM giriş: ' + (j.error_description || j.error || r.status));
  fcmTok = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return fcmTok.t;
}
const npData = p => { const d = { ch: p.ch || '', from: p.from || '', dm: p.dm ? '1' : '', friend: p.friend ? '1' : '', tag: p.tag || 'kanka', call: p.call ? '1' : '', mid: p.mid || '', acct: p.acct || '' }; for (const k in d) if (!d[k]) delete d[k]; return d; };
async function fcmSend(token, p) {
  const at = await fcmAccess(), chan = p.call ? 'aramalar' : p.friend ? 'sosyal' : 'mesajlar';
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${npCfg.fcm.project_id}/messages:send`, { method: 'POST', headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token, notification: { title: String(p.title || 'Kanka Chat').slice(0, 120), body: String(p.body || '').slice(0, 300) }, data: npData(p),
      android: { priority: 'HIGH', ttl: p.call ? '45s' : '3600s', collapse_key: (p.tag || 'kanka').slice(0, 60), notification: { channel_id: chan, tag: (p.tag || 'kanka').slice(0, 60), icon: 'ic_stat_kanka', color: '#D4FF00', sound: 'default', ...(p.badge ? { notification_count: p.badge } : {}) } } } }) });
  if (r.ok) { npStats.fcm++; return { ok: true }; }
  const j = await r.json().catch(() => ({})), code = j?.error?.details?.find?.(x => x.errorCode)?.errorCode || j?.error?.status;
  return { ok: false, dead: r.status === 404 || code === 'UNREGISTERED' || (r.status === 400 && code === 'INVALID_ARGUMENT'), msg: `${r.status} ${code || ''} ${j?.error?.message || ''}`.trim() };
}
let apnsJwt = null; // { t, at }
function apnsToken() {
  const a = npCfg.apns; if (!a?.key) throw new Error('APNs anahtarı yok');
  if (apnsJwt && Date.now() - apnsJwt.at < 40 * 60e3) return apnsJwt.t;
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: a.keyId })), body = b64u(JSON.stringify({ iss: a.teamId, iat: Math.floor(Date.now() / 1000) }));
  const sig = b64u(crypto.sign('sha256', Buffer.from(head + '.' + body), { key: a.key, dsaEncoding: 'ieee-p1363' }));
  apnsJwt = { t: head + '.' + body + '.' + sig, at: Date.now() }; return apnsJwt.t;
}
let apnsConn = null;
function apnsSend(token, p, sandbox, voip) {
  const a = npCfg.apns, host = sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  return new Promise(res => {
    try {
      if (!apnsConn || apnsConn.closed || apnsConn.destroyed || apnsConn._host !== host) { apnsConn = require('http2').connect(host); apnsConn._host = host; apnsConn.on('error', () => { apnsConn = null; }); apnsConn.setTimeout(10 * 60e3, () => { try { apnsConn.close(); } catch {} apnsConn = null; }); }
      const payload = voip ? JSON.stringify({ aps: {}, k: { ch: p.ch || '', from: p.from || '', title: String(p.callTitle || p.title || '').slice(0, 80), video: p.video ? '1' : '' } }) : JSON.stringify({ aps: { alert: { title: String(p.title || 'Kanka Chat').slice(0, 120), body: String(p.body || '').slice(0, 300) }, sound: 'default', 'thread-id': (p.tag || 'kanka').slice(0, 60), 'interruption-level': p.call ? 'time-sensitive' : 'active', ...(p.badge != null ? { badge: p.badge } : {}) }, ...npData(p) });
      const req = apnsConn.request({ ':method': 'POST', ':path': '/3/device/' + token, authorization: 'bearer ' + apnsToken(), 'apns-topic': (a.bundle || 'com.kanka.chat') + (voip ? '.voip' : ''), 'apns-push-type': voip ? 'voip' : 'alert', 'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + (p.call ? 45 : 3600)), 'apns-collapse-id': (p.tag || 'kanka').slice(0, 60) });
      let st = 0, out = ''; req.on('response', h => { st = h[':status']; }); req.on('data', d => { out += d; });
      req.on('end', () => { if (st === 200) { npStats.apns++; return res({ ok: true }); } let rsn = ''; try { rsn = JSON.parse(out).reason; } catch {}
        res({ ok: false, dead: st === 410 || ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'].includes(rsn), wrongEnv: rsn === 'BadDeviceToken', msg: `${st} ${rsn}` }); });
      req.on('error', e => res({ ok: false, msg: e.message })); req.end(payload);
    } catch (e) { res({ ok: false, msg: e.message }); }
  });
}
async function nativePush(u, p) {
  // iOS: VoIP jetonu olan cihaza arama, telefonun kendi arama ekranıyla (CallKit) gelir; aynı aramayı normal bildirimle tekrar göndermeyiz.
  // VoIP jetonuna arama dışında hiçbir şey gönderilmez (Apple kuralı: her VoIP bildirimi bir arama olmalı).
  const voipOn = p.call && (u.npush || []).some(d => d.voip);
  for (const d of [...(u.npush || [])]) {
    if (d.voip ? !p.call : (voipOn && d.p === 'ios' && !d.alt)) continue;
    // Telefonda bu hesap kayıtlı ama şu an açık olan değil (hesap değiştirme): hangi hesaba geldiği yazsın, basınca o hesaba geçsin.
    // Şifreli içerik o hesabın anahtarıyla açılır; telefon şu an başka hesapta olduğu için göndermeyiz.
    const q = d.alt ? { ...p, acct: u.name, title: `@${u.name} · ${p.title || 'Kanka Chat'}`, e: undefined, badge: undefined, tag: 'h:' + u.name + ':' + (p.tag || 'kanka') } : p;
    let r;
    try { r = d.p === 'ios' ? (npCfg.apns ? await apnsSend(d.t, q, d.sandbox ?? !npCfg.apns.prod, !!d.voip) : { ok: false, msg: 'APNs ayarlı değil' }) : (npCfg.fcm ? await fcmSend(d.t, q) : { ok: false, msg: 'FCM ayarlı değil' }); }
    catch (e) { r = { ok: false, msg: e.message }; }
    if (!r.ok && d.p === 'ios' && r.wrongEnv && d.sandbox === undefined) { d.sandbox = !(npCfg.apns.prod === false); r = await apnsSend(d.t, q, d.sandbox, !!d.voip); } // geliştirme / yayın ortamı farkı: bir kez diğerini dene
    if (r.ok) continue;
    if (r.dead) { u.npush = u.npush.filter(x => x.t !== d.t); save(); continue; }
    npStats.hata++; npStats.sonHata = { at: Date.now(), p: d.p, msg: String(r.msg || '').slice(0, 160) };
  }
}
function sendPush(name, payload) {
  const u = db.users[name]; if (!u || !((webpush && u.push?.length) || u.npush?.length)) return;
  if ((u.presence || 'online') === 'dnd') return;
  if (!pushAllowed(u, payload)) return;
  const away = (u.presence || 'online') === 'idle'; // kendini "Boşta" yaptıysa bilgisayar açık olsa da telefona gelsin
  // Şu an Kanka'ya bakıyorsa gönderme. Ama ekran açık kalıp kişi uzaklaştıysa (boşta) telefona yine gelsin.
  if (!away && [...online].some(([sid, n]) => n === name && visibleSockets.has(sid) && !idleSockets.has(sid))) { pushStats.gorunur++; return; }
  const body = JSON.stringify(payload);
  // Masaüstü uygulaması açıksa bildirimi o zaten gösteriyor: bilgisayardaki tarayıcıya da gönderirsek tıklayınca Chrome açılıyordu.
  // O durumda sadece telefonlara gönder.
  const desk = [...online].some(([sid, n]) => n === name && desktopSockets.has(sid));
  if (u.npush?.length) nativePush(u, payload).catch(e => console.warn('mobil bildirim', e.message)); // telefon uygulaması
  if (!webpush) return;
  for (const sub of [...(u.push || [])]) {
    // sadece bilgisayar tarayıcısı olduğunu bildiğimiz abonelikleri atla; eski/bilinmeyen abonelikler (telefon olabilir) yine alır
    if (desk && (sub.dev === 'pc' || (sub.dev == null && sub.mob === false))) { pushStats.masaustu++; continue; }
    pushOne(u, sub, body, payload.tag);
  }
}
// Bildirim kutusu (Discord'un Bildirimler sekmesi): bahsetme, yanıt, @everyone, rol, arkadaşlık isteği. Her cihazda aynı, son 60 kayıt.
function inboxAdd(name, n) {
  const u = db.users[name]; if (!u || u.bot) return null;
  const t = n.friend ? 'friend' : n.dm ? 'dm' : n.kind || 'direct', now = Date.now();
  // Özel mesajlar: aynı sohbetten okunmamış kayıt varsa yenisi onu günceller (sayı artar), liste sel olmaz
  const old = t === 'dm' ? (u.inbox || []).find(x => x.t === 'dm' && x.ch === n.channelId && !x.r) : null;
  const e = { id: old?.id || id(), t, from: n.from, text: rkSil(n.text || '').slice(0, 160), ch: n.channelId || null, sid: n.sid || null, mid: n.mid || null, where: n.where || '', at: now, ...(t === 'dm' ? { n: (old?.n || 0) + 1, grp: n.channelId?.startsWith('g:') ? 1 : undefined } : {}) };
  u.inbox = [e, ...(u.inbox || []).filter(x => x.id !== e.id && !(e.mid && x.mid === e.mid))].slice(0, 80); save();
  io.to('user:' + name).emit('inbox+', e); return e;
}
// Kaçırılan bahsetmeler: uygulama kapalıyken ya da başka cihazdayken gelen @etiket / yanıt / @everyone; girişte sunucu simgesinde kırmızı sayı olarak görünsün
const MENT_KIND = new Set(['direct', 'role', 'everyone', 'reply']);
function pendingMents(name) {
  const u = db.users[name]; if (!u) return []; const read = u.prefs?.read || {}, since = Date.now() - 14 * 864e5, out = [];
  for (const x of u.inbox || []) {
    if (!MENT_KIND.has(x.t) || !x.ch || x.ch.startsWith('dm:') || x.ch.startsWith('g:') || x.at < since || x.at <= (read[x.ch] || 0)) continue;
    const f = findChannel(x.ch); if (!f || !f.s.members.includes(name) || !seesChannel(f.s, f.c, name)) continue;
    out.push({ from: x.from, text: x.text, channelId: x.ch, where: x.where, t: x.at }); if (out.length >= 20) break;
  }
  return out;
}
const inboxUnseen = u => (u.inbox || []).filter(x => !x.r && x.at > (u.inboxSeen || 0)).length;
const badgeOf = u => Math.min(99, inboxUnseen(u)); // uygulama simgesindeki sayı
// ---------- Kaydedilenler ve hatırlatıcılar: mesajı kaydet, istersen belli bir saatte bildirim gelsin ----------
const SAVED_MAX = 300;
const chanLabel = (chId, me) => { if (chId.startsWith('dm:')) return dmPeers(chId).find(n => n !== me) || 'Özel mesaj'; if (chId.startsWith('g:')) { const g = groupOf(chId); return g?.name || (g ? g.members.filter(n => n !== me).slice(0, 3).join(', ') : 'Grup'); } const f = findChannel(chId); return f ? `${f.s.name} · #${f.c.name}` : 'Silinmiş oda'; };
const savedSnap = m => ({ author: m.author || null, text: m.enc ? '' : String(m.text || m.poll?.question || m.plan?.title || (m.image || m.files?.length ? '📎 dosya' : m.gif ? 'GIF' : m.audio ? '🎤 ses mesajı' : '')).slice(0, 240), enc: !!m.enc, time: m.time });
const remindUsers = new Set(); let remindInit = false;
function remindTick() {
  if (!remindInit) { remindInit = true; for (const u of Object.values(db.users)) if (u.saved?.some(x => x.remind)) remindUsers.add(u.name); }
  const now = Date.now();
  for (const n of [...remindUsers]) {
    const u = db.users[n]; if (!u) { remindUsers.delete(n); continue; }
    let left = false, fired = false;
    for (const x of u.saved || []) {
      if (!x.remind) continue;
      if (x.remind > now) { left = true; continue; }
      x.remind = null; x.fired = now; fired = true;
      notifyUser(n, { from: n, kind: 'hatirlat', text: 'hatırlatma: ' + (x.snap?.text || (x.snap?.enc ? 'şifreli mesaj' : 'kaydettiğin mesaj')), channelId: x.ch, mid: x.mid, where: chanLabel(x.ch, n), mention: true });
    }
    if (fired) { save(); io.to('user:' + n).emit('savedChanged'); }
    if (!left) remindUsers.delete(n);
  }
}
setInterval(remindTick, 15e3).unref?.();
function notifyUser(name, n) {
  io.to('user:' + name).emit('notify', n);
  const ie = db.users[name] ? inboxAdd(name, n) : null;
  const many = n.dm && ie?.n > 1 ? ie.n : 0; // aynı sohbetten üst üste gelenler tek bildirimde toplanır ("Mert · 3 yeni mesaj"), eskisinin yerine geçer
  const title0 = n.kind === 'hatirlat' ? '⏰ Hatırlatma' : n.friend ? n.from : n.dm && n.channelId?.startsWith('g:') ? `${n.from} · ${n.where}` : n.dm ? n.from : n.kind === 'reply' ? `${n.from} sana yanıt verdi` : n.kind === 'everyone' ? `${n.from} · @everyone` : n.kind === 'role' ? `${n.from} rolünü etiketledi` : `${n.from} seni etiketledi`;
  const title = many ? `${title0} · ${many} yeni mesaj` : title0;
  sendPush(name, { direct: !!n.mention, title, body: n.friend ? 'sana arkadaşlık isteği gönderdi' : rkSil(n.text || '').slice(0, 160) + (n.dm ? '' : n.where ? `\n${n.where}` : ''),
    tag: n.channelId || (n.friend ? 'friends' : 'kanka'), ch: n.channelId || null, from: n.from, dm: !!n.dm, friend: !!n.friend, mid: n.mid || undefined, badge: badgeOf(db.users[name] || {}),
    e: n.e && n.e.enc.ct.length <= 2400 ? n.e : undefined }); // bildirim boyutu sınırlı: kısa şifreli mesaj telefonda çözülüp gösterilir
}
const presenceList0 = () => [...onlineNames().map(n => { const st = statusOf(n); return st && onMobile(n) ? [n, st, 'm'] : [n, st]; }).filter(x => x[1]),
  ...botsOnline().map(n => [n, db.users[n]?.presence || 'online']).filter(x => x[1] !== 'invisible')]; // geliştirici botları: ağ geçidine bağlıyken çevrimiçi
// Güncelleme sonrası: sunucu yeniden başlayınca çevrimiçi listesi boş başlar ve herkes geri bağlandıkça dolar; sağdaki üye listesi
// "herkes çevrimdışı → tek tek geri" diye gidip geliyordu. Kapanırken listeyi saklarız; açılışta 45 sn, henüz bağlanmayanları önceki durumuyla gösteririz.
const VARLIK_FILE = path.join(DATA_DIR, 'varlik-kapanis.json');
let varlikTut = null; // { until, list: [[ad, durum, 'm'?], ...] }
try { const j = JSON.parse(fs.readFileSync(VARLIK_FILE, 'utf8')); fs.unlinkSync(VARLIK_FILE);
  if (Date.now() - j.at < 3 * 60e3 && Array.isArray(j.l)) { varlikTut = { until: Date.now() + 45e3, list: j.l.filter(x => Array.isArray(x) && typeof x[0] === 'string' && db.users[x[0]]) };
    setTimeout(() => { varlikTut = null; try { pushPresence(); } catch {} }, 45e3 + 200); } } catch {}
const presenceList = () => { const l = presenceList0(); if (!varlikTut || Date.now() > varlikTut.until) return l;
  const var_ = new Set(l.map(x => x[0])); for (const x of varlikTut.list) if (!var_.has(x[0]) && db.users[x[0]]?.presence !== 'invisible') l.push(x); return l; };
function botsOnline() { const out = []; try { for (const [appId, set] of botConns) if ([...set].some(c => c.ready) && db.apps?.[appId]?.bot) out.push(db.apps[appId].bot); } catch {} return out; }
// ---------- Yıllık sayaçlar (Kanka Wrapped ve zevk eşleşmesi için) ----------
// Sadece toplam sayılar tutulur (hangi şarkıyı kaç dakika dinledin, kiminle kaç dakika seste kaldın…); mesaj içeriği tutulmaz.
// Ayrı dosyada (istatistik.db) durur, data.json'u büyütmez. Bellekte biriktirilir, dakikada bir topluca yazılır.
// Kullanıcı Ayarlar › Gizlilik'ten kapatırsa (u.wrapOff) onun için hiçbir şey sayılmaz.
// Anahtarlar: msg, msgh:<saat>, msgsv:<sunucu>, msgch:<oda>, dm:<kişi>, em:<emoji>, vs (ses dk), vch:<oda>, vsv:<sunucu>, vk:<kişi>,
//   mz (müzik dk), ma:<sanatçı>, ms:<sanatçı — şarkı>, oy (oyun dk), og:<oyun>, gun (aktif gün), ar:<oyun>:o / :w (Arena)
// Sunucu toplamları "#<sunucu id>" adıyla: msg, vs, m:<üye>, v:<üye>, ch:<oda>, vch:<oda>, em:<emoji>, h:<saat>
const STAT = (() => {
  const pend = new Map(); let sdb = null, up = null;
  if (SQLITE_OK) try {
    const { DatabaseSync } = require('node:sqlite');
    sdb = new DatabaseSync(path.join(DATA_DIR, 'istatistik.db'));
    sdb.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;'
      + 'CREATE TABLE IF NOT EXISTS sayac (y INTEGER NOT NULL, u TEXT NOT NULL, k TEXT NOT NULL, v REAL NOT NULL, PRIMARY KEY (y, u, k)) WITHOUT ROWID;');
    up = sdb.prepare('INSERT INTO sayac (y, u, k, v) VALUES (?, ?, ?, ?) ON CONFLICT(y, u, k) DO UPDATE SET v = v + excluded.v');
  } catch (e) { console.error('istatistik.db açılamadı:', e.message); sdb = null; }
  const yearTR = (t = Date.now()) => new Date(t + 3 * 3600e3).getUTCFullYear();
  const off = n => { const u = db.users[n]; return !u || u.bot || !!u.wrapOff; };
  const K = s => String(s).slice(0, 160);
  function add(u, k, n = 1) { if (!sdb || !u || !k || !n) return; const key = u + '\u0001' + K(k); pend.set(key, (pend.get(key) || 0) + n); }
  function flush() {
    if (!sdb || !pend.size) return; const y = yearTR(), rows = [...pend]; pend.clear();
    try { sdb.exec('BEGIN'); for (const [key, v] of rows) { const i = key.indexOf('\u0001'); up.run(y, key.slice(0, i), key.slice(i + 1), v); } sdb.exec('COMMIT'); }
    catch (e) { try { sdb.exec('ROLLBACK'); } catch {} console.error('istatistik yazılamadı:', e.message); }
  }
  setInterval(flush, 60e3);
  const qTop = () => sdb.prepare('SELECT k, v FROM sayac WHERE y = ? AND u = ? AND k >= ? AND k < ? ORDER BY v DESC LIMIT ?');
  const qAll = () => sdb.prepare('SELECT k, v FROM sayac WHERE y = ? AND u = ?');
  let _top = null, _all = null;
  return {
    on: () => !!sdb, yearTR, off, add, flush,
    // kişi için (sayılmıyorsa hiçbir şey eklenmez)
    me(n, k, v = 1) { if (!off(n)) add(n, k, v); },
    top(u, y, prefix, lim = 10) { if (!sdb) return []; flush(); _top ||= qTop(); return _top.all(y, u, prefix, prefix + '￿', lim).map(r => ({ k: r.k.slice(prefix.length), v: r.v })); },
    all(u, y) { if (!sdb) return {}; flush(); _all ||= qAll(); const o = {}; for (const r of _all.all(y, u)) o[r.k] = r.v; return o; },
    // bu değerden fazlasına sahip olanların oranı (yüzde, küçük = daha iyi)
    rankPct(y, k, v) { if (!sdb || !v) return null; flush(); const t = sdb.prepare("SELECT COUNT(*) n FROM sayac WHERE y = ? AND k = ? AND u NOT LIKE '#%'").get(y, k).n, a = sdb.prepare("SELECT COUNT(*) n FROM sayac WHERE y = ? AND k = ? AND v > ? AND u NOT LIKE '#%'").get(y, k, v).n; return t ? Math.max(1, Math.ceil((a + 1) / t * 100)) : null; },
    wipe(u) { if (!sdb) return; for (const k of [...pend.keys()]) if (k.startsWith(u + '\u0001')) pend.delete(k); try { sdb.prepare('DELETE FROM sayac WHERE u = ?').run(u); } catch {} },
    close() { try { flush(); sdb?.close(); } catch {} },
  };
})();
// Mesaj sayaçları: saat (TR), sunucu, oda, DM kişisi, kullanılan emojiler
const EMOJI_RE = /\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*/gu;
const statDay = new Map();
function statMsg(me, chId, text) {
  if (!STAT.on() || !db.users[me] || db.users[me].bot) return;
  const h = new Date(Date.now() + 3 * 3600e3).getUTCHours(), mine = !STAT.off(me), sv = serverOf(chId), ems = text ? (String(text).match(EMOJI_RE) || []).slice(0, 12) : [];
  if (mine) {
    STAT.add(me, 'msg'); STAT.add(me, 'msgh:' + h);
    const d = dayKeyTR(); if (statDay.get(me) !== d) { statDay.set(me, d); STAT.add(me, 'gun'); }
    if (sv) { STAT.add(me, 'msgsv:' + sv.id); STAT.add(me, 'msgch:' + chId); }
    else if (chId.startsWith('dm:')) { const o = chId.slice(3).split('|').find(n => n !== me); if (o && !STAT.off(o)) STAT.add(me, 'dm:' + o); }
    for (const e of ems) STAT.add(me, 'em:' + e);
  }
  if (sv && !sv.public) { const g = '#' + sv.id; STAT.add(g, 'msg'); STAT.add(g, 'h:' + h); STAT.add(g, 'ch:' + chId); if (mine) STAT.add(g, 'm:' + me); for (const e of ems) STAT.add(g, 'em:' + e); }
}
// Dakikada bir: dinlenen müzik ve oynanan oyun (masaüstü uygulamasının bildirdiği)
setInterval(() => {
  if (!STAT.on()) return; const now = Date.now();
  for (const u of usersWhere(u => u.auto && !u.auto.gone)) {
    const a = u.auto; if (!a || a.gone || now - a.at > 45e3 || STAT.off(u.name)) continue;
    if (a.music?.title) { const ar = (a.music.artist || '').split(/\s*(?:,|&| feat\.? | ft\.? | x )\s*/i)[0].trim(); STAT.add(u.name, 'mz'); if (ar) { STAT.add(u.name, 'ma:' + ar); STAT.add(u.name, 'ms:' + ar + ' — ' + a.music.title); } }
    if (a.game?.name) { STAT.add(u.name, 'oy'); STAT.add(u.name, 'og:' + a.game.name); }
    if ((a.music?.title || a.game?.name) && statDay.get(u.name) !== dayKeyTR()) { statDay.set(u.name, dayKeyTR()); STAT.add(u.name, 'gun'); }
  }
}, 60e3);
// Zevk profili: sanatçı ve oyun dakikaları (bu yıl + geçen yılın yarısı), 10 dakika önbellekli
const tasteCache = new Map();
function tasteOf(n) {
  const c = tasteCache.get(n); if (c && Date.now() - c.at < 600e3) return c;
  const y = STAT.yearTR(), art = new Map(), game = new Map(), arena = new Map();
  if (!STAT.off(n)) for (const [yy, w] of [[y, 1], [y - 1, 0.5]]) {
    for (const r of STAT.top(n, yy, 'ma:', 200)) art.set(r.k, (art.get(r.k) || 0) + r.v * w);
    for (const r of STAT.top(n, yy, 'og:', 60)) game.set(r.k, (game.get(r.k) || 0) + r.v * w);
    for (const r of STAT.top(n, yy, 'ar:', 40)) if (r.k.endsWith(':o')) arena.set(r.k.slice(0, -2), (arena.get(r.k.slice(0, -2)) || 0) + r.v * w);
  }
  const t = { at: Date.now(), art, game, arena }; tasteCache.set(n, t); return t;
}
// Kosinüs benzerliği (dakikaların logaritması: 10 saat dinlenen sanatçı 1 saatlikten 10 kat değil ~2 kat ağır)
function cosSim(a, b) {
  if (!a.size || !b.size) return null;
  let dot = 0, na = 0, nb = 0; const w = v => Math.log1p(v);
  for (const [k, v] of a) { na += w(v) ** 2; const o = b.get(k); if (o) dot += w(v) * w(o); }
  for (const v of b.values()) nb += w(v) ** 2;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
const shared = (a, b, min = 3) => [...a].filter(([k, v]) => v >= min && (b.get(k) || 0) >= min).sort((x, y) => Math.min(y[1], b.get(y[0])) - Math.min(x[1], b.get(x[0]))).map(([k]) => k);
// İki kişinin uyumu: müzik ve oyun ayrı ayrı (yüzde), toplam, ortak sanatçılar/oyunlar ve "neden önerildi" yazısı
function compat(a, b) {
  const ua = db.users[a], ub = db.users[b]; if (!ua || !ub || ua.matchOff || ub.matchOff) return null;
  const A = tasteOf(a), B = tasteOf(b);
  const pct = x => x == null ? null : Math.round(100 * Math.sqrt(Math.max(0, Math.min(1, x))));
  const mz = pct(cosSim(A.art, B.art)), og = pct(cosSim(A.game, B.game)), ar = pct(cosSim(A.arena, B.arena));
  const parts = [[mz, 0.5], [og, 0.35], [ar, 0.15]].filter(([v]) => v != null);
  if (!parts.length) return null;
  const sw = parts.reduce((s, [, w]) => s + w, 0), total = Math.round(parts.reduce((s, [v, w]) => s + v * w, 0) / sw);
  const sanatci = shared(A.art, B.art).slice(0, 5), oyun = shared(A.game, B.game, 10).slice(0, 4), arena = shared(A.arena, B.arena, 1).slice(0, 3);
  const why = [mz != null && mz >= 20 ? `%${mz} müzik uyumu` : '', sanatci.length ? `${sanatci.length} ortak sanatçı` : '', oyun.length === 1 ? `ikiniz de ${oyun[0]}` : oyun.length ? `${oyun.length} ortak oyun` : '', arena.length ? `Arena'da ${arena[0]}` : ''].filter(Boolean).join(' · ');
  return { uyum: total, muzik: mz, oyun: og, arenaUyum: ar, sanatci, oyunlar: oyun, arena, neden: why };
}

// Odadaki sohbet ne zamandır sürüyor: oda boşken doluya geçince başlar, tamamen boşalınca sıfırlanır
// Seste geçen süre (kişi başı, gün gün): Yuva'daki "Bu hafta seste" grafiği için. Dakikada bir sayılır, 21 gün tutulur.
const dayKeyTR = (t = Date.now()) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
setInterval(() => {
  const who = new Set(); for (const [, m] of voice) for (const n of m.values()) who.add(n);
  if (!who.size) return;
  const d = dayKeyTR(), cut = dayKeyTR(Date.now() - 21 * 864e5);
  for (const [ch, m] of voice) { // yıllık sayaçlar: ses dakikası, oda, sunucu, birlikte seste olunan kişiler
    const f = ch.startsWith('call:') ? null : findChannel(ch), names = [...new Set(m.values())], afk = f && (f.s.afk?.ch || f.s.afk) === ch;
    if (afk) continue;
    for (const n of names) { if (STAT.off(n)) continue; STAT.add(n, 'vs'); if (f) { STAT.add(n, 'vch:' + ch); STAT.add(n, 'vsv:' + f.s.id); }
      if (names.length <= 16) for (const o of names) if (o !== n && !STAT.off(o)) STAT.add(n, 'vk:' + o); }
    if (f && !f.s.public) { const g = '#' + f.s.id; STAT.add(g, 'vs', names.length); STAT.add(g, 'vch:' + ch, names.length); for (const n of names) if (!STAT.off(n)) STAT.add(g, 'v:' + n); }
    if (f && f.s.partnerCamp) { for (const n of names) partnerAct(f.s, n);
      if (names.length >= 2) { const acik = new Set(); for (const [sid, n] of m) { const fl = voiceFlags.get(sid); if (fl && fl.m === false && fl.d === false) acik.add(n); } /* istemci mikrofon durumunu bildirmediyse sayılmaz */ for (const n of acik) partnerVoiceMin(f.s, n); } }
  }
  for (const n of who) { const u = db.users[n]; if (!u) continue; u.firstVoiceAt ||= Date.now(); u.vtot = (u.vtot || 0) + 1; const v = (u.vmin ||= {}); v[d] = (v[d] || 0) + 1; for (const k of Object.keys(v)) if (k < cut) delete v[k]; }
  for (const [ch, m] of voice) { // sesli XP
    if (m.size < 2) continue; const f = ch.startsWith('call:') ? null : findChannel(ch); if (f && (f.s.afk?.ch || f.s.afk) === ch) continue;
    const odadakiler = [...new Set(m.values())], sayildi = new Set();
    for (const [sid, n] of m) { const u = db.users[n], fl = voiceFlags.get(sid) || {}; if (!u || fl.d || sayildi.has(n)) continue; sayildi.add(n);
      const ark = odadakiler.some(o => o !== n && areFriends(n, o)); // arkadaşınla seste: mikrofon açıksa +1 XP/dk
      gorevIlerle(n, 'ses'); if (ark) gorevIlerle(n, 'arkses');
      const vx = u.vxp?.d === d ? u.vxp : (u.vxp = { d, n: 0 }); if (vx.n >= 240) continue;
      const g = fl.m ? 1 : 2 + (ark ? 1 : 0); vx.n += g; addXp(n, g, 'ses', f?.s || null, null); } }
  save(); if (who.size) pushUsers();
}, 60e3);
const voiceStart = new Map();
function voiceAges() {
  const now = Date.now(), o = {};
  for (const k of [...voiceStart.keys()]) if (!voice.get(k)?.size) voiceStart.delete(k);
  for (const [k, m] of voice) if (m.size) { if (!voiceStart.has(k)) voiceStart.set(k, now); if (!k.startsWith('call:')) o[k] = now - voiceStart.get(k); } // özel aramalar herkese gitmesin (DM id'si iki ismi içeriyor) · saat farkı olmasın diye "kaç ms önce" gönderilir
  return o;
}
const voiceState = () => Object.fromEntries([...voice].filter(([k]) => !k.startsWith('call:')).map(([k, m]) => [k, [...new Set(m.values())]]));
// Durum listesi: kısa sürede gelen değişiklikler tek gönderimde toplanır, değişmediyse hiç gönderilmez
let presT = null, lastPres = '';
// Yeni istemcilere tüm liste değil sadece değişenler gider (presenceDiff: { set: [[ad, durum, 'm'?]], del: [ad] }); eski istemciler tüm listeyi alır
let presMap = new Map();
const pushPresence = () => { if (presT) return; presT = setTimeout(() => { presT = null; const l = presenceList(), j = JSON.stringify(l); if (j === lastPres) return; lastPres = j;
  const m = new Map(l.map(e => [e[0], JSON.stringify(e)])), set = l.filter(e => presMap.get(e[0]) !== m.get(e[0])), del = [...presMap.keys()].filter(n => !m.has(n)); presMap = m;
  if (set.length || del.length) io.to('up2').emit('presenceDiff', { set, del });
  if (eskiIstemciVar()) io.to('girisli').except('up2').emit('presence', l); }, 400); };
// Kullanıcı bilgileri: herkese tüm liste yerine sadece değişen kişiler gider (1,5 sn'de bir toplanır). Eski istemciler tüm listeyi almaya devam eder.
const usersCache = new Map(), usersPub = new Map(); let usersT = null; // isim → JSON (karşılaştırma) · isim → nesne (girişte hazır liste)
// Herkese açık profil listesi değişiklikleri istemcilere fark olarak gider.
// Hızlı yol (1,5 sn): sadece kaydı değişen kişiler (satır deposu takip eder). Tam tarama: profil başka verilerden de türediği için
// (rozetler, etiketler, sunucu sahipliği…) pushUsers() çağrılınca en fazla 10 sn'de bir, olay döngüsünü kilitlemeden parça parça.
// pushUsers(true): değişiklik sadece kişinin kendi kaydında (XP, profil, durum); tam taramaya gerek yok.
let usersFullWant = false, usersFullAt = 0, usersFullT = null;
function pushUsers(selfOnly = false) {
  if (!selfOnly || !rows.on) usersFullWant = true;
  if (!usersT) usersT = setTimeout(flushUsers, 1500);
}
function emitUsersPatch(upd, del) {
  if (!upd.length && !del.length) return;
  io.to('up2').emit('usersPatch', { upd, del });
  if (eskiIstemciVar()) io.to('girisli').except('up2').emit('users', allUsersFast());
}
// Tam liste (10 bin kişide ~6 MB) sadece giriş yapmış ve fark güncellemesini bilmeyen eski istemcilere: eskiden giriş yapmamış her bağlantı da
// her değişiklikte bütün listeyi alıyordu (birkaç açık bağlantıyla saniyede yüzlerce MB gönderim yaptırılabiliyordu).
function eskiIstemciVar() { const R = io.sockets.adapter.rooms, g = R.get('girisli'); if (!g?.size) return false; const u2 = R.get('up2'); if (!u2) return true; for (const sid of g) if (!u2.has(sid)) return true; return false; }
function pubCheck(n, upd, del) {
  const u = db.users[n];
  if (!u) { usersPub.delete(n); if (usersCache.delete(n)) del.push(n); return; }
  const p = pubUser(u), j = JSON.stringify(p);
  if (usersCache.get(n) !== j) { usersCache.set(n, j); usersPub.set(n, p); upd.push(p); }
}
function flushUsers() {
  usersT = null; const t0 = performance.now();
  if (!rows.on || pubDirty.size > 3000) { pubDirty.clear(); usersFullWant = false; return flushUsersFull(); }
  const upd = [], del = [];
  for (const n of pubDirty) pubCheck(n, upd, del);
  pubDirty.clear();
  if (process.env.KANKA_TEST_DUMP === '1') console.log('flushUsers hızlı', Math.round(performance.now() - t0), 'ms', upd.length, 'değişen');
  emitUsersPatch(upd, del);
  if (usersFullWant && !usersFullT) usersFullT = setTimeout(() => { usersFullT = null; usersFullWant = false; flushUsersFull(); }, Math.max(0, usersFullAt + 10e3 - Date.now()));
}
async function flushUsersFull() {
  usersFullAt = Date.now(); const t0 = performance.now(); let work = 0;
  const upd = [], del = [], names = Object.keys(db.users), seen = new Set(names);
  let slice = performance.now();
  for (const n of names) {
    pubCheck(n, upd, del);
    if (performance.now() - slice > 8) { work += performance.now() - slice; await new Promise(r => setImmediate(r)); slice = performance.now(); }
  }
  work += performance.now() - slice;
  for (const n of [...usersCache.keys()]) if (!seen.has(n) && !db.users[n]) { usersCache.delete(n); usersPub.delete(n); del.push(n); }
  if (process.env.KANKA_TEST_DUMP === '1') console.log('flushUsers tam', Math.round(work), 'ms iş,', Math.round(performance.now() - t0), 'ms süre,', upd.length, 'değişen');
  emitUsersPatch(upd, del);
}
// Onarım (4 Aralık 2026): satır deposu açıldıktan sonra kategoriye açılan odalar listeye iki kez (aynı kimlikle) ekleniyordu.
// Açılışta aynı kimlikli oda / kategori / rol tekrarları atılır; ilki (doğru yerdeki) kalır.
setTimeout(() => {
  let fixed = 0;
  for (const s of db.servers) for (const key of ['channels', 'categories', 'customRoles']) {
    const list = s[key]; if (!Array.isArray(list) || !list.length) continue;
    if (new Set(list.map(x => x?.id)).size === list.length) continue;
    const seen = new Set(); s[key] = list.filter(x => x && !seen.has(x.id) && seen.add(x.id)); fixed++;
    console.log(`Onarım: "${s.name}" sunucusunda tekrarlanan ${key} temizlendi (${list.length} → ${s[key].length})`);
  }
  if (fixed) save();
}, 0);
setTimeout(() => { for (const u of Object.values(db.users)) { const p = pubUser(u); usersCache.set(p.name, JSON.stringify(p)); usersPub.set(p.name, p); } }, 0);
// Girişteki tam liste: hazır nesnelerden (10 bin kişiyi her girişte yeniden hesaplamak ~200 ms+ sürüyordu).
// Kaydı değişip henüz yayınlanmamış kişiler (pubDirty) ve listede olmayanlar taze hesaplanır.
function allUsersFast() {
  if (!usersPub.size) return allUsers();
  const out = [];
  for (const n of Object.keys(db.users)) { const p = pubDirty.has(n) || !usersPub.has(n) ? pubUser(db.users[n]) : usersPub.get(n); out.push(p); }
  return out;
}
const voiceMedia = new Map();       // socket.id -> { cam, screen } (yayın rozetleri için)
const liveMeta = new Map();         // socket.id -> { since, q, viewers, audio, thumb, thumbAt } (yayın önizleme kartı)
const liveState = () => { const o = {}; for (const [ch, m] of voice) { if (ch.startsWith('call:')) continue; const l = [...m].filter(([sid]) => voiceMedia.get(sid)?.screen).sort((a, b) => (liveMeta.get(a[0])?.since || 0) - (liveMeta.get(b[0])?.since || 0)).map(([, n]) => n); if (l.length) o[ch] = l; } return o; };
const dinleState = () => { const o = {}; for (const [ch, d] of dinle) { if (ch.startsWith('call:') || (!d?.cur && !d?.jam)) continue; const ls = []; for (const [n, c] of dinleAkt) if (c === ch) ls.push(n); o[ch] = { ...(d.cur ? { vid: d.cur.vid, t: d.cur.t, kanal: d.cur.kanal || '', by: d.cur.by, paused: !!d.cur.paused } : {}), qn: d.q?.length || 0, ...(d.jam ? { jam: d.jam.by } : {}), ls }; } return o; };
// Odadakileri sesten çıkar (oda silindi, sunucudan atıldı vb.)
const srvMuted = new Set(); // 'sunucuId|isim': yetkili tarafından seste susturulanlar
const srvDeaf = new Set(); // 'sunucuId|isim': yetkili tarafından seste sağırlaştırılanlar (duymaz, konuşamaz)
// Telefonun bağlantısı bir an koptuğunda (ekran kilidi, Wi-Fi ↔ mobil veri, arka plan) ses yeri bir süre tutulur.
// Önceden kopma anında herkese "ayrıldı" gidiyor, onlar sesi kapatıyordu; telefon geri gelip "kesintisiz dönüş" deneyince karşı
// tarafta bağlantı kalmadığı için ses bir daha gelmiyordu ("sese girdikten bir süre sonra ses gidiyor", telefonda).
// Süre içinde dönen aynı bağlantılarla devam eder (voiceRekey); geç dönen ya da tutulmayan "baştan gir" cevabı alır.
const vGhost = new Map(); // eski sid → { ch, name, t }
const envMs = (k, d) => process.env[k] != null && process.env[k] !== '' && Number.isFinite(+process.env[k]) ? +process.env[k] : d;
const VOICE_GRACE = envMs('SES_TUT_MS', 20e3), BOOT_AT = Date.now(), REKEY_ACILIS = envMs('SES_ACILIS_MS', 120e3);
function voiceKick(chIds, onlyName, reason) {
  let any = false;
  for (const ch of chIds) {
    const room = voice.get(ch); if (!room) continue;
    for (const [sid, n] of [...room]) {
      if (onlyName && n !== onlyName) continue;
      any = true; room.delete(sid); voiceMedia.delete(sid); voiceFlags.delete(sid); liveMeta.delete(sid);
      { const g = vGhost.get(sid); if (g) { clearTimeout(g.t); vGhost.delete(sid); } }
      if (botVoice.has(sid)) { const bv = botVoice.get(sid); botVoice.delete(sid); gwSend(bv.conn, { op: 0, t: 'SES_AYRILDI', d: { oda: ch, sunucu: bv.srv, sid, sebep: reason || 'sesten çıkarıldı' } }); }
      io.to(sid).emit('voiceKicked', { ch, reason });
      io.sockets.sockets.get(sid)?.leave('v:' + ch);
      io.to('v:' + ch).emit('voiceLeft', sid);
      stage.get(ch)?.speakers.delete(n); stage.get(ch)?.hands.delete(n);
    }
    if (!room.size) { voice.delete(ch); stage.delete(ch); }
  }
  if (any) pushVoice();
}
const voiceFlags = new Map(); // socket.id -> { m: mikrofon kapalı }
const flagsState = () => { const o = {}; for (const [ch, room] of voice) { if (ch.startsWith('call:')) continue; for (const [sid, n] of room) { const f = voiceFlags.get(sid) || {}, md = voiceMedia.get(sid) || {}; const sk = (findChannel(ch)?.s?.id || '') + '|' + n, sm = srvMuted.size && srvMuted.has(sk), sd = srvDeaf.size && srvDeaf.has(sk); if (f.m || f.d || md.cam || md.screen || sm || sd) (o[ch] ||= {})[n] = { m: !!f.m, ...(f.d ? { d: true } : {}), cam: !!md.cam, screen: !!md.screen, ...(sm ? { sm: true } : {}), ...(sd ? { sd: true } : {}) }; } } return o; };
// Özel sohbet aramaları (DM/grup) sadece o sohbetin üyelerine görünür: "Arama sürüyor · Katıl"
const callsFor = name => { const o = {}; for (const [k, m] of voice) if (k.startsWith('call:') && m.size && canAccess(name, k.slice(5))) o[k.slice(5)] = [...new Set(m.values())]; return o; };
let lastCallsSig = '';
function pushCalls() {
  const sig = JSON.stringify([...voice].filter(([k]) => k.startsWith('call:')).map(([k, m]) => [k, [...m.values()]]));
  if (sig === lastCallsSig) return; lastCallsSig = sig;
  for (const n of new Set(online.values())) io.to('user:' + n).emit('calls', callsFor(n));
}
// Ses odası bilgisi sadece o odayı görebilene: özel sunucunun / gizli odanın kimlerle dolu olduğu dışarı sızmasın
const seenBy = (o, n, vis) => { const r = {}; for (const k in o) if (vis ? vis.has(k) : canAccess(n, k)) r[k] = o[k]; return r; };
const eachOnline = fn => { for (const n of new Set(online.values())) fn(n); };
// Mikrofon/kulaklık bayrakları: aynı anda gelen değişiklikler tek yayında (biri art arda vflags gönderse bile en çok her 150 ms'de bir yayın)
let flagsT = null, flagsAt = 0;
const pushFlagsNow = () => { flagsT = null; flagsAt = Date.now(); const F = flagsState(); eachOnline(n => io.to('user:' + n).emit('voiceFlags', seenBy(F, n))); botVoiceTap(); };
const pushFlags = () => { if (flagsT) return; flagsT = setTimeout(pushFlagsNow, Math.max(0, 150 - (Date.now() - flagsAt))); };
const pushDinleState = () => { const D = dinleState(); eachOnline(n => io.to('user:' + n).emit('voiceDinle', seenBy(D, n))); };
function voiceTo(names) {
  const V = voiceState(), A = voiceAges(), L = liveState(), F = flagsState(), D = dinleState();
  const keys = new Set([V, A, L, F, D].flatMap(o => Object.keys(o))); // her kişi için oda erişimi bir kez hesaplanır (5 kez değil)
  for (const n of names) { const vis = new Set(); for (const k of keys) if (canAccess(n, k)) vis.add(k);
    const t = io.to('user:' + n); t.emit('voiceState', seenBy(V, n, vis)); t.emit('voiceAge', seenBy(A, n, vis)); t.emit('voiceLive', seenBy(L, n, vis)); t.emit('voiceFlags', seenBy(F, n, vis)); t.emit('voiceDinle', seenBy(D, n, vis)); }
}
const pushVoice = () => { if (flagsT) { clearTimeout(flagsT); flagsT = null; flagsAt = Date.now(); } voiceTo(new Set(online.values())); pushCalls(); botVoiceTap(); }; // bekleyen bayrak yayını bu yayına dahil
// Özel arama günlüğü: sohbete "arama başladı / bitti / cevapsız" yazar, 3 dakika yalnız kalana Kanka seslenir
const callSess = new Map();
const CALL_ALONE_MS = +process.env.CALL_ALONE_MS || 300e3;
function callMsg(chId, call) {
  const msg = { id: id(), kind: 'call', time: Date.now(), call, reactions: {} };
  const list = (db.messages[chId] ||= []); list.push(msg); if (list.length > 2000) list.shift();
  save(); io.to(chId).emit('message', { channelId: chId, msg });
  for (const n of chatMembers(chId)) io.to('user:' + n).emit('dms', dmsFor(n));
  return msg;
}
function callSessOf(chId) {
  let s = callSess.get(chId);
  if (!s) { s = { by: null, start: Date.now(), rangAt: 0, max: 0, names: new Set(), aloneT: null }; callSess.set(chId, s); }
  return s;
}
// Aramada tek kişi kalırsa (diğeri çıktı ya da bağlantısı koptu) arama hemen bitmez: karşı taraf geri dönebilir.
// CALL_ALONE_MS (5 dk) boyunca kimse gelmezse arama sunucu tarafında kapatılır; 1 dakika kala uyarılır.
function callAloneWatch(chId) {
  const s = callSess.get(chId); if (!s) return;
  clearTimeout(s.aloneT); clearTimeout(s.warnT); s.aloneT = s.warnT = null;
  const room = voice.get('call:' + chId);
  if (!room || new Set(room.values()).size !== 1) return;
  const name = [...room.values()][0], alone = () => { const r = voice.get('call:' + chId); return r && new Set(r.values()).size === 1 && [...r.values()][0] === name; };
  const mins = Math.max(1, Math.round(CALL_ALONE_MS / 60e3));
  if (CALL_ALONE_MS > 90e3) { s.warnT = setTimeout(() => { if (alone()) io.to('user:' + name).emit('toast', 'Aramada tek başınasın. 1 dakika içinde kimse gelmezse arama kapanacak.'); }, CALL_ALONE_MS - 60e3); s.warnT.unref?.(); }
  s.aloneT = setTimeout(() => {
    if (!alone()) return;
    voiceKick(['call:' + chId], null, `${mins} dakikadır aramada tek başınaydın, arama kapatıldı`);
    callEnded(chId);
  }, CALL_ALONE_MS);
  s.aloneT.unref?.();
}
function callEnded(chId) {
  const s = callSess.get(chId); if (!s) return;
  clearTimeout(s.aloneT); clearTimeout(s.warnT); callSess.delete(chId);
  const ms = Date.now() - s.start;
  if (s.max >= 2) return callMsg(chId, { state: 'end', by: s.by, ms, members: [...s.names].filter(n => n !== s.by).slice(0, 9) });
  if (!s.rangAt) return;
  callMsg(chId, { state: 'missed', by: s.by, ms: Math.max(1000, Date.now() - s.rangAt) });
  for (const n of chatMembers(chId)) if (n !== s.by && !db.users[n]?.blocked?.includes(s.by)) sendPush(n, { title: 'Cevapsız arama', body: `${s.by} seni aradı`, tag: 'call-' + chId, ch: chId, from: s.by, dm: true });
}
// Bot API'sinden gelen değişiklikler (rol, komut, oda...): aynı anda gelenler tek yayında (bir bot 50 rol değiştirince 50 kez bütün üyelere liste gitmesin)
const pssQ = new Set(); let pssT = null;
let pseT = null;
const pushServersEski = () => { if (!pseT) pseT = setTimeout(() => { pseT = null; pushServers(onlineNames(), { eskiler: true }); }, 3000); };
const pushServersSoon = names => { for (const n of names || []) pssQ.add(n); if (!pssT) pssT = setTimeout(() => { pssT = null; const l = [...pssQ]; pssQ.clear(); pushServers(l); }, 300); };
// Herkese açık sunucunun üye listesi (bütün hesaplar, 10 binlerce ad) her 'servers' yayınında her kişiye ayrı ayrı gidiyordu.
// Yeni istemciler (auth.uy = 1) listeyi kendi kullanıcı listesinden kurar: onlara boş liste + uyeTum gider. Eski istemcilere eskisi gibi tam liste.
const uyLite = sk => sk?.data?.uy === true;
function pushServers(names, o = {}) {
  viewersCache.clear(); // izin değişmiş olabilir: listeyi baştan hesapla, aynı gönderimde tekrar kullan
  roomCheck();
  const rooms = io.sockets.adapter.rooms, socks = io.sockets.sockets;
  for (const n of new Set(names)) { const room = rooms.get('user:' + n); if (!room) continue; // çevrimdışı kişi için hesaplama yok; tekrarlı isimler tek sefer
    let lite = 0, full = 0; for (const sid of room) uyLite(socks.get(sid)) ? lite++ : full++;
    if (o.eskiler && !full) continue; // sadece açık sunucu üye listesi değişti: yeni istemciler bunu kullanıcı listesinden zaten biliyor
    const list = serversFor(n);
    if (!lite || !full) { io.to('user:' + n).emit('servers', list.map(s => serverView(s, n, !full))); continue; }
    const L = list.map(s => serverView(s, n, true)), F = L.map((v, i) => list[i].public ? { ...v, members: Object.keys(db.users), uyeTum: undefined } : v);
    for (const sid of room) io.to(sid).emit('servers', uyLite(socks.get(sid)) ? L : F); }
  if (voice.size) { const on = new Set(online.values()); voiceTo([...new Set(names)].filter(n => on.has(n))); } // erişim değişti: ses odaları da yeniden süzülsün
}
const membersOf = s => s.public ? Object.keys(db.users) : s.members;

// Normal mesajla aynı kurallar (zamanlanmış mesaj gibi socket 'message' dışından gelen yazılar için)
function postGate(me, chId, text) {
  if (!canAccess(me, chId)) return 'Bu odaya erişimin yok';
  if (chId.startsWith('dm:')) {
    if (dmPeers(chId).includes(BOT_NAME)) return 'Kanka Bot\'a buradan yazılamıyor';
    const other = dmPeers(chId).find(n => n !== me) || me;
    if (db.users[me]?.blocked?.includes(other)) return 'Bu kişiyi engelledin';
    if (db.users[other]?.blocked?.includes(me)) return 'Bu kişi sana mesaj alımını kapattı';
    { const e = dmGate(me, chId, false); if (e) return e; }
  }
  const f = isPrivateChat(chId) ? null : findChannel(chId); if (!f) return null;
  if (f.s.welcome?.enabled && f.s.owner !== me && !f.s.accepted?.[me]) return f.s.applications?.[me]?.st === 'bekliyor' ? 'Katılım başvurun yetkililerin onayını bekliyor' : 'Önce sunucu kurallarını kabul etmelisin';
  { const sb = secBlock(f.s, me); if (sb) return sb; }
  if (timedOut(f.s, me)) return 'Susturuldun';
  if (!chPerm(f.s, f.c, me, 'send')) return 'Bu odaya yazma iznin yok';
  if (/@(everyone|herkes)\b/i.test(text || '') && !chPerm(f.s, f.c, me, 'mention')) return '@herkes etiketleme iznin yok';
  return automod(f.s, chId, me, text) || null;
}
function postMessage(me, chId, p = {}) {
  const u = db.users[me];
  const msg = { id: id(), author: me, color: u.color, time: Date.now(), kind: 'text', reactions: {} };
  const kind = p.kind || 'text';
  if (p.scheduled) msg.scheduled = true;
  { const f0 = findChannel(chId); if (f0?.c?.type === 'forum' && p.title) msg.title = clean(p.title, 100); }
  if (p.xfrom && typeof p.xfrom === 'object') msg.xfrom = { server: clean(p.xfrom.server, 40), channel: clean(p.xfrom.channel, 30), icon: clean(p.xfrom.icon, 4), iconImg: UPLOAD_RE.test(p.xfrom.iconImg || '') ? p.xfrom.iconImg : null };
  if (p.fwd && typeof p.fwd === 'object') msg.fwd = { author: clean(p.fwd.author, 40) || null };

  if (kind === 'text' && p.enc) { msg.enc = p.enc; msg.fc = p.fc; }
  else if (kind === 'text') {
    msg.text = cleanMsg(p.text);
    if (p.image && UPLOAD_RE.test(p.image)) msg.image = p.image;
    if (Array.isArray(p.files)) { // yeni: bir mesajda en çok 10 dosya/resim (sadece kendi yüklediklerin)
      const fs_ = p.files.slice(0, 10).map(x => typeof x === 'string' && /^[a-f0-9]{24}$/.test(x) && db.files?.[x]).filter(f => f && f.owner === me);
      const ids = p.files.slice(0, 10).filter(x => typeof x === 'string' && db.files?.[x]?.owner === me);
      if (ids.length) msg.files = ids.map(x => { const f = db.files[x]; return { id: x, name: f.name, size: f.size, kind: f.kind, url: `/dosya/${x}/${encodeURIComponent(f.name)}` }; });
    }
    if (p.audio && AUDIO_RE.test(p.audio)) { msg.audio = p.audio; msg.duration = Math.min(Math.max(+p.duration || 0, 0), 600); }
    if (p.gif && typeof p.gif === 'object' && gifOk(p.gif.url)) msg.gif = { url: p.gif.url, prev: gifOk(p.gif.prev) ? p.gif.prev : p.gif.url, w: Math.min(Math.max(+p.gif.w || 0, 0), 2000), h: Math.min(Math.max(+p.gif.h || 0, 0), 2000), title: clean(p.gif.title, 80) };
    if (!msg.text && !msg.image && !msg.audio && !msg.files?.length && !msg.gif) return ({ error: 'Boş mesaj' });
    const srv = serverOf(chId);
    if (srv?.filter && msg.text) msg.text = filterText(msg.text);
  } else if (kind === 'plan') {
    const title = clean(p.title, 120); if (!title) return ({ error: 'Plan başlığı gerekli' });
    Object.assign(msg, { kind, plan: { title, when: clean(p.when, 80), going: [me] } });
  } else if (kind === 'poll') {
    const question = clean(p.question, 200);
    const options = (p.options || []).map(o => clean(o, 80)).filter(Boolean).slice(0, 8);
    if (!question || options.length < 2) return ({ error: 'Anket için soru ve en az 2 seçenek gerekli' });
    Object.assign(msg, { kind, poll: { question, options: options.map(text => ({ text, votes: [] })) } });
  } else if (kind === 'song') {
    const title = clean(p.title, 200); if (!title) return ({ error: 'Şarkı adı ya da linki gerekli' });
    const url = /^https?:\/\//i.test(title) ? title : 'https://www.youtube.com/results?search_query=' + encodeURIComponent(title);
    Object.assign(msg, { kind, song: { title, url, by: me } });
    (db.playlists[chId] ||= []).push({ id: msg.id, title, url, by: me, time: msg.time });
    io.to(chId).emit('playlist', { channelId: chId, playlist: db.playlists[chId] });
  } else if (kind === 'dice') {
    const n = Math.min(Math.max(parseInt(p.sides) || 6, 2), 100);
    Object.assign(msg, { kind, game: { sides: n, result: 1 + crypto.randomInt(n) } });
  } else if (kind === 'coin') {
    Object.assign(msg, { kind, game: { result: crypto.randomInt(2) ? 'Yazı' : 'Tura' } });
  } else if (kind === 'xox') {
    Object.assign(msg, { kind, game: { x: me, o: null, board: '.........', turn: 'x', winner: null } });
  } else return ({ error: 'Bilinmeyen mesaj türü' });

  if (p.replyTo) {
    const r = findMsg(chId, p.replyTo);
    if (r) msg.replyTo = { id: r.id, author: r.author, text: r.enc ? '' : rkSil(r.text || r.plan?.title || r.poll?.question || r.song?.title || 'görsel').slice(0, 100), enc: !!r.enc || undefined };
  }

  const list = (db.messages[chId] ||= []);
  list.push(msg);
  if (list.length > 2000) list.shift();
  // Bağlantı önizlemesi (YouTube zaten kendi kartıyla gösteriliyor)
  { const lu = msg.kind === 'text' && /https?:\/\/[^\s<>"']+/i.exec(msg.text || '')?.[0]?.replace(/[).,!?;:]+$/, '');
    const fe = lu && !msg.bot && !msg.wh ? findChannel(chId) : null;
    if (lu && !(fe && !chPerm(fe.s, fe.c, me, 'embed')) && !/(youtube\.com|youtu\.be)\//i.test(lu) && !/\/davet\/|[?&]davet=/i.test(lu) && !/^https?:\/\/(www\.)?kankahq\.com\/kanal\//i.test(lu)) linkPreview(lu).then(pv => { if (pv && findMsg(chId, msg.id)) { msg.preview = pv; save(); io.to(chId).emit('update', { channelId: chId, msg }); } }); }
  // Takip edilebilir duyuru odası: takipçi odalara kopyala
  { const f1 = p.xfrom || p.fwd ? null : findChannel(chId);
    if (f1?.c.news && f1.c.followers?.length) setTimeout(() => {
      f1.c.followers = f1.c.followers.filter(fw => { const d = findChannel(fw.c); return d && d.s.id === fw.s; });
      for (const fw of f1.c.followers) postMessage(me, fw.c, { kind: 'text', text: msg.text, image: msg.image, gif: msg.gif, xfrom: { server: f1.s.name, channel: f1.c.name, icon: f1.s.icon, iconImg: f1.s.iconImg } });
    }, 0); }

  // Seviye
  const before = level(u.xp);
  { const now = Date.now(), txt = String(msg.text || '').trim().toLocaleLowerCase('tr'), rich = !!(msg.image || msg.gif || msg.files?.length || msg.audio || msg.poll || msg.song || msg.plan);
    const real = rich || !!msg.enc || txt.replace(/\s+/g, '').length >= 3, fresh = !txt || txt !== u.xpLast;
    const srvCh = !chId.startsWith('dm:') && !chId.startsWith('g:'), f0 = srvCh ? findChannel(chId) : null, crowd = !srvCh || (f0 && membersOf(f0.s).length >= 3);
    if (real && fresh && crowd) gorevIlerle(me, 'kanal', 1, chId);
    if (real && fresh && crowd && now - (u.xpAt || 0) >= 60e3) { u.xpAt = now; addXp(me, 3 + Math.floor(Math.random() * 4), 'mesaj', f0?.s || null, chId); gorevIlerle(me, 'mesaj'); }
    if (txt) u.xpLast = txt.slice(0, 200); }
  if (!p.scheduled && !p.xfrom) statMsg(me, chId, msg.text);
  if (!chId.startsWith('dm:') && !chId.startsWith('g:')) { const pf = findChannel(chId); if (pf?.s.partnerCamp) { partnerAct(pf.s, me); if (!p.scheduled && !p.xfrom && (kind !== 'text' || String(msg.text || '').replace(/\s+/g, '').length >= 2 || msg.image || msg.files?.length)) partnerReal(pf.s, me); } /* zamanlanmış mesaj ve tek harf sayılmaz */ }
  u.msgs = (u.msgs || 0) + 1; u.firstMsgAt ||= Date.now();
  const hr = new Date().getHours(); if (hr >= 0 && hr < 5) u.night = true;
  save();
  io.to(chId).emit('message', { channelId: chId, msg });
  pushUsers(true); // XP değişti: sadece değişen kişiler gider (eskiden her mesajda bütün kullanıcı listesi gönderiliyordu; 10 bin kişide mesaj başına onlarca MB)

  if (level(u.xp) > before) pushUsers(true);

  // Bildirimler
  const where = chId.startsWith('dm:') ? 'özel mesaj' : chId.startsWith('g:') ? groupTitle(groupOf(chId)) : (() => { const f = findChannel(chId); return `${f.s.name} › ${f.c.name}`; })();
  const preview = msg.enc ? 'Yeni mesaj' : (rkSil(msg.text) || msg.plan?.title || msg.poll?.question || msg.song?.title || (msg.game ? 'bir oyun başlattı' : msg.files?.length ? (msg.files.every(f => f.kind === 'image') ? 'resim gönderdi' : 'dosya gönderdi: ' + msg.files[0].name) : 'görsel gönderdi')).slice(0, 120);
  if (isPrivateChat(chId)) {
    for (const n of chatMembers(chId)) {
      io.to('user:' + n).emit('dms', dmsFor(n));
      if (n !== me && dmReqFor(n, chId)) continue; // mesaj isteği: sessiz, sadece "Mesaj istekleri" sayacı artar
      if (n !== me) notifyUser(n, { from: me, text: preview, channelId: chId, where, dm: true, e: msg.enc ? { id: msg.id, enc: msg.enc, fc: msg.fc, cid: db.e2e?.[chId]?.cid || undefined } : undefined }); // şifreliyse önizlemeyi alıcının cihazı açar
    }
  } else {
    const f = findChannel(chId);
    // Okunmamış işareti sadece bağlı olanlara; bildirim tercihi "her mesaj" olanlara telefon bildirimi. Diğer (çevrimdışı) üyeler için hiçbir şey hesaplanmaz.
    // (Eskiden her mesajda bütün üyeler için tam erişim kontrolü + tercih okuması yapılıyordu: Kanka HQ'da mesaj başına bütün hesaplar.)
    const U = unwrap(dbRaw.users) || {}, rooms = io.sockets.adapter.rooms, bans = unwrap(f.s.bans) || {}, act = { channelId: chId, serverId: f.s.id, ...actExtra(f, me, msg) };
    const tipOk = f.c.type === 'text' || f.c.type === 'forum' || voiceLike(f.c.type);
    if (tipOk) for (const n of f.s.public ? Object.keys(U) : unwrap(f.s.members) || []) {
      if (n === me || bans[n] || !U[n]) continue;
      const on = rooms.has('user:' + n), pr = U[n].prefs || {};
      const hep = (pr.ch?.[chId] === 'all' || (pr.ch?.[chId] == null && pr.srv?.[f.s.id]?.lvl === 'all')) && !(pr.muted || []).includes(f.s.id);
      if (!on && !hep) continue;
      if (!seesChannel(f.s, f.c, n)) continue;
      if (on) io.to('user:' + n).emit('chanActivity', act);
      if (hep && !(msg.text || '').includes('@' + n) && msg.replyTo?.author !== n)
        sendPush(n, { title: `${me} · #${f.c.name}`, body: (rkSil(msg.text) || (msg.files?.length ? 'dosya gönderdi' : 'görsel gönderdi')).slice(0, 160), tag: chId, ch: chId, from: me });
    }
    const noUrl = (msg.text || '').replace(/https?:\/\/\S+/g, ' '); // link içindeki @ad etiket sayılmaz
    // Kim nasıl bahsedildi: doğrudan > rol > @everyone. Kişi sunucu ayarında @everyone / rol bahsetmelerini bastırdıysa bildirim gitmez (Discord gibi)
    const how = new Map(); const put = (n, k) => { const o = { direct: 3, role: 2, everyone: 1 }; if ((o[k] || 0) > (o[how.get(n)] || 0)) how.set(n, k); };
    for (const m of noUrl.matchAll(/@([\p{L}\p{N}_.-]+)/gu)) put(m[1], 'direct');
    if (/@(everyone|herkes)\b/i.test(noUrl) && can(f.s, me, 'mentionEveryone')) { membersOf(f.s).forEach(n => put(n, 'everyone')); msg.everyone = true; }
    for (const r of f.s.customRoles || []) if (noUrl.includes('@' + r.name) && (r.mentionable !== false || can(f.s, me, 'mentionEveryone'))) for (const [n, rs] of Object.entries(f.s.memberRoles)) if (rs.includes(r.id)) put(n, 'role');
    const ra = msg.replyTo?.author; if (ra && ra !== me && !how.has(ra) && f.s.members.includes(ra)) how.set(ra, 'reply');
    for (const [n, k] of how) {
      if (n === me || !db.users[n] || !canAccess(n, chId)) continue;
      const sp = prefsOf(db.users[n]).srv?.[f.s.id] || {};
      if ((k === 'everyone' && sp.ev) || (k === 'role' && sp.rol)) continue;
      notifyUser(n, { from: me, text: preview, channelId: chId, where, mention: true, kind: k, mid: msg.id, sid: f.s.id });
    }
  }
  onbFlag(me, 'msg');
  return { ok: true, msg };
}

// ---------- Kapalı beta, davet kodları, bekleme listesi ----------
for (const k of ['codes', 'resets']) db[k] ||= {};
for (const k of ['waitlist', 'reports']) db[k] ||= [];
db.beta ||= { on: true, cap: 300 };
const CODES_PER_USER = 3;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;
const userCount = () => Object.keys(db.users).filter(n => n !== 'Claude' && !db.users[n].bot).length;
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode(by, note = '') {
  let c; do { c = 'KNK-' + Array.from({ length: 6 }, () => CODE_ABC[crypto.randomInt(CODE_ABC.length)]).join(''); } while (db.codes[c]);
  db.codes[c] = { by, at: Date.now(), note };
  return c;
}
const normCode = c => String(c ?? '').trim().toUpperCase().replace(/\s+/g, '').replace(/^(KNK)?-?/, 'KNK-').slice(0, 10);
const codeFree = c => !!db.codes[c] && !db.codes[c].usedBy;
const betaFull = () => db.beta.on && userCount() >= (db.beta.cap || 300);
const betaInfo = () => ({ on: !!db.beta.on, full: betaFull(), left: db.beta.on ? Math.max(0, (db.beta.cap || 300) - userCount()) : null, waiting: db.waitlist.filter(w => !w.invited).length });
// Kayıt kapısı: beta açıksa geçerli kod ya da özel bir sunucunun davet linki gerekir
function betaGate(code, invite) {
  if (!db.beta.on) return { ok: true };
  if (betaFull()) return { error: 'Şu an yer yok. Bekleme listesine yazıl, yer açılınca haber verelim.', full: true };
  const c = code && normCode(code);
  if (c && codeFree(c)) return { ok: true, code: c };
  if (c) return { error: db.codes[c] ? 'Bu davet kodu daha önce kullanılmış.' : 'Davet kodu geçersiz. Büyük harflerle tekrar dene.' };
  if (invite && (f => f && !f.s.public)(findInvite(invite))) return { ok: true, via: 'invite' };
  return { error: 'Kanka\'ya şu an davetle kayıt olunuyor. Kayıt için davet kodu ya da bir sunucunun davet linki gerekli.', needCode: true };
}
function myCodes(name) {
  const u = db.users[name]; if (!u) return [];
  const have = Object.values(db.codes).filter(c => c.by === name).length; for (let i = have; i < CODES_PER_USER; i++) newCode(name);
  return Object.entries(db.codes).filter(([, c]) => c.by === name).sort((a, b) => a[1].at - b[1].at).slice(-30)
    .map(([code, c]) => ({ code, usedBy: c.usedBy || null, usedAt: c.usedAt || null, note: c.note || '' }));
}

// ---------- E-posta (şifre sıfırlama, bekleme listesi davetleri) ----------
const MAIL_FILE = path.join(DATA_DIR, 'mail.json');
const MAIL_DEFAULT = 'kankahq1@gmail.com'; // varsayılan gönderen: panelde adres boş bırakılırsa bu kullanılır
// ---- GIF (KLIPY ya da GIPHY; Tenor 30 Haziran 2026'da kapandı) ----
const GIF_FILE = path.join(DATA_DIR, 'gif.json');
let gifCfg = null; try { gifCfg = JSON.parse(fs.readFileSync(GIF_FILE, 'utf8')); } catch {}
if (!gifCfg?.key && process.env.KLIPY_KEY) gifCfg = { provider: 'klipy', key: process.env.KLIPY_KEY };
if (!gifCfg?.key && process.env.GIPHY_KEY) gifCfg = { provider: 'giphy', key: process.env.GIPHY_KEY };
const gifHosts = new Set(gifCfg?.hosts || []);
const gifCache = new Map();
const gifReady = () => !!gifCfg?.key;
const gifSaveCfg = () => { try { fs.writeFileSync(GIF_FILE, JSON.stringify({ ...gifCfg, hosts: [...gifHosts].slice(0, 40) })); } catch {} };
function gifNorm(provider, j) {
  const out = [];
  if (provider === 'giphy') {
    for (const g of j?.data || []) {
      const im = g.images || {}, full = im.downsized_medium || im.original || im.downsized, prev = im.fixed_width || im.fixed_width_downsampled || full;
      if (!full?.url) continue;
      out.push({ id: 'g' + g.id, url: full.url, prev: prev.webp || prev.url, w: +full.width || 0, h: +full.height || 0, title: String(g.title || '').slice(0, 80) });
    }
    return { items: out, next: (j?.pagination?.offset || 0) + (j?.pagination?.count || 0) < (j?.pagination?.total_count || 0) };
  }
  const list = Array.isArray(j?.data?.data) ? j.data.data : Array.isArray(j?.data) ? j.data : [];
  for (const g of list) {
    const f = g.file || g.files; if (!f || g.type === 'ad') continue;
    const pick = (...ks) => { for (const k of ks) { const [a, b] = k.split('.'); if (f[a]?.[b]?.url) return f[a][b]; } return null; };
    const full = pick('md.gif', 'hd.gif', 'sm.gif'), prev = pick('sm.webp', 'sm.gif', 'xs.webp', 'xs.gif', 'md.webp') || full;
    if (!full) continue;
    out.push({ id: 'k' + (g.slug || g.id), url: full.url, prev: prev.url, w: +full.width || 0, h: +full.height || 0, title: String(g.title || '').slice(0, 80) });
  }
  return { items: out, next: !!(j?.data?.has_next ?? list.length >= 24) };
}
async function gifFetch(q, page = 1, who = '') {
  if (!gifReady()) return { error: 'GIF henüz açılmadı' };
  q = String(q || '').trim().slice(0, 60); page = Math.min(Math.max(+page || 1, 1), 10);
  const key = gifCfg.provider + '|' + q.toLocaleLowerCase('tr') + '|' + page;
  const hit = gifCache.get(key); if (hit && Date.now() - hit.at < (q ? 15 : 5) * 60e3) return hit.v;
  let url;
  if (gifCfg.provider === 'giphy') {
    const u = new URL('https://api.giphy.com/v1/gifs/' + (q ? 'search' : 'trending'));
    u.search = new URLSearchParams({ api_key: gifCfg.key, limit: '24', offset: String((page - 1) * 24), rating: 'pg-13', lang: 'tr', bundle: 'messaging_non_clips', ...(q ? { q } : {}) }); url = u;
  } else {
    const u = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(gifCfg.key)}/gifs/${q ? 'search' : 'trending'}`);
    u.search = new URLSearchParams({ per_page: '24', page: String(page), locale: 'tr', content_filter: 'medium', customer_id: crypto.createHash('sha256').update('kanka:' + who).digest('hex').slice(0, 24), ...(q ? { q } : {}) }); url = u;
  }
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
    if (r.status === 401 || r.status === 403) return { error: 'GIF anahtarı geçersiz', bad: true };
    if (!r.ok) return { error: 'GIF servisi şu an cevap vermiyor' };
    const v = gifNorm(gifCfg.provider, await r.json());
    let grew = false; for (const it of v.items) for (const x of [it.url, it.prev]) { try { const h = new URL(x).hostname; if (!gifHosts.has(h)) { gifHosts.add(h); grew = true; } } catch {} }
    if (grew) gifSaveCfg();
    gifCache.set(key, { at: Date.now(), v }); if (gifCache.size > 300) gifCache.delete(gifCache.keys().next().value);
    return v;
  } catch { return { error: 'GIF servisine ulaşılamadı' }; }
}
const GIF_FAV_MAX = 100;
const gifOk = x => { try { const u = new URL(String(x || '')); return u.protocol === 'https:' && gifHosts.has(u.hostname) && x.length < 500; } catch { return false; } };

let mailCfg = null; try { mailCfg = JSON.parse(fs.readFileSync(MAIL_FILE, 'utf8')); } catch {}
if (!mailCfg && process.env.SMTP_USER) mailCfg = { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, host: process.env.SMTP_HOST || '', url: process.env.PUBLIC_URL || '' };
let mailer = null;
function getMailer() {
  if (!mailCfg?.user || !mailCfg?.pass) return null;
  if (mailer) return mailer;
  try {
    const nm = require('nodemailer');
    const tmo = { connectionTimeout: 15e3, greetingTimeout: 10e3, socketTimeout: 25e3 }; // takılırsa dakikalarca beklemesin, hatayı hemen görelim
    mailer = nm.createTransport(mailCfg.host ? { host: mailCfg.host, port: +mailCfg.port || 465, secure: (+mailCfg.port || 465) === 465, auth: { user: mailCfg.user, pass: mailCfg.pass }, ...tmo }
      : { service: 'gmail', auth: { user: mailCfg.user, pass: mailCfg.pass }, ...tmo });
  } catch (e) { console.error('E-posta modülü yüklenemedi:', e.message); return null; }
  return mailer;
}
// Linkler istekteki adrese göre değil, yönetimin kaydettiği adrese göre kurulur (link zehirlemesine karşı)
const baseUrl = () => ((mailCfg?.url && !/sslip\.io|\/\/\d+\.\d+\.\d+\.\d+/.test(mailCfg.url) ? mailCfg.url : '') || process.env.PUBLIC_URL || 'https://kankahq.com').replace(/\/+$/, '');
// E-posta şablonu (Discord tarzı): logo, büyük kapak görseli, beyaz kart, tek buton. Açık tema: koyu modda arka planlar
// silinse de yazılar okunur. Görseller siteden yüklenir (public/mail/*.jpg), eke konmaz. hero: MAIL_HEROES anahtarı ya da null.
const MAIL_HEROES = { genel: 'Uygulama ekranları', arena: 'Kanka Arena oyunları', davet: 'Davet bileti', guvenlik: 'Hesap güvenliği' };
const MF = 'font-family:Segoe UI,Arial,Helvetica,sans-serif';
// Panelden yüklenen kapaklar: db.mailHeroes = [{ id, name, file, by, at }], anahtarı 'u:<id>', dosya uploads/ içinde
const mailHeroList = () => ({ ...MAIL_HEROES, ...Object.fromEntries((db.mailHeroes || []).map(h => ['u:' + h.id, h.name])) });
const mailHeroUrl = (hero, base = baseUrl()) => { if (MAIL_HEROES[hero]) return `${base}/mail/${hero}.jpg?v=1`; const h = String(hero || '').startsWith('u:') && (db.mailHeroes || []).find(x => 'u:' + x.id === hero); return h ? `${base}/uploads/${h.file}` : ''; };
const mailHtml = (title, body, btn, url, hero = 'genel', foot = 'Bu e-postayı Kanka Chat gönderdi. Sen istemediysen görmezden gelebilirsin.') => {
  const base = baseUrl(), img = mailHeroUrl(hero, base);
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head>
<body style="margin:0;padding:0;background-color:#f1f1f3">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f1f1f3" style="background-color:#f1f1f3"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="560" cellspacing="0" cellpadding="0" style="width:100%;max-width:560px">
<tr><td style="padding:0 6px 18px"><a href="${base}" style="text-decoration:none"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td><img src="${base}/icon-192.png" width="36" height="36" alt="" style="display:block;border-radius:10px"></td><td style="padding-left:11px;${MF};font-size:19px;font-weight:800;color:#111114">Kanka Chat</td></tr></table></a></td></tr>
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;border:1px solid #e4e4e8;border-radius:22px;overflow:hidden">
${img ? `<img src="${img}" width="560" alt="${escH(mailHeroList()[hero] || 'Kanka Chat')}" style="display:block;width:100%;height:auto;border-radius:22px 22px 0 0">` : ''}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="padding:30px 32px 6px">
<h1 style="margin:0;${MF};font-size:25px;font-weight:800;line-height:1.25;color:#111114">${title}</h1>
<div style="margin-top:14px;${MF};font-size:15.5px;line-height:1.65;color:#3f3f46">${body}</div></td></tr>
${btn ? `<tr><td style="padding:24px 32px 6px"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td bgcolor="#d4ff00" style="background-color:#d4ff00;border-radius:12px"><a href="${url}" style="display:inline-block;padding:14px 26px;${MF};font-size:15.5px;font-weight:800;color:#111114;text-decoration:none">${btn}</a></td></tr></table></td></tr>` : ''}
<tr><td style="padding:26px 32px 30px"></td></tr></table></td></tr>
<tr><td align="center" style="padding:18px 16px 0;${MF};font-size:12px;line-height:1.6;color:#8a8a94">${foot}</td></tr>
<tr><td align="center" style="padding:8px 16px 0;${MF};font-size:12px;color:#a1a1aa"><a href="${base}" style="color:#71717a;text-decoration:none">kankahq.com</a></td></tr>
</table></td></tr></table></body></html>`;
};
// E-posta sağlığı: son başarı/hata yönetim panelinde görünür, bozulunca yöneticilere haber gider
const mailHealth = { lastOk: 0, lastErr: '', lastErrAt: 0, warned: 0 };
const maskMail = e => String(e || '').replace(/^(.{2}).*(@.*)$/, '$1•••$2');
function mailLog(to, kind, ok, err) { db.mailLog ||= []; db.mailLog.push({ at: Date.now(), to: maskMail(to), kind, ok, err: err ? String(err).slice(0, 160) : undefined }); if (db.mailLog.length > 60) db.mailLog.splice(0, db.mailLog.length - 60); }
const mailDown = () => mailHealth.lastErrAt > mailHealth.lastOk && Date.now() - mailHealth.lastErrAt < 20 * 60e3;
async function sendMail(to, subject, html, attachments, kind = 'diğer') {
  const t = getMailer(); if (!t) return false;
  try { await t.sendMail({ from: `"Kanka Chat" <${mailCfg.from || mailCfg.user}>`, replyTo: mailCfg.from || mailCfg.user, to, subject, html, ...(attachments ? { attachments } : {}) }); mailHealth.lastOk = Date.now(); mailLog(to, kind, true); save(); return true; }
  catch (e) {
    console.error('E-posta gönderilemedi:', e.message); mailHealth.lastErr = e.message; mailHealth.lastErrAt = Date.now(); mailLog(to, kind, false, e.message); save();
    if (/535|BadCredentials|Invalid login|Username and Password not accepted/i.test(e.message) && mailCfg) { mailCfg.ok = false; try { fs.writeFileSync(MAIL_FILE, JSON.stringify(mailCfg)); } catch {} }
    if (Date.now() - mailHealth.warned > 30 * 60e3) { mailHealth.warned = Date.now(); secLog('eposta-hatasi', 'sistem', e.message.slice(0, 120)); for (const n of siteAdmins()) io.to('user:' + n).emit('toast', '⚠️ E-posta gönderilemiyor (şifre sıfırlama çalışmıyor). Yönetim → E-posta\'ya bak.'); }
    return false;
  }
}

// ---- Toplu duyuru e-postası (yönetim paneli > E-posta) ----
// Gmail günde ~500 e-posta izin veriyor ve hızlı toplu gönderimi spam sayıp hesabı kilitleyebiliyor (o zaman şifre sıfırlama da durur).
// Bu yüzden: tek tek, aralıklı, günde en fazla BULK_DAY tane. Kalan ertesi gün kendiliğinden devam eder; kuyruk data.json'da, yeniden başlatmada kaldığı yerden sürer.
const BULK_DAY = 400, BULK_GAP = +process.env.BULK_GAP_MS || 15e3;
const bulkAud = { all: 'Herkes', active: 'Son 30 günde girenler', sleep: '30 günden uzun süredir girmeyenler' };
const bulkOk = u => !!u && !u.bot && u.name !== BOT_NAME && u.name !== 'Claude' && EMAIL_RE.test(u.email || '') && !u.mailOff && !isBanned(u) && !u15Closed(u);
const bulkPick = aud => Object.values(db.users).filter(u => bulkOk(u) && (aud === 'active' ? (u.seen || 0) > Date.now() - 30 * 864e5 : aud === 'sleep' ? (u.seen || 0) <= Date.now() - 30 * 864e5 : true)).map(u => u.name);
const mailTokOf = u => (u.mailTok ||= crypto.randomBytes(16).toString('hex'));
// Yönetimin yazdığı düz metin: HTML kaçırılır, **kalın** ve satır sonları desteklenir, {ad} kişinin kullanıcı adı olur
const bulkText = (t, name) => escH(String(t || '')).replace(/\{ad\}/g, escH(name)).replace(/\*\*(.+?)\*\*/g, '<b style="color:#111114">$1</b>').replace(/\r?\n/g, '<br>');
function bulkHtml(j, u) {
  const off = `${baseUrl()}/eposta-iptal?u=${encodeURIComponent(u.name)}&t=${mailTokOf(u)}`;
  // Alttaki standart not yerine: neden aldığı ve duyurulardan çıkma linki
  return mailHtml(bulkText(j.title, u.name), bulkText(j.body, u.name), j.btn || null, j.url || null, j.hero === undefined ? 'genel' : j.hero,
    `Bu e-postayı Kanka Chat hesabın (<b>${escH(u.name)}</b>) olduğu için aldın. Duyuru e-postaları almak istemiyorsan <a href="${off}" style="color:#52525b">buradan çıkabilirsin</a>.`);
}
let bulkBusy = false;
async function bulkTick() {
  const j = db.bulkMail; if (!j || j.done || j.paused || bulkBusy || !getMailer() || mailDown()) return;
  const d = ymd(); if (j.day?.d !== d) j.day = { d, n: 0 };
  if (j.day.n >= BULK_DAY) return; // bugünlük sınır doldu, yarın devam
  const name = j.queue.shift();
  if (!name) { j.done = Date.now(); save(); for (const n of onlineNames()) if (siteAdmin(n)) io.to('user:' + n).emit('toast', `📧 Toplu e-posta bitti: ${j.sent} gönderildi${j.fail ? `, ${j.fail} hata` : ''}`); return; }
  const u = db.users[name];
  if (!bulkOk(u)) { j.skip++; return save(); } // bu arada çıktıysa ya da hesap kapandıysa atla
  bulkBusy = true;
  try { const ok = await sendMail(u.email, j.subject, bulkHtml(j, u), null, 'duyuru'); if (ok) { j.sent++; j.day.n++; } else { j.fail++; j.failed.push(name); if (j.failed.length > 200) j.failed.shift(); } }
  finally { bulkBusy = false; save(); }
}
setInterval(() => { bulkTick().catch(e => console.error('Toplu e-posta:', e.message)); }, BULK_GAP);
const bulkView = () => { const j = db.bulkMail; return j ? { id: j.id, subject: j.subject, aud: j.aud, by: j.by, at: j.at, total: j.total, sent: j.sent, fail: j.fail, skip: j.skip, left: j.queue.length, today: j.day?.d === ymd() ? j.day.n : 0, done: j.done || null, paused: !!j.paused } : null; };
const findUserBy = who => { who = clean(who, 190).toLowerCase(); return who && (Object.values(db.users).find(u => !u.bot && u.name.toLowerCase() === who || (u.email && u.email === who)) || Object.values(db.users).find(u => (u.oldNames || []).some(o => o.n.toLowerCase() === who && Date.now() - o.at < NAME_HOLD))); }; // eski adla da giriş (ayrılma süresi içinde)
// ---------- Kullanıcı adı değiştirme ----------
const NAME_HOLD = 14 * 864e5, NAME_COOLDOWN = 7 * 864e5;
const RESERVED_NAMES = ['kanka', 'kanka bot', 'kankabot', 'claude', 'admin', 'yonetim', 'yönetim', 'destek', 'sistem'];
// Ad kullanılabilir mi? (başkasının adı, ayrılmış bir eski ad ya da sistem adı olamaz)
// Silinen hesapların adları bir daha alınamaz (özet olarak saklanır): eski adın sahibinin yetkileri, izinleri, çöp kutusundaki sunucuları yeni gelene geçmesin
const goneKey = n => crypto.createHash('sha256').update('kgone|' + String(n).toLowerCase()).digest('hex').slice(0, 32);
const nameGone = n => !!db.goneNames?.[goneKey(n)];
function nameTaken(name, self) {
  const k = name.toLowerCase();
  if (RESERVED_NAMES.includes(k) || isCoOwner(k) || nameGone(k)) return true;
  return Object.values(db.users).some(u => u.name !== self && (u.name.toLowerCase() === k || (u.oldNames || []).some(o => o.n.toLowerCase() === k && Date.now() - o.at < NAME_HOLD)));
}
// Ad, verinin her yerinde değişir: üyelikler, roller, mesaj yazarları, arkadaşlar, DM odaları (dm:a|b), oturumlar…
// Mesaj metinleri, başlıklar gibi serbest yazılara dokunulmaz.
const NAME_FIELDS = new Set(['author', 'by', 'owner', 'target', 'addedBy', 'from', 'to', 'with', 'n', 'x', 'o', 'usedBy', 'invitedBy', 'claimedBy', 'host', 'winner', 'user', 'who', 'mod', 'actor']);
const NAME_SKIP = new Set(['text', 'title', 'bio', 'status', 'note', 'reason', 'question', 'desc', 'description', 'topic', 'hash', 'salt', 'email', 'enc', 'fc', 'url', 'emojis', 'emojiMeta', 'push', 'wrapped', 'pub', 'preview', 'cid', 'oldNames', 'secLog', 'backupLog', 'waitlist']);
function renameUser(old, nw) {
  const u = db.users[old]; if (!u || db.users[nw]) return false;
  const fixDm = v => { const m = /^(call:)?dm:(.+)$/.exec(v); if (!m) return v; const p = m[2].split('|'); return p.includes(old) ? (m[1] || '') + dmId(...p.map(x => x === old ? nw : x)) : v; };
  for (const [k, c] of Object.entries(db.e2e || {})) if (k.startsWith('dm:') && dmPeers(k).includes(old)) c.cid ||= k; // şifreleme, sohbetin ilk kimliğine bağlı kalır
  delete db.users[old]; db.users[nw] = u; u.name = nw;
  const seen = new Set();
  const walk = x => {
    if (!x || typeof x !== 'object' || seen.has(x)) return; seen.add(x);
    if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) { const v = x[i]; if (v === old) x[i] = nw; else if (typeof v === 'string') { if (v.includes('dm:')) x[i] = fixDm(v); } else walk(v); } return; }
    for (const k of Object.keys(x)) {
      if (NAME_SKIP.has(k)) continue;
      const v = x[k];
      if (v === old && NAME_FIELDS.has(k)) x[k] = nw;
      else if (typeof v === 'string') { if (/^(call:)?dm:/.test(v)) x[k] = fixDm(v); }
      else walk(v);
      const nk = k === old ? nw : k === 'u:' + old ? 'u:' + nw : k === 'user:' + old ? 'user:' + nw : /^(call:)?dm:/.test(k) ? fixDm(k) : k;
      if (nk !== k) { if (!Object.hasOwn(x, nk)) x[nk] = x[k]; delete x[k]; }
    }
  };
  for (const [k, v] of Object.entries(db)) if (k !== 'sessions' && k !== 'sessAt') walk(v);
  for (const [h, n] of Object.entries(db.sessions)) if (n === old) db.sessions[h] = nw;
  for (const r of Object.values(db.resets || {})) if (r.name === old) r.name = nw;
  for (const w of db.waitlist || []) if (w.name === old) w.name = nw;
  (u.oldNames ||= []).push({ n: old, at: Date.now() }); if (u.oldNames.length > 10) u.oldNames.shift();
  u.renamedAt = Date.now();
  save();
  // açık olan her yerde yeni adla yeniden bağlansın
  io.to('user:' + old).emit('renamed', { from: old, to: nw });
  setTimeout(() => io.in('user:' + old).disconnectSockets(true), 1500);
  pushUsers(); pushPresence();
  for (const sv of db.servers) if (sv.members.includes(nw)) pushServers(sv.members);
  const peers = new Set(); for (const k of Object.keys(db.messages)) if (k.startsWith('dm:') && dmPeers(k).includes(nw)) dmPeers(k).forEach(n => peers.add(n));
  for (const g of Object.values(db.groups || {})) if (g.members.includes(nw)) g.members.forEach(n => peers.add(n));
  for (const n of peers) if (n !== nw) { io.to('user:' + n).emit('dms', dmsFor(n)); io.to('user:' + n).emit('social', social(n)); io.to('user:' + n).emit('userRenamed', { from: old, to: nw }); }
  return true;
}
// ---------- Yaş kontrolü (kayıtta doğum tarihi zorunlu, 15 yaş altı hesap açamaz) ----------
// 5651 sayılı Kanun ve 1 Kasım 2026'da yürürlüğe giren yönetmelik: sosyal ağlar 15 yaş altına hizmet veremez (veli izni de yetmez),
// 15-17 yaş: gizli hesap, sadece arkadaşlardan mesaj, canlı yayın yok, öneri yok.
const MIN_AGE = 15;
// Kural değişmeden önce açılmış 15 yaş altı hesaplar: yönetmeliğin geçiş süresi (31 Mart 2027) sonuna kadar açık, sonra kilitlenir.
// Veriler silinmez; 15 yaşına girdiği gün hesap kendiliğinden açılır.
const U15_END = Date.parse('2027-03-31T23:59:59+03:00');
const under15 = u => { const a = ageOf(u?.dob); return a !== null && a < MIN_AGE; };
const u15Closed = u => !!u && !u.bot && under15(u) && Date.now() > U15_END;
const u15OpenDate = u => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(u?.dob || ''); return m ? `${m[3]}.${m[2]}.${+m[1] + MIN_AGE}` : null; };
const needAge = u => !!u && (!u.dob || !!u.ageLock || u15Closed(u));
// 18 yaş altı: kayıtta ve sonradan bir kez "velimin bilgisi ve izniyle kullanıyorum" onayı alınır, tarihiyle saklanır
const isMinor = u => { const a = ageOf(u?.dob); return a !== null && a < 18; };
const needVeli = u => isMinor(u) && !u.guardian;
const areFriends = (a, b) => !!db.users[a]?.friends?.includes(b) && !!db.users[b]?.friends?.includes(a);
// 18 yaş altı biriyle özel sohbet (DM, grup, arama) sadece karşılıklı arkadaşlar arasında olur
function minorGate(a, b) {
  if (a === b || a === BOT_NAME || b === BOT_NAME) return null;
  const A = db.users[a], B = db.users[b]; if (!A || !B || A.bot || B.bot) return null;
  if (!(isMinor(A) || isMinor(B)) || areFriends(a, b)) return null;
  return isMinor(B) ? `${b} 18 yaşından küçük; sadece arkadaşlarından mesaj alabiliyor. Önce arkadaşlık isteği gönder.` : '18 yaşından küçükler sadece arkadaşlarıyla özel mesajlaşabilir. Önce arkadaş olun.';
}
// ----- Gizlilik: kimler mesaj / arkadaşlık isteği atabilir, gruba ekleyebilir, arayabilir -----
// dm: herkes | ortak (ortak özel sunucu) | arkadas · istek: arkadaş olmayanların mesajı "Mesaj istekleri"ne düşsün
// bulanik: isteklerdeki resimler bulanık · fr*: arkadaşlık isteği (herkes / arkadaşlarımın arkadaşları / ortak sunucudakiler)
// grup: herkes | arkadas · arama: herkes (yazıştığım herkes) | arkadas
const PRIV_DEF = { dm: 'herkes', istek: true, bulanik: true, frHerkes: true, frArk: true, frOrtak: true, grup: 'herkes', arama: 'herkes', youtube: true }; // youtube: false = Birlikte dinle/izle YouTube oynatıcısı hiç yüklenmez
const privCfgOf = u => ({ ...PRIV_DEF, ...(u?.privCfg || {}) });
// Herkese açık sunucular (Kanka HQ gibi) herkesi üye saydığı için "ortak" sayılmaz
const ortakSunucu = (a, b) => db.servers.some(s => !s.public && s.members.includes(a) && s.members.includes(b) && !s.bans?.[a] && !s.bans?.[b]);
const ortakArk = (a, b) => { const fa = new Set(db.users[a]?.friends || []); return (db.users[b]?.friends || []).some(x => fa.has(x) && areFriends(a, x) && areFriends(b, x)); };
const reqSince = () => (db.dmReqSince ||= Date.now()); // bu özellikten önce başlamış sohbetler istek sayılmaz
// r için bu özel sohbet bir mesaj isteği mi (karşı taraf arkadaş değil, r kabul etmedi, r hiç yazmadı)
function dmReqFor(r, chId) {
  if (!chId?.startsWith('dm:')) return false;
  const p = dmPeers(chId); if (p.length !== 2 || p[0] === p[1]) return false;
  const o = p.find(n => n !== r), R = db.users[r], O = db.users[o];
  if (!R || !O || R.bot || O.bot || o === BOT_NAME) return false;
  if (areFriends(r, o) || R.dmKabul?.includes(o) || privCfgOf(R).istek === false) return false;
  const l = msgRaw[chId]; if (!l?.length) return false;
  if ((l[0].time || 0) < reqSince()) return false;
  for (const m of l) if (m.author === r) return false;
  return true;
}
const REQ_MAX = 3;
// Özel mesaj gönderilebilir mi (arkadaş değilse alıcının ayarı, kabul edilmemiş istekte en fazla 3 mesaj, yeni hesaplara günlük sınır)
function dmGate(me, chId, count = true) {
  if (!chId?.startsWith('dm:')) return null;
  const o = dmPeers(chId).find(n => n !== me), U0 = db.users[me], O = o && db.users[o];
  if (!O || !U0 || O.bot || U0.bot || o === BOT_NAME || areFriends(me, o) || O.dmKabul?.includes(me)) return null;
  const l = msgRaw[chId] || [];
  if (l.length && (l[0].time || 0) < reqSince()) return null;
  let mine = 0; for (const m of l) { if (m.author === o) return null; if (m.author === me) mine++; }
  const c = privCfgOf(O);
  if (c.dm === 'arkadas') return `${o} sadece arkadaşlarından mesaj alıyor. Önce arkadaşlık isteği gönder.`;
  if (c.dm === 'ortak' && !ortakSunucu(me, o)) return `${o} sadece arkadaşlarından ve ortak sunucusu olanlardan mesaj alıyor.`;
  if (c.istek === false) return null;
  if (mine >= REQ_MAX) return `Mesaj isteğin henüz kabul edilmedi. Kabul edilene kadar en fazla ${REQ_MAX} mesaj atabilirsin.`;
  if (!mine && count) {
    const yeni = Date.now() - (U0.createdAt || 0) < 864e5;
    if (yeni && limited('dmreq1|' + me, 5, 864e5)) return 'Yeni hesaplar ilk gün en fazla 5 kişiye mesaj isteği gönderebilir. Arkadaşlık isteği göndermeyi dene.';
    if (limited('dmreq|' + me, 40, 864e5)) return 'Bugün çok fazla mesaj isteği gönderdin, yarın tekrar dene.';
  }
  return null;
}
// Arkadaşlık isteği alınabilir mi
function frGate(me, n) {
  const c = privCfgOf(db.users[n]);
  if (c.frHerkes || (c.frArk && ortakArk(me, n)) || (c.frOrtak && ortakSunucu(me, n))) return null;
  return `${n} arkadaşlık isteklerini kapattı` + (c.frArk || c.frOrtak ? ` (sadece ${[c.frArk && 'ortak arkadaşı', c.frOrtak && 'ortak sunucusu'].filter(Boolean).join(' ya da ')} olanlardan alıyor)` : '');
}
const chatMinorBlock = (me, chId) => { for (const n of chatMembers(chId)) { const e = minorGate(me, n); if (e) return e; } return null; };
const AGE_FREE = new Set(['disconnect', 'auth', 'login', 'logout', 'setDob', 'vis', 'register', 'resetPw', 'forgot', 'checkReset', 'betaInfo', 'checkCode', 'waitlist']);
function ageOf(dob) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dob || '')); if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]], dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || y < 1900) return null;
  const now = new Date(Date.now() + 3 * 3600e3), ny = now.getUTCFullYear(), nm = now.getUTCMonth() + 1, nd = now.getUTCDate();
  const age = ny - y - (nm < mo || (nm === mo && nd < d) ? 1 : 0);
  return age >= 0 && age < 130 ? age : null;
}
// 18+ kuralı döneminde kilitlenen hesaplar 13+ kuralında doğum tarihini yeniden girebilsin
if (!db.ageRuleV2) { for (const u of Object.values(db.users)) if (u?.ageLock) delete u.ageLock; db.ageRuleV2 = 1; save(); }
// ---- Hesap güvenliği: zayıf şifre, yeni cihaz uyarısı, "bu ben değilim" ve e-posta geri alma linkleri ----
const PW_COMMON = new Set(('123456 1234567 12345678 123456789 1234567890 111111 11111111 000000 00000000 123123 123321 654321 666666 121212 112233 ' +
  '987654321 147258369 159753 123qwe qwerty qwerty123 qwertyuiop asdasd asdasd123 asdfgh asdf1234 zxcvbnm password password1 passw0rd ' +
  'iloveyou abc123 abcd1234 aa123456 a123456 1q2w3e4r 1q2w3e 1qaz2wsx sifre sifre123 sifre1234 şifre şifre123 parola parola123 ' +
  'galatasaray fenerbahce fenerbahçe besiktas beşiktaş trabzonspor cimbom1905 gs1905 fb1907 bjk1903 ts1967 istanbul ankara izmir turkiye türkiye ' +
  'kanka kanka123 kankachat kanka1234 discord discord123 minecraft valorant fortnite roblox pubg123 gamer123 ' +
  'selam123 merhaba merhaba123 askim askim123 aşkım seniseviyorum allah123 bismillah mustafa mehmet ahmet ayse fatma ' +
  'qweasd qweasdzxc 1234qwer q1w2e3r4 letmein welcome admin admin123 root toor dragon monkey football baseball superman batman').split(' '));
function pwWeak(pw, name) {
  pw = String(pw ?? '');
  if (pw.length < 8) return 'Şifre en az 8 karakter olmalı.';
  if (pw.length > 200) return 'Şifre çok uzun.';
  const low = pw.toLocaleLowerCase('tr');
  if (PW_COMMON.has(low) || /^(.)\1+$/.test(pw) || /^(0123456789|1234567890|9876543210)/.test(pw)) return 'Bu şifre çok yaygın, kolayca tahmin edilir. Başka bir şifre seç.';
  if (name && low.includes(String(name).toLocaleLowerCase('tr')) && String(name).length >= 3) return 'Şifren kullanıcı adını içermesin.';
  return null;
}
// Tek kullanımlık güvenlik linkleri (e-postayla gider): kilit = tüm oturumları kapat + şifre sıfırla, eposta = eski e-postayı geri al
db.secLinks ||= {};
function secLink(name, kind, extra = {}, days = 7) {
  const now = Date.now(); for (const [h, x] of Object.entries(db.secLinks)) if (x.exp < now) delete db.secLinks[h];
  const t = crypto.randomBytes(24).toString('hex'); db.secLinks[tokH(t)] = { name, kind, exp: now + days * 864e5, ...extra }; return t;
}
const escH = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const trTime = t => new Date(t).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'medium', timeStyle: 'short' });
function loginAlert(u, meta) {
  const when = trTime(Date.now()), where = `${meta.ua}${meta.ip ? ' · IP ' + meta.ip : ''}`;
  botDm(u.name, { title: '🔐 Yeni cihazdan giriş', tone: 'info', text: `hesabına yeni bir cihazdan giriş yapıldı.\n\n**Cihaz:** ${where}\n**Zaman:** ${when}\n\nbu sendin, her şey yolunda. **sen değilsen** hemen Ayarlar > Hesabım > Giriş yapılan cihazlar bölümünden o cihazı çıkar ve şifreni değiştir.${u.tfa?.on ? '' : ' iki adımlı doğrulamayı da açmanı öneririz.'}` });
  if (u.email && getMailer() && mailCfg?.ok !== false && !limited('girisMail|' + u.name, 6, 3600e3)) {
    const t = secLink(u.name, 'kilit');
    sendMail(u.email, 'Kanka hesabına yeni bir cihazdan giriş yapıldı', mailHtml('Yeni cihazdan giriş', `Selam <b>${u.name}</b>, hesabına yeni bir cihazdan giriş yapıldı.<br><br><b>Cihaz:</b> ${escH(where)}<br><b>Zaman:</b> ${when}<br><br>Bu sendin, bir şey yapmana gerek yok.<br><br><b>Sen değilsen</b> aşağıdaki butona bas: hesabındaki tüm oturumları hemen kapatırız ve yeni şifre belirlemen için seni sıfırlama sayfasına götürürüz. Link 7 gün geçerli.`, 'Bu ben değilim, hesabımı kilitle', `${baseUrl()}/guvenlik/kilit?t=${t}`, 'guvenlik'), null, 'güvenlik').catch(() => {});
  }
}

function resetToken(name, hours) {
  for (const [t, r] of Object.entries(db.resets)) if (r.exp < Date.now()) delete db.resets[t];
  const mine = Object.entries(db.resets).filter(([, r]) => r.name === name).sort((a, b) => a[1].exp - b[1].exp);
  while (mine.length >= 3) delete db.resets[mine.shift()[0]]; // en fazla 3 geçerli link: son gelen e-postalardan hangisine basılırsa çalışsın
  const t = crypto.randomBytes(24).toString('hex'); db.resets[tokH(t)] = { name, exp: Date.now() + hours * 3600e3 }; save();
  return t;
}
async function sendInviteMail(email, code) {
  return sendMail(email, 'Kanka Chat davetin geldi 🎉', mailHtml('Sıra sende kanka!', `Bekleme listesinden çıktın. Davet kodun: <b style="font-size:18px;color:#111114;letter-spacing:1px">${code}</b><br><br>Aşağıdaki butona basınca kod otomatik yazılır.`, 'Hesabımı oluştur', `${baseUrl()}/kod/${code}`, 'davet'));
}

// ---------- Şikayetler ----------
const REPORT_REASONS = { spam: 'Spam ya da reklam', taciz: 'Taciz veya zorbalık', nefret: 'Nefret söylemi', cinsel: 'Cinsel içerik', siddet: 'Şiddet ya da tehdit', dolandir: 'Dolandırıcılık', cocuk: 'Çocuk güvenliği', taklit: 'Başkasını taklit', telif: 'Telif hakkı ihlali', diger: 'Diğer' };
const siteAdmins = () => { const s1 = srvById('s1')?.owner; return [...new Set([s1, ...coOwnerNames(), ...Object.keys(db.staff || {}).filter(n => db.staff[n]?.rank === 'owner'), ...(db.siteAdmins || [])].filter(Boolean))]; };
const srvOf = id => id && srvById(id);
const reportVisible = (r, n) => canStaff(n, 'reports') || (!!r.serverId && !!srvOf(r.serverId) && isMod(srvOf(r.serverId), n));
function reportCounts(n) {
  const open = db.reports.filter(r => r.status === 'open');
  const out = { site: canStaff(n, 'reports') ? open.length : 0, servers: {} };
  for (const r of open) if (r.serverId && srvOf(r.serverId) && isMod(srvOf(r.serverId), n)) out.servers[r.serverId] = (out.servers[r.serverId] || 0) + 1;
  return out;
}
function pushReports(r) {
  const who = new Set(staffList());
  const s = srvOf(r.serverId); if (s) for (const n of s.members.concat(s.owner || [])) if (isMod(s, n)) who.add(n);
  for (const n of who) io.to('user:' + n).emit('reportCounts', reportCounts(n));
  return who;
}
const reportView = (r, n) => ({ ...r, by: siteAdmin(n) ? r.by : null, reasonText: REPORT_REASONS[r.reason] || r.reason, serverName: srvOf(r.serverId)?.name || null, targetGone: !db.users[r.target], targetBanned: !!db.users[r.target]?.siteBan,
  msgAlive: r.msg ? !!findMsg(r.chId, r.msg.id) : null, priors: db.reports.filter(x => x.target === r.target && x.id !== r.id).length });
function siteBanUser(name, by, reason, until) {
  const u = db.users[name]; if (!u) return false;
  u.siteBan = { by, at: Date.now(), reason: clean(reason, 160), ...(until ? { until } : {}), devs: [...(u.idSeen?.d || []), ...(u.idSeen?.n || [])].map(x => x.h), ips: (u.idSeen?.i || []).map(x => x.h) };
  staffLog(by, until ? 'Askıya aldı' : 'Hesabı kapattı', name, (until ? (h => h < 24 ? `${h} saat · ` : `${Math.round(h / 24)} gün · `)(Math.round((until - Date.now()) / 3600e3)) : '') + clean(reason, 160));
  sessDelUser(name); setTimeout(() => io.in('user:' + name).disconnectSockets(true), 300); // açık bağlantılar da kapansın
  for (const s of db.servers) voiceKick(s.channels.map(c => c.id), name, 'Hesabın kapatıldı');
  io.to('user:' + name).emit('siteBanned', u.siteBan.reason);
  setTimeout(() => io.in('user:' + name).disconnectSockets(true), 300);
  save(); return true;
}
function siteWarnUser(name, by, reason) {
  const u = db.users[name]; if (!u) return null;
  const w = { id: id(), at: Date.now(), by, reason: clean(reason, 300) || 'Kurallara uymayan davranış', seen: false };
  (u.siteWarns ||= []).push(w); if (u.siteWarns.length > 50) u.siteWarns.shift();
  staffLog(by, 'Uyardı', name, w.reason);
  io.to('user:' + name).emit('siteWarn', { id: w.id, at: w.at, reason: w.reason, count: u.siteWarns.length });
  save(); return w;
}
const banText = u => (u.siteBan?.until ? `Bu hesap ${new Date(u.siteBan.until).toLocaleString('tr-TR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' })} tarihine kadar askıya alındı.` : 'Bu hesap Kanka Chat kurallarını ihlal ettiği için kapatıldı.') + (u.siteBan?.reason ? ` Sebep: ${u.siteBan.reason}` : '') + ' Hata olduğunu düşünüyorsan kankahq1@gmail.com adresine yaz.';
// ---- Yan hesap engeli: askıya alınan/kapatılan kişinin cihazı ve bağlantısı ----
// Ham IP ya da cihaz kimliği saklanmaz; sunucuya özel anahtarla özetlenir (geri çevrilemez). Kişi başı son 8 cihaz/bağlantı.
const idH = x => x ? crypto.createHmac('sha256', (db.idKey ||= crypto.randomBytes(24).toString('hex'))).update(String(x)).digest('hex').slice(0, 20) : null;
const IP_BAN_MS = 864e5; // bağlantı (IP) eşleşmesi en çok 24 saat: mobil operatörde yüzlerce kişi aynı IP'yi paylaşır, masumlar uzun süre engellenmesin
function seenAdd(u, dH, iH, ek = {}) { // ek: f tarayıcı izi, n telefon donanım kimliği, s ağ (alt ağ) — hepsi geri çevrilemez özet
  const s = (u.idSeen ||= { d: [], i: [] }), now = Date.now();
  for (const [k, v] of [['d', dH], ['i', iH], ['f', ek.f], ['n', ek.n], ['s', ek.s]]) if (v) { s[k] = (s[k] || []).filter(x => x.h !== v && now - x.at < 90 * 864e5); s[k].unshift({ h: v, at: now }); s[k] = s[k].slice(0, 8); }
  if (idxCache.m) for (const [k, v] of [['d', dH], ['n', ek.n], ['f', ek.f]]) if (v) { const key = k + ':' + v; let st = idxCache.m.get(key); if (!st) idxCache.m.set(key, st = new Set()); st.add(u.name); }
}
// Bu cihaz/bağlantı askıdaki başka bir hesaba ait mi? (dev: cihaz eşleşmesi girişi de engeller, ip: sadece yeni kayıt)
function evasionOf(dH, iH, self, nH = null) { // nH: telefonun donanım kimliği (uygulamayı silip kurmak yasağı aşmaz)
  const now = Date.now();
  for (const u of usersWhere(x => x.siteBan && x.name !== self)) { // her girişte çalışıyor: sadece askıdakiler (ham koşulla) gezilir
    if (!isBanned(u)) continue;
    const b = u.siteBan, devs = [...(b.devs || (u.idSeen?.d || []).map(x => x.h)), ...(u.idSeen?.n || []).map(x => x.h)], ips = b.ips || (u.idSeen?.i || []).map(x => x.h);
    if ((dH && devs.includes(dH)) || (nH && devs.includes(nH))) return { u, by: 'dev' };
    if (iH && ips.includes(iH) && now - (b.at || 0) < IP_BAN_MS) return { u, by: 'ip' };
  }
  return null;
}
const evadeText = (u, by = 'dev') => by === 'ip' ? 'Bu bağlantıdan kısa süre önce Kanka\'dan uzaklaştırılan bir hesap kullanılmış. Yeni hesap açmak için biraz bekle ya da farklı bir bağlantı dene; hata olduğunu düşünüyorsan bize yaz.' : u.siteBan?.until ? `Bu cihazda ${new Date(u.siteBan.until).toLocaleString('tr-TR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' })} tarihine kadar askıya alınmış bir hesap var. Askı bitene kadar başka hesapla giriş yapılamaz.` : 'Bu cihazda Kanka Chat\'ten uzaklaştırılmış bir hesap var, başka hesapla giriş yapılamaz.';
// Gmail'de nokta ve +etiket aynı kutuya gider: aynı adresle ikinci hesap açılmasın
const mailKey = e => { const [a, d] = String(e || '').toLowerCase().split('@'); if (!d) return e; const dd = d === 'googlemail.com' ? 'gmail.com' : d; return (dd === 'gmail.com' ? a.split('+')[0].replace(/\./g, '') : a.split('+')[0]) + '@' + dd; };
// Aynı cihazı ya da bağlantıyı kullanmış diğer hesaplar (ekip görür)
function linkedOf(u) {
  // Ağ (IP) eşleşmesi tek başına zayıf: mobil operatör, okul, yurt yüzlerce kişiyi aynı IP'ye koyar. Yetkili ayırt edebilsin diye her eşleşmeye
  // ipuçları eklenir: ortak IP'yi kaç hesabın kullandığı (kalabalık = operatör/okul), aynı saatlerde mi bağlandıkları, aynı kişinin daveti, kayıt yakınlığı.
  const d = new Set([...(u.idSeen?.d || []), ...(u.idSeen?.n || [])].map(x => x.h)), iMap = new Map((u.idSeen?.i || []).map(x => [x.h, x.at])), out = [];
  const crowd = new Map(); for (const o of Object.values(db.users)) if (!o.bot) for (const x of o.idSeen?.i || []) if (iMap.has(x.h)) crowd.set(x.h, (crowd.get(x.h) || 0) + 1);
  for (const o of Object.values(db.users)) { if (o === u || o.bot) continue;
    const sd = [...(o.idSeen?.d || []), ...(o.idSeen?.n || [])].some(x => d.has(x.h)), ortak = (o.idSeen?.i || []).filter(x => iMap.has(x.h)); if (!sd && !ortak.length) continue;
    const kalabalik = ortak.length ? Math.min(...ortak.map(x => crowd.get(x.h) || 0)) : 0; // en az kalabalık ortak IP: küçükse güçlü işaret
    const yakin = ortak.some(x => Math.abs(x.at - iMap.get(x.h)) < 6 * 3600e3); // son görülmeleri 6 saat içinde
    const davet = !!(u.invitedBy && o.invitedBy === u.invitedBy) || o.invitedBy === u.name || u.invitedBy === o.name;
    const kayit = u.createdAt && o.createdAt ? Math.abs(u.createdAt - o.createdAt) < 864e5 : false;
    const puan = (sd ? 10 : 0) + (ortak.length && kalabalik <= 5 ? 3 : 0) + (yakin ? 2 : 0) + (davet ? 2 : 0) + (kayit ? 1 : 0);
    out.push({ name: o.name, cihaz: sd, ag: !!ortak.length, kalabalik, yakin, davet, kayit, davetEden: o.invitedBy || null, puan, askida: !!o.siteBan && isBanned(o) }); }
  return out.sort((a, b) => b.puan - a.puan).slice(0, 30);
}

setInterval(() => { // eski şikayetleri ve süresi dolan sıfırlama linklerini temizle (gizlilik politikasında yazan süreler)
  const lim = Date.now() - 730 * 864e5; db.reports = db.reports.filter(r => r.at > lim);
  for (const [t, r] of Object.entries(db.resets)) if (r.exp < Date.now()) delete db.resets[t];
}, 6 * 3600e3);

// ---------- Hesap silme (KVKK) ----------
// Bir adın sunucudaki tüm izin izleri: üyelik, roller, kişiye özel oda izinleri
function scrubName(s, name) {
  if (Array.isArray(s.members)) s.members = s.members.filter(n => n !== name);
  for (const f of ['roles', 'memberRoles', 'joinedAt', 'accepted', 'temp', 'pickDone', 'warns']) if (s[f]) delete s[f][name];
  for (const x of [...(s.channels || []), ...(s.categories || [])]) {
    if (x.perms) delete x.perms['u:' + name];
    if (x.allowUsers?.includes(name)) x.allowUsers = x.allowUsers.filter(n => n !== name);
  }
}
// Açılışta bir kez: bu düzeltmeden önce silinmiş hesapların kalan yetki izleri temizlenir (aynı adla kayıt olan onları devralmasın)
// Açılışta bir kez: içinde HTML/komut olan rol adları (8 Aralık 2026'da kapatılan açık: rol adı üye listesinde kaçışsız yazılıyordu). Yönetim › Güvenlik'te görünür.
setTimeout(() => { try {
  for (const sv of db.servers || []) for (const r of sv.customRoles || []) if (/[<>]|on\w+\s*=|javascript:/i.test(r.name || ''))
    secLog('supheli-rol-adi', sv.owner || '?', `${sv.name} (${sv.id}) · rol: ${String(r.name).slice(0, 60)}`);
} catch (e) { console.error('rol adı taraması', e); } }, 5000);
(function eskiIzler() {
  const yok = n => n && n !== BOT_NAME && !Object.hasOwn(db.users || {}, n); let say = 0;
  for (const n of Object.keys(db.staff || {})) if (yok(n)) { delete db.staff[n]; say++; }
  if (db.siteAdmins?.some(yok)) { say++; db.siteAdmins = db.siteAdmins.filter(n => !yok(n)); }
  if (db.trash?.some(t => yok(t.server.owner))) { say++; db.trash = db.trash.filter(t => !yok(t.server.owner)); } // sahibi silinmiş: çöpten başkası geri getiremesin
  for (const sv of [...(db.servers || []), ...(db.trash || []).map(t => t.server)]) {
    const adlar = new Set([...Object.keys(sv.memberRoles || {}), ...Object.keys(sv.roles || {}), ...[...(sv.channels || []), ...(sv.categories || [])].flatMap(x => [...Object.keys(x.perms || {}).filter(k => k.startsWith('u:')).map(k => k.slice(2)), ...(x.allowUsers || [])])]);
    for (const n of adlar) if (yok(n)) { scrubName(sv, n); say++; }
  }
  if (say) { console.log('Silinmiş hesaplardan kalan yetki izleri temizlendi:', say); save(); }
})();
function deleteUserData(name) {
  STAT.wipe(name); tasteCache.delete(name);
  (db.goneNames ||= {})[goneKey(name)] = Date.now();
  if (db.staff) delete db.staff[name]; if (db.siteAdmins) db.siteAdmins = db.siteAdmins.filter(n => n !== name);
  for (const [k, r] of Object.entries(db.resets || {})) if (r.name === name) delete db.resets[k];
  if (db.devApps) delete db.devApps[name]; if (db.sparkWait) delete db.sparkWait[name];
  db.trash = (db.trash || []).filter(t => { if (t.server.owner === name) { for (const c of t.server.channels || []) delete db.messages[c.id]; return false; } scrubName(t.server, name); return true; });
  for (const [fid, f] of Object.entries(db.files || {})) if (f.owner === name) { try { fs.unlinkSync(path.join(FILES, fid)); } catch {} delete db.files[fid]; }
  for (const s of [...db.servers]) {
    if (s.owner === name && !s.public) {
      const rank = n => roleOf(s, n) === 'admin' ? 0 : roleOf(s, n) === 'mod' ? 1 : 2;
      const heir = s.members.filter(n => n !== name && db.users[n] && n !== BOT_NAME && !isBotUser(n)).sort((a, b) => rank(a) - rank(b) || (s.joinedAt?.[a] || 0) - (s.joinedAt?.[b] || 0))[0];
      if (heir) { s.owner = heir; delete s.roles[heir]; audit(s, 'Kanka', 'Sahiplik devredildi (hesap silindi)', heir); io.to('user:' + heir).emit('toast', `${s.name} sunucusunun sahibi artık sensin`); }
      else { for (const c of s.channels) delete db.messages[c.id]; db.servers.splice(db.servers.indexOf(s), 1); continue; }
    }
    scrubName(s, name);
    voiceKick(s.channels.map(c => c.id), name, 'Hesap silindi');
  }
  for (const k of Object.keys(db.messages)) {
    if (k.startsWith('dm:') && dmPeers(k).includes(name)) { delete db.messages[k]; continue; }
    db.messages[k] = db.messages[k].filter(m => m.author !== name);
  }
  for (const g of Object.values(db.groups || {})) { g.members = g.members.filter(n => n !== name); if (g.owner === name) g.owner = g.members[0] || null; }
  for (const u of Object.values(db.users)) for (const f of ['friends', 'reqIn', 'reqOut', 'blocked']) if (Array.isArray(u[f])) u[f] = u[f].filter(n => n !== name);
  sessDelUser(name); setTimeout(() => io.in('user:' + name).disconnectSockets(true), 300);
  for (const [c, x] of Object.entries(db.codes)) if (x.by === name && !x.usedBy) delete db.codes[c];
  const em = db.users[name]?.email; if (em) db.waitlist = db.waitlist.filter(w => w.email !== em);
  for (const a of Object.values(db.apps || {})) if (a.owner === name) appRemove(a);
  for (const [t, r] of Object.entries(db.playSubs || {})) if (r.u === name) delete db.playSubs[t]; // Google Play aboneliğini kullanıcı Play'den iptal eder
  delete db.users[name];
  save();
}

// ---------- Sürüm takibi: sayfa değişince açık olan herkese "yenile" uyarısı ----------
const INDEX = path.join(__dirname, 'public', 'index.html');
let build = '';
// içerik özeti: güncelleyici her seferinde tüm dosyaları yeniden yazdığı için tarih değil içerik bakılır;
// böylece sadece uygulamanın kendisi değişince "yenile" uyarısı çıkar (karşılama sayfası vb. değişince çıkmaz)
const readBuild = () => { try { return crypto.createHash('sha1').update(fs.readFileSync(INDEX)).digest('hex').slice(0, 12); } catch { return ''; } };
build = readBuild();
// Görünüm (stil) ve kod ayrı özetlenir: sadece stil değiştiyse açık sayfalar yenilenmeden yeni görünümü alır
const sh = x => crypto.createHash('sha1').update(x).digest('hex').slice(0, 12);
// kjs: sayfanın yüklediği /_k/<özet>.js adı. Sayfa kendi kodunun adını bildiği için, bağlandığında sunucudaki sürümle
// doğrudan karşılaştırır (ilk gelen sürümü "benimki" saymaz: eski kodla açılan sayfa uyarısız kalmasın)
const kjsOf = t => { let best = null; for (const m of t.matchAll(/<script>([\s\S]*?)<\/script>/g)) if (!best || m[1].length > best[1].length) best = m; return best && best[1].length >= 1e5 ? sh(best[1]) : null; };
const readParts = () => { try { const t = fs.readFileSync(INDEX, 'utf8'), m = t.match(/<style[^>]*>([\s\S]*?)<\/style>/); return { b: sh(t), css: sh(m ? m[1] : ''), js: sh(m ? t.replace(m[0], '') : t), kjs: kjsOf(t), major: /<meta name="kanka-buyuk" content="([^"]+)"/.exec(t)?.[1] || null }; } catch { return null; } };
let buildParts = readParts();
// ---------- Uygulama paketi ----------
// index.html tek dosya olarak yazılmaya devam eder; sunulurken stil ve kod ayrı dosyalara bölünür:
// /_k/<özet>.css ve /_k/<özet>.js bir yıl önbellekte kalır (içerik değişince adı değişir), brotli/gzip ile sıkıştırılır.
// Böylece her açılışta 2 MB yerine birkaç KB'lık kabuk iner, tarayıcı kodu derlenmiş haliyle önbellekten çalıştırır.
const KB = { shell: null, files: new Map() };
const kbPack = (type, body) => { const raw = Buffer.from(body); return { type, raw, gz: zlib.gzipSync(raw, { level: 9 }), br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }) }; };
function kbBuild() {
  try {
    const t = fs.readFileSync(INDEX, 'utf8'), sm = t.match(/<style id="kcss">([\s\S]*?)<\/style>/);
    let best = null; for (const m of t.matchAll(/<script>([\s\S]*?)<\/script>/g)) if (!best || m[1].length > best[1].length) best = m;
    if (!sm || !best || best[1].length < 1e5) { KB.shell = null; return; }
    const ch = sh(sm[1]), jh = sh(best[1]);
    if (!KB.files.has(ch + '.css')) KB.files.set(ch + '.css', kbPack('text/css; charset=utf-8', sm[1]));
    if (!KB.files.has(jh + '.js')) KB.files.set(jh + '.js', kbPack('application/javascript; charset=utf-8', best[1]));
    while (KB.files.size > 10) KB.files.delete(KB.files.keys().next().value); // yenilenmemiş eski sekmeler için birkaç eski sürüm
    const shell = t.replace(best[0], () => `<script src="/_k/${jh}.js"></script>`).replace(sm[0], () => `<link rel="stylesheet" href="/_k/${ch}.css" id="kcssl"><style id="kcss"></style>`);
    KB.shell = kbPack('text/html; charset=utf-8', shell);
  } catch (e) { console.error('Uygulama paketi:', e.message); KB.shell = null; }
}
kbBuild();
function kbSend(req, res, f) {
  const ae = req.get('accept-encoding') || ''; res.set('Vary', 'Accept-Encoding'); res.type(f.type);
  if (/\bbr\b/.test(ae)) { res.set('Content-Encoding', 'br'); return res.end(f.br); }
  if (/\bgzip\b/.test(ae)) { res.set('Content-Encoding', 'gzip'); return res.end(f.gz); }
  res.end(f.raw);
}
let buildTimer = null, idxStat = '';
// Sayfa dosyası değişti: 25 sn bekleyip (güncelleyici dosyaları yazıp sunucuyu yeniden başlatabilir) açık sayfalara "yenile" uyarısı
const buildDegisti = () => { clearTimeout(buildTimer); buildTimer = setTimeout(() => { const b = readBuild(); if (b && b !== build) { build = b; buildParts = readParts(); kbBuild(); io.emit('build', build); if (buildParts) io.emit('buildParts', buildParts); } }, 25000); };
try { fs.watch(path.dirname(INDEX), (ev, file) => { if (file && file !== 'index.html') return; buildDegisti(); }); } catch {}
// Yedek: fs.watch Windows'ta bazen değişikliği kaçırıyordu (o zaman ne uyarı çıkıyor ne de yeni sayfa veriliyordu); 20 sn'de bir dosyaya bakılır
try { const st = fs.statSync(INDEX); idxStat = st.mtimeMs + ':' + st.size; } catch {}
setInterval(() => { try { const st = fs.statSync(INDEX), k = st.mtimeMs + ':' + st.size; if (k !== idxStat) { idxStat = k; buildDegisti(); } } catch {} }, 20e3).unref?.();

// =====================================================================
// ---------- Kanka Bot API: geliştiricilerin kendi botları ----------
// Uygulama (db.apps) + bot hesabı (db.users[ad].bot) · Gateway (WebSocket /bot/gateway) · REST (/api/v1) · komutlar ve etkileşimler
// Doğrulanmamış bir bot en fazla REACH_MAX farklı kişiye ulaşabilir; fazlası için Kanka ekibinin onayı (doğrulama) gerekir.
// =====================================================================
const REACH_MAX = 50, APP_MAX = 5, CMD_MAX = 50, INTER_TTL = 15 * 60e3, INTER_WAIT = 3000;
const BOT_INTENTS = ['mesajlar', 'icerik', 'uyeler', 'tepkiler', 'dm', 'ses'];
const OPT_TYPES = ['yazi', 'sayi', 'tamsayi', 'kisi', 'oda', 'rol', 'evethayir'];
const BTN_STYLES = ['ana', 'ikincil', 'basari', 'tehlike', 'link'];
const BOT_PERMS = PERMS.filter(p => p !== 'administrator'); // yönetici yetkisi bota verilmez, sunucu sahibi isterse rolü elle yükseltir
const isBotUser = n => !!db.users[n]?.bot;
const appOf = n => db.apps?.[db.users[n]?.bot?.app] || null;
const appTokH = t => crypto.createHash('sha256').update('kbot|' + t).digest('hex');
// Sohbete yapıştırılan oturum anahtarı / bot token'ı: mesaj gönderilmez, anahtar anında geçersiz olur.
// ("Şu kodu bana at" dolandırıcılığına karşı: kullanıcı kandırılsa bile anahtar karşı tarafa ulaşmaz)
function secretLeak(text, me) {
  if (typeof text !== 'string' || text.length < 40) return null;
  for (const m of text.match(/[a-f0-9]{48}/g) || []) {
    const h = tokH(m), owner = db.sessions[h]; if (!owner) continue;
    const id = db.sessMeta[h]?.id; delete db.sessions[h]; delete db.sessAt[h]; delete db.sessMeta[h];
    if (id) sessKillUser(owner, { only: id });
    secLog('anahtar-paylasimi', me, owner === me ? 'kendi oturum anahtarı' : 'başkasının oturum anahtarı: ' + owner); save();
    return 'Bu mesajda bir oturum anahtarı vardı, güvenliğin için gönderilmedi ve o anahtar iptal edildi. Kimse senden bu kodu istememeli, isteyen dolandırıcıdır.';
  }
  for (const m of text.match(/[A-Za-z0-9_-]{40}/g) || []) {
    const th = appTokH(m), a = Object.values(db.apps || {}).find(x => x.tokenH && x.tokenH === th); if (!a) continue;
    a.tokenH = null; appTokIx.at = 0; for (const c of botConnsOf(a.id)) c.ws.close(4004, 'Token iptal edildi');
    secLog('anahtar-paylasimi', me, 'bot tokenı: ' + a.name); save();
    if (a.owner) botDm(a.owner, { title: '🔑 Bot token\'ın iptal edildi', tone: 'warn', text: `**${a.name}** botunun token'ı bir sohbete yapıştırıldığı için iptal edildi. Geliştirici panelinden yeni token oluşturup botunu yeniden başlat.` });
    return 'Bu mesajda bir bot token\'ı vardı, gönderilmedi ve token iptal edildi. Token\'ı kimseyle paylaşma.';
  }
  return null;
}
// Token → uygulama: özet üzerinden dizinli (eskiden her istekte, yanlış token'da bile bütün uygulamalar taranıyordu).
// Dizin bulamazsa en çok 5 sn'de bir baştan kurulur (yeni token anında çalışsın, yanlış token seli taramaya dönüşmesin).
const appTokIx = { m: new Map(), at: 0 };
const appTokRebuild = () => { appTokIx.m.clear(); appTokIx.at = Date.now(); for (const [id, a] of Object.entries(unwrap(dbRaw.apps) || {})) if (a?.tokenH) appTokIx.m.set(a.tokenH, id); };
const appByToken = t => {
  if (typeof t !== 'string' || t.length < 30 || t.length > 120) return null; const h = appTokH(t);
  let id = appTokIx.m.get(h); if (id === undefined && Date.now() - appTokIx.at > 5000) { appTokRebuild(); id = appTokIx.m.get(h); }
  const a = id !== undefined ? db.apps?.[id] : null;
  return a?.tokenH && a.tokenH.length === h.length && crypto.timingSafeEqual(Buffer.from(a.tokenH), Buffer.from(h)) ? a : null;
};
const devOk = n => !!db.users[n] && (db.devApps?.[n]?.status === 'accepted' || !!db.users[n].devBeta || siteAdmin(n));
const botServers = a => db.servers.filter(s => !s.public && s.members.includes(a.bot));
const humans = list => { const U = unwrap(dbRaw.users) || {}; return (unwrap(list) || []).filter(n => U[n] && !U[n].bot && n !== 'Claude' && n !== BOT_NAME); };
// Sunucudaki botlar: ham dizide (her mesajda çağrılıyor; 5 bin üyeli sunucuda Proxy üzerinden süzmek pahalıydı)
// Önbellekli: sunucularda bir şey değişene (srvMut) ya da üye sayısı değişene kadar aynı liste döner (sadece okunur, değiştirme)
const botsC = new WeakMap();
const botsOfSrv = s => { const a = unwrap(s?.members); if (!Array.isArray(a)) return [];
  const c = rows.on && botsC.get(a); if (c && c.m === srvMut && c.len === a.length) return c.l;
  const U = unwrap(dbRaw.users) || {}, out = []; for (const n of a) if (U[n]?.bot) out.push(n);
  if (rows.on) botsC.set(a, { m: srvMut, len: a.length, l: out }); return out; };
function reachOf(a, extra) { const set = new Set(); for (const s of botServers(a)) humans(s.members).forEach(n => set.add(n)); if (extra) humans(extra.members).forEach(n => set.add(n)); return set.size; }
const contentOk = a => !a.verified || !!a.contentOk; // küçük (doğrulanmamış) botlar içeriği görebilir; büyüyenler için onay gerekir
function appView(a, full) {
  const u = db.users[a.bot] || {};
  const v = { id: a.id, kullaniciId: uidOf(db.users[a.bot]), ad: a.bot, gorunenAd: u.displayName || a.name, aciklama: a.desc || '', avatar: u.avatar || null, sahip: a.owner, dogrulandi: !!a.verified, olusturuldu: a.createdAt, listede: !!(a.listed && a.verified), eklemeLinki: baseUrl() + '/bot-ekle/' + a.id };
  if (!full) return v;
  return { ...v, emojiler: Object.entries(a.emojis || {}).map(([ad, url]) => ({ ad, url })), tokenVar: !!a.tokenH, tokenAt: a.tokenAt || null, gizlilik: a.privacy || '', etkilesimUrl: a.interUrl || '', dmIzin: a.dmOk !== false, kapali: a.killed || null,
    erisim: reachOf(a), esik: REACH_MAX, sunucular: botServers(a).map(s => ({ id: s.id, ad: s.name, uye: humans(s.members).length })),
    dogrulama: a.verifyReq || null, icerikIzni: contentOk(a), icerikIstiyor: !!a.wantsContent || !!a.verifyReq?.needContent, komutlar: (a.cmds || []).length, istatistik: appStatsOut(a), cevrimici: botConnsOf(a.id).length > 0, kutuphane: a.sdk || null, baglantiGecmisi: (a.gwLog || []).slice(0, 20),
    sirIpucu: a.secret ? a.secret.slice(0, 6) + '…' : null };
}
function appStatsOut(a) { const st = a.stats || {}, d = ymd(); return { komutToplam: st.cmds || 0, komutBugun: st.day?.[d] || 0, kullanan: (st.users || []).length, gun: Object.entries(st.day || {}).slice(-14) }; }
function appCount(a, user) { // komut sayaçları: geliştirici rozeti için kendi denemeleri sayılmaz
  const st = (a.stats ||= {}), d = ymd(); st.cmds = (st.cmds || 0) + 1; (st.day ||= {})[d] = (st.day[d] || 0) + 1;
  for (const k of Object.keys(st.day)) if (k < ymd(Date.now() - 30 * 864e5)) delete st.day[k];
  if (user !== a.owner) { if (!(st.users ||= []).includes(user)) { st.users.push(user); if (st.users.length > 5000) st.users.shift(); } st.cmdsOther = (st.cmdsOther || 0) + 1; devStatsSync(a.owner); }
}
function devStatsSync(owner) {
  const u = db.users[owner]; if (!u) return; const mine = Object.values(db.apps || {}).filter(a => a.owner === owner);
  const srv = new Set(); for (const a of mine) for (const s of botServers(a)) if (s.owner !== owner) srv.add(s.id);
  u.devStats = { servers: srv.size, cmds: mine.reduce((t, a) => t + (a.stats?.cmdsOther || 0), 0) }; // kendi sunucuları ve kendi denemeleri sayılmaz
  devCheck(owner);
}
const noPing = t => String(t || '').replace(/@(everyone|here|herkes)/gi, '@​$1');
// ---- Mesaj içeriği: kartlar (embed) ve bileşenler (buton / seçim menüsü) ----
const hexColor = c => Number.isInteger(c) ? '#' + (c >>> 0 & 0xffffff).toString(16).padStart(6, '0') : /^#[0-9a-f]{6}$/i.test(c || '') ? c : null;
const httpsUrl = u => typeof u === 'string' && /^https:\/\/[^\s<>"']{4,400}$/i.test(u) ? u : null;
// Kart resmi: https adresi ya da Kanka'ya yüklenmiş bir dosya (kimliği, /dosya/... adresi, "dosya:kimlik" ya da "attachment://kimlik").
// Bot önce POST /dosyalar ile yükleyip dönen id/url'yi kartta kullanabilir (Discord'daki attachment:// gibi).
let embedWarn = null, embedFiles = [], embedUsed = new Set(); // embedFiles: bu mesajın ekleri (attachment://dosya.png ile adla kullanılabilir)
function cardImg(u, alan) {
  if (u == null || u === '') return null;
  if (typeof u === 'string') {
    const an = u.match(/^attachment:\/\/(.+)$/)?.[1] ?? (/^[^/:]+\.(png|jpe?g|gif|webp)$/i.test(u) ? u : null); // Discord alışkanlığı: ekteki dosyanın adı
    if (an && !/^[a-f0-9]{24}$/.test(an)) { const fid = embedFiles.find(x => db.files?.[x]?.name === an || db.files?.[x]?.name === safeName(an));
      if (fid) { embedUsed.add(fid); if (db.files[fid].kind === 'image') return `/dosya/${fid}/${encodeURIComponent(db.files[fid].name)}`; embedWarn ||= `${alan}: ${an} resim değil`; return null; }
      embedWarn ||= `${alan}: "${an}" bu mesajın eklerinde yok. Dosyayı POST /dosyalar ile yükleyip ya dönen id'yi yaz ya da ekler: [id] ile birlikte gönder`; return null; }
    const m = u.match(/^(?:https:\/\/[^/]+)?\/dosya\/([a-f0-9]{24})(?:\/|$)/) || u.match(/^(?:dosya:|attachment:\/\/)?([a-f0-9]{24})$/);
    if (m && db.files?.[m[1]]) { const f = db.files[m[1]]; if (f.kind === 'image') return `/dosya/${m[1]}/${encodeURIComponent(f.name)}`; embedWarn ||= `${alan}: bu dosya resim değil`; return null; }
    const h = httpsUrl(u); if (h) return h;
    embedWarn ||= /^data:/i.test(u) ? `${alan}: base64 (data:) resim olmaz; önce POST /dosyalar ile yükle, dönen id'yi yaz` : /^http:\/\//i.test(u) ? `${alan}: adres https:// ile başlamalı` : m ? `${alan}: dosya bulunamadı (önce POST /dosyalar ile yükle)` : `${alan}: geçersiz resim adresi (https:// adresi ya da yüklediğin dosyanın id'si olmalı)`;
  } else embedWarn ||= `${alan}: resim metin (adres ya da dosya id'si) olmalı`;
  return null;
}
function cleanEmbeds(list) {
  embedWarn = null;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 5).map(e => { if (!e || typeof e !== 'object') return null;
    const k = { baslik: refFix(noPing(clean(e.baslik ?? e.title, 200))), aciklama: refFix(noPing(clean(e.aciklama ?? e.description, 3000))), renk: hexColor(e.renk ?? e.color), url: httpsUrl(e.url),
      alanlar: (Array.isArray(e.alanlar ?? e.fields) ? (e.alanlar ?? e.fields) : []).slice(0, 15).map(f => ({ ad: refFix(noPing(clean(f?.ad ?? f?.name, 100))), deger: refFix(noPing(clean(f?.deger ?? f?.value, 800))), satir: !!(f?.satir ?? f?.yanYana ?? f?.inline) })).filter(f => f.ad || f.deger),
      resim: cardImg(e.resim ?? e.image?.url ?? e.image, 'resim'), kucukResim: cardImg(e.kucukResim ?? e.thumbnail?.url ?? e.thumbnail, 'kucukResim'), altyazi: noPing(clean(e.altyazi ?? e.footer?.text ?? e.footer, 200)) };
    return k.baslik || k.aciklama || k.alanlar.length || k.resim ? k : null; }).filter(Boolean);
}
const PICK_TUR = { kisi: 'kisi', uye: 'kisi', kullanici: 'kisi', kisiSecim: 'kisi', user: 'kisi', rol: 'rol', rolSecim: 'rol', role: 'rol', oda: 'oda', odaSecim: 'oda', channel: 'oda' };
// Seçicide gelen değerleri doğrula ve bota çözülmüş hâlini ver (kişi → üye bilgisi, rol → rol bilgisi, oda → oda bilgisi)
function pickVals(kind, raw, s, chId, me, { min = 1, max = 1, odaTuru = null } = {}) {
  const vals = [...new Set((Array.isArray(raw) ? raw : [raw]).filter(v => typeof v === 'string' && v && v.length < 80))];
  if (vals.length < min || vals.length > max) return { error: min === max ? `${max} seçim yapmalısın` : `${min}-${max} arası seçim yapmalısın` };
  if (kind === 'kisi') {
    const ok = n => s ? s.members.includes(n) : dmPeers(chId).includes(n);
    const names = vals.map(v => ok(v) ? v : nameOfRef(v)).filter(n => n && ok(n)); if (names.length !== vals.length) return { error: 'Seçilen kişi bu sunucuda değil' };
    return { vals: names, coz: { kullanicilar: names.map(n => s ? memberView(s, n) : { id: uidOf(db.users[n] || {}), ad: n, gorunenAd: db.users[n]?.displayName || n }) } };
  }
  if (!s) return { error: 'Bu seçici sadece sunucuda çalışır' };
  if (kind === 'rol') { const rs = vals.map(v => s.customRoles.find(r => r.id === v)); if (rs.some(r => !r)) return { error: 'Rol bulunamadı' }; return { vals, coz: { roller: rs.map(r => roleView(r, idxOf(s.customRoles, r))) } }; }
  const cs = vals.map(v => s.channels.find(c => c.id === v)); if (cs.some(c => !c || !seesChannel(s, c, me) || (odaTuru && (c.type || 'text') !== odaTuru))) return { error: 'Oda bulunamadı' };
  return { vals, coz: { odalar: cs.map(c => chBotView(s, c)) } };
}
function cleanComps(rows) {
  if (!Array.isArray(rows)) return [];
  const ids = new Set();
  return rows.slice(0, 5).map(r => (Array.isArray(r) ? r : Array.isArray(r?.bilesenler ?? r?.components) ? (r.bilesenler ?? r.components) : [r]).slice(0, 5).map(c => {
    if (!c || typeof c !== 'object') return null;
    const pk = PICK_TUR[c.tur] || (c.tur == null && { 5: 'kisi', 6: 'rol', 8: 'oda' }[c.type]);
    if (pk) { // kişi / rol / oda seçici: liste Kanka'dan gelir, kullanıcı arayarak seçer
      const id = clean(c.id ?? c.custom_id, 100); if (!id || ids.has(id)) return null; ids.add(id);
      const min = Math.min(Math.max(parseInt(c.min ?? c.min_values) ?? 1, 0), 25), max = Math.min(Math.max(parseInt(c.max ?? c.max_values) || 1, min || 1), 25);
      const ot = ['text', 'voice', 'stage', 'forum'].includes(c.odaTuru) ? c.odaTuru : null;
      return { tur: pk, id, yerTutucu: clean(c.yerTutucu ?? c.placeholder, 100) || { kisi: 'Üye ara…', rol: 'Rol seç…', oda: 'Oda seç…' }[pk], min: Number.isNaN(min) ? 1 : min, max, ...(pk === 'oda' && ot ? { odaTuru: ot } : {}), kapali: !!(c.kapali ?? c.disabled) };
    }
    const tur = c.tur ?? (c.type === 3 ? 'secim' : 'buton');
    if (tur === 'buton') {
      const stil = BTN_STYLES.includes(c.stil) ? c.stil : c.url ? 'link' : 'ana', b = { tur, stil, etiket: clean(c.etiket ?? c.label, 80), emoji: clean(c.emoji, 16) || null, kapali: !!(c.kapali ?? c.disabled) };
      if (stil === 'link') { b.url = httpsUrl(c.url); if (!b.url) return null; } else { b.id = clean(c.id ?? c.custom_id, 100); if (!b.id || ids.has(b.id)) return null; ids.add(b.id); }
      return b.etiket || b.emoji ? b : null;
    }
    if (tur === 'secim') {
      const id = clean(c.id ?? c.custom_id, 100); if (!id || ids.has(id)) return null; ids.add(id);
      const sec = (Array.isArray(c.secenekler ?? c.options) ? (c.secenekler ?? c.options) : []).slice(0, 25).map(o => ({ etiket: clean(o?.etiket ?? o?.label, 100), deger: clean(o?.deger ?? o?.value, 100), aciklama: clean(o?.aciklama ?? o?.description, 100) || null, emoji: clean(o?.emoji, 16) || null })).filter(o => o.etiket && o.deger);
      if (!sec.length) return null;
      const min = Math.min(Math.max(parseInt(c.min ?? c.min_values) || 1, 0), sec.length), max = Math.min(Math.max(parseInt(c.max ?? c.max_values) || 1, min || 1), sec.length);
      return { tur, id, yerTutucu: clean(c.yerTutucu ?? c.placeholder, 100) || 'Bir seçenek seç', secenekler: sec, min, max, kapali: !!(c.kapali ?? c.disabled) };
    }
    return null;
  }).filter(Boolean)).filter(r => r.length).filter(r => r.every(c => c.tur === 'buton') || r.length === 1);
}
// Discord alışkanlığı: <@kimlik> → @ad, <@&rolId> → @RolAdı, <#odaId> → #oda-adı (mesaj metninde ve kartlarda)
function refFix(t) {
  return String(t || '').replace(/<@!?(\d{12,20})>/g, (m, id) => { const u = userById(id); return u ? '@' + u.name : m; })
    .replace(/<@&([a-z0-9]{6,24})>/gi, (m, rid) => { for (const s of db.servers) { const r = s.customRoles?.find(x => x.id === rid); if (r) return '@' + r.name; } return m; })
    .replace(/<#([a-z0-9]{6,24})>/gi, (m, cid) => { const f = findChannel(cid); return f ? '#' + f.c.name : m; });
}
function msgBody(b) { // REST gövdesinden mesaj alanları (Kanka ve alışık olunan İngilizce adlar)
  // <@kimlik> yazılırsa o kişinin güncel adıyla etiketlenir (bot adı değil kimliği saklar)
  const text = refFix(noPing(clean(b?.icerik ?? b?.content ?? '', MSG_MAX)));
  let ek = b?.ekler ?? b?.attachments ?? b?.dosyalar ?? b?.files ?? b?.ek; if (ek != null && !Array.isArray(ek)) ek = [ek];
  const fidOf = x => { const v = typeof x === 'string' ? x : x?.id ?? x?.url; const m = typeof v === 'string' && (v.match(/^[a-f0-9]{24}$/) || v.match(/\/dosya\/([a-f0-9]{24})/)); return m ? (m[1] || m[0]) : null; };
  let files = (ek || []).slice(0, 10).map(fidOf), bad = files.filter(x => !x).length; files = files.filter(Boolean);
  embedFiles = files; embedUsed = new Set();
  let embeds = cleanEmbeds(b?.kartlar ?? b?.embeds ?? (b?.kart ?? b?.embed ? [b.kart ?? b.embed] : undefined));
  const warn = embedWarn || (bad ? 'ekler: dosya id\'si olmalı (önce POST /dosyalar ile yükle, dönen id\'yi yaz)' : null);
  files = files.filter(x => !embedUsed.has(x)); embedFiles = [];
  return { text, embeds, comps: cleanComps(b?.bilesenler ?? b?.components), files, uyari: warn };
}
// Botun yüklediği dosyalar (POST /dosyalar) mesaja eklenir; başkasının dosyası eklenemez
const botFiles = (a, ids) => (ids || []).filter(x => db.files?.[x]?.owner === a.bot || db.files?.[x]?.apps?.includes(a.id)).map(x => { const f = db.files[x]; return { id: x, name: f.name, size: f.size, kind: f.kind, url: `/dosya/${x}/${encodeURIComponent(f.name)}` }; });
// Botun kendi emojileri: mesajda :ad: geçiyorsa resmi mesajla birlikte gider (her sunucuda ve DM'de görünür)
function appEmo(a, text, embeds) {
  const em = a.emojis || {}, src = [text || '', ...(embeds || []).flatMap(e => [e.baslik, e.aciklama, ...(e.alanlar || []).flatMap(f => [f.ad, f.deger])])].join(' ');
  const used = {}; for (const [, n] of src.matchAll(/:([a-z0-9_]{2,24}):/g)) if (em[n]) used[n] = em[n];
  return Object.keys(used).length ? used : undefined;
}
// ---- Bota giden mesaj görünümü ----
function msgForBot(a, chId, m, full) {
  const f = findChannel(chId), dm = chId.startsWith('dm:'), mention = !!m.text && new RegExp('@' + a.bot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}_.-])', 'u').test(m.text);
  const see = !!full || dm || mention || m.author === a.bot;
  const au = db.users[m.author];
  return { id: m.id, oda: chId, sunucu: f?.s.id || null, dm, zaman: m.time, duzenlendi: !!m.edited,
    yazar: m.author ? { id: au ? uidOf(au) : null, ad: m.author, gorunenAd: au?.displayName || m.author, bot: !!au?.bot || m.author === BOT_NAME, ...(m.author === BOT_NAME ? { sistem: true } : {}), ...(au?.bot ? { uygulama: db.apps?.[au.bot.app] ? appInfoOf(db.apps[au.bot.app]) : { id: au.bot.app } } : {}) } : null,
    icerik: see ? (m.text || '') : '', kartlar: see ? (m.embeds || []) : [], bilesenler: m.comps || [], etiketlendi: mention,
    ekler: see ? (m.files || []).map(x => ({ ad: x.name, url: x.url, boyut: x.size, tur: x.kind })) : [], yanit: m.replyTo?.id || null, tepkiler: Object.fromEntries(Object.entries(m.reactions || {}).map(([e, us]) => [e, us.length])) };
}
// Olay ve etkileşim verisinde "sunucu" id'si varsa sunucuAd da hazır gelsin (bot ek sorgu yapmasın)
function withSrvName(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.sunucu !== 'string' || 'sunucuAd' in d) return d;
  const s = srvOf(d.sunucu); return s ? { ...d, sunucuAd: s.name } : d;
}
// ---- Gateway (WebSocket) ----
const botConns = new Map(); // appId -> Set(bağlantı)
const botSessions = new Map(); // oturum id -> { app, seq, buf, closedAt }
const botConnsOf = appId => [...(botConns.get(appId) || [])];
let WSS = null; try { const { WebSocketServer } = require('ws'); WSS = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 }); } catch (e) { console.error('ws paketi yok, bot gateway kapalı', e.message); }
// Bot olayları: bot okuyamıyorsa (gönderim kuyruğu 8 MB'ı geçtiyse) sunucu belleği şişmesin; bağlantı 4010 ile kapanır, bot yeniden bağlanıp devam eder (op 6)
const GW_BUF_MAX = 8 * 1024 * 1024;
function gwSend(conn, o) { try { const ws = conn.ws; if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > GW_BUF_MAX) { if (!conn.yavas) { conn.yavas = true; ws.close(4010, 'Bot olayları yetiştiremiyor (kuyruk doldu)'); setTimeout(() => { try { ws.terminate(); } catch {} }, 5000).unref(); } return; }
  ws.send(JSON.stringify(o)); } catch {} }
function gwDispatch(appId, t, d, filter) {
  d = withSrvName(d);
  for (const conn of botConnsOf(appId)) {
    if (!conn.ready || (filter && !filter(conn))) continue;
    const sess = botSessions.get(conn.session); if (!sess) continue;
    const ev = { op: 0, t, s: ++sess.seq, d }; sess.buf.push(ev); if (sess.buf.length > 300) sess.buf.shift();
    gwSend(conn, ev);
  }
}
if (WSS) {
  server.on('upgrade', (req, sock, head) => {
    let p; try { p = new URL(req.url, 'http://x').pathname; } catch { return; }
    if (p !== '/bot/gateway') return; // diğer yükseltmeler (socket.io) kendi yoluna
    WSS.handleUpgrade(req, sock, head, ws => gwConnection(ws, req));
  });
}
function gwConnection(ws, req) {
  const ipk = 'gw|' + reqIp(req);
  if (limited(ipk, 30, 60e3)) return ws.close(4008, 'Çok sık bağlanıyorsun');
  const conn = { ws, app: null, intents: new Set(), ready: false, session: null, alive: Date.now() };
  gwSend(conn, { op: 10, d: { nabizAraligi: 30000, heartbeat_interval: 30000 } });
  const kill = setTimeout(() => { if (!conn.ready) ws.close(4003, 'Kimlik doğrulama gelmedi'); }, 15000);
  const hb = setInterval(() => { if (Date.now() - conn.alive > 75000) ws.close(4009, 'Nabız gelmedi'); }, 20000);
  ws.on('message', raw => {
    let m; try { m = JSON.parse(String(raw)); } catch { return ws.close(4002, 'Geçersiz JSON'); }
    if (limited('gwmsg|' + (conn.app?.id || ipk), 120, 60e3)) return ws.close(4008, 'Çok fazla mesaj');
    if (m.op === 1) { conn.alive = Date.now(); return gwSend(conn, { op: 11 }); }
    if (m.op === 2 || m.op === 6) {
      const d = m.d || {}, a = appByToken(String(d.token || '').replace(/^Bot\s+/i, ''));
      if (!a) return ws.close(4004, 'Token geçersiz');
      if (a.killed) return ws.close(4014, 'Bu bot Kanka ekibi tarafından durduruldu');
      if (botConnsOf(a.id).length >= 2) { gwLog(a, 'reddedildi', { k: 4005 }); return ws.close(4005, 'Bu bot zaten 2 bağlantıyla bağlı'); }
      conn.app = a; conn.alive = Date.now(); conn.cokluSes = !!(d.cokluSes ?? d.coklu_ses ?? d.multiVoice); // yeni SDK: her sunucuda ayrı sesli oda
      const want = Array.isArray(d.niyetler ?? d.intents) ? (d.niyetler ?? d.intents) : ['mesajlar', 'uyeler', 'tepkiler', 'dm'];
      conn.intents = new Set(want.filter(x => BOT_INTENTS.includes(x)));
      conn.wantsContent = conn.intents.has('icerik'); // izin sonradan verilirse yeniden bağlanmadan açılır
      if (!!a.wantsContent !== conn.wantsContent) { a.wantsContent = conn.wantsContent || undefined; save(); } // yönetim panelinde "içerik kullanıyor" diye görünür
      if (conn.intents.has('icerik') && !contentOk(a)) { conn.intents.delete('icerik'); }
      let sess = m.op === 6 && botSessions.get(String(d.oturum ?? d.session_id ?? '')), resumed = false;
      if (sess && sess.app === a.id) { resumed = true; sess.closedAt = null; } else { sess = { app: a.id, seq: 0, buf: [], closedAt: null }; }
      conn.session = resumed ? String(d.oturum ?? d.session_id) : crypto.randomBytes(12).toString('hex'); botSessions.set(conn.session, sess);
      (botConns.get(a.id) || botConns.set(a.id, new Set()).get(a.id)).add(conn); conn.ready = true; clearTimeout(kill); pushPresence();
      a.lastOnline = Date.now();
      { const sdk = String(d.sdk ?? d.library ?? '').replace(/[^\w./ +-]/g, '').slice(0, 40); conn.sdk = sdk || (conn.cokluSes ? 'kanka.js / kanka.py (1.10 öncesi)' : 'eski kütüphane ya da kendi kodu'); if (a.sdk !== conn.sdk) a.sdk = conn.sdk; }
      gwLog(a, resumed ? 'devam' : 'baglandi', { sdk: conn.sdk });
      gwSesGeriKoy(a, conn);
      { const pr = d.durum ?? d.presence; if (pr && typeof pr === 'object') { const r = botSetPresence(a, pr); if (r.error) gwSend(conn, { op: 0, t: 'HATA', d: { islem: 'durum', hata: r.error } }); } }
      if (resumed) { const from = +(d.sira ?? d.seq) || 0; for (const ev of sess.buf.filter(e => e.s > from)) gwSend(conn, ev); gwSend(conn, { op: 0, t: 'DEVAM_EDILDI', s: sess.seq, d: {} }); }
      else gwSend(conn, { op: 0, t: 'HAZIR', s: ++sess.seq, d: { oturum: conn.session, bot: appView(a), niyetler: [...conn.intents], icerikIzni: contentOk(a),
        sunucular: botServers(a).map(s => botServerView(a, s)) } });
      return;
    }
    // op 3: durum / etkinlik güncelle (Discord'daki presence update gibi)
    // op 4: sesli odaya katıl / ayrıl { oda } (oda null ise ayrıl) · op 5: WebRTC sinyali { kime, veri }
    if (m.op === 4) {
      if (!conn.ready || !conn.app) return ws.close(4003, 'Önce kimlik doğrula (op 2)');
      if (limited('gwses|' + conn.app.id, 20, 60e3)) return gwSend(conn, { op: 0, t: 'HATA', d: { islem: 'ses', hata: 'Çok sık sese girip çıkıyorsun' } });
      const oda = m.d?.oda ?? m.d?.channel ?? null;
      if (!oda) { const sv = m.d?.sunucu ?? m.d?.guild ?? null; botVoiceLeave(conn.app.id, 'bot ayrıldı', { srv: sv ? String(sv) : null }); return; }
      const r = botVoiceJoin(conn.app, String(oda), conn);
      if (r.error) gwSend(conn, { op: 0, t: 'HATA', d: { islem: 'ses', oda, hata: r.error } });
      return;
    }
    if (m.op === 5) {
      if (!conn.ready || !conn.app) return;
      const to = String(m.d?.kime ?? m.d?.to ?? ''), oda = m.d?.oda ? String(m.d.oda) : null;
      const bv = botVoicesOfApp(conn.app.id).find(v => (!oda || v.ch === oda) && voice.get(v.ch)?.has(to)); // kişi hangi odadaysa o bağlantı
      if (!bv || to === bv.sid) return;
      const data = m.d?.veri ?? m.d?.data; if (!data || typeof data !== 'object' || JSON.stringify(data).length > 20000) return;
      if (botVoice.has(to)) return; // bot ↔ bot ses bağlantısı yok
      io.to(to).emit('signal', { from: bv.sid, data: data.sdp ? { sdp: { type: String(data.sdp.type), sdp: String(data.sdp.sdp) } } : data.ice ? { ice: data.ice } : {} });
      return;
    }
    if (m.op === 3) {
      if (!conn.ready || !conn.app) return ws.close(4003, 'Önce kimlik doğrula (op 2)');
      const r = botSetPresence(conn.app, m.d || {});
      return gwSend(conn, r.error ? { op: 0, t: 'HATA', d: { islem: 'durum', hata: r.error } } : { op: 0, t: 'DURUM_GUNCELLENDI', d: r });
    }
  });
  ws.on('close', (code, reason) => { clearTimeout(kill); clearInterval(hb); if (conn.app && conn.ready && !shuttingDown) gwLog(conn.app, 'koptu', { k: code, s: String(reason || '').slice(0, 80) }); if (conn.app) { botVoiceLeave(conn.app.id, 'bağlantı koptu', { conn }); botConns.get(conn.app.id)?.delete(conn); if (conn.ready) setTimeout(pushPresence, 0); const s = botSessions.get(conn.session); if (s) s.closedAt = Date.now(); } });
  ws.on('error', () => {});
}
setInterval(() => { for (const [k, s] of botSessions) if (s.closedAt && Date.now() - s.closedAt > 120e3) botSessions.delete(k); }, 60e3);
// ---- Güncellemede botlar kopmasın: oturumlar diske yazılır, yeni sunucu açılınca bot "devam et" (op 6) ile kaldığı yerden döner ----
const GW_SESS_FILE = path.join(DATA_DIR, 'gw-oturumlar.json');
// Güncellemeden önce bağlı olan botlar ve sesli odaları: geri dönen bot odasına kendisi girmezse sunucu koyar (eski kütüphaneler
// "devam" sonrası sese dönmüyordu); 3 dakikada dönmeyen botun sahibine nedeniyle birlikte haber verilir.
const gwSesGeri = new Map(); let gwOnceki = [];
try {
  const o = JSON.parse(fs.readFileSync(GW_SESS_FILE, 'utf8'));
  if (Date.now() - o.at < 180e3) {
    for (const [k, v] of Object.entries(o.s || {})) botSessions.set(k, { app: v.app, seq: v.seq || 0, buf: [], closedAt: Date.now() });
    for (const [k, v] of Object.entries(o.ses || {})) if (Array.isArray(v) && v.length) gwSesGeri.set(k, v.slice(0, 5).map(String));
    gwOnceki = Array.isArray(o.bagli) ? o.bagli.map(String) : [];
    const ara = Date.now() - o.at; db.gwKesinti = [ara, ...(Array.isArray(db.gwKesinti) ? db.gwKesinti : [])].slice(0, 5); save(); // güncellemedeki kesinti süresi (bot bekleme süresi bundan)
  }
  fs.unlinkSync(GW_SESS_FILE);
} catch {}
setTimeout(() => gwSesGeri.clear(), 5 * 60e3).unref?.();
setTimeout(() => {
  for (const id of gwOnceki) {
    const a = db.apps?.[id]; if (!a || a.killed || botConnsOf(id).length) continue;
    gwLog(a, 'donmedi');
    if (a.owner && Date.now() - (a.donmediDm || 0) > 24 * 3600e3) { a.donmediDm = Date.now(); save();
      botDm(a.owner, { title: `🤖 ${a.bot} güncellemeden sonra geri bağlanmadı`, tone: 'warn', text: `Kanka az önce birkaç saniyeliğine güncellendi. **${a.name || a.bot}** botunun bağlantısı kapandı ama 3 dakikada geri dönmedi, şu an çevrimdışı.\n\n` +
        `• **kanka.js / kanka.py** kullanıyorsan son sürümü (1.11) indir (kankahq.com/gelistirici). Node 22'de eski kanka.js, güncelleme anında bağlanamayınca bir daha denemiyordu; 1.11 kendiliğinden geri bağlanır, sesteyse odasına döner.${a.sdk ? ` Botunun kullandığı: ${a.sdk}.` : ''}\n` +
        `• **Kendi kodunla** bağlanıyorsan: op 7 ya da 1012 kodu gelince birkaç saniye bekle ve op 6 (devam) ile yeniden bağlan. 4004 ve 4014 dışında her kopmada yeniden dene.\n` +
        `• Botun çalıştığı yerde süreç kapanıyorsa (bağlantı hatasında çıkıyorsa) pm2 gibi bir süreç yöneticisiyle çalıştır.\n\nGeliştirici panelinde botunun **Bağlantı geçmişi** bölümünden ne olduğunu görebilirsin.` });
    }
  }
}, 3 * 60e3).unref?.();
// Bot kendisi 6 sn içinde güncellemeden önceki sesli odasına dönmezse sunucu onu odaya geri koyar
function gwSesGeriKoy(a, conn) {
  const chs = gwSesGeri.get(a.id); if (!chs) return; gwSesGeri.delete(a.id);
  setTimeout(() => {
    if (!conn.ready || conn.ws.readyState !== 1 || !botConns.get(a.id)?.has(conn)) return;
    for (const ch of chs) {
      const mine = botVoicesOfApp(a.id); if (mine.some(v => v.ch === ch)) continue;
      if (!conn.cokluSes && mine.length) break; // eski kütüphane tek odada durur
      const r = botVoiceJoin(a, ch, conn); if (!r.error) gwLog(a, 'ses', { oda: (findChannel(ch)?.c.name || '').slice(0, 40) });
    }
  }, 6000);
}
// Güncellemede botlara "şu kadar sonra dön" süresi: son 5 kesintinin en uzunu + pay (6-40 sn); ölçüm yoksa 15 sn
function gwBekleMs() { const l = (Array.isArray(db.gwKesinti) ? db.gwKesinti : []).filter(x => x > 0 && x < 180e3); return l.length ? Math.min(40e3, Math.max(6000, Math.round(Math.max(...l) * 1.3 + 2500))) : 15000; }
// Bot bağlantı geçmişi (son 20): geliştirici panelinde görünür, "bot neden düşüyor" sorusu için
function gwLog(a, e, x = {}) { if (!a) return; const l = Array.isArray(a.gwLog) ? a.gwLog : (a.gwLog = []); l.unshift({ t: Date.now(), e, ...x }); if (l.length > 20) l.length = 20; save(); }
let shuttingDown = false;
// =================== Kanka Arena ===================
// Sesli odalarda oyun lobileri. Lobiler bellekte durur (sunucu güncellenirken sıra tabanlı oyunlar arena.json'a yazılıp geri yüklenir).
// Her oyun bir "motor": init(oyuncular) → durum, move(durum, oyuncu, hamle) → hata yazısı | undefined, view(durum, bakan) → gönderilecek görüntü.
// Gerçek zamanlı oyunlar (masa hokeyi, bilek güreşi) ayrıca tick(durum, dt) ve input(durum, oyuncu, girdi) kullanır.
// Puan: oyun başına Elo (1000'den başlar). Genel sıralamada ilk 10 "Arena Şampiyonu" rozeti alır.
const ARENA_FILE = path.join(DATA_DIR, 'arena.json');
const arenas = new Map();            // lobi id -> lobi
const arenaSocks = new Map();        // socket.id -> izlenen lobi id
const rint = n => crypto.randomInt(n);
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = rint(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
const r3 = x => Math.round(x * 1000) / 1000;
// ---------- Pişti ----------
const SUITS = ['S', 'H', 'D', 'C'], RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const cRank = c => c.slice(0, -1);
const PISTI = {
  ad: 'Pişti', emoji: '🃏', min: 2, max: 2, turnSec: 45,
  init(ps) {
    const deck = shuffle(SUITS.flatMap(s => RANKS.map(r => r + s)));
    let table = deck.splice(0, 4); while (cRank(table[3]) === 'J') { deck.push(table.pop()); shuffle(deck); table.push(deck.shift()); } // açık kart vale olmasın
    const st = { ps, deck, table, hands: {}, caps: {}, pis: {}, turn: 0, last: null, ev: null };
    for (const p of ps) { st.hands[p] = deck.splice(0, 4); st.caps[p] = []; st.pis[p] = 0; }
    return st;
  },
  cur: st => st.ps[st.turn],
  move(st, p, mv) {
    if (st.ps[st.turn] !== p) return 'Sıra sende değil';
    const h = st.hands[p], i = h.indexOf(mv?.card); if (i < 0) return 'Bu kart elinde yok';
    const card = h.splice(i, 1)[0], top = st.table[st.table.length - 1];
    st.ev = { by: p, card, cap: false, pisti: 0 };
    if (top && (cRank(card) === cRank(top) || cRank(card) === 'J')) {
      if (st.table.length === 1 && cRank(card) === cRank(top)) { const pts = cRank(card) === 'J' ? 20 : 10; st.pis[p] += pts; st.ev.pisti = pts; }
      st.caps[p].push(...st.table, card); st.table = []; st.last = p; st.ev.cap = true;
    } else st.table.push(card);
    st.turn = (st.turn + 1) % st.ps.length;
    if (st.ps.every(x => !st.hands[x].length)) {
      if (st.deck.length) for (const x of st.ps) st.hands[x] = st.deck.splice(0, 4);
      else {
        if (st.table.length && st.last) { st.caps[st.last].push(...st.table); st.table = []; }
        const sc = PISTI.score(st); st.final = sc;
        const [a, b] = st.ps; st.over = sc[a] === sc[b] ? { draw: true, rank: [a, b] } : { rank: [...st.ps].sort((x, y) => sc[y] - sc[x]) };
      }
    }
  },
  score(st) {
    const o = {}, n = Object.fromEntries(st.ps.map(p => [p, st.caps[p].length])), most = Math.max(...Object.values(n));
    for (const p of st.ps) {
      let s = st.pis[p];
      for (const c of st.caps[p]) { if (c === '2C') s += 2; if (c === '10D') s += 3; if (['A', 'J'].includes(cRank(c))) s += 1; }
      if (n[p] === most && Object.values(n).filter(v => v === most).length === 1) s += 3;
      o[p] = s;
    }
    return o;
  },
  view(st, me) {
    return { hand: st.hands[me] || null, counts: Object.fromEntries(st.ps.map(p => [p, st.hands[p].length])), top: st.table[st.table.length - 1] || null, under: st.table[st.table.length - 2] || null, tableN: st.table.length,
      deck: st.deck.length, caps: Object.fromEntries(st.ps.map(p => [p, st.caps[p].length])), pis: st.pis, turn: st.ps[st.turn], ev: st.ev, final: st.final || null, score: PISTI.score(st) };
  },
  leave(st, p) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; },
};
// ---------- Kanka Kart (renk ya da değer eşleştirme; görünümü özgün: koyu kart, renkli çerçeve, ●▲◆■ işaretleri) ----------
// kart: renk (r,y,g,b) + değer (0-9, s=atla, r=yön, d=+2) ya da w (renk seç), w4 (+4)
const KK_COLORS = ['r', 'y', 'g', 'b'];
const KART = {
  ad: 'Kanka Kart', emoji: '🌈', min: 2, max: 6, turnSec: 40,
  deck() { const d = []; for (const c of KK_COLORS) { d.push(c + '0'); for (const v of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 's', 'r', 'd']) d.push(c + v, c + v); } for (let i = 0; i < 4; i++) d.push('w', 'w4'); return shuffle(d); },
  init(ps) {
    const deck = KART.deck(), st = { ps, deck, pile: [], hands: {}, turn: 0, dir: 1, color: null, drew: false, ev: null, out: [] };
    for (const p of ps) st.hands[p] = deck.splice(0, 7);
    let top; while (true) { top = deck.shift(); if (/^[rygb][0-9]$/.test(top)) break; deck.push(top); }
    st.pile.push(top); st.color = top[0]; return st;
  },
  cur: st => st.ps[st.turn],
  isWild: c => c[0] === 'w',
  ok(st, c) { const top = st.pile[st.pile.length - 1]; return KART.isWild(c) || c[0] === st.color || (!KART.isWild(top) && c.slice(1) === top.slice(1)); },
  draw(st, p, n) { for (let i = 0; i < n; i++) { if (!st.deck.length) { const top = st.pile.pop(); st.deck = shuffle(st.pile); st.pile = [top]; } if (!st.deck.length) break; st.hands[p].push(st.deck.shift()); } },
  next(st, k = 1) { const n = st.ps.length; st.turn = ((st.turn + st.dir * k) % n + n) % n; st.drew = false; },
  move(st, p, mv) {
    if (st.ps[st.turn] !== p) return 'Sıra sende değil';
    const h = st.hands[p];
    if (mv?.draw) { if (st.drew) return 'Zaten kart çektin'; KART.draw(st, p, 1); st.drew = true; st.ev = { by: p, draw: 1 }; if (!h.some(c => KART.ok(st, c))) { st.ev.pass = true; KART.next(st); } return; }
    if (mv?.pass) { if (!st.drew) return 'Önce kart çek'; st.ev = { by: p, pass: true }; KART.next(st); return; }
    const i = +mv?.i; if (!Number.isInteger(i) || !h[i]) return 'Geçersiz kart';
    const c = h[i]; if (!KART.ok(st, c)) return 'Bu kart oynanamaz';
    if (st.drew && i !== h.length - 1) return 'Kart çektikten sonra sadece çektiğin kartı oynayabilirsin';
    if (KART.isWild(c) && !KK_COLORS.includes(mv.color)) return 'Bir renk seç';
    h.splice(i, 1); st.pile.push(c); st.color = KART.isWild(c) ? mv.color : c[0];
    st.ev = { by: p, card: c, color: st.color, kanka: h.length === 1 };
    if (!h.length) {
      const left = st.ps.filter(x => x !== p).sort((a, b) => st.hands[a].length - st.hands[b].length);
      st.over = { rank: [p, ...left] }; return;
    }
    const v = c.slice(1), n = st.ps.length;
    if (v === 's') KART.next(st, 2);
    else if (v === 'r') { if (n === 2) KART.next(st, 2); else { st.dir *= -1; KART.next(st); } }
    else if (v === 'd' || c === 'w4') { KART.next(st); const victim = st.ps[st.turn]; KART.draw(st, victim, v === 'd' ? 2 : 4); st.ev.hit = { who: victim, n: v === 'd' ? 2 : 4 }; KART.next(st); }
    else KART.next(st);
  },
  view(st, me) {
    return { hand: st.hands[me] || null, counts: Object.fromEntries(st.ps.map(p => [p, st.hands[p].length])), top: st.pile[st.pile.length - 1], color: st.color, dir: st.dir, deck: st.deck.length,
      turn: st.ps[st.turn], drew: st.ps[st.turn] === me && st.drew, ev: st.ev, playable: st.hands[me] && st.ps[st.turn] === me ? st.hands[me].map(c => KART.ok(st, c) && (!st.drew || c === st.hands[me][st.hands[me].length - 1])) : null };
  },
  leave(st, p) {
    const i = st.ps.indexOf(p); if (i < 0) return;
    if (st.ps.length <= 2) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; return; }
    st.out.push(p); st.deck.push(...st.hands[p]); shuffle(st.deck); delete st.hands[p];
    const wasTurn = st.turn === i; st.ps.splice(i, 1); if (st.turn > i || st.turn >= st.ps.length) st.turn = (st.turn - (st.turn > i ? 1 : 0)) % st.ps.length; if (wasTurn) st.drew = false;
    st.ev = { left: p };
  },
};
// ---------- Adam asmaca (harf tahmin) ----------
const KELIMELER = {
  Hayvan: ['ZÜRAFA', 'PENGUEN', 'TİMSAH', 'KAPLUMBAĞA', 'ÇİTA', 'SİNCAP', 'KARINCA', 'YUNUS', 'KANGURU', 'BAYKUŞ', 'ARMADİLLO', 'GERGEDAN', 'ÖRDEK', 'KELEBEK', 'AHTAPOT', 'FLAMİNGO', 'KİRPİ', 'TAVŞAN', 'PAPAĞAN', 'ÇEKİRGE'],
  Yiyecek: ['LAHMACUN', 'MANTI', 'BAKLAVA', 'İSKENDER', 'KÜNEFE', 'MENEMEN', 'SUCUK', 'PİDE', 'KARPUZ', 'ANANAS', 'BÖREK', 'DÖNER', 'SİMİT', 'KOKOREÇ', 'ÇİĞ KÖFTE', 'LOKUM', 'AYRAN', 'PATLICAN', 'MANDALİNA', 'HAMBURGER'],
  Şehir: ['İSTANBUL', 'ANKARA', 'İZMİR', 'TRABZON', 'ESKİŞEHİR', 'GAZİANTEP', 'MARDİN', 'ANTALYA', 'ERZURUM', 'KAPADOKYA', 'ÇANAKKALE', 'MUĞLA', 'DİYARBAKIR', 'SAMSUN', 'BURSA', 'KONYA', 'RİZE', 'EDİRNE', 'ŞANLIURFA', 'ADANA'],
  Meslek: ['ASTRONOT', 'ECZACI', 'MİMAR', 'İTFAİYECİ', 'GARSON', 'BERBER', 'PİLOT', 'YAZILIMCI', 'AŞÇI', 'VETERİNER', 'AVUKAT', 'FOTOĞRAFÇI', 'ÖĞRETMEN', 'MÜHENDİS', 'TERZİ', 'POSTACI', 'ARKEOLOG', 'DİŞ HEKİMİ', 'KAPTAN', 'HAKEM'],
  Eşya: ['KULAKLIK', 'ŞEMSİYE', 'BUZDOLABI', 'KLAVYE', 'MERDİVEN', 'YASTIK', 'TELESKOP', 'PUSULA', 'ÇAYDANLIK', 'MİKROFON', 'BİLGİSAYAR', 'MAKAS', 'AYNA', 'SAAT', 'KUMANDA', 'ŞARJ ALETİ', 'CÜZDAN', 'GÖZLÜK', 'MASA LAMBASI', 'ÇEKİÇ'],
  Oyun: ['SATRANÇ', 'TAVLA', 'OKEY', 'MİNECRAFT', 'VALORANT', 'TETRİS', 'SAKLAMBAÇ', 'MONOPOLY', 'DOMİNO', 'BİLARDO', 'LANGIRT', 'PİŞTİ', 'BOWLİNG', 'YAKAN TOP', 'SEK SEK', 'MANGALA', 'ZEKA KÜPÜ', 'BİNGO', 'DART', 'AMONG US'],
  Spor: ['BASKETBOL', 'VOLEYBOL', 'GÜREŞ', 'OKÇULUK', 'YÜZME', 'TENİS', 'HENTBOL', 'KAYAK', 'BOKS', 'ESKRİM', 'KÜREK', 'JİMNASTİK', 'MARATON', 'SÖRF', 'KARATE', 'BİSİKLET', 'DALIŞ', 'PATEN', 'RUGBY', 'GOLF'],
  Ülke: ['JAPONYA', 'BREZİLYA', 'MEKSİKA', 'NORVEÇ', 'MISIR', 'ARJANTİN', 'KANADA', 'İTALYA', 'HİNDİSTAN', 'AVUSTRALYA', 'İZLANDA', 'PORTEKİZ', 'GÜNEY KORE', 'FAS', 'ŞİLİ', 'YUNANİSTAN', 'İSVEÇ', 'KÜBA', 'PERU', 'ENDONEZYA'],
};
const TR_ALPHA = 'ABCÇDEFGĞHIİJKLMNOÖPRSŞTUÜVYZ';
const ASMACA = {
  ad: 'Harf Tahmin', emoji: '🔤', min: 2, max: 8, turnSec: 35, maxMiss: 7,
  pick(st) { const cats = Object.keys(KELIMELER), cat = cats[rint(cats.length)], l = KELIMELER[cat].filter(w => !st.used.includes(w)); const w = l[rint(l.length)]; st.used.push(w); return { cat, word: w }; },
  init(ps) { const st = { ps, scores: Object.fromEntries(ps.map(p => [p, 0])), round: 0, rounds: Math.min(6, Math.max(3, ps.length)), used: [], turn: 0, ev: null }; ASMACA.newRound(st); return st; },
  newRound(st) { const { cat, word } = ASMACA.pick(st); Object.assign(st, { cat, word, got: [], wrong: [], miss: 0, roundOver: null }); st.round++; st.turn = (st.round - 1) % st.ps.length; },
  cur: st => st.ps[st.turn],
  solved: st => [...st.word].every(ch => ch === ' ' || st.got.includes(ch)),
  endRound(st, why) {
    st.roundOver = { word: st.word, why };
    if (st.round >= st.rounds) { st.over = { rank: [...st.ps].sort((a, b) => st.scores[b] - st.scores[a]) }; const top = st.scores[st.over.rank[0]]; if (st.ps.filter(p => st.scores[p] === top).length > 1 && st.ps.length === 2) st.over.draw = true; }
    else { const keep = st.roundOver; ASMACA.newRound(st); st.prev = keep; }
  },
  move(st, p, mv) {
    if (st.ps[st.turn] !== p) return 'Sıra sende değil';
    st.prev = null;
    const pass = () => { st.turn = (st.turn + 1) % st.ps.length; };
    if (typeof mv?.word === 'string') {
      const g = mv.word.toLocaleUpperCase('tr').replace(/\s+/g, ' ').trim(); if (!g) return 'Bir kelime yaz';
      if (g === st.word) { const hidden = [...new Set([...st.word].filter(ch => ch !== ' ' && !st.got.includes(ch)))].length; st.scores[p] += 20 + hidden * 5; st.ev = { by: p, word: g, ok: true, pts: 20 + hidden * 5 }; ASMACA.endRound(st, p + ' bildi'); return; }
      st.scores[p] = Math.max(0, st.scores[p] - 5); st.miss++; st.ev = { by: p, word: g, ok: false };
      if (st.miss >= ASMACA.maxMiss) return ASMACA.endRound(st, 'Adam asıldı');
      return pass();
    }
    const L = String(mv?.letter || '').toLocaleUpperCase('tr'); if (L.length !== 1 || !TR_ALPHA.includes(L)) return 'Geçersiz harf';
    if (st.got.includes(L) || st.wrong.includes(L)) return 'Bu harf denendi';
    const n = [...st.word].filter(ch => ch === L).length;
    if (n) { st.got.push(L); st.scores[p] += 10 * n; st.ev = { by: p, letter: L, n }; if (ASMACA.solved(st)) { st.scores[p] += 15; ASMACA.endRound(st, p + ' tamamladı'); } return; }
    st.wrong.push(L); st.miss++; st.ev = { by: p, letter: L, n: 0 };
    if (st.miss >= ASMACA.maxMiss) return ASMACA.endRound(st, 'Adam asıldı');
    pass();
  },
  view(st) {
    return { cat: st.cat, mask: [...st.word].map(ch => ch === ' ' ? ' ' : st.got.includes(ch) || st.over ? ch : '_').join(''), got: st.got, wrong: st.wrong, miss: st.miss, maxMiss: ASMACA.maxMiss, turn: st.ps[st.turn],
      scores: st.scores, round: st.round, rounds: st.rounds, ev: st.ev, prev: st.prev || null, word: st.over ? st.word : null };
  },
  leave(st, p) {
    if (st.ps.length <= 2) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; return; }
    const i = st.ps.indexOf(p); st.ps.splice(i, 1); delete st.scores[p]; if (st.turn >= st.ps.length || st.turn > i) st.turn = Math.max(0, st.turn - (st.turn > i ? 1 : 0)) % st.ps.length; st.ev = { left: p };
  },
};
// ---------- Dart (301) ----------
const DART_ORDER = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5];
function dartScore(x, y) { // tahta yarıçapı 1 (çift halkanın dış kenarı)
  const r = Math.hypot(x, y); if (r > 1) return { pts: 0, label: 'Dışarı' };
  if (r <= 6.35 / 170) return { pts: 50, label: 'Bull' };
  if (r <= 15.9 / 170) return { pts: 25, label: '25' };
  const deg = (Math.atan2(x, y) * 180 / Math.PI + 360) % 360, n = DART_ORDER[Math.floor(((deg + 9) % 360) / 18)];
  if (r >= 162 / 170) return { pts: n * 2, label: 'Çift ' + n };
  if (r >= 99 / 170 && r <= 107 / 170) return { pts: n * 3, label: 'Üçlü ' + n };
  return { pts: n, label: String(n) };
}
const DART = {
  ad: 'Dart', emoji: '🎯', min: 2, max: 4, turnSec: 40, START: 301, ROUNDS: 10,
  init(ps) { return { ps, score: Object.fromEntries(ps.map(p => [p, DART.START])), turn: 0, dart: 0, from: DART.START, round: 1, hits: [], ev: null }; },
  cur: st => st.ps[st.turn],
  nextTurn(st) { st.turn = (st.turn + 1) % st.ps.length; st.dart = 0; st.hits = []; if (st.turn === 0) st.round++; st.from = st.score[st.ps[st.turn]];
    if (st.round > DART.ROUNDS) st.over = { rank: [...st.ps].sort((a, b) => st.score[a] - st.score[b]) }; },
  move(st, p, mv) {
    if (st.ps[st.turn] !== p) return 'Sıra sende değil';
    let x = +mv?.x, y = +mv?.y; if (!isFinite(x) || !isFinite(y) || Math.abs(x) > 1.6 || Math.abs(y) > 1.6) return 'Geçersiz atış';
    x += gauss() * 0.035; y += gauss() * 0.035; // el titremesi
    const s = dartScore(x, y), left = st.score[p] - s.pts, hit = { x: r3(x), y: r3(y), ...s };
    st.hits.push(hit); st.ev = { by: p, ...hit };
    if (left < 0) { st.score[p] = st.from; st.ev.bust = true; return DART.nextTurn(st); }
    st.score[p] = left;
    if (left === 0) { st.over = { rank: [p, ...st.ps.filter(q => q !== p).sort((a, b) => st.score[a] - st.score[b])] }; return; }
    if (++st.dart >= 3) DART.nextTurn(st);
  },
  view(st) { return { score: st.score, turn: st.ps[st.turn], dart: st.dart, round: Math.min(st.round, DART.ROUNDS), rounds: DART.ROUNDS, hits: st.hits, ev: st.ev }; },
  leave(st, p) { if (st.ps.length <= 2) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; return; } const i = st.ps.indexOf(p); st.ps.splice(i, 1); delete st.score[p]; if (st.turn === i) { st.turn = (i - 1 + st.ps.length) % st.ps.length; DART.nextTurn(st); } else if (st.turn > i) st.turn--; },
};
// ---------- Bilardo (8 Ball Pool kuralları ve fiziği) ----------
// Gerçek ölçüler (metre): 8 ayak masa 2,24 x 1,12, top çapı 57,15 mm. Atış sunucuda baştan sona hesaplanır; istemci kareleri oynatır.
// Fizik: kayma → yuvarlanma geçişi (falso, çekme, takip), yan falso (bantta etkisi), cep ağızlarında çene bantları, top-top ve bant sekmeleri.
const PB = { W: 2.24, H: 1.12, R: 0.028575, G: 9.81, MUS: 0.15, MUR: 0.025, MUSP: 0.045, E_BALL: 0.96, E_RAIL: 0.8, MU_RAIL: 0.18, VMAX: 7.4, DT: 1 / 480 };
const PB_POCKETS = (() => { const { W, H } = PB, c = 0.019, s = 0.034; return [[-c, -c, 0.07], [W / 2, -s, 0.063], [W + c, -c, 0.07], [-c, H + c, 0.07], [W / 2, H + s, 0.063], [W + c, H + c, 0.07]]; })();
const PB_SEGS = (() => {
  const { W, H } = PB, CM = 0.087, SM = 0.064, J = 0.042, segs = [];
  const add = (x1, y1, x2, y2) => segs.push([x1, y1, x2, y2]);
  // uzun bantlar (üst ve alt), ortada yan cep boşluğu
  for (const y of [0, H]) { const o = y ? 1 : -1;
    add(CM, y, W / 2 - SM, y); add(W / 2 + SM, y, W - CM, y);
    add(CM, y, CM - J * 0.7, y + o * J); add(W - CM, y, W - CM + J * 0.7, y + o * J); // köşe çeneleri
    add(W / 2 - SM, y, W / 2 - SM + 0.012, y + o * J); add(W / 2 + SM, y, W / 2 + SM - 0.012, y + o * J); } // yan cep çeneleri
  for (const x of [0, W]) { const o = x ? 1 : -1;
    add(x, CM, x, H - CM); add(x, CM, x + o * J, CM - J * 0.7); add(x, H - CM, x + o * J, H - CM + J * 0.7); }
  return segs;
})();
function poolRack() {
  const { W, H, R } = PB, b = [{ n: 0, x: W * 0.25, y: H / 2, in: false }], dx = R * 2 * Math.sqrt(3) / 2 + 0.0001, dy = R * 2 + 0.0001;
  const solids = shuffle([1, 2, 3, 4, 5, 6, 7]), stripes = shuffle([9, 10, 11, 12, 13, 14, 15]);
  const cornerA = solids.pop(), cornerB = stripes.pop(), rest = shuffle([...solids, ...stripes]);
  for (let row = 0; row < 5; row++) for (let k = 0; k <= row; k++) {
    const n = row === 2 && k === 1 ? 8 : row === 4 && k === 0 ? cornerA : row === 4 && k === 4 ? cornerB : rest.pop();
    b.push({ n, x: W * 0.75 + row * dx + (Math.random() - 0.5) * 0.0006, y: H / 2 + (k - row / 2) * dy + (Math.random() - 0.5) * 0.0006, in: false }); // gerçek diziliş gibi milimetrik boşluklar: açılışta toplar daha iyi dağılır
  }
  return b.sort((a, c) => a.n - c.n);
}
// Bir atışı baştan sona hesapla. sp: [yan, dikey] (-1..1, dikey > 0 = üstten vuruş / takip)
function poolSim(balls, ang, power, sp = [0, 0]) {
  const { R, G, MUS, MUR, MUSP, DT } = PB;
  const B = balls.map(b => ({ ...b, vx: 0, vy: 0, wx: 0, wy: 0, wz: 0, ox: b.x, oy: b.y }));
  const V = 0.25 + Math.pow(power, 1.6) * (PB.VMAX - 0.25), sx = Math.max(-1, Math.min(1, sp[0] || 0)), sy = Math.max(-1, Math.min(1, sp[1] || 0));
  const a = ang - sx * 0.012 * power; // yan falsoda beyaz hafif sapar
  const dx = Math.cos(a), dy = Math.sin(a), cue = B[0], spin = 2.1 * V / R; // oyun hissi için gerçeğinden biraz güçlü falso
  cue.vx = dx * V; cue.vy = dy * V; cue.wx = -dy * spin * sy * 0.5 * 2; cue.wy = dx * spin * sy * 0.5 * 2; cue.wz = -spin * sx * 0.5 * 2;
  // (sy=0.4 doğal yuvarlanmaya yakın; sy<0 çekme)
  const frames = [], events = [], potted = [], rails = new Set(); let first = null, t = 0, step = 0, contact = false;
  const FR = 16; // her 16 adımda bir kare (30 kare/sn)
  const snap = () => { const f = []; for (let i = 0; i < B.length; i++) { const b = B[i]; if (b.in) continue; const X = Math.round(b.x * 1000), Y = Math.round(b.y * 1000); if (X !== b.lx || Y !== b.ly || !frames.length) { f.push(i, X, Y); b.lx = X; b.ly = Y; } } frames.push(f); };
  const ev = (type, s) => { if (s > 0.02) events.push([frames.length, type, Math.round(Math.min(1, s) * 100) / 100]); };
  snap();
  while (t < 20) {
    let moving = false;
    for (const b of B) {
      if (b.in) continue;
      const ux = b.vx - R * b.wy, uy = b.vy + R * b.wx, us = Math.hypot(ux, uy), sp2 = Math.hypot(b.vx, b.vy);
      if (us > 0.002) { // kayıyor
        const k = MUS * G * DT, ax = -ux / us, ay = -uy / us;
        if (us <= 3.5 * k) { b.vx -= ux * 2 / 7; b.vy -= uy * 2 / 7; b.wx = -b.vy / R; b.wy = b.vx / R; } // tam bu adımda yuvarlanmaya geçer
        else { b.vx += ax * k; b.vy += ay * k; b.wx += 2.5 * ay * k / R; b.wy -= 2.5 * ax * k / R; }
        moving = true;
      } else if (sp2 > 0.003) { // yuvarlanıyor
        const ns = Math.max(0, sp2 - MUR * G * DT * (sp2 < 0.15 ? 1.6 : 1)); b.vx *= ns / sp2; b.vy *= ns / sp2; b.wx = -b.vy / R; b.wy = b.vx / R; moving = true;
      } else { b.vx = b.vy = b.wx = b.wy = 0; }
      if (b.wz) { const d = 2.5 * MUSP * G / R * DT; b.wz = Math.abs(b.wz) <= d ? 0 : b.wz - Math.sign(b.wz) * d; }
      b.x += b.vx * DT; b.y += b.vy * DT;
    }
    if (!moving) break;
    // top-top
    for (let i = 0; i < B.length; i++) { const p = B[i]; if (p.in) continue;
      for (let j = i + 1; j < B.length; j++) { const q = B[j]; if (q.in) continue;
        const ddx = q.x - p.x, ddy = q.y - p.y; if (Math.abs(ddx) > 2 * R || Math.abs(ddy) > 2 * R) continue;
        const d = Math.hypot(ddx, ddy); if (d >= 2 * R || d === 0) continue;
        const nx = ddx / d, ny = ddy / d, ov = 2 * R - d; p.x -= nx * ov / 2; p.y -= ny * ov / 2; q.x += nx * ov / 2; q.y += ny * ov / 2;
        const rv = (p.vx - q.vx) * nx + (p.vy - q.vy) * ny; if (rv <= 0) continue;
        const J = rv * (1 + PB.E_BALL) / 2; p.vx -= J * nx; p.vy -= J * ny; q.vx += J * nx; q.vy += J * ny;
        // atma (throw): kesik vuruşta hedef top beyazın kayma yönüne hafif çekilir
        const tx = -ny, ty = nx, rel = (p.vx - q.vx) * tx + (p.vy - q.vy) * ty, th = Math.max(-0.035, Math.min(0.035, rel * 0.02)) * J; q.vx += tx * th; q.vy += ty * th;
        if (first === null && (p.n === 0 || q.n === 0)) first = p.n === 0 ? q.n : p.n;
        contact = true; ev(0, J / 3);
      } }
    // bantlar ve çeneler
    for (const b of B) { if (b.in) continue;
      if (b.x > 0.1 && b.x < PB.W - 0.1 && b.y > 0.1 && b.y < PB.H - 0.1) continue;
      for (const [x1, y1, x2, y2] of PB_SEGS) {
        const sx2 = x2 - x1, sy2 = y2 - y1, L2 = sx2 * sx2 + sy2 * sy2, tt = Math.max(0, Math.min(1, ((b.x - x1) * sx2 + (b.y - y1) * sy2) / L2));
        const qx = x1 + sx2 * tt, qy = y1 + sy2 * tt, ddx = b.x - qx, ddy = b.y - qy, d = Math.hypot(ddx, ddy); if (d >= R || d === 0) continue;
        const nx = ddx / d, ny = ddy / d, vn = b.vx * nx + b.vy * ny; b.x = qx + nx * R; b.y = qy + ny * R; if (vn >= 0) continue;
        const tx = -ny, ty = nx; let vt = b.vx * tx + b.vy * ty;
        const vnNew = -vn * PB.E_RAIL, slip = vt - b.wz * R, Jt = -Math.sign(slip) * Math.min(Math.abs(slip) / 3.5, PB.MU_RAIL * (1 + PB.E_RAIL) * -vn);
        vt += Jt; b.wz -= 2.5 * Jt / R;
        // üst/alt falsonun bantla gelen kısmı kısmen tersine döner
        let rvx = R * b.wy, rvy = -R * b.wx; const rvn = rvx * nx + rvy * ny; rvx -= 1.45 * rvn * nx; rvy -= 1.45 * rvn * ny; b.wx = -rvy / R; b.wy = rvx / R;
        b.vx = tx * vt + nx * vnNew; b.vy = ty * vt + ny * vnNew;
        if (contact || b.n !== 0) rails.add(b.n); ev(1, -vn / 4);
      } }
    // cepler
    for (const b of B) { if (b.in) continue;
      for (let k = 0; k < PB_POCKETS.length; k++) { const [px, py, pr] = PB_POCKETS[k]; if (Math.hypot(b.x - px, b.y - py) < pr) { b.in = true; b.pk = k; potted.push([b.n, k]); events.push([frames.length, 2, Math.round(Math.min(1, 0.3 + Math.hypot(b.vx, b.vy) / 4) * 100) / 100, b.n, k]); b.vx = b.vy = 0; break; } }
      if (!b.in && (b.x < -0.08 || b.x > PB.W + 0.08 || b.y < -0.08 || b.y > PB.H + 0.08)) { b.in = true; potted.push([b.n, -1]); events.push([frames.length, 2, 0.5, b.n, -1]); }
    }
    t += DT; if (++step % FR === 0) snap();
  }
  snap();
  return { balls: B.map(({ n, x, y, in: i }) => ({ n, x: r3(x), y: r3(y), in: i })), frames, events, potted, first, rails: rails.size, contact };
}
const BILARDO = {
  ad: 'Bilardo', emoji: '🎱', min: 2, max: 2, turnSec: 45,
  init(ps) { return { ps, balls: poolRack(), turn: 0, groups: null, hand: 'kitchen', brk: true, shot: 0, ev: null, msg: null }; },
  cur: st => st.ps[st.turn],
  own: (st, p, n) => { const g = st.groups?.[p]; return g ? (g === 'duz' ? n >= 1 && n <= 7 : n >= 9 && n <= 15) : n !== 8 && n !== 0; },
  left(st, p) { const g = st.groups?.[p]; if (!g) return 7; return st.balls.filter(b => !b.in && (g === 'duz' ? b.n >= 1 && b.n <= 7 : b.n >= 9)).length; },
  onEight: (st, p) => !!st.groups && BILARDO.left(st, p) === 0,
  free(st, x, y, kitchen) { const R = PB.R; return x > R && x <= (kitchen ? PB.W * 0.25 + 1e-6 : PB.W - R) && y > R && y < PB.H - R && st.balls.every(b => b.in || b.n === 0 || Math.hypot(b.x - x, b.y - y) > 2 * R + 0.001); },
  move(st, p, mv) {
    if (st.ps[st.turn] !== p) return 'Sıra sende değil';
    const ang = +mv?.a, pw = Math.max(0.02, Math.min(1, +mv?.p || 0)); if (!isFinite(ang)) return 'Geçersiz atış';
    const sp = Array.isArray(mv.s) ? [+mv.s[0] || 0, +mv.s[1] || 0] : [0, 0]; if (Math.hypot(sp[0], sp[1]) > 1.01) return 'Geçersiz falso';
    const cue = st.balls[0], opp = st.ps[1 - st.turn], eight = BILARDO.onEight(st, p);
    if (st.hand) { const x = +mv.cx, y = +mv.cy; if (isFinite(x) && isFinite(y)) { if (!BILARDO.free(st, x, y, st.hand === 'kitchen')) return st.hand === 'kitchen' ? 'Açılışta beyaz top sol çeyrekte olmalı' : 'Beyaz topu boş bir yere koy'; cue.x = x; cue.y = y; } cue.in = false; }
    let call = null; if (eight) { call = +mv.pc; if (!Number.isInteger(call) || call < 0 || call > 5) return '8 numara için bir cep seç'; }
    const brk = st.brk, sim = poolSim(st.balls, ang, pw, sp);
    st.balls = sim.balls; st.shot++; st.brk = false;
    const pots = sim.potted.map(x => x[0]), cueIn = pots.includes(0), eightIn = pots.includes(8), objs = pots.filter(n => n && n !== 8);
    let foul = null;
    if (sim.first === null) foul = 'Hiçbir topa değmedi';
    else if (cueIn) foul = 'Beyaz top cebe girdi';
    else if (!brk && st.groups && !eight && !BILARDO.own(st, p, sim.first)) foul = sim.first === 8 ? 'Önce 8 numaraya vurdu' : 'Önce rakibin topuna vurdu';
    else if (!brk && st.groups && eight && sim.first !== 8) foul = 'Önce 8 numaraya vurmalıydı';
    else if (!brk && !st.groups && sim.first === 8) foul = 'Açık masada önce 8 numaraya vurdu';
    else if (!brk && !pots.length && sim.rails === 0) foul = 'Temastan sonra hiçbir top banda gitmedi';
    st.ev = { by: p, frames: sim.frames, events: sim.events, potted: sim.potted, foul, seq: st.shot, a: r3(ang), p: r3(pw), s: sp.map(r3), from: [r3(cue.x), r3(cue.y)], call };
    if (eightIn) {
      if (brk) { // açılışta 8 girerse masa yeniden dizilir, aynı oyuncu yeniden açar
        Object.assign(st, { balls: poolRack(), hand: 'kitchen', brk: true, groups: null }); st.ev.msg = '8 numara açılışta girdi, masa yeniden dizildi'; return; }
      const pk = sim.potted.find(x => x[0] === 8)[1], win = eight && !foul && !cueIn && pk === call;
      st.over = { rank: win ? [p, opp] : [opp, p], why: win ? '8 numarayı söylediği cebe soktu' : !eight ? '8 numara erken girdi' : cueIn ? '8 numarayla birlikte beyaz da girdi' : pk !== call ? '8 numara yanlış cebe girdi' : 'Faulle 8 numara' }; st.ev.end = st.over.why; return;
    }
    if (!st.groups && !brk && !foul && objs.length) { const g0 = objs[0] < 8 ? 'duz' : 'cizgili'; st.groups = { [p]: g0, [opp]: g0 === 'duz' ? 'cizgili' : 'duz' }; st.ev.groups = true; }
    const keep = !foul && objs.some(n => brk || !st.groups || BILARDO.own(st, p, n));
    st.hand = foul ? 'any' : false;
    if (!keep) st.turn = 1 - st.turn;
    if (cueIn || foul) { const c = st.balls[0]; c.in = false; if (cueIn) { c.x = PB.W * 0.25; c.y = PB.H / 2; for (let k = 0; k < 20 && !BILARDO.free(st, c.x, c.y); k++) { c.x = 0.2 + rint(160) / 100; c.y = 0.1 + rint(90) / 100; } } }
  },
  view(st, me) {
    const p = st.ps[st.turn];
    return { balls: st.balls, turn: p, groups: st.groups, hand: st.hand, brk: st.brk, ev: st.ev, eight: BILARDO.onEight(st, p),
      left: Object.fromEntries(st.ps.map(x => [x, BILARDO.left(st, x)])) };
  },
  leave(st, p) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; },
};
// ---------- Bilek güreşi (gerçek zamanlı: hızlı bas) ----------
const BILEK = {
  ad: 'Bilek Güreşi', emoji: '💪', min: 2, max: 2, rt: true, hz: 10,
  // Güç: A ve D'ye sırayla basınca artar; yoruldukça her basışın kazandırdığı güç azalır.
  // Güç düşünce zamanlama barı çıkar: işaret yeşil bölgedeyken boşluğa basan gücünü zirvesine yaklaştırır, yorgunluğu atar.
  PER: 2.4, QTE_MAX: 3.6, QTE_CD: 2.5, qid: 0,
  init(ps) {
    const pl = () => ({ pw: 30, peak: 30, fat: 0, k: 0, q: null, cd: 0, last: null });
    return { ps, pos: 0, wins: Object.fromEntries(ps.map(p => [p, 0])), P: Object.fromEntries(ps.map(p => [p, pl()])), phase: 'cd', t: 3, round: 1, now: 0 };
  },
  mark: t => { const u = (Math.max(0, t) / BILEK.PER) % 1; return u < 0.5 ? u * 2 : 2 - u * 2; }, // 0 → 1 → 0 sabit hızla gidip gelen işaret
  input(st, p, inp) {
    const P = st.P?.[p]; if (!P || st.phase !== 'go') return;
    const k = Math.max(0, Math.min(3, Math.floor(+inp?.k || 0))); P.k += k; // 100 ms'de en çok 3 doğru basış (saniyede ~30)
    if (inp?.q != null && P.q && !P.q.done && (inp.qi == null || +inp.qi === P.q.id)) {
      // İstemci, barı gördüğü andan bu yana geçen süreyi gönderir; gecikme payı: sunucudaki süreden en çok 0,8 sn geride olabilir
      const sv = (Date.now() - P.q.at) / 1000; let t = +inp.q; if (!isFinite(t) || t > sv + 0.05 || t < sv - 0.8) t = sv;
      const dist = Math.abs(BILEK.mark(t) - P.q.z), acc = Math.max(0, Math.min(1, 1 - dist / (2 * P.q.w))); // bölge kenarında %50, ortasında %100
      P.q.done = true; P.q.acc = Math.round(acc * 100) / 100; P.last = { acc: P.q.acc, at: st.now };
      if (acc > 0) { P.pw += (P.peak - P.pw) * acc; P.fat *= 1 - acc * 0.85; } else P.pw = Math.max(0, P.pw - 8);
      P.cd = BILEK.QTE_CD; setTimeout(() => { if (P.q?.done) P.q = null; }, 600);
    }
  },
  tick(st, dt) {
    st.now += dt;
    if (st.phase === 'cd' || st.phase === 'pause') { st.t -= dt; if (st.t <= 0) { if (st.phase === 'pause') { st.pos = 0; st.round++; for (const p of st.ps) Object.assign(st.P[p], { pw: 30, peak: 30, fat: 0, q: null, cd: 0 }); } st.phase = 'go'; st.t = 0; } return true; }
    if (st.phase !== 'go') return false;
    for (const p of st.ps) {
      const P = st.P[p], k = Math.min(P.k, 3); P.k = 0;
      P.pw = Math.min(100, P.pw + k * 4.2 * (1 - P.fat));   // basış gücü yorgunlukla azalır
      P.fat = Math.min(0.92, P.fat + k * 0.016);             // her basış yorar
      P.fat = Math.max(0, P.fat - 0.02 * dt);                // durunca çok yavaş dinlenir
      P.pw = Math.max(0, P.pw - (7 + P.pw * 0.06) * dt);     // güç kendiliğinden düşer
      if (P.pw > P.peak) P.peak = P.pw; else P.peak = Math.max(P.pw, P.peak - 1.5 * dt);
      if (P.cd > 0) P.cd -= dt;
      if (P.q && !P.q.done && (Date.now() - P.q.at) / 1000 > BILEK.QTE_MAX) { P.q.done = true; P.q.acc = 0; P.last = { acc: 0, at: st.now, miss: true }; P.cd = BILEK.QTE_CD; setTimeout(() => { if (P.q?.done) P.q = null; }, 400); }
      // güç zirvenin yarısına düşünce (ya da çok yorulunca) zamanlama barı çıkar
      if (!P.q && P.cd <= 0 && P.peak > 25 && (P.pw < P.peak * 0.65 || P.fat > 0.5)) P.q = { id: ++BILEK.qid, at: Date.now(), z: r3(0.3 + Math.random() * 0.5), w: 0.1 };
    }
    const [a, b] = st.ps, d = st.P[a].pw - st.P[b].pw;
    st.pos += d * 0.0019 * dt - Math.sign(st.pos) * 0.01 * dt; // güç farkı 50 iken yaklaşık 10 sn'de kazanılır
    if (Math.abs(st.pos) >= 1) { const w = st.pos > 0 ? a : b; st.wins[w]++; st.last = w;
      if (st.wins[w] >= 2) { st.over = { rank: [w, w === a ? b : a] }; st.phase = 'end'; } else { st.phase = 'pause'; st.t = 2.5; } }
    return true;
  },
  view(st) {
    const P = {}; for (const p of st.ps) { const x = st.P[p]; P[p] = { pw: Math.round(x.pw), peak: Math.round(x.peak), fat: Math.round(x.fat * 100) / 100, q: x.q ? { id: x.q.id, age: r3((Date.now() - x.q.at) / 1000), z: x.q.z, w: x.q.w, done: !!x.q.done, acc: x.q.acc ?? null } : null, last: x.last && st.now - x.last.at < 1.2 ? x.last : null }; }
    return { pos: r3(st.pos), wins: st.wins, phase: st.phase, t: Math.ceil(st.t), round: st.round, last: st.last || null, P, per: BILEK.PER };
  },
  leave(st, p) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; },
};
// ---------- Masa hokeyi (gerçek zamanlı · 30Hz yayın, 8 alt adımlı fizik; istemci arayı tahminle doldurur) ----------
// Masa 1 x 1.6; ilk oyuncu altta, ikinci üstte. İstemci kendi tarafını hep altta görür (ikinci oyuncu için çevrilir).
const HOK = { W: 1, H: 1.6, PR: 0.075, KR: 0.042, GOAL: 0.36, POST: 0.014, MAXV: 2.7, PADV: 9, WIN: 7 }; // biraz yavaşlatıldı (pak 3.6→2.7, tokmak 11.5→9)
const HOK_POSTS = [
  [0.5 - HOK.GOAL / 2, 0], [0.5 + HOK.GOAL / 2, 0],
  [0.5 - HOK.GOAL / 2, HOK.H], [0.5 + HOK.GOAL / 2, HOK.H],
];
const HOKEY = {
  ad: 'Masa Hokeyi', emoji: '🏒', min: 2, max: 2, rt: true, hz: 30,
  init(ps) { return { ps, k: { x: 0.5, y: 1.05, vx: 0, vy: 0 }, pd: [{ x: 0.5, y: 1.4, tx: 0.5, ty: 1.4, vx: 0, vy: 0 }, { x: 0.5, y: 0.2, tx: 0.5, ty: 0.2, vx: 0, vy: 0 }], sc: [0, 0], pause: 1.6, serve: 0, last: null, ev: null, evSeq: 0 }; },
  input(st, p, inp) { const i = st.ps.indexOf(p); if (i < 0) return; let x = +inp?.x, y = +inp?.y; if (!isFinite(x) || !isFinite(y)) return;
    if (i === 1) { x = HOK.W - x; y = HOK.H - y; } // ikinci oyuncu masayı ters görür
    const pd = st.pd[i]; pd.tx = Math.max(HOK.PR, Math.min(HOK.W - HOK.PR, x)); pd.ty = i === 0 ? Math.max(HOK.H / 2 + HOK.PR, Math.min(HOK.H - HOK.PR, y)) : Math.max(HOK.PR, Math.min(HOK.H / 2 - HOK.PR, y)); },
  tick(st, dt) {
    if (st.over) return false;
    const steps = 8, h = dt / steps, k = st.k;
    const emitEv = (t, x, y, v) => { st.evSeq = (st.evSeq || 0) + 1; st.ev = { seq: st.evSeq, t, x: r3(x), y: r3(y), v: r3(Math.min(1, v)) }; };
    for (let s = 0; s < steps; s++) {
      for (const pd of st.pd) {
        const dx = pd.tx - pd.x, dy = pd.ty - pd.y, d = Math.hypot(dx, dy);
        const ox = pd.x, oy = pd.y;
        if (d > 1e-5) {
          const step = Math.min(d, HOK.PADV * h);
          pd.x += (dx / d) * step;
          pd.y += (dy / d) * step;
        }
        const ivx = (pd.x - ox) / h, ivy = (pd.y - oy) / h;
        pd.vx = pd.vx * 0.32 + ivx * 0.68;
        pd.vy = pd.vy * 0.32 + ivy * 0.68;
      }
      if (st.pause > 0) { st.pause -= h; continue; }
      k.x += k.vx * h; k.y += k.vy * h;
      // Gerçek hava yastığı süzülmesi (çok düşük sürtünme)
      const drag = Math.pow(0.996, h * 60);
      k.vx *= drag; k.vy *= drag;
      if (Math.abs(k.y - HOK.H / 2) < HOK.PR && Math.hypot(k.vx, k.vy) < 0.08) { st.stuck = (st.stuck || 0) + h; if (st.stuck > 1.8) { k.vy = (Math.random() < 0.5 ? -1 : 1) * 0.55; st.stuck = 0; } } else st.stuck = 0;
      // Yan bantlar
      if (k.x < HOK.KR) { k.x = HOK.KR; if (k.vx < -0.15) emitEv('rail', k.x, k.y, Math.abs(k.vx) / 2.2); k.vx = Math.abs(k.vx) * 0.93; }
      if (k.x > HOK.W - HOK.KR) { k.x = HOK.W - HOK.KR; if (k.vx > 0.15) emitEv('rail', k.x, k.y, Math.abs(k.vx) / 2.2); k.vx = -Math.abs(k.vx) * 0.93; }
      // Fiziksel kale direkleri (gerçekçi direk sekmesi!)
      for (const [px, py] of HOK_POSTS) {
        const dx = k.x - px, dy = k.y - py, d = Math.hypot(dx, dy), md = HOK.KR + HOK.POST;
        if (d < md && d > 1e-6) {
          const nx = dx / d, ny = dy / d; k.x = px + nx * md; k.y = py + ny * md;
          const vn = k.vx * nx + k.vy * ny;
          if (vn < 0) { k.vx -= 1.92 * vn * nx; k.vy -= 1.92 * vn * ny; emitEv('post', px, py, Math.abs(vn) / 2.0); }
        }
      }
      const inGoal = Math.abs(k.x - HOK.W / 2) < HOK.GOAL / 2 - HOK.POST * 0.5;
      if (k.y < HOK.KR && !inGoal) { k.y = HOK.KR; if (k.vy < -0.15) emitEv('rail', k.x, k.y, Math.abs(k.vy) / 2.2); k.vy = Math.abs(k.vy) * 0.93; }
      if (k.y > HOK.H - HOK.KR && !inGoal) { k.y = HOK.H - HOK.KR; if (k.vy > 0.15) emitEv('rail', k.x, k.y, Math.abs(k.vy) / 2.2); k.vy = -Math.abs(k.vy) * 0.93; }
      // Gol kontrolü
      if (k.y < -HOK.KR || k.y > HOK.H + HOK.KR) {
        const scorer = k.y < 0 ? 0 : 1; st.sc[scorer]++; st.last = st.ps[scorer]; st.goalAt = Date.now();
        emitEv('goal', 0.5, k.y < 0 ? 0 : HOK.H, 1);
        if (st.sc[scorer] >= HOK.WIN) { st.over = { rank: [st.ps[scorer], st.ps[1 - scorer]] }; return true; }
        Object.assign(k, { x: 0.5, y: scorer === 0 ? 0.52 : 1.08, vx: 0, vy: 0 }); st.pause = 1.15; break;
      }
      // Tokmak - Pak çarpışması (yüksek hassasiyetli momentum aktarımı + sıkışma önleyici)
      for (const pd of st.pd) {
        const dx = k.x - pd.x, dy = k.y - pd.y, d = Math.hypot(dx, dy), md = HOK.PR + HOK.KR;
        if (d >= md) continue;
        const nx = d > 1e-6 ? dx / d : 0, ny = d > 1e-6 ? dy / d : (pd.y > HOK.H / 2 ? -1 : 1);
        k.x = pd.x + nx * (md + 0.001); k.y = pd.y + ny * (md + 0.001);
        const rvx = k.vx - pd.vx, rvy = k.vy - pd.vy, rv = rvx * nx + rvy * ny;
        if (rv < 0) {
          const imp = -1.86 * rv;
          k.vx += imp * nx + pd.vx * 0.14;
          k.vy += imp * ny + pd.vy * 0.14;
          if (-rv > 0.12) emitEv('hit', pd.x + nx * HOK.PR, pd.y + ny * HOK.PR, (-rv) / 2.6);
        }
        // Bant köşesine sıkışırsa paku temizce içeri iter
        if (k.x < HOK.KR) { k.x = HOK.KR; k.vx = Math.max(k.vx, 0.35); }
        if (k.x > HOK.W - HOK.KR) { k.x = HOK.W - HOK.KR; k.vx = Math.min(k.vx, -0.35); }
        const v = Math.hypot(k.vx, k.vy); if (v > HOK.MAXV) { k.vx *= HOK.MAXV / v; k.vy *= HOK.MAXV / v; }
      }
    }
    return true;
  },
  view(st) { const k = st.k; return { k: [r3(k.x), r3(k.y)], kv: [r3(k.vx), r3(k.vy)], p: st.pd.map(pd => [r3(pd.x), r3(pd.y)]), sc: st.sc, pause: st.pause > 0, last: st.last, win: HOK.WIN, ev: st.ev }; },
  leave(st, p) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; },
};
// ---------- Satranç ----------
// Kare numarası = sıra*8 + sütun (a1 = 0, h8 = 63). Taşlar 'wK', 'bP' gibi. ps[0] beyaz.
const SAT_N = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]], SAT_D = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const SAT_TR = { K: 'Ş', Q: 'V', R: 'K', B: 'F', N: 'A' };
const satAt = (f, r) => f >= 0 && f < 8 && r >= 0 && r < 8 ? r * 8 + f : -1;
const satSq = s => 'abcdefgh'[s % 8] + ((s >> 3) + 1);
function satAttacked(b, sq, by) {
  const f = sq % 8, r = sq >> 3, pr = by === 'w' ? r - 1 : r + 1;
  for (const df of [-1, 1]) { const s = satAt(f + df, pr); if (s >= 0 && b[s] === by + 'P') return true; }
  for (const [df, dr] of SAT_N) { const s = satAt(f + df, r + dr); if (s >= 0 && b[s] === by + 'N') return true; }
  for (const [df, dr] of SAT_D) {
    const s = satAt(f + df, r + dr); if (s >= 0 && b[s] === by + 'K') return true;
    const diag = df && dr; let x = f + df, y = r + dr;
    while (x >= 0 && x < 8 && y >= 0 && y < 8) { const p = b[y * 8 + x]; if (p) { if (p[0] === by && (p[1] === 'Q' || p[1] === (diag ? 'B' : 'R'))) return true; break; } x += df; y += dr; }
  }
  return false;
}
function satPseudo(st, side) {
  const b = st.b, ms = [], opp = side === 'w' ? 'b' : 'w';
  for (let s = 0; s < 64; s++) {
    const p = b[s]; if (!p || p[0] !== side) continue; const f = s % 8, r = s >> 3, t = p[1], add = (to, x) => ms.push({ f: s, t: to, ...x });
    if (t === 'P') {
      const d = side === 'w' ? 1 : -1, last = side === 'w' ? 7 : 0, push = (to, x) => { if ((to >> 3) === last) for (const q of 'QRBN') add(to, { ...x, promo: q }); else add(to, x); };
      const one = satAt(f, r + d);
      if (one >= 0 && !b[one]) { push(one); const two = satAt(f, r + 2 * d); if (r === (side === 'w' ? 1 : 6) && !b[two]) add(two, { dbl: 1 }); }
      for (const df of [-1, 1]) { const c = satAt(f + df, r + d); if (c < 0) continue; if (b[c] && b[c][0] === opp) push(c); else if (c === st.ep) add(c, { ep: 1 }); }
    } else if (t === 'N' || t === 'K') {
      for (const [df, dr] of t === 'N' ? SAT_N : SAT_D) { const to = satAt(f + df, r + dr); if (to >= 0 && (!b[to] || b[to][0] === opp)) add(to); }
      if (t === 'K' && s === (side === 'w' ? 4 : 60) && !satAttacked(b, s, opp)) {
        if (st.castle[side + 'K'] && !b[s + 1] && !b[s + 2] && b[s + 3] === side + 'R' && !satAttacked(b, s + 1, opp) && !satAttacked(b, s + 2, opp)) add(s + 2, { castle: 'K' });
        if (st.castle[side + 'Q'] && !b[s - 1] && !b[s - 2] && !b[s - 3] && b[s - 4] === side + 'R' && !satAttacked(b, s - 1, opp) && !satAttacked(b, s - 2, opp)) add(s - 2, { castle: 'Q' });
      }
    } else {
      for (const [df, dr] of SAT_D) {
        if (t === 'B' && !(df && dr) || t === 'R' && df && dr) continue;
        let x = f + df, y = r + dr;
        while (x >= 0 && x < 8 && y >= 0 && y < 8) { const to = y * 8 + x; if (b[to]) { if (b[to][0] === opp) add(to); break; } add(to); x += df; y += dr; }
      }
    }
  }
  return ms;
}
function satApply(b, m, side) {
  const nb = b.slice(), p = nb[m.f]; nb[m.f] = null;
  if (m.ep) nb[m.t + (side === 'w' ? -8 : 8)] = null;
  nb[m.t] = m.promo ? side + m.promo : p;
  if (m.castle === 'K') { nb[m.f + 1] = nb[m.f + 3]; nb[m.f + 3] = null; }
  if (m.castle === 'Q') { nb[m.f - 1] = nb[m.f - 4]; nb[m.f - 4] = null; }
  return nb;
}
const satLegal = (st, side) => satPseudo(st, side).filter(m => { const nb = satApply(st.b, m, side); return !satAttacked(nb, nb.indexOf(side + 'K'), side === 'w' ? 'b' : 'w'); });
function satNoMaterial(b) { // mat yapacak taş kalmadı: K-K, K+F/A - K, aynı renk kareli filler
  const rest = b.map((p, s) => p && p[1] !== 'K' ? [p, s] : null).filter(Boolean);
  if (rest.some(([p]) => 'PQR'.includes(p[1]))) return false;
  if (rest.length <= 1) return true;
  return rest.every(([p]) => p[1] === 'B') && new Set(rest.map(([, s]) => ((s >> 3) + s) % 2)).size === 1;
}
const SATRANC = {
  ad: 'Satranç', emoji: '♟️', min: 2, max: 2, turnSec: 150,
  init(ps) {
    const b = Array(64).fill(null), back = 'RNBQKBNR';
    for (let f = 0; f < 8; f++) { b[f] = 'w' + back[f]; b[8 + f] = 'wP'; b[48 + f] = 'bP'; b[56 + f] = 'b' + back[f]; }
    const st = { ps, b, side: 'w', castle: { wK: 1, wQ: 1, bK: 1, bQ: 1 }, ep: -1, half: 0, hist: [], last: null, rep: {}, offer: null, cap: { w: [], b: [] }, ev: null };
    st.rep[SATRANC.key(st)] = 1; return st;
  },
  key: st => st.b.map(p => p || '-').join('') + st.side + Object.entries(st.castle).filter(([, v]) => v).map(([k]) => k).join('') + st.ep,
  sideOf: (st, p) => st.ps[0] === p ? 'w' : st.ps[1] === p ? 'b' : null,
  cur: st => st.ps[st.side === 'w' ? 0 : 1],
  move(st, p, mv) {
    const me = SATRANC.sideOf(st, p); if (!me) return 'Bu oyunda değilsin';
    const other = st.ps[me === 'w' ? 1 : 0];
    if (mv?.resign) { st.over = { rank: [other, p], forfeit: p, why: 'Rakip pes etti' }; return; }
    if (mv?.draw === 'offer') { if (st.offer) return 'Zaten bir beraberlik teklifi var'; st.offer = p; st.ev = { offer: p }; return; }
    if (mv?.draw === 'accept') { if (!st.offer || st.offer === p) return 'Kabul edilecek teklif yok'; st.over = { rank: [st.ps[0], st.ps[1]], draw: true, why: 'Anlaşmalı beraberlik' }; return; }
    if (mv?.draw === 'decline') { if (!st.offer || st.offer === p) return 'Reddedilecek teklif yok'; st.offer = null; st.ev = { declined: p }; return; }
    if (st.side !== me) return 'Sıra sende değil';
    const f = mv?.f | 0, t = mv?.t | 0, pr = String(mv?.promo || 'Q').toUpperCase(), promo = 'QRBN'.includes(pr) && pr.length === 1 ? pr : 'Q';
    const legal = satLegal(st, me), m = legal.find(x => x.f === f && x.t === t && (!x.promo || x.promo === promo));
    if (!m) return 'Bu hamle olmaz';
    const piece = st.b[f], took = m.ep ? (me === 'w' ? 'bP' : 'wP') : st.b[t];
    // Kısa notasyon (Türkçe harflerle): aynı kareye gidebilen ikinci taş varsa çıkış sütunu/sırası eklenir
    let san;
    if (m.castle) san = m.castle === 'K' ? 'O-O' : 'O-O-O';
    else if (piece[1] === 'P') san = (took ? 'abcdefgh'[f % 8] + 'x' : '') + satSq(t) + (m.promo ? '=' + SAT_TR[m.promo] : '');
    else {
      const twins = legal.filter(x => x.t === t && x.f !== f && st.b[x.f] === piece);
      const dis = !twins.length ? '' : twins.every(x => x.f % 8 !== f % 8) ? 'abcdefgh'[f % 8] : twins.every(x => x.f >> 3 !== f >> 3) ? String((f >> 3) + 1) : satSq(f);
      san = SAT_TR[piece[1]] + dis + (took ? 'x' : '') + satSq(t);
    }
    st.b = satApply(st.b, m, me);
    if (took) st.cap[me].push(took[1]);
    if (piece[1] === 'K') st.castle[me + 'K'] = st.castle[me + 'Q'] = 0;
    for (const [sq, k] of [[0, 'wQ'], [7, 'wK'], [56, 'bQ'], [63, 'bK']]) if (f === sq || t === sq) st.castle[k] = 0;
    st.ep = m.dbl ? (f + t) / 2 : -1;
    st.half = piece[1] === 'P' || took ? 0 : st.half + 1;
    st.side = me === 'w' ? 'b' : 'w'; st.offer = null;
    const k = SATRANC.key(st); st.rep[k] = (st.rep[k] || 0) + 1;
    const replies = satLegal(st, st.side), check = satAttacked(st.b, st.b.indexOf(st.side + 'K'), me);
    san += check ? (replies.length ? '+' : '#') : '';
    st.hist.push(san); st.last = { f, t }; st.ev = { by: p, san, took: took ? took[1] : null, check };
    if (!replies.length) st.over = check ? { rank: [p, other], why: 'Şah mat' } : { rank: [p, other], draw: true, why: 'Pat' };
    else if (st.half >= 100) st.over = { rank: [p, other], draw: true, why: '50 hamle kuralı' };
    else if (st.rep[k] >= 3) st.over = { rank: [p, other], draw: true, why: 'Üç kez aynı konum' };
    else if (satNoMaterial(st.b)) st.over = { rank: [p, other], draw: true, why: 'Mat edecek taş kalmadı' };
  },
  view(st, me) {
    const side = SATRANC.sideOf(st, me), turn = SATRANC.cur(st), legal = {};
    if (side && side === st.side && !st.over) for (const m of satLegal(st, side)) (legal[m.f] ||= []).includes(m.t) || legal[m.f].push(m.t);
    const inCheck = satAttacked(st.b, st.b.indexOf(st.side + 'K'), st.side === 'w' ? 'b' : 'w');
    return { b: st.b, side: st.side, turn, white: st.ps[0], black: st.ps[1], my: side, legal, last: st.last, check: inCheck ? st.b.indexOf(st.side + 'K') : -1, hist: st.hist, cap: st.cap, offer: st.offer, ev: st.ev, why: st.over?.why || null };
  },
  leave(st, p) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; },
};
// ---------- Okey ----------
// 106 taş: 4 renk × 1-13 × 2 + 2 sahte okey. Gösterge açılır; göstergenin bir fazlası (aynı renk, 13'ten sonra 1) okeydir ve her taşın yerine geçer.
// Sahte okey, okeyin gerçek değeri olarak kullanılır. Bitirmek: 14 taşın hepsi per (aynı renk sıralı 3+, 12-13-1 olur) ya da
// aynı sayı farklı renk 3-4'lü gruplara girer veya 7 çift olur. Diziliş kontrolü sunucuda otomatik yapılır.
const OKEY_RENK = ['Sarı', 'Mavi', 'Siyah', 'Kırmızı'];
const okTile = id => id >= 104 ? { id, f: 1 } : { id, c: Math.floor(id / 26), n: Math.floor((id % 26) / 2) + 1 };
function okeyCover(codes, W) { // codes: [renk*13 + (sayı-1)] listesi; W: okey (joker) sayısı. Gruplara girebilen en çok taş sayısı
  const cnt = Array(52).fill(0); for (const c of codes) cnt[c]++;
  const memo = new Map();
  const go = w => {
    let i = cnt.findIndex(x => x > 0); if (i < 0) return 0;
    const key = cnt.join('') + ':' + w; if (memo.has(key)) return memo.get(key);
    let best = 0; cnt[i]--; best = go(w); cnt[i]++; // bu taş boşta kalsın
    const col = Math.floor(i / 13), n = i % 13;
    // Aynı sayı, farklı renk (3-4)
    const others = [0, 1, 2, 3].filter(c => c !== col);
    for (let mask = 0; mask < 8; mask++) {
      const pick = others.filter((_, k) => mask >> k & 1); if (pick.some(c => !cnt[c * 13 + n])) continue;
      for (let jw = 0; jw <= w; jw++) { const size = 1 + pick.length + jw; if (size < 3 || size > 4) continue;
        cnt[i]--; pick.forEach(c => cnt[c * 13 + n]--); const v = size + go(w - jw); cnt[i]++; pick.forEach(c => cnt[c * 13 + n]++); if (v > best) best = v; }
    }
    // Per: aynı renk ardışık; i taşı serinin içinde. Değer 0-12, 13 = 1'in 13'ten sonraki hali
    for (const pos of n === 0 ? [0, 13] : [n]) for (let s = Math.max(0, pos - 12); s <= pos; s++) {
      const walk = (v, w2, len) => {
        if (v > 13 || v === 13 && s === 0) return;
        const real = v === 13 ? col * 13 : col * 13 + v, opts = [];
        if (v === pos) opts.push('i'); else { if (cnt[real] > 0) opts.push('r'); if (w2 > 0) opts.push('w'); }
        for (const o of opts) {
          if (o === 'r') cnt[real]--; if (o === 'i') cnt[i]--;
          const ww = o === 'w' ? w2 - 1 : w2, L = len + 1;
          if (L >= 3 && v >= pos) { const val = L + go(ww); if (val > best) best = val; }
          walk(v + 1, ww, L);
          if (o === 'r') cnt[real]++; if (o === 'i') cnt[i]++;
        }
      };
      walk(s, w, 0);
    }
    memo.set(key, best); return best;
  };
  return go(W);
}
function okeyPairs(codes, W) { const c = {}; for (const x of codes) c[x] = (c[x] || 0) + 1; let p = 0, single = 0; for (const v of Object.values(c)) { p += v >> 1; single += v & 1; } const j = Math.min(W, single); return p + j + Math.floor((W - j) / 2); }
const OKEY = {
  ad: 'Okey', emoji: '🀄', min: 2, max: 4, turnSec: 50,
  init(ps) {
    const ids = shuffle([...Array(106).keys()]);
    const gost = ids.splice(ids.findIndex(id => id < 104), 1)[0], g = okTile(gost), okey = { c: g.c, n: g.n === 13 ? 1 : g.n + 1 };
    const hands = Object.fromEntries(ps.map((p, k) => [p, ids.splice(0, k === 0 ? 15 : 14)]));
    return { ps, deck: ids, hands, disc: Object.fromEntries(ps.map(p => [p, []])), gost, okey, turn: 0, phase: 'discard', ev: null };
  },
  cur: st => st.ps[st.turn],
  isOkey: (st, t) => !t.f && t.c === st.okey.c && t.n === st.okey.n,
  eval(st, ids) { // [kaplanan, çift sayısı]
    const codes = [], W = ids.filter(id => OKEY.isOkey(st, okTile(id))).length;
    for (const id of ids) { const t = okTile(id); if (OKEY.isOkey(st, t)) continue; const v = t.f ? st.okey : t; codes.push(v.c * 13 + v.n - 1); }
    return [okeyCover(codes, W), okeyPairs(codes, W)];
  },
  prevOf: (st, i) => st.ps[(i - 1 + st.ps.length) % st.ps.length],
  move(st, p, mv) {
    const i = st.ps.indexOf(p); if (i !== st.turn) return 'Sıra sende değil';
    const hand = st.hands[p];
    if (mv?.draw) {
      if (st.phase !== 'draw') return 'Önce bir taş at';
      if (mv.draw === 'left') { const pile = st.disc[OKEY.prevOf(st, i)]; if (!pile.length) return 'Solunda taş yok'; hand.push(pile.pop()); st.ev = { by: p, took: hand[hand.length - 1] }; }
      else { if (!st.deck.length) return 'Ortada taş kalmadı'; hand.push(st.deck.shift()); st.ev = { by: p, drew: 1 }; }
      st.phase = 'discard'; st.drawn = hand[hand.length - 1]; return;
    }
    const id = mv?.discard ?? mv?.finish; if (typeof id !== 'number' || !hand.includes(id)) return 'Bu taş elinde yok';
    if (st.phase !== 'discard') return 'Önce taş çek';
    const rest = hand.filter(x => x !== id);
    if (mv.finish !== undefined) {
      const [cov, pairs] = OKEY.eval(st, rest);
      if (cov < rest.length && pairs < 7) return `Elin bitmiyor: ${Math.min(rest.length - cov, 14 - 2 * pairs)} taş açıkta kalıyor`;
      st.hands[p] = rest; st.disc[p].push(id);
      const others = st.ps.filter(x => x !== p).map(x => [x, OKEY.eval(st, st.hands[x])[0]]).sort((a, b) => b[1] - a[1]);
      st.over = { rank: [p, ...others.map(([x]) => x)], why: `${pairs >= 7 && cov < rest.length ? 'Çifteden' : 'Seriyle'} bitti${OKEY.isOkey(st, okTile(id)) ? ', okey atılarak' : ''}` };
      st.win = { by: p, hand: rest, pairs: pairs >= 7 && cov < rest.length }; return;
    }
    st.hands[p] = rest; st.disc[p].push(id); st.ev = { by: p, threw: id }; st.drawn = null;
    st.turn = (st.turn + 1) % st.ps.length; st.phase = 'draw';
    if (!st.deck.length) { // ortadaki taşlar bitti: el berabere, en çok taşı dizili olan önde
      const r = st.ps.map(x => [x, OKEY.eval(st, st.hands[x])[0]]).sort((a, b) => b[1] - a[1]);
      st.over = { rank: r.map(([x]) => x), draw: r[0][1] === r[1][1], why: 'Ortada taş kalmadı' };
    }
  },
  view(st, me) {
    const i = st.ps.indexOf(me), T = okTile;
    return { turn: st.ps[st.turn], phase: st.phase, deck: st.deck.length, gost: T(st.gost), okey: st.okey,
      hand: i >= 0 ? st.hands[me].map(T) : null, drawn: i >= 0 ? st.drawn ?? null : null,
      counts: Object.fromEntries(st.ps.map(p => [p, st.hands[p].length])),
      disc: Object.fromEntries(st.ps.map(p => [p, { top: st.disc[p].length ? T(st.disc[p][st.disc[p].length - 1]) : null, n: st.disc[p].length }])),
      left: i >= 0 ? OKEY.prevOf(st, i) : null, ev: st.ev ? { ...st.ev, threw: st.ev.threw !== undefined ? T(st.ev.threw) : undefined, took: st.ev.took !== undefined ? T(st.ev.took) : undefined } : null,
      win: st.win ? { by: st.win.by, hand: st.win.hand.map(T), pairs: st.win.pairs } : null, why: st.over?.why || null };
  },
  leave(st, p) {
    if (st.ps.length <= 2) { st.over = { rank: [...st.ps.filter(x => x !== p), p], forfeit: p }; return; }
    const i = st.ps.indexOf(p); st.deck.push(...st.hands[p]); delete st.hands[p]; st.ps.splice(i, 1);
    st.deck.push(...st.disc[p]); delete st.disc[p]; st.deck = shuffle(st.deck);
    if (i < st.turn) st.turn--; else if (i === st.turn) { st.turn %= st.ps.length; st.phase = st.hands[st.ps[st.turn]].length > 14 ? 'discard' : 'draw'; }
    st.ev = { left: p };
  },
};
const ARENA_GAMES = { bilardo: BILARDO, dart: DART, pisti: PISTI, kart: KART, bilek: BILEK, hokey: HOKEY, asmaca: ASMACA, satranc: SATRANC, okey: OKEY };
// ---------- Lobi yönetimi ----------
const arenaInVoice = (ch, n) => [...(voice.get(ch)?.values() || [])].includes(n);
function arenaView(L, viewer) {
  const E = ARENA_GAMES[L.game];
  return { id: L.id, ch: L.ch, sv: L.sv, game: L.game, ad: E.ad, emoji: E.emoji, min: E.min, max: E.max, rt: !!E.rt, host: L.host, players: L.players, state: L.state, at: L.at,
    watchers: io.sockets.adapter.rooms.get('ar:' + L.id)?.size || 0, g: L.st ? E.view(L.st, viewer) : null, ps: L.st?.ps || null, res: L.res || null, rematch: L.rematch || [], turnAt: L.turnAt || null, turnSec: E.turnSec || null, seq: L.seq };
}
const arenaSummary = L => ({ id: L.id, game: L.game, ad: ARENA_GAMES[L.game].ad, emoji: ARENA_GAMES[L.game].emoji, host: L.host, players: L.players, max: ARENA_GAMES[L.game].max, state: L.state });
// Odalar listesinde oyun simgesi: odayı görebilen herkese hangi oyunların açık olduğu
const arenaRoomOf = ch => [...arenas.values()].filter(L => L.ch === ch).map(L => ({ game: L.game, state: L.state }));
function arenaRoomsFor(n) { const o = {}; for (const L of arenas.values()) { if (o[L.ch]) continue; const f = findChannel(L.ch); if (f && (f.s.public || f.s.members.includes(n)) && seesChannel(f.s, f.c, n)) o[L.ch] = arenaRoomOf(L.ch); } return o; }
const arenaRoomSig = new Map();
function arenaPushCh(ch) {
  const list = [...arenas.values()].filter(L => L.ch === ch).map(arenaSummary);
  io.to('v:' + ch).to('arch:' + ch).emit('arenaCh', { ch, lobbies: list });
  const g = arenaRoomOf(ch), sig = JSON.stringify(g);
  if (arenaRoomSig.get(ch) !== sig) { arenaRoomSig.set(ch, sig); if (!g.length) arenaRoomSig.delete(ch);
    const f = findChannel(ch); if (f) { const who = f.s.public ? [...new Set(online.values())] : membersOf(f.s); for (const n of who) if (seesChannel(f.s, f.c, n)) io.to('user:' + n).emit('arenaRoom', { ch, g }); } }
}
function arenaPush(L) {
  L.seq = (L.seq || 0) + 1;
  for (const sid of io.sockets.adapter.rooms.get('ar:' + L.id) || []) io.to(sid).emit('arena', arenaView(L, online.get(sid)));
}
function arenaCardUpdate(L) {
  const list = db.messages[L.ch]; const m = L.msg && list?.find(x => x.id === L.msg); if (!m) return;
  m.arena = { ...m.arena, state: L.state, players: L.res && L.state !== 'play' && L.state !== 'lobby' ? [...L.res.rank] : [...L.players], winner: L.res?.rank?.[0] || null, draw: !!L.res?.draw, gone: !arenas.has(L.id) };
  save(); io.to(L.ch).emit('update', { channelId: L.ch, msg: m });
}
// Elo: sıralamadaki her ikili karşılaştırma ayrı maç sayılır
function arenaRate(game, rank, draw) {
  const R = n => { const u = db.users[n]; const a = ((u.arena ||= {})[game] ||= { r: 1000, w: 0, l: 0, d: 0, p: 0 }); return a; };
  const before = Object.fromEntries(rank.map(n => [n, R(n).r])), delta = Object.fromEntries(rank.map(n => [n, 0])), K = 32 / Math.max(1, rank.length - 1);
  for (let i = 0; i < rank.length; i++) for (let j = i + 1; j < rank.length; j++) {
    const a = rank[i], b = rank[j], ea = 1 / (1 + 10 ** ((before[b] - before[a]) / 400)), sa = draw ? 0.5 : 1;
    delta[a] += K * (sa - ea); delta[b] -= K * (sa - ea);
  }
  for (const n of rank) { const a = R(n); a.r = Math.max(100, Math.round(a.r + delta[n])); a.p++; delta[n] = Math.round(delta[n]); }
  if (draw) for (const n of rank) R(n).d++; else { R(rank[0]).w++; for (const n of rank.slice(1)) R(n).l++; }
  arenaTopCache = null; return delta;
}
function arenaFinish(L) {
  const E = ARENA_GAMES[L.game], o = L.st.over, rank = o.rank.filter(n => db.users[n]);
  const delta = rank.length >= 2 ? arenaRate(L.game, rank, !!o.draw) : {};
  for (const n of rank) { addXp(n, n === rank[0] && !o.draw ? 30 : 10, 'arena', null, null); gorevIlerle(n, 'arena'); STAT.me(n, 'ar:' + E.ad + ':o'); if (n === rank[0] && !o.draw) STAT.me(n, 'ar:' + E.ad + ':w'); }
  L.state = 'end'; L.res = { rank, draw: !!o.draw, delta, forfeit: o.forfeit || null, why: o.why || null }; L.rematch = []; L.endAt = Date.now();
  save(); arenaPush(L); arenaPushCh(L.ch); arenaCardUpdate(L);
  pushUsers();
}
function arenaStart(L) {
  const E = ARENA_GAMES[L.game];
  L.st = E.init(shuffle([...L.players])); L.state = 'play'; L.res = null; L.rematch = []; L.turnAt = Date.now(); L.away = {};
  arenaPush(L); arenaPushCh(L.ch); arenaCardUpdate(L);
}
function arenaMove(L, n, mv) {
  const E = ARENA_GAMES[L.game]; if (L.state !== 'play' || !L.st.ps.includes(n)) return 'Bu oyunda değilsin';
  const err = E.move(L.st, n, mv); if (err) return err;
  L.turnAt = Date.now();
  if (L.st.over) arenaFinish(L); else arenaPush(L);
}
function arenaDrop(L, n, why) {
  const E = ARENA_GAMES[L.game];
  if (L.state === 'play' && L.st.ps.includes(n)) { E.leave(L.st, n); L.players = L.players.filter(x => x !== n); if (L.st.over) { L.st.over.forfeit ||= n; arenaFinish(L); } else { L.turnAt = Date.now(); arenaPush(L); } }
  else { L.players = L.players.filter(x => x !== n); L.rematch = (L.rematch || []).filter(x => x !== n); }
  if (L.host === n) L.host = L.players[0] || null;
  if (!L.players.length && L.state !== 'play') { arenas.delete(L.id); io.to('ar:' + L.id).emit('arenaGone', { id: L.id, why: why || 'Lobi kapandı' }); arenaCardUpdate({ ...L, state: L.res ? 'end' : 'closed' }); }
  else { arenaPush(L); arenaCardUpdate(L); }
  arenaPushCh(L.ch);
}
// Saniyede bir: odadan çıkanlar (45 sn içinde dönmezse oyundan düşer), sırasını bekletenler, eski lobiler
setInterval(() => {
  const now = Date.now();
  for (const L of [...arenas.values()]) {
    if (!findChannel(L.ch)) { arenas.delete(L.id); continue; }
    for (const n of [...L.players]) {
      if (arenaInVoice(L.ch, n)) { if (L.away?.[n]) delete L.away[n]; continue; }
      if (L.state !== 'play') { arenaDrop(L, n, 'Odadan ayrıldı'); continue; }
      (L.away ||= {})[n] ||= now; if (now - L.away[n] > 45e3) arenaDrop(L, n, 'Odadan ayrıldı');
    }
    if (!arenas.has(L.id)) continue;
    const E = ARENA_GAMES[L.game];
    if (L.state === 'play' && !E.rt && E.turnSec && now - (L.turnAt || now) > (E.turnSec + 15) * 1000) { const c = E.cur(L.st); if (c) { io.to('ar:' + L.id).emit('arenaNote', { id: L.id, text: `${c} uzun süre oynamadı, oyundan düştü` }); arenaDrop(L, c, 'Süre doldu'); } }
    if (L.state === 'end' && now - L.endAt > 10 * 60e3) { for (const n of [...L.players]) arenaDrop(L, n, 'Lobi kapandı'); arenas.delete(L.id); }
    if (L.state === 'lobby' && now - L.at > 60 * 60e3) { for (const n of [...L.players]) arenaDrop(L, n, 'Lobi uzun süre başlamadı'); }
  }
}, 1000);
// Gerçek zamanlı oyunlar (60Hz akıcı hokey, 10Hz bilek güreşi)
{ let lastRt = Date.now(), acc10 = 0, acc30 = 0;
  setInterval(() => {
    const now = Date.now(), dt = Math.min(0.05, (now - lastRt) / 1000); lastRt = now;
    acc10 += dt; const slow10 = acc10 >= 0.1; if (slow10) acc10 = 0;
    acc30 += dt; const tick30 = acc30 >= 0.031, dt30 = Math.min(0.06, acc30); if (tick30) acc30 = 0; // geçen gerçek süre kadar ilerle (oyun hızı yayın sıklığına bağlı kalmasın)
    for (const L of arenas.values()) {
      const E = ARENA_GAMES[L.game]; if (!E.rt || L.state !== 'play') continue;
      if (E.hz === 10 && !slow10) continue;
      if (E.hz === 30 && !tick30) continue;
      E.tick(L.st, E.hz === 10 ? 0.1 : E.hz === 30 ? dt30 : dt);
      io.to('ar:' + L.id).volatile.emit('arT', { id: L.id, g: E.view(L.st) });
      if (L.st.over) arenaFinish(L);
    }
  }, 16);
}
// Genel sıralama: her oyundaki (puan - 1000) toplamı + oynanan maç başına 2 (en az 3 maç oynamış olanlar)
let arenaTopCache = null;
function arenaOverall() {
  if (arenaTopCache && Date.now() - arenaTopCache.t < 60e3) return arenaTopCache.list;
  const list = Object.values(db.users).filter(u => u.arena && !u.bot).map(u => { let pts = 0, p = 0, w = 0; for (const a of Object.values(u.arena)) { pts += a.r - 1000; p += a.p; w += a.w; } return { name: u.name, pts: Math.round(pts + p * 2), p, w }; })
    .filter(x => x.p >= 3).sort((a, b) => b.pts - a.pts || b.w - a.w);
  arenaTopCache = { t: Date.now(), list }; return list;
}
const arenaChampions = () => new Set(arenaOverall().slice(0, 10).filter(x => x.pts > 0).map(x => x.name));
// Güncelleme sırasında sıra tabanlı oyunlar kaybolmasın
function arenaSave() {
  try { const o = [...arenas.values()].filter(L => !ARENA_GAMES[L.game].rt || L.state !== 'play').map(L => ({ ...L, away: {} })); fs.writeFileSync(ARENA_FILE, JSON.stringify({ at: Date.now(), l: o })); } catch (e) { console.error('arena kaydı', e.message); }
}
try { const j = JSON.parse(fs.readFileSync(ARENA_FILE, 'utf8')); if (Date.now() - j.at < 15 * 60e3) for (const L of j.l) { if (ARENA_GAMES[L.game]) { L.turnAt = Date.now(); arenas.set(L.id, L); } } fs.unlinkSync(ARENA_FILE); } catch {}

function gracefulShutdown(why = 'güncelleme') {
  if (shuttingDown) return; shuttingDown = true;
  console.log('Sunucu düzgün kapanıyor:', why);
  try {
    const o = {}, ses = {}, bagli = [...botConns].filter(([, set]) => set.size).map(([id]) => id);
    for (const [k, v] of botSessions) o[k] = { app: v.app, seq: v.seq };
    for (const [, v] of botVoice) (ses[v.appId] ||= []).includes(v.ch) || ses[v.appId].push(v.ch);
    for (const id of bagli) gwLog(db.apps?.[id], 'guncelleme');
    fs.writeFileSync(GW_SESS_FILE, JSON.stringify({ at: Date.now(), s: o, ses, bagli }));
  } catch (e) { console.error('Bot oturumları yazılamadı:', e.message); }
  // Kullanıcılara: birkaç saniyelik kesinti (uygulama "güncelleniyor" der, sesli oda kendiliğinden geri bağlanır)
  try { io.emit('serverRestart', { ms: 5000 }); } catch {}
  try { fs.writeFileSync(VARLIK_FILE, JSON.stringify({ at: Date.now(), l: presenceList0() })); } catch {}
  // Botlara: op 7 = yeniden bağlan (oturum korunur), 1012 = sunucu yeniden başlıyor
  // bekle: eski kütüphaneler (ve Node 22'deki kanka.js 1.10 öncesi) ilk denemesi boşa giderse bir daha denemiyordu; bu yüzden ilk deneme
  // sunucu kesin açılmış olacağı ana (son güncellemelerin kesinti süresine göre) bırakılır. ilkDeneme: 1.11+ (başarısızsa kendisi tekrar dener).
  const bekle = gwBekleMs();
  for (const set of botConns.values()) for (const conn of set) { gwSend(conn, { op: 7, d: { bekle, ilkDeneme: 4000, sebep: 'Sunucu güncelleniyor' } }); try { conn.ws.close(1012, 'Sunucu güncelleniyor, birkaç saniye sonra yeniden bağlan'); } catch {} }
  try { flushDb(); } catch (e) { console.error('Kapanışta kayıt:', e.message); }
  STAT.close(); arenaSave();
  setTimeout(() => process.exit(0), 700);
}
// Güncelleyici sunucuyu öldürmeden önce bunu çağırır (sadece bu bilgisayardan, anahtarla)
const KAPAT_KEY_FILE = path.join(DATA_DIR, 'kapat.anahtar');
let kapatKey = ''; try { kapatKey = fs.readFileSync(KAPAT_KEY_FILE, 'utf8').trim(); } catch {}
if (!kapatKey) { kapatKey = crypto.randomBytes(24).toString('hex'); try { fs.writeFileSync(KAPAT_KEY_FILE, kapatKey); } catch {} }
app.post('/api/_kapat', (req, res) => {
  const ip = req.socket.remoteAddress || '';
  if (!/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) || req.get('x-kapat-anahtar') !== kapatKey) return res.status(404).end();
  res.json({ ok: true }); setTimeout(() => gracefulShutdown('güncelleyici'), 50);
});
// Güncelleyici yeniden başlatmak için sakin bir an bekler: seste kimse yokken (sadece bu bilgisayardan, anahtarla)
app.get('/api/_durum', (req, res) => {
  const ip = req.socket.remoteAddress || '';
  if (!/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) || req.get('x-kapat-anahtar') !== kapatKey) return res.status(404).end();
  let ses = 0; for (const [, m] of voice) ses += m.size;
  res.json({ ses, bagli: io.engine.clientsCount });
});
// ---- Oda yönetimi: kullanıcı arayüzü ve Bot API aynı kuralları kullanır ----
const CH_TYPE_IN = { text: 'text', yazi: 'text', yazili: 'text', 'yazılı': 'text', voice: 'voice', ses: 'voice', sesli: 'voice', stage: 'stage', sahne: 'stage', forum: 'forum' };
const SLOW_OK = [0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 3600];
function chBotView(s, c, bot) {
  return { id: c.id, ad: c.name, tur: c.type || 'text', konu: c.topic || '', kategori: c.cat || null, sunucu: s.id, ozel: everyoneDenied(ovOf(s, c), 'view'),
    yavasMod: c.slow || 0, limit: c.limit || 0, kategoriyleEsit: !!(c.sync && c.cat), izinAyarlari: ovView(ovOf(s, c)), ...(bot ? { yazabilir: chPerm(s, c, bot, 'send') } : {}) };
}
function chEvent(s, t, c) { // botlara oda olayları: ODA_OLUSTU / ODA_GUNCELLENDI / ODA_SILINDI
  if (!s || s.public) return;
  for (const n of botsOfSrv(s)) { const a = appOf(n); if (!a || a.killed) continue;
    if (t === 'ODA_SILINDI') gwDispatch(a.id, t, { id: c.id, sunucu: s.id }); else if (seesChannel(s, c, a.bot)) gwDispatch(a.id, t, chBotView(s, c, a.bot)); }
}
function placeInCat(s, c, k) { // odayı kategorinin (ya da kategorisizlerin) sonuna taşı
  s.channels = s.channels.filter(x => !sameObj(x, c));
  const last = s.channels.map(x => x.cat || null).lastIndexOf(k?.id || null);
  if (last >= 0) s.channels.splice(last + 1, 0, c);
  else if (k) { const ord = idxOf(s.categories, k); const after = s.channels.findIndex(x => x.cat && s.categories.findIndex(y => y.id === x.cat) > ord); s.channels.splice(after < 0 ? s.channels.length : after, 0, c); }
  else s.channels.unshift(c);
}
const recentCreate = new Map(); // çift oda/kategori açılmasın diye son 4 sn'nin istekleri
function addChannel(s, by, { name, type, cat, priv, topic } = {}) {
  if (s.channels.length >= 200) return { error: 'En fazla 200 oda olabilir' };
  type = CH_TYPE_IN[String(type || 'text').toLocaleLowerCase('tr')]; if (!type) return { error: 'Oda türü text, voice, stage ya da forum olmalı' };
  name = clean(name, 30); if (type === 'text' || type === 'forum') name = name.toLowerCase().replace(/\s+/g, '-');
  if (!name) return { error: 'Oda adı gerekli' };
  const k = cat ? s.categories.find(x => x.id === cat) : null; if (cat && !k) return { error: 'Kategori bulunamadı' };
  const c = { id: id(), name, type, perms: {}, sync: !!k && !priv };
  if (type === 'stage') c.topic = 'Sahne';
  if (topic) c.topic = clean(topic, 160);
  if (k) c.cat = k.id;
  if (priv) c.perms = { '@everyone': { view: false } };
  s.channels.push(c); placeInCat(s, c, k);
  audit(s, by, 'Oda oluşturdu', c.name); save(); pushServers(membersOf(s)); chEvent(s, 'ODA_OLUSTU', c);
  return { c };
}
function voiceModDo(s, me, name, action, to) { // kullanıcı arayüzü ve Bot API aynı kuralları kullanır
  const need = ['mute', 'unmute', 'deafen', 'undeafen'].includes(action) ? 'voiceMute' : 'voiceMove';
  if (!can(s, me, need)) return ({ error: need === 'voiceMute' ? 'Seste susturma yetkin yok' : 'Seste taşıma yetkin yok' });
  // Seste taşıma, sesten çıkarma ve seste susturma Discord'daki gibi rol sırasına bakmaz (izin yeter); sunucu sahibine yapılamaz.
  // Yeni açılan "Yönetici" rolü listede üyelerin rolünün altında kaldığında yöneticiler kimseyi taşıyamıyordu.
  if (name !== me && name === s.owner) return ({ error: 'Sunucu sahibine bunu yapamazsın' });
  const chIds = s.channels.filter(c => voiceLike(c.type)).map(c => c.id);
  const cur = chIds.find(ch => [...(voice.get(ch)?.values() || [])].includes(name));
  if (!cur) return ({ error: 'Bu kişi şu an bu sunucuda seste değil' });
  if (action === 'mute' || action === 'unmute') {
    const on = action === 'mute';
    on ? srvMuted.add(s.id + '|' + name) : srvMuted.delete(s.id + '|' + name);
    for (const [sid, n] of voice.get(cur) || []) if (n === name && botVoice.has(sid)) gwSend(botVoice.get(sid).conn, { op: 0, t: 'SES_SUSTURMA', d: { susturuldu: on, kim: me, oda: cur, sunucu: s.id, sid } });
    for (const [sid, n] of voice.get(cur) || []) if (n === name) { io.to(sid).emit('srvMute', { on, by: me }); if (on) { voiceFlags.set(sid, { ...(voiceFlags.get(sid) || {}), m: true }); } }
    pushFlags();
    audit(s, me, on ? 'Seste susturdu' : 'Ses susturmasını kaldırdı', name);
  } else if (action === 'deafen' || action === 'undeafen') { // sunucuda sağırlaştır: kimseyi duymaz, konuşamaz; sadece yetkili kaldırır
    const on = action === 'deafen';
    on ? srvDeaf.add(s.id + '|' + name) : srvDeaf.delete(s.id + '|' + name);
    for (const [sid, n] of voice.get(cur) || []) if (n === name) { io.to(sid).emit('srvDeaf', { on, by: me }); if (on) voiceFlags.set(sid, { ...(voiceFlags.get(sid) || {}), m: true, d: true }); }
    pushFlags();
    audit(s, me, on ? 'Seste sağırlaştırdı' : 'Ses sağırlaştırmasını kaldırdı', name);
  } else if (action === 'disconnect') {
    voiceKick([cur], name, `${me} seni sesli odadan çıkardı`); audit(s, me, 'Sesten çıkardı', name);
  } else if (action === 'move') {
    const c = s.channels.find(x => x.id === to && voiceLike(x.type)); if (!c || c.id === cur) return ({ error: 'Geçersiz oda' });
    if (!chPerm(s, c, me, 'connect')) return ({ error: 'Bu odaya giriş yetkin yok' });
    if (!seesChannel(s, c, name)) return ({ error: `${name} bu odayı göremiyor` });
    if (timedOut(s, name)) return ({ error: `${name} susturulduğu için sesli odaya giremiyor` });
    // Discord gibi: taşıma yetkisi olan, kişi sınırı dolu odaya da taşıyabilir (sınır üyelerin kendi girişi için)

    for (const [sid, n] of voice.get(cur) || []) if (n === name && botVoice.has(sid)) { const a = db.apps?.[botVoice.get(sid).appId]; if (a) botVoiceJoin(a, c.id, botVoice.get(sid).conn, true); }
    for (const [sid, n] of voice.get(cur) || []) if (n === name && !botVoice.has(sid)) {
      voicePass.set(sid, { ch: c.id, until: Date.now() + 60000 }); // kilitli ya da dolu odaya bu taşıma için tek seferlik izin
      io.to(sid).emit('voiceMoveTo', { ch: c.id, by: me });
    }
    audit(s, me, 'Sesli odaya taşıdı', `${name} → ${c.name}`);
  } else return ({ error: 'Geçersiz işlem' });
  save(); return { ok: true };
}
function removeChannel(s, by, c) {
  if (c.type === 'text' && s.channels.filter(x => x.type === 'text').length < 2) return { error: 'En az bir yazılı oda kalmalı' };
  if (nukeCheck(s, by, 'oda silme')) return { error: 'Kanka Bot: Kısa sürede çok fazla oda silindi, işlem durduruldu.' };
  s.channels = s.channels.filter(x => !sameObj(x, c)); delete db.messages[c.id]; delete db.playlists[c.id];
  for (const x of db.ozel?.[c.id] || []) ozelIdx.delete(x.msg.id); if (db.ozel) delete db.ozel[c.id];
  if (s.afk?.ch === c.id) s.afk = null;
  voiceKick([c.id], null, 'Bulunduğun ses odası silindi');
  audit(s, by, 'Oda sildi', c.name); save(); pushServers(membersOf(s)); chEvent(s, 'ODA_SILINDI', c);
  return { ok: true };
}
function botServerView(a, s) {
  return { id: s.id, ad: s.name, simge: s.iconImg || null, sahip: s.owner, uyeSayisi: humans(s.members).length, ekleyen: botAdder(s, a.bot),
    energy: { toplam: energyTotal(s), seviye: energyLevel(s) },
    odalar: s.channels.filter(c => seesChannel(s, c, a.bot)).map(c => ({ id: c.id, ad: c.name, tur: c.type, konu: c.topic || '', kategori: c.cat || null, yazabilir: chPerm(s, c, a.bot, 'send'), ozel: everyoneDenied(ovOf(s, c), 'view') })),
    roller: (s.customRoles || []).map(roleView), izinler: [...permsOf(s, a.bot)] };
}
const roleView = (r, i, all) => ({ id: r.id, ad: r.name, renk: r.color || null, sira: i, simge: r.icon || null, ayriGoster: !!r.hoist, etiketlenebilir: r.mentionable !== false, izinler: r.perms || [], bot: r.managed || null });
// Botu kim ekledi: yeni eklemelerde kayıtlı, eskilerde denetim kaydından bulunur
function botAdder(s, bot) {
  const b = s.botBy?.[bot] || (() => { const x = (s.audit || []).find(e => e.action === 'Bot ekledi' && e.target === bot); return x ? { by: x.by, at: x.time } : null; })();
  if (!b) return null; const u = db.users[b.by]; return { id: u ? uidOf(u) : null, ad: b.by, gorunenAd: u?.displayName || b.by, zaman: b.at };
}
// Sunucudaki sesli odalar: kim hangi odada, mikrofon/kulaklık/kamera/yayın durumu
function botVoiceView(a, s) {
  const out = {};
  for (const c of s.channels) { if (!voiceLike(c.type) || !seesChannel(s, c, a.bot)) continue; const room = voice.get(c.id); if (!room?.size) continue;
    const seen = new Set(); out[c.id] = [];
    for (const [sid, n] of room) { if (seen.has(n)) continue; seen.add(n); const f = voiceFlags.get(sid) || {}, md = voiceMedia.get(sid) || {}, u = db.users[n];
      out[c.id].push({ id: u ? uidOf(u) : null, ad: n, mikKapali: !!f.m, sagir: !!f.d, sunucuSusturdu: srvMuted.has(s.id + '|' + n), sunucuSagirlastirdi: srvDeaf.has(s.id + '|' + n), kamera: !!md.cam, yayin: !!md.screen }); } }
  return out;
}
// ---- Botlar sesli odada (müzik vb.): bot sanal bir katılımcı olur. Ses bottan kullanıcılara doğrudan (WebRTC) gider,
// Kanka sunucusu sadece bağlantı bilgisini (sinyal) taşır; ses verisi sunucudan geçmez. sid '~' ile başlar ki tarayıcı her zaman "kibar" taraf olsun.
const botVoice = new Map(); // sid -> { appId, ch, srv, conn, name }
// Yeni SDK (kimlikte cokluSes) her sunucuda ayrı bir sesli odada olabilir (Discord gibi; müzik botu aynı anda birçok sunucuda çalar).
// Eski SDK'lar tek bağlantı bekliyor: onlar için eskisi gibi başka odaya girince öncekinden çıkar.
const BOT_VOICE_MAX = 50;
const botVoicesOfApp = appId => { const o = []; for (const [sid, v] of botVoice) if (v.appId === appId) o.push({ sid, ...v }); return o; };
const botVoiceOfApp = appId => botVoicesOfApp(appId)[0] || null;
function botVoiceJoin(a, chId, conn, moved) {
  const f = findChannel(chId); if (!f || f.s.public || !f.s.members.includes(a.bot)) return { error: 'Oda bulunamadı' };
  const { s, c } = f; if (c.type !== 'voice') return { error: 'Bot sadece sesli odalara (voice) girebilir' };
  if (!seesChannel(s, c, a.bot)) return { error: 'Bot bu odayı göremiyor' };
  if (!moved && !chPerm(s, c, a.bot, 'connect')) return { error: 'Botun bu odaya bağlanma izni yok' };
  if (!chPerm(s, c, a.bot, 'speak')) return { error: 'Botun bu odada konuşma izni yok' };
  if (timedOut(s, a.bot)) return { error: 'Bot bu sunucuda susturulmuş' };
  const mine = botVoicesOfApp(a.id), old = conn?.cokluSes ? mine.find(v => v.srv === s.id) : mine[0];
  if (old?.ch === chId) return { ok: true };
  if (conn?.cokluSes && !old && mine.length >= BOT_VOICE_MAX) return { error: `Bot aynı anda en fazla ${BOT_VOICE_MAX} sesli odada olabilir` };
  if (!moved && c.limit && (voice.get(chId)?.size || 0) >= c.limit && !can(s, a.bot, 'manageChannels')) return { error: `Oda dolu (${c.limit}/${c.limit})` };
  if (old) botVoiceLeaveSid(old.sid, moved ? 'taşındı' : 'başka odaya geçti');
  if (!conn?.cokluSes) for (const v of botVoicesOfApp(a.id)) botVoiceLeaveSid(v.sid, 'başka odaya geçti'); // eski SDK: tek oda
  const sid = '~' + a.id + crypto.randomBytes(4).toString('hex'), room = voice.get(chId) || new Map();
  const peers = [...room].filter(([x]) => !botVoice.has(x)).map(([x, name]) => ({ sid: x, ad: name }));
  room.set(sid, a.bot); voice.set(chId, room); botVoice.set(sid, { appId: a.id, ch: chId, srv: s.id, conn, name: a.bot });
  io.to('v:' + chId).emit('voiceJoined', { sid, name: a.bot });
  pushVoice();
  gwSend(conn, { op: 0, t: 'SES_BAGLANDI', d: { oda: chId, sunucu: s.id, sid, ice: iceServers(), kisiler: peers, tasindi: !!moved } });
  if (srvMuted.has(s.id + '|' + a.bot)) gwSend(conn, { op: 0, t: 'SES_SUSTURMA', d: { susturuldu: true, oda: chId, sunucu: s.id, sid } });
  return { ok: true };
}
function botVoiceLeaveSid(sid, why) {
  const bv = botVoice.get(sid); if (!bv) return;
  botVoice.delete(sid); const room = voice.get(bv.ch); if (room) { room.delete(sid); if (!room.size) voice.delete(bv.ch); }
  io.to('v:' + bv.ch).emit('voiceLeft', sid); pushVoice();
  gwSend(bv.conn, { op: 0, t: 'SES_AYRILDI', d: { oda: bv.ch, sunucu: bv.srv, sid, sebep: why || '' } });
}
// Botun ses bağlantılarından çık: srv verilirse o sunucudaki, conn verilirse o bağlantınınkiler, hiçbiri yoksa hepsi
function botVoiceLeave(appId, why, { srv = null, conn = null } = {}) {
  for (const v of botVoicesOfApp(appId)) if ((!srv || v.srv === srv) && (!conn || v.conn === conn)) botVoiceLeaveSid(v.sid, why);
}
function botVoiceTapPeers(ch, ev, d, except) { // odaya giren/çıkan kullanıcıyı sesteki bota bildir
  for (const [sid, bv] of botVoice) { if (bv.ch !== ch) continue;
    if (ev === 'voiceLeft') { if (d !== sid) gwSend(bv.conn, { op: 0, t: 'SES_KISI_AYRILDI', d: { sid: d, oda: ch, sunucu: bv.srv, botSid: sid } }); }
    else if (d?.sid && d.sid !== sid && !botVoice.has(d.sid)) gwSend(bv.conn, { op: 0, t: ev === 'voiceRekey' ? 'SES_KISI_YENILENDI' : 'SES_KISI_KATILDI', d: { sid: d.sid, ad: d.name, eski: d.old || null, oda: ch, sunucu: bv.srv, botSid: sid } }); }
}
const voiceSig = new Map();
function botVoiceTap() { // ses durumu değişince "ses" niyetiyle bağlı botlara SES_DURUMU (sadece değişen sunucular)
  if (!botConns.size) return;
  for (const [appId, set] of botConns) { if (![...set].some(c => c.ready && c.intents.has('ses'))) continue; const a = db.apps?.[appId]; if (!a || a.killed) continue;
    for (const s of botServers(a)) { const v = botVoiceView(a, s), sig = JSON.stringify(v), k = appId + '|' + s.id;
      if ((voiceSig.get(k) ?? '{}') === sig) continue; voiceSig.set(k, sig); if (voiceSig.size > 20000) voiceSig.clear();
      gwDispatch(appId, 'SES_DURUMU', { sunucu: s.id, odalar: v }, c => c.intents.has('ses')); } }
}
function botEnergy(s, name, delta) { // Energy (boost) gönderildi / geri çekildi
  if (!s || s.public || !delta) return; const u = db.users[name];
  for (const n of (s.members || []).filter(isBotUser)) { const a = appOf(n); if (!a || a.killed) continue;
    gwDispatch(a.id, delta > 0 ? 'ENERGY_GONDERILDI' : 'ENERGY_GERI_CEKILDI', { sunucu: s.id, uye: { id: u ? uidOf(u) : null, ad: name }, adet: Math.abs(delta), uyeninToplami: s.energy?.[name] || 0, toplam: energyTotal(s), seviye: energyLevel(s) }, c => c.intents.has('uyeler')); }
}
const memberView = (s, n) => { const u = db.users[n] || {}, vc = s.channels.find(c => voiceLike(c.type) && [...(voice.get(c.id)?.values() || [])].includes(n))?.id || null; return { id: db.users[n] ? uidOf(u) : null, ad: n, gorunenAd: u.displayName || n, bot: !!u.bot, avatar: u.avatar || null, roller: s.memberRoles?.[n] || [], izinler: [...permsOf(s, n)], sahip: s.owner === n, yonetici: permsOf(s, n).has('administrator') || s.owner === n, energy: s.energy?.[n] || 0, sesOdasi: vc && s.channels.some(c => c.id === vc) ? vc : null, katildi: s.joinedAt?.[n] || null, susturulduBitis: (s.timeouts?.[n] || 0) > Date.now() ? s.timeouts[n] : null }; };
// Mesaj olaylarını botlara ilet: socket.io yayınlarına kanca (her yerden atılan mesaj, düzenleme ve silme yakalanır)
const lastBotText = new Map();
{
  const BO = Object.getPrototypeOf(io.to('__kanca__')), orig = BO.emit;
  BO.emit = function (ev, ...args) {
    const d = args[0];
    if ((ev === 'message' || ev === 'update' || ev === 'remove') && d && typeof d.channelId === 'string' && this.rooms?.has?.(d.channelId) && !d.msg?.ephemeral) { try { botTap(ev, d); } catch (e) { logCrash('botTap', e); } }
    if (botVoice.size && (ev === 'voiceJoined' || ev === 'voiceLeft' || ev === 'voiceRekey')) { try { for (const r of this.rooms || []) if (typeof r === 'string' && r.startsWith('v:')) botVoiceTapPeers(r.slice(2), ev, d, this.exceptRooms); } catch (e) { logCrash('botVoicePeers', e); } }
    return orig.call(this, ev, ...args);
  };
}
function botsIn(chId) {
  if (chId.startsWith('dm:')) return dmPeers(chId).filter(isBotUser).map(n => ({ a: appOf(n), s: null, c: null })).filter(x => x.a && !x.a.killed);
  const f = findChannel(chId); if (!f || f.s.public) return [];
  return botsOfSrv(f.s).map(n => ({ a: appOf(n), s: f.s, c: f.c })).filter(x => x.a && !x.a.killed && seesChannel(x.s, x.c, x.a.bot));
}
function botTap(ev, d) {
  const targets = botsIn(d.channelId); if (!targets.length) return;
  for (const { a } of targets) {
    const dm = d.channelId.startsWith('dm:'), need = dm ? 'dm' : 'mesajlar';
    if (ev === 'message') { const m = d.msg; if (!m?.author || m.kind === 'system') continue; lastBotText.set(m.id, m.text || '');
      for (const conn of botConnsOf(a.id)) if (conn.ready && conn.intents.has(need)) gwDispatch(a.id, 'MESAJ_GELDI', msgForBot(a, d.channelId, m, dm || (conn.intents.has('icerik') && contentOk(a))), x => x === conn); }
    else if (ev === 'update') { const m = d.msg; if (!m) continue; const t = (m.text || '') + JSON.stringify(m.embeds || []); if (lastBotText.get(m.id) === t) continue; lastBotText.set(m.id, t);
      for (const conn of botConnsOf(a.id)) if (conn.ready && conn.intents.has(need)) gwDispatch(a.id, 'MESAJ_DUZENLENDI', msgForBot(a, d.channelId, m, dm || (conn.intents.has('icerik') && contentOk(a))), x => x === conn); }
    else if (ev === 'remove') gwDispatch(a.id, 'MESAJ_SILINDI', { id: d.msgId, oda: d.channelId }, c => c.intents.has(need));
  }
  if (lastBotText.size > 20000) lastBotText.clear();
}
function botReact(chId, msg, emoji, user, added) {
  for (const { a } of botsIn(chId)) gwDispatch(a.id, added ? 'TEPKI_EKLENDI' : 'TEPKI_KALDIRILDI', { mesaj: msg.id, oda: chId, emoji, kullanici: user }, c => c.intents.has('tepkiler'));
}
function botMember(s, name, kind, meta) { // üye katıldı / ayrıldı / güncellendi; bot atıldıysa kendisine ve sahibine bildir. meta: { by, islem: 'atildi'|'yasaklandi'|'ayrildi', sebep }
  if (!s || s.public) return;
  const who = meta?.by ? { id: db.users[meta.by] ? uidOf(db.users[meta.by]) : null, ad: meta.by, gorunenAd: db.users[meta.by]?.displayName || meta.by } : null;
  const why = meta ? { islem: meta.islem || 'ayrildi', kaldiran: who, sebep: meta.sebep || '', zaman: Date.now() } : { islem: 'ayrildi', kaldiran: null, sebep: '', zaman: Date.now() };
  if (kind === 'leave' && isBotUser(name)) { const ek = botAdder(s, name); if (s.botBy) delete s.botBy[name]; const a = appOf(name);
    if (a) { s.customRoles = (s.customRoles || []).filter(r => r.managed !== a.id); gwDispatch(a.id, 'SUNUCUDAN_CIKARILDI', { id: s.id, ad: s.name, ekleyen: ek, ...why }); devStatsSync(a.owner);
      if (a.owner !== meta?.by) botDm(a.owner, { title: `🤖 ${a.bot} bir sunucudan çıkarıldı`, tone: 'warn', text: `${s.name} sunucusundan ${who ? who.ad + ' tarafından ' : ''}${why.islem === 'yasaklandi' ? 'yasaklandı' : 'çıkarıldı'}${why.sebep ? ` (sebep: ${why.sebep})` : ''}. botun artık ${botServers(a).length} sunucuda.` }); }
    return; }
  for (const n of botsOfSrv(s)) { const a = appOf(n); if (!a || a.killed || n === name) continue;
    const t = kind === 'join' ? 'UYE_KATILDI' : kind === 'leave' ? 'UYE_AYRILDI' : 'UYE_GUNCELLENDI';
    gwDispatch(a.id, t, { sunucu: s.id, uye: kind === 'leave' ? { id: db.users[name] ? uidOf(db.users[name]) : null, ad: name } : memberView(s, name), ...(kind === 'leave' ? why : {}) }, c => c.intents.has('uyeler'));
    if (kind === 'join' && !a.verified) { const r = reachOf(a); if (r > REACH_MAX && !a.reachWarned) { a.reachWarned = Date.now(); botDm(a.owner, { title: `🤖 ${a.bot} ${REACH_MAX} kişiyi geçti`, tone: 'warn', text: `botun artık ${r} kişiye ulaşıyor. doğrulanmamış botlar yeni sunuculara eklenemez. Geliştirici Portalı'ndan doğrulama isteyebilirsin.` }); } }
  }
}
// ---- Bot mesajı gönderme ----
// Mesajın kendisi hangi bottan geldiğini söylesin (kullanıcı listesine bakmadan): ad, görünen ad, doğrulama, sahip
const appInfoOf = a => ({ id: a.id, ad: a.bot, gorunenAd: db.users[a.bot]?.displayName || a.name || a.bot, dogrulandi: !!a.verified, sahip: a.owner || null });
function appPost(a, chId, body, extra = {}) {
  const u = db.users[a.bot];
  const files = botFiles(a, body.files), emo = appEmo(a, body.text, body.embeds);
  if ((body.files?.length || 0) > files.length) body.uyari ||= 'ekler: bazı dosyalar bulunamadı ya da bu bota ait değil (önce bu botla POST /dosyalar ile yükle)';
  const msg = { id: id(), author: a.bot, color: u.color, time: Date.now(), kind: 'text', reactions: {}, app: a.id, appInfo: appInfoOf(a), text: body.text || '', ...(files.length ? { files } : {}), ...(emo ? { emo } : {}), ...(body.embeds?.length ? { embeds: body.embeds } : {}), ...(body.comps?.length ? { comps: body.comps } : {}), ...extra };
  if (!msg.text && !msg.embeds && !msg.comps && !msg.files && !msg.loading) return { error: body?.uyari ? `Mesaj boş kaldı: ${body.uyari}` : 'Boş mesaj: icerik, kartlar, ekler ya da bilesenler gerekli' };
  const list = (db.messages[chId] ||= []); list.push(msg); if (list.length > 2000) list.shift();
  save(); io.to(chId).emit('message', { channelId: chId, msg });
  if (chId.startsWith('dm:')) for (const n of dmPeers(chId)) { io.to('user:' + n).emit('dms', dmsFor(n)); if (n !== a.bot) notifyUser(n, { from: a.bot, text: msg.text || msg.embeds?.[0]?.baslik || 'Yeni mesaj', channelId: chId, where: 'özel mesaj', dm: true }); }
  else { const f = findChannel(chId); if (f) for (const n of membersOf(f.s)) if (n !== a.bot && canAccess(n, chId)) io.to('user:' + n).emit('chanActivity', { channelId: chId, serverId: f.s.id, ...actExtra(f, a.bot, msg) });
    for (const n of new Set((msg.text.match(/@([\p{L}\p{N}_.-]{2,20})/gu) || []).map(x => x.slice(1)))) if (f && f.s.members.includes(n) && !isBotUser(n) && seesChannel(f.s, f.c, n)) notifyUser(n, { from: a.bot, text: msg.text.slice(0, 160), channelId: chId, where: `${f.s.name} › ${f.c.name}`, mention: true }); }
  return { msg };
}
function ephPost(a, chId, user, body, extra = {}) { // sadece tek kişinin göreceği mesaj (kaydedilmez)
  const emo = appEmo(a, body.text, body.embeds), files = botFiles(a, body.files);
  const msg = { id: 'e' + id(), author: a.bot, color: db.users[a.bot]?.color, time: Date.now(), kind: 'text', reactions: {}, app: a.id, appInfo: appInfoOf(a), ephemeral: true, text: body.text || '', ...(emo ? { emo } : {}), ...(files.length ? { files } : {}), ...(body.embeds?.length ? { embeds: body.embeds } : {}), ...(body.comps?.length ? { comps: body.comps } : {}), ...extra };
  ephMsgs.set(msg.id, { msg, chId, user, at: Date.now() }); if (ephMsgs.size > 5000) ephMsgs.delete(ephMsgs.keys().next().value);
  io.to('user:' + user).emit('message', { channelId: chId, msg });
  return msg;
}
const ephMsgs = new Map();
// Kalıcı gizli mesaj: sadece bir kişi görür ama 15 dakikada silinmez (ticket paneli, kişiye özel bilgi). db.ozel[oda] = [{ user, msg }]
const OZEL_PER_CH = 300, OZEL_PER_USER = 30;
const ozelIdx = new Map(); for (const [ch, l] of Object.entries(db.ozel || {})) for (const x of l) ozelIdx.set(x.msg.id, { msg: x.msg, chId: ch, user: x.user, kalici: true });
const ephGet = mid => ephMsgs.get(mid) || ozelIdx.get(mid);
function ozelPost(a, chId, user, body, extra = {}) {
  const emo = appEmo(a, body.text, body.embeds), files = botFiles(a, body.files);
  const msg = { id: 'k' + id(), author: a.bot, color: db.users[a.bot]?.color, time: Date.now(), kind: 'text', reactions: {}, app: a.id, appInfo: appInfoOf(a), ephemeral: true, kalici: true, text: body.text || '', ...(emo ? { emo } : {}), ...(files.length ? { files } : {}), ...(body.embeds?.length ? { embeds: body.embeds } : {}), ...(body.comps?.length ? { comps: body.comps } : {}), ...extra };
  db.ozel ||= {}; const mine = (db.ozel[chId] || []).filter(x => x.user === user); if (mine.length >= OZEL_PER_USER) ozelDel(mine[0].msg.id);
  if ((db.ozel[chId] || []).length >= OZEL_PER_CH) ozelDel(db.ozel[chId][0].msg.id);
  (db.ozel[chId] ||= []).push({ user, msg }); ozelIdx.set(msg.id, { msg, chId, user, kalici: true }); save();
  io.to('user:' + user).emit('message', { channelId: chId, msg });
  return msg;
}
function ozelDel(mid) {
  const e = ozelIdx.get(mid); if (!e) return false; ozelIdx.delete(mid);
  const l = db.ozel?.[e.chId]; if (l) { const i = l.findIndex(x => x.msg.id === mid); if (i >= 0) l.splice(i, 1); if (!l.length) delete db.ozel[e.chId]; }
  save(); io.to('user:' + e.user).emit('remove', { channelId: e.chId, msgId: mid }); return true;
}
const ozelFor = (chId, user) => (db.ozel?.[chId] || []).filter(x => x.user === user).map(x => x.msg);
// ---- Etkileşimler (komut, buton, seçim, form) ----
const inters = new Map();
setInterval(() => { const now = Date.now(); for (const [k, x] of inters) if (now - x.at > INTER_TTL) inters.delete(k); for (const [k, x] of ephMsgs) if (now - x.at > INTER_TTL) ephMsgs.delete(k); }, 60e3);
function newInter(a, type, user, chId, data, msg) {
  const f = findChannel(chId), it = { id: id() + id(), token: crypto.randomBytes(24).toString('hex'), app: a.id, type, user, chId, sid: f?.s.id || null, data, msgId: msg?.id || null, eph: !!msg?.ephemeral, at: Date.now(), done: false, deferred: null };
  inters.set(it.id, it);
  const u = db.users[user] || {};
  const payload = { id: it.id, token: it.token, tur: type, oda: chId, sunucu: it.sid, sunucuAd: f?.s.name || null, dm: chId.startsWith('dm:'),
    kullanici: { id: db.users[user] ? uidOf(u) : null, ad: user, gorunenAd: u.displayName || user, avatar: u.avatar || null, roller: f ? f.s.memberRoles?.[user] || [] : [], izinler: f ? [...permsOf(f.s, user)] : [] },
    veri: data, mesaj: msg ? msgForBot(a, chId, msg, true) : null };
  setTimeout(() => { if (!it.done && !it.deferred) ephWhisper(user, chId, `${a.bot} cevap vermedi. Bot kapalı ya da yavaş olabilir.`); }, INTER_WAIT + 400);
  if (botConnsOf(a.id).length) gwDispatch(a.id, type === 'KOMUT' ? 'KOMUT' : type === 'FORM' ? 'FORM' : type === 'SECIM' ? 'SECIM' : 'BUTON', payload);
  else if (a.interUrl) interHttp(a, payload).then(r => r && interRespond(it, r)).catch(() => {});
  else { it.done = true; ephWhisper(user, chId, `${a.bot} şu an çevrimdışı.`); }
  if (type === 'KOMUT') { appCount(a, user); save(); }
  return it;
}
const ephWhisper = (user, chId, text) => io.to('user:' + user).emit('message', { channelId: chId, msg: { id: 'w' + id(), author: BOT_NAME, kind: 'bot', time: Date.now(), ephemeral: true, bot: { title: '', text, plain: true, tone: 'warn' } } });
// HTTP ile etkileşim: bot sürekli bağlı kalmadan, Kanka isteği adresine POST eder (imzalı) ve cevabı aynı istekte alır
function interHttp(a, payload) {
  return new Promise(res => {
    let u; try { u = new URL(a.interUrl); } catch { return res(null); }
    const body = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000)), sig = crypto.createHmac('sha256', a.secret).update(ts + '.' + body).digest('hex');
    const mod = u.protocol === 'https:' ? require('https') : http;
    const rq = mod.request(u, { method: 'POST', lookup: process.env.BOT_HTTP_TEST === '1' ? undefined : safeLookup, timeout: INTER_WAIT, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'KankaBot/1.0', 'X-Kanka-Zaman': ts, 'X-Kanka-Imza': sig } }, r => {
      let buf = ''; r.setEncoding('utf8'); r.on('data', c => { buf += c; if (buf.length > 200e3) rq.destroy(); }); r.on('end', () => { try { res(r.statusCode < 300 ? JSON.parse(buf || 'null') : null); } catch { res(null); } });
    });
    rq.on('timeout', () => rq.destroy()); rq.on('error', () => res(null)); rq.end(body);
  });
}
function interRespond(it, b) {
  const a = db.apps[it.app]; if (!a) return { error: 'Uygulama yok', code: 404 };
  const tur = b?.tur ?? b?.type ?? 'mesaj', body = msgBody(b?.veri ?? b?.data ?? b), gizli = !!(b?.gizli ?? b?.ephemeral ?? (b?.veri ?? b?.data)?.gizli), kalici = !!(b?.kalici ?? (b?.veri ?? b?.data)?.kalici) && !it.chId.startsWith('dm:');
  if (tur === 'PONG') return { ok: true };
  if (tur === 'form') {
    if (it.done) return { error: 'Bu etkileşim zaten cevaplandı', code: 400 };
    const f = b?.form ?? b?.veri ?? b;
    const alanlar = (Array.isArray(f?.alanlar) ? f.alanlar : []).slice(0, 5).map(x => ({ id: clean(x?.id, 60), etiket: clean(x?.etiket, 60), tur: x?.tur === 'uzun' ? 'uzun' : ['dosya', 'file', 'resim', 'image'].includes(x?.tur) ? 'dosya' : PICK_TUR[x?.tur] || 'kisa', ...(['resim', 'image'].includes(x?.tur) || ['resim', 'image'].includes(x?.kabul) ? { kabul: 'resim' } : {}), zorunlu: x?.zorunlu !== false, yerTutucu: clean(x?.yerTutucu, 100), min: Math.max(0, parseInt(x?.min) || 0), max: Math.min(4000, parseInt(x?.max) || 400), deger: clean(x?.deger, 4000) })).filter(x => x.id && x.etiket);
    if (!alanlar.length) return { error: 'Form için en az bir alan gerekli', code: 400 };
    it.done = true; it.form = { id: clean(f?.id, 100) || 'form', baslik: clean(f?.baslik, 60) || a.bot, tipler: Object.fromEntries(alanlar.map(x => [x.id, x.tur])), kabul: Object.fromEntries(alanlar.filter(x => x.kabul).map(x => [x.id, x.kabul])), zorunlu: alanlar.filter(x => x.zorunlu).map(x => x.id) };
    io.to('user:' + it.user).emit('appForm', { iid: it.id, app: a.id, bot: a.bot, baslik: it.form.baslik, alanlar });
    return { ok: true };
  }
  if (tur === 'bekle') {
    if (it.done) return { error: 'Bu etkileşim zaten cevaplandı', code: 400 };
    it.done = true; it.deferred = gizli ? ephPost(a, it.chId, it.user, { text: '' }, { loading: true, inter: it.type === 'KOMUT' ? { user: it.user, cmd: it.data?.ad } : undefined }) : appPost(a, it.chId, { text: '' }, { loading: true, inter: it.type === 'KOMUT' ? { user: it.user, cmd: it.data?.ad } : undefined }).msg;
    return { ok: true };
  }
  if (tur === 'guncelle') { // butona basılan mesajı yerinde değiştir
    if (it.done) return { error: 'Bu etkileşim zaten cevaplandı', code: 400 };
    if (!it.msgId) return { error: 'Güncellenecek mesaj yok (sadece buton/seçim için)', code: 400 };
    it.done = true; return editAppMsg(a, it.chId, it.msgId, b?.veri ?? b?.data ?? b, it.user);
  }
  if (it.done) return { error: 'Bu etkileşim zaten cevaplandı; bekle ile başladıysan mesajı düzenle', code: 400 };
  if (!body.text && !body.embeds.length && !body.comps.length) return { error: 'Boş cevap', code: 400 };
  it.done = true;
  const inter = it.type === 'KOMUT' ? { user: it.user, cmd: it.data?.ad } : undefined;
  if (gizli) { const em = (kalici ? ozelPost : ephPost)(a, it.chId, it.user, body, { inter }); return { ok: true, mesaj: em.id }; }
  const f = findChannel(it.chId); if (f && !chPerm(f.s, f.c, a.bot, 'send')) { ephPost(a, it.chId, it.user, body, { inter }); return { ok: true, not: 'Botun bu odada yazma izni yok, cevap sadece kullanıcıya gösterildi' }; }
  const r = appPost(a, it.chId, body, { inter }); return r.error ? { error: r.error, code: 400 } : { ok: true, mesaj: r.msg.id };
}
function editAppMsg(a, chId, msgId, b, user) {
  const body = msgBody(b), e = ephGet(msgId);
  if (e) { const m = e.msg; if (m.app !== a.id) return { error: 'Bu mesaj botun değil', code: 403 }; Object.assign(m, { text: body.text, embeds: body.embeds.length ? body.embeds : undefined, comps: body.comps.length || Array.isArray(b?.bilesenler ?? b?.components) ? body.comps : m.comps, loading: false, edited: !!m.text });
    if (e.kalici) save(); io.to('user:' + e.user).emit('update', { channelId: e.chId, msg: m }); return { ok: true }; }
  const m = findMsg(chId, msgId); if (!m || m.author !== a.bot) return { error: 'Mesaj bulunamadı ya da botun değil', code: 404 };
  if (!body.text && !body.embeds.length && !body.comps.length && !Array.isArray(b?.bilesenler ?? b?.components)) return { error: body.uyari ? `Mesaj boş kaldı: ${body.uyari}` : 'Boş mesaj', code: 400 };
  m.text = body.text; m.emo = appEmo(a, body.text, body.embeds); if (body.embeds.length || Array.isArray(b?.kartlar ?? b?.embeds)) m.embeds = body.embeds; if (Array.isArray(b?.bilesenler ?? b?.components)) m.comps = body.comps;
  if (!m.loading) m.edited = true; m.loading = false; save(); io.to(chId).emit('update', { channelId: chId, msg: m });
  return { ok: true };
}
// ---- Komut kayıtları ----
function cleanCmds(list) {
  if (!Array.isArray(list)) return { error: 'Komut listesi dizi olmalı' };
  if (list.length > CMD_MAX) return { error: `En fazla ${CMD_MAX} komut` };
  const out = [], names = new Set();
  for (const c of list) {
    const ad = String(c?.ad ?? c?.name ?? '').toLocaleLowerCase('tr').trim();
    if (!/^[\p{Ll}\p{N}_-]{1,32}$/u.test(ad)) return { error: `Geçersiz komut adı: "${ad}" (küçük harf, rakam, _ ve -, en fazla 32)` };
    if (names.has(ad)) return { error: `Aynı adla iki komut: ${ad}` }; names.add(ad);
    const opts = [];
    for (const o of (Array.isArray(c.secenekler ?? c.options) ? (c.secenekler ?? c.options) : []).slice(0, 10)) {
      const oad = String(o?.ad ?? o?.name ?? '').toLocaleLowerCase('tr').trim(), tur = o?.tur ?? o?.type ?? 'yazi';
      if (!/^[\p{Ll}\p{N}_-]{1,32}$/u.test(oad)) return { error: `Geçersiz seçenek adı: "${oad}"` };
      if (!OPT_TYPES.includes(tur)) return { error: `Seçenek türü şunlardan biri olmalı: ${OPT_TYPES.join(', ')}` };
      opts.push({ ad: oad, aciklama: clean(o?.aciklama ?? o?.description, 100) || oad, tur, zorunlu: !!(o?.zorunlu ?? o?.required),
        secimler: (Array.isArray(o?.secimler ?? o?.choices) ? (o.secimler ?? o.choices) : []).slice(0, 25).map(x => ({ ad: clean(x?.ad ?? x?.name, 100), deger: x?.deger ?? x?.value })).filter(x => x.ad && x.deger !== undefined) });
    }
    opts.sort((x, y) => (y.zorunlu ? 1 : 0) - (x.zorunlu ? 1 : 0));
    out.push({ ad, aciklama: clean(c.aciklama ?? c.description, 100) || ad, secenekler: opts });
  }
  return { list: out };
}
function cmdsFor(s, viewer) { // istemcinin / listesine: bu sunucudaki botların komutları
  if (!s || s.public) return [];
  const out = [];
  for (const n of botsOfSrv(s)) { const a = appOf(n); if (!a || a.killed) continue;
    for (const c of [...(a.cmds || []), ...(a.srvCmds?.[s.id] || [])]) out.push({ app: a.id, bot: a.bot, ...c }); }
  return out;
}
function dmCmdsFor(bot) { const a = appOf(bot); return a && !a.killed ? (a.cmds || []).map(c => ({ app: a.id, bot: a.bot, ...c })) : []; }
// Seçenek değerlerini türüne göre doğrula
function parseOpts(cmd, raw, s) {
  const out = {};
  for (const o of cmd.secenekler) {
    let v = raw?.[o.ad];
    if (v === undefined || v === null || v === '') { if (o.zorunlu) return { error: `"${o.ad}" gerekli` }; continue; }
    if (o.secimler.length) { const c = o.secimler.find(x => String(x.deger) === String(v) || x.ad === v); if (!c) return { error: `"${o.ad}" için geçersiz seçim` }; v = c.deger; }
    else if (o.tur === 'sayi' || o.tur === 'tamsayi') { v = Number(String(v).replace(',', '.')); if (!Number.isFinite(v) || (o.tur === 'tamsayi' && !Number.isInteger(v))) return { error: `"${o.ad}" ${o.tur === 'tamsayi' ? 'tam sayı' : 'sayı'} olmalı` }; }
    else if (o.tur === 'evethayir') v = v === true || /^(evet|true|1|açık|acik)$/i.test(String(v));
    else if (o.tur === 'kisi') { v = String(v).replace(/^@/, ''); if (!db.users[v] || (s && !s.members.includes(v))) return { error: `"${o.ad}": kişi bulunamadı` }; }
    else if (o.tur === 'oda') { const c = s?.channels.find(c => c.id === v || c.name === String(v).replace(/^#/, '')); if (!c) return { error: `"${o.ad}": oda bulunamadı` }; v = c.id; }
    else if (o.tur === 'rol') { const r = (s?.customRoles || []).find(r => r.id === v || r.name === String(v).replace(/^@/, '')); if (!r) return { error: `"${o.ad}": rol bulunamadı` }; v = r.id; }
    else v = clean(v, 1000);
    out[o.ad] = v;
  }
  return { out };
}
// ---- REST API ----
const apiHits = new Map(), apiBad = new Map(); // apiBad: IP -> { t, n } geçersiz token sayacı (dakikada 30)
setInterval(() => { const now = Date.now(); for (const [k, v] of apiBad) if (now - v.t > 60e3) apiBad.delete(k); for (const [k, v] of apiHits) if (!v.length || now - v[v.length - 1] > 5000) apiHits.delete(k); for (const [k, v] of chanHits) if (!v.length || now - v[v.length - 1] > 10e3) chanHits.delete(k); }, 60e3).unref();
function apiAuth(req, res) {
  if (req.kApp) return req.kApp; // gövde okunmadan önce doğrulandı (dosya yükleme)
  const ip = reqIp(req);
  { const w = apiBad.get(ip); if (w && w.n >= 30 && Date.now() - w.t < 60e3) { res.set('Retry-After', '60'); res.status(429).json({ hata: 'Çok fazla geçersiz token denemesi, 1 dakika bekle', tekrarDene: 60, retry_after: 60 }); return null; } }
  const a = appByToken(String(req.headers.authorization || '').replace(/^Bot\s+/i, ''));
  if (!a) { const now = Date.now(), w = apiBad.get(ip); if (!w || now - w.t > 60e3) apiBad.set(ip, { t: now, n: 1 }); else w.n++; if (apiBad.size > 20000) apiBad.clear();
    res.status(401).json({ hata: 'Token geçersiz', error: 'Unauthorized' }); return null; }
  if (a.killed) { res.status(403).json({ hata: 'Bu bot Kanka ekibi tarafından durduruldu' + (a.killed.reason ? ': ' + a.killed.reason : '') }); return null; }
  const now = Date.now(), h = (apiHits.get(a.id) || []).filter(t => now - t < 1000);
  if (h.length >= 10) { if (a.over && now - a.over.t < 60e3) { a.over.n++; if (a.over.n > 300) { a.pausedUntil = now + 3600e3; secLog('bot-durdu', a.bot, 'sürekli hız sınırını aştı, 1 saat durduruldu'); } } else a.over = { t: now, n: 1 };
    res.set('Retry-After', '1'); res.status(429).json({ hata: 'Çok hızlı: saniyede en fazla 10 istek', tekrarDene: 1, retry_after: 1 }); return null; }
  if ((a.pausedUntil || 0) > now) { res.status(429).json({ hata: 'Bot sürekli sınırı aştığı için bir süre durduruldu', tekrarDene: Math.ceil((a.pausedUntil - now) / 1000) }); return null; }
  h.push(now); apiHits.set(a.id, h); a.lastApi = now;
  return a;
}
const api = express.Router();
api.use(express.json({ limit: '128kb' }));
api.use((err, req, res, next) => res.status(400).json({ hata: 'Geçersiz JSON' }));
const R = (fn) => (req, res) => { const a = apiAuth(req, res); if (!a) return; try { const r = fn(a, req, res); if (r && !res.headersSent) res.status(r.code || (r.error ? 400 : 200)).json(r.error ? { hata: r.error } : r); } catch (e) { logCrash('api ' + req.path, e); if (!res.headersSent) res.status(500).json({ hata: 'Sunucu hatası' }); } };
const botSrv = (a, sid) => { const s = srvById(sid); return s && !s.public && s.members.includes(a.bot) ? s : null; };
function botChan(a, cid, need = 'view') {
  if (typeof cid !== 'string') return { error: 'Oda yok', code: 404 };
  if (cid.startsWith('dm:')) { if (!dmPeers(cid).includes(a.bot)) return { error: 'Oda bulunamadı', code: 404 }; return { dm: true }; }
  const f = findChannel(cid); if (!f || f.s.public || !f.s.members.includes(a.bot) || !seesChannel(f.s, f.c, a.bot)) return { error: 'Oda bulunamadı ya da bot göremiyor', code: 404 };
  if (need !== 'view' && !chPerm(f.s, f.c, a.bot, need)) return { error: `Botun bu odada "${need}" izni yok`, code: 403 };
  return f;
}
const chanHits = new Map();
// Kullanıcı yerine kalıcı kimliği de kabul et: /uyeler/123456789012345 ile /uyeler/ali aynı kişi
api.param('ad', (req, res, next, val) => { const n = nameOfRef(val); if (n) req.params.ad = n; next(); });
api.get('/kullanicilar/:ad', R((a, req) => {
  const n = req.params.ad, u = db.users[n];
  // Sadece botla ortak sunucusu olan ya da bota DM atmış kullanıcılar görülebilir
  if (!u || !(botServers(a).some(s => s.members.includes(n)) || msgRaw[dmId(a.bot, n)]?.some(m => m.author === n))) return { error: 'Kullanıcı bulunamadı', code: 404 };
  return { id: uidOf(u), ad: n, gorunenAd: u.displayName || n, avatar: u.avatar || null, bot: !!u.bot, olusturuldu: u.createdAt || null };
}));
// ---- Dosya yükleme: gövde ham dosya, adı X-Dosya-Adi başlığında. Dönen id mesajda ekler: [id] ile kullanılır ----
// Ham gövde (dosya/emoji): önce token doğrulanır ve bildirilen boyut denetlenir; 25 MB'lık gövde ancak ondan sonra okunur
// (eskiden token'sız biri de sunucuya 25 MB okutup belleğe alabiliyordu).
const rawBody0 = express.raw({ type: () => true, limit: FILE_MAX + 1024 });
const rawBody = (req, res, next) => {
  const a = apiAuth(req, res); if (!a) return req.resume?.(); req.kApp = a;
  const len = +req.headers['content-length']; if (len > FILE_MAX + 1024) { res.status(413).json({ hata: 'Dosya en fazla 25 MB olabilir' }); return req.resume?.(); }
  rawBody0(req, res, err => err ? res.status(err.status === 413 ? 413 : 400).json({ hata: err.status === 413 ? 'Dosya en fazla 25 MB olabilir' : 'Gövde okunamadı' }) : next());
};
api.post('/dosyalar', rawBody, R((a, req) => {
  if (limited('botdosya|' + a.id, 30, 60e3)) return { error: 'Çok fazla dosya: dakikada en fazla 30', code: 429 };
  const buf = req.body; if (!Buffer.isBuffer(buf) || !buf.length) return { error: 'Boş dosya. Gövdeye dosyanın kendisini koy (Content-Type: application/octet-stream)', code: 400 };
  if (buf.length > FILE_MAX) return { error: 'Dosya en fazla 25 MB olabilir', code: 413 };
  let name; try { name = safeName(decodeURIComponent(String(req.headers['x-dosya-adi'] || req.headers['x-file-name'] || 'dosya'))); } catch { name = 'dosya'; }
  if (BAD_EXT.test(name)) return { error: 'Bu dosya türü güvenlik nedeniyle gönderilemez', code: 400 };
  const r = storeFile(a.bot, name, req.headers['x-dosya-turu'] || req.headers['x-file-type'], buf);
  return r.error ? r : { id: r.id, ad: r.name, boyut: r.size, tur: r.kind, url: r.url };
}));
// ---- Botun kendi emojileri (en fazla 50): mesajda :ad: yazınca her yerde görünür ----
const APP_EMOJI_MAX = 50;
api.get('/emojiler', R(a => ({ emojiler: Object.entries(a.emojis || {}).map(([ad, url]) => ({ ad, url })) })));
api.put('/emojiler/:emoji', rawBody, R((a, req) => {
  const ad = String(req.params.emoji || '').toLowerCase();
  if (!/^[a-z0-9_]{2,24}$/.test(ad)) return { error: 'Emoji adı 2-24 karakter olmalı (a-z, 0-9, _)', code: 400 };
  a.emojis ||= {};
  if (!a.emojis[ad] && Object.keys(a.emojis).length >= APP_EMOJI_MAX) return { error: `En fazla ${APP_EMOJI_MAX} emoji eklenebilir`, code: 400 };
  if (limited('botemo|' + a.id, 20, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 20 emoji', code: 429 };
  let buf = req.body; if (!Buffer.isBuffer(buf) || !buf.length) return { error: 'Gövdeye resmin kendisini koy (PNG, JPG, GIF ya da WEBP)', code: 400 };
  if (buf.length > 512 * 1024) return { error: 'Emoji en fazla 512 KB olabilir', code: 413 };
  const h = buf.subarray(0, 12).toString('hex'), ext = h.startsWith('89504e47') ? 'png' : h.startsWith('ffd8ff') ? 'jpg' : h.startsWith('47494638') ? 'gif' : h.startsWith('52494646') && buf.subarray(8, 12).toString() === 'WEBP' ? 'webp' : null;
  if (!ext) return { error: 'Sadece PNG, JPG, GIF ya da WEBP', code: 400 };
  if (ext === 'gif') buf = gifLoopForever(buf);
  const file = crypto.randomBytes(12).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOADS, file), buf);
  a.emojis[ad] = '/uploads/' + file; save();
  return { ad, url: a.emojis[ad] };
}));
api.delete('/emojiler/:emoji', R((a, req) => { const ad = String(req.params.emoji || '').toLowerCase(); if (!a.emojis?.[ad]) return { error: 'Böyle bir emoji yok', code: 404 }; delete a.emojis[ad]; save(); return { ok: true }; }));
// ---- "yazıyor..." göstergesi (yaklaşık 8 saniye görünür; uzun işlerde tekrar gönder) ----
api.post('/odalar/:cid/yaziyor', R((a, req) => {
  const f = botChan(a, req.params.cid, 'send'); if (f.error) return f;
  if (limited('bottyp|' + a.id + '|' + req.params.cid, 10, 10e3)) return { ok: true };
  io.to(req.params.cid).emit('typing', { channelId: req.params.cid, name: a.bot, long: true });
  return { ok: true };
}));
// ---- Botun durumu: çevrimiçi / boşta / rahatsız etmeyin / görünmez, durum yazısı ve etkinlik ----
// REST (PATCH /ben/durum), ağ geçidi (op 3) ve bağlanırken (op 2 içinde "durum") aynı yerden geçer.
// Türkçe harfler ve İngilizce adlar da kabul edilir: "çevrimiçi", "boşta", "rahatsız etmeyin", "online", "dnd"...
const trAscii = x => String(x ?? '').toLocaleLowerCase('tr').replace(/[çğıöşüâî]/g, c => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i' }[c])).replace(/[^a-z]/g, '');
const BOT_ST = { cevrimici: 'online', online: 'online', acik: 'online', bosta: 'idle', idle: 'idle', uzakta: 'idle', rahatsizetme: 'dnd', rahatsizetmeyin: 'dnd', mesgul: 'dnd', dnd: 'dnd', gorunmez: 'invisible', invisible: 'invisible', cevrimdisi: 'invisible', offline: 'invisible' };
const BOT_ACT = { oynuyor: 'Oynuyor', playing: 'Oynuyor', '0': 'Oynuyor', yayinda: 'Yayında', streaming: 'Yayında', '1': 'Yayında', dinliyor: 'Dinliyor', listening: 'Dinliyor', '2': 'Dinliyor',
  izliyor: 'İzliyor', watching: 'İzliyor', '3': 'İzliyor', yayin: 'Yayında', yayinyapiyor: 'Yayında', yayinliyor: 'Yayında', canli: 'Yayında', canliyayin: 'Yayında', live: 'Yayında', stream: 'Yayında', oynamak: 'Oynuyor', oyun: 'Oynuyor', dinle: 'Dinliyor', izle: 'İzliyor', yaris: 'Yarışıyor', ozel: '', custom: '', '4': '', yarisiyor: 'Yarışıyor', competing: 'Yarışıyor', '5': 'Yarışıyor' };
function botSetPresence(a, b) {
  const u = db.users[a.bot]; if (!u) return { error: 'Bot hesabı yok', code: 404 };
  b = b && typeof b === 'object' ? b : {};
  const rawSt = b.durum ?? b.status, st = rawSt === undefined || rawSt === null || rawSt === '' ? null : BOT_ST[trAscii(rawSt)];
  if (rawSt !== undefined && rawSt !== null && rawSt !== '' && !st) return { error: `Bilinmeyen durum "${String(rawSt).slice(0, 20)}". Kullan: cevrimici, bosta, rahatsizetme, gorunmez`, code: 400 };
  let yazi = b.yazi ?? b.text;
  const act = b.aktivite ?? b.etkinlik ?? (Array.isArray(b.activities) ? b.activities[0] : b.activity);
  if (act && typeof act === 'object') {
    const ad = String(act.ad ?? act.name ?? act.state ?? '').trim(), tk = trAscii(act.tur ?? act.type ?? 'oynuyor') || String(act.type ?? ''), lab = BOT_ACT[tk] ?? BOT_ACT[String(act.type)];
    if (lab === undefined) return { error: `Bilinmeyen aktivite türü "${String(act.tur ?? act.type).slice(0, 20)}". Kullan: oynuyor, yayinda, dinliyor, izliyor, yarisiyor, ozel`, code: 400 };
    if (ad) yazi = lab ? `${lab}: ${ad}` : ad;
  } else if (typeof act === 'string' && act.trim()) yazi = `Oynuyor: ${act.trim()}`;
  if (!st && yazi === undefined) return { error: 'Gönderilecek bir şey yok: durum, yazi ya da aktivite ver', code: 400 };
  if (limited('botdurum|' + a.id, 10, 60e3)) return { error: 'Durumu dakikada en fazla 10 kez değiştirebilirsin', code: 429 };
  let prof = false;
  if (st) u.presence = st;
  if (yazi !== undefined && yazi !== null) { const t = noPing(clean(yazi, 80)); if (t !== (u.status || '')) { u.status = t; prof = true; } }
  save(); pushPresence(); if (prof) pushUsers(true);
  return { durum: { online: 'cevrimici', idle: 'bosta', dnd: 'rahatsizetme', invisible: 'gorunmez' }[u.presence || 'online'], yazi: u.status || '' };
}
api.patch('/ben/durum', R((a, req) => botSetPresence(a, req.body)));
api.put('/ben/durum', R((a, req) => botSetPresence(a, req.body)));
api.get('/ben/durum', R(a => { const u = db.users[a.bot] || {}; return { durum: { online: 'cevrimici', idle: 'bosta', dnd: 'rahatsizetme', invisible: 'gorunmez' }[u.presence || 'online'], yazi: u.status || '', bagli: botConnsOf(a.id).length > 0 }; }));
api.get('/ben', R(a => ({ bot: appView(a), sunucuSayisi: botServers(a).length, erisim: reachOf(a), esik: REACH_MAX, dogrulandi: !!a.verified, icerikIzni: contentOk(a) })));
api.get('/sunucular', R(a => ({ sunucular: botServers(a).map(s => botServerView(a, s)) })));
api.get('/sunucular/:sid', R((a, req) => { const s = botSrv(a, req.params.sid); return s ? botServerView(a, s) : { error: 'Sunucu bulunamadı', code: 404 }; }));
api.get('/sunucular/:sid/uyeler', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  const q = String(req.query.ara ?? req.query.q ?? '').trim().toLocaleLowerCase('tr').slice(0, 40), lim = Math.min(Math.max(parseInt(req.query.limit) || (q ? 25 : 2000), 1), 2000);
  if (!q) return { uyeler: s.members.slice(0, lim).map(n => memberView(s, n)) };
  const hit = n => { const d = (db.users[n]?.displayName || '').toLocaleLowerCase('tr'), l = n.toLocaleLowerCase('tr'); return l.startsWith(q) || d.startsWith(q) ? 2 : l.includes(q) || d.includes(q) ? 1 : 0; };
  return { uyeler: s.members.map(n => [n, hit(n)]).filter(x => x[1]).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'tr')).slice(0, lim).map(x => memberView(s, x[0])) }; }));
// Kişinin yetkileri: sunucu yetkileri + (oda verilirse) o odadaki izinleri. Bot kendi kontrolünü buna göre yapar.
api.get('/sunucular/:sid/uyeler/:ad/izinler', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s || !s.members.includes(req.params.ad)) return { error: 'Üye bulunamadı', code: 404 };
  const n = req.params.ad, out = { ad: n, sahip: s.owner === n, yonetici: s.owner === n || can(s, n, 'administrator'), izinler: [...permsOf(s, n)], roller: s.memberRoles?.[n] || [], botunUstunde: !outranks(s, a.bot, n) };
  const cid = req.query.oda; if (cid) { const c = s.channels.find(x => x.id === cid); if (!c || !seesChannel(s, c, a.bot)) return { error: 'Oda bulunamadı', code: 404 }; out.oda = { id: c.id, ...Object.fromEntries(CH_KEYS.map(k => [k, chPerm(s, c, n, k)])) }; }
  return out; }));
api.get('/sunucular/:sid/roller', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; return { roller: (s.customRoles || []).map(roleView), izinListesi: PERMS }; }));
// Energy (boost): toplam, seviye ve kimin kaç Energy gönderdiği. Bot bunu kullanarak kendi "destekçi" rolünü verebilir.
api.get('/sunucular/:sid/energy', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  return { toplam: energyTotal(s), seviye: energyLevel(s), sonrakiSeviye: ENERGY_LV[energyLevel(s) + 1] ?? null, gonderenler: Object.entries(s.energy || {}).filter(([n, k]) => k > 0 && s.members.includes(n)).sort((x, y) => y[1] - x[1]).map(([n, k]) => ({ id: db.users[n] ? uidOf(db.users[n]) : null, ad: n, adet: k })) }; }));
// Sesli odalar: kim nerede, mikrofon/kulaklık durumu. Değişiklikler "ses" niyetiyle SES_DURUMU olayı olarak gelir.
api.get('/sunucular/:sid/ses', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; return { sunucu: s.id, odalar: botVoiceView(a, s) }; }));
// Sesteki kişiyi taşı / sesten çıkar / sunucuda sustur / susturmayı kaldır (voiceMove / voiceMute izni gerekir)
api.post('/sunucular/:sid/uyeler/:ad/ses', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s || !s.members.includes(req.params.ad)) return { error: 'Üye bulunamadı', code: 404 };
  const b = req.body || {}, act = { tasi: 'move', cikar: 'disconnect', sustur: 'mute', ac: 'unmute', move: 'move', disconnect: 'disconnect', mute: 'mute', unmute: 'unmute' }[b.islem ?? b.action];
  if (!act) return { error: 'islem şunlardan biri olmalı: tasi, cikar, sustur, ac' };
  if (limited('botvc|' + a.id, 30, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 30 ses işlemi', code: 429 };
  const r = voiceModDo(s, a.bot, req.params.ad, act, b.oda ?? b.channel); return r.error ? { error: r.error.replace(/yetkin yok/, 'botun izni yok (voiceMute / voiceMove)'), code: 403 } : r; }));
api.get('/sunucular/:sid/uyeler/:ad', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s || !s.members.includes(req.params.ad)) return { error: 'Üye bulunamadı', code: 404 }; return memberView(s, req.params.ad); }));
api.get('/odalar/:cid', R((a, req) => { const f = botChan(a, req.params.cid); if (f.error) return f; if (f.dm) return { id: req.params.cid, tur: 'dm', kisiler: dmPeers(req.params.cid) }; return { id: f.c.id, ad: f.c.name, tur: f.c.type, konu: f.c.topic || '', sunucu: f.s.id, yazabilir: chPerm(f.s, f.c, a.bot, 'send') }; }));
api.get('/odalar/:cid/mesajlar', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid, cid.startsWith('dm:') ? 'view' : 'history'); if (f.error) return f;
  const list = db.messages[cid] || [], lim = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 100);
  let end = list.length; if (req.query.once) { const i = list.findIndex(m => m.id === req.query.once); if (i >= 0) end = i; }
  return { mesajlar: list.slice(Math.max(0, end - lim), end).filter(m => !m.enc).map(m => msgForBot(a, cid, m, cid.startsWith('dm:') || contentOk(a) ? true : false)) };
}));
api.get('/odalar/:cid/mesajlar/:mid', R((a, req) => { const f = botChan(a, req.params.cid); if (f.error) return f; const m = findMsg(req.params.cid, req.params.mid); return m && !m.enc ? msgForBot(a, req.params.cid, m, req.params.cid.startsWith('dm:') || contentOk(a)) : { error: 'Mesaj yok', code: 404 }; }));
api.post('/odalar/:cid/mesajlar', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid, 'send'); if (f.error) return f;
  const now = Date.now(), k = a.id + '|' + cid, h = (chanHits.get(k) || []).filter(t => now - t < 5000);
  if (h.length >= 10) return { error: 'Bu odaya çok hızlı yazıyorsun: 5 saniyede en fazla 10 mesaj', code: 429 }; // botun genel sınırı (saniyede 10 istek) ayrıca geçerli
  h.push(now); chanHits.set(k, h);
  if (!f.dm && timedOut(f.s, a.bot)) return { error: 'Bot bu sunucuda susturulmuş', code: 403 };
  const body = msgBody(req.body || {}); let extra = {};
  const rid = req.body?.yanit ?? req.body?.message_reference?.message_id; if (rid) { const r = findMsg(cid, rid); if (r) extra.replyTo = { id: r.id, author: r.author, text: r.enc ? '' : (r.text || '').slice(0, 100) }; }
  const r = appPost(a, cid, body, extra); return r.error ? r : { mesaj: msgForBot(a, cid, r.msg, true), ...(body.uyari ? { uyari: body.uyari } : {}) };
}));
api.patch('/odalar/:cid/mesajlar/:mid', R((a, req) => { const f = botChan(a, req.params.cid); if (f.error) return f; return editAppMsg(a, req.params.cid, req.params.mid, req.body || {}); }));
api.delete('/odalar/:cid/mesajlar/:mid', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid); if (f.error) return f;
  const list = db.messages[cid] || [], m = list.find(x => x.id === req.params.mid); if (!m) return { error: 'Mesaj yok', code: 404 };
  if (m.author !== a.bot && (f.dm || !can(f.s, a.bot, 'manageMessages'))) return { error: 'Başkasının mesajını silmek için "Mesajları yönet" izni gerekli', code: 403 };
  db.messages[cid] = list.filter(x => !sameObj(x, m)); if (m.author !== a.bot && !f.dm) audit(f.s, a.bot, 'Mesaj sildi (bot)', m.author || '');
  save(); io.to(cid).emit('remove', { channelId: cid, msgId: m.id }); unActivity(cid, [m]); return { ok: true };
}));
api.put('/odalar/:cid/mesajlar/:mid/tepkiler/:emoji', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid, cid.startsWith('dm:') ? 'view' : 'react'); if (f.error) return f;
  const m = findMsg(cid, req.params.mid); if (!m) return { error: 'Mesaj yok', code: 404 };
  let e; try { e = decodeURIComponent(req.params.emoji); } catch { return { error: 'Geçersiz emoji' }; }
  const cm = /^:([a-z0-9_]{2,24}):$/.exec(e); // özel emoji: sadece o sunucunun emojisi (insanlarla aynı kural)
  if (cm) { if (!f.s?.emojis?.[cm[1]]) return { error: 'Bu emoji bu sunucuda yok', code: 404 }; }
  else { e = clean(e, 32); if (!e || !/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u.test(e) || /[\p{L}\p{N}]{2}/u.test(e.replace(/[0-9#*]\uFE0F?\u20E3/g, ''))) return { error: 'Bu bir emoji değil' }; }
  if (!m.reactions?.[e] && Object.keys(m.reactions || {}).length >= 20) return { error: 'Bir mesajda en fazla 20 farklı tepki olabilir' };
  if (f.s && timedOut(f.s, a.bot)) return { error: 'Bot bu sunucuda susturulmuş', code: 403 };
  const arr = ((m.reactions ||= {})[e] ||= []); if (arr.includes(a.bot)) return { ok: true }; arr.push(a.bot); save(); io.to(cid).emit('update', { channelId: cid, msg: m }); return { ok: true };
}));
api.delete('/odalar/:cid/mesajlar/:mid/tepkiler/:emoji', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid); if (f.error) return f; const m = findMsg(cid, req.params.mid); if (!m) return { error: 'Mesaj yok', code: 404 };
  let e; try { e = decodeURIComponent(req.params.emoji); } catch { return { error: 'Geçersiz emoji' }; } if (!/^:[a-z0-9_]{2,24}:$/.test(e)) e = clean(e, 32);
  const arr = m.reactions?.[e], i = arr ? arr.indexOf(a.bot) : -1; if (i < 0) return { ok: true }; // değişiklik yoksa yayın da yok
  arr.splice(i, 1); if (!arr.length) delete m.reactions[e]; save(); io.to(cid).emit('update', { channelId: cid, msg: m }); return { ok: true };
}));
api.put('/odalar/:cid/sabitler/:mid', R((a, req) => { const f = botChan(a, req.params.cid); if (f.error) return f; if (!f.dm && !can(f.s, a.bot, 'pinMessages') && !can(f.s, a.bot, 'manageMessages')) return { error: 'Sabitleme izni yok', code: 403 }; const m = findMsg(req.params.cid, req.params.mid); if (!m) return { error: 'Mesaj yok', code: 404 }; m.pinned = true; save(); io.to(req.params.cid).emit('update', { channelId: req.params.cid, msg: m }); return { ok: true }; }));
api.delete('/odalar/:cid/sabitler/:mid', R((a, req) => { const f = botChan(a, req.params.cid); if (f.error) return f; if (!f.dm && !can(f.s, a.bot, 'pinMessages') && !can(f.s, a.bot, 'manageMessages')) return { error: 'Sabitleme izni yok', code: 403 }; const m = findMsg(req.params.cid, req.params.mid); if (!m) return { error: 'Mesaj yok', code: 404 }; delete m.pinned; save(); io.to(req.params.cid).emit('update', { channelId: req.params.cid, msg: m }); return { ok: true }; }));
// Bottan özel mesaj: ortak bir sunucu gerekir ve kişi bot DM'lerini kapatmamış olmalı
api.post('/kullanicilar/:ad/dm', R((a, req) => {
  const n = req.params.ad, u = db.users[n]; if (!u || u.bot) return { error: 'Kişi bulunamadı', code: 404 };
  if (a.dmOk === false) return { error: 'Bu uygulamada DM kapalı (Geliştirici Portalı)', code: 403 };
  if (u.botDmOff) return { error: 'Bu kişi botlardan özel mesaj almıyor', code: 403 };
  if (u.blocked?.includes(a.bot)) return { error: 'Bu kişi botu engellemiş', code: 403 };
  if (isMinor(u) && !msgRaw[dmId(a.bot, n)]?.some(m => m.author === n)) return { error: 'Bu kişiye bot önce yazamaz (18 yaş altı); kişi bota yazdıktan sonra cevap verilebilir', code: 403 };
  if (!botServers(a).some(s => s.members.includes(n)) && !msgRaw[dmId(a.bot, n)]?.some(m => m.author === n)) return { error: 'Bot ile bu kişinin ortak bir sunucusu yok', code: 403 };
  if (limited('botdm|' + a.id, 30, 60e3) || limited('botdm1|' + a.id + '|' + n, 5, 60e3)) return { error: 'Çok fazla DM: dakikada en fazla 30 (kişi başı 5)', code: 429 };
  const cid = dmId(a.bot, n), r = appPost(a, cid, msgBody(req.body || {})); return r.error ? r : { oda: cid, mesaj: msgForBot(a, cid, r.msg, true) };
}));
// Üye yönetimi (bot rolünün izinleri ve rol sırası geçerli)
// Rol ver/al: hedef üyenin rütbesine bakılmaz (sahip dahil), sadece rol botun en üst rolünün altında olmalı (Discord gibi)
const botRoleMember = (a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; const n = req.params.ad; if (!s.members.includes(n)) return { error: 'Üye bulunamadı', code: 404 };
  if (!can(s, a.bot, 'manageRoles')) return { error: 'Botun "manageRoles" izni yok', code: 403 }; return { s, n }; };
const botMod = (a, req, perm) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; const n = req.params.ad; if (!s.members.includes(n)) return { error: 'Üye bulunamadı', code: 404 };
  if (!can(s, a.bot, perm)) return { error: `Botun "${perm}" izni yok`, code: 403 }; if (n === s.owner || !outranks(s, a.bot, n)) return { error: 'Bu üye botun rolünden üstte', code: 403 }; return { s, n }; };
api.put('/sunucular/:sid/uyeler/:ad/roller/:rid', R((a, req) => {
  const x = botRoleMember(a, req); if (x.error) return x; const { s, n } = x, rid = req.params.rid;
  const i = s.customRoles.findIndex(r => r.id === rid); if (i < 0) return { error: 'Rol yok', code: 404 };
  const mine = (s.memberRoles[a.bot] || []).map(id => s.customRoles.findIndex(r => r.id === id)).filter(k => k >= 0); if (!mine.length || Math.min(...mine) >= i) return { error: 'Bot sadece kendi rolünden aşağıdaki rolleri verebilir', code: 403 };
  if (s.customRoles[i].managed || s.customRoles[i].bot) return { error: 'Bot rolleri elle verilemez', code: 403 };
  // Yetki yükseltme koruması: bot (ve onu yazan kişi) kendinde olmayan bir yetkiyi rol üzerinden kimseye (kendine de) veremez
  { const mine = permsOf(s, a.bot), adm = s.owner === a.bot || mine.has('administrator');
    const no = (s.customRoles[i].perms || []).filter(p => !adm && (!mine.has(p) || p === 'administrator'));
    if (no.length) return { error: `Bu rolde botun sahip olmadığı yetkiler var (${no.join(', ')}), bot bu rolü veremez`, code: 403 }; }
  const l = (s.memberRoles[n] ||= []); if (!l.includes(rid)) l.push(rid); audit(s, a.bot, 'Rol verdi (bot)', `${n} · ${s.customRoles[i].name}`); save(); pushServersSoon(membersOf(s)); botMember(s, n, 'update'); return { ok: true };
}));
api.delete('/sunucular/:sid/uyeler/:ad/roller/:rid', R((a, req) => {
  const x = botRoleMember(a, req); if (x.error) return x; const { s, n } = x, rid = req.params.rid, i = s.customRoles.findIndex(r => r.id === rid); if (i < 0) return { error: 'Rol yok', code: 404 };
  const mine = (s.memberRoles[a.bot] || []).map(id => s.customRoles.findIndex(r => r.id === id)).filter(k => k >= 0); if (!mine.length || Math.min(...mine) >= i) return { error: 'Bot sadece kendi rolünden aşağıdaki rolleri alabilir', code: 403 };
  s.memberRoles[n] = (s.memberRoles[n] || []).filter(r => r !== rid); if (!s.memberRoles[n].length) delete s.memberRoles[n]; audit(s, a.bot, 'Rol aldı (bot)', `${n} · ${s.customRoles[i].name}`); save(); pushServersSoon(membersOf(s)); botMember(s, n, 'update'); return { ok: true };
}));
// ---- Rol aç / düzenle / sil (kurulum sihirbazları için). Bot sadece kendi en üst rolünün altındaki rollerle uğraşır ve sadece kendinde olan izinleri verebilir.
const botTopIdx = (s, bot) => { const l = (s.memberRoles[bot] || []).map(x => s.customRoles.findIndex(r => r.id === x)).filter(k => k >= 0); return l.length ? Math.min(...l) : -1; };
function botRoleFields(a, s, b, r) {
  const out = {};
  if ('ad' in b || 'name' in b) { const n = clean(b.ad ?? b.name, 30); if (!n) return { error: 'Rol adı boş olamaz' }; out.name = n; } else if (!r) return { error: 'Rol adı gerekli (ad)' };
  const renk = b.renk ?? b.color; if (renk !== undefined) { if (renk === null) out.color = '#99aab5'; else if (/^#[0-9a-f]{6}$/i.test(String(renk))) out.color = String(renk).toLowerCase(); else if (Number.isInteger(renk)) out.color = '#' + renk.toString(16).padStart(6, '0'); else return { error: 'renk: "#ff4655" biçiminde olmalı' }; }
  const iz = b.izinler ?? b.permissions; if (iz !== undefined) {
    if (!Array.isArray(iz)) return { error: 'izinler dizi olmalı, ör. ["manageMessages", "kick"]. Liste: GET /sunucular/:id/roller → izinListesi' };
    const bad = iz.filter(p => !PERMS.includes(p)); if (bad.length) return { error: `Bilinmeyen izin: ${bad.join(', ')}` };
    const mine = permsOf(s, a.bot), adm = mine.has('administrator') || s.owner === a.bot;
    const no = iz.filter(p => !adm && (!mine.has(p) || p === 'administrator')); if (no.length) return { error: `Bot kendinde olmayan izni veremez: ${no.join(', ')}`, code: 403 };
    out.perms = [...new Set(iz)]; }
  for (const [k, ks] of [['hoist', ['ayriGoster', 'hoist']], ['mentionable', ['etiketlenebilir', 'mentionable']]]) { const v = b[ks[0]] ?? b[ks[1]]; if (v !== undefined) out[k] = !!v; }
  const sm = b.simge ?? b.icon; if (sm !== undefined) out.icon = sm ? [...clean(String(sm), 16)].slice(0, 2).join('') || null : null;
  return out;
}
function roleEvent(s, t, r) { for (const n of botsOfSrv(s)) { const a = appOf(n); if (a && !a.killed) gwDispatch(a.id, t, t === 'ROL_SILINDI' ? { id: r.id, sunucu: s.id } : { ...roleView(r, idxOf(s.customRoles, r)), sunucu: s.id }); } }
api.post('/sunucular/:sid/roller', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!can(s, a.bot, 'manageRoles')) return { error: 'Botun bu sunucuda "manageRoles" (rolleri yönet) izni yok', code: 403 };
  if (limited('botrol|' + a.id, 20, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 20 rol işlemi', code: 429 };
  if (s.customRoles.length >= MAX_ROLES) return { error: `En fazla ${MAX_ROLES} rol olabilir` };
  const top = botTopIdx(s, a.bot); if (top < 0 && s.owner !== a.bot) return { error: 'Botun bir rolü yok, rol açamaz', code: 403 };
  const f = botRoleFields(a, s, req.body || {}); if (f.error) return f;
  const r = { id: id(), name: f.name, color: f.color || '#99aab5', perms: f.perms || [], hoist: !!f.hoist, icon: f.icon || null, mentionable: f.mentionable ?? true };
  s.customRoles.splice(top + 1, 0, r); // botun rolünün hemen altına
  audit(s, a.bot, 'Rol oluşturdu (bot)', r.name); save(); pushServersSoon(membersOf(s)); roleEvent(s, 'ROL_OLUSTU', r);
  return roleView(r, idxOf(s.customRoles, r));
}));
const botRoleTarget = (a, s, rid) => { const i = s.customRoles.findIndex(r => r.id === rid); if (i < 0) return { error: 'Rol yok', code: 404 };
  const r = s.customRoles[i]; if (r.managed || r.bot) return { error: 'Bot rolleri düzenlenemez', code: 403 };
  if (s.owner !== a.bot && botTopIdx(s, a.bot) >= i) return { error: 'Bot sadece kendi rolünün altındaki rolleri düzenleyebilir', code: 403 }; return { r }; };
api.patch('/sunucular/:sid/roller/:rid', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!can(s, a.bot, 'manageRoles')) return { error: 'Botun bu sunucuda "manageRoles" (rolleri yönet) izni yok', code: 403 };
  if (limited('botrol|' + a.id, 20, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 20 rol işlemi', code: 429 };
  const x = botRoleTarget(a, s, req.params.rid); if (x.error) return x;
  const f = botRoleFields(a, s, req.body || {}, x.r); if (f.error) return f; if (!Object.keys(f).length) return { error: 'Değiştirilecek alan yok (ad, renk, izinler, ayriGoster, etiketlenebilir, simge)' };
  Object.assign(x.r, f); audit(s, a.bot, 'Rolü düzenledi (bot)', x.r.name); save(); pushServersSoon(membersOf(s)); roleEvent(s, 'ROL_GUNCELLENDI', x.r);
  return roleView(x.r, s.customRoles.indexOf(x.r));
}));
api.delete('/sunucular/:sid/roller/:rid', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!can(s, a.bot, 'manageRoles')) return { error: 'Botun bu sunucuda "manageRoles" (rolleri yönet) izni yok', code: 403 };
  if (limited('botrol|' + a.id, 20, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 20 rol işlemi', code: 429 };
  const x = botRoleTarget(a, s, req.params.rid); if (x.error) return x; const r = x.r;
  s.customRoles = s.customRoles.filter(y => !sameObj(y, r));
  for (const n in s.memberRoles) { s.memberRoles[n] = s.memberRoles[n].filter(y => y !== r.id); if (!s.memberRoles[n].length) delete s.memberRoles[n]; }
  for (const c of [...s.channels, ...(s.categories || [])]) if (c.perms?.[r.id]) delete c.perms[r.id];
  audit(s, a.bot, 'Rolü sildi (bot)', r.name); save(); pushServersSoon(membersOf(s)); roleEvent(s, 'ROL_SILINDI', r); return { ok: true };
}));
api.post('/sunucular/:sid/uyeler/:ad/sustur', R((a, req) => {
  const x = botMod(a, req, 'timeout'); if (x.error) return x; const { s, n } = x, dk0 = parseInt(req.body?.dakika), dk = Math.min(Math.max(Number.isFinite(dk0) ? dk0 : 10, 0), 40320);
  if (!dk) delete s.timeouts[n]; else s.timeouts[n] = Date.now() + dk * 60e3; audit(s, a.bot, dk ? 'Susturdu (bot)' : 'Susturmayı kaldırdı (bot)', n + (req.body?.sebep ? ' · ' + clean(req.body.sebep, 120) : '')); save(); pushServersSoon(membersOf(s)); if (dk) io.to('user:' + n).emit('toast', `${s.name} sunucusunda ${dk} dakika susturuldun`); return { ok: true };
}));
api.delete('/sunucular/:sid/uyeler/:ad', R((a, req) => {
  const x = botMod(a, req, 'kick'); if (x.error) return x; const { s, n } = x;
  if (nukeCheck(s, a.bot, 'üye atma')) return { error: 'Kısa sürede çok fazla üye attın, işlem durduruldu', code: 429 };
  s.members = s.members.filter(m => m !== n); wipeMember(s, n); audit(s, a.bot, 'Sunucudan attı (bot)', n + (req.body?.sebep ? ' · ' + clean(req.body.sebep, 120) : ''));
  voiceKick(s.channels.map(c => c.id), n, 'Sunucudan çıkarıldın'); save(); pushServers([n, ...s.members]); io.to('user:' + n).emit('toast', `${s.name} sunucusundan çıkarıldın`); botMember(s, n, 'leave', { by: a.bot, islem: 'atildi', sebep: clean(req.body?.sebep, 120) }); return { ok: true };
}));
api.put('/sunucular/:sid/yasaklar/:ad', R((a, req) => {
  const x = botMod(a, req, 'ban'); if (x.error) return x; const { s, n } = x;
  if (nukeCheck(s, a.bot, 'yasaklama')) return { error: 'Kısa sürede çok fazla yasaklama, işlem durduruldu', code: 429 };
  s.bans[n] = { by: a.bot, time: Date.now(), reason: clean(req.body?.sebep, 120) }; s.members = s.members.filter(m => m !== n); wipeMember(s, n);
  audit(s, a.bot, 'Yasakladı (bot)', n); voiceKick(s.channels.map(c => c.id), n, 'Sunucudan yasaklandın'); save(); pushServers([n, ...s.members]); io.to('user:' + n).emit('toast', `${s.name} sunucusundan yasaklandın`); botMember(s, n, 'leave', { by: a.bot, islem: 'yasaklandi', sebep: clean(req.body?.sebep, 120) }); return { ok: true };
}));
api.delete('/sunucular/:sid/uyeler/:ad/sustur', R((a, req) => {
  const x = botMod(a, req, 'timeout'); if (x.error) return x; const { s, n } = x;
  delete s.timeouts[n]; audit(s, a.bot, 'Susturmayı kaldırdı (bot)', n); save(); pushServersSoon(membersOf(s)); botMember(s, n, 'update'); return { ok: true };
}));
api.get('/sunucular/:sid/yasaklar', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; if (!can(s, a.bot, 'ban')) return { error: 'Botun "ban" izni yok', code: 403 };
  return { yasaklar: Object.entries(s.bans || {}).map(([ad, b]) => ({ ad, id: db.users[ad] ? uidOf(db.users[ad]) : null, sebep: b?.reason || '', yapan: b?.by || null, zaman: b?.time || null })) };
}));
api.delete('/sunucular/:sid/yasaklar/:ad', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; if (!can(s, a.bot, 'ban')) return { error: 'Botun "ban" izni yok', code: 403 };
  const n = req.params.ad; if (!s.bans?.[n]) return { error: 'Bu kişi yasaklı değil', code: 404 };
  delete s.bans[n]; audit(s, a.bot, 'Yasağı kaldırdı (bot)', n); save(); pushServersSoon(membersOf(s)); return { ok: true };
}));
api.get('/odalar/:cid/sabitler', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid, cid.startsWith('dm:') ? 'view' : 'history'); if (f.error) return f;
  return { mesajlar: (db.messages[cid] || []).filter(m => m.pinned && !m.enc).slice(-50).map(m => msgForBot(a, cid, m, cid.startsWith('dm:') || contentOk(a))) };
}));
// Toplu silme (/temizle komutları için): en fazla 100 mesaj, son 14 gün; sunucu sahibinin mesajları atlanır
api.post('/odalar/:cid/mesajlar/toplu-sil', R((a, req) => {
  const cid = req.params.cid, f = botChan(a, cid); if (f.error) return f;
  if (f.dm) return { error: 'DM\'de toplu silme yok', code: 400 };
  if (!can(f.s, a.bot, 'manageMessages')) return { error: 'Toplu silme için "Mesajları yönet" izni gerekli', code: 403 };
  if (limited('bottoplu|' + a.id, 5, 60e3)) return { error: 'Dakikada en fazla 5 toplu silme', code: 429 };
  const list = db.messages[cid] || [], b = req.body || {}, old = Date.now() - 14 * 864e5;
  let pick = Array.isArray(b.mesajlar ?? b.messages) ? new Set((b.mesajlar ?? b.messages).slice(0, 100).map(String)) : null;
  const adet = Math.min(Math.max(parseInt(b.adet ?? b.limit) || 0, 0), 100);
  if (!pick && !adet) return { error: 'mesajlar (id listesi) ya da adet (1-100) ver', code: 400 };
  const kim = b.kisi ?? b.yazar ?? null;
  let cand = list.filter(m => m.time > old && (!kim || m.author === kim));
  cand = pick ? cand.filter(m => pick.has(m.id)) : cand.slice(-adet);
  if (!cand.length) return { silinen: 0 };
  const del = new Set(cand); db.messages[cid] = list.filter(m => !del.has(m));
  audit(f.s, a.bot, 'Toplu mesaj sildi (bot)', `${cand.length} mesaj${kim ? ' · ' + kim : ''}`); save();
  for (const m of cand) io.to(cid).emit('remove', { channelId: cid, msgId: m.id });
  unActivity(cid, cand); return { silinen: cand.length };
}));
// Komutlar: tamamını tek seferde yaz (PUT) ya da oku (GET); her yerde geçerli ya da tek sunucuya özel
api.get('/komutlar', R(a => ({ komutlar: a.cmds || [] })));
api.put('/komutlar', R((a, req) => { const r = cleanCmds(Array.isArray(req.body) ? req.body : req.body?.komutlar); if (r.error) return r;
  if (JSON.stringify(unwrap(a.cmds) || []) === JSON.stringify(r.list)) return { komutlar: a.cmds || [], degismedi: true }; // her açılışta aynı listeyi yazan botlar bütün üyelere yayın yaptırmasın
  if (limited('botcmd|' + a.id, 10, 600e3)) return { error: 'Komut listesi çok sık değişiyor: 10 dakikada en fazla 10 kez', code: 429 };
  a.cmds = r.list; save(); for (const s of botServers(a)) pushServersSoon(membersOf(s)); return { komutlar: a.cmds }; }));
// ---- Oda ve kategori yönetimi (manageChannels izni gerekir) ----
const botChMgr = (a, s) => s && can(s, a.bot, 'manageChannels');
api.get('/sunucular/:sid/odalar', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  return { odalar: s.channels.filter(c => seesChannel(s, c, a.bot)).map(c => chBotView(s, c, a.bot)), kategoriler: s.categories.map(k => catBotView(s, k)) }; }));
api.get('/sunucular/:sid/kategoriler', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; return { kategoriler: s.categories.map(k => catBotView(s, k)) }; }));
api.post('/sunucular/:sid/odalar', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  if (limited('botch|' + a.id + '|' + s.id, 10, 60e3)) return { error: 'Çok hızlı oda açıyorsun: dakikada en fazla 10', code: 429 };
  const b = req.body || {};
  // Talep (ticket) odası tek istekte: { ozel: true, kisiler: ['ali'], roller: [rolId], izinler: { hedef: { view, send } } }
  const ov = {}; const put = (k, v) => { const t = ovTarget(s, k); if (t) ov[t] = { ...(ov[t] || {}), ...v }; };
  for (const k of [].concat(b.kisiler || [])) put(k, { view: true, send: true, history: true, attach: true });
  for (const k of [].concat(b.roller || [])) put(k, { view: true, send: true, history: true });
  if (b.izinler && typeof b.izinler === 'object') for (const [k, v] of Object.entries(b.izinler)) { const o = {}; for (const [k0, x] of Object.entries(v || {})) { const kk = OV_TR[k0] || k0; if (CH_KEYS.includes(kk) && typeof x === 'boolean') o[kk] = x; } put(k, o); }
  { const g = botOvGuard(a, s, {}, ov); if (g) return g; } // izinler oda açılmadan denetlenir
  const r = addChannel(s, a.bot, { name: b.ad ?? b.name, type: b.tur ?? b.type, cat: b.kategori ?? b.parent ?? null, priv: !!((b.ozel ?? b.private) || b.kisiler), topic: b.konu ?? b.topic });
  if (r.error) return r;
  if (Object.keys(ov).length) { const c = r.c; if (c.sync) { c.perms = JSON.parse(JSON.stringify(catOf(s, c)?.perms || {})); c.sync = false; } c.perms = { ...(c.perms || {}), ...ov }; c.perms['u:' + a.bot] = { ...(c.perms['u:' + a.bot] || {}), view: true, send: true }; save(); pushServersSoon(membersOf(s)); chEvent(s, 'ODA_GUNCELLENDI', c); }
  return chBotView(s, r.c, a.bot);
}));
// Oda izinleri (gizli oda, ticket odası): hedef = herkes | rol id'si | kişi adı/kimliği. Gövde: { view: true, send: false, ... } (null = devral)
const OV_TR = { gor: 'view', gorme: 'view', yaz: 'send', yazma: 'send', gecmis: 'history', baglan: 'connect', baglanma: 'connect', dosya: 'attach', tepki: 'react', konus: 'speak', konusma: 'speak', kamera: 'video', yayin: 'stream' };
function ovTarget(s, h) {
  h = String(h || ''); if (['herkes', '@everyone', 'everyone', s.id].includes(h)) return '@everyone';
  if (s.customRoles.some(r => r.id === h)) return h; const n = nameOfRef(h.replace(/^(u:|kisi:)/, '')) || h.replace(/^(u:|kisi:)/, ''); return s.members.includes(n) ? 'u:' + n : null;
}
const catBotView = (s, k) => ({ id: k.id, ad: k.name, ozel: everyoneDenied(k.perms || {}, 'view'), izinAyarlari: ovView(k.perms || {}), odalar: s.channels.filter(c => c.cat === k.id).map(c => c.id) });
// { roller, kisiler, izinler } gövdesinden izin tablosu (oda ve kategori açarken)
function ovBuild(s, b) {
  const ov = {}; const put = (k, v) => { const t = ovTarget(s, k); if (!t) return false; ov[t] = { ...(ov[t] || {}), ...v }; return true; };
  for (const k of [].concat(b.kisiler || [])) if (!put(k, { view: true, send: true, history: true, attach: true, connect: true, speak: true })) return { error: `kisiler: "${k}" sunucuda yok`, code: 404 };
  for (const k of [].concat(b.roller || [])) if (!put(k, { view: true, send: true, history: true, connect: true, speak: true })) return { error: `roller: "${k}" bulunamadı`, code: 404 };
  if (b.izinler && typeof b.izinler === 'object') for (const [k, v] of Object.entries(b.izinler)) { const o = {}; for (const [k0, x] of Object.entries(v || {})) { const kk = OV_TR[k0] || k0; if (!CH_KEYS.includes(kk)) return { error: `Bilinmeyen izin: ${k0}. Geçerli: ${CH_KEYS.join(', ')}` }; if (typeof x === 'boolean') o[kk] = x; } if (!put(k, o)) return { error: `izinler: hedef "${k}" bulunamadı`, code: 404 }; }
  return ov;
}
// Bot izin koruması (insanlardaki ovGuard gibi): botun rolünden yüksek ya da eşit rollere / kişilere dokunamaz,
// mesaj yönetimi ve @herkes izinlerini ancak kendinde o yetki varsa verebilir. Böylece bot sahibi bot üzerinden kendine yetki alamaz.
function botOvGuard(a, s, before = {}, after = {}) {
  if (s.owner === a.bot || can(s, a.bot, 'administrator')) return null;
  const top = botTopIdx(s, a.bot);
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const changed = CH_KEYS.filter(k => before[t]?.[k] !== after[t]?.[k]); if (!changed.length) continue;
    // Üstteki rol/kişiye sadece sıradan erişim AÇILABİLİR (ticket odasında moderatörü eklemek gibi); kısıtlamak ya da güçlü izin vermek olmaz
    const sadeceAc = changed.every(k => !['manage', 'mention', 'muzikYonet'].includes(k) && after[t]?.[k] === true);
    if (t.startsWith('u:')) { const n = t.slice(2); if (n !== a.bot && !sadeceAc && (n === s.owner || !outranks(s, a.bot, n))) return { error: `${n} botun rolünden üstte ya da eşit, izinlerine dokunulamaz`, code: 403 }; }
    else if (t !== '@everyone') { const i = s.customRoles.findIndex(r => r.id === t); if (i >= 0 && !sadeceAc && (top < 0 || i <= top)) return { error: `"${s.customRoles[i].name}" rolü botun rolünden üstte ya da eşit, izinlerine dokunulamaz`, code: 403 }; }
    if (changed.includes('manage') && !can(s, a.bot, 'manageMessages')) return { error: 'Botun "manageMessages" izni olmadan mesaj yönetimi izni verilemez', code: 403 };
    if (changed.includes('mention') && !can(s, a.bot, 'mentionEveryone')) return { error: 'Botun "mentionEveryone" izni olmadan @herkes izni verilemez', code: 403 };
    if (changed.includes('muzikYonet') && !can(s, a.bot, 'manageMusic')) return { error: 'Botun "manageMusic" izni olmadan müzik yönetimi izni verilemez', code: 403 };
  }
  return null;
}
// Kategori izinleri: kategoriyle eşitlenmiş (sync) odalar otomatik uyar
function catOvSet(a, req, del) {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  const k = s.categories.find(x => x.id === req.params.kid); if (!k) return { error: 'Kategori bulunamadı', code: 404 };
  const t = ovTarget(s, req.params.hedef); if (!t) return { error: 'Hedef bulunamadı: herkes, bir rol id\'si ya da sunucudaki bir kişi olmalı', code: 404 };
  if (limited('botov|' + a.id, 60, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 60 izin değişikliği', code: 429 };
  k.perms ||= {};
  if (del) { const g = botOvGuard(a, s, { [t]: k.perms[t] }, {}); if (g) return g; delete k.perms[t]; }
  else { const cur = { ...(k.perms[t] || {}) }; let n = 0;
    for (const [k0, v] of Object.entries(req.body || {})) { const kk = OV_TR[k0] || k0; if (!CH_KEYS.includes(kk)) return { error: `Bilinmeyen izin: ${k0}. Geçerli: ${CH_KEYS.join(', ')}` }; if (v === null) delete cur[kk]; else if (typeof v === 'boolean') cur[kk] = v; else return { error: `${k0}: true, false ya da null olmalı` }; n++; }
    if (!n) return { error: 'Gövdede en az bir izin olmalı, ör. { "view": false }' };
    if (t === 'u:' + a.bot && cur.view === false) return { error: 'Bot kendi görme iznini kapatamaz' };
    { const g = botOvGuard(a, s, { [t]: k.perms[t] }, { [t]: cur }); if (g) return g; }
    if (Object.keys(cur).length) k.perms[t] = cur; else delete k.perms[t];
    if (t === '@everyone' && cur.view === false && !k.perms['u:' + a.bot]?.view) k.perms['u:' + a.bot] = { ...(k.perms['u:' + a.bot] || {}), view: true, send: true, history: true }; }
  audit(s, a.bot, 'Kategori izinlerini düzenledi', `${k.name} (${t === '@everyone' ? 'herkes' : t.startsWith('u:') ? t.slice(2) : s.customRoles.find(r => r.id === t)?.name || t})`);
  save(); pushServersSoon(membersOf(s)); for (const c of s.channels) if (c.cat === k.id && c.sync) chEvent(s, 'ODA_GUNCELLENDI', c);
  return catBotView(s, k);
}
function ovSet(a, req, del) {
  const f = botChan(a, req.params.cid); if (f.error) return f; if (f.dm) return { error: 'DM için izin yok', code: 400 };
  const { s, c } = f; if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  const t = ovTarget(s, req.params.hedef); if (!t) return { error: 'Hedef bulunamadı: herkes, bir rol id\'si ya da sunucudaki bir kişi olmalı', code: 404 };
  if (limited('botov|' + a.id, 60, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 60 izin değişikliği', code: 429 };
  const ov0 = ovOf(s, c);
  if (del) { const g = botOvGuard(a, s, { [t]: ov0[t] }, {}); if (g) return g; }
  let cur = null;
  if (!del) { cur = { ...(ov0[t] || {}) }; let n = 0;
    for (const [k0, v] of Object.entries(req.body || {})) { const k = OV_TR[k0] || k0; if (!CH_KEYS.includes(k)) return { error: `Bilinmeyen izin: ${k0}. Geçerli: ${CH_KEYS.join(', ')}` }; if (v === null) delete cur[k]; else if (typeof v === 'boolean') cur[k] = v; else return { error: `${k0}: true, false ya da null olmalı` }; n++; }
    if (!n) return { error: 'Gövdede en az bir izin olmalı, ör. { "view": true, "send": true }' };
    if (t === 'u:' + a.bot && cur.view === false) return { error: 'Bot kendi görme iznini kapatamaz' };
    const g = botOvGuard(a, s, { [t]: ov0[t] }, { [t]: cur }); if (g) return g; }
  if (c.sync) { c.perms = JSON.parse(JSON.stringify(catOf(s, c)?.perms || {})); c.sync = false; } c.perms ||= {};
  if (del) delete c.perms[t];
  else {
    if (Object.keys(cur).length) c.perms[t] = cur; else delete c.perms[t]; }
  audit(s, a.bot, 'Oda izinlerini düzenledi', `${c.name} (${t === '@everyone' ? 'herkes' : t.startsWith('u:') ? t.slice(2) : s.customRoles.find(r => r.id === t)?.name || t})`);
  save(); pushServersSoon(membersOf(s)); chEvent(s, 'ODA_GUNCELLENDI', c);
  return chBotView(s, c, a.bot);
}
api.put('/odalar/:cid/izinler/:hedef', R((a, req) => ovSet(a, req, false)));
api.patch('/odalar/:cid/izinler/:hedef', R((a, req) => ovSet(a, req, false)));
api.delete('/odalar/:cid/izinler/:hedef', R((a, req) => ovSet(a, req, true)));
// Kalıcı gizli mesaj: odada sadece "kisi" görür, sayfayı yenileyince de kaybolmaz (kişi "Kapat" diyene ya da bot silene kadar)
api.post('/odalar/:cid/ozel-mesajlar', R((a, req) => {
  const f = botChan(a, req.params.cid); if (f.error) return f; if (f.dm) return { error: 'DM zaten özel; normal mesaj gönder', code: 400 };
  const b = req.body || {}, n = nameOfRef(String(b.kisi ?? b.user ?? '')) || String(b.kisi ?? b.user ?? '');
  if (!f.s.members.includes(n) || isBotUser(n) || !seesChannel(f.s, f.c, n)) return { error: 'kisi: bu odayı gören bir üye olmalı', code: 404 };
  if (limited('botozel|' + a.id, 60, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 60 gizli mesaj', code: 429 };
  const body = msgBody(b); if (!body.text && !body.embeds.length && !body.comps.length && !body.files.length) return { error: 'Boş mesaj' };
  const m = ozelPost(a, req.params.cid, n, body); return { ok: true, id: m.id, mesaj: { ...msgForBot(a, req.params.cid, m, true), gizli: true, kalici: true, kisi: n }, ...(body.uyari ? { uyari: body.uyari } : {}) };
}));
api.delete('/odalar/:cid/ozel-mesajlar/:mid', R((a, req) => { const e = ozelIdx.get(req.params.mid); if (!e || e.chId !== req.params.cid || e.msg.app !== a.id) return { error: 'Mesaj yok', code: 404 }; ozelDel(req.params.mid); return { ok: true }; }));
api.patch('/odalar/:cid/ozel-mesajlar/:mid', R((a, req) => { const e = ozelIdx.get(req.params.mid); if (!e || e.chId !== req.params.cid) return { error: 'Mesaj yok', code: 404 }; return editAppMsg(a, req.params.cid, req.params.mid, req.body || {}); }));
api.patch('/odalar/:cid', R((a, req) => {
  const f = botChan(a, req.params.cid); if (f.error) return f; if (f.dm) return { error: 'DM düzenlenemez', code: 400 };
  const { s, c } = f; if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  const b = req.body || {}, ch = [], ov0 = JSON.parse(JSON.stringify(ovOf(s, c))), yedek = JSON.parse(JSON.stringify(c)), sira = s.channels.indexOf(c);
  if (b.ad !== undefined) { let n = clean(b.ad, 30); if (c.type === 'text' || c.type === 'forum') n = n.toLowerCase().replace(/\s+/g, '-'); if (!n) return { error: 'Oda adı boş olamaz' }; c.name = n; ch.push('ad'); }
  if (b.konu !== undefined) { c.topic = clean(b.konu, 160); ch.push('konu'); }
  if (b.kategori !== undefined) { const k = b.kategori ? s.categories.find(x => x.id === b.kategori) : null; if (b.kategori && !k) return { error: 'Kategori bulunamadı' };
    if ((c.cat || null) !== (k?.id || null)) { if (c.sync) { c.perms = JSON.parse(JSON.stringify(ovOf(s, c))); c.sync = false; } c.cat = k?.id || undefined; placeInCat(s, c, k); } ch.push('kategori'); } // web ile aynı: taşınan odanın izinleri olduğu gibi kalır
  if (b.yavasMod !== undefined) { if (!SLOW_OK.includes(+b.yavasMod)) return { error: 'yavasMod şunlardan biri olmalı: ' + SLOW_OK.join(', ') }; c.slow = +b.yavasMod; ch.push('yavasMod'); }
  if (b.limit !== undefined) { if (!voiceLike(c.type)) return { error: 'Kişi sınırı sadece sesli odalarda olur' }; c.limit = Math.max(0, Math.min(99, parseInt(b.limit) || 0)); ch.push('limit'); }
  if (b.ozel !== undefined) { if (c.sync) { c.perms = JSON.parse(JSON.stringify(catOf(s, c)?.perms || {})); c.sync = false; } c.perms ||= {}; const e = c.perms['@everyone'] ||= {}; if (b.ozel) e.view = false; else delete e.view; if (!Object.keys(e).length) delete c.perms['@everyone']; ch.push('ozel'); }
  if (!ch.length) return { error: 'Değiştirilecek alan yok (ad, konu, kategori, yavasMod, limit, ozel)' };
  { const g = botOvGuard(a, s, ov0, ovOf(s, c)); // kategori değişince devralınan izinler de değişir: bot yetkisinin üstündeki izinleri bu yoldan da açamaz
    if (g) { for (const k of Object.keys(c)) delete c[k]; Object.assign(c, yedek); const j = s.channels.indexOf(c); if (j !== sira && j >= 0) { s.channels.splice(j, 1); s.channels.splice(sira, 0, c); } return g; } }
  audit(s, a.bot, 'Odayı düzenledi', `${c.name} (${ch.join(', ')})`); save(); pushServersSoon(membersOf(s)); chEvent(s, 'ODA_GUNCELLENDI', c);
  return chBotView(s, c, a.bot);
}));
api.delete('/odalar/:cid', R((a, req) => {
  const f = botChan(a, req.params.cid); if (f.error) return f; if (f.dm) return { error: 'DM silinemez', code: 400 };
  if (!botChMgr(a, f.s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  const r = removeChannel(f.s, a.bot, f.c); return r.error ? { ...r, code: 409 } : r;
}));
api.post('/sunucular/:sid/kategoriler', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  if (s.categories.length >= 50) return { error: 'En fazla 50 kategori olabilir' };
  if (limited('botch|' + a.id + '|' + s.id, 10, 60e3)) return { error: 'Çok hızlı: dakikada en fazla 10 oda/kategori', code: 429 };
  const b = req.body || {}, name = clean(b.ad ?? b.name, 30); if (!name) return { error: 'Kategori adı gerekli' };
  // Gizli kategori tek istekte: { ad, gizli: true, roller: [yetkiliRolId], kisiler: ['ali'], izinler: { hedef: { view, send } } }
  const ov = ovBuild(s, b); if (ov.error) return ov;
  { const g = botOvGuard(a, s, {}, ov); if (g) return g; }
  const gizli = !!(b.gizli ?? b.ozel ?? b.private);
  if (gizli) ov['@everyone'] = { ...(ov['@everyone'] || {}), view: false };
  if (Object.keys(ov).length) ov['u:' + a.bot] = { ...(ov['u:' + a.bot] || {}), view: true, send: true, history: true, connect: true };
  const k = { id: id(), name, perms: ov }; s.categories.push(k); audit(s, a.bot, gizli ? 'Gizli kategori oluşturdu' : 'Kategori oluşturdu', k.name); save(); pushServersSoon(membersOf(s));
  return catBotView(s, k);
}));
api.patch('/sunucular/:sid/kategoriler/:kid', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  const k = s.categories.find(x => x.id === req.params.kid); if (!k) return { error: 'Kategori bulunamadı', code: 404 };
  const name = clean(req.body?.ad ?? req.body?.name, 30); if (!name) return { error: 'Kategori adı gerekli' };
  audit(s, a.bot, 'Kategoriyi yeniden adlandırdı', `${k.name} → ${name}`); k.name = name; save(); pushServersSoon(membersOf(s)); return catBotView(s, k);
}));
api.put('/sunucular/:sid/kategoriler/:kid/izinler/:hedef', R((a, req) => catOvSet(a, req, false)));
api.patch('/sunucular/:sid/kategoriler/:kid/izinler/:hedef', R((a, req) => catOvSet(a, req, false)));
api.delete('/sunucular/:sid/kategoriler/:kid/izinler/:hedef', R((a, req) => catOvSet(a, req, true)));
api.delete('/sunucular/:sid/kategoriler/:kid', R((a, req) => {
  const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 };
  if (!botChMgr(a, s)) return { error: 'Botun bu sunucuda "manageChannels" (odaları yönet) izni yok', code: 403 };
  const k = s.categories.find(x => x.id === req.params.kid); if (!k) return { error: 'Kategori bulunamadı', code: 404 };
  for (const c of s.channels) if (c.cat === k.id) { if (c.sync) { c.perms = { ...(k.perms || {}) }; c.sync = false; } delete c.cat; }
  s.categories = s.categories.filter(x => !sameObj(x, k)); s.channels = [...s.channels.filter(c => !c.cat), ...s.channels.filter(c => c.cat)];
  audit(s, a.bot, 'Kategoriyi sildi', k.name); save(); pushServersSoon(membersOf(s)); return { ok: true };
}));
api.get('/sunucular/:sid/komutlar', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; return { komutlar: a.srvCmds?.[s.id] || [] }; }));
api.put('/sunucular/:sid/komutlar', R((a, req) => { const s = botSrv(a, req.params.sid); if (!s) return { error: 'Sunucu bulunamadı', code: 404 }; const r = cleanCmds(Array.isArray(req.body) ? req.body : req.body?.komutlar); if (r.error) return r;
  if (JSON.stringify(unwrap(a.srvCmds?.[s.id]) || []) === JSON.stringify(r.list)) return { komutlar: r.list, degismedi: true };
  if (limited('botcmd|' + a.id + '|' + s.id, 10, 600e3)) return { error: 'Komut listesi çok sık değişiyor: 10 dakikada en fazla 10 kez', code: 429 };
  (a.srvCmds ||= {})[s.id] = r.list; save(); pushServersSoon(membersOf(s)); return { komutlar: r.list }; }));
// Etkileşim cevabı (token'sız da çalışır: etkileşim token'ı yeterli, böylece HTTP botları da kullanabilir)
const interRoute = fn => (req, res) => {
  const it = inters.get(req.params.iid);
  if (!it || !req.params.tok || it.token.length !== String(req.params.tok).length || !crypto.timingSafeEqual(Buffer.from(it.token), Buffer.from(String(req.params.tok)))) return res.status(404).json({ hata: 'Etkileşim bulunamadı ya da süresi doldu' });
  if (Date.now() - it.at > INTER_TTL) return res.status(404).json({ hata: 'Etkileşimin süresi doldu (15 dk)' });
  if (!it.done && !it.deferred && Date.now() - it.at > INTER_WAIT + 2000 && req.method === 'POST') return res.status(400).json({ hata: '3 saniye içinde cevap verilmedi; uzun işler için önce "bekle" gönder' });
  const r = fn(it, req.body || {}); res.status(r.code || (r.error ? 400 : 200)).json(r.error ? { hata: r.error } : r);
};
api.post('/etkilesim/:iid/:tok/cevap', interRoute((it, b) => interRespond(it, b)));
api.patch('/etkilesim/:iid/:tok/mesaj', interRoute((it, b) => { if (!it.deferred && !it.done) return { error: 'Önce cevap ver', code: 400 }; const a = db.apps[it.app]; const mid = it.deferred?.id || it.msgId; if (!mid) return { error: 'Düzenlenecek mesaj yok', code: 400 }; return editAppMsg(a, it.chId, mid, b, it.user); }));
api.post('/etkilesim/:iid/:tok/takip', interRoute((it, b) => { const a = db.apps[it.app]; const body = msgBody(b); if (b.gizli ?? b.ephemeral) { const em = (b.kalici && !it.chId.startsWith('dm:') ? ozelPost : ephPost)(a, it.chId, it.user, body); return { ok: true, mesaj: em.id }; } const r = appPost(a, it.chId, body); return r.error ? r : { ok: true, mesaj: r.msg.id }; }));
api.use((req, res) => res.status(404).json({ hata: 'Böyle bir uç nokta yok. Belgeler: /gelistirici' }));
app.use('/api/v1', api);
function botJoin(a, s, perms, by) {
  s.members.push(a.bot); (s.joinedAt ||= {})[a.bot] = Date.now();
  const role = { id: id(), name: a.bot, color: '#8b93ff', perms: perms.filter(p => BOT_PERMS.includes(p)), hoist: false, managed: a.id, mentionable: false };
  (s.customRoles ||= []).push(role); (s.memberRoles ||= {})[a.bot] = [role.id];
  audit(s, by, 'Bot ekledi', a.bot); (s.botBy ||= {})[a.bot] = { by, at: Date.now() }; sysApp(s, a.bot);
  gwDispatch(a.id, 'SUNUCUYA_EKLENDI', botServerView(a, s));
  devStatsSync(a.owner);
}
function appRemove(a) {
  for (const c of botConnsOf(a.id)) c.ws.close(4004, 'Uygulama silindi');
  for (const s of db.servers) if (s.members.includes(a.bot)) { s.members = s.members.filter(n => n !== a.bot); delete s.memberRoles?.[a.bot]; delete s.joinedAt?.[a.bot]; delete s.roles?.[a.bot]; s.customRoles = (s.customRoles || []).filter(r => r.managed !== a.id); pushServers(membersOf(s)); }
  delete db.users[a.bot]; delete db.apps[a.id]; save(); pushUsers();
}

// ---------- Bağlantı ----------
const tfaPending = new Map(); // isim -> { secret, exp } (kurulum sırasında)
// Çöp kutusundaki sunucular 7 gün sonra kalıcı silinir
setInterval(() => {
  const now = Date.now(); let n = 0;
  for (const t of [...(db.trash || [])]) if (now - t.at > 7 * 864e5) { for (const c of t.server.channels || []) delete db.messages[c.id]; db.trash = db.trash.filter(x => x !== t); n++; }
  if (n) save();
}, 3600e3);
const ipConns = new Map();
// Kullanıcı başına (tüm bağlantıları toplamında) olay bütçesi ve ağır olayların dakikalık sınırları
const evBudget = new Map();
setInterval(() => { const now = Date.now(); for (const [k, b] of evBudget) if (now - b.t > 60e3) evBudget.delete(k); }, 60e3).unref();
const EV_FREE = new Set(['arenaIn', 'instr', 'signal', 'vflags', 'typing', 'read', 'pushNative']); // pushNative: iPhone 2.0.0 (≤140) jeton döngüsü diğer istekleri boğmasın
const EV_HEAVY = { updateProfile: 30, setStatus: 30, setCustomStatus: 30, prefs: 120, statPrefs: 60, edit: 60, delete: 120, pin: 30,
  updateServer: 30, channelSave: 60, renameChannel: 30, createChannel: 30, chDuplicate: 20, channelMove: 60, chLayout: 30, catSave: 30, catDelete: 30,
  roleSave: 60, roleDelete: 30, roleMove: 60, roleOrder: 60, roleHoist: 30, setRole: 120, roleMembers: 60,
  addEmoji: 30, editEmoji: 30, removeEmoji: 30, serverBadge: 30, welcomeSave: 20, partnerCampSet: 20, partnerStats: 40, partnerList: 20, partnerFind: 30, picksSave: 20, picksSet: 30, callAlive: 60, pins: 30, discoverySave: 20, secSave: 20, levelsSave: 20,
  hqTops: 30, leaderboard: 60, mutuals: 120, tagInfo: 60, discover: 120, arenaTop: 60, inbox: 60, savedList: 60, badgeStats: 60,
  groupUpdate: 30, createGroup: 10, createServer: 5, schedule: 20, sbEdit: 30, sbSettings: 20, tagCfgSet: 20, noteSet: 60, hideBadges: 20, matchShare: 20, appUpdate: 30 };
io.on('connection', socket => {
  socket.data.uy = socket.handshake.auth?.uy === 1; // açık sunucu üye listesini kendisi kurabilen istemci (bkz. pushServers)
  socket.on('usersPatchOk', () => socket.join('up2'));
  { // bağlantı açma hızı: aynı IP'den aç-kapa seli (her yeni bağlantı girişte pahalı iş yaptırır). 60 anlık, saniyede 2 dolar (güncelleme sonrası aynı ağdan toplu yeniden bağlanma sığsın)
    const ipk = clientIp(socket.handshake.address, socket.handshake.headers['x-forwarded-for'], socket.handshake.headers['cf-connecting-ip']);
    if (!kovaAl('io|' + ipk, 60, 2)) { kovaUyar('baglanti-hizi', ipk); return socket.disconnect(true); }
  }
  { // aynı IP'den aşırı bağlantı açılmasın (bir evde birkaç cihaz rahatça sığar)
    const ipc = clientIp(socket.handshake.address, socket.handshake.headers['x-forwarded-for'], socket.handshake.headers['cf-connecting-ip']), n = (ipConns.get(ipc) || 0) + 1;
    ipConns.set(ipc, n); socket.on('disconnect', () => { const k = (ipConns.get(ipc) || 1) - 1; k ? ipConns.set(ipc, k) : ipConns.delete(ipc); });
    if (n > 120) { if (n === 121) secLog('baglanti-seli', 'ip:' + ipc, 'aynı IP\'den 120+ eşzamanlı bağlantı (mobil operatörler çok kişiyi tek IP\'den çıkarabilir)'); return socket.disconnect(true); }
  }
  { // Her olay dinleyicisini sarmala: geri çağırma (cb) unutulmuş ya da bozuk veri gelmişse hata yutulur, sunucu düşmez
    const on = socket.on.bind(socket);
    const BADK = new Set(['__proto__', 'constructor', 'prototype']);
    const poisoned = (v, d = 0) => { if (typeof v === 'string') return v.length <= 11 && BADK.has(v); if (!v || typeof v !== 'object' || d > 5) return false;
      let n = 0; for (const k of Object.keys(v)) { if (BADK.has(k) || ++n > 400 || poisoned(v[k], d + 1)) return true; } return false; };
    socket.on = (ev, fn) => on(ev, (...args) => {
      if (args.some(a => typeof a !== 'function' && poisoned(a))) { const cb = args.findLast(a => typeof a === 'function'); cb?.({ error: 'Geçersiz istek' }); return; } // __proto__ kirletme girişimi
      if (args[0] === null && /^\s*(async\s*)?\(\s*\{/.test(fn.toString())) args[0] = undefined; // null gönderilince varsayılan {} devreye girsin
      if (typeof args[args.length - 1] !== 'function') args.push(() => {}); // cevap fonksiyonu verilmese de olay çökmesin
      // Yaş doğrulaması: doğum tarihini girmemiş (ya da 13 yaş altı kilitli) hesap, tarihi girene kadar hiçbir şey yapamaz
      if (me && needAge(db.users[me]) && !AGE_FREE.has(ev)) { const cb = args.findLast(a => typeof a === 'function'); cb?.({ error: 'Devam etmek için doğum tarihini gir', ageGate: true }); return; }
      try { const r = fn(...args); if (r && typeof r.catch === 'function') r.catch(e => logCrash('olay:' + ev, e)); }
      catch (e) { logCrash('olay:' + ev, e); }
    });
  }
  // Tek bir bağlantıdan olağandışı yoğunlukta istek gelirse (betik/saldırı) bağlantıyı kes
  { let n = 0, t0 = Date.now();
    // Gerçek zamanlı oyun girdisi (masa hokeyi 60Hz) sayılmaz: kendi sınırı var (arenaIn), yoksa oyuncu bağlantıdan ve sesten düşer
    // Ses sinyali (ICE adayları) ayrı sayılır: iPhone her ağ arayüzü için aday üretir, kalabalık odaya girerken 10 sn'de yüzlerce olur
    let ns = 0, ts0 = Date.now(), evc = {};
    socket.onAny(ev => { if (ev === 'arenaIn' || ev === 'instr' || ev === 'pushNative') return; const now = Date.now();
      if (ev === 'signal') { if (now - ts0 > 10e3) { ns = 0; ts0 = now; } if (++ns === 4000) { secLog('istek-seli', socket.data?.me || me || 'bağlantı', '10 saniyede 4000+ ses sinyali, bağlantı kesildi'); socket.disconnect(true); } return; }
      if (now - t0 > 10e3) { n = 0; t0 = now; evc = {}; } evc[ev] = (evc[ev] || 0) + 1;
      if (++n === 400) {
        // hangi olaylar? (hatalı istemciyi bulmak için) · giriş yapmış hesabı düşürme: hesap bütçesi (10 sn'de 1000) fazlasını zaten yutar,
        // atılan telefon uygulaması bir daha bağlanamayıp "Bağlantı yok"ta kalıyordu
        const top = Object.entries(evc).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => k + ':' + v).join(' ');
        secLog('istek-seli', me || 'bağlantı', `10 saniyede 400+ istek (${top}) · ${myUa.t}${me ? '' : ', bağlantı kesildi'}`);
        if (!me) socket.disconnect(true);
      } }); }
  socket.emit('build', build); if (buildParts) socket.emit('buildParts', buildParts);
  // Eski sayfa (büyük güncellemeden önce açılmış) yenile uyarısını bilmiyor: ona birkaç kez yazılı haber ver.
  // Yeni sayfalar bağlanınca 'yeniIstemci' der; demeyenler eski sayfadır.
  socket.on('yeniIstemci', () => { socket.data.yeni = true; socket.join('up2'); }); // telefon uygulaması da (ilk sürümünden beri) fark güncellemelerini işliyor: bütün listeyi tekrar tekrar indirmesin
  for (const ms of [6e3, 4 * 60e3, 12 * 60e3]) setTimeout(() => { if (socket.connected && online.has(socket.id) && !socket.data.yeni && buildParts?.major) socket.emit('toast', '🎉 Büyük güncelleme geldi: Kanka Arena (sesli odada oyunlar), ses paneli ve yıl özeti! Görmek için sayfayı yenile. Telefonda uygulamayı kapatıp yeniden aç.'); }, ms);
  const ip = clientIp(socket.handshake.address, socket.handshake.headers['x-forwarded-for'], socket.handshake.headers['cf-connecting-ip']);
  const devRaw = socket.handshake.auth?.d, dH = typeof devRaw === 'string' && /^[a-z0-9-]{16,64}$/i.test(devRaw) ? idH('d|' + devRaw) : null, iH = ip && ip !== 'bilinmiyor' ? idH('i|' + ip) : null;
  // Kanka Kalkan izleri: f tarayıcı izi (web; gizli sekmede ve temizlenen depoda da aynı kalır), n telefonun donanım kimliği (uygulama silinip kurulsa da aynı), s alt ağ
  const fpRaw = socket.handshake.auth?.f, nRaw = socket.handshake.auth?.n;
  const fH = typeof fpRaw === 'string' && /^[a-f0-9]{16,64}$/.test(fpRaw) ? idH('f|' + fpRaw) : null, nH = typeof nRaw === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(nRaw) ? idH('n|' + nRaw) : null;
  const sH = (() => { if (!ip || ip === 'bilinmiyor') return null; const v4 = ip.replace(/^::ffff:/, ''); if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return idH('s|' + v4.split('.').slice(0, 3).join('.')); if (ip.includes(':')) return idH('s|' + ip.split(':').slice(0, 4).join(':')); return null; })();
  const IZ = { f: fH, n: nH, s: sH };
  let me = null, cur = null, myVoice = null, sessCarry = null;
  const myUa = uaLabel(socket.handshake.headers['user-agent']);
  // Kullanıcı başına sınırlar: tek bağlantı sınırı (10 sn'de 400) aynı hesapla açılan çok sayıda bağlantıyla aşılamasın.
  // Herkese yayılan / kaydedilen ağır işlemlerin (profil, durum, düzenleme, sunucu ayarı...) ayrıca dakikalık sınırı var.
  socket.use((pkt, next) => {
    const ev = pkt[0]; if (!me || EV_FREE.has(ev)) return next();
    const now = Date.now(); let b = evBudget.get(me); if (!b || now - b.t > 10e3) evBudget.set(me, b = { t: now, n: 0, c: {} });
    const lim = EV_HEAVY[ev]; b.c[ev] = (b.c[ev] || 0) + 1;
    const heavy = !!lim && limited('ev|' + ev + '|' + me, lim, 60e3);
    if (++b.n > 1000 || heavy) {
      // hangi olay? (kullanıcıya sürekli "Çok hızlı" çıkıyorsa kaynağını bulmak için)
      if (b.n === 1001) secLog('istek-seli', me, `10 saniyede 1000+ istek (${Object.entries(b.c).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, v]) => k + ':' + v).join(' ')}) · ${myUa.t}`);
      else if (heavy && !limited('evlog|' + ev + '|' + me, 1, 600e3)) secLog('istek-seli', me, `dakikalık sınır: ${ev} (${lim}/dk) · ${myUa.t}`);
      const cb = pkt[pkt.length - 1]; if (typeof cb === 'function') cb({ error: 'Çok hızlı gidiyorsun, biraz bekle.' });
      return;
    }
    next();
  });

  function start(name) {
    { const ev = evasionOf(dH, null, name, nH); if (ev) { secLog('yan-hesap', name, `askıdaki ${ev.u.name} ile aynı cihaz`); staffLog('Kanka', 'Yan hesap girişi engellendi', name, `askıdaki hesap: ${ev.u.name}`); return { error: evadeText(ev.u), banned: true }; } }
    { const u0 = db.users[name]; if (u0 && !u0.bot) { seenAdd(u0, dH, iH, IZ); save(); } }
    me = name;
    socket.join('user:' + name);
    { const u0 = db.users[name]; if (u0 && !u0.bot && !u0.mobilOncu && mobilOncuAcik() && socket.handshake.auth?.app === 'mobil' && /^KankaApp\/\S+ \((Android|iPhone)\)/.test(String(socket.handshake.headers['user-agent'] || ''))) {
      u0.mobilOncu = Date.now(); save(); setTimeout(() => { io.to('user:' + name).emit('toast', `🎉 Yeni rozet 📱 Mobil Öncü! Mobil uygulamayı ilk deneyenlerdensin`); pushUsers(); }, 3000); } }
    online.set(socket.id, name); onSetCache.t = 0; socket.join('girisli'); if (isMobileUA(socket.handshake.headers['user-agent'])) mobileSockets.add(socket.id); if (/Electron\//.test(socket.handshake.headers['user-agent'] || '')) desktopSockets.add(socket.id);
    pushPresence();
    { const ua = String(socket.handshake.headers['user-agent'] || ''), pf = /Electron\//.test(ua) ? 'app' : /iPhone|iPad|iPod/.test(ua) ? 'ios' : /Android/.test(ua) ? 'android' : /Mobi/.test(ua) ? 'mob' : 'web';
      const u0 = db.users[name]; if (u0) { (u0.plat ||= {})[pf] = (u0.plat[pf] || 0) + 1; u0.plat1 ||= pf; } }
    const reward = touchStreak(name);
    const carryH = sessCarry?.h && db.sessions[sessCarry.h] ? sessCarry.h : null;
    const meta = { id: sessCarry?.id || crypto.randomBytes(6).toString('hex'), at: sessCarry?.at || Date.now(), seen: Date.now(), ua: myUa.t, k: myUa.k, ip: maskIp(ip), ...(carryH ? { prev: carryH } : {}) }; sessCarry = null;
    socket.data.sid = meta.id;
    const token = sessNew(name, meta);
    if (carryH) db.sessMeta[carryH] = { ...(db.sessMeta[carryH] || {}), next: tokH(token) }; // eski anahtar, yenisi kullanılana kadar geçerli
    save();
    return { reward, social: social(name), badgeInfo: BADGES, ice: iceServers(),
      token, user: pubUser(db.users[name]), users: allUsersFast(), online: presenceList(), voiceFlags: seenBy(flagsState(), name), myStatus: db.users[name].presence || 'online', myStatusUntil: db.users[name].presenceUntil || null, customUntil: db.users[name].statusUntil || null,
      servers: serversFor(name).map(s => serverView(s, name, socket.data.uy === true)), dms: dmsFor(name), voice: seenBy(voiceState(), name), voiceAge: seenBy(voiceAges(), name), calls: callsFor(name), live: seenBy(liveState(), name), dinle: seenBy(dinleState(), name), lastMsg: lastMsgTimes(name), ments: pendingMents(name), prefs: db.users[name].prefs || null,
      onb: onbOf(db.users[name]), presets: PRESET_AV,
      needVeli: needVeli(db.users[name]), inboxUnseen: inboxUnseen(db.users[name]), minor: isMinor(db.users[name]), magaza: { play: playReady(), apple: appleReady() }, rkOn: RENKLI_YAZI, at: atPub(name), ytAra: !!ytKey(), ytKapali: privCfgOf(db.users[name]).youtube === false, myEmail: db.users[name].email || null, siteAdmin: siteAdmin(name), staff: staffRank(name), warns: (db.users[name].siteWarns || []).filter(w => !w.seen).map(w => ({ id: w.id, at: w.at, reason: w.reason })), reportCounts: reportCounts(name), beta: db.beta.on, tfa: !!db.users[name].tfa?.on, botDmOff: !!db.users[name].botDmOff, wrapOff: !!db.users[name].wrapOff, tagDefs: TAG.defs(), tagCan: TAG.canList(name), npReady: { fcm: !!npCfg.fcm, apns: !!npCfg.apns }, tagCfg: siteAdmin(name) ? TAG.cfg() : null, arenaRooms: arenaRoomsFor(name), entrySound: db.users[name].entrySound || null, matchOff: !!db.users[name].matchOff, ageGate: needAge(db.users[name]) ? (db.users[name].ageLock ? 'locked' : u15Closed(db.users[name]) ? 'u15' : 'need') : null, u15: under15(db.users[name]) && !u15Closed(db.users[name]) ? { son: '31 Mart 2027', acilis: u15OpenDate(db.users[name]) } : u15Closed(db.users[name]) ? { acilis: u15OpenDate(db.users[name]) } : null, gif: gifReady(), gifSrc: gifCfg?.provider === 'giphy' ? 'giphy' : 'klipy', gifHosts: [...gifHosts].slice(0, 40), gifFav: db.users[name].gifFav || []
    };
  }

  socket.on('register', ({ name, password, email, code, invite, terms, src, dob, veli } = {}, cb = () => {}) => {
    name = clean(name, 20); password = String(password ?? ''); email = clean(email, 190).toLowerCase();
    if (!NAME_RE.test(name)) return cb({ error: 'Kullanıcı adı 2-20 karakter olmalı; harf, rakam, _ . - kullanabilirsin.' });
    const age = ageOf(dob);
    if (age === null) return cb({ error: 'Doğum tarihini seç.', field: 'dob' });
    if (age < MIN_AGE) return cb({ error: `Kanka Chat'te hesap açmak için ${MIN_AGE} yaşında ya da daha büyük olmalısın.`, field: 'dob', minor: true }); // doğum tarihi saklanmaz
    { const w = pwWeak(password, name); if (w) return cb({ error: w }); }
    if (!EMAIL_RE.test(email)) return cb({ error: 'Geçerli bir e-posta adresi yaz. Şifreni unutursan buraya link göndeririz.', field: 'email' });
    if (!terms) return cb({ error: 'Devam etmek için kullanım şartlarını ve gizlilik politikasını kabul etmelisin.', field: 'terms' });
    if (age < 18 && veli !== true) return cb({ error: '18 yaşından küçüksen velinin bilgisi ve izniyle kullandığını onaylamalısın.', field: 'veli' });
    if (nameTaken(name)) return cb({ error: 'Bu kullanıcı adı alınmış.', field: 'name' });
    { const ev = evasionOf(dH, iH, null, nH); if (ev) { secLog('yan-hesap', name, `kayıt engellendi, askıdaki ${ev.u.name} (${ev.by === 'dev' ? 'cihaz' : 'bağlantı'})`); return cb({ error: evadeText(ev.u, ev.by) }); } }
    if (Object.values(db.users).some(u => u.email === email || (u.email && mailKey(u.email) === mailKey(email)))) return cb({ error: 'Bu e-posta ile zaten bir hesap var. Şifreni unuttuysan giriş ekranından sıfırlayabilirsin.', field: 'email' });
    const gate = betaGate(code, invite); if (gate.error) return cb({ ...gate, field: 'code' });
    const w = limited('reg|' + ip, 5, 3600e3);
    if (w) return cb({ error: `Bu bağlantıdan çok fazla hesap açıldı. ${Math.ceil(w / 60)} dakika sonra tekrar dene.` });
    const salt = crypto.randomBytes(16).toString('hex');
    joinReset(); db.users[name] = { name, email, terms: { v: 1, at: Date.now() }, color: COLORS[Object.keys(db.users).length % COLORS.length], salt, hash: hashPw(password, salt), xp: 0, createdAt: Date.now(), avatar: pickPresetAv(), onb: {} }; uidOf(db.users[name]);
    db.users[name].reg = { at: Date.now(), d: dH, i: iH, f: fH, n: nH, s: sH, k: socket.handshake.auth?.app === 'mobil' ? 'm' : 'w' }; // Kanka Kalkan: kayıt anının izleri (özet)
    const sr = cleanSrc(src); if (sr) db.users[name].src = sr;
    db.users[name].dob = String(dob); db.users[name].birthday = String(dob).slice(5); if (age < 18) db.users[name].guardian = { at: Date.now(), v: 1, where: 'kayit' }; // tam tarih gizli tutulur; profilde sadece gün-ay (istersen kaldırabilirsin)
    { const iv = clean(invite, 40).split(/[=/]/).pop(), sv = iv && findInvite(iv)?.s; if (sv) db.users[name].via = { srv: sv.id, name: clean(sv.name, 40) }; else if (gate.code) db.users[name].via = { code: 1 }; } // hangi reklamdan / kelimeden geldi (ilk ziyaret)
    if (gate.code) {
      const c = db.codes[gate.code]; c.usedBy = name; c.usedAt = Date.now(); db.users[name].invitedBy = c.by; onbInviters?.add(c.by);
      const inv = db.users[c.by];
      if (inv) { addXp(c.by, 50, 'davet'); io.to('user:' + c.by).emit('toast', `🎉 ${name} senin davet kodunla Kanka'ya katıldı! +50 XP`); }
    }
    db.waitlist.forEach(x => { if (x.email === email) x.joined = name; });
    ensureOwners(); save();
    pushUsers();
    pushServersEski(); // herkese açık sunucunun üye listesi değişti: sadece eski istemcilere, toplu (kayıt yağmurunda her kayıtta herkese liste gitmesin)
    cb(start(name));
    for (const sv of db.servers) if (sv.public) setTimeout(() => { botWelcome(sv, name); sysJoin(sv, name); }, 1500);
  });
  socket.on('betaInfo', (cb = () => {}) => cb(betaInfo()));
  socket.on('checkCode', (code, cb = () => {}) => {
    if (limited('code|' + ip, 30, 600e3)) return cb({ error: 'Çok fazla deneme' });
    const c = normCode(code); cb(codeFree(c) ? { ok: true, code: c, by: db.codes[c].by && db.users[db.codes[c].by] ? db.codes[c].by : null } : { error: db.codes[c] ? 'Bu kod kullanılmış' : 'Kod geçersiz' });
  });
  socket.on('waitlist', ({ email, ref } = {}, cb = () => {}) => {
    email = clean(email, 190).toLowerCase();
    if (!EMAIL_RE.test(email)) return cb({ error: 'Geçerli bir e-posta adresi yaz.' });
    let i = db.waitlist.findIndex(x => x.email === email);
    if (i < 0) {
      if (limited('wait|' + ip, 5, 3600e3)) return cb({ error: 'Çok fazla deneme, biraz sonra tekrar dene.' });
      db.waitlist.push({ email, at: Date.now(), ref: clean(ref, 40) || null }); save(); i = db.waitlist.length - 1;
      for (const n of siteAdmins()) io.to('user:' + n).emit('waitlistNew', db.waitlist.filter(w => !w.invited).length);
    }
    const w = db.waitlist[i];
    cb({ ok: true, invited: !!w.invited, pos: w.invited ? 0 : db.waitlist.filter((x, j) => !x.invited && j <= i).length, total: db.waitlist.filter(x => !x.invited).length });
  });
  socket.on('forgot', async (who, cb = () => {}) => {
    if (limited('forgot|' + ip, 5, 900e3)) return cb({ error: 'Çok fazla istek. 15 dakika sonra tekrar dene.' });
    const DOWN = { error: 'Şu an e-posta gönderemiyoruz, kusura bakma. kankahq1@gmail.com adresine kullanıcı adınla yaz, hemen elle yardım edelim.' };
    if (!getMailer() || mailCfg?.ok === false) return cb(DOWN);
    const u = findUserBy(who);
    if (u?.email && !u.siteBan && !limited('forgotU|' + u.name, 5, 3600e3)) {
      const t = resetToken(u.name, 1);
      const ok = await sendMail(u.email, 'Kanka Chat şifre sıfırlama', mailHtml('Şifreni sıfırla', `Selam <b>${u.name}</b>, şifreni sıfırlamak için bir istek aldık. Link <b>1 saat</b> geçerli.<br><br>Buton çalışmazsa bu adresi tarayıcına yapıştır:<br><span style="word-break:break-all;color:#52525b">${baseUrl()}/login?sifirla=${t}</span>`, 'Yeni şifre belirle', `${baseUrl()}/login?sifirla=${t}`, 'guvenlik'), null, 'şifre');
      if (!ok) return cb(DOWN); // gönderim sunucu genelinde bozuksa herkese aynı cevap gider, hesap varlığı belli olmaz
    } else if (mailDown()) return cb(DOWN);
    cb({ ok: true }); // hesabın var olup olmadığını belli etme
  });
  socket.on('checkReset', (token, cb = () => {}) => {
    const r = typeof token === 'string' && token.length <= 100 ? db.resets[tokH(token)] : null;
    cb(r && r.exp > Date.now() && db.users[r.name] ? { ok: true, name: r.name } : { error: 'Bu link geçersiz ya da süresi dolmuş. Yeni bir link iste.' });
  });
  socket.on('resetPw', ({ token, password } = {}, cb = () => {}) => {
    if (limited('reset|' + ip, 10, 900e3)) return cb({ error: 'Çok fazla deneme' });
    const r = typeof token === 'string' && token.length <= 100 ? db.resets[tokH(token)] : null, u = r && db.users[r.name];
    if (!r || r.exp < Date.now() || !u) return cb({ error: 'Bu link geçersiz ya da süresi dolmuş. Yeni bir link iste.' });
    { const w = pwWeak(password, u.name); if (w) return cb({ error: w }); }
    if (isBanned(u)) return cb({ error: banText(u) });
    u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(String(password), u.salt);
    sessDelUser(u.name); for (const s2 of io.sockets.adapter.rooms.get('user:' + u.name) || []) if (s2 !== socket.id) io.sockets.sockets.get(s2)?.disconnect(true); // eski cihazlar düşsün
    for (const [t, x] of Object.entries(db.resets)) if (x.name === u.name) delete db.resets[t];
    save(); cb(start(u.name));
  });

  socket.on('login', async ({ name, password, code } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const key = 'login|' + ip + '|' + clean(name, 190).toLowerCase(), ipKey = 'loginip|' + ip, now = Date.now();
    // Diziler yerinde güncellenir: aynı anda gelen denemeler birbirinin kaydını ezmesin
    const live = (k, win) => { let a = limits.get(k); if (!a) limits.set(k, a = []); const keep = a.filter(t => now - t < win); a.length = 0; a.push(...keep); return a; };
    const fails = live(key, 600e3), ipFails = live(ipKey, 900e3);
    if (fails.length >= 5) return cb({ error: `Çok fazla hatalı deneme. ${Math.ceil((600e3 - (now - fails[0])) / 60000)} dakika sonra tekrar dene.` });
    if (ipFails.length >= 25) return cb({ error: 'Bu bağlantıdan çok fazla hatalı giriş denendi. 15 dakika sonra tekrar dene.' });
    // Şifre kontrolü bitene kadar deneme hatalı sayılır: aynı anda yüzlerce istek atıp sınırı aşmak mümkün olmasın
    let u = findUserBy(name);
    // hesabın adıyla tutulur: e-posta ya da büyük/küçük harf değiştirerek ayrı sayaç açılmasın
    const acctFails = live('loginacct|' + (u?.name || clean(name, 190).toLocaleLowerCase('tr')), 900e3);
    // Farklı IP'lerden aynı hesaba toplu deneme: 15 dakikada 40 hatadan sonra sadece daha önce görülmüş cihaz/bağlantı girebilir (sahibi dışarıda kalmasın)
    const seenHere = !!(u?.idSeen && ((dH && u.idSeen.d?.some(x => x.h === dH)) || (iH && u.idSeen.i?.some(x => x.h === iH))));
    if (acctFails.length >= 40 && !seenHere) { if (acctFails.length === 40) { acctFails.push(now); secLog('giris-denemesi', u?.name || clean(name, 40), '15 dakikada 40+ hatalı giriş (farklı bağlantılardan), yeni cihazlardan giriş geçici kapalı'); } return cb({ error: 'Bu hesaba çok fazla hatalı giriş denendi. 15 dakika sonra tekrar dene.' }); }
    fails.push(now); ipFails.push(now); acctFails.push(now);
    const ok = await pwOk(u, password);
    if (u && !db.users[u.name]) u = null; // beklerken hesap silindiyse
    if (!u || !ok) { if (ipFails.length === 25) secLog('giris-denemesi', 'ip:' + ip, '15 dakikada 25 hatalı giriş'); return cb({ error: fails.length >= 5 ? 'Çok fazla hatalı deneme, 10 dakika bekle.' : 'Kullanıcı adı / e-posta ya da şifre yanlış.' }); }
    for (const a of [fails, ipFails, acctFails]) { const i = a.lastIndexOf(now); if (i >= 0) a.splice(i, 1); } // şifre doğru: geçici kaydı geri al
    if (u.tfa?.on) {
      if (!code) return cb({ needTfa: true });
      const tf = live('tfaacct|' + u.name, 900e3); // 6 haneli kod: IP değiştirerek denenemesin
      if (tf.length >= 10) return cb({ needTfa: true, error: 'Çok fazla yanlış kod denendi. 15 dakika sonra tekrar dene.' });
      if (!tfaPass(u, code)) { tf.push(now); fails.push(now); limits.set(key, fails); return cb({ needTfa: true, error: fails.length >= 5 ? 'Çok fazla hatalı deneme, 10 dakika bekle.' : 'Doğrulama kodu yanlış. Uygulamadaki güncel 6 haneli kodu ya da bir yedek kodu yaz.' }); }
      save();
    }
    limits.delete(key);
    if (isBanned(u)) return cb({ error: banText(u), banned: true });
    // Yeni cihaz mı? (ne bu cihaz ne bu bağlantı daha önce görüldü) — ilk girişte ya da hiç kayıt yokken uyarma
    const sn = u.idSeen, knownDev = !sn || (!sn.d?.length && !sn.i?.length) || (dH && sn.d?.some(x => x.h === dH)) || (iH && sn.i?.some(x => x.h === iH));
    const r = start(u.name); cb(r);
    if (!r?.error && !knownDev && !u.bot) { secLog('yeni-cihaz', u.name, myUa.t); try { loginAlert(u, { ua: myUa.t, ip: maskIp(ip) }); } catch (e) { console.error('giriş uyarısı:', e.message); } }
  });

  socket.on('auth', (token, cb) => {
    const n = sessGet(token);
    if (!n || !db.users[n]) return cb({ error: 'Oturum bulunamadı' });
    if (isBanned(db.users[n])) { sessDel(token); return cb({ error: banText(db.users[n]), banned: true }); }
    // Anahtar her girişte yenilenir ama eskisi hemen silinmez: yeni anahtar telefona ulaşmadan bağlantı koparsa
    // (arka plana alma, zayıf çekim, büyük giriş cevabı yarıda kalınca) eskisiyle tekrar girilebilsin, çıkış yapılmış görünmesin.
    // Yenisiyle ilk girişte eskisi silinir; eskisiyle tekrar gelinirse ulaşmamış olan yenisi silinir (cihaz başına en fazla 2 anahtar).
    const h = tokH(token), m0 = db.sessMeta[h] || null;
    if (m0?.prev && m0.prev !== h) sessDelH(m0.prev);
    if (m0?.next && m0.next !== h) sessDelH(m0.next);
    sessCarry = { ...(m0 || {}), h };
    cb(start(n));
  });

  socket.on('onbReset', (cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    u.onb = {}; save(); cb({ ok: true, onb: u.onb });
  });
  socket.on('onbMark', ({ k, serverId } = {}, cb = () => {}) => {
    if (!me || k !== 'invite') return cb({ error: 'Geçersiz' });
    onbFlag(me, 'invite');
    const sv = serverId && srvById(serverId);
    if (sv && sv.owner === me && !setupOf(sv).invite) { setupOf(sv).invite = true; save(); pushServers([me]); }
    cb({ ok: true });
  });
  socket.on('onbClaim', (cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    const ob = onbOf(u);
    if (ob.rewarded) return cb({ ok: true, already: true, onb: ob });
    if (!onbAllDone(u)) return cb({ error: 'Adımlar henüz bitmedi' });
    ob.rewarded = true; addXp(u.name, 100, 'rehber'); save();
    pushUsers(); cb({ ok: true, xp: 100, onb: ob });
  });
  socket.on('setupSet', ({ serverId, k } = {}, cb = () => {}) => {
    const sv = srvById(serverId);
    if (!sv || sv.owner !== me || !['done', 'dismissed'].includes(k)) return cb({ error: 'Geçersiz' });
    setupOf(sv)[k] = true; save(); pushServers([me]); cb({ ok: true });
  });
  socket.on('onbStats', (cb = () => {}) => {
    if (!siteAdmin(me)) return cb({ error: 'Sadece yönetim görebilir' });
    const us = Object.values(db.users).filter(u => (u.createdAt || 0) >= ONB_SINCE);
    const cnt = f => us.filter(f).length;
    const svs = db.servers.filter(x => !x.public && (x.createdAt || 0) >= ONB_SINCE);
    cb({ ok: true, since: ONB_SINCE, total: us.length,
      steps: { seen: cnt(u => u.onb?.seen), join: cnt(u => serversFor(u.name).some(x => x.id !== 's1')), msg: cnt(u => u.onb?.msg), voice: cnt(u => u.onb?.voice),
        invite: cnt(u => u.onb?.invite), profile: cnt(u => u.onb?.profile), rewarded: cnt(u => u.onb?.rewarded), dismissed: cnt(u => u.onb?.dismissed) },
      servers: { total: svs.length, ready: svs.filter(x => x.setup?.done).length, three: svs.filter(x => membersOf(x).length >= 3).length } });
  });
  // ---- Hesap: e-posta, veri indirme, hesap silme ----
  socket.on('setEmail', ({ email, password, code } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('pw|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (hashPw(String(password ?? ''), u.salt) !== u.hash) return cb({ error: 'Şifre yanlış' });
    email = clean(email, 190).toLowerCase();
    if (!EMAIL_RE.test(email)) return cb({ error: 'Geçerli bir e-posta adresi yaz' });
    if (Object.values(db.users).some(x => x !== u && x.email === email)) return cb({ error: 'Bu e-posta başka bir hesapta kayıtlı' });
    if (u.tfa?.on && u.email && u.email !== email) { if (!code) return cb({ needTfa: true }); if (!tfaPass(u, code)) return cb({ needTfa: true, error: 'Doğrulama kodu yanlış' }); }
    const old = u.email;
    u.email = email; save(); cb({ ok: true, email });
    if (old && old !== email) { // eski adrese haber ver: hesap çalan ilk iş e-postayı değiştirir, sahibi 7 gün içinde geri alabilsin
      secLog('eposta-degisti', me, '');
      if (getMailer() && mailCfg?.ok !== false) { const t = secLink(me, 'eposta', { old, tfaAt: Date.now() });
        sendMail(old, 'Kanka hesabının e-posta adresi değişti', mailHtml('E-posta adresin değişti', `Selam <b>${me}</b>, Kanka hesabının e-posta adresi az önce değiştirildi (${trTime(Date.now())}). Bundan sonra şifre sıfırlama linkleri yeni adrese gidecek.<br><br>Bu sendin, bir şey yapmana gerek yok.<br><br><b>Sen değilsen</b> aşağıdaki butona bas: e-postanı bu adrese geri alırız, tüm oturumları kapatırız ve yeni şifre belirlersin. Link 7 gün geçerli.`, 'Bu ben değilim, geri al', `${baseUrl()}/guvenlik/eposta?t=${t}`, 'guvenlik'), null, 'güvenlik').catch(() => {}); }
    }
  });
  socket.on('exportData', (cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('export|' + me, 3, 3600e3)) return cb({ error: 'Saatte en fazla 3 kez indirebilirsin' });
    const { salt, hash, tfa, presenceKey, matchKeys, idSeen, ...profile } = u, msgs = []; // gizli anahtarlar dışarı çıkmasın (oturum çalan kişi 2FA sırrını alamasın)
    for (const [k, list] of Object.entries(msgRaw)) for (const m of list) if (m.author === me)
      msgs.push({ yer: k.startsWith('dm:') ? 'DM: ' + dmPeers(k).filter(n => n !== me).join(', ') : (findChannel(k) ? findChannel(k).s.name + ' #' + findChannel(k).c.name : k), zaman: new Date(m.time).toISOString(), tur: m.kind, metin: m.text || '', resim: m.image || null });
    cb({ ok: true, data: { aciklama: 'Kanka Chat hesabında hakkında tuttuğumuz veriler (KVKK md. 11)', indirilme: new Date().toISOString(), profil: profile, sunucular: serversFor(me).filter(s => !s.public).map(s => ({ ad: s.name, sahip: s.owner === me, katilim: s.joinedAt?.[me] ? new Date(s.joinedAt[me]).toISOString() : null })), mesajlar: msgs } });
  });
  // ----- İki adımlı doğrulama -----
  socket.on('tfaStatus', (cb = () => {}) => { const u = db.users[me]; if (!u) return cb({}); cb({ on: !!u.tfa?.on, backupLeft: u.tfa?.backup?.length || 0, at: u.tfa?.at || null }); });
  socket.on('tfaSetup', ({ password } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('pw|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (hashPw(String(password ?? ''), u.salt) !== u.hash) return cb({ error: 'Şifre yanlış' });
    if (u.tfa?.on) return cb({ error: 'İki adımlı doğrulama zaten açık' });
    const secret = b32enc(crypto.randomBytes(20));
    tfaPending.set(me, { secret, exp: Date.now() + 15 * 60e3 });
    const uri = `otpauth://totp/${encodeURIComponent('Kanka:' + me)}?secret=${secret}&issuer=Kanka&digits=6&period=30`;
    const out = svg => cb({ ok: true, secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri, svg });
    let qr = null; try { qr = require('qrcode'); } catch {} // paket kurulamamışsa QR'sız devam: kod elle girilir
    if (!qr) return out(null);
    qr.toString(uri, { type: 'svg', margin: 1, color: { dark: '#17110e', light: '#ffffff' } }, (e, svg) => out(e ? null : svg));
  });
  socket.on('tfaEnable', ({ code } = {}, cb = () => {}) => {
    const u = db.users[me], p = tfaPending.get(me); if (!u) return cb({ error: 'Giriş yap' });
    if (!p || p.exp < Date.now()) return cb({ error: 'Kurulum süresi doldu, baştan başla' });
    if (limited('tfa|' + me, 10, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    const ctr = totpCheck(p.secret, code); if (ctr < 0) return cb({ error: 'Kod yanlış. Uygulamadaki güncel 6 haneli kodu yaz (her 30 saniyede değişir).' });
    const backup = Array.from({ length: 10 }, () => { const c = Array.from({ length: 8 }, () => CODE_ABC[crypto.randomInt(CODE_ABC.length)]).join(''); return c.slice(0, 4) + '-' + c.slice(4); });
    u.tfa = { on: true, secret: p.secret, last: ctr, backup: backup.map(hashCode), at: Date.now() };
    tfaPending.delete(me); secLog('2fa-acildi', me, ''); save();
    cb({ ok: true, backup });
  });
  // Ayarlar > Giriş yapılan cihazlar
  socket.on('sessList', (cb = () => {}) => {
    if (typeof cb !== 'function') return; if (!me) return cb({ error: 'Giriş yap' });
    const live = new Set(); for (const sid of io.sockets.adapter.rooms.get('user:' + me) || []) { const so = io.sockets.sockets.get(sid); if (so?.data.sid) live.add(so.data.sid); }
    const byId = new Map();
    for (const [h, n] of Object.entries(db.sessions)) { if (n !== me) continue; const m = db.sessMeta[h] || {}, id = m.id || 'eski';
      if (m.next && db.sessions[m.next]) continue; // yenisi verilmiş, kullanılmayı bekleyen eski anahtar: ayrı oturum sayılmaz
      const x = { id, cihaz: m.ua || 'Önceki girişler (cihaz bilgisi yok)', k: m.k || 'screen', ip: m.ip || '', at: m.at || db.sessAt[h] || 0, seen: m.seen || db.sessAt[h] || 0, aktif: live.has(id), bu: id === socket.data.sid, n: 1 };
      const p = byId.get(id); if (p) { p.n++; if (x.at && (!p.at || x.at < p.at)) p.at = x.at; if (x.seen > p.seen) p.seen = x.seen; } else byId.set(id, x); }
    cb({ ok: true, list: [...byId.values()].sort((a, b) => b.bu - a.bu || b.aktif - a.aktif || b.seen - a.seen).slice(0, 50) });
  });
  socket.on('sessKill', ({ id, all } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {}; if (!me) return cb({ error: 'Giriş yap' });
    if (limited('sessk|' + me, 30, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (!all && (typeof id !== 'string' || !/^([a-f0-9]{12}|eski)$/.test(id))) return cb({ error: 'Geçersiz cihaz' });
    if (!all && id === socket.data.sid) return cb({ error: 'Bu cihazdan çıkmak için çıkış yap butonunu kullan' });
    const n = all ? sessKillUser(me, { keep: socket.data.sid || '-' }) : sessKillUser(me, { only: id });
    secLog('oturum-kapatildi', me, all ? 'diğer tüm cihazlar' : 'tek cihaz'); save(); cb({ ok: true, n });
  });
  socket.on('tfaDisable', ({ password, code } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('pw|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (hashPw(String(password ?? ''), u.salt) !== u.hash) return cb({ error: 'Şifre yanlış' });
    if (!tfaPass(u, code)) return cb({ error: 'Doğrulama kodu yanlış' });
    delete u.tfa; secLog('2fa-kapatildi', me, ''); save(); cb({ ok: true });
  });
  socket.on('tfaNewBackup', ({ code } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u?.tfa?.on) return cb({ error: 'İki adımlı doğrulama kapalı' });
    if (limited('tfa|' + me, 10, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (!tfaPass(u, code)) return cb({ error: 'Doğrulama kodu yanlış' });
    const backup = Array.from({ length: 10 }, () => { const c = Array.from({ length: 8 }, () => CODE_ABC[crypto.randomInt(CODE_ABC.length)]).join(''); return c.slice(0, 4) + '-' + c.slice(4); });
    u.tfa.backup = backup.map(hashCode); save(); cb({ ok: true, backup });
  });
  // ----- Sunucu silme (7 gün çöp kutusu), geri getirme, sahiplik devri -----
  const ownerCheck = (s, password, code, cb) => {
    const u = db.users[me];
    if (!s || s.owner !== me) { cb({ error: 'Bunu sadece sunucunun sahibi yapabilir' }); return false; }
    if (s.public) { cb({ error: 'Bu sunucu silinemez' }); return false; }
    if (limited('pw|' + me, 5, 600e3)) { cb({ error: 'Çok fazla deneme, biraz bekle.' }); return false; }
    if (hashPw(String(password ?? ''), u.salt) !== u.hash) { cb({ error: 'Şifre yanlış' }); return false; }
    if (!tfaPass(u, code)) { cb({ error: 'İki adımlı doğrulama kodu yanlış', needTfa: true }); return false; }
    return true;
  };
  socket.on('serverDelete', ({ serverId, name, password, code } = {}, cb = () => {}) => {
    const s = srvById(serverId);
    if (s && String(name || '').trim() !== s.name) return cb({ error: 'Onay için sunucunun adını aynen yaz' });
    if (!ownerCheck(s, password, code, cb)) return;
    voiceKick(s.channels.map(c => c.id), null, `${s.name} sunucusu kapatıldı`);
    const who = membersOf(s);
    for (const n of Object.keys(s.energy || {})) energyRelease(n, s.id);
    db.servers = db.servers.filter(x => x !== s);
    (db.trash ||= []).push({ server: s, at: Date.now(), by: me });
    audit(s, me, 'Sunucuyu sildi (7 gün çöp kutusunda)');
    secLog('sunucu-silindi', me, `${s.name} (${s.id})`); save();
    pushServers(who); for (const n of who) if (n !== me) io.to('user:' + n).emit('toast', `${s.name} sunucusu kapatıldı`);
    cb({ ok: true });
  });
  socket.on('trashList', (cb = () => {}) => {
    const now = Date.now();
    cb((db.trash || []).filter(t => t.server.owner === me).map(t => ({ id: t.server.id, name: t.server.name, icon: t.server.icon, iconImg: t.server.iconImg || null, members: t.server.members.length, at: t.at, left: Math.max(0, Math.ceil((t.at + 7 * 864e5 - now) / 864e5)) })));
  });
  socket.on('serverRestore', ({ serverId } = {}, cb = () => {}) => {
    const t = (db.trash || []).find(x => x.server.id === serverId && x.server.owner === me);
    if (!t) return cb({ error: 'Sunucu bulunamadı ya da süresi doldu' });
    db.trash = db.trash.filter(x => x !== t); db.servers.push(t.server);
    audit(t.server, me, 'Sunucuyu geri getirdi'); save();
    pushServers(membersOf(t.server)); for (const n of membersOf(t.server)) if (n !== me) io.to('user:' + n).emit('toast', `${t.server.name} sunucusu geri açıldı 🎉`);
    cb({ ok: true });
  });
  socket.on('serverTransfer', ({ serverId, to, password, code } = {}, cb = () => {}) => {
    const s = srvById(serverId);
    if (!ownerCheck(s, password, code, cb)) return;
    if (!to || to === me || !s.members.includes(to) || !db.users[to]) return cb({ error: 'Sahipliği bu sunucunun bir üyesine devredebilirsin' });
    if (to === BOT_NAME || isBotUser(to)) return cb({ error: 'Sahiplik bir bota devredilemez' });
    s.owner = to; delete s.roles?.[to];
    audit(s, me, 'Sahipliği devretti', to); secLog('sahiplik-devri', me, `${s.name} → ${to}`); save();
    pushServers(membersOf(s)); io.to('user:' + to).emit('toast', `👑 ${me}, ${s.name} sunucusunun sahipliğini sana devretti`);
    cb({ ok: true });
  });
  socket.on('deleteAccount', ({ password, confirm, code } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('pw|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (hashPw(String(password ?? ''), u.salt) !== u.hash) return cb({ error: 'Şifre yanlış' });
    if (String(confirm || '') !== me) return cb({ error: 'Onay için kullanıcı adını aynen yaz' });
    if (!tfaPass(u, code)) return cb({ error: 'İki adımlı doğrulama kodu yanlış', needTfa: true });
    if (srvById('s1')?.owner === me) return cb({ error: 'Kanka HQ sahibi hesabını silemez' });
    const name = me, touched = onlineNames();
    deleteUserData(name);
    cb({ ok: true });
    pushUsers(); pushServers(touched.filter(n => n !== name));
    setTimeout(() => io.in('user:' + name).disconnectSockets(true), 200);
  });
  socket.on('myCodes', (cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    const list = myCodes(me); save();
    cb({ ok: true, beta: db.beta.on, codes: list, joined: Object.values(db.users).filter(u => u.invitedBy === me).length });
  });

  // ---- Şikayetler ----
  socket.on('report', ({ kind, msgId, chId, name, reason, note, open: openIn } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    if (!REPORT_REASONS[reason]) return cb({ error: 'Bir sebep seç' });
    if (limited('report|' + me, 15, 3600e3)) return cb({ error: 'Çok fazla şikayet gönderdin, biraz bekle' });
    let r;
    if (kind === 'msg') {
      if (!canAccess(me, chId)) return cb({ error: 'Bu mesaja erişimin yok' });
      const list = db.messages[chId] || [], i = list.findIndex(m => m.id === msgId), m = list[i];
      if (!m) return cb({ error: 'Mesaj bulunamadı' });
      if (m.author === me) return cb({ error: 'Kendi mesajını şikayet edemezsin' });
      if (db.reports.some(x => x.by === me && x.msg?.id === msgId)) return cb({ ok: true, dup: true });
      // Şifreli mesaj: ekip sadece şikayet edenin açıp gönderdiği mesajları görür; her biri gönderenin mühürüyle doğrulanır
      const open = {}; for (const o of Array.isArray(openIn) ? openIn.slice(0, 8) : []) { const x = findMsg(chId, o?.id); if (x?.enc && e2eFrankOk(x, o.plain, o.fk)) { try { const j = JSON.parse(o.plain); open[x.id] = { text: String(j.t || '').slice(0, 600) + (j.f?.length ? ` [${j.f.length} dosya]` : '') + (j.g ? ' [GIF]' : ''), ok: true }; } catch {} } }
      if (m.enc && !open[m.id]) return cb({ error: 'Şifreli mesaj doğrulanamadı, sayfayı yenileyip tekrar dene' });
      const f = findChannel(chId), snap = x => ({ id: x.id, author: x.author, text: x.enc ? (open[x.id]?.text ?? '🔒 şifreli (şikayet eden açmadı)') : (x.text || '').slice(0, 600), image: x.image || null, kind: x.kind, time: x.time, e2e: x.enc ? (open[x.id] ? 'dogrulandi' : 'kapali') : undefined });
      r = { kind: 'msg', target: m.author, chId, serverId: f && !f.s.public ? f.s.id : null, where: f ? `${f.s.name} · #${f.c.name}` : isPrivateChat(chId) ? (chId.startsWith('dm:') ? 'Özel mesaj' : 'Grup sohbeti') : '',
        msg: snap(m), context: list.slice(Math.max(0, i - 3), i).concat(list.slice(i + 1, i + 2)).map(snap) };
    } else if (kind === 'user') {
      if (!db.users[name] || name === me) return cb({ error: 'Kullanıcı bulunamadı' });
      if (db.reports.some(x => x.by === me && x.kind === 'user' && x.target === name && x.status === 'open')) return cb({ ok: true, dup: true });
      const sv = db.servers.find(x => x.id === chId && !x.public && x.members.includes(me) && x.members.includes(name));
      r = { kind: 'user', target: name, serverId: sv?.id || null, where: sv ? sv.name : 'Profil' };
    } else return cb({ error: 'Geçersiz' });
    Object.assign(r, { id: id(), by: me, reason, note: clean(note, 500), at: Date.now(), status: 'open', urgent: reason === 'cocuk' });
    db.reports.unshift(r); if (db.reports.length > 3000) db.reports.length = 3000;
    save(); cb({ ok: true });
    for (const n of pushReports(r)) if (n !== me) io.to('user:' + n).emit('reportNew', { id: r.id, target: r.target, reason: REPORT_REASONS[reason], where: r.where, serverId: reportVisible(r, n) && !siteAdmin(n) ? r.serverId : null, urgent: r.urgent });
  });
  socket.on('reportCounts', (cb = () => {}) => cb(me ? reportCounts(me) : {}));
  socket.on('reports', ({ serverId, status = 'open' } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    let list;
    if (serverId) { const s = srvOf(serverId); if (!s || !isMod(s, me)) return cb({ error: 'Yetkin yok' }); list = db.reports.filter(r => r.serverId === serverId); }
    else { if (!canStaff(me, 'reports')) return cb({ error: 'Yetkin yok' }); list = db.reports; }
    list = list.filter(r => status === 'all' || r.status === status).slice(0, 200);
    cb({ ok: true, reports: list.map(r => reportView(r, me)) });
  });
  socket.on('reportAct', ({ id: rid, action, label, reason } = {}, cb = () => {}) => {
    const r = db.reports.find(x => x.id === rid); if (!r || !reportVisible(r, me)) return cb({ error: 'Yetkin yok' });
    const site = siteAdmin(me), s = srvOf(r.serverId);
    const close = txt => { r.status = 'done'; r.handledBy = me; r.handledAt = Date.now(); r.action = txt; };
    if (action === 'dismiss') close('Kural ihlali yok');
    else if (action === 'reopen') { r.status = 'open'; delete r.action; delete r.handledBy; }
    else if (action === 'delete') {
      const list = db.messages[r.chId] || [], i = list.findIndex(m => m.id === r.msg?.id);
      if (i >= 0) {
        if (!site && !(s && s.channels.some(c => c.id === r.chId))) return cb({ error: 'Bu mesajı silemezsin' });
        const [gm] = list.splice(i, 1); io.to(r.chId).emit('remove', { channelId: r.chId, msgId: r.msg.id }); unActivity(r.chId, [gm]);
        if (s) audit(s, me, 'Şikayet üzerine mesaj sildi', `${r.target}: ${(r.msg.text || '').slice(0, 60)}`);
      }
      close('Mesaj silindi');
    } else if (action === 'warn') {
      if (!canStaff(me, 'warn')) return cb({ error: 'Yetkin yok' });
      siteWarnUser(r.target, me, reason || REPORT_REASONS[r.reason]); close('Uyarıldı');
    } else if (action === 'suspend') {
      if (!canStaff(me, 'suspend')) return cb({ error: 'Yetkin yok' });
      if (staffRank(r.target)) return cb({ error: 'Ekipten biri askıya alınamaz' });
      const days = [1, 3, 7].includes(+label) ? +label : 1;
      siteBanUser(r.target, me, reason || REPORT_REASONS[r.reason], Date.now() + days * 864e5); close(`${days} gün askıya alındı`);
    } else if (action === 'siteban') {
      if (!site) return cb({ error: 'Sadece Kanka yönetimi' });
      if (staffRank(r.target)) return cb({ error: 'Ekipten biri kapatılamaz' });
      siteBanUser(r.target, me, reason || REPORT_REASONS[r.reason]);
      for (const x of db.reports) if (x.target === r.target && x.status === 'open') { x.status = 'done'; x.handledBy = me; x.handledAt = Date.now(); x.action = 'Hesap kapatıldı'; }
    } else if (action === 'resolve') close(clean(label, 60) || 'Gereken yapıldı');
    else return cb({ error: 'Geçersiz işlem' });
    if (r.status === 'done' && r.by && db.users[r.by] && r.by !== me) io.to('user:' + r.by).emit('toast', `🛡️ Şikayetin incelendi, teşekkürler. Sonuç: ${r.action}`);
    save(); pushReports(r); cb({ ok: true, report: reportView(r, me) });
  });

  // ---- Kanka yönetimi ----
  const SA = cb => { if (siteAdmin(me)) return true; cb({ error: 'Sadece Kanka yönetimi' }); return false; };
  socket.on('adminBeta', (cb = () => {}) => {
    if (!SA(cb)) return;
    const codes = Object.entries(db.codes);
    cb({ ok: true, ...betaInfo(), cap: db.beta.cap, users: userCount(), mail: !!getMailer(),
      codes: { total: codes.length, used: codes.filter(([, c]) => c.usedBy).length },
      adminCodes: codes.filter(([, c]) => c.by === 'kanka').slice(-60).reverse().map(([code, c]) => ({ code, usedBy: c.usedBy || null, note: c.note || '' })),
      waitlist: db.waitlist.map((w, i) => ({ i, email: w.email, at: w.at, ref: w.ref, invited: w.invited || null, code: w.code || null, joined: w.joined || null })).reverse().slice(0, 300),
      top: Object.entries(Object.values(db.users).reduce((a, u) => (u.invitedBy && (a[u.invitedBy] = (a[u.invitedBy] || 0) + 1), a), {})).sort((a, b) => b[1] - a[1]).slice(0, 5) });
  });
  socket.on('adminBetaSet', ({ on, cap } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    if (on !== undefined) db.beta.on = !!on;
    if (cap !== undefined) db.beta.cap = Math.max(1, Math.min(100000, +cap || 300));
    save(); cb({ ok: true });
  });
  socket.on('adminCodes', ({ n = 1, note } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const out = Array.from({ length: Math.max(1, Math.min(50, +n || 1)) }, () => newCode('kanka', clean(note, 40) || 'Yönetim: ' + me));
    save(); cb({ ok: true, codes: out });
  });
  socket.on('adminInviteWait', async ({ n = 10, emails } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const pick = (Array.isArray(emails) && emails.length ? db.waitlist.filter(w => emails.includes(w.email)) : db.waitlist.filter(w => !w.invited).slice(0, Math.max(1, Math.min(100, +n || 10)))).filter(w => !w.joined);
    const out = [];
    for (const w of pick) {
      if (!w.code || db.codes[w.code]?.usedBy) w.code = newCode('kanka', 'Bekleme: ' + w.email);
      w.invited = Date.now();
      out.push({ email: w.email, code: w.code, sent: await sendInviteMail(w.email, w.code) });
    }
    save(); cb({ ok: true, sent: out });
  });
  socket.on('adminSec', (cb = () => {}) => { if (!SA(cb)) return; cb({ log: (db.secLog || []).slice(0, 100) }); });
  socket.on('adminBackup', async ({ now, mail, pulled } = {}, cb = () => {}) => {
    if (pulled) { if (siteAdmin(me)) { db.backupLog = { ...(db.backupLog || {}), desktop: { at: Date.now(), by: me, dir: clean(pulled.dir, 200), name: clean(pulled.name, 80) } }; save(); } return cb({ ok: true }); }
    if (!SA(cb)) return;
    if (now) await backup(true);
    if (typeof mail === 'boolean') { db.backupCfg = { ...(db.backupCfg || {}), mail }; save(); }
    cb({ list: backupList().slice(0, 14), recovered: dbRecovered, log: db.backupLog || {}, mailOn: db.backupCfg?.mail !== false, mailReady: !!mailCfg?.ok });
  });
  let gifHits = [];
  socket.on('gifs', ({ q, page } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return;
    if (!me) return cb({ error: 'Giriş yapmalısın' });
    const now = Date.now(); gifHits = gifHits.filter(t => now - t < 60e3);
    if (gifHits.length >= 40) return cb({ error: 'Biraz yavaş, bir dakika sonra tekrar dene' });
    gifHits.push(now);
    gifFetch(q, page, me).then(v => cb(v?.error ? v : { ...v, src: gifCfg?.provider === 'giphy' ? 'giphy' : 'klipy' })); // src: istemci altta "Powered by …" yazar (sağlayıcı şartı)
  });
  // Favori GIF'ler (Discord'daki yıldız): hesaba bağlı, bütün cihazlarda aynı. En yeni başta, en fazla GIF_FAV_MAX.
  socket.on('gifFavs', (_ = {}, cb = () => {}) => { if (typeof _ === 'function') cb = _; if (typeof cb !== 'function') return; const u = db.users[me]; if (!u) return cb({ error: 'Giriş yapmalısın' }); cb({ list: u.gifFav || [] }); });
  socket.on('gifFav', ({ g, on } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yapmalısın' });
    if (limited('gfav|' + me, 60, 60e3)) return cb({ error: 'Biraz yavaş' });
    const url = typeof g?.url === 'string' ? g.url : '';
    let list = (u.gifFav || []).filter(x => x.url !== url);
    if (on) {
      if (!gifOk(url)) return cb({ error: 'Bu GIF favorilere eklenemiyor' });
      if (list.length >= GIF_FAV_MAX) return cb({ error: `En fazla ${GIF_FAV_MAX} favori GIF ekleyebilirsin` });
      const prev = gifOk(g.prev) ? g.prev : url, n = x => (Number.isFinite(+x) && +x > 0 && +x < 5000 ? Math.round(+x) : 0);
      list = [{ url, prev, w: n(g.w), h: n(g.h), title: clean(String(g.title || ''), 80), at: Date.now() }, ...list];
    }
    if (list.length) u.gifFav = list; else delete u.gifFav;
    save(); io.to('user:' + me).emit('gifFavs', { list }); cb({ ok: true, list });
  });
  socket.on('adminGif', ({ set, test } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const done = r => cb(r.error ? { error: r.error } : { ok: true, provider: gifCfg?.provider, count: r.items.length, sample: r.items.slice(0, 4).map(x => x.prev) });
    if (set?.off) { gifCfg = null; gifCache.clear(); try { fs.unlinkSync(GIF_FILE); } catch {} io.emit('gifOn', false); return cb({ ok: true, on: false }); }
    if (set) {
      const provider = set.provider === 'giphy' ? 'giphy' : 'klipy', key = String(set.key || '').trim().slice(0, 120) || (gifCfg?.provider === provider ? gifCfg.key : '');
      if (!/^[\w-]{8,120}$/.test(key)) return cb({ error: 'Anahtar geçersiz görünüyor' });
      const prev = gifCfg; gifCfg = { provider, key }; gifCache.clear();
      return gifFetch('merhaba', 1, me).then(r => {
        if (r.error && r.bad) { gifCfg = prev; return cb({ error: 'Servis bu anahtarı kabul etmedi, kopyalarken eksik kalmış olabilir' }); }
        gifSaveCfg(); io.emit('gifOn', true); done(r);
      });
    }
    if (test) return gifFetch('merhaba', 1, me).then(done);
    cb({ ok: true, on: gifReady(), provider: gifCfg?.provider || 'klipy', hasKey: !!gifCfg?.key });
  });
  socket.on('adminMail', ({ set, test } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    if (set) {
      const cfg = { user: clean(set.user, 190) || MAIL_DEFAULT, pass: String(set.pass || '').replace(/\s+/g, '').slice(0, 200) || mailCfg?.pass || '', host: clean(set.host, 120), port: +set.port || 465, url: clean(set.url, 200).replace(/\/+$/, '') || baseUrl() };
      if (!EMAIL_RE.test(cfg.user)) return cb({ error: 'Gönderen e-posta adresi geçersiz' });
      mailCfg = cfg; mailer = null;
      try { fs.writeFileSync(MAIL_FILE, JSON.stringify(cfg)); } catch (e) { return cb({ error: 'Kaydedilemedi: ' + e.message }); }
    }
    if (test) {
      const to = db.users[me]?.email || mailCfg?.user;
      return (async () => {
        const t = getMailer(); if (!t) return cb({ error: 'Önce ayarları kaydet' });
        try { await t.verify(); } catch (e) {
          mailCfg.ok = false; try { fs.writeFileSync(MAIL_FILE, JSON.stringify(mailCfg)); } catch {}
          const bad = /535|BadCredentials|Invalid login/i.test(e.message);
          return cb({ error: bad ? 'Gmail şifreyi kabul etmedi. Normal Gmail şifren değil, 16 harfli uygulama şifresi olmalı; 2 adımlı doğrulama açık ve şifre aynı hesapta oluşturulmuş olmalı.' : 'Bağlanamadı: ' + e.message.slice(0, 160) });
        }
        mailCfg.ok = true; try { fs.writeFileSync(MAIL_FILE, JSON.stringify(mailCfg)); } catch {}
        const ok = await sendMail(to, 'Kanka Chat test e-postası', mailHtml('E-posta çalışıyor 🎉', 'Bu test e-postası geldiyse şifre sıfırlama ve bekleme listesi davetleri hazır.', null, null, 'genel'));
        cb(ok ? { ok: true, to } : { error: 'Gönderilemedi, sunucu kayıtlarına bak' });
      })();
    }
    const noMail = Object.values(db.users).filter(u => !u.email && !u.bot && u.name !== 'Claude' && u.name !== BOT_NAME).length;
    const health = { lastOk: mailHealth.lastOk, lastErr: mailHealth.lastErrAt > mailHealth.lastOk ? mailHealth.lastErr : '', lastErrAt: mailHealth.lastErrAt, noMail, total: Object.keys(db.users).length, log: (db.mailLog || []).slice(-15).reverse() };
    cb({ ok: true, health, cfg: mailCfg ? { user: mailCfg.user, host: mailCfg.host || '', port: mailCfg.port || 465, url: mailCfg.url || baseUrl(), hasPass: !!mailCfg.pass } : { url: baseUrl() }, ready: !!getMailer() && mailCfg?.ok === true, unverified: !!getMailer() && mailCfg?.ok !== true, failed: mailCfg?.ok === false });
  });
  // E-posta kapak görselleri: listele, yükle (panel 1200 px genişliğe küçültüp JPEG gönderir), sil
  socket.on('adminMailHero', ({ act, data, name, id } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const list = () => cb({ ok: true, heroes: [...Object.entries(MAIL_HEROES).map(([k, n]) => ({ key: k, name: n, url: mailHeroUrl(k, ''), builtin: true })), ...(db.mailHeroes || []).map(h => ({ key: 'u:' + h.id, name: h.name, url: '/uploads/' + h.file, by: h.by, at: h.at }))] });
    if (!act) return list();
    if (act === 'add') {
      if (limited('mailHero|' + me, 20, 3600e3)) return cb({ error: 'Çok fazla görsel yükledin, biraz bekle' });
      const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(data || '')); if (!m) return cb({ error: 'Sadece JPEG, PNG ya da WebP' });
      const buf = Buffer.from(m[2], 'base64'); if (buf.length > 3 * 1024 * 1024) return cb({ error: 'Görsel en fazla 3 MB olabilir' });
      if ((db.mailHeroes ||= []).length >= 30) return cb({ error: 'En fazla 30 kapak olabilir, eskilerden sil' });
      const hid = crypto.randomBytes(5).toString('hex'), file = `mail-${hid}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
      try { fs.mkdirSync(UPLOADS, { recursive: true }); fs.writeFileSync(path.join(UPLOADS, file), buf); } catch (e) { return cb({ error: 'Kaydedilemedi: ' + e.message }); }
      db.mailHeroes.push({ id: hid, name: clean(name, 60) || 'Kapak', file, by: me, at: Date.now() }); staffLog(me, 'E-posta kapağı yükledi', '', clean(name, 60)); save(); return list();
    }
    if (act === 'del') {
      const i = (db.mailHeroes || []).findIndex(h => h.id === id); if (i < 0) return cb({ error: 'Bulunamadı' });
      if (db.bulkMail && !db.bulkMail.done && db.bulkMail.hero === 'u:' + id) return cb({ error: 'Süren toplu gönderim bu kapağı kullanıyor' });
      const [h] = db.mailHeroes.splice(i, 1); try { fs.unlinkSync(path.join(UPLOADS, h.file)); } catch {} save(); return list();
    }
    cb({ error: 'Geçersiz işlem' });
  });
  socket.on('adminBulk', async ({ act, subject, title, body, btn, url, aud, hero } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const j = db.bulkMail;
    if (act === 'stop' || act === 'resume') { if (!j || j.done) return cb({ error: 'Süren bir gönderim yok' }); j.paused = act === 'stop'; save(); return cb({ ok: true, job: bulkView() }); }
    if (act === 'cancel') { if (j && !j.done) { j.done = Date.now(); j.cancelled = true; j.queue = []; save(); } return cb({ ok: true, job: bulkView() }); }
    if (!act) return cb({ ok: true, job: bulkView(), aud: bulkAud, day: BULK_DAY, gap: BULK_GAP, heroes: mailHeroList() });
    if (act === 'count') return cb({ ok: true, counts: Object.fromEntries(Object.keys(bulkAud).map(k => [k, bulkPick(k).length])), off: Object.values(db.users).filter(u => u.mailOff).length });
    const draft = { subject: clean(subject, 120), title: clean(title, 120), body: String(body ?? '').slice(0, 4000).replace(/\r/g, ''), btn: clean(btn, 40), url: clean(url, 300), hero: mailHeroList()[hero] ? hero : null };
    if (act === 'preview') return cb({ ok: true, html: bulkHtml({ ...draft, title: draft.title || 'Başlık', body: draft.body || 'Metin' }, db.users[me]) });
    if (!draft.subject || !draft.title || !draft.body.trim()) return cb({ error: 'Konu, başlık ve metin boş olamaz' });
    if (draft.btn && !/^https:\/\/[^\s"<>]+$/.test(draft.url)) return cb({ error: 'Buton linki https:// ile başlamalı' });
    if (!draft.btn) draft.url = '';
    if (act === 'test') {
      const u = db.users[me]; if (!EMAIL_RE.test(u?.email || '')) return cb({ error: 'Hesabında e-posta yok' });
      if (!getMailer()) return cb({ error: 'E-posta kurulu değil' });
      const ok = await sendMail(u.email, '[TEST] ' + draft.subject, bulkHtml(draft, u), null, 'duyuru-test');
      return cb(ok ? { ok: true, to: u.email } : { error: 'Gönderilemedi, aşağıdaki son hataya bak' });
    }
    if (act === 'start') {
      if (j && !j.done) return cb({ error: 'Önce süren gönderimi bitir ya da iptal et' });
      if (!getMailer() || mailCfg?.ok !== true) return cb({ error: 'Önce e-postayı kurup test et' });
      if (!bulkAud[aud]) return cb({ error: 'Kime gideceğini seç' });
      const queue = bulkPick(aud); if (!queue.length) return cb({ error: 'Gönderilecek kimse yok' });
      db.bulkMail = { id: crypto.randomBytes(4).toString('hex'), ...draft, aud, by: me, at: Date.now(), total: queue.length, queue, sent: 0, fail: 0, skip: 0, failed: [], day: { d: ymd(), n: 0 } };
      staffLog(me, 'Toplu e-posta başlattı', '', `${queue.length} kişi · ${draft.subject}`); save();
      return cb({ ok: true, job: bulkView() });
    }
    cb({ error: 'Geçersiz işlem' });
  });
  // ---- Yönetim paneli: kullanıcılar, ekip, istatistik, kayıtlar ----
  const SM = cb => { if (siteMod(me)) return true; cb({ error: 'Sadece Kanka ekibi' }); return false; };
  const userCard = u => ({ spark: u.spark ? { active: sparkOn(u), until: u.spark.until, months: u.spark.credited || 0, energy: (u.spark.energy || []).length } : null, linked: canStaff(me, 'lookup') ? linkedOf(u) : [], name: u.name, email: canStaff(me, 'email') && u.email ? u.email.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : null, createdAt: u.createdAt, invitedBy: u.invitedBy || null,
    banned: isBanned(u) ? u.siteBan : null, reports: db.reports.filter(r => r.target === u.name).length, servers: serversFor(u.name).filter(s => !s.public).length,
    level: level(u.xp), xp: u.xp || 0, msgs: u.msgs || 0, streak: u.streak?.count || 0, age: u.ageLock ? 'locked' : u.dob ? 'ok' : 'none', online: onlineNames().includes(u.name), rank: staffRank(u.name),
    warns: (u.siteWarns || []).slice(-10).reverse().map(w => ({ at: w.at, by: w.by, reason: w.reason, seen: w.seen })) });
  // ---- Spark & Energy basma (kurucu ve yöneticiler): kullanıcıya Spark süresi / Energy, sunucuya doğrudan Energy ----
  // Sunucuya basılan Energy '@kanka' adıyla tutulur: seviyeye sayılır, kimsenin hesabından düşmez, Spark bitince silinmez.
  const mintUser = who => { const w = clean(who, 190).replace(/^@+/, '').trim(); if (!w) return null; // kullanıcı adı, @ad, e-posta ya da görünen ad
    const u = findUserBy(w); if (u) return u; const l = w.toLocaleLowerCase('tr');
    const m = Object.values(db.users).filter(x => !x.bot && (x.displayName || '').toLocaleLowerCase('tr').trim() === l); return m.length === 1 ? m[0] : null; };
  const mintLog = (kind, target, n, note) => { (db.mintLog ||= []).push({ at: Date.now(), by: me, kind, target, n, note: note || '' }); db.mintLog = db.mintLog.slice(-200); };
  socket.on('adminMint', ({ act, user, server, n, months, note } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    if (!SM(cb)) return; if (!canStaff(me, 'ban')) return cb({ error: 'Spark ve Energy basma yetkin yok' });
    note = clean(note, 120);
    if (act === 'list') {
      const srvLite = sv => ({ id: sv.id, name: sv.name, icon: sv.icon, iconImg: sv.iconImg || null, members: membersOf(sv).length, total: energyTotal(sv), level: energyLevel(sv), kanka: sv.energy?.['@kanka'] || 0 });
      const q = clean(server, 60).toLocaleLowerCase('tr');
      const srvs = q ? db.servers.filter(sv => !sv.public && (sv.id === q || sv.invite === q || sv.vanity === q || sv.name.toLocaleLowerCase('tr').includes(q))).slice(0, 12).map(srvLite) : [];
      const sparks = Object.values(db.users).filter(u => sparkOn(u)).map(u => ({ name: u.name, until: u.spark.until, play: !!u.spark.play, energy: (u.spark.energy || []).length, free: (u.spark.energy || []).filter(x => !x.srv).length })).sort((a, b) => b.until - a.until);
      const boosted = db.servers.filter(sv => energyTotal(sv) > 0).map(srvLite).sort((a, b) => b.total - a.total).slice(0, 30);
      return cb({ ok: true, srvs, sparks, boosted, levels: ENERGY_LV, log: (db.mintLog || []).slice(-60).reverse() });
    }
    if (act === 'spark' || act === 'energy') {
      const u = mintUser(user); if (!u) return cb({ error: 'Kullanıcı bulunamadı (kullanıcı adını @ olmadan yaz)' });
      if (act === 'spark') {
        const m = Math.max(-24, Math.min(24, parseInt(months) || 0)); if (!m) return cb({ error: 'Ay sayısı gir (1-24, kısaltmak için eksi)' });
        if (m < 0) { if (!sparkOn(u)) return cb({ error: 'Aktif Spark aboneliği yok' }); if (u.spark.play) return cb({ error: 'Bu abonelik Google Play üzerinden, süresi oradan yönetilir' }); if (u.spark.apple) return cb({ error: 'Bu abonelik App Store üzerinden, süresi oradan yönetilir' });
          u.spark.until += m * SPARK_MONTH; if (u.spark.until <= Date.now()) sparkExpire(u, 'Kanka Spark aboneliğin ekip tarafından sonlandırıldı'); else { save(); io.to('user:' + u.name).emit('spark', sparkView(u)); pushUsers(); } }
        else sparkGrant(u, m, me);
        staffLog(me, `Kanka Spark ${m > 0 ? 'verdi' : 'kısalttı'} (${m} ay)`, u.name); mintLog('spark', u.name, m, note);
        return cb({ ok: true, until: u.spark?.until || null });
      }
      const k = Math.max(-100, Math.min(100, parseInt(n) || 0)); if (!k) return cb({ error: 'Energy miktarı gir (1-100, geri almak için eksi)' });
      if (!sparkOn(u)) return cb({ error: 'Energy sadece Spark üyelerinin hesabında durur. Önce Spark ver ya da Energy\'yi doğrudan sunucuya bas.' });
      const e = (u.spark.energy ||= []);
      if (k > 0) for (let i = 0; i < k; i++) e.push({ id: id(), at: Date.now(), src: 'ekip' });
      else { let left = -k; for (let i = e.length - 1; i >= 0 && left; i--) if (!e[i].srv) { e.splice(i, 1); left--; } if (left === -k) return cb({ error: 'Boşta Energy yok (sunucudakiler önce geri çekilmeli)' }); }
      save(); io.to('user:' + u.name).emit('spark', sparkView(u));
      if (k > 0) botDm(u.name, { title: '⚡ Hediye Energy!', tone: 'good', text: `Kanka ekibi hesabına ${k} Energy ekledi${note ? `: ${note}` : ''}. Bir sunucunun sayfasında "Sunucuya Energy Gönder" ile kullanabilirsin.` });
      staffLog(me, `Energy ${k > 0 ? 'verdi' : 'aldı'} (${Math.abs(k)})`, u.name); mintLog('energy', u.name, k, note);
      return cb({ ok: true, energy: e.length });
    }
    if (act === 'server') {
      const sv = srvById(server); if (!sv || sv.public) return cb({ error: 'Sunucu bulunamadı' });
      const k = Math.max(-500, Math.min(500, parseInt(n) || 0)); if (!k) return cb({ error: 'Energy miktarı gir (geri almak için eksi)' });
      sv.energy ||= {}; const before = energyLevel(sv), cur = sv.energy['@kanka'] || 0, nv = Math.max(0, cur + k);
      if (nv) sv.energy['@kanka'] = nv; else delete sv.energy['@kanka'];
      save(); pushServers(membersOf(sv));
      const after = energyLevel(sv);
      if (after > before && sv.owner) botDm(sv.owner, { title: `⚡ ${sv.name} Energy Level ${after} oldu!`, tone: 'good', text: `Kanka ekibi sunucuna ${nv - cur} Energy hediye etti${note ? `: ${note}` : ''}. Yeni avantajlar sunucu ayarlarında açıldı.` });
      staffLog(me, `Sunucuya Energy ${k > 0 ? 'bastı' : 'geri aldı'} (${Math.abs(nv - cur)})`, sv.name); mintLog('server', sv.name, nv - cur, note);
      return cb({ ok: true, total: energyTotal(sv), level: after, kanka: nv });
    }
    cb({ error: 'Bilinmeyen işlem' });
  });
  socket.on('adminUser', ({ name, action, reason, days, confirm } = {}, cb = () => {}) => {
    if (!SM(cb)) return;
    const u = findUserBy(name); if (!u) return cb({ error: 'Kullanıcı bulunamadı' });
    const deny = () => cb({ error: 'Bunun için yetkin yok' });
    if (action && u.name !== me && staffRank(u.name) === 'owner' && !['spark', 'sparkOff', 'streak'].includes(action)) return cb({ error: 'Kurucuya işlem yapılamaz' }); // Spark ve seri ceza değil: kurucuya ve kendine de verilebilir
    if (action === 'resetLink') { if (!canStaff(me, 'reset')) return deny(); if (staffRank(u.name) && u.name !== me && staffRank(me) !== 'owner') return cb({ error: 'Ekipten birinin şifre linkini sadece kurucu oluşturabilir' }); staffLog(me, 'Şifre linki oluşturdu', u.name); save(); return cb({ ok: true, link: `${baseUrl()}/login?sifirla=${resetToken(u.name, 24)}` }); }
    if (action === 'ageReset') { if (!canStaff(me, 'ban')) return deny(); delete u.ageLock; delete u.dob; staffLog(me, 'Yaş kilidini kaldırdı', u.name); save(); io.to('user:' + u.name).emit('ageGate', { locked: false }); return cb({ ok: true, user: userCard(u) }); }
    if (action === 'streak') { if (!canStaff(me, 'ban')) return deny(); const n = Math.min(Math.max(parseInt(days) || 0, 0), 3650); u.streak = { last: ymd(), count: n, best: Math.max(n, u.streak?.best || 0) }; staffLog(me, 'Seriyi düzeltti', u.name, n + ' gün'); save(); pushUsers(); }
    if (action === 'spark') { if (!canStaff(me, 'ban')) return deny(); const m = Math.min(Math.max(parseInt(days) || 0, 1), 24); sparkGrant(u, m, me); staffLog(me, `Kanka Spark verdi (${m} ay)`, u.name); }
    if (action === 'sparkOff') { if (!canStaff(me, 'ban')) return deny(); if (!u.spark) return cb({ error: 'Aboneliği yok' }); sparkExpire(u, 'Kanka Spark aboneliğin ekip tarafından sonlandırıldı'); staffLog(me, 'Kanka Spark aboneliğini sonlandırdı', u.name); }
    if (action === 'warn') { if (!canStaff(me, 'warn')) return deny(); if (u.name === me) return cb({ error: 'Kendini uyaramazsın' }); siteWarnUser(u.name, me, reason); }
    if (action === 'suspend') { if (!canStaff(me, 'suspend')) return deny(); if (staffRank(u.name)) return cb({ error: 'Ekipten biri askıya alınamaz' }); const ms = /^h(1|3|6|12)$/.test(String(days)) ? +String(days).slice(1) * 3600e3 : ([1, 3, 7, 30].includes(+days) ? +days : 1) * 864e5; siteBanUser(u.name, me, reason || 'Kural ihlali', Date.now() + ms); }
    if (action === 'ban') { if (!canStaff(me, 'ban')) return deny(); if (staffRank(u.name)) return cb({ error: 'Ekipten biri kapatılamaz' }); siteBanUser(u.name, me, reason); }
    if (action === 'unban') { if (!canStaff(me, 'suspend')) return deny(); if (u.siteBan && !u.siteBan.until && !canStaff(me, 'ban')) return deny(); delete u.siteBan; staffLog(me, 'Hesabı açtı', u.name); save(); }
    if (action === 'delete') {
      if (!canStaff(me, 'del')) return deny();
      if (staffRank(u.name)) return cb({ error: 'Ekipten birinin hesabı silinemez. Önce ekipten çıkar.' });
      if (String(confirm || '') !== u.name) return cb({ error: 'Onay için kullanıcı adını aynen yaz' });
      const nm = u.name, touched = onlineNames();
      io.to('user:' + nm).emit('siteBanned', 'Hesabın Kanka yönetimi tarafından silindi' + (reason ? ': ' + clean(reason, 160) : ''));
      setTimeout(() => io.in('user:' + nm).disconnectSockets(true), 200);
      deleteUserData(nm); staffLog(me, 'Hesabı sildi', nm, reason); save();
      pushUsers(); pushServers(touched.filter(n => n !== nm));
      return cb({ ok: true, deleted: nm });
    }
    save(); cb({ ok: true, user: userCard(u) });
  });
  socket.on('adminBanned', (cb = () => {}) => { if (!SM(cb)) return; cb({ ok: true, list: Object.values(db.users).filter(isBanned).map(u => ({ name: u.name, ...u.siteBan })) }); });
  socket.on('adminStats', (cb = () => {}) => {
    if (!SA(cb)) return; // site istatistikleri sadece Kurucu ve Yönetici (moderatör/destek görmez)
    const now = Date.now(), us = Object.values(db.users), day = now - 864e5, on = onlineNames();
    let msgsToday = 0; for (const l of Object.values(msgRaw)) for (let i = l.length - 1; i >= 0 && l[i].time > day; i--) msgsToday++;
    const inVoice = new Set(); for (const [, m] of voice) for (const n of m.values()) inVoice.add(n);
    const newest = [...us].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 8).map(u => ({ name: u.name, at: u.createdAt || 0, invitedBy: u.invitedBy || null }));
    cb({ ok: true, users: us.length, online: on.length, new1: us.filter(u => (u.createdAt || 0) > day).length, new7: us.filter(u => (u.createdAt || 0) > now - 7 * 864e5).length,
      servers: db.servers.filter(s => !s.public).length, msgsToday, voice: inVoice.size, turn: turnStats(), reports: db.reports.filter(r => r.status === 'open').length, banned: us.filter(isBanned).length,
      warned: us.filter(u => (u.siteWarns || []).some(w => w.at > now - 30 * 864e5)).length, newest, rank: staffRank(me), sources: (() => {
        const m = new Map(); for (const u of us) { if ((u.createdAt || 0) < now - 30 * 864e5) continue; const k = srcLabel(u.src), r = m.get(k) || { k, n: 0, act: 0, ad: !!(u.src?.g || /google/i.test(u.src?.s || '')) };
          r.n++; if ((u.msgs || 0) > 0 || Object.keys(u.vmin || {}).length) r.act++; m.set(k, r); }
        return [...m.values()].sort((a, b) => b.n - a.n).slice(0, 15); })() });
  });
  socket.on('adminAnalytics', ({ days = 30, src: srcF = null } = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const N = [7, 30, 90, 365].includes(+days) ? +days : 30, now = Date.now(), today = ymd(), D = k => ymd(new Date(now - k * 864e5));
    const dayOf = t => ymd(new Date(t)), addD = (d, k) => new Date(new Date(d + 'T12:00:00Z').getTime() + k * 864e5).toISOString().slice(0, 10);
    const all = Object.values(db.users).filter(u => !u.bot && u.name !== 'Claude' && u.name !== BOT_NAME);
    const S0 = u => { if (u.via?.srv) return { k: 'Sunucu daveti', d: u.via.name || '' }; if (u.src) { const l = srcLabel(u.src); return { k: l.split(' · ')[0], d: l.includes(' · ') ? l.split(' · ').slice(1).join(' · ') : '' }; } if (u.invitedBy || u.via?.code) return { k: 'Davet kodu', d: u.invitedBy || '' }; return { k: 'Doğrudan / bilinmiyor', d: '' }; };
    const info = u => { const c = u.createdAt ? dayOf(u.createdAt) : null, act = new Set(u.act || []); const age = c ? Math.floor((new Date(today + 'T12:00:00Z') - new Date(c + 'T12:00:00Z')) / 864e5) : 0;
      const later = [...act].filter(d => c && d > c), wk = k => [...act].some(d => d >= addD(c, k * 7) && d < addD(c, k * 7 + 7));
      const srvs = db.servers.filter(x => !x.public && (x.owner === u.name || (x.members || []).includes(u.name))).length;
      return { u, c, age, act, back1: c && act.has(addD(c, 1)), back7: later.some(d => d <= addD(c, 7)), days: act.size, wk, msg: !!(u.firstMsgAt || u.msgs > 0), voice: !!(u.firstVoiceAt || Object.keys(u.vmin || {}).length), srv: srvs > 0, srvs, src: S0(u) }; };
    const cut = now - N * 864e5, recent = all.filter(u => (u.createdAt || 0) >= cut).map(info);
    const R = srcF ? recent.filter(x => x.src.k === srcF) : recent;
    const pct = (arr, f) => arr.length ? Math.round(arr.filter(f).length / arr.length * 100) : null;
    const elig = k => R.filter(x => x.age >= k);
    // Günlük seriler
    const series = []; for (let i = Math.min(N, 90) - 1; i >= 0; i--) { const d = D(i); series.push({ d, reg: all.filter(u => u.createdAt && dayOf(u.createdAt) === d).length, act: all.filter(u => (u.act || []).includes(d)).length }); }
    // Kaynak tablosu
    const g = new Map(); for (const x of recent) { const r = g.get(x.src.k) || { k: x.src.k, n: 0, list: [] }; r.n++; r.list.push(x); g.set(x.src.k, r); }
    const srcRows = [...g.values()].sort((a, b) => b.n - a.n).map(r => { const e1 = r.list.filter(x => x.age >= 1), e7 = r.list.filter(x => x.age >= 7);
      const det = new Map(); for (const x of r.list) if (x.src.d) det.set(x.src.d, (det.get(x.src.d) || 0) + 1);
      return { k: r.k, n: r.n, msg: pct(r.list, x => x.msg), voice: pct(r.list, x => x.voice), srv: pct(r.list, x => x.srv), back1: pct(e1, x => x.back1), back7: pct(e7, x => x.back7), d3: pct(r.list, x => x.days >= 3),
        lvl: Math.round(r.list.reduce((a, x) => a + level(x.u.xp), 0) / r.list.length * 10) / 10, det: [...det].sort((a, b) => b[1] - a[1]).slice(0, 8) }; });
    // Huni
    const funnel = [['Kayıt oldu', R.length], ['İlk mesajı attı', R.filter(x => x.msg).length], ['Bir sunucuya katıldı', R.filter(x => x.srv).length], ['Sesliye girdi', R.filter(x => x.voice).length],
      ['Ertesi gün geri geldi', elig(1).filter(x => x.back1).length, elig(1).length], ['3 farklı gün geldi', R.filter(x => x.days >= 3).length], ['7 farklı gün geldi', R.filter(x => x.days >= 7).length]];
    // Haftalık kohortlar (son 8 hafta)
    const cohorts = []; for (let w = 7; w >= 0; w--) { const a = now - (w + 1) * 7 * 864e5, b = now - w * 7 * 864e5, c = all.filter(u => u.createdAt >= a && u.createdAt < b).map(info);
      if (!c.length) continue; cohorts.push({ from: a, n: c.length, w: [1, 2, 3, 4].map(k => { const e = c.filter(x => x.age >= k * 7); return e.length ? Math.round(e.filter(x => x.wk(k)).length / e.length * 100) : null; }) }); }
    // Cihaz
    const plat = {}; for (const x of R) { const p0 = x.u.plat1 || (x.u.plat ? Object.entries(x.u.plat).sort((a, b) => b[1] - a[1])[0][0] : 'bilinmiyor'); plat[p0] = (plat[p0] || 0) + 1; }
    // Saat dağılımı (kayıt saati, Türkiye)
    const hours = Array(24).fill(0); for (const x of R) hours[new Date(x.u.createdAt + 3 * 3600e3).getUTCHours()]++;
    const people = [...R].sort((a, b) => b.u.createdAt - a.u.createdAt).slice(0, 150).map(x => ({ name: x.u.name, at: x.u.createdAt, src: x.src.k, det: x.src.d, plat: x.u.plat1 || null, days: x.days, back1: x.age >= 1 ? !!x.back1 : null,
      msgs: x.u.msgs || 0, vmin: x.u.vtot || Object.values(x.u.vmin || {}).reduce((a, b) => a + b, 0), srvs: x.srvs, seen: x.u.seen || null, lvl: level(x.u.xp), on: onlineNames().includes(x.u.name), inv: x.u.invitedBy || null }));
    const dau = all.filter(u => (u.act || []).includes(today)).length, wau = all.filter(u => (u.act || []).some(d => d >= D(6))).length, mau = all.filter(u => (u.act || []).some(d => d >= D(29))).length;
    const prev = all.filter(u => (u.createdAt || 0) >= cut - N * 864e5 && (u.createdAt || 0) < cut).length;
    cb({ ok: true, days: N, src: srcF, total: all.length, kpi: { reg: R.length, regPrev: srcF ? null : prev, dau, wau, mau, online: onlineNames().length,
      back1: pct(elig(1), x => x.back1), back1n: elig(1).length, back7: pct(elig(7), x => x.back7), back7n: elig(7).length, d3: pct(R, x => x.days >= 3), msg: pct(R, x => x.msg), voice: pct(R, x => x.voice) },
      series, srcRows, funnel, cohorts, plat, hours, people, beta: { cap: db.beta.cap || 300, used: Math.min(betaCount(), db.beta.cap || 300), on: !!db.beta.on } });
  });
  socket.on('staffList', (cb = () => {}) => {
    if (!SM(cb)) return;
    cb({ ok: true, me: staffRank(me), ranks: STAFF_RANKS, list: staffList().map(n => ({ name: n, rank: staffRank(n), since: db.staff?.[n]?.at || null, by: db.staff?.[n]?.by || null, online: onlineNames().includes(n),
      acts: (db.staffLog || []).filter(l => l.by === n && l.at > Date.now() - 30 * 864e5).length })).sort((a, b) => Object.keys(STAFF_RANKS).indexOf(a.rank) - Object.keys(STAFF_RANKS).indexOf(b.rank)) });
  });
  socket.on('atDurum', (cb = () => {}) => cb({ ok: true, ...atPub(me) }));
  socket.on('atKatil', ({ mail, onay } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u || u.bot) return cb({ error: 'Giriş yap' }); const t = atDb();
    if (!t.on) return cb({ error: 'Android testi şu an kapalı' });
    if (limited('atK|' + me, 8, 3600e3)) return cb({ error: 'Biraz bekle' });
    mail = String(mail || '').trim().toLowerCase(); if (!atMailOk(mail)) return cb({ error: 'Geçerli bir e-posta adresi yaz' });
    if (!onay) return cb({ error: '14 gün kutusunu işaretle' });
    const e = t.list[me]; if (e?.added) return cb({ error: 'Adresin test listesine eklendi, artık değiştirilemez' });
    if (!e && Object.keys(t.list).length >= t.cap) return cb({ error: 'Kontenjan doldu' });
    if (Object.entries(t.list).some(([n, x]) => n !== me && x.mail === mail)) return cb({ error: 'Bu adres zaten kayıtlı' });
    t.list[me] = { mail, at: e?.at || Date.now() }; save(); atYay(); cb({ ok: true, ...atPub(me) });
  });
  socket.on('atAyril', (cb = () => {}) => { const t = atDb(); if (!t.list[me]) return cb({ ok: true, ...atPub(me) }); delete t.list[me]; save(); atYay(); cb({ ok: true, ...atPub(me) }); });
  socket.on('atAdmin', (cb = () => {}) => { if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' }); const t = atDb();
    cb({ ok: true, on: !!t.on, cap: t.cap, link: t.link, list: Object.entries(t.list).map(([n, e]) => ({ n, mail: e.mail, at: e.at, added: e.added || 0, bitti: e.bitti || 0, gun: e.added ? Math.min(AT_GUN, Math.floor((Date.now() - e.added) / 864e5)) : 0 })).sort((a, b) => a.at - b.at) }); });
  socket.on('atAyar', ({ on, cap, link } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' }); const t = atDb();
    if (link !== undefined) { link = String(link || '').trim(); if (link && !/^https:\/\/play\.google\.com\/apps\/(internaltest|testing)\/[\w.\-\/]+$/i.test(link)) return cb({ error: 'Play Console\'daki "Web\'de katıl" bağlantısını yapıştır (https://play.google.com/apps/testing/…)' }); t.link = link; }
    if (cap !== undefined) t.cap = Math.max(1, Math.min(2000, Math.round(+cap) || 25));
    if (on !== undefined) t.on = !!on;
    staffLog(me, 'Android testi ayarı', '', `${t.on ? 'açık' : 'kapalı'} · kontenjan ${t.cap}`); save(); atYay(); cb({ ok: true });
  });
  socket.on('atEklendi', ({ names } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' }); const t = atDb();
    if (!t.link) return cb({ error: 'Önce Play Console\'daki katılım bağlantısını kaydet' });
    const hedef = Object.keys(t.list).filter(n => !t.list[n].added && (!Array.isArray(names) || names.includes(n))); let k = 0;
    for (const n of hedef) { t.list[n].added = Date.now(); k++;
      botDm(n, { title: '📱 Android test bağlantın hazır', tone: 'ok', text: `test listesine eklendin kanka! 🎉\n\n1) şu bağlantıya gir ve **"Test kullanıcısı ol"** de: ${t.link}\n2) sonra uygulamayı play store'dan kur (play'de ${t.list[n].mail} hesabın açık olsun)\n\n14 gün testten çıkma, arada uygulamayı aç. 14. gün **Android Öncüsü** rozetin gelecek 🤖` });
      io.to('user:' + n).emit('atBen', atMine(n)); }
    staffLog(me, 'Android testine ekledi', '', `${k} kişi`); save(); cb({ ok: true, n: k });
  });
  socket.on('atSil', (name, cb = () => {}) => { if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' }); const t = atDb(); if (!t.list[name]) return cb({ error: 'Kayıt yok' }); delete t.list[name]; save(); atYay(); io.to('user:' + name).emit('atBen', null); cb({ ok: true }); });
  socket.on('staffSet', ({ name, rank } = {}, cb = () => {}) => {
    const my = staffRank(me); if (!['owner', 'admin'].includes(my)) return cb({ error: 'Ekibi sadece kurucu ve yöneticiler düzenleyebilir' });
    const u = findUserBy(name); if (!u) return cb({ error: 'Kullanıcı bulunamadı' });
    if (u.name === me) return cb({ error: 'Kendi rütbeni değiştiremezsin' });
    const cur = staffRank(u.name), isMainOwner = srvById('s1')?.owner === u.name;
    if (isMainOwner || (cur === 'owner' && my !== 'owner')) return cb({ error: 'Kurucunun rütbesi değişmez' });
    if (rank && !ALL_STAFF.includes(rank)) return cb({ error: 'Geçersiz rütbe' });
    if (my !== 'owner' && ['owner', 'admin'].includes(rank || cur)) return cb({ error: 'Bu rütbeyi sadece kurucu verebilir ya da alabilir' });
    if (rank && isBanned(u)) return cb({ error: 'Kapatılmış bir hesap ekibe alınamaz' });
    db.staff ||= {}; db.siteAdmins = (db.siteAdmins || []).filter(n => n !== u.name);
    if (rank) db.staff[u.name] = { rank, at: db.staff[u.name]?.at || Date.now(), by: me }; else delete db.staff[u.name];
    staffLog(me, rank ? (cur ? 'Rütbesini değiştirdi' : 'Ekibe aldı') : 'Ekipten çıkardı', u.name, rank ? STAFF_RANKS[rank] : STAFF_RANKS[cur] || '');
    save();
    try { staffPerks(); } catch (e) { console.error('[ekip rolleri]', e.message); }
    io.to('user:' + u.name).emit('staffChanged', { rank: rank || null, by: me });
    if (rank) notifyUser(u.name, { from: me, text: `Seni Kanka ekibine ${STAFF_RANKS[rank]} olarak aldı 🛡️ Ayarlar › Yönetim panelinden başlayabilirsin.`, where: 'Kanka ekibi' });
    pushUsers();
    cb({ ok: true });
  });
  socket.on('staffLogGet', (cb = () => {}) => { if (!SM(cb)) return; const all = siteAdmin(me); cb({ ok: true, list: (db.staffLog || []).filter(l => all || l.by === me).slice(0, 200) }); });
  socket.on('warnSeen', (wid, cb = () => {}) => { const u = db.users[me]; if (!u) return cb({}); for (const w of u.siteWarns || []) if (!wid || w.id === wid) w.seen = true; save(); cb({ ok: true }); });

  socket.on('onbSet', (k, cb = () => {}) => {
    const u = db.users[me]; if (!u || !['dismissed', 'done', 'seen'].includes(k)) return cb({ error: 'Geçersiz' });
    onbOf(u)[k] = true; save(); cb({ ok: true, onb: u.onb });
  });
  // Telefon uygulaması bildirim jetonu (Android FCM / iOS APNs). Aynı jeton başka hesaptaysa oradan alınır (telefonda hesap değiştirme).
  socket.on('pushNative', ({ token, platform, sandbox, voip, alts } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' }); token = String(token || '').trim();
    if (!/^[\w:.\-]{20,4096}$/.test(token) || !['android', 'ios'].includes(platform)) return cb({ error: 'Geçersiz jeton' });
    // Hesap değiştirme: telefonda kayıtlı diğer hesapların oturum anahtarları gelir; bildirimleri o hesaplara da yan hesap olarak bağlanır
    const altNames = voip ? [] : [...new Set((Array.isArray(alts) ? alts.slice(0, 5) : []).map(sessGet).filter(n => n && n !== me && db.users[n] && !db.users[n].bot))];
    const altKey = altNames.slice().sort().join(',');
    { const had = db.users[me]?.npush?.find(d => d.t === token); if (had && !had.alt && Date.now() - had.at < 600e3 && (socket.data.npAlts ?? '') === altKey) { socket.data.npTok = token; return cb({ ok: true, hazir: platform === 'ios' ? !!npCfg.apns : !!npCfg.fcm }); } } // aynı jeton az önce kaydedildi: diske yazma
    if (limited('npush|' + me, 20, 3600e3)) return cb({ error: 'Biraz bekle' });
    const keep = new Set([me, ...altNames]);
    for (const u of Object.values(db.users)) if (u.npush?.some(d => d.t === token) && !keep.has(u.name)) u.npush = u.npush.filter(d => d.t !== token);
    for (const n of altNames) { const a = db.users[n]; a.npush = [...(a.npush || []).filter(d => d.t !== token), { t: token, p: platform, at: Date.now(), alt: true, ...(platform === 'ios' && typeof sandbox === 'boolean' ? { sandbox } : {}) }].slice(-10); }
    socket.data.npAlts = altKey;
    const u = db.users[me]; u.npush = (u.npush || []).filter(d => d.t !== token);
    u.npush.push({ t: token, p: platform, at: Date.now(), ...(platform === 'ios' && typeof sandbox === 'boolean' ? { sandbox } : {}), ...(platform === 'ios' && voip === true ? { voip: true } : {}) }); u.npush = u.npush.slice(-10);
    socket.data.npTok = token; save(); cb({ ok: true, hazir: platform === 'ios' ? !!npCfg.apns : !!npCfg.fcm });
  });
  socket.on('pushNativeOff', ({ token } = {}, cb = () => {}) => { const u = db.users[me]; if (u?.npush) { u.npush = u.npush.filter(d => d.t !== String(token || '')); save(); } cb({ ok: true }); });
  socket.on('pushNativeTest', (_, cb = () => {}) => { const u = db.users[me]; if (!u?.npush?.length) return cb({ error: 'Bu hesapta kayıtlı telefon yok' }); if (limited('nptest|' + me, 5, 600e3)) return cb({ error: 'Biraz bekle' });
    nativePush(u, { title: 'Kanka Chat', body: 'Bildirimler çalışıyor 🎉', tag: 'test' }).then(() => cb({ ok: true, ...npStats })); });
  // Apple incelemesi için iki demo hesap: arkadaş, ortak test sunucusu, DM ve örnek mesajlarla hazır. Şifreleri sistem üretir, sadece yöneticiye bir kez gösterilir.
  // Var olan hesaplarda şifre yenilenir. İki adımlı doğrulama kapalı tutulur (incelemeci geçemez).
  socket.on('adminReviewAccounts', (_ = {}, cb = () => {}) => {
    if (!SA(cb)) return;
    const pw = () => crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12) + '7k';
    const names = ['appleinceleme', 'appleinceleme2'], out = [];
    for (const [i, name] of names.entries()) {
      const password = pw(), salt = crypto.randomBytes(16).toString('hex');
      let u = db.users[name];
      if (!u) { u = db.users[name] = { name, email: null, terms: { v: 1, at: Date.now() }, color: COLORS[i % COLORS.length], xp: 0, createdAt: Date.now(), avatar: pickPresetAv(), onb: { rewarded: true }, displayName: i ? 'Apple Test 2' : 'Apple Test', review: true }; uidOf(u); }
      u.salt = salt; u.hash = hashPw(password, salt); u.dob = '1990-01-01'; u.birthday = '01-01'; delete u.ageLock; delete u.tfa; delete u.siteBan;
      u.friends ||= []; u.reqIn ||= []; u.reqOut ||= [];
      out.push({ name, password });
    }
    const [a, b] = names.map(n => db.users[n]);
    if (!a.friends.includes(b.name)) a.friends.push(b.name); if (!b.friends.includes(a.name)) b.friends.push(a.name);
    let sv = db.servers.find(x => x.owner === a.name && x.reviewDemo);
    if (!sv) {
      const t = id(), v = id(), g = id();
      sv = { id: id(), name: 'Apple İnceleme', icon: 'A', owner: a.name, members: [a.name, b.name], joinedAt: { [a.name]: Date.now(), [b.name]: Date.now() }, createdAt: Date.now(), setup: {}, roles: {}, customRoles: [], memberRoles: {}, bans: {}, timeouts: {},
        channels: [{ id: t, name: 'genel', type: 'text' }, { id: g, name: 'oyun', type: 'text' }, { id: v, name: 'Sohbet', type: 'voice' }], template: 'bos', reviewDemo: true };
      migrateCats(sv); db.servers.push(sv);
      const say = (who, ch, text) => { try { postMessage(who, ch, { text }); } catch (e) { console.warn('inceleme mesajı', e.message); } };
      say(a.name, t, 'Merhaba! Bu, Apple incelemesi için hazırlanmış bir test sunucusu 👋', 9e5);
      say(b.name, t, 'Selam! Akşam sesli odaya gelir misin?', 6e5);
      say(a.name, t, 'Olur, 21:00 gibi Sohbet odasındayım 🎧', 3e5);
      say(b.name, g, 'Bu akşam maç var mı?', 2e5);
      const dm = dmId(a.name, b.name);
      say(b.name, dm, 'Selam, bu bir özel mesaj. Buradan arama da yapabilirsin 📞', 4e5);
      say(a.name, dm, 'Harika, birazdan ararım.', 1e5);
    } else for (const n of names) if (!sv.members.includes(n)) sv.members.push(n);
    secLog?.('apple-inceleme', me, 'inceleme hesapları hazırlandı / şifreler yenilendi');
    save(); pushUsers(); pushServers(names.filter(n => onlineNames().includes(n)));
    cb({ ok: true, accounts: out, server: sv.name });
  });
  socket.on('adminMobilPush', async ({ fcm, apns, play, lastfm, youtube, turnExt, clear } = {}, cb = () => {}) => {
    if (!SA(cb)) return; if (staffRank(me) !== 'owner' && !siteAdmin(me)) return cb({ error: 'Yetkin yok' });
    if (clear === 'fcm') delete npCfg.fcm; if (clear === 'apns') delete npCfg.apns;
    if (clear === 'play') { delete npCfg.play; playTok = null; }
    if (clear === 'lastfm') delete npCfg.lastfm;
    if (clear === 'youtube') { delete npCfg.youtube; ytAraOnb.clear(); }
    if (youtube) { const k = String(youtube).trim(); if (!/^AIza[\w-]{35}$/.test(k)) return cb({ error: 'YouTube API anahtarı AIza ile başlayan 39 karakterlik bir koddur' });
      try { const r = await fetch('https://www.googleapis.com/youtube/v3/videos?part=id&id=dQw4w9WgXcQ&key=' + encodeURIComponent(k), { signal: AbortSignal.timeout(6000) }); // 1 birim
        if (!r.ok) { const j = await r.json().catch(() => ({})); return cb({ error: 'Anahtar çalışmadı: ' + (j.error?.errors?.[0]?.reason || j.error?.message || r.status) + '. Google Cloud\'da YouTube Data API v3 açık mı?' }); }
      } catch (e) { return cb({ error: 'YouTube\'a ulaşılamadı: ' + e.message }); }
      npCfg.youtube = { key: k }; ytKotaBitti = 0; }
    if (clear === 'turnExt') { delete npCfg.turnExt; extOk = null; extFail = 0; }
    if (turnExt) {
      const host = String(turnExt.host || '').trim(), secret = String(turnExt.secret || '').trim();
      if (!/^(\d{1,3}\.){3}\d{1,3}$|^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) return cb({ error: 'Ses sunucusunun IP adresini ya da alan adını yaz' });
      if (secret.length < 16) return cb({ error: 'Gizli anahtar en az 16 karakter olmalı (kurulum betiğinin verdiğini yapıştır)' });
      const p = await stunPing(host);
      if (!p.ok) return cb({ error: 'Ses sunucusuna ulaşılamadı: ' + p.error });
      npCfg.turnExt = { host, secret, at: Date.now() }; extOk = true; extFail = 0; extRelay = null; extRelayAt = 0; setTimeout(extCheck, 500);
    }
    if (clear === 'turnExt' || turnExt) setTimeout(() => { try { io.emit('ice', iceServers()); } catch {} }, 0);
    if (lastfm) { const k = String(lastfm).trim(); if (!/^[0-9a-f]{32}$/i.test(k)) return cb({ error: 'Last.fm API anahtarı 32 karakterlik bir koddur' }); npCfg.lastfm = { key: k }; }
    if (play) { let j; try { j = typeof play === 'string' ? JSON.parse(play) : play; } catch { return cb({ error: 'Google Play hizmet hesabı JSON dosyası okunamadı' }); }
      if (j.type !== 'service_account' || !j.client_email || !/BEGIN PRIVATE KEY/.test(j.private_key || '')) return cb({ error: 'Bu bir Google Cloud hizmet hesabı anahtarı değil (client_email, private_key olmalı)' });
      npCfg.play = { client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri }; playTok = null; npCfg.playRtdnKey ||= crypto.randomBytes(18).toString('base64url'); }
    if (fcm) { let j; try { j = typeof fcm === 'string' ? JSON.parse(fcm) : fcm; } catch { return cb({ error: 'Firebase hizmet hesabı JSON dosyası okunamadı' }); }
      if (j.type !== 'service_account' || !j.project_id || !j.client_email || !/BEGIN PRIVATE KEY/.test(j.private_key || '')) return cb({ error: 'Bu bir Firebase hizmet hesabı anahtarı değil (project_id, client_email, private_key olmalı)' });
      npCfg.fcm = { project_id: j.project_id, client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri }; fcmTok = null; }
    if (apns) { const a = { keyId: clean(apns.keyId, 20), teamId: clean(apns.teamId, 20), bundle: clean(apns.bundle, 100) || 'com.kanka.chat', prod: apns.prod !== false, key: String(apns.key || npCfg.apns?.key || '').trim() };
      if (!/^[A-Z0-9]{10}$/.test(a.keyId) || !/^[A-Z0-9]{10}$/.test(a.teamId)) return cb({ error: 'Key ID ve Team ID 10 karakter olmalı' });
      if (!/BEGIN PRIVATE KEY/.test(a.key)) return cb({ error: 'APNs anahtarı (.p8 dosyasının içeriği) gerekli' });
      try { crypto.createPrivateKey(a.key); } catch { return cb({ error: '.p8 anahtarı okunamadı' }); }
      npCfg.apns = a; apnsJwt = null; }
    if (fcm || apns || play || lastfm || youtube || turnExt || clear) { try { fs.writeFileSync(NPUSH_FILE, JSON.stringify(npCfg), { mode: 0o600 }); } catch (e) { return cb({ error: 'Kaydedilemedi: ' + e.message }); } staffLog(me, 'Mobil bildirim ayarlarını değiştirdi', '-'); }
    const cihaz = Object.values(db.users).reduce((a, u) => { for (const d of u.npush || []) a[d.p] = (a[d.p] || 0) + 1; return a; }, {});
    if (turnExt || clear === 'turnExt') try { io.emit('ice', iceServers()); } catch {} // bağlı olanlar yeni sunucuyu hemen alsın
    cb({ ok: true, turnExt: npCfg.turnExt ? { host: npCfg.turnExt.host, ping: (await stunPing(npCfg.turnExt.host)), role: extRelay, kullanimda: extOk !== false } : null, lastfm: lfmKey() ? { env: !!process.env.LASTFM_KEY, bagli: Object.values(db.users).filter(u => u.conn?.lastfm).length } : null, youtube: ytKey() ? { env: !!process.env.YT_KEY, bugun: ytGun.gun === new Date().toISOString().slice(0, 10) ? ytGun.n : 0, onb: ytGun.gun === new Date().toISOString().slice(0, 10) ? ytGun.onb : 0, kota: Date.now() < ytKotaBitti } : null, fcm: npCfg.fcm ? { project: npCfg.fcm.project_id, email: npCfg.fcm.client_email } : null, apns: npCfg.apns ? { keyId: npCfg.apns.keyId, teamId: npCfg.apns.teamId, bundle: npCfg.apns.bundle, prod: npCfg.apns.prod } : null, cihaz, stats: npStats,
      play: npCfg.play ? { email: npCfg.play.client_email, rtdn: `${baseUrl()}/play/rtdn?k=${npCfg.playRtdnKey}`, abone: Object.values(db.playSubs || {}).filter(r => PLAY_ON.includes(r.st) && r.exp > Date.now()).length } : null });
  });
  socket.on('logout', token => { if (typeof token === 'string') { const m = db.sessMeta[tokH(token)]; if (m?.prev) sessDelH(m.prev); if (m?.next) sessDelH(m.next); } sessDel(token); if (socket.data.npTok && db.users[me]?.npush) db.users[me].npush = db.users[me].npush.filter(d => d.t !== socket.data.npTok); save(); });

  // ----- Kanallar -----
  socket.on('join', (chId, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    if (!canAccess(me, chId)) return cb({ error: 'Bu odaya erişimin yok' });
    if (cur) socket.leave(cur);
    cur = chId; socket.join(chId); socket.data.cur = chId; socket.data.name = me;
    const s = serverOf(chId); if (s) try { dailyQuestion(s); } catch (e) { console.error('dailyQuestion', e); } // hata olsa da oda açılsın
    const fj = findChannel(chId), noHist = fj && !chPerm(fj.s, fj.c, me, 'history');
    let msgs = noHist ? (db.messages[chId] || []).filter(m => m.pinned || m.author === me).slice(-30) : (db.messages[chId] || []).slice(-150);
    { const oz = ozelFor(chId, me); if (oz.length) { const full = !noHist && (db.messages[chId] || []).length > 150, from = full ? msgs[0]?.time || 0 : 0; msgs = [...msgs, ...oz.filter(m => m.time >= from)].sort((x, y) => x.time - y.time); } }
    cb({ messages: msgs, noHistory: noHist || undefined, playlist: db.playlists[chId] || [], watch: watch.get(chId) || null });
  });

  // ----- Durum -----
  // Durum: { st, until } — until verilirse o anda otomatik "Çevrimiçi"ye döner
  socket.on('setStatus', (arg, cb = () => {}) => {
    const { st, until } = typeof arg === 'string' ? { st: arg } : (arg || {});
    if (!me || !['online', 'idle', 'dnd', 'invisible'].includes(st)) return cb({ error: 'Geçersiz durum' });
    const u = db.users[me], wasInv = u.presence === 'invisible'; u.presence = st;
    if (wasInv !== (st === 'invisible')) pushActivity(u);
    const t = +until; u.presenceUntil = st !== 'online' && t > Date.now() && t < Date.now() + 31 * 864e5 ? t : null;
    save(); pushPresence(); io.to('user:' + me).emit('myStatus', { st, until: u.presenceUntil }); cb({ ok: true, until: u.presenceUntil }); // diğer cihazlar da bilsin (rahatsız etmeyin her yerde geçerli)
  });
  socket.on('setCustomStatus', ({ text, until } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    u.status = clean(text, 60); const t = +until;
    u.statusUntil = u.status && t > Date.now() && t < Date.now() + 31 * 864e5 ? t : null;
    if (u.status) onbFlag(me, 'profile');
    save(); pushUsers(true); cb({ ok: true, until: u.statusUntil });
  });
  socket.on('prefs', (p, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({});
    if (p && typeof p === 'object') {
      const ch = {}; for (const [k, v] of Object.entries(p.ch || {}).slice(0, 500)) if (typeof k === 'string' && k.length < 80 && ['all', 'none'].includes(v)) ch[k] = v;
      const ids = a => (Array.isArray(a) ? a : []).filter(x => typeof x === 'string' && x.length < 40).slice(0, 200);
      const mu = {}; for (const [k, v] of Object.entries(p.muteUntil || {}).slice(0, 200)) if (typeof k === 'string' && k.length < 40 && +v > Date.now()) mu[k] = +v;
      const srv = {}; for (const [k, v] of Object.entries(p.srv && typeof p.srv === 'object' ? p.srv : (u.prefs?.srv || {})).slice(0, 200)) if (typeof k === 'string' && k.length < 40 && v && typeof v === 'object') {
        const o = {}; if (['all', 'mentions', 'none'].includes(v.lvl) && v.lvl !== 'mentions') o.lvl = v.lvl; if (v.ev) o.ev = 1; if (v.rol) o.rol = 1; if (Object.keys(o).length) srv[k] = o; }
      u.prefs = { notif: p.notif !== false, muted: ids(p.muted), ch, srv, order: p.order ? ids(p.order) : u.prefs?.order || [], muteUntil: mu,
        // Klasörleri bilmeyen eski uygulama "folders" göndermez: o zaman mevcut klasörler korunur
        folders: p.folders === undefined ? (u.prefs?.folders || []) : saneFolders(p.folders, me),
        read: u.prefs?.read || {}, emoji: p.emoji === undefined ? (u.prefs?.emoji || { fav: [], use: {} }) : saneEmojiPrefs(p.emoji), at: Date.now() };
      save();
      for (const [sid, n] of online) if (n === me && sid !== socket.id) io.to(sid).emit('prefs', { notif: u.prefs.notif, muted: u.prefs.muted, ch, srv, order: u.prefs.order, folders: u.prefs.folders, muteUntil: mu, emoji: u.prefs.emoji });
    }
    cb(u.prefs ? { notif: u.prefs.notif, muted: u.prefs.muted, ch: u.prefs.ch, srv: u.prefs.srv || {}, order: u.prefs.order || [], folders: u.prefs.folders || [], muteUntil: u.prefs.muteUntil || {}, read: u.prefs.read || {}, emoji: u.prefs.emoji || { fav: [], use: {} }, at: u.prefs.at } : null);
  });
  socket.on('vping', cb => { if (typeof cb === 'function') cb({ t: Date.now(), lag: loopLag.ort, lagMax: loopLag.max, kayitMs: Math.round(lastSaveCost) }); }); // ses bağlantısı penceresi: Kanka sunucusuna gecikme
  // Kaydedilenler: { id, ch, mid, at, remind?, fired?, snap }
  const savedOut = u => (u.saved || []).filter(x => canAccess(me, x.ch)).map(x => { const m = findMsg(x.ch, x.mid); return { ...x, snap: m ? savedSnap(m) : x.snap, gone: !m || !!m.deleted, where: chanLabel(x.ch, me) }; });
  socket.on('savedList', (_, cb = () => {}) => { const u = me && db.users[me]; if (typeof cb === 'function') cb(u ? { list: savedOut(u) } : { error: 'Giriş yap' }); });
  socket.on('savedAdd', ({ ch, mid, remind } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = me && db.users[me]; if (!u || u.bot) return cb({ error: 'Giriş yap' });
    if (typeof ch !== 'string' || typeof mid !== 'string' || !canAccess(me, ch)) return cb({ error: 'Bu mesaja erişemiyorsun' });
    const m = findMsg(ch, mid); if (!m || m.deleted || m.ephemeral) return cb({ error: 'Mesaj bulunamadı' });
    if (limited('saved|' + me, 60, 60e3)) return cb({ error: 'Biraz yavaş kanka' });
    const r = remind == null ? null : Number(remind);
    if (r !== null && (!Number.isFinite(r) || r < Date.now() + 30e3 || r > Date.now() + 366 * 864e5)) return cb({ error: 'Hatırlatma zamanı geçersiz' });
    u.saved ||= [];
    let x = u.saved.find(y => y.ch === ch && y.mid === mid);
    if (x) { if (remind !== undefined) { x.remind = r; x.fired = null; } }
    else { if (u.saved.length >= SAVED_MAX) return cb({ error: `En fazla ${SAVED_MAX} mesaj kaydedebilirsin, eskileri sil` }); x = { id: id(), ch, mid, at: Date.now(), remind: r, snap: savedSnap(m) }; u.saved.unshift(x); }
    if (x.remind) remindUsers.add(me);
    save(); io.to('user:' + me).emit('savedChanged'); cb({ ok: true, item: x });
  });
  socket.on('savedDel', (sid, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = me && db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    const before = (u.saved || []).length;
    u.saved = sid === '*' ? [] : (u.saved || []).filter(x => x.id !== sid && x.mid !== sid);
    if (u.saved.length !== before) { save(); io.to('user:' + me).emit('savedChanged'); }
    cb({ ok: true });
  });
  const readSon = new Map(); // bu bağlantıda son okundu zamanları: aynı sohbet için 1 sn içinde tekrar gelirse yok say
  socket.on('read', id => { // okundu bilgisi her cihazda aynı olsun
    const u = db.users[me]; if (!u || typeof id !== 'string' || id.length > 80) return;
    { const now = Date.now(), l = readSon.get(id); if (l && now - l < 1000) return; readSon.set(id, now); if (readSon.size > 200) readSon.clear(); if (limited('read|' + me, 120, 10e3)) return; }
    const t = Date.now(); u.prefs ||= {}; u.prefs.read ||= {}; u.prefs.read[id] = t;
    { let ch = false; for (const e of u.inbox || []) if (e.ch === id && !e.r) { e.r = 1; ch = true; } if (ch) io.to('user:' + me).emit('inboxRead', { ch: id, unseen: inboxUnseen(u) }); }
    const keys = Object.keys(u.prefs.read); if (keys.length > 600) for (const k of keys.sort((a, b) => u.prefs.read[a] - u.prefs.read[b]).slice(0, 100)) delete u.prefs.read[k];
    save();
    socket.to('user:' + me).emit('readSync', { id, t }); // diğer cihazlarım (eskiden her okundu bütün çevrimiçi listesini geziyordu)
  });
  socket.on('vis', on => { on ? visibleSockets.add(socket.id) : visibleSockets.delete(socket.id); });
  // Bildirimler sekmesi
  socket.on('inbox', (_, cb = () => {}) => { const u = me && db.users[me]; if (!u) return cb({ list: [] });
    cb({ list: (u.inbox || []).map(e => ({ ...e, seen: !!e.r || e.at <= (u.inboxSeen || 0) })), unseen: inboxUnseen(u) }); });
  socket.on('inboxSeen', () => { const u = me && db.users[me]; if (!u) return; u.inboxSeen = Date.now(); save(); io.to('user:' + me).emit('inboxSeen', u.inboxSeen); });
  socket.on('inboxDel', (eid, cb = () => {}) => { const u = me && db.users[me]; if (!u) return cb({}); u.inbox = (u.inbox || []).filter(e => eid === '*' ? false : e.id !== eid); save(); io.to('user:' + me).emit('inboxDel', eid); cb({ ok: true }); });
  socket.on('pushKey', (cb = () => {}) => cb(webpush && vapid ? vapid.publicKey : null));
  socket.on('pushSub', (sub, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 600 || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') return cb({ error: 'Geçersiz abonelik' });
    const mob = mobileSockets.has(socket.id) || isMobileUA(socket.handshake.headers['user-agent']);
    const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh.slice(0, 200), auth: sub.keys.auth.slice(0, 100) }, at: Date.now(), mob, dev: mob ? 'mob' : 'pc' };
    u.push = [clean, ...(u.push || []).filter(x => x.endpoint !== clean.endpoint)].slice(0, 6); save(); cb({ ok: true });
  });
  socket.on('pushOff', (endpoint, cb = () => {}) => { const u = db.users[me]; if (!u) return; u.push = (u.push || []).filter(x => x.endpoint !== endpoint); save(); cb({ ok: true }); });
  socket.on('pushTest', (cb = () => {}) => {
    const u = db.users[me]; if (!u?.push?.length || !webpush) return cb({ error: 'Bu cihazda bildirim açık değil' });
    if (limited('ptest|' + me, 10, 600e3)) return cb({ error: 'Çok sık denedin, biraz bekle' });
    const body = JSON.stringify({ title: 'Kanka Chat', body: 'Bildirimler çalışıyor! Kanka kapalıyken de mesajlarını kaçırmayacaksın.', tag: 'test', test: true });
    const subs = [...u.push];
    Promise.all(subs.map(sub => pushOne(u, sub, body, 'test'))).then(r => cb({ ok: r.some(x => x.ok), n: subs.length, sent: r.filter(x => x.ok).length, fail: r.filter(x => !x.ok).map(x => x.status) }));
  });
  socket.on('idle', on => { on ? idleSockets.add(socket.id) : idleSockets.delete(socket.id); pushPresence(); });

  // ----- Eski mesajlar -----
  // Spark ön bilgilendirme / cayma hakkı istisnası onayı: Google Play açılmadan önce tarihiyle saklanır (Mesafeli Sözleşmeler Yönetmeliği m.15/1-ğ)
  socket.on('sparkOnay', ({ fiyat, donem, veli } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('sponay|' + me, 20, 3600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle' });
    if (isMinor(u) && veli !== true) return cb({ error: '18 yaşından küçüksen velinin izni olduğunu onaylamalısın' });
    (u.sparkOnay ||= []).push({ at: Date.now(), fiyat: clean(fiyat, 40), donem: clean(donem, 20), metin: 'kosullar#spark-on-bilgi v2026-11-26', ...(isMinor(u) ? { veli: true } : {}) });
    if (u.sparkOnay.length > 20) u.sparkOnay = u.sparkOnay.slice(-20);
    save(); cb({ ok: true });
  });
  // Mesaj bağlantısı (kankahq.com/kanal/<sunucu>/<oda>/<mesaj>): açmadan önce erişim kontrolü.
  // Sunucuda değilse, oda gizliyse, geçmişi görme izni yoksa, mesaj silinmişse ya da hiç yoksa HEP AYNI cevap döner:
  // gizli odaların ya da mesajların varlığı bu uçtan anlaşılamaz.
  socket.on('msgLink', ({ ch, msg } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const NO = { error: 'Bu mesaj bulunamadı ya da görme iznin yok' };
    if (!me) return cb(NO);
    if (limited('mlink|' + me, 30, 60e3)) return cb({ error: 'Çok hızlı, biraz bekle' });
    if (typeof ch !== 'string' || typeof msg !== 'string' || ch.length > 120 || msg.length > 60) return cb(NO);
    if (!canAccess(me, ch)) return cb(NO);
    const f = findChannel(ch);
    if (f && (!f.s.members.includes(me) || !chPerm(f.s, f.c, me, 'history'))) return cb(NO);
    const list = db.messages[ch] || [], i = list.findIndex(m => m.id === msg);
    if (i < 0 || list[i].ephemeral || list[i].deleted) return cb(NO);
    cb({ ok: true, sunucu: f?.s.id || null, geri: list.length - i });
  });
  socket.on('history', ({ before, son } = {}, cb = () => {}) => {
    if (!canAccess(me, cur)) return cb({ messages: [] });
    { const f = findChannel(cur); if (f && !chPerm(f.s, f.c, me, 'history')) return cb({ messages: [], more: false }); }
    if (son) { const list = db.messages[cur] || []; return cb({ messages: list.slice(-50), more: list.length > 50 }); } // toplu silmeden sonra ekran boşaldıysa son mesajlar
    const list = db.messages[cur] || [], i = list.findIndex(m => m.id === before);
    if (i <= 0) return cb({ messages: [], more: false });
    cb({ messages: list.slice(Math.max(0, i - 100), i), more: i > 100 });
  });

  // ----- Grup sohbetleri -----
  const pushDms = names => names.forEach(n => io.to('user:' + n).emit('dms', dmsFor(n)));
  socket.on('createGroup', ({ members, name } = {}, cb = () => {}) => {
    if (!me) return;
    const list = [...new Set((Array.isArray(members) ? members : []).filter(n => db.users[n] && n !== me))].slice(0, 9);
    if (list.length < 2) return cb({ error: 'Grup için en az 2 kişi seç' });
    if (list.some(n => db.users[n].blocked?.includes(me))) return cb({ error: 'Seçtiğin kişilerden biri seni ekleyemez' });
    { const x = list.find(n => privCfgOf(db.users[n]).grup === 'arkadas' && !areFriends(me, n)); if (x) return cb({ error: `${x} sadece arkadaşlarının onu gruba eklemesine izin veriyor` }); }
    { const all = [me, ...list]; for (const a of all) for (const b of all) { const e = minorGate(a, b); if (e) return cb({ error: '18 yaşından küçük biri olan grupta herkesin birbiriyle arkadaş olması gerekir.' }); } }
    if (limited('grp|' + me, 10, 3600e3)) return cb({ error: 'Çok fazla grup açtın, biraz bekle' });
    db.groups ||= {};
    const g = { id: id(), name: clean(name, 40), members: [me, ...list], owner: me, created: Date.now() };
    db.groups[g.id] = g; save();
    const sys = { id: id(), kind: 'system', time: Date.now(), text: `${me} grubu oluşturdu`, reactions: {} };
    (db.messages['g:' + g.id] ||= []).push(sys);
    pushDms(g.members);
    cb({ id: 'g:' + g.id });
  });
  socket.on('groupUpdate', ({ id: gid, name, add, leave } = {}, cb = () => {}) => {
    const g = groupOf(gid); if (!g || !g.members.includes(me)) return cb({ error: 'Grup bulunamadı' });
    const before = [...g.members], notes = [];
    if (name !== undefined) { g.name = clean(name, 40); notes.push(`${me} grubun adını "${g.name || 'adsız'}" yaptı`); }
    if (add?.length) {
      const fresh = add.filter(n => db.users[n] && !g.members.includes(n) && !db.users[n].blocked?.includes(me)).slice(0, 10 - g.members.length);
      { const x = fresh.find(n => privCfgOf(db.users[n]).grup === 'arkadas' && !areFriends(me, n)); if (x) return cb({ error: `${x} sadece arkadaşlarının onu gruba eklemesine izin veriyor` }); }
      for (const n of fresh) for (const m of g.members) if (minorGate(n, m)) return cb({ error: '18 yaşından küçük biri olan grupta herkesin birbiriyle arkadaş olması gerekir.' });
      if (!fresh.length) return cb({ error: 'Eklenecek kimse yok (en fazla 10 kişi)' });
      g.members.push(...fresh); notes.push(`${me}, ${fresh.join(', ')} kişisini ekledi`);
    }
    if (leave) {
      g.members = g.members.filter(n => n !== me); notes.push(`${me} gruptan ayrıldı`);
      if (g.owner === me) g.owner = g.members[0] || null;
      if (!g.members.length) { delete db.groups[g.id]; delete db.messages[gid]; }
    }
    for (const t of notes) if (db.groups[g.id]) {
      const sys = { id: id(), kind: 'system', time: Date.now(), text: t, reactions: {} };
      (db.messages[gid] ||= []).push(sys); io.to(gid).emit('message', { channelId: gid, msg: sys });
    }
    save(); pushDms([...new Set([...before, ...g.members])]); cb({ ok: true });
  });

  // ----- Özel arama (DM ve grup) -----
  socket.on('ring', ({ chId, video } = {}) => {
    if (!isPrivateChat(chId) || !canAccess(me, chId) || chatMinorBlock(me, chId) || limited('ring|' + me, 6, 60e3)) return;
    if (chId.startsWith('dm:')) { // istek kabul edilmeden ya da "sadece arkadaşlarım arasın" ayarında arama yok
      const o = dmPeers(chId).find(n => n !== me);
      if (dmReqFor(o, chId) || dmReqFor(me, chId) || (privCfgOf(db.users[o]).arama === 'arkadas' && !areFriends(me, o))) return socket.emit('toast', `${o} şu an seni arama kabul etmiyor` + (dmReqFor(o, chId) ? ' (mesaj isteğin kabul edilmedi)' : ''));
    }
    { const s = callSessOf(chId); s.rangAt = Date.now(); if (!s.by) s.by = me; }
    for (const n of chatMembers(chId)) if (n !== me && !db.users[n]?.blocked?.includes(me))
    { const title = chId.startsWith('g:') ? groupTitle(groupOf(chId)) : me;
      io.to('user:' + n).emit('ring', { from: me, chatId: chId, callId: 'call:' + chId, video: !!video, title });
      sendPush(n, { title: chId.startsWith('g:') ? `${me} · ${title}` : me, body: video ? '📹 Görüntülü arıyor… Dokun, katıl' : '📞 Sesli arıyor… Dokun, katıl', tag: 'call-' + chId, ch: chId, from: me, dm: true, call: true, video: !!video, callTitle: title }); }
  });
  socket.on('ringCancel', chId => { if (canAccess(me, chId)) for (const n of chatMembers(chId)) if (n !== me) io.to('user:' + n).emit('ringCancel', { chatId: chId }); });
  // Telefonun arama ekranı (iPhone CallKit) açıkken: arayan hâlâ hatta mı? Kapattıysa telefondaki arama ekranı da kapanır.
  socket.on('callAlive', (chId, cb = () => {}) => {
    if (typeof cb !== 'function' || !isPrivateChat(chId) || !canAccess(me, chId)) return typeof cb === 'function' && cb({ alive: false });
    const room = voice.get('call:' + chId), who = room ? [...room.values()] : []; cb({ alive: who.some(n => n !== me), mine: who.includes(me) }); // mine: başka cihazımızdan açıldı
  });
  socket.on('callDecline', chId => { if (canAccess(me, chId)) for (const n of chatMembers(chId)) if (n !== me) io.to('user:' + n).emit('callDecline', { from: me, chatId: chId }); });

  // Profil kartından hızlı DM
  socket.on('quickDM', ({ to, text } = {}, cb = () => {}) => {
    if (!me || !db.users[to] || to === me) return cb({ error: 'Kullanıcı bulunamadı' });
    text = cleanMsg(text); if (!text) return cb({ error: 'Boş mesaj' });
    { const fl = msgFlood(me, dmId(me, to)); if (fl) return cb({ error: fl }); }
    if (db.users[me].blocked?.includes(to)) return cb({ error: 'Bu kişiyi engelledin. Mesaj göndermek için engeli kaldır.' });
    if (db.users[to].blocked?.includes(me)) return cb({ error: 'Bu kişi sana mesaj alımını kapattı.' });
    const r = postMessage(me, dmId(me, to), { kind: 'text', text });
    cb(r.error ? r : { ok: true, id: dmId(me, to) });
  });
  socket.on('openDM', (other, cb) => {
    if (!me || !db.users[other] || other === me) return cb({ error: 'Kullanıcı bulunamadı' });
    { const e = minorGate(me, other); if (e) return cb({ error: e, minor: true }); }
    cb({ id: dmId(me, other), with: other });
  });

  // ----- Mesaj gönderme -----
  socket.on('message', (p0 = {}, cb = () => {}) => {
    if (!me || !cur || !canAccess(me, cur)) return cb({ error: 'Önce bir odaya gir' });
    if (!p0 || typeof p0 !== 'object' || Array.isArray(p0)) return cb({ error: 'Geçersiz mesaj' });
    if (cur.startsWith('dm:') && dmPeers(cur).includes(BOT_NAME)) return cb({ error: 'Kanka Bot\'a buradan cevap yazılamıyor. Sorun için Kanka HQ\'daki odalara yaz.' });
    let { xfrom, fwd, scheduled, ...p } = p0; // bu alanları sadece sunucu koyar (sahte "iletildi / şuradan" etiketi olmasın)
    if (typeof p.text === 'string' && p.text.length > MSG_MAX) return cb({ error: `Mesaj en fazla ${MSG_MAX} karakter olabilir` });
    { const lk = secretLeak(p.text, me); if (lk) return cb({ error: lk }); }
    if (p.enc) { // uçtan uca şifreli mesaj: içerik sunucuya hiç açık gelmez
      const c = db.e2e?.[cur];
      if (!e2eChat(cur) || !c || !p.enc || !c.eps.some(x => x.id === p.enc.ep) || !b64ok(p.enc.iv, 24) || !b64ok(p.enc.ct, 60000) || !b64ok(p.fc, 64)) return cb({ error: 'Şifreli mesaj geçersiz, sayfayı yenile' });
      p = { kind: 'text', enc: { ep: p.enc.ep, iv: p.enc.iv, ct: p.enc.ct }, fc: p.fc, replyTo: p.replyTo };
    } else if (db.e2e?.[cur]?.eps?.length && e2eChat(cur) && (!p.kind || p.kind === 'text' || ['poll', 'plan', 'song'].includes(p.kind)) && chatMembers(cur).every(n => e2eCur(n))) return cb({ error: 'Bu sohbet uçtan uca şifreli, sayfayı yenileyip tekrar dene', e2e: true });
    { const fl = msgFlood(me, cur); if (fl) return cb({ error: fl }); }
    if (cur.startsWith('dm:')) {
      const other = dmPeers(cur).find(n => n !== me) || me, u = db.users[me], o = db.users[other];
      if (u?.blocked?.includes(other)) return cb({ error: 'Bu kişiyi engelledin. Mesaj göndermek için engeli kaldır.' });
      if (o?.blocked?.includes(me)) return cb({ error: 'Bu kişi sana mesaj alımını kapattı.' });
    }
    if (cur.startsWith('dm:') || cur.startsWith('g:')) { const e = chatMinorBlock(me, cur); if (e) return cb({ error: e, minor: true }); }
    { const e = dmGate(me, cur); if (e) return cb({ error: e, dmKapali: true }); }
    const srv = serverOf(cur);
    if (srv?.welcome?.enabled && srv.owner !== me && !srv.accepted?.[me]) return cb({ error: srv.applications?.[me]?.st === 'bekliyor' ? 'Katılım başvurun yetkililerin onayını bekliyor' : 'Önce sunucu kurallarını kabul etmelisin', needRules: srv.id });
    { const sb = srv && secBlock(srv, me); if (sb) return cb({ error: sb, needSec: srv.id }); }
    if (srv && /^\/\S/.test(p.text || '') && (!p.kind || p.kind === 'text') && botCommand(srv, p.text.trim())) return cb({ ok: true, bot: true });
    if (srv && timedOut(srv, me)) return cb({ error: `Susturuldun. ${Math.ceil((srv.timeouts[me] - Date.now()) / 60000)} dakika sonra yazabilirsin.` });
    if (srv && !chPerm(srv, findChannel(cur).c, me, 'send')) return cb({ error: 'Bu odaya yazma iznin yok' });
    const chObj = srv && findChannel(cur).c;
    if (srv && /@(everyone|herkes)\b/i.test(p.text || '') && !chPerm(srv, chObj, me, 'mention')) return cb({ error: '@herkes etiketleme iznin yok' });
    if (srv && (p.image || p.audio || (Array.isArray(p.files) && p.files.length)) && !chPerm(srv, chObj, me, 'attach')) return cb({ error: 'Bu odada dosya ve resim gönderme iznin yok' });
    if (srv && p.gif && !chPerm(srv, chObj, me, 'embed')) return cb({ error: 'Bu odada GIF gönderme iznin yok' });
    if (srv && ['poll', 'plan', 'dice', 'coin', 'xox', 'song'].includes(p.kind) && !chPerm(srv, chObj, me, 'apps')) return cb({ error: 'Bu odada anket, plan ve oyun kullanma iznin yok' });
    if (srv && chObj.type === 'forum' && !p.thread && !clean(p.title, 100)) return cb({ error: 'Gönderi başlığı gerekli' });
    const slowSec = (chObj?.slow || srv?.slow || 0);
    if (srv && slowSec && !isMod(srv, me) && !can(srv, me, 'slowBypass') && !chPerm(srv, chObj, me, 'manage')) {
      const key = cur + '|' + me, last = slowMap.get(key) || 0, wait = slowSec * 1000 - (Date.now() - last);
      if (wait > 0) return cb({ error: `Yavaş mod açık: ${Math.ceil(wait / 1000)} saniye bekle` });
      slowMap.set(key, Date.now());
    }
    if (srv && (!p.kind || p.kind === 'text')) { const am = automod(srv, cur, me, p.text); if (am) return cb({ error: am }); }
    const res = postMessage(me, cur, p); cb(res);
    if (srv && res?.ok !== false && !res?.error && (!p.kind || p.kind === 'text') && !p.replyTo?.bot) hqFaq(srv, cur, me, p.text);
    if (res?.ok !== false && !res?.error && srv?.bot?.added && /@kanka\s?bot\b/i.test(p.text || '')) {
      const ch0 = cur, who = me;
      setTimeout(() => botPost(ch0, { title: `Selam ${who}! 👋`, text: 'Ben Kanka Bot. Komutlarımı görmek için /yardım yaz' + (botOn(srv, 'mod') ? '. Bu sunucuda moderasyon bende 🛡️' : '.'), tone: 'info' }), 700);
    }
  });
  // ----- Mesaj iletme (kaynak odadan hedef odaya içerik kopyalanır) -----
  socket.on('forward', (p = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yapmalısın' });
    const { from, msgId, to } = p;
    if (!from || !msgId || !to) return cb({ error: 'Eksik bilgi' });
    if (!canAccess(me, from) || !canAccess(me, to)) return cb({ error: 'Bu odaya erişimin yok' });
    { const fl = msgFlood(me, to); if (fl) return cb({ error: fl }); }
    { const ff = findChannel(from); if (ff && !chPerm(ff.s, ff.c, me, 'history')) return cb({ error: 'Bu odanın geçmişini okuma iznin yok' }); }
    const src = findMsg(from, msgId);
    if (!src || src.ephemeral) return cb({ error: 'Mesaj bulunamadı' });
    if (src.enc) return cb({ error: 'Şifreli mesajlar iletilemez' });
    if (!['text', 'bot', 'plan', 'poll', 'song'].includes(src.kind || 'text')) return cb({ error: 'Bu mesaj iletilemez' });
    const text = src.text || (src.kind === 'bot' ? [src.bot?.title, src.bot?.text].filter(Boolean).join('\n')
      : src.kind === 'plan' ? `Plan: ${src.plan.title}${src.plan.when ? ' · ' + src.plan.when : ''}`
      : src.kind === 'poll' ? `Anket: ${src.poll.question}`
      : src.kind === 'song' ? `Şarkı: ${src.song.title}` : '');
    if (!text && !src.image && !src.audio) return cb({ error: 'Bu mesaj iletilemez' });
    if (to.startsWith('dm:')) {
      const other = dmPeers(to).find(n => n !== me) || me, u = db.users[me], o = db.users[other];
      if (u?.blocked?.includes(other)) return cb({ error: 'Bu kişiyi engelledin. İletmek için engeli kaldır.' });
      if (o?.blocked?.includes(me)) return cb({ error: 'Bu kişi sana mesaj alımını kapattı.' });
      { const e = dmGate(me, to); if (e) return cb({ error: e }); }
    }
    const tFind = serverOf(to) ? findChannel(to) : null;
    if (tFind) {
      const { s, c } = tFind;
      if (s.welcome?.enabled && s.owner !== me && !s.accepted?.[me]) return cb({ error: 'Önce sunucu kurallarını kabul etmelisin' });
      if (timedOut(s, me)) return cb({ error: 'Susturuldun, şu an mesaj iletemezsin.' });
      if (!chPerm(s, c, me, 'send')) return cb({ error: 'Bu odaya yazma iznin yok' });
      if ((src.image || src.audio) && !chPerm(s, c, me, 'attach')) return cb({ error: 'Bu odada resim ve ses gönderemezsin' });
      if (c.type === 'forum') return cb({ error: 'Forum gönderileri iletilemez' });
      const slowSec = (c.slow || s.slow || 0);
      if (slowSec && !isMod(s, me) && !can(s, me, 'slowBypass') && !chPerm(s, c, me, 'manage')) {
        const last = slowMap.get(to + '|' + me) || 0, wait = slowSec * 1000 - (Date.now() - last);
        if (wait > 0) return cb({ error: `Yavaş mod açık: ${Math.ceil(wait / 1000)} saniye bekle` });
        slowMap.set(to + '|' + me, Date.now());
      }
      const am = automod(s, to, me, text); if (am) return cb({ error: am });
    }
    const res = postMessage(me, to, { kind: 'text', text, image: src.image, gif: src.gif, audio: src.audio, duration: src.duration, fwd: { author: src.author || (src.kind === 'bot' ? 'Kanka Bot' : null) } });
    cb(res?.error ? res : { ok: true });
  });
  // ----- Kanka Bot komutları (/uyar, /sustur, /temizle, /kilitle ...) -----
  function botCommand(s, text) {
    const [cmd0, ...rest] = text.split(/\s+/); const cmd = cmd0.toLocaleLowerCase('tr');
    const W = o => (botWhisper(socket, cur, o), true);
    const target = () => { const n = (rest[0] || '').replace(/^@/, ''); return membersOf(s).find(x => x.toLocaleLowerCase('tr') === n.toLocaleLowerCase('tr')) || null; };
    const reason = k => clean(rest.slice(k).join(' '), 120);
    const modCmds = ['/uyar', '/uyarılar', '/uyarilar', '/uyarısil', '/uyarisil', '/sustur', '/temizle', '/kilitle', '/kilidiaç', '/kilidiac', '/aç', '/ac'];
    if (cmd === '/yardım' || cmd === '/yardim' || cmd === '/komutlar') {
      let txt = 'Herkes: /zar · /yazitura · /xox · /anket · /plan · /şarkı · /izle' + (s.bot?.ticket?.on ? ' · /destek' : '');
      if (s.bot?.added && s.bot.ticket?.on) txt += '\n\nDestek:\n/destek konu · talebini aç\n/üstlen · açık talebi üstlen (yetkili)\n/kapat · talebi kapat';
      if (can(s, me, 'timeout') || can(s, me, 'manageMessages') || can(s, me, 'manageChannels')) txt += '\n\nYetkililer:\n/uyar @isim sebep · uyarı ver\n/uyarılar @isim · uyarıları gör\n/uyarısil @isim · uyarıları sıfırla\n/sustur @isim 10 sebep · dakika olarak sustur\n/temizle 20 · son mesajları sil (en çok 100)\n/kilitle · odayı yazmaya kapat\n/kilidiaç · odayı yeniden aç' + (botOn(s, 'mod') ? '' : '\n\nOtomatik moderasyon (davet linki, spam, küfür filtresi) için: Sunucu ayarları → Kanka Bot → Mod modülü.');
      return W({ title: 'Kanka Bot komutları', tone: 'info', text: txt });
    }
    const ticketCmds = ['/destek', '/talep', '/ticket', '/üstlen', '/ustlen', '/kapat'];
    if (ticketCmds.includes(cmd)) {
      if (!s.bot?.added) return W({ title: 'Kanka Bot bu sunucuda yok', tone: 'warn', text: 'Bu komut için önce Kanka Bot\'u ekle: Sunucu ayarları → Kanka Bot → Botu ekle.' });
      if (!s.bot.ticket?.on) return W({ title: 'Destek modülü kapalı', tone: 'warn', text: 'Sunucu ayarları → Kanka Bot → Destek modülünü aç.' });
      if (cmd === '/destek' || cmd === '/talep' || cmd === '/ticket') {
        const r = openTicket(s, me, rest.join(' '));
        if (r.error) return W({ title: 'Talep açılamadı', tone: 'warn', text: r.error });
        return W({ title: 'Destek talebin açıldı', tone: 'ok', text: `#${r.name} odasına geçebilirsin. Yetkililer en kısa sürede ilgilenecek.` });
      }
      const tc = s.channels.find(x => x.id === cur);
      if (!tc?.ticket) return W({ title: 'Burada olmaz', tone: 'warn', text: 'Bu komut yalnızca bir destek odasında çalışır.' });
      const r = cmd === '/kapat' ? closeTicket(s, tc, me) : claimTicket(s, tc, me);
      if (r.error) return W({ title: 'Olmadı', tone: 'warn', text: r.error });
      return W({ title: cmd === '/kapat' ? 'Talep kapatıldı' : 'Talep üstlenildi', tone: 'ok', text: cmd === '/kapat' ? 'Yazışma arşive taşındı.' : 'Artık bu taleple sen ilgileniyorsun.' });
    }
    if (!modCmds.includes(cmd)) return false;
    // Bu komutlar yetkilinin zaten sahip olduğu yetkilerin kısayolu: Kanka Bot ekli / mod modülü açık olmasa da çalışır (her komut kendi yetkisini kontrol eder)
    const c = s.channels.find(x => x.id === cur);
    if (cmd === '/uyar') {
      if (!can(s, me, 'timeout')) return W({ title: 'Yetkin yok', tone: 'warn', text: 'Uyarı vermek için susturma yetkin olmalı.' });
      const n = target(); if (!n || n === me || !outranks(s, me, n)) return W({ title: 'Kullanım', tone: 'warn', text: '/uyar @isim sebep' });
      s.warns ||= {}; const arr = (s.warns[n] ||= []); arr.push({ by: me, time: Date.now(), reason: reason(1) });
      const lim = s.bot?.mod?.warnLimit || 3;
      audit(s, me, 'Uyardı', `${n} (${arr.length}/${lim})${reason(1) ? ' · ' + reason(1) : ''}`);
      if (arr.length >= lim && s.bot?.added && !botOutranks(s, n)) {
        botPost(cur, { title: `${n} uyarıldı (${arr.length}/${lim})`, text: 'Uyarı sınırına ulaştı ama Kanka Bot\'un rolü bu kişininkinden düşük olduğu için otomatik susturamadı. Rol sırasını Sunucu ayarları → Roller\'den değiştirebilirsin.', tone: 'warn', fields: [['Yetkili', me]] });
      } else if (arr.length >= lim) {
        s.timeouts ||= {}; s.timeouts[n] = Date.now() + 60 * 60e3; s.warns[n] = [];
        botPost(cur, { title: `${n} susturuldu`, text: `${lim} uyarıya ulaştığı için 1 saat susturuldu.`, tone: 'danger', fields: [['Son uyarı', reason(1) || 'Sebep belirtilmedi'], ['Yetkili', me]] });
        io.to('user:' + n).emit('toast', `${s.name} sunucusunda ${lim} uyarıya ulaştığın için 1 saat susturuldun`);
      } else {
        botPost(cur, { title: `${n} uyarıldı (${arr.length}/${lim})`, text: reason(1) || 'Sebep belirtilmedi', tone: 'warn', fields: [['Yetkili', me]] });
        io.to('user:' + n).emit('toast', `${s.name} sunucusunda uyarı aldın (${arr.length}/${lim})${reason(1) ? ': ' + reason(1) : ''}`);
      }
      save(); pushSrv(s); return true;
    }
    if (cmd === '/uyarılar' || cmd === '/uyarilar') {
      if (!can(s, me, 'timeout')) return W({ title: 'Yetkin yok', tone: 'warn', text: 'Uyarıları görmek için susturma yetkin olmalı.' });
      const n = target(); if (!n) return W({ title: 'Kullanım', tone: 'warn', text: '/uyarılar @isim' });
      const arr = s.warns?.[n] || [];
      return W({ title: `${n}: ${arr.length} uyarı`, tone: 'info', text: arr.length ? arr.map((w, i) => `${i + 1}. ${w.reason || 'Sebep yok'} · ${w.by} · ${new Date(w.time).toLocaleDateString('tr-TR')}`).join('\n') : 'Hiç uyarısı yok.' });
    }
    if (cmd === '/uyarısil' || cmd === '/uyarisil') {
      if (!can(s, me, 'timeout')) return W({ title: 'Yetkin yok', tone: 'warn', text: 'Bunun için susturma yetkin olmalı.' });
      const n = target(); if (!n) return W({ title: 'Kullanım', tone: 'warn', text: '/uyarısil @isim' });
      if (s.warns) delete s.warns[n]; audit(s, me, 'Uyarılarını sildi', n); save(); return W({ title: 'Uyarılar silindi', tone: 'ok', text: `${n} adlı üyenin uyarıları sıfırlandı.` });
    }
    if (cmd === '/sustur') {
      if (!can(s, me, 'timeout')) return W({ title: 'Yetkin yok', tone: 'warn', text: 'Susturma yetkin yok.' });
      const n = target(), mn = Math.min(Math.max(parseInt(rest[1]) || 10, 1), 10080);
      if (!n || n === me || !outranks(s, me, n)) return W({ title: 'Kullanım', tone: 'warn', text: '/sustur @isim 10 sebep (dakika)' });
      s.timeouts ||= {}; s.timeouts[n] = Date.now() + mn * 60e3;
      audit(s, me, 'Susturdu', `${n} · ${dur(mn)}${reason(2) ? ' · ' + reason(2) : ''}`);
      botPost(cur, { title: `${n} susturuldu`, text: `${dur(mn)} boyunca yazamaz ve sesli odalara giremez.`, tone: 'warn', fields: [['Sebep', reason(2) || 'Belirtilmedi'], ['Yetkili', me]] });
      io.to('user:' + n).emit('toast', `${s.name} sunucusunda ${dur(mn)} susturuldun`);
      pushSrv(s); return true;
    }
    if (cmd === '/temizle') {
      if (!can(s, me, 'manageMessages') && !chPerm(s, c, me, 'manage')) return W({ title: 'Yetkin yok', tone: 'warn', text: 'Mesaj silmek için mesaj yönetme yetkin olmalı.' });
      const k = Math.min(Math.max(parseInt(rest[0]) || 0, 1), 100); if (!parseInt(rest[0])) return W({ title: 'Kullanım', tone: 'warn', text: '/temizle 20 (en çok 100)' });
      const list = db.messages[cur] || [], gone = list.splice(Math.max(0, list.length - k), k);
      for (const m of gone) io.to(cur).emit('remove', { channelId: cur, msgId: m.id });
      unActivity(cur, gone);
      if (db.playlists[cur]) { const ids = new Set(gone.map(m => m.id)); db.playlists[cur] = db.playlists[cur].filter(x => !ids.has(x.id)); io.to(cur).emit('playlist', { channelId: cur, playlist: db.playlists[cur] }); }
      audit(s, me, 'Mesajları temizledi', `#${c?.name} · ${gone.length} mesaj`); save();
      return W({ title: 'Temizlendi', tone: 'ok', text: `${gone.length} mesaj silindi.` });
    }
    if (cmd === '/kilitle' || cmd === '/kilidiaç' || cmd === '/kilidiac' || cmd === '/aç' || cmd === '/ac') {
      if (!can(s, me, 'manageChannels')) return W({ title: 'Yetkin yok', tone: 'warn', text: 'Oda kilitlemek için oda yönetme yetkin olmalı.' });
      if (!c) return W({ title: 'Burada olmaz', tone: 'warn', text: 'Bu komut sunucu odalarında çalışır.' });
      const lock = cmd === '/kilitle';
      if (lock) {
        if (c.lock) return W({ title: 'Zaten kilitli', tone: 'info', text: 'Açmak için /kilidiaç yaz.' });
        const k = catOf(s, c); c.lock = { sync: !!c.sync, prev: (c.sync && k ? k.perms : c.perms)?.['@everyone']?.send };
        if (c.sync && k) { c.perms = JSON.parse(JSON.stringify(k.perms || {})); c.sync = false; }
        c.perms ||= {}; c.perms['@everyone'] = { ...(c.perms['@everyone'] || {}), send: false };
        audit(s, me, 'Odayı kilitledi', '#' + c.name);
        botPost(cur, { title: '🔒 Oda kilitlendi', text: 'Yetkililer açana kadar bu odaya sadece yetkililer yazabilir.', tone: 'warn' });
      } else {
        if (!c.lock) return W({ title: 'Oda kilitli değil', tone: 'info', text: 'Kilitlemek için /kilitle yaz.' });
        c.perms ||= {}; const e = { ...(c.perms['@everyone'] || {}) };
        if (c.lock.prev === undefined) delete e.send; else e.send = c.lock.prev;
        if (Object.keys(e).length) c.perms['@everyone'] = e; else delete c.perms['@everyone'];
        if (c.lock.sync) c.sync = true; delete c.lock;
        audit(s, me, 'Odanın kilidini açtı', '#' + c.name);
        botPost(cur, { title: '🔓 Oda açıldı', text: 'Herkes yeniden yazabilir.', tone: 'ok' });
      }
      pushSrv(s); return true;
    }
    return false;
  }
  socket.on('botAdd', ({ serverId, mod = true } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Bot eklemek için sunucuyu yönetme yetkin olmalı' });
    if (s.public && !(s.id === 's1' && siteAdmin(me))) return cb({ error: 'Bu sunucuya bot eklenemez' });
    botAddTo(s, me, !!mod); pushSrv(s); cb({ ok: true });
  });
  socket.on('botWelcomeTest', ({ serverId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Yetkin yok' });
    if (!botOn(s, 'welcome')) return cb({ error: 'Önce Karşılama modülünü aç' });
    if (limited('wtest|' + me, 5, 60e3)) return cb({ error: 'Biraz bekle' });
    const w = s.bot.welcome, ch = welcomeChannel(s, w); if (!ch) return cb({ error: 'Karşılama odası yok' });
    const count = s.public ? userCount() : s.members.length;
    botPost(ch.id, { title: '🧪 Deneme · ' + WELCOME_TITLES[count % WELCOME_TITLES.length], text: welcomeFill(s, w.text, me, count), tone: 'ok', fields: w.count ? [['Üye', `${ordinalTr(count)} kanka`]] : [] });
    cb({ ok: true, ch: ch.name });
  });
  socket.on('botRemove', ({ serverId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Yetkin yok' });
    const b = botCfg(s); if (!b.added) return cb({ ok: true });
    b.added = false; for (const k of Object.keys(BOT_MODS)) b[k].on = false;
    const r = botRole(s); if (r) s.customRoles = s.customRoles.filter(x => !sameObj(x, r));
    if (s.memberRoles) delete s.memberRoles[BOT_NAME];
    audit(s, me, 'Kanka Bot\'u sunucudan attı');
    pushSrv(s); cb({ ok: true });
  });
  socket.on('sysSave', ({ serverId, join, ch, apps, wave } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Sistem mesajları için sunucuyu yönetme yetkin olmalı' });
    const c = sysCfg(s);
    if (typeof join === 'boolean') c.join = join; if (typeof apps === 'boolean') c.apps = apps; if (typeof wave === 'boolean') c.wave = wave;
    if (ch !== undefined) c.ch = s.channels.some(x => x.id === ch && (x.type || 'text') === 'text') ? ch : null;
    s.sys = c; audit(s, me, 'Sistem mesajlarını değiştirdi', c.join ? 'katılma mesajı açık' : 'katılma mesajı kapalı'); pushSrv(s); cb({ ok: true });
  });
  socket.on('botSave', ({ serverId, module, cfg } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Kanka Bot ayarları için sunucuyu yönetme yetkin olmalı' });
    const def = BOT_MODS[module]; if (!def || !cfg || typeof cfg !== 'object') return cb({ error: 'Geçersiz modül' });
    if (module === 'autorole' && 'roles' in cfg) { // oto-rol rol verir: rolleri yönetme yetkisi ve rolün senden aşağıda olması gerekir
      if (!can(s, me, 'manageRoles')) return cb({ error: 'Oto-rol rolleri için rolleri yönetme yetkin olmalı' });
      const eski = new Set(botCfg(s).autorole.roles || []), yuksek = (Array.isArray(cfg.roles) ? cfg.roles : []).map(x => (s.customRoles || []).find(r => r.id === x)).find(r => r && !eski.has(r.id) && s.owner !== me && rankOf(s, me) <= 1000 - s.customRoles.indexOf(r));
      if (yuksek) return cb({ error: `"${yuksek.name}" rolü senden yüksek, oto-role ekleyemezsin` });
    }
    const b = botCfg(s), was = b[module].on;
    if (!b.added && cfg.on) return cb({ error: 'Önce Kanka Bot\'u sunucuya ekle' });
    for (const k of Object.keys(def)) if (k in cfg) {
      const v = cfg[k];
      if (typeof def[k] === 'boolean') b[module][k] = !!v;
      else if (k === 'warnLimit') b[module][k] = Math.min(Math.max(parseInt(v) || 3, 2), 10);
      else if (k === 'logCh') b[module][k] = s.channels.some(c => c.id === v && (c.type || 'text') === 'text') ? v : null;
      else if (k === 'words') b[module][k] = clean(v, 500);
      else if (k === 'ch' || k === 'panelCh') b[module][k] = s.channels.some(c => c.id === v && (c.type || 'text') === 'text') ? v : null;
      else if (k === 'text' || k === 'byeText' || k === 'panelText' || k === 'welcome') b[module][k] = clean(v, 400);
      else if (k === 'role') { const r = (s.customRoles || []).find(x => x.id === v && !x.bot && !x.perms?.length); b[module][k] = r ? r.id : null; }
      else if (k === 'kisi') b[module][k] = Math.min(Math.max(parseInt(v) || 10, 1), DINLE_SIRA);
      else if (k === 'cooldownMin') b[module][k] = Math.min(Math.max(parseInt(v) || 0, 0), 1440);
      else if (k === 'roles') { const ok = (Array.isArray(v) ? v : []).filter(x => (s.customRoles || []).some(r => r.id === x && !r.bot)); const bad = ok.filter(x => s.customRoles.find(r => r.id === x).perms?.length); if (bad.length) return cb({ error: 'Yetkisi olan roller otomatik verilemez' }); b[module][k] = [...new Set(ok)].slice(0, 5); }
      else if (k === 'when') b[module][k] = ['join', 'rules', 'delay'].includes(v) ? v : 'join';
      else if (k === 'delayMin') b[module][k] = Math.min(Math.max(parseInt(v) || 10, 1), 1440);
      else if (k === 'pending') {}
    }
    if (was !== b[module].on) audit(s, me, b[module].on ? 'Kanka Bot modülünü açtı' : 'Kanka Bot modülünü kapattı', { mod: 'Mod', welcome: 'Karşılama', ticket: 'Destek', autorole: 'Oto-rol', muzik: 'Müzik' }[module] || module);
    else audit(s, me, 'Kanka Bot ayarlarını değiştirdi', { mod: 'Mod', welcome: 'Karşılama', ticket: 'Destek', autorole: 'Oto-rol', muzik: 'Müzik' }[module] || module);
    pushSrv(s); cb({ ok: true });
  });
  socket.on('autoRoleAll', ({ serverId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s || s.public) return cb({ error: 'Rolleri yönetme yetkin yok' });
    if (!botOn(s, 'autorole') || !autoRoleList(s).length) return cb({ error: 'Önce oto-rolü açıp rol seç' });
    if (limited('arAll|' + s.id, 2, 60e3)) return cb({ error: 'Biraz bekle' });
    let n = 0; for (const m of s.members) if (m !== s.owner && m !== BOT_NAME && autoRoleGive(s, m, { log: false, push: false }).length) n++;
    audit(s, me, 'Oto-rolü mevcut üyelere uyguladı', n + ' üye'); save(); pushServers(membersOf(s)); cb({ ok: true, n });
  });
  socket.on('ticketOpen', ({ serverId, reason } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yapmalısın' });
    const s = srvById(serverId); if (!s) return cb({ error: 'Sunucu bulunamadı' });
    const wait = limited('ticket|' + me, 3, 60e3); if (wait) return cb({ error: `Çok hızlı talep açıyorsun, ${wait} saniye bekle` });
    cb(openTicket(s, me, reason));
  });
  socket.on('ticketClaim', ({ channelId } = {}, cb = () => {}) => {
    const f = me && findChannel(channelId); if (!f) return cb({ error: 'Talep bulunamadı' });
    if (!canAccess(me, channelId)) return cb({ error: 'Bu odaya erişimin yok' });
    cb(claimTicket(f.s, f.c, me));
  });
  socket.on('ticketClose', ({ channelId } = {}, cb = () => {}) => {
    const f = me && findChannel(channelId); if (!f) return cb({ error: 'Talep bulunamadı' });
    if (!canAccess(me, channelId)) return cb({ error: 'Bu odaya erişimin yok' });
    cb(closeTicket(f.s, f.c, me));
  });
  socket.on('ticketPanel', ({ serverId, chId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Yetkin yok' });
    const t = botCfg(s).ticket;
    if (!s.bot?.added || !t.on) return cb({ error: 'Önce Destek modülünü aç' });
    const c = s.channels.find(x => x.id === chId && (x.type || 'text') === 'text' && !x.news);
    if (!c) return cb({ error: 'Geçerli bir yazılı oda seç' });
    const msg = { id: id(), author: BOT_NAME, kind: 'bot', time: Date.now(), ticketPanel: true, bot: { title: 'Destek', text: t.panelText || 'Bir sorunun mu var? Talebini aç, yetkililer ilgilenecek.', tone: 'info', fields: [] }, reactions: {} };
    const list = (db.messages[c.id] ||= []); list.push(msg); if (list.length > 2000) list.shift();
    t.panelCh = c.id;
    audit(s, me, 'Destek panelini gönderdi', '#' + c.name);
    save(); io.to(c.id).emit('message', { channelId: c.id, msg }); pushServers(membersOf(s));
    cb({ ok: true, channelId: c.id });
  });

  socket.on('upload', ({ data } = {}, cb) => {
    if (!me) return cb({ error: 'Giriş yapmalısın' });
    if (limited('up|' + me, 15, 60e3)) return cb({ error: 'Çok fazla dosya yükledin, bir dakika bekle' });
    let m = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/.exec(String(data || ''));
    if (!m) {
      const a = /^data:audio\/(webm|ogg|mp4|x-m4a)(?:;[^,]*)?;base64,(.+)$/.exec(String(data || ''));
      if (a) m = [a[0], { webm: 'webm', ogg: 'ogg', mp4: 'm4a', 'x-m4a': 'm4a' }[a[1]], a[2]];
    }
    if (!m) return cb({ error: 'Sadece resim ya da ses yükleyebilirsin' });
    let buf = Buffer.from(m[2], 'base64');
    if (buf.length > 5 * 1024 * 1024) return cb({ error: 'Resim en fazla 5 MB olabilir' });
    { // içerik gerçekten söylediği tür mü? (resim diye HTML/SVG yüklenmesin)
      const h = buf.subarray(0, 12).toString('hex'), ok = { png: h.startsWith('89504e47'), jpeg: h.startsWith('ffd8ff'), gif: h.startsWith('47494638'), webp: h.startsWith('52494646') && buf.subarray(8, 12).toString() === 'WEBP',
        webm: h.startsWith('1a45dfa3'), ogg: h.startsWith('4f676753'), m4a: buf.subarray(4, 8).toString() === 'ftyp' }[m[1]];
      if (!ok) return cb({ error: 'Dosya bozuk ya da türü yanlış' });
      const u = db.users[me], day = new Date().toISOString().slice(0, 10); if (u.upDay?.d !== day) u.upDay = { d: day, b: 0 };
      if (u.upDay.b + buf.length > FILE_DAY) return cb({ error: 'Bugünkü yükleme sınırına ulaştın (300 MB). Yarın tekrar dene.' });
      u.upDay.b += buf.length;
    }
    if (m[1] === 'gif') buf = gifLoopForever(buf); // bazı GIF'ler birkaç kez oynayıp durur: hep dönsün
    const file = crypto.randomBytes(12).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
    fs.writeFile(path.join(UPLOADS, file), buf, err => cb(err ? { error: 'Kaydedilemedi' } : { url: '/uploads/' + file }));
  });

  // ----- Mesaj işlemleri -----
  const update = (chId, msg) => { save(); io.to(chId).emit('update', { channelId: chId, msg }); };

  socket.on('react', ({ msgId, emoji } = {}) => {
    if (!canAccess(me, cur)) return;
    if (limited('etk|' + me, 25, 10e3)) return socket.emit('toast', 'Çok hızlı, biraz yavaşla');
    const msg = findMsg(cur, msgId); if (!msg) return;
    const f = findChannel(cur); if (f && timedOut(f.s, me)) return socket.emit('toast', 'Susturulmuşken tepki veremezsin');
    const cm = /^:([a-z0-9_]{2,24}):$/.exec(typeof emoji === 'string' ? emoji : '');
    if (cm) {
      if (!f || !f.s?.emojis?.[cm[1]]) return; // başka sunucunun/silinmiş emojisiyle tepki verilmez
      emoji = ':' + cm[1] + ':';
    } else { emoji = clean(emoji, 32); if (!/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u.test(emoji) || emoji.length > 32 || /[\p{L}\p{N}]{2}/u.test(emoji.replace(/[0-9#*]\uFE0F?\u20E3/g, ''))) return socket.emit('toast', 'Bu bir emoji değil'); } // sadece emoji (yazı tepki olmaz)
    if (!emoji) return;
    if (!msg.reactions?.[emoji] && Object.keys(msg.reactions || {}).length >= 20) return socket.emit('toast', 'Bir mesajda en fazla 20 farklı tepki olabilir'); // Discord gibi
    { if (f && !msg.reactions?.[emoji] && !chPerm(f.s, f.c, me, 'react')) return socket.emit('toast', 'Bu odada tepki ekleme iznin yok'); }
    msg.reactions ||= {};
    const arr = (msg.reactions[emoji] ||= []);
    const i = arr.indexOf(me);
    i >= 0 ? arr.splice(i, 1) : arr.push(me);
    if (!arr.length) delete msg.reactions[emoji];
    update(cur, msg); botReact(cur, msg, emoji, me, i < 0); if (i < 0 && msg.author !== me) gorevIlerle(me, 'tepki');
    if (i < 0 && !cm) { STAT.me(me, 'em:' + emoji); const sv = serverOf(cur); if (sv && !sv.public) STAT.add('#' + sv.id, 'em:' + emoji); }
  });

  socket.on('edit', ({ msgId, text, enc, fc } = {}) => {
    if (!canAccess(me, cur)) return;
    { const lk = secretLeak(text, me); if (lk) return socket.emit('toast', lk); }
    { const f = findChannel(cur); if (f && timedOut(f.s, me)) return socket.emit('toast', 'Susturulmuşken mesaj düzenleyemezsin'); }
    if (enc) { const msg = findMsg(cur, msgId), c = db.e2e?.[cur]; // şifreli düzenleme
      if (!msg || msg.author !== me || !msg.enc || !c?.eps.some(x => x.id === enc.ep) || !b64ok(enc.iv, 24) || !b64ok(enc.ct, 60000) || !b64ok(fc, 64)) return;
      msg.enc = { ep: enc.ep, iv: enc.iv, ct: enc.ct }; msg.fc = fc; msg.edited = true; return update(cur, msg); }
    const msg = findMsg(cur, msgId); text = cleanMsg(text);
    if (!msg || msg.author !== me || msg.kind !== 'text' || !text || msg.enc) return;
    msg.text = text; msg.edited = true;
    update(cur, msg);
  });

  socket.on('delete', msgId => {
    if (!canAccess(me, cur)) return;
    const list = db.messages[cur] || [];
    const i = list.findIndex(m => m.id === msgId);
    if (i < 0) return;
    const f = findChannel(cur);
    if (list[i].author !== me && !(f && (isMod(f.s, me) || chPerm(f.s, f.c, me, 'manage')))) return;
    if (list[i].author !== me && f) audit(f.s, me, 'Mesaj sildi', `${list[i].author}: ${(list[i].text || '').slice(0, 60)}`);
    const gm = list.splice(i, 1);
    if (db.playlists[cur]) {
      db.playlists[cur] = db.playlists[cur].filter(s => s.id !== msgId);
      io.to(cur).emit('playlist', { channelId: cur, playlist: db.playlists[cur] });
    }
    save();
    io.to(cur).emit('remove', { channelId: cur, msgId }); unActivity(cur, gm);
  });

  socket.on('planToggle', msgId => {
    if (!canAccess(me, cur)) return;
    if (limited('etk|' + me, 25, 10e3)) return socket.emit('toast', 'Çok hızlı, biraz yavaşla');
    { const f = isPrivateChat(cur) ? null : findChannel(cur); if (f && timedOut(f.s, me)) return socket.emit('toast', 'Susturulmuşken kullanamazsın'); }
    const msg = findMsg(cur, msgId);
    if (!msg || msg.kind !== 'plan') return;
    const g = msg.plan.going, i = g.indexOf(me);
    i >= 0 ? g.splice(i, 1) : g.push(me);
    update(cur, msg);
  });

  socket.on('vote', ({ msgId, index } = {}) => {
    if (!canAccess(me, cur)) return;
    if (limited('etk|' + me, 25, 10e3)) return socket.emit('toast', 'Çok hızlı, biraz yavaşla');
    { const f = isPrivateChat(cur) ? null : findChannel(cur); if (f && timedOut(f.s, me)) return socket.emit('toast', 'Susturulmuşken kullanamazsın'); }
    const msg = findMsg(cur, msgId);
    if (!msg || msg.kind !== 'poll' || !msg.poll.options[index]) return;
    const already = msg.poll.options[index].votes.includes(me);
    for (const o of msg.poll.options) o.votes = o.votes.filter(v => v !== me);
    if (!already) msg.poll.options[index].votes.push(me);
    update(cur, msg);
  });

  socket.on('xoxMove', ({ msgId, i } = {}) => {
    if (!canAccess(me, cur)) return;
    if (limited('etk|' + me, 25, 10e3)) return socket.emit('toast', 'Çok hızlı, biraz yavaşla');
    { const f = isPrivateChat(cur) ? null : findChannel(cur); if (f && (timedOut(f.s, me) || !chPerm(f.s, f.c, me, 'send'))) return socket.emit('toast', 'Bu odada oynama iznin yok'); }
    const msg = findMsg(cur, msgId);
    if (!msg || msg.kind !== 'xox') return;
    const g = msg.game; i = +i;
    if (g.winner || !(i >= 0 && i < 9) || g.board[i] !== '.') return;
    if (g.turn === 'x' && me !== g.x) return;
    if (g.turn === 'o') { if (!g.o && me !== g.x) g.o = me; if (me !== g.o) return; }
    g.board = g.board.slice(0, i) + g.turn + g.board.slice(i + 1);
    g.winner = winnerOf(g.board);
    if (g.winner === 'x' || g.winner === 'o') { const w = db.users[g.winner === 'x' ? g.x : g.o]; if (w) w.xoxWins = (w.xoxWins || 0) + 1; pushUsers(); }
    g.turn = g.turn === 'x' ? 'o' : 'x';
    update(cur, msg);
  });

  // Sabitlenen mesajların tamamı (telefon uygulaması: ekranda yüklü olmayan eski sabitlemeler de görünsün)
  socket.on('pins', (_, cb = () => {}) => {
    if (typeof cb !== 'function' || !me || !cur || !canAccess(me, cur)) return typeof cb === 'function' && cb({ error: 'Erişim yok' });
    cb({ messages: (db.messages[cur] || []).filter(m => m.pinned).slice(-50) });
  });
  socket.on('pin', msgId => {
    if (!canAccess(me, cur)) return;
    const f = findChannel(cur);
    if (f && !isMod(f.s, me) && !can(f.s, me, 'pinMessages') && !chPerm(f.s, f.c, me, 'manage')) return socket.emit('toast', 'Bu odada mesaj sabitleme iznin yok');
    const msg = findMsg(cur, msgId);
    if (!msg) return;
    msg.pinned = !msg.pinned;
    update(cur, msg);
  });

  // Odada paylaşılan medya / bağlantı / dosyalar (en yeniden eskiye, aramalı, sayfalı)
  socket.on('chanMedia', ({ chId, tab = 'media', q = '', before = null } = {}, cb = () => {}) => {
    if (!me || typeof chId !== 'string' || !canAccess(me, chId)) return cb({ error: 'Bu odaya erişimin yok' });
    if (limited('cmedia|' + me, 60, 60e3)) return cb({ error: 'Biraz yavaş' });
    const f = findChannel(chId), noHist = f && !chPerm(f.s, f.c, me, 'history');
    const ql = clean(q, 100).toLocaleLowerCase('tr'), has = (...xs) => !ql || xs.some(x => x && String(x).toLocaleLowerCase('tr').includes(ql));
    const list = db.messages[chId] || []; let i = list.length - 1;
    if (before) { const k = list.findIndex(m => m.id === before); if (k >= 0) i = k - 1; }
    const out = []; let last = null;
    for (; i >= 0 && out.length < 60; i--) {
      const m = list[i]; if (!m || m.enc || m.ephemeral || (noHist && m.author !== me && !m.pinned)) continue;
      const base = { id: m.id, author: m.author || null, time: m.time };
      if (tab === 'media') {
        if (m.image && has(m.author, m.text, 'resim')) out.push({ ...base, type: 'image', url: m.image });
        if (m.gif?.url && has(m.author, m.text, m.gif.title, 'gif')) out.push({ ...base, type: 'gif', url: m.gif.url, thumb: m.gif.prev || m.gif.url, title: m.gif.title || '' });
        for (const x of m.files || []) if ((x.kind === 'image' || x.kind === 'video') && has(m.author, m.text, x.name)) out.push({ ...base, type: x.kind, url: x.url, name: x.name, size: x.size });
      } else if (tab === 'files') {
        for (const x of m.files || []) if (x.kind !== 'image' && x.kind !== 'video' && has(m.author, m.text, x.name)) out.push({ ...base, type: x.kind, url: x.url, name: x.name, size: x.size });
      } else {
        const urls = [...new Set((String(m.text || '').match(/https?:\/\/[^\s<>"']+/gi) || []).map(u => u.replace(/[).,!?;:]+$/, '')))];
        for (const u of urls.slice(0, 5)) { const pv = m.preview && (m.preview.url === u || urls.length === 1) ? m.preview : null;
          if (has(u, m.author, pv?.title, pv?.site) || (urls.length === 1 && has(m.text))) out.push({ ...base, type: 'link', url: u, title: pv?.title || '', site: pv?.site || '', desc: pv?.desc || '', img: pv?.image || null, text: String(m.text || '').slice(0, 200) }); }
      }
      last = m.id;
    }
    cb({ items: out, more: i >= 0, cursor: last, e2e: !!(e2eChat(chId) && db.e2e?.[chId]?.eps?.length) });
  });
  socket.on('search', (q, cb) => {
    if (!canAccess(me, cur)) return cb([]);
    q = clean(q, 100).toLocaleLowerCase('tr');
    if (!q) return cb([]);
    const fs_ = findChannel(cur), noHist = fs_ && !chPerm(fs_.s, fs_.c, me, 'history'); // geçmişi okuma izni yoksa aramada da çıkmasın
    cb((db.messages[cur] || []).filter(m => !m.ephemeral && (!noHist || m.author === me || m.pinned)).filter(m => [m.text, m.author, m.plan?.title, m.poll?.question, m.song?.title].some(t => t && t.toLocaleLowerCase('tr').includes(q))).slice(-50).reverse());
  });

  // ----- Birlikte izle -----
  socket.on('watchSet', url => {
    if (!canAccess(me, cur)) return;
    if (!isPrivateChat(cur)) return socket.emit('toast', 'Birlikte izleme sadece özel mesajlarda ve gruplarda var');
    { const f = findChannel(cur); if (f && !chPerm(f.s, f.c, me, 'apps')) return socket.emit('toast', 'Bu odada birlikte izleme başlatma iznin yok'); }
    const m = /(?:youtu\.be\/|v=|shorts\/|embed\/)([\w-]{11})/.exec(String(url || '')) || /^([\w-]{11})$/.exec(String(url || '').trim());
    if (!m) return socket.emit('toast', 'Geçerli bir YouTube linki değil');
    const st = { videoId: m[1], playing: true, time: 0, at: Date.now(), by: me };
    watch.set(cur, st);
    io.to(cur).emit('watch', { channelId: cur, state: st });
  });
  socket.on('watchCtl', ({ playing, time } = {}) => {
    const st = watch.get(cur);
    if (!st || !canAccess(me, cur)) return;
    Object.assign(st, { playing: !!playing, time: Math.max(0, +time || 0), at: Date.now(), by: me });
    socket.to(cur).emit('watch', { channelId: cur, state: st });
  });
  socket.on('watchStop', () => {
    if (!canAccess(me, cur)) return;
    watch.delete(cur);
    io.to(cur).emit('watch', { channelId: cur, state: null });
  });

  // ----- Birlikte dinle (sesli oda; bkz. dinle Map'i) -----
  const dinleHata = ch => { if (!me || !ch || myVoice !== ch) return 'Önce bu sesli odaya gir'; const f = ch.startsWith('call:') ? null : findChannel(ch);
    if (f && !chPerm(f.s, f.c, me, 'muzik')) return 'Bu odada şarkı ekleme iznin yok'; return null; };
  const dinleYetkili = ch => { const f = !ch.startsWith('call:') && findChannel(ch); return !!f && chPerm(f.s, f.c, me, 'muzikYonet'); };
  const dinleAyar = ch => { const f = !ch.startsWith('call:') && findChannel(ch); return f && botOn(f.s, 'muzik') ? f.s.bot.muzik : BOT_MODS.muzik; }; // Kanka Bot yoksa varsayılanlar
  const dinleDurum = ch => dinle.get(ch) || dinle.set(ch, { q: [], cur: null, oy: new Set(), jam: null, tm: 0 }).get(ch);
  let dinleSon = 0;
  socket.on('dinleGet', (ch, cb = () => {}) => { if (typeof cb === 'function') cb(myVoice === ch ? dinleOut(ch) : null); });
  socket.on('dinleEkle', async ({ ch, q, from } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const e = dinleHata(ch); if (e) return cb({ error: e });
    if (from) { const fv = !ch.startsWith('call:') && findChannel(ch), ft = findChannel(from); // /çal sadece seste olunan sunucunun (ya da aramanın DM'inin) sohbetinden
      if (ch.startsWith('call:') ? from !== ch.slice(5) : !fv || !ft || ft.s.id !== fv.s.id) return cb({ error: `/çal'ı seste olduğun ${fv ? `sunucunun (${fv.s.name})` : 'aramanın'} sohbetinde kullan` }); }
    if (Date.now() - dinleSon < 2000) return cb({ error: 'Biraz yavaş kanka' }); dinleSon = Date.now();
    let m = /(?:youtu\.be\/|v=|shorts\/|embed\/|music\.youtube\.com\/watch\?v=)([\w-]{11})/.exec(String(q || '')) || /^([\w-]{11})$/.exec(String(q || '').trim());
    if (!m && /^https?:\/\//i.test(String(q || '').trim())) return cb({ error: 'YouTube linki yapıştır (YouTube ya da YouTube Music)' });
    if (!m) { // isimle: ilk sonuç
      const w = limited('ytara|' + me, 40, 864e5); if (w) return cb({ error: 'Bugün çok arama yaptın. YouTube linki yapıştırarak ekleyebilirsin.' });
      const a = await ytAra(q); if (a.error) return cb({ error: a.error }); m = [null, a.sonuc[0].vid]; m.ad = a.sonuc[0]; }
    { const d = dinle.get(ch); if (d && d.q.length >= DINLE_SIRA) return cb({ error: `Sıra dolu (en fazla ${DINLE_SIRA} şarkı)` });
      const kisi = dinleAyar(ch).kisi || DINLE_KISI; if (d && d.q.filter(x => x.by === me).length >= kisi) return cb({ error: `Sırada en fazla ${kisi} şarkın olabilir` }); }
    const info = await ytBilgi(m[1]);
    if (info?.gomulemez) return cb({ error: 'Bu videonun sahibi başka uygulamalarda oynatılmasını kapatmış. Başka bir video dene.' });
    if (info?.yok) return cb({ error: 'Video bulunamadı (silinmiş ya da gizli olabilir)' });
    if (dinleHata(ch)) return cb({ error: dinleHata(ch) });
    const ad = m.ad || [...ytAraOnb.values()].flatMap(o => o.r).find(x => x.vid === m[1]);
    const d = dinleDurum(ch), it = { id: id(), vid: m[1], t: info?.t || ad?.t || 'YouTube videosu', kanal: info?.kanal || ad?.kanal || '', by: me };
    d.q.push(it); if (!d.cur) dinleSonraki(ch); else dinleYay(ch);
    const sira = d.cur?.id === it.id ? 0 : d.q.indexOf(it) + 1;
    if (from) dinleDuyur(me, from, ch, it, sira);
    cb({ ok: true, t: it.t, sira });
  });
  // Panelde isimle arama: 5 sonuç, kişi seçer
  socket.on('dinleAra', async ({ ch, q } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const e = dinleHata(ch); if (e) return cb({ error: e });
    if (limited('ytaraS|' + me, 6, 30e3)) return cb({ error: 'Biraz yavaş kanka' });
    if (limited('ytara|' + me, 40, 864e5)) return cb({ error: 'Bugün çok arama yaptın. YouTube linki yapıştırarak ekleyebilirsin.' });
    cb(await ytAra(q));
  });
  // Oynatıcım çalıyor mu (durumda "birlikte dinliyor" için); paneli kapatan ya da durduran dinlemiyor sayılır
  socket.on('dinleDinliyor', ({ ch, on } = {}) => {
    if (!me) return; const was = dinleAkt.get(me);
    if (on && ch && myVoice === ch && dinle.get(ch)?.cur) dinleAkt.set(me, ch); else dinleAkt.delete(me);
    if (was !== dinleAkt.get(me)) { const u = db.users[me], m = dinleMuzik(me); dinleAktSig.set(me, m ? m.title + '|' + m.start + '|' + (m.dur || 0) : ''); if (u) pushActivity(u); pushDinleState(); }
  });
  // Videonun süresi oynatıcıdan gelir (sunucu YouTube'a sormaz); bitince sıradaki şarkıya geçmek için
  socket.on('dinleSure', ({ ch, vid, dur } = {}) => {
    const d = dinle.get(ch); if (!d?.cur || myVoice !== ch || d.cur.vid !== vid) return;
    dur = +dur; if (!(dur >= 3 && dur <= 4 * 3600)) return;
    if (dur > (d.cur.dur || 0) + 1) { d.cur.dur = Math.round(dur); dinleZaman(ch); dinleAktGuncelle(ch); }
  });
  socket.on('dinleAtla', ({ ch } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const d = dinle.get(ch); if (!d?.cur || myVoice !== ch) return cb({ error: 'Çalan şarkı yok' });
    if (d.cur.by === me || dinleYetkili(ch)) { dinleSonraki(ch); return cb({ ok: true, atlandi: true }); }
    if (!dinleAyar(ch).oylama) return cb({ error: 'Bu sunucuda atlama oyu kapalı. Şarkıyı ekleyen ya da müziği yönetenler atlayabilir.' });
    d.oy.has(me) ? d.oy.delete(me) : d.oy.add(me);
    if (d.oy.size >= dinleGerek(ch)) { dinleSonraki(ch); return cb({ ok: true, atlandi: true }); }
    dinleYay(ch); cb({ ok: true, oy: d.oy.size, gerek: dinleGerek(ch), verdin: d.oy.has(me) });
  });
  socket.on('dinleDurdur', ({ ch } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const d = dinle.get(ch); if (!d?.cur || myVoice !== ch) return cb({ error: 'Çalan şarkı yok' });
    if (d.cur.by !== me && !dinleYetkili(ch)) return cb({ error: 'Şarkıyı sadece ekleyen ya da odayı yönetenler durdurabilir. Kendin için sesini kısabilirsin.' });
    const c = d.cur;
    if (c.paused) { c.start = Date.now() - c.pos * 1000; c.paused = false; } else { c.pos = Math.max(0, (Date.now() - c.start) / 1000); c.paused = true; }
    dinleZaman(ch); dinleYay(ch); cb({ ok: true, durdu: c.paused });
  });
  socket.on('dinleSil', ({ ch, id: qid } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const d = dinle.get(ch); if (!d || myVoice !== ch) return cb({ error: 'Sıra yok' });
    const it = d.q.find(x => x.id === qid); if (!it) return cb({ error: 'Şarkı sırada değil' });
    if (it.by !== me && !dinleYetkili(ch)) return cb({ error: 'Sadece kendi eklediğin şarkıyı çıkarabilirsin' });
    d.q = d.q.filter(x => x !== it); dinleYay(ch); cb({ ok: true });
  });
  // Spotify Jam: Kanka bir şey çalmaz, sadece Jam bağlantısını odadakilere gösterir
  socket.on('dinleJam', ({ ch, url } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const e = dinleHata(ch); if (e) return cb({ error: e });
    const d = dinleDurum(ch);
    if (!url) { if (d.jam && d.jam.by !== me && !dinleYetkili(ch)) return cb({ error: 'Jam bağlantısını sadece paylaşan kaldırabilir' }); d.jam = null; if (!d.cur && !d.q.length) dinleBos(ch); else dinleYay(ch); return cb({ ok: true }); }
    url = String(url).trim().slice(0, 300);
    if (!/^https:\/\/(spotify\.link\/[\w-]{4,40}|open\.spotify\.com\/(socialsession|jam)\/[\w-]{6,80})(\?[\w=&%.-]*)?$/.test(url)) return cb({ error: 'Spotify Jam bağlantısı değil. Spotify\'da Jam başlat › Davet et › Bağlantıyı kopyala.' });
    d.jam = { url, by: me }; dinleYay(ch); cb({ ok: true });
  });

  // ----- Bağlantılar (Last.fm üzerinden Spotify vb.) -----
  const connOut = u => ({ ok: true, hazir: !!lfmKey(), lastfm: u.conn?.lastfm ? { user: u.conn.lastfm.user, show: u.conn.lastfm.show !== false } : null });
  socket.on('connGet', (_, cb = () => {}) => { if (typeof cb !== 'function') return; const u = me && db.users[me]; cb(u ? connOut(u) : { error: 'Giriş yap' }); });
  let connAt = 0;
  // Gizlilik ayarları (Ayarlar › Gizlilik ve güvenlik)
  socket.on('privCfgGet', (_, cb = () => {}) => { const u = me && db.users[me]; if (typeof cb === 'function' && u && !u.bot) cb({ cfg: privCfgOf(u), minor: isMinor(u), kabul: (u.dmKabul || []).length }); });
  socket.on('privCfgSet', (p = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = me && db.users[me]; if (!u || u.bot || !p || typeof p !== 'object') return cb({ error: 'Giriş yap' });
    if (limited('priv|' + me, 40, 10e3)) return cb({ error: 'Biraz yavaş kanka' });
    const c = privCfgOf(u);
    if (['herkes', 'ortak', 'arkadas'].includes(p.dm)) c.dm = p.dm;
    for (const k of ['istek', 'bulanik', 'frHerkes', 'frArk', 'frOrtak', 'youtube']) if (typeof p[k] === 'boolean') c[k] = p[k];
    if (['herkes', 'arkadas'].includes(p.grup)) c.grup = p.grup;
    if (['herkes', 'arkadas'].includes(p.arama)) c.arama = p.arama;
    const d = {}; for (const k of Object.keys(PRIV_DEF)) if (c[k] !== PRIV_DEF[k]) d[k] = c[k];
    if (Object.keys(d).length) u.privCfg = d; else delete u.privCfg;
    save(); io.to('user:' + me).emit('dms', dmsFor(me)); // "istek kutusu" açılıp kapanınca liste değişir
    cb({ cfg: privCfgOf(u), minor: isMinor(u), kabul: (u.dmKabul || []).length });
  });
  // Mesaj istekleri: kabul et, sil (görmezden gel), engelle, hepsini sil
  socket.on('dmReqAct', ({ chId, act } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = me && db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (act === 'hepsiniSil') {
      const now = Date.now(); u.dmSil ||= {};
      for (const d of dmsFor(me)) if (d.req) u.dmSil[d.id] = now;
      save(); io.to('user:' + me).emit('dms', dmsFor(me)); return cb({ ok: true });
    }
    if (typeof chId !== 'string' || !dmReqFor(me, chId)) return cb({ error: 'İstek bulunamadı' });
    const o = dmPeers(chId).find(n => n !== me);
    if (act === 'kabul') {
      u.dmKabul = [...new Set([...(u.dmKabul || []), o])].slice(-3000);
      if (u.dmSil?.[chId]) delete u.dmSil[chId];
      save(); pushDms([me, o]); io.to('user:' + o).emit('toast', `${me} mesaj isteğini kabul etti`); return cb({ ok: true });
    }
    if (act === 'sil' || act === 'engelle') {
      (u.dmSil ||= {})[chId] = Date.now();
      const ks = Object.keys(u.dmSil); if (ks.length > 500) for (const k of ks.slice(0, ks.length - 500)) delete u.dmSil[k];
      if (act === 'engelle') { const a = U(me), b = U(o); if (b) { if (!a.blocked.includes(o)) a.blocked.push(o); pull(a.friends, o); pull(b.friends, me); pull(a.reqIn, o); pull(a.reqOut, o); pull(b.reqIn, me); pull(b.reqOut, me); pushSocial(me, o); pushUsers(); } }
      save(); io.to('user:' + me).emit('dms', dmsFor(me)); return cb({ ok: true });
    }
    cb({ error: 'Bilinmeyen işlem' });
  });
  // Etkinlik gizliliği: { on, game, music, detail, time, kim: 'herkes'|'arkadas', gizli: [oyun adları] }
  const actOut = u => ({ cfg: actCfgOf(u), son: (u.gamesSeen || []).slice(0, 20) });
  socket.on('actCfgGet', (_, cb = () => {}) => { const u = me && db.users[me]; if (typeof cb === 'function' && u && !u.bot) cb(actOut(u)); });
  socket.on('actCfgSet', (p = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = me && db.users[me]; if (!u || u.bot || !p || typeof p !== 'object') return cb({ error: 'Giriş yap' });
    if (limited('act|' + me, 40, 10e3)) return cb({ error: 'Biraz yavaş kanka' });
    const c = actCfgOf(u), wasFr = actFriendsOnly(u);
    for (const k of ['on', 'game', 'music', 'dinle', 'detail', 'time']) if (typeof p[k] === 'boolean') c[k] = p[k];
    if (['herkes', 'arkadas'].includes(p.kim)) c.kim = p.kim;
    if (Array.isArray(p.gizli)) c.gizli = [...new Set(p.gizli.filter(x => typeof x === 'string').map(x => clean(x, 60)).filter(Boolean))].slice(0, 50);
    const d = {}; for (const k of Object.keys(ACT_DEF)) if (JSON.stringify(c[k]) !== JSON.stringify(ACT_DEF[k])) d[k] = c[k];
    if (Object.keys(d).length) u.actCfg = d; else delete u.actCfg;
    save();
    if (actFriendsOnly(u) && !wasFr) io.emit('activity', { name: u.name, activities: null }); // artık sadece arkadaşlar: diğerlerinde kalan kart silinsin
    pushActivity(u); pushUsers(true);
    cb(actOut(u));
  });
  socket.on('connSet', async ({ svc, user, show } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const u = me && db.users[me]; if (!u || u.bot) return cb({ error: 'Giriş yap' });
    if (svc !== 'lastfm') return cb({ error: 'Bilinmeyen bağlantı' });
    if (user === null) { if (u.conn?.lastfm) delete u.conn.lastfm; lfmNow.delete(u.name); save(); pushActivity(u); return cb(connOut(u)); }
    if (user === undefined) { if (!u.conn?.lastfm) return cb({ error: 'Last.fm bağlı değil' }); u.conn.lastfm.show = !!show; save(); pushActivity(u); return cb(connOut(u)); }
    if (!lfmKey()) return cb({ error: 'Bağlantılar henüz açılmadı, biraz sonra dene' });
    if (Date.now() - connAt < 1500) return cb({ error: 'Biraz yavaş kanka, birkaç saniye bekle' }); connAt = Date.now();
    const ad = clean(user, 40).replace(/^@/, '').replace(/^https?:\/\/(www\.)?last\.fm\/user\//i, '').replace(/\/.*$/, '');
    if (!/^[A-Za-z0-9_.-]{2,30}$/.test(ad)) return cb({ error: 'Last.fm kullanıcı adını yaz (ör. kankadinler)' });
    try {
      const j = await lfmGet({ method: 'user.getinfo', user: ad });
      if (!db.users[me]) return cb({ error: 'Giriş yap' });
      u.conn ||= {}; u.conn.lastfm = { user: clean(j.user?.name, 40) || ad, show: true, at: Date.now() };
      save(); lfmTry.delete(u.name); lfmPoll(u).catch(() => {});
      cb(connOut(u));
    } catch (e) { cb({ error: e.code === 6 ? 'Bu kullanıcı adıyla bir Last.fm hesabı yok' : 'Last.fm şu an cevap vermiyor, biraz sonra dene' }); }
  });

  // ----- Profil -----
  socket.on('updateProfile', ({ avatar, status, bio, banner, color, birthday, music, displayName, pronouns, theme, bannerImg, frame, effect, nameBanner, nameStyle, socials, intro, msgFont } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return;
    if (avatar === null) u.avatar = null;
    else if (avatar !== undefined) { if (!AVATAR_OK(avatar)) return cb({ error: 'Geçersiz resim' }); u.avatar = avatar; }
    if (status !== undefined) { const ns = clean(status, 60); if (ns !== u.status) u.statusUntil = null; u.status = ns; }
    if (bio !== undefined) u.bio = clean(bio, 190);
    if (banner !== undefined) u.banner = /^#[0-9a-f]{6}$/i.test(banner) ? banner : null;
    if (color !== undefined && /^#[0-9a-f]{6}$/i.test(color)) u.color = color;
    if (birthday !== undefined) u.birthday = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(birthday) ? birthday : null;
    if (music !== undefined) u.music = /^https?:\/\/\S{4,300}$/.test(music) ? music : null;
    if (displayName !== undefined) u.displayName = clean(displayName, 32).replace(/[\u200B-\u200F\u202A-\u202E]/g, '');
    if (pronouns !== undefined) u.pronouns = clean(pronouns, 20);
    const sparky = sparkOn(u) || staffRank(u.name) === 'owner';
    if (theme !== undefined) { const t = Array.isArray(theme) && theme.length === 2 && theme.every(c => HEX.test(c)) ? theme : null; if (t && !sparky && JSON.stringify(t) !== JSON.stringify(u.theme)) return cb({ error: 'Profil renk teması Kanka Spark ile açılır' }); u.theme = t; }
    // kalıcı mesaj yazı tipi: bütün mesajların bu yazı tipiyle görünür (Spark'a özel; Spark bitince kendiliğinden normale döner, tercih saklanır)
    if (msgFont !== undefined) { if (msgFont && msgFont !== 'none' && !MSG_FONTS.includes(msgFont)) return cb({ error: 'Geçersiz yazı tipi' }); if (msgFont && msgFont !== 'none' && !sparky) return cb({ error: 'Mesaj yazı tipi Kanka Spark\'a özel' }); u.msgFont = msgFont && msgFont !== 'none' ? msgFont : null; }
    if (intro !== undefined) { if (intro && intro !== 'none' && !INTROS.includes(intro)) return cb({ error: 'Geçersiz açılış efekti' }); if (intro && intro !== 'none' && !sparky) return cb({ error: 'Profil açılış efekti Kanka Spark ile açılır' }); u.intro = intro && intro !== 'none' ? intro : null; }
    if (bannerImg !== undefined) u.bannerImg = bannerImg && UPLOAD_RE.test(bannerImg) ? bannerImg : null;
    if (frame !== undefined) { if (frame && !frameOk(u, frame)) return cb({ error: 'Bu çerçeve henüz açılmadı' }); u.frame = frame && frame !== 'none' ? frame : null; }
    if (effect !== undefined) { if (effect && !effectOk(u, effect)) return cb({ error: PEFFECTS_OWNER.includes(effect) ? 'Bu 3D profil efekti sadece Kurucu rütbesine özeldir' : 'Geçersiz profil efekti' }); u.effect = effect && effect !== 'none' ? effect : null; }
    if (nameBanner !== undefined) { if (nameBanner && !nameBannerOk(u, nameBanner)) return cb({ error: 'Geçersiz isim afişi' }); u.nameBanner = nameBanner && nameBanner !== 'none' ? nameBanner : null; }
    if (nameStyle !== undefined) { if (nameStyle && staffRank(u.name) !== 'owner') return cb({ error: 'Görünen ad stili sadece Kurucu rütbesine özeldir' }); u.nameStyle = staffRank(u.name) === 'owner' ? cleanNameStyle(nameStyle) : null; }
    if (socials !== undefined) { const o = {}; for (const k of SOCIALS) { const v = clean(socials?.[k], 60).replace(/^https?:\/\/\S+\//, '').replace(/^@/, ''); if (v && /^[\w.\-]{1,40}$/.test(v)) o[k] = v; } u.socials = o; }
    if (u.bio || u.status) onbFlag(me, 'profile');
    save(); pushUsers(true); cb({ ok: true });
  });
  // Kendi rozet ilerlemen (kazanılmamışlar için)
  socket.on('matchShare', (p, cb = () => {}) => {
    const u = db.users[me]; if (!u) return;
    if (p && typeof p === 'object') {
      const to = p.to === 'voice' || p.to === 'profile' ? p.to : (findChannel(p.to)?.c?.type === 'text' ? p.to : 'voice');
      u.matchShare = { on: p.on !== false, to }; save();
    }
    const chans = serversFor(me).filter(sv => !sv.public).flatMap(sv => sv.channels.filter(c => c.type === 'text' && !c.news && chPerm(sv, c, me, 'send')).map(c => ({ id: c.id, name: c.name, server: sv.name })));
    cb({ on: u.matchShare?.on !== false, to: u.matchShare?.to || 'profile', chans, last: (u.matches || []).slice(0, 5) });
  });
  socket.on('badgeProgress', (cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({});
    const m = u.msgs || u.xp || 0;
    cb({ sohbet: [Math.min(m, 100), 100], efsane: [Math.min(m, 1000), 1000], xox: [Math.min(u.xoxWins || 0, 3), 3], seri7: [Math.min(u.streak?.best || 0, 7), 7],
      sosyal: [Math.min((u.friends || []).length, 5), 5], gece: [u.night ? 1 : 0, 1], kurucu: [db.servers.some(s => s.owner === me && !s.public) ? 1 : 0, 1], caylak: [u.onb?.rewarded ? 1 : 0, 1], erken: [badgesOf(u).includes('erken') ? 1 : 0, 1] });
  });
  // Rozet paneli: kaç kişide var, kimlerde var (önce arkadaşlar), ne zaman kazanıldı
  socket.on('badgeStats', ({ badge, owner } = {}, cb = () => {}) => {
    if (!me || !BADGES[badge]) return cb({ error: 'Geçersiz' });
    const now = Date.now();
    if (!badgeStatsCache || now - badgeStatsCache.t > 60e3) {
      const holders = {}, users = Object.values(db.users).filter(x => x.name !== 'Claude' && x.name !== BOT_NAME && !x.bot);
      for (const x of users) for (const k of shownBadges(x)) (holders[k] ||= []).push(x.name);
      badgeStatsCache = { t: now, holders, total: users.length };
    }
    const list = (badgeStatsCache.holders[badge] || []).filter(n => db.users[n]), fr = new Set(db.users[me]?.friends || []); // önbellek 1 dk: bu arada silinen/adı değişen hesaplar listede kalmasın
    const sample = [...list.filter(n => fr.has(n) && n !== owner), ...list.filter(n => !fr.has(n) && n !== owner && n !== me).sort((a, b) => (db.users[b].lastSeen || 0) - (db.users[a].lastSeen || 0))].slice(0, 3);
    const o = db.users[owner]; let earned = null;
    if (o) earned = o.awards?.[badge]?.time || (badge === 'dev' ? db.devApps?.[owner]?.decidedAt : null) || (['beta', 'erken'].includes(badge) ? o.createdAt : null) || o.badgeAt?.[badge] || null;
    const by = o?.awards?.[badge]?.by || (badge === 'dev' ? db.devApps?.[owner]?.by : null) || null;
    cb({ count: list.length, total: badgeStatsCache.total, sample, earned, by, betaGiven: badge === 'beta' ? Math.min(300, badgeStatsCache.total) : undefined });
  });
  socket.on('privProfiles', (names, cb = () => {}) => {
    if (typeof cb !== 'function' || !me || !Array.isArray(names)) return; const out = {};
    for (const n of names.slice(0, 300)) { const u = db.users[n]; if (u && (isMinor(u) || actFriendsOnly(u)) && (n === me || areFriends(me, n))) out[n] = isMinor(u) ? privOf(u) : { activities: activitiesOf(u) }; }
    cb(out);
  });
  socket.on('mutuals', (n, cb = () => {}) => {
    if (typeof cb !== 'function' || typeof n !== 'string') return; const o = db.users[n]; if (!me || !o) return cb({ servers: [], friends: [] });
    const servers = rawServers().filter(s => s && (s.public || (isMember(s, me) && isMember(s, n)))).map(s => srvWrap(s, s)).sort((a, b) => (b.id === 's1') - (a.id === 's1')).map(s => ({ id: s.id, name: s.name, icon: s.icon, iconImg: s.iconImg || null, joined: s.joinedAt?.[n] || null }));
    const hide = isMinor(o) && n !== me && !areFriends(me, n); // 18 altı: arkadaş listesi ve eşleşmeler sadece arkadaşlara
    const mine = new Set(db.users[me].friends || []), friends = n === me || hide ? [] : (o.friends || []).filter(x => mine.has(x));
    cb({ matches: hide ? [] : (o.matches || []).slice(0, 8), servers: n === me ? [] : servers, friends, joined: Object.fromEntries(rawServers().filter(s => s && unwrap(s.joinedAt)?.[n] && isMember(s, n)).map(s => [s.id, s.joinedAt[n]])) });
  });
  // Eski hesaplar için bir kereye mahsus doğum tarihi
  socket.on('veliOnay', (_ = {}, cb = () => {}) => { const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' }); if (isMinor(u) && !u.guardian) { u.guardian = { at: Date.now(), v: 1, where: 'sonradan' }; save(); } cb({ ok: true }); });
  socket.on('setDob', (dob, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (u.ageLock) return cb({ error: `Kanka Chat'i kullanabilmek için en az ${MIN_AGE} yaşında olmalısın.`, locked: true });
    if (u.dob) return cb({ ok: true });
    if (limited('dob|' + me, 10, 3600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    const age = ageOf(dob); if (age === null) return cb({ error: 'Geçerli bir doğum tarihi seç.' });
    if (age < MIN_AGE) { u.ageLock = { at: Date.now() }; save(); secLog('yas-kilidi', me, `${MIN_AGE} yaş altı doğum tarihi girdi`); return cb({ error: `Kanka Chat'i kullanabilmek için en az ${MIN_AGE} yaşında olmalısın.`, locked: true }); } // tarih saklanmaz, sadece kilit
    u.dob = String(dob); if (!u.birthday) u.birthday = String(dob).slice(5); save();
    cb({ ok: true });
  });
  socket.on('changeName', ({ name, password } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('rename|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (hashPw(String(password ?? ''), u.salt) !== u.hash) return cb({ error: 'Şifre yanlış', field: 'password' });
    name = clean(name, 20);
    if (!NAME_RE.test(name)) return cb({ error: 'Kullanıcı adı 2-20 karakter olmalı; harf, rakam, _ . - kullanabilirsin.', field: 'name' });
    if (name === me) return cb({ error: 'Bu zaten senin adın', field: 'name' });
    const back = (u.oldNames || []).some(o => o.n === name); // kendi eski adına dönüş serbest
    if (name.toLowerCase() !== me.toLowerCase() && nameTaken(name, me) && !back) return cb({ error: 'Bu kullanıcı adı alınmış', field: 'name' });
    const wait = (u.renamedAt || 0) + NAME_COOLDOWN - Date.now();
    if (wait > 0 && !siteAdmin(me)) return cb({ error: `Adını haftada bir değiştirebilirsin. ${Math.ceil(wait / 864e5)} gün sonra tekrar dene.` });
    if (!renameUser(me, name)) return cb({ error: 'Değiştirilemedi' });
    secLog('ad-degisti', me, `${me} → ${name}`);
    cb({ ok: true, name });
  });
  socket.on('nameFree', (name, cb = () => {}) => { name = clean(name, 20); if (!me || limited('namefree|' + me, 60, 60e3)) return cb({}); cb({ ok: NAME_RE.test(name), free: NAME_RE.test(name) && (name.toLowerCase() === me.toLowerCase() || !nameTaken(name, me) || (db.users[me].oldNames || []).some(o => o.n === name)) }); });
  socket.on('changePassword', ({ old, next } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return;
    if (limited('pw|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
    if (hashPw(String(old ?? ''), u.salt) !== u.hash) return cb({ error: 'Mevcut şifre yanlış' });
    { const w = pwWeak(next, me); if (w) return cb({ error: w }); }
    if (String(next) === String(old)) return cb({ error: 'Yeni şifre eskisiyle aynı olamaz' });
    u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(String(next), u.salt);
    sessDelUser(me); for (const s2 of io.sockets.adapter.rooms.get('user:' + me) || []) if (s2 !== socket.id) io.sockets.sockets.get(s2)?.disconnect(true); // şifre değişince diğer cihazlardaki oturumlar kapansın
    save(); cb({ ok: true, token: sessNew(me, { id: socket.data.sid || crypto.randomBytes(6).toString('hex'), at: Date.now(), seen: Date.now(), ua: myUa.t, k: myUa.k, ip: maskIp(ip) }) });
  });

  // ----- Sunucu yönetimi -----
  const adminServer = (serverId, needAdmin) => {
    const s = srvById(serverId);
    if (!me || !s) return null;
    return (needAdmin ? isAdmin(s, me) : isMod(s, me)) ? s : null;
  };
  // Rol verilebilecek hedefler: üyeler ve sunucuya eklenmiş bot
  const roleTarget = (s, name) => membersOf(s).includes(name) || (name === BOT_NAME && !!s.bot?.added);
  // Kendi rozetlerin: kazandıkların ve gizlediklerin; görünürlüğü değiştir
  socket.on('myBadges', (_ = {}, cb = () => {}) => { const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' }); cb({ all: badgesOf(u), hidden: u.hideBadges || [], awards: AWARDS, staff: !!staffRank(me) }); });
  socket.on('hideBadges', ({ hidden } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u || !Array.isArray(hidden)) return cb({ error: 'Geçersiz' });
    const mine = new Set(badgesOf(u)); u.hideBadges = [...new Set(hidden.filter(k => typeof k === 'string' && k in BADGES && mine.has(k)))];
    if (!u.hideBadges.length) delete u.hideBadges;
    save(); pushUsers(); cb({ ok: true });
  });
  // ---- Bot geliştirici beta başvuruları (özel: sadece başvuran ve Kanka ekibi görür) ----
  const devApp = n => (db.devApps ||= {})[n];
  socket.on('devApp', (_ = {}, cb = () => {}) => { if (!me) return cb({ error: 'Giriş yap' }); const a = devApp(me); cb({ app: a ? { ...a, note: undefined } : null, open: db.devBetaOpen !== false }); });
  socket.on('devApply', (f = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    if (db.devBetaOpen === false) return cb({ error: 'Başvurular şu an kapalı' });
    if (limited('dev|' + me, 3, 3600e3)) return cb({ error: 'Biraz bekleyip tekrar dene' });
    if (isMinor(db.users[me]) && f.veli !== true) return cb({ error: '18 yaşından küçüksen velinin bilgisi ve izniyle başvurduğunu onaylamalısın' });
    const cur = devApp(me); if (cur && cur.status !== 'rejected') return cb({ error: cur.status === 'accepted' ? 'Başvurun zaten kabul edildi' : 'Başvurun zaten değerlendiriliyor' });
    const t = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const LANGS = ['JavaScript', 'TypeScript', 'Python', 'Java', 'C#', 'Go', 'Rust', 'PHP', 'Diğer'];
    const app = { langs: (Array.isArray(f.langs) ? f.langs : []).filter(x => LANGS.includes(x)).slice(0, 5), exp: ['yok', 'az', 'cok'].includes(f.exp) ? f.exp : 'yok',
      link: t(f.link, 200), idea: t(f.idea, 600), hours: ['1-3', '4-8', '8+'].includes(f.hours) ? f.hours : '1-3', contact: t(f.contact, 120), at: Date.now(), status: 'pending', ...(isMinor(db.users[me]) ? { veliAt: Date.now() } : {}) };
    if (!app.langs.length) return cb({ error: 'En az bir dil seç' });
    if (app.idea.length < 20) return cb({ error: 'Bot fikrini biraz daha anlat (en az 20 karakter)' });
    if (app.link && !/^https?:\/\/\S+$/i.test(app.link)) return cb({ error: 'Bağlantı http:// ya da https:// ile başlamalı' });
    db.devApps[me] = app; save();
    for (const n of Object.keys(db.users)) if (staffRank(n)) io.to('user:' + n).emit('toast', `🤖 Yeni bot geliştirici başvurusu: ${me}`);
    cb({ ok: true });
  });
  socket.on('devAppWithdraw', (_ = {}, cb = () => {}) => { const a = me && devApp(me); if (!a || a.status !== 'pending') return cb({ error: 'Geri çekilecek başvuru yok' }); delete db.devApps[me]; save(); cb({ ok: true }); });
  socket.on('adminDevApps', (_ = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' });
    const list = Object.entries(db.devApps || {}).map(([n, a]) => ({ name: n, ...a, level: level(db.users[n]?.xp || 0), joined: db.users[n]?.createdAt, earned: !!db.users[n]?.devEarned, stats: db.users[n]?.devStats || {}, seen: db.users[n]?.seen || null, inCh: (db.messages[db.devChId] || []).filter(m => m.author === n).length })).sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || b.at - a.at);
    cb({ list, open: db.devBetaOpen !== false, goal: DEV_GOAL });
  });
  socket.on('adminDevDecide', ({ name, status, note } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' });
    const a = devApp(name); if (!a || !['accepted', 'rejected', 'pending'].includes(status)) return cb({ error: 'Geçersiz' });
    a.status = status; a.by = me; a.decidedAt = Date.now(); a.note = String(note || '').slice(0, 300);
    const u = db.users[name]; if (u) { u.devBeta = status === 'accepted' || undefined; if (!u.devBeta) delete u.devBeta; }
    save(); pushUsers(); devPerks();
    const nt = a.note ? `\n\nekipten not: ${a.note}` : '';
    if (status === 'accepted') botDm(name, { title: '🎉 bot geliştirici başvurun kabul edildi!', tone: 'good',
      text: `hoş geldin! artık kanka'nın bot geliştirici adaylarındansın. kanka hq'da sana özel #bot-gelistirici odası açıldı, duyurular ve sorular orada.${nt}`,
      fields: [['1. adım', 'kanka hq › #bot-gelistirici odasına uğra, kendini tanıt'], ['2. adım', 'bot sistemi açılınca ayarlar › bot geliştirici\'den botunu oluştur'], ['3. adım', 'botunu senin olmayan 3 sunucuya ekletip 50 komut kullanılsın'], ['ödül', '🛠️ bot geliştirici rozeti otomatik gelir']] });
    if (status === 'rejected') botDm(name, { title: 'bot geliştirici başvurun', tone: 'info', text: `başvurun için teşekkürler! bu sefer olmadı ama kapı kapalı değil. birkaç hafta sonra fikrini biraz daha detaylandırıp tekrar başvurabilirsin.${nt}` });
    console.log(`[dev] ${me} -> ${name}: ${status}`); cb({ ok: true });
  });
  socket.on('adminDevBadge', ({ name, on } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' }); const u = db.users[name]; if (!u) return cb({ error: 'Kullanıcı yok' });
    if (on) devAward(name, me); else { delete u.devEarned; if (u.badgeAt) delete u.badgeAt.dev; save(); pushUsers(); devPerks(); }
    staffLog(me, on ? 'Bot geliştirici rozeti verdi' : 'Bot geliştirici rozetini aldı', name); cb({ ok: true });
  });
  // ---------- Uçtan uca şifreleme ----------
  socket.on('e2eMine', (_ = {}, cb = () => {}) => { if (!me) return cb({}); const u = db.users[me]; cb({ key: u.e2e || null, old: (u.e2eOld || []).map(k => k.kid), on: db.e2eOff !== true }); });
  socket.on('e2eSetup', ({ pub, wrapped } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' }); if (limited('e2es|' + me, 10, 3600e3)) return cb({ error: 'Biraz bekle' });
    if (!b64ok(pub, 120) || Buffer.from(pub, 'base64').length !== 65) return cb({ error: 'Geçersiz anahtar' });
    const w = wrapped && b64ok(wrapped.s, 40) && b64ok(wrapped.iv, 24) && b64ok(wrapped.ct, 400) ? { s: wrapped.s, iv: wrapped.iv, ct: wrapped.ct, it: Math.min(Math.max(+wrapped.it || 310000, 100000), 2000000) } : null;
    const u = db.users[me], kid = e2eKid(pub);
    if (u.e2e?.kid === kid) { if (w) u.e2e.wrapped = w; save(); return cb({ ok: true, kid }); } // aynı anahtar: sadece yedeği güncelle
    if (u.e2e) { (u.e2eOld ||= []).push({ kid: u.e2e.kid, pub: u.e2e.pub, at: u.e2e.at }); if (u.e2eOld.length > 20) u.e2eOld.shift(); }
    u.e2e = { kid, pub, wrapped: w, at: Date.now() }; save();
    e2eNudge(me); cb({ ok: true, kid });
  });
  socket.on('e2eWrap', ({ wrapped } = {}, cb = () => {}) => { // şifre değişince gizli anahtarın yedeğini yeni şifreyle kilitle
    if (!me || !db.users[me].e2e) return cb({ error: 'Anahtar yok' });
    if (!(wrapped && b64ok(wrapped.s, 40) && b64ok(wrapped.iv, 24) && b64ok(wrapped.ct, 400))) return cb({ error: 'Geçersiz' });
    db.users[me].e2e.wrapped = { s: wrapped.s, iv: wrapped.iv, ct: wrapped.ct, it: Math.min(Math.max(+wrapped.it || 310000, 100000), 2000000) }; save(); cb({ ok: true });
  });
  socket.on('e2eConv', (chId, cb = () => {}) => { if (!me || typeof chId !== 'string' || !isPrivateChat(chId) || !canAccess(me, chId)) return cb({ error: 'Yok' }); cb(e2eConvView(chId)); });
  socket.on('e2eEpoch', ({ chId, ep } = {}, cb = () => {}) => {
    if (!me || typeof chId !== 'string' || !e2eChat(chId) || !canAccess(me, chId)) return cb({ error: 'Bu sohbet şifrelenemez' });
    if (limited('e2ee|' + me, 30, 3600e3)) return cb({ error: 'Biraz bekle' });
    const mem = chatMembers(chId), kids = mem.map(n => e2eCur(n)?.kid);
    if (kids.some(k => !k)) return cb({ error: 'Herkesin anahtarı yok', conv: e2eConvView(chId) });
    const c = (db.e2e ||= {})[chId] ||= { eps: [] }, last = c.eps.at(-1);
    if (last && mem.every(n => last.mem.includes(n)) && last.mem.every(n => mem.includes(n)) && last.wraps[e2eCur(me).kid] && Date.now() - last.at < 864e5 * 365) return cb({ error: 'exists', conv: e2eConvView(chId) }); // yarış: başkası zaten açtı
    if (!ep || typeof ep.id !== 'string' || !/^[a-z0-9]{6,20}$/.test(ep.id) || c.eps.some(x => x.id === ep.id) || !ep.wraps || typeof ep.wraps !== 'object') return cb({ error: 'Geçersiz' });
    const myKid = e2eCur(me).kid, wraps = {};
    for (const k of kids) { const w = ep.wraps[k]; if (!w || w.by !== myKid || !b64ok(w.iv, 24) || !b64ok(w.ct, 120)) return cb({ error: 'Eksik anahtar paylaşımı', conv: e2eConvView(chId) }); wraps[k] = { by: myKid, iv: w.iv, ct: w.ct }; }
    c.eps.push({ id: ep.id, at: Date.now(), by: me, mem: [...mem], wraps }); if (c.eps.length > 200) c.eps.shift();
    save(); for (const n of mem) io.to('user:' + n).emit('e2eConvUpd', chId); cb({ ok: true, conv: e2eConvView(chId) });
  });
  socket.on('e2ePlainMine', (chId, cb = () => {}) => { // şifrelenmeyi bekleyen kendi eski mesajların (sadece yazı/GIF)
    if (!me || typeof chId !== 'string' || !e2eChat(chId) || !canAccess(me, chId) || !db.e2e?.[chId]?.eps?.length) return cb({ items: [] });
    cb({ items: (db.messages[chId] || []).filter(m => m.author === me && !m.enc && (m.kind || 'text') === 'text' && !m.image && !m.files?.length && !m.audio && (m.text || m.gif)).slice(-500).map(m => ({ id: m.id, t: m.text || '', g: m.gif || null })) });
  });
  socket.on('e2eTodo', (_ = {}, cb = () => {}) => { if (!me) return cb({ items: [] }); cb({ items: e2eTodo(me) }); });
  socket.on('e2eShare', ({ items } = {}, cb = () => {}) => {
    if (!me || !Array.isArray(items)) return cb({ error: 'Geçersiz' });
    const myKids = new Set([e2eCur(me)?.kid, ...(db.users[me].e2eOld || []).map(k => k.kid)].filter(Boolean)); let n = 0; const touched = new Set();
    for (const it of items.slice(0, 400)) {
      const c = db.e2e?.[it?.chId]; if (!c || !chatMembers(it.chId).includes(me)) continue;
      const ep = c.eps.find(x => x.id === it.ep); if (!ep || ep.wraps[it.kid] || it.by !== e2eCur(me)?.kid || ![...myKids].some(k => ep.wraps[k])) continue;
      if (!chatMembers(it.chId).some(m => e2eCur(m)?.kid === it.kid) || !b64ok(it.iv, 24) || !b64ok(it.ct, 120)) continue;
      ep.wraps[it.kid] = { by: it.by, iv: it.iv, ct: it.ct }; n++; touched.add(it.chId);
    }
    if (n) { save(); for (const chId of touched) for (const m of chatMembers(chId)) io.to('user:' + m).emit('e2eConvUpd', chId); }
    cb({ ok: true, n });
  });
  socket.on('e2eMigrate', ({ chId, items } = {}, cb = () => {}) => { // kendi eski (şifresiz) mesajlarını şifreli hâliyle değiştir
    if (!me || typeof chId !== 'string' || !e2eChat(chId) || !canAccess(me, chId) || !Array.isArray(items)) return cb({ error: 'Geçersiz' });
    const c = db.e2e?.[chId], done = new Set(); let n = 0;
    for (const it of items.slice(0, 200)) { const m = findMsg(chId, it?.id); if (!m || m.author !== me || m.enc || m.kind !== 'text' || m.image || m.files?.length || m.audio) continue;
      if (!c?.eps.some(x => x.id === it.enc?.ep) || !b64ok(it.enc.iv, 24) || !b64ok(it.enc.ct, 60000) || !b64ok(it.fc, 64)) continue;
      m.enc = { ep: it.enc.ep, iv: it.enc.iv, ct: it.enc.ct }; m.fc = it.fc; delete m.text; delete m.gif; delete m.preview; n++; done.add(m.id); }
    if (n) { for (const x of (db.messages[chId] || [])) if (x.replyTo && done.has(x.replyTo.id)) { x.replyTo.text = ''; x.replyTo.enc = true; } // yanıt alıntılarında da açık metin kalmasın
      save(); io.to(chId).emit('e2eMigrated', { channelId: chId }); }
    cb({ ok: true, n });
  });
  // ---------- Bot API: Geliştirici Portalı, botu sunucuya ekleme, komut ve bileşen etkileşimleri ----------
  const myApp = (aid, cb) => { const a = db.apps?.[aid]; if (!a || (a.owner !== me && !siteAdmin(me))) { cb({ error: 'Uygulama bulunamadı' }); return null; } return a; };
  socket.on('appMine', (_ = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    const devS = db.devServer && srvById(db.devServer);
    cb({ ok: true, topluluk: devS ? { davet: devS.invite, id: devS.id, uye: devS.members.includes(me) } : null, izin: devOk(me), basvuru: db.devApps?.[me]?.status || null, max: APP_MAX, esik: REACH_MAX, apps: Object.values(db.apps || {}).filter(a => a.owner === me).map(a => appView(a, true)), devStats: db.users[me].devStats || { servers: 0, cmds: 0 }, hedef: DEV_GOAL, rozet: !!db.users[me].devEarned });
  });
  socket.on('appCreate', ({ name, desc } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    if (!devOk(me)) return cb({ error: 'Bot oluşturmak için bot geliştirici başvurunun kabul edilmiş olması gerekiyor' });
    if (limited('appc|' + me, 5, 3600e3)) return cb({ error: 'Biraz bekle' });
    const mine = Object.values(db.apps || {}).filter(a => a.owner === me);
    if (mine.length >= APP_MAX && !siteAdmin(me)) return cb({ error: `En fazla ${APP_MAX} uygulama oluşturabilirsin` });
    name = clean(name, 20);
    if (!NAME_RE.test(name)) return cb({ error: 'Bot adı 2-20 karakter olmalı; harf, rakam, _ . - kullanabilirsin', field: 'name' });
    if (nameTaken(name) || /kanka|claude|admin|yönetim|yonetim|destek|resmi|official/i.test(name)) return cb({ error: 'Bu ad kullanılamaz ya da alınmış', field: 'name' });
    const aid = id() + id(), token = crypto.randomBytes(30).toString('base64url');
    db.users[name] = { name, bot: { app: aid }, color: COLORS[crypto.randomInt(COLORS.length)], xp: 0, createdAt: Date.now(), avatar: pickPresetAv(), displayName: name, bio: clean(desc, 190) }; uidOf(db.users[name]);
    const a = (db.apps ||= {})[aid] = { id: aid, owner: me, bot: name, name, desc: clean(desc, 400), createdAt: Date.now(), tokenH: appTokH(token), tokenAt: Date.now(), secret: crypto.randomBytes(24).toString('hex'), cmds: [], dmOk: true, stats: {} };
    if (!mine.length) { // ilk botla birlikte bir deneme sunucusu: bot içinde hazır
      const s = { id: id(), name: `${name} deneme`, icon: '🤖', owner: me, members: [me], joinedAt: { [me]: Date.now() }, createdAt: Date.now(), setup: {}, roles: {}, customRoles: [], memberRoles: {}, bans: {}, timeouts: {}, invite: newInviteCode(), template: 'bos', botTest: aid,
        channels: [{ id: id(), name: 'genel', type: 'text', topic: 'Botunu burada dene: / yaz, komutların listede görünür' }, { id: id(), name: 'bot-kayitlari', type: 'text', topic: 'Botunun mesaj attığı ikinci bir oda' }] };
      db.servers.push(s); botJoin(a, s, BOT_PERMS, me); a.testServer = s.id;
    }
    save(); pushUsers(); pushServers([me]);
    cb({ ok: true, app: appView(a, true), token, sir: a.secret });
  });
  socket.on('appUpdate', async ({ id: aid, desc, displayName, avatar, privacy, dmOk, interUrl, listed } = {}, cb = () => {}) => {
    const a = myApp(aid, cb); if (!a) return; const u = db.users[a.bot];
    if (desc !== undefined) { a.desc = clean(desc, 400); u.bio = clean(desc, 190); }
    if (displayName !== undefined) u.displayName = clean(displayName, 32) || a.bot;
    if (avatar !== undefined && (avatar === null || UPLOAD_RE.test(avatar) || /^\/dosya\/[a-f0-9]{24}(\/[^?#\s]*)?$/.test(avatar) || PRESET_AV.includes(avatar))) u.avatar = avatar || PRESET_AV[0] || null;
    if (privacy !== undefined) a.privacy = /^https:\/\/\S{4,300}$/.test(privacy || '') ? privacy : '';
    if (dmOk !== undefined) a.dmOk = !!dmOk;
    if (listed !== undefined) a.listed = !!listed;
    if (interUrl !== undefined) {
      const url = String(interUrl || '').trim();
      if (!url) a.interUrl = '';
      else { if (!/^https:\/\/\S{4,300}$/.test(url) && !(process.env.BOT_HTTP_TEST === '1' && /^http:\/\/127\.0\.0\.1:\d+\/\S*$/.test(url))) return cb({ error: 'Etkileşim adresi https:// ile başlamalı' });
        const old = a.interUrl; a.interUrl = url; const r = await interHttp(a, { tur: 'PING' });
        if (!r || (r.tur ?? r.type) !== 'PONG') { a.interUrl = old || ''; return cb({ error: 'Adres doğrulanamadı: { "tur": "PING" } isteğine 3 saniye içinde { "tur": "PONG" } dönmeli (imzayı da kontrol etmelisin)' }); } }
    }
    save(); pushUsers(); cb({ ok: true, app: appView(a, true) });
  });
  // Geliştirici Portalı: botun kendi emojileri (sadece o bot kullanabilir; mesajda :ad: yazınca görünür)
  socket.on('appEmojiAdd', ({ id: aid, name, url } = {}, cb = () => {}) => {
    const a = myApp(aid, cb); if (!a) return;
    const ad = String(name || '').toLowerCase().trim();
    if (!/^[a-z0-9_]{2,24}$/.test(ad)) return cb({ error: 'Emoji adı 2-24 karakter olmalı: küçük harf, rakam ya da _' });
    if (!UPLOAD_RE.test(url || '')) return cb({ error: 'Geçersiz resim' });
    try { if (fs.statSync(path.join(UPLOADS, path.basename(url))).size > 512 * 1024) return cb({ error: 'Emoji en fazla 512 KB olabilir' }); } catch { return cb({ error: 'Resim bulunamadı' }); }
    a.emojis ||= {};
    if (!a.emojis[ad] && Object.keys(a.emojis).length >= APP_EMOJI_MAX) return cb({ error: `Bir bota en fazla ${APP_EMOJI_MAX} emoji eklenebilir` });
    if (limited('appemo|' + me, 40, 600e3)) return cb({ error: 'Çok hızlı, biraz bekle' });
    a.emojis[ad] = url; save(); cb({ ok: true, ad });
  });
  socket.on('appEmojiDel', ({ id: aid, name } = {}, cb = () => {}) => {
    const a = myApp(aid, cb); if (!a) return;
    if (!a.emojis?.[name]) return cb({ error: 'Böyle bir emoji yok' });
    delete a.emojis[name]; save(); cb({ ok: true });
  });
  socket.on('appToken', ({ id: aid, secret, password, code } = {}, cb = () => {}) => {
    const a = myApp(aid, cb); if (!a) return; if (limited('appt|' + me, 10, 3600e3)) return cb({ error: 'Biraz bekle' });
    { const u = db.users[me]; // token / sır yenilemek botun kontrolünü verir: şifre (ve açıksa 2FA) iste
      if (limited('pw|' + me, 5, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle.' });
      if (!u || hashPw(String(password ?? ''), u.salt) !== u.hash) return cb({ error: 'Şifre yanlış', needPw: true });
      if (u.tfa?.on) { if (!code) return cb({ needTfa: true }); if (!tfaPass(u, code)) return cb({ needTfa: true, error: 'Doğrulama kodu yanlış' }); } }
    if (secret) { a.secret = crypto.randomBytes(24).toString('hex'); save(); return cb({ ok: true, sir: a.secret }); }
    const token = crypto.randomBytes(30).toString('base64url'); a.tokenH = appTokH(token); a.tokenAt = Date.now(); appTokIx.at = 0; save();
    for (const c of botConnsOf(a.id)) c.ws.close(4004, 'Token yenilendi');
    cb({ ok: true, token });
  });
  socket.on('appDelete', ({ id: aid, confirm } = {}, cb = () => {}) => {
    const a = myApp(aid, cb); if (!a) return; if (confirm !== a.bot) return cb({ error: 'Onay için botun adını aynen yaz' });
    appRemove(a); cb({ ok: true });
  });
  socket.on('appVerifyReq', ({ id: aid, why, needContent, contentWhy } = {}, cb = () => {}) => {
    const a = myApp(aid, cb); if (!a) return; if (a.verified) return cb({ error: 'Bot zaten doğrulanmış' });
    if (a.verifyReq?.status === 'pending') return cb({ error: 'İsteğin zaten inceleniyor' });
    why = clean(why, 800); if (why.length < 30) return cb({ error: 'Botun ne yaptığını biraz daha anlat (en az 30 karakter)' });
    a.verifyReq = { at: Date.now(), why, needContent: !!needContent, contentWhy: clean(contentWhy, 500), status: 'pending', reach: reachOf(a) }; save();
    for (const n of Object.keys(db.users)) if (staffRank(n)) io.to('user:' + n).emit('toast', `🤖 Doğrulama isteği: ${a.bot}`);
    cb({ ok: true, app: appView(a, true) });
  });
  // Bot profili: açıklama, komutlar, kaç sunucuda/kişide, gizlilik bağlantısı (profil kartı bot için bunu gösterir)
  socket.on('botProfile', (name, cb = () => {}) => {
    if (!me || typeof name !== 'string') return cb({ error: 'Bulunamadı' });
    const a = appOf(name); if (!a) return cb({ error: 'Bot bulunamadı' });
    cb({ ok: true, app: appView(a), kapali: !!a.killed, cevrimici: botConnsOf(a.id).length > 0, sunucu: botServers(a).length, kisi: reachOf(a), dmIzin: a.dmOk !== false,
      gizlilik: /^https?:\/\//.test(a.privacy || '') ? a.privacy : null,
      komutlar: (a.cmds || []).map(c => ({ ad: c.ad, aciklama: c.aciklama || '', secenek: (c.secenekler || []).length })) });
  });
  // Ekleme ekranı: bot bilgisi + eklenebileceğin sunucular
  socket.on('appInfo', ({ id: aid, perms } = {}, cb = () => {}) => {
    const a = db.apps?.[aid]; if (!a) return cb({ error: 'Bot bulunamadı' }); if (a.killed) return cb({ error: 'Bu bot şu an kullanılamıyor' });
    const want = (Array.isArray(perms) ? perms : String(perms || '').split(',')).filter(p => BOT_PERMS.includes(p));
    const reach = reachOf(a);
    cb({ ok: true, app: appView(a), izinler: want, tumIzinler: BOT_PERMS, erisim: reach, esik: REACH_MAX,
      sunucular: me ? db.servers.filter(s => !s.public && s.members.includes(me) && can(s, me, 'manageServer')).map(s => ({ id: s.id, ad: s.name, simge: s.icon, simgeImg: s.iconImg || null, var: s.members.includes(a.bot), uye: humans(s.members).length, sigmaz: !a.verified && reachOf(a, s) > REACH_MAX })) : [] });
  });
  socket.on('appAuthorize', ({ id: aid, serverId, perms } = {}, cb = () => {}) => {
    const a = db.apps?.[aid], s = srvById(serverId);
    if (!me || !a || !s) return cb({ error: 'Bulunamadı' }); if (a.killed) return cb({ error: 'Bu bot şu an kullanılamıyor' });
    if (s.public) return cb({ error: 'Herkese açık sunuculara bot eklenemez' });
    if (!s.members.includes(me) || !can(s, me, 'manageServer')) return cb({ error: 'Bu sunucuya bot eklemek için "Sunucuyu yönet" yetkin olmalı' });
    if (s.members.includes(a.bot)) return cb({ error: 'Bot zaten bu sunucuda' });
    if (s.bans?.[a.bot]) return cb({ error: 'Bu bot bu sunucudan yasaklanmış' });
    if (botsOfSrv(s).length >= 25) return cb({ error: 'Bir sunucuda en fazla 25 bot olabilir' });
    if (!a.verified && reachOf(a, s) > REACH_MAX) return cb({ error: `Bu bot henüz doğrulanmadı: doğrulanmamış botlar en fazla ${REACH_MAX} kişiye ulaşabilir (bu sunucuyla ${reachOf(a, s)} olur). Geliştiricisi Kanka'dan doğrulama isteyebilir.`, esik: true });
    if (limited('appauth|' + me, 10, 600e3)) return cb({ error: 'Biraz bekle' });
    // Bota sadece ekleyenin kendisinde olan yetkiler verilebilir (yoksa "Sunucuyu yönet" yetkisi olan biri kendi botuyla yasaklama/rol verme yetkisi kazanırdı)
    const istek = (Array.isArray(perms) ? perms : []).filter(p => BOT_PERMS.includes(p)), verilmedi = istek.filter(p => !can(s, me, p));
    botJoin(a, s, istek.filter(p => can(s, me, p)), me);
    save(); pushServers(membersOf(s)); pushUsers();
    if (a.owner !== me) botDm(a.owner, { title: `🤖 ${a.bot} yeni bir sunucuya eklendi`, tone: 'good', text: `${s.name} sunucusuna ${me} tarafından eklendi. botun artık ${botServers(a).length} sunucuda, ${reachOf(a)} kişiye ulaşıyor.` });
    cb({ ok: true, serverId: s.id, ...(verilmedi.length ? { verilmedi } : {}) });
  });
  // Komut kullan
  socket.on('appCmd', ({ chId, app: aid, name, opts } = {}, cb = () => {}) => {
    if (!me || typeof chId !== 'string' || !canAccess(me, chId)) return cb({ error: 'Erişim yok' });
    if (limited('appcmd|' + me, 20, 60e3)) return cb({ error: 'Çok hızlı komut kullanıyorsun' });
    const a = db.apps?.[aid]; if (!a) return cb({ error: 'Bot bulunamadı' }); if (a.killed) return cb({ error: 'Bu bot şu an kullanılamıyor' });
    let s = null;
    if (chId.startsWith('dm:')) { if (!dmPeers(chId).includes(a.bot)) return cb({ error: 'Bu bot burada yok' }); }
    else { const f = findChannel(chId); if (!f || !f.s.members.includes(a.bot) || !seesChannel(f.s, f.c, a.bot)) return cb({ error: 'Bu bot bu odayı göremiyor' });
      s = f.s; if (!chPerm(f.s, f.c, me, 'apps')) return cb({ error: 'Bu odada uygulama kullanma iznin yok' }); if (timedOut(f.s, me)) return cb({ error: 'Susturulmuşken komut kullanamazsın' }); }
    const cmd = [...(a.cmds || []), ...(s ? a.srvCmds?.[s.id] || [] : [])].find(c => c.ad === String(name || '').toLocaleLowerCase('tr')); if (!cmd) return cb({ error: 'Komut bulunamadı' });
    const p = parseOpts(cmd, opts && typeof opts === 'object' ? opts : {}, s); if (p.error) return cb({ error: p.error });
    const it = newInter(a, 'KOMUT', me, chId, { ad: cmd.ad, secenekler: p.out });
    cb({ ok: true, iid: it.id });
  });
  socket.on('appComp', ({ chId, msgId, cid, values } = {}, cb = () => {}) => {
    if (!me || typeof chId !== 'string' || !canAccess(me, chId)) return cb({ error: 'Erişim yok' });
    if (limited('appcomp|' + me, 30, 60e3)) return cb({ error: 'Çok hızlı' });
    const e = ephGet(msgId); if (e && e.user !== me) return cb({ error: 'Bu mesaj sana ait değil' });
    const m = e ? e.msg : findMsg(chId, msgId); if (!m?.app) return cb({ error: 'Mesaj bulunamadı' });
    const a = db.apps[m.app]; if (!a || a.killed) return cb({ error: 'Bot kullanılamıyor' });
    const comp = (m.comps || []).flat().find(c => c.id === cid); if (!comp || comp.kapali) return cb({ error: 'Bu düğme artık kullanılamıyor' });
    const f = isPrivateChat(chId) ? null : findChannel(chId); if (f && timedOut(f.s, me)) return cb({ error: 'Susturulmuşken kullanamazsın' });
    if (f && !chPerm(f.s, f.c, me, 'apps')) return cb({ error: 'Bu odada uygulama kullanma iznin yok' });
    let data = { id: cid };
    if (PICK_TUR[comp.tur]) { const r = pickVals(comp.tur, values, f?.s || null, chId, me, comp); if (r.error) return cb(r); data.degerler = r.vals; data.cozulmus = r.coz; }
    if (comp.tur === 'secim') { const vals = (Array.isArray(values) ? values : []).map(String).filter(v => comp.secenekler.some(o => o.deger === v)); if (vals.length < comp.min || vals.length > comp.max) return cb({ error: 'Geçersiz seçim' }); data.degerler = vals; }
    newInter(a, comp.tur === 'buton' ? 'BUTON' : 'SECIM', me, chId, data, m); cb({ ok: true });
  });
  socket.on('appFormSubmit', ({ iid, values } = {}, cb = () => {}) => {
    const it = inters.get(iid); if (!me || !it || it.user !== me || !it.form) return cb({ error: 'Form süresi doldu' });
    const a = db.apps[it.app]; if (!a || a.killed) return cb({ error: 'Bot kullanılamıyor' });
    const vals = {}; for (const [k, v] of Object.entries(values && typeof values === 'object' ? values : {}).slice(0, 5)) vals[clean(k, 60)] = clean(v, 4000);
    const f2 = it.form, coz = {}, fs = isPrivateChat(it.chId) ? null : findChannel(it.chId)?.s || null;
    for (const [k, t] of Object.entries(f2.tipler || {})) if (PICK_TUR[t]) {
      if (!vals[k]) { if (f2.zorunlu?.includes(k)) return cb({ error: 'Bir seçim yapmalısın' }); continue; }
      const r = pickVals(t, vals[k], fs, it.chId, me); if (r.error) return cb(r); vals[k] = r.vals[0]; coz[k] = Object.values(r.coz)[0][0];
    }
    for (const [k, t] of Object.entries(f2.tipler || {})) if (t === 'dosya') { // kullanıcının yüklediği dosya: bu bot da mesajına ekleyebilsin
      const fid = vals[k]; if (!fid) { if (f2.zorunlu?.includes(k)) return cb({ error: 'Bir dosya seçmelisin' }); delete vals[k]; continue; }
      const fl = /^[a-f0-9]{24}$/.test(fid) && db.files?.[fid]; if (!fl || fl.owner !== me) return cb({ error: 'Dosya bulunamadı, tekrar yükle' });
      if (f2.kabul?.[k] === 'resim' && fl.kind !== 'image') return cb({ error: 'Bu alana sadece resim yükleyebilirsin' });
      fl.apps ||= []; if (!fl.apps.includes(a.id)) { fl.apps.push(a.id); save(); }
      coz[k] = { id: fid, ad: fl.name, url: `/dosya/${fid}/${encodeURIComponent(fl.name)}`, boyut: fl.size, tur: fl.kind };
    }
    it.form = null;
    newInter(a, 'FORM', me, it.chId, { id: f2.id, alanlar: vals, ...(Object.keys(coz).length ? { cozulmus: coz } : {}) }, it.msgId ? findMsg(it.chId, it.msgId) || ephGet(it.msgId)?.msg : null); cb({ ok: true });
  });
  socket.on('ozelKapat', (mid, cb = () => {}) => { const e = typeof mid === 'string' && ozelIdx.get(mid); if (!me || !e || e.user !== me) return cb({ error: 'Mesaj yok' }); ozelDel(mid); cb({ ok: true }); });
  socket.on('appDmCmds', (bot, cb = () => {}) => cb({ komutlar: me && typeof bot === 'string' && isBotUser(bot) ? dmCmdsFor(bot) : [] }));
  socket.on('setBotDm', (on, cb = () => {}) => { const u = db.users[me]; if (!u) return cb({}); u.botDmOff = !on; save(); cb({ ok: true, on: !u.botDmOff }); });
  socket.on('appDirectory', (_ = {}, cb = () => {}) => cb({ ok: true, apps: Object.values(db.apps || {}).filter(a => a.verified && a.listed && !a.killed).map(a => ({ ...appView(a), sunucu: botServers(a).length, erisim: reachOf(a) })).sort((x, y) => y.erisim - x.erisim) }));
  // Yönetim: doğrulama istekleri ve acil kapatma
  socket.on('adminApps', (_ = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' });
    cb({ ok: true, esik: REACH_MAX, apps: Object.values(db.apps || {}).map(a => ({ ...appView(a, true), sahipSeviye: level(db.users[a.owner]?.xp || 0) })).sort((x, y) => (y.dogrulama?.status === 'pending') - (x.dogrulama?.status === 'pending') || y.erisim - x.erisim) });
  });
  socket.on('adminAppAct', ({ id: aid, action, note, contentOk: cOk } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Sadece yönetim ve iş birliği ekibi' });
    const a = db.apps?.[aid]; if (!a) return cb({ error: 'Uygulama yok' }); note = clean(note, 400);
    if (action === 'verify') { a.verified = Date.now(); a.contentOk = !!cOk; if (a.verifyReq) Object.assign(a.verifyReq, { status: 'ok', by: me, decidedAt: Date.now(), note });
      botDm(a.owner, { title: `✅ ${a.bot} doğrulandı`, tone: 'good', text: `botun artık ${REACH_MAX} kişi sınırı olmadan her sunucuya eklenebilir${cOk ? ' ve mesaj içeriklerini görebilir' : ''}. adının yanında doğrulanmış tiki görünüyor.${note ? '\n\nekipten not: ' + note : ''}` }); staffLog(me, 'Botu doğruladı', a.bot); }
    else if (action === 'reject') { if (a.verifyReq) Object.assign(a.verifyReq, { status: 'rejected', by: me, decidedAt: Date.now(), note });
      botDm(a.owner, { title: `${a.bot} doğrulama isteği`, tone: 'warn', text: `şimdilik onaylanmadı.${note ? ' sebep: ' + note : ''} düzeltip tekrar isteyebilirsin.` }); staffLog(me, 'Bot doğrulamasını reddetti', a.bot, note); }
    else if (action === 'unverify') { a.verified = null; a.contentOk = false; staffLog(me, 'Bot doğrulamasını kaldırdı', a.bot, note); }
    // Doğrulanmış bota mesaj içeriği iznini sonradan ver / geri al (eskiden sadece doğrularken verilebiliyordu;
    // "Doğrula" ile doğrulanan bot, doğrulanmadan önce gördüğü mesaj içeriklerini kaybediyordu)
    else if (action === 'content') {
      if (!a.verified) return cb({ error: 'Doğrulanmamış botlar mesaj içeriğini zaten görebilir' });
      a.contentOk = !!cOk; staffLog(me, cOk ? 'Bota mesaj içeriği izni verdi' : 'Botun mesaj içeriği iznini kaldırdı', a.bot, note);
      for (const c of botConnsOf(a.id)) { if (cOk && c.wantsContent) c.intents.add('icerik'); else if (!cOk) c.intents.delete('icerik');
        gwSend(c, { op: 0, t: 'NIYETLER_GUNCELLENDI', d: { niyetler: [...c.intents], icerikIzni: contentOk(a) } }); }
      botDm(a.owner, { title: cOk ? `💬 ${a.bot} mesaj içeriklerini görebilir` : `${a.bot} mesaj içeriği izni kaldırıldı`, tone: cOk ? 'good' : 'warn',
        text: cOk ? 'Kanka ekibi botuna mesaj içeriği izni verdi. bot "icerik" niyetiyle bağlıysa normal mesajların yazısı artık geliyor, yeniden başlatman gerekmiyor.' : `Kanka ekibi botunun mesaj içeriği iznini kaldırdı. bot artık sadece DM'lerin, kendisini etiketleyen mesajların ve komutların içeriğini görebilir.${note ? ' sebep: ' + note : ''}` });
    }
    if (['verify', 'unverify', 'kill', 'unkill', 'content'].includes(action)) devRoleSync(a.owner); // (aşağıdaki else zinciri sadece kill/unkill içindir)
    else if (action === 'kill') { a.killed = { at: Date.now(), by: me, reason: note }; for (const c of botConnsOf(a.id)) c.ws.close(4014, 'Bot durduruldu'); botDm(a.owner, { title: `⛔ ${a.bot} durduruldu`, tone: 'danger', text: `botun Kanka ekibi tarafından durduruldu.${note ? ' sebep: ' + note : ''} itiraz için kankahq1@gmail.com` }); staffLog(me, 'Botu durdurdu', a.bot, note); }
    else if (action === 'unkill') { a.killed = null; staffLog(me, 'Botu yeniden açtı', a.bot); }
    else return cb({ error: 'Geçersiz işlem' });
    save(); pushUsers(); cb({ ok: true, app: appView(a, true) });
  });
  socket.on('botInfo', (_ = {}, cb = () => {}) => {
    if (!me) return cb({});
    const all = db.servers.filter(x => x.bot?.added && !x.public), mine = all.filter(x => x.members.includes(me) || x.owner === me);
    const first = Math.min(...all.map(x => x.bot.addedAt || x.created || Date.now()), Date.now());
    cb({ total: all.length + 1, mutual: [{ id: 's1', name: 'Kanka HQ' }, ...mine.map(x => ({ id: x.id, name: x.name, icon: x.icon, iconImg: x.iconImg }))].slice(0, 30), since: first });
  });
  socket.on('adminDevOpen', ({ open } = {}, cb = () => {}) => { if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' }); db.devBetaOpen = !!open; save(); cb({ ok: true }); });
  // Kanka ekibi kullanıcıya elle rozet verir/geri alır (ör. Hata Avcısı)
  socket.on('userAward', ({ name, badge, on } = {}, cb = () => {}) => {
    if (!siteMod(me)) return cb({ error: 'Bu rozeti sadece Kanka ekibi verebilir' });
    const u = db.users[name];
    if (!u || !AWARDS.includes(badge)) return cb({ error: 'Geçersiz' });
    u.awards ||= {};
    const had = !!u.awards[badge];
    if (on) u.awards[badge] = u.awards[badge] || { by: me, time: Date.now() }; else delete u.awards[badge];
    save(); pushUsers();
    if (on && !had) {
      io.to('user:' + name).emit('toast', `🎉 Yeni rozet ${BADGES[badge][0]} ${BADGES[badge][1]}! Teşekkürler kanka`);
      io.to('user:' + name).emit('badgeEarned', { badge, by: me });
    }
    console.log(`[rozet] ${me} -> ${name}: ${badge} ${on ? 'verdi' : 'aldı'}`);
    cb({ ok: true, on: !!on });
  });
  // ---- Sunucu rozeti başvurusu (Doğrulanmış / Kanka Partner): sunucu sahibi başvurur, Kanka yönetimi karar verir ----
  const SB_LABEL = { dogrulanmis: 'Doğrulanmış', partner: 'Kanka Partner', yildiz: 'Yıldız' };
  const SB_REQ = { yildiz: PT.yildiz, dogrulanmis: { members: 0, days: 0 } };
  const sbInfo = s => srvStats(s);
  socket.on('srvBadgeApp', ({ serverId } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!s || s.owner !== me) return cb({ error: 'Rozete sadece sunucu sahibi başvurabilir' });
    const A = (db.srvApps ||= {})[serverId] ||= {};
    A.code ||= 'kanka-' + crypto.randomBytes(3).toString('hex'); save();
    const view = t => A[t] ? { status: A[t].status, at: A[t].at, link: A[t].link, about: A[t].about, note: A[t].status === 'rejected' ? A[t].note || '' : '' } : null;
    const tier = isStar(s) ? 'yildiz' : srvBadges(s).some(b => b.id === 'yukselen') ? 'yukselen' : srvBadges(s).some(b => b.id === 'topluluk') ? 'topluluk' : null;
    cb({ code: A.code, info: sbInfo(s), req: SB_REQ, tiers: PT, tier, vanity: s.vanity || null, emoji: { used: Object.keys(s.emojis || {}).length, max: emojiLimit(s) }, partner: !!s.badges?.partner, has: { dogrulanmis: !!s.badges?.dogrulanmis, yildiz: isStar(s) }, apps: { dogrulanmis: view('dogrulanmis'), yildiz: view('yildiz') } });
  });
  socket.on('srvBadgeApply', ({ serverId, type, link, about } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!s || s.owner !== me) return cb({ error: 'Rozete sadece sunucu sahibi başvurabilir' });
    if (!SB_REQ[type]) return cb({ error: 'Geçersiz' });
    if (s.badges?.[type] || (type === 'yildiz' && isStar(s))) return cb({ error: 'Sunucunda bu rozet zaten var' });
    if (limited('sb|' + me, 4, 3600e3)) return cb({ error: 'Biraz bekleyip tekrar dene' });
    const A = (db.srvApps ||= {})[serverId] ||= {}; if (A[type]?.status === 'pending') return cb({ error: 'Başvurun zaten değerlendiriliyor' });
    const i = sbInfo(s), r = SB_REQ[type];
    if (!meets(i, r)) return cb({ error: type === 'yildiz' ? `Yıldız için en az ${r.members} üye, ${r.days} günlük sunucu, haftada ${r.active} aktif üye ve kurallar gerekiyor` : `Bu rozet için en az ${r.members} üye ve ${r.days} günlük sunucu gerekiyor` });
    const t = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    link = t(link, 200); about = t(about, 500);
    if (type === 'dogrulanmis' && !/^https?:\/\/\S+$/i.test(link)) return cb({ error: 'Resmi hesabının bağlantısını gir (https:// ile)' });
    if (link && !/^https?:\/\/\S+$/i.test(link)) return cb({ error: 'Bağlantı https:// ile başlamalı' });
    if (about.length < 20) return cb({ error: 'Biraz daha anlat (en az 20 karakter)' });
    A[type] = { status: 'pending', at: Date.now(), by: me, link, about, members: i.members, days: i.days };
    save();
    for (const n of Object.keys(db.users)) if (staffRank(n)) io.to('user:' + n).emit('toast', `🏷️ Yeni sunucu rozeti başvurusu: ${s.name}`);
    cb({ ok: true });
  });
  socket.on('srvVanity', ({ serverId, slug } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!s || s.owner !== me) return cb({ error: 'Sadece sunucu sahibi değiştirebilir' });
    if (!vanityOk(s)) return cb({ error: 'Özel link Yıldız/Partner sunuculara ve Energy Level 3 sunuculara özel' });
    slug = String(slug || '').toLowerCase().trim();
    if (!slug) { delete s.vanity; save(); return cb({ ok: true, vanity: null }); }
    if (!/^[a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9])$/.test(slug)) return cb({ error: '3-24 karakter: küçük harf, rakam ve tire (başta/sonda tire olmaz)' });
    if (['kanka', 'kankahq', 'admin', 'yonetim', 'destek', 'resmi', 'partner', 'yildiz', 'api', 'davet', 'kod'].includes(slug) || slugTaken(slug)) return cb({ error: 'Bu isim ayrılmış (sitede aynı adlı bir sayfa var)' });
    if (db.servers.some(x => x !== s && x.vanity === slug)) return cb({ error: 'Bu link alınmış' });
    if (limited('vanity|' + me, 6, 3600e3)) return cb({ error: 'Biraz bekle' });
    s.vanity = slug; audit(s, me, 'Özel linki değiştirdi', slug); save(); cb({ ok: true, vanity: slug });
  });
  // Webhook yönetimi: sunucu ya da oda yönetme yetkisi gerekir
  const whView = w => ({ id: w.id, name: w.name, avatar: w.avatar || null, channelId: w.channelId, by: w.by, createdAt: w.createdAt, uses: w.uses || 0, lastAt: w.lastAt || null, url: `${baseUrl()}/api/webhooks/${w.id}/${w.token}` });
  const whSrv = serverId => { const s = srvById(serverId); return s && !s.public && (s.owner === me || can(s, me, 'manageWebhooks') || can(s, me, 'manageServer')) ? s : null; };
  socket.on('levelsGet', ({ serverId } = {}, cb = () => {}) => { const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Sunucuyu yönetme yetkin yok' }); cb({ cfg: { on: s.levels?.on !== false, announce: s.levels?.announce || 'same', channel: s.levels?.channel || null, rewards: s.levels?.rewards || [], stack: s.levels?.stack !== false } }); });
  socket.on('levelsSave', ({ serverId, cfg } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s || s.public) return cb({ error: 'Sunucuyu yönetme yetkin yok' });
    const roles = new Set((s.customRoles || []).filter(r => !r.bot).map(r => r.id));
    const rewards = (Array.isArray(cfg?.rewards) ? cfg.rewards : []).map(r => ({ level: Math.max(2, Math.min(100, parseInt(r.level) || 0)), role: String(r.role || '') })).filter(r => roles.has(r.role)).slice(0, 15);
    // yetkili rol ödül olamaz: seviye kasan biri yönetici olmasın
    const risky = rewards.find(r => (s.customRoles.find(x => x.id === r.role)?.perms || []).length); if (risky) return cb({ error: `"${s.customRoles.find(x => x.id === risky.role).name}" rolünde yetki var. Ödül rolleri yetkisiz olmalı.` });
    s.levels = { on: cfg?.on !== false, announce: ['same', 'channel', 'off'].includes(cfg?.announce) ? cfg.announce : 'same', channel: s.channels.some(c => c.id === cfg?.channel && !voiceLike(c.type)) ? cfg.channel : null, rewards: rewards.sort((a, b) => a.level - b.level), stack: cfg?.stack !== false };
    audit(s, me, 'Seviye ayarlarını değiştirdi'); save(); cb({ ok: true });
  });
  socket.on('whList', ({ serverId } = {}, cb = () => {}) => { const s = whSrv(serverId); if (!s) return cb({ error: 'Yetkin yok' }); cb({ list: Object.values(db.webhooks || {}).filter(w => w.serverId === s.id).sort((a, b) => a.createdAt - b.createdAt).map(whView) }); });
  socket.on('whCreate', ({ serverId, channelId, name } = {}, cb = () => {}) => {
    const s = whSrv(serverId); if (!s) return cb({ error: 'Yetkin yok' });
    const c = s.channels.find(x => x.id === channelId && !voiceLike(x.type) && seesChannel(s, x, me)); if (!c) return cb({ error: 'Bir yazı odası seç' });
    if (Object.values(db.webhooks || {}).filter(w => w.serverId === s.id).length >= 10) return cb({ error: 'Bir sunucuda en fazla 10 webhook olabilir' });
    if (limited('wh|' + me, 10, 3600e3)) return cb({ error: 'Biraz bekle' });
    const w = { id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(24).toString('base64url'), serverId: s.id, channelId: c.id, name: clean(name, 32) || 'Webhook', avatar: null, by: me, createdAt: Date.now(), uses: 0 };
    (db.webhooks ||= {})[w.id] = w; audit(s, me, 'Webhook oluşturdu', `${w.name} → #${c.name}`); save(); cb({ ok: true, w: whView(w) });
  });
  socket.on('whEdit', ({ id: wid, name, avatar, channelId, reset } = {}, cb = () => {}) => {
    const w = db.webhooks?.[wid], s = w && whSrv(w.serverId); if (!s) return cb({ error: 'Yetkin yok' });
    if (name !== undefined) w.name = clean(name, 32) || w.name;
    if (avatar !== undefined) w.avatar = avatar && UPLOAD_RE.test(avatar) ? avatar : null;
    if (channelId !== undefined) { const c = s.channels.find(x => x.id === channelId && !voiceLike(x.type) && seesChannel(s, x, me)); if (!c) return cb({ error: 'Bir yazı odası seç' }); w.channelId = c.id; }
    if (reset) { w.token = crypto.randomBytes(24).toString('base64url'); audit(s, me, 'Webhook linkini yeniledi', w.name); }
    save(); cb({ ok: true, w: whView(w) });
  });
  socket.on('whDelete', ({ id: wid } = {}, cb = () => {}) => {
    const w = db.webhooks?.[wid], s = w && whSrv(w.serverId); if (!s) return cb({ error: 'Yetkin yok' });
    delete db.webhooks[wid]; audit(s, me, 'Webhook sildi', w.name); save(); cb({ ok: true });
  });
  socket.on('adminSrvApps', (_ = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' });
    const list = [];
    for (const [sid, A] of Object.entries(db.srvApps || {})) { const s = srvById(sid); if (!s) continue;
      for (const type of ['dogrulanmis', 'partner', 'yildiz']) if (A[type]) list.push({ serverId: sid, name: s.name, owner: s.owner, iconImg: s.iconImg || null, icon: s.icon || null, code: A.code, type, ...A[type], now: sbInfo(s) }); }
    list.sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || b.at - a.at);
    cb({ list, canDecide: canStaff(me, 'isbirligi') });
  });
  socket.on('adminSrvDecide', ({ serverId, type, status, note } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Rozet kararını sadece yönetim ve iş birliği ekibi verebilir' });
    const s = srvById(serverId), a = db.srvApps?.[serverId]?.[type];
    if (!s || !a || !['accepted', 'rejected'].includes(status)) return cb({ error: 'Geçersiz' });
    a.status = status; a.decidedBy = me; a.decidedAt = Date.now(); a.note = String(note || '').slice(0, 300);
    const label = SB_LABEL[type] || type;
    if (status === 'accepted') { s.badges ||= {}; s.badges[type] = { by: me, time: Date.now() }; audit(s, me, 'Rozet verdi', label); if (type !== 'dogrulanmis') partnerPerks(); pushServers(membersOf(s)); for (const n of membersOf(s)) io.to('user:' + n).emit('toast', `🎉 ${s.name} artık ${label} bir sunucu`); }
    else io.to('user:' + s.owner).emit('toast', `${s.name} için ${label} başvurusu bu sefer olmadı${a.note ? ': ' + a.note : ''}. Sunucu ayarları › Rozetler'den tekrar başvurabilirsin`);
    save(); console.log(`[rozet-başvuru] ${me} -> ${s.name}: ${type} ${status}`); cb({ ok: true });
  });
  socket.on('partnerCampSet', ({ serverId, camp } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Kampanyayı sadece yönetim ve iş birliği ekibi ayarlar' });
    const s = srvById(serverId); if (!s || s.public) return cb({ error: 'Geçersiz' });
    if (camp === null) { delete s.partnerCamp; delete s.actDays; delete s.actReal; delete s.actVm; delete s.partnerReview; delete s.partnerJoins; audit(s, me, 'Partner kampanyasını sildi', ''); save(); pushServers(membersOf(s)); return cb({ ok: true }); }
    if (camp?.endNow) { // sonlandır: sayılar o an donar, kayıtlar kalır
      if (!s.partnerCamp) return cb({ error: 'Kampanya yok' });
      s.partnerCamp.end = Math.min(s.partnerCamp.end, Date.now()); s.partnerCamp.endedBy = me;
      audit(s, me, 'Partner kampanyasını sonlandırdı', ''); save(); pushServers(membersOf(s)); return cb({ ok: true });
    }
    const num = (v, a, b, d) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? Math.min(b, Math.max(a, x)) : d; };
    const start = Date.parse(camp?.start), end = Date.parse(camp?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 366 * 864e5) return cb({ error: 'Başlangıç ve bitiş tarihini kontrol et' });
    if (camp.badge && !s.badges?.partner) { (s.badges ||= {}).partner = { by: me, time: Date.now() }; if (!s.badges.yildiz) s.badges.yildiz = { ...s.badges.partner }; setTimeout(partnerPerks, 0); }
    s.partnerCamp = { start, end, rate: num(camp.rate, 0, 100000, 40), bonusAt: num(camp.bonusAt, 1, 100000, 50), bonus: num(camp.bonus, 0, 1000000, 700), minDays: num(camp.minDays, 1, 60, 3), onlyNew: camp.onlyNew !== false, by: me, at: Date.now() };
    audit(s, me, 'Partner kampanyasını ayarladı', `${new Date(start).toLocaleDateString('tr-TR')} – ${new Date(end).toLocaleDateString('tr-TR')}`);
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('partnerStats', ({ serverId } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!me || !s || s.public) return cb({ error: 'Geçersiz' });
    if (s.owner !== me && !canStaff(me, 'isbirligi')) return cb({ error: 'Partner panelini sadece sunucu sahibi görür' });
    if (limited('pstat|' + me, 30, 60e3)) return cb({ error: 'Biraz yavaş' });
    cb({ ok: true, stats: partnerStats(s, canStaff(me, 'isbirligi')), partner: !!s.badges?.partner });
  });
  socket.on('partnerReview', ({ serverId, names, v } = {}, cb = () => {}) => { // Kanka Kalkan: incelemedeki ya da sayılmayan hesabı ekip onaylar / reddeder / otomatiğe bırakır
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Bunu sadece yönetim ve iş birliği ekibi yapabilir' });
    const s = srvById(serverId); if (!s?.partnerCamp) return cb({ error: 'Kampanya yok' });
    if (!['ok', 'red', null].includes(v ?? null)) return cb({ error: 'Geçersiz' });
    const list = (Array.isArray(names) ? names : [names]).map(String).filter(n => db.users[n]).slice(0, 500); if (!list.length) return cb({ error: 'Kişi yok' });
    const R = (s.partnerReview ||= {}); for (const n of list) { if (v) R[n] = { v, by: me, at: Date.now() }; else delete R[n]; }
    audit(s, me, v === 'ok' ? 'Partner sayımına onayladı' : v === 'red' ? 'Partner sayımından çıkardı' : 'Partner kararını geri aldı', nm3(list)); save(); cb({ ok: true, stats: partnerStats(s, true) });
  });
  socket.on('partnerFind', (q, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' });
    const code = clean(q, 200).split(/[=/]/).filter(Boolean).pop() || '';
    const s = db.servers.find(x => !x.public && (x.id === code || x.invite === code || (x.vanity && x.vanity === code.toLowerCase()))) || findInvite(code)?.s;
    if (!s || s.public) return cb({ error: 'Sunucu bulunamadı. Davet linkini ya da kodunu yapıştır.' });
    cb({ ok: true, server: { id: s.id, name: s.name, owner: s.owner, members: s.members.length, partner: !!s.badges?.partner, camp: s.partnerCamp ? partnerStats(s).camp : null } });
  });
  socket.on('partnerList', (_, cb = () => {}) => {
    if (typeof _ === 'function') cb = _;
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Yetkin yok' });
    cb({ ok: true, list: db.servers.filter(x => x.partnerCamp || x.badges?.partner).map(x => { const st = partnerStats(x); return { id: x.id, name: x.name, owner: x.owner, members: x.members.length, partner: !!x.badges?.partner, camp: st?.camp || null, sum: st?.sum || null, ended: st?.ended || false }; }).sort((a, b) => (b.camp?.start || 0) - (a.camp?.start || 0)) });
  });
  // 4K ekran yayını: sunucu bazında, sadece Kanka Chat yönetimi açar (yayıncının yüklemesi ~25 Mbps'e kadar çıkabildiği için herkese açık değil)
  socket.on('serverGo4k', ({ serverId, on } = {}, cb = () => {}) => {
    if (!siteAdmin(me)) return cb({ error: 'Bunu sadece Kanka Chat yönetimi açabilir' });
    const s = srvById(serverId); if (!s) return cb({ error: 'Sunucu bulunamadı' });
    if (on) s.go4k = { by: me, time: Date.now() }; else delete s.go4k;
    audit(s, me, on ? '4K yayını açtı' : '4K yayını kapattı', s.name);
    save(); pushServers(membersOf(s));
    if (on) for (const n of membersOf(s)) io.to('user:' + n).emit('toast', `🎬 ${s.name} sunucusunda artık 4K ekran yayını açık`);
    cb({ ok: true });
  });
  socket.on('serverBadge', ({ serverId, badge, on } = {}, cb = () => {}) => {
    if (!canStaff(me, 'isbirligi')) return cb({ error: 'Rozetleri sadece yönetim ve iş birliği ekibi verebilir' });
    const s = srvById(serverId);
    if (!s || !SB_LABEL[badge]) return cb({ error: 'Geçersiz' });
    s.badges ||= {};
    if (on) s.badges[badge] = { by: me, time: Date.now() }; else delete s.badges[badge];
    if (badge !== 'dogrulanmis') partnerPerks();
    audit(s, me, on ? 'Rozet verdi' : 'Rozeti kaldırdı', SB_LABEL[badge]);
    save(); pushServers(membersOf(s));
    for (const n of membersOf(s)) if (on) io.to('user:' + n).emit('toast', `${s.name} artık ${SB_LABEL[badge]} bir sunucu`);
    cb({ ok: true });
  });
  socket.on('updateServer', ({ serverId, name, icon, iconImg, banner, bannerColor, filter, slow, afkCh, afkMin, theme, chatBg, chatBgDim } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Sunucuyu yönetme yetkin yok' });
    if (theme !== undefined) { if (theme && !perkOn(s, 'theme')) return cb({ error: perkErr('theme') }); if (theme && !HEX.test(theme)) return cb({ error: 'Geçersiz renk' }); s.theme = theme || null; audit(s, me, theme ? 'Sunucu renk temasını değiştirdi' : 'Sunucu renk temasını kaldırdı'); }
    if (chatBg !== undefined) { if (chatBg && !perkOn(s, 'chatBg')) return cb({ error: perkErr('chatBg') }); s.chatBg = chatBg && UPLOAD_RE.test(chatBg) ? chatBg : null; audit(s, me, s.chatBg ? 'Sohbet arka planını değiştirdi' : 'Sohbet arka planını kaldırdı'); }
    if (chatBgDim !== undefined) s.chatBgDim = Math.max(0.2, Math.min(0.9, +chatBgDim || 0.6));
    if (filter !== undefined) { s.filter = !!filter; audit(s, me, filter ? 'Küfür filtresini açtı' : 'Küfür filtresini kapattı'); }
    if (slow !== undefined) { s.slow = [0, 5, 10, 30, 60, 300].includes(+slow) ? +slow : 0; audit(s, me, 'Yavaş modu ayarladı', s.slow ? s.slow + ' sn' : 'kapalı'); }
    if (name !== undefined || icon !== undefined || iconImg !== undefined) audit(s, me, 'Sunucu ayarlarını değiştirdi');
    if (name !== undefined) { name = clean(name, 40); if (name) s.name = name; }
    if (icon !== undefined) { icon = clean(icon, 4); if (icon) s.icon = icon; }
    if (iconImg !== undefined) s.iconImg = iconImg && UPLOAD_RE.test(iconImg) ? iconImg : null;
    if (banner !== undefined) { s.banner = banner && UPLOAD_RE.test(banner) ? banner : null; audit(s, me, s.banner ? 'Sunucu afişini değiştirdi' : 'Sunucu afişini kaldırdı'); }
    if (bannerColor !== undefined) s.bannerColor = /^#[0-9a-f]{6}$/i.test(bannerColor || '') ? bannerColor : null;
    if (afkCh !== undefined) { const c = s.channels.find(x => x.id === afkCh && x.type === 'voice'); s.afk = c ? { ch: c.id, min: [1, 5, 10, 15, 30, 60].includes(+afkMin) ? +afkMin : 10 } : null; audit(s, me, 'AFK odasını ayarladı', c ? `${c.name} · ${s.afk.min} dk` : 'kapalı'); }
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('setRole', ({ serverId, name, role } = {}, cb = () => {}) => {
    const s = adminServer(serverId, true); if (!s) return cb({ error: 'Sadece yönetici rol verebilir' });
    if (!roleTarget(s, name)) return cb({ error: 'Bu kişinin rolü değiştirilemez' });
    if (name === s.owner && me !== s.owner) return cb({ error: 'Sunucu sahibinin rolünü sadece kendisi değiştirebilir' });
    if (name !== me && name !== BOT_NAME && !outranks(s, me, name)) return cb({ error: 'Senden yüksek ya da eşit birinin rolünü değiştiremezsin' });
    if (role === 'mod') s.roles[name] = 'mod'; else delete s.roles[name];
    audit(s, me, role === 'mod' ? 'Moderatör yaptı' : 'Moderatörlüğü aldı', name);
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  const permServer = (serverId, perm) => { const s = srvById(serverId); if (s) { s.customRoles ||= []; s.memberRoles ||= {}; s.bans ||= {}; s.timeouts ||= {}; s.roles ||= {}; } return me && s && can(s, me, perm) ? s : null; };
  const pushSrv = s => { save(); pushServers(membersOf(s)); };
  // Yetki güvenliği: kimse sahip olmadığı yetkiyi bir rol, oda izni ya da otomatik ödül üzerinden kendine veya başkasına veremez
  const isTop = s => s.owner === me || can(s, me, 'administrator');
  const rolePermsOk = (s, r) => isTop(s) || (r?.perms || []).every(p => can(s, me, p));
  // Oda/kategori izin değişikliği: senden yüksek (ya da eşit) rollerin ve kişilerin izinlerine dokunamazsın; mesaj yönetimi ve @herkes izinlerini ancak o yetkin varsa verebilirsin
  const ovGuard = (s, before = {}, after = {}) => {
    if (isTop(s)) return null;
    const my = rankOf(s, me);
    for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const changed = CH_KEYS.filter(k => before[t]?.[k] !== after[t]?.[k]); if (!changed.length) continue;
      if (t.startsWith('u:')) { const n = t.slice(2); if (n === s.owner || (n !== me && !outranks(s, me, n))) return `${n} senden yüksek ya da eşit, onun izinlerini değiştiremezsin`; }
      else if (t !== '@everyone') { const i = s.customRoles.findIndex(r => r.id === t); if (i >= 0 && my <= 1000 - i) return `"${s.customRoles[i].name}" rolü senden yüksek ya da eşit, izinlerini değiştiremezsin`; }
      if (changed.includes('manage') && !can(s, me, 'manageMessages')) return 'Mesaj yönetimi yetkin olmadan bu izni değiştiremezsin';
      if (changed.includes('mention') && !can(s, me, 'mentionEveryone')) return '@herkes yetkin olmadan bu izni değiştiremezsin';
    }
    return null;
  };
  socket.on('roleSave', ({ serverId, role } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s) return cb({ error: 'Rolleri yönetme yetkin yok' });
    const name = clean(role?.name, 30); if (!name) return cb({ error: 'Rol adı gerekli' });
    const r0 = s.customRoles.find(x => x.id === role?.id), want = new Set(Array.isArray(role.perms) ? role.perms : []);
    // Dokunabildiğin yetkiler istediğin gibi olur; sahip olmadığın yetkiler rolde nasılsa öyle kalır (önceden düzenleyince sessizce siliniyordu)
    const touch = p => (s.owner === me || can(s, me, p)) && (p !== 'administrator' || s.owner === me || !!r0?.perms?.includes('administrator'));
    const perms = PERMS.filter(p => touch(p) ? want.has(p) : !!r0?.perms?.includes(p));
    const color = /^#[0-9a-f]{6}$/i.test(role.color) ? role.color : '#99aab5';
    let r = s.customRoles.find(x => x.id === role.id);
    if (r?.bot) { if (!outranksRole(s, r)) return cb({ error: 'Bu rol senden yüksek' }); r.color = color; pushSrv(s); return cb({ ok: true, id: r.id }); }
    let icon; { const raw = String(role.icon || '').trim(), em = /^:([a-z0-9_]{2,24}):$/.exec(raw);
      if (em) { if (!perkOn(s, 'roleEmoji')) return cb({ error: perkErr('roleEmoji') }); if (!s.emojis?.[em[1]]) return cb({ error: 'Bu özel emoji sunucuda yok' }); icon = raw; }
      else icon = [...clean(raw, 16)].slice(0, 2).join('') || null; }
    const mentionable = !!role.mentionable;
    const color2 = HEX.test(role.color2 || '') ? role.color2 : null, font = FONT_IDS.includes(role.font) ? role.font : null;
    if (color2 && !perkOn(s, 'roleGrad') && color2 !== r?.color2) return cb({ error: perkErr('roleGrad') });
    if (font && !perkOn(s, 'roleFont') && font !== r?.font) return cb({ error: perkErr('roleFont') });
    const fx = {}; if (color2) fx.color2 = color2; if (font) fx.font = font;
    if (r) { if (!outranksRole(s, r)) return cb({ error: 'Bu rol senden yüksek' }); delete r.color2; delete r.font; Object.assign(r, { name, color, perms, hoist: !!role.hoist, icon, mentionable, ...fx }); audit(s, me, 'Rolü düzenledi', name); }
    else { if (s.customRoles.length >= MAX_ROLES) return cb({ error: `En fazla ${MAX_ROLES} rol` }); r = { id: id(), name, color, perms, hoist: !!role.hoist, icon, mentionable, ...fx }; s.customRoles.push(r); audit(s, me, 'Rol oluşturdu', name); }
    pushSrv(s); cb({ ok: true, id: r.id });
  });
  const outranksRole = (s, r) => s.owner === me || rankOf(s, me) > 1000 - idxOf(s.customRoles, r);
  socket.on('roleDelete', ({ serverId, roleId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s) return cb({ error: 'Yetkin yok' });
    const r = s.customRoles.find(x => x.id === roleId); if (!r || !outranksRole(s, r)) return cb({ error: 'Bu rolü silemezsin' });
    if (r.bot) return cb({ error: 'Bu rol Kanka Bot\'a ait. Kaldırmak için botu sunucudan at.' });
    if (nukeCheck(s, me, 'rol silme')) return cb({ error: 'Kanka Bot: Kısa sürede çok fazla rol sildin, işlem durduruldu.' });
    s.customRoles = s.customRoles.filter(x => !sameObj(x, r));
    for (const n in s.memberRoles) s.memberRoles[n] = s.memberRoles[n].filter(x => x !== roleId);
    for (const c of [...s.channels, ...(s.categories || [])]) if (c.perms?.[roleId]) delete c.perms[roleId];
    audit(s, me, 'Rolü sildi', r.name); pushSrv(s); cb({ ok: true });
  });
  socket.on('roleMove', ({ serverId, roleId, dir } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s) return cb({ error: 'Yetkin yok' });
    const i = s.customRoles.findIndex(x => x.id === roleId), j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= s.customRoles.length) return cb({ ok: true });
    if (!outranksRole(s, s.customRoles[i]) || !outranksRole(s, s.customRoles[j])) return cb({ error: 'Senden yüksek rolleri taşıyamazsın' });
    [s.customRoles[i], s.customRoles[j]] = [s.customRoles[j], s.customRoles[i]]; pushSrv(s); cb({ ok: true });
  });
  socket.on('roleOrder', ({ serverId, roleId, to } = {}, cb = () => {}) => { // sürükle-bırak: rolü listede istenen sıraya taşı
    const s = permServer(serverId, 'manageRoles'); if (!s) return cb({ error: 'Yetkin yok' });
    const i = s.customRoles.findIndex(x => x.id === roleId), j = Math.min(Math.max(parseInt(to) || 0, 0), s.customRoles.length - 1);
    if (i < 0) return cb({ error: 'Rol bulunamadı' }); if (i === j) return cb({ ok: true });
    for (let k = Math.min(i, j); k <= Math.max(i, j); k++) if (!outranksRole(s, s.customRoles[k])) return cb({ error: 'Rolü kendi rolünün üstüne ya da senden yüksek rollerin arasına taşıyamazsın' });
    const [r] = s.customRoles.splice(i, 1); s.customRoles.splice(j, 0, r);
    audit(s, me, 'Rol sırasını değiştirdi', `${r.name}: ${i + 1}. → ${j + 1}.`); pushSrv(s); cb({ ok: true });
  });
  socket.on('roleHoist', ({ serverId, roleId, hoist } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s) return cb({ error: 'Yetkin yok' });
    const r = s.customRoles.find(x => x.id === roleId); if (!r || r.bot || !outranksRole(s, r)) return cb({ error: 'Bu rolü düzenleyemezsin' });
    r.hoist = !!hoist; audit(s, me, hoist ? 'Rolü listede ayrı gösterdi' : 'Rolü listede ayrı göstermeyi kapattı', r.name); pushSrv(s); cb({ ok: true });
  });
  // Rolün içinden toplu üye ekle / çıkar
  socket.on('roleMembers', ({ serverId, roleId, add = [], remove = [] } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s) return cb({ error: 'Rolleri yönetme yetkin yok' });
    const r = s.customRoles.find(x => x.id === roleId); if (!r || r.bot) return cb({ error: 'Rol bulunamadı' });
    if (!outranksRole(s, r)) return cb({ error: 'Senden yüksek bir rolü veremez/alamazsın' });
    if (Array.isArray(add) && add.length && !rolePermsOk(s, r)) return cb({ error: `"${r.name}" rolünde senin sahip olmadığın yetkiler var, bu rolü veremezsin` });
    const mem = new Set(membersOf(s)); if (s.bot?.added) mem.add(BOT_NAME);
    const addL = Array.isArray(add) ? add.slice(0, 200) : [], remL = Array.isArray(remove) ? remove.slice(0, 200) : [];
    if ([...addL, ...remL].includes(s.owner) && me !== s.owner) return cb({ error: 'Sunucu sahibinin rollerini sadece kendisi değiştirebilir' });
    if ([...addL, ...remL].some(n => n !== me && n !== BOT_NAME && !outranks(s, me, n))) return cb({ error: 'Senden yüksek ya da eşit birinin rollerini değiştiremezsin' });
    let n = 0;
    for (const name of addL) if (mem.has(name)) { const l = (s.memberRoles[name] ||= []); if (!l.includes(r.id)) { l.push(r.id); n++; } }
    for (const name of remL) { const l = s.memberRoles[name]; if (l?.includes(r.id)) { s.memberRoles[name] = l.filter(x => x !== r.id); if (!s.memberRoles[name].length) delete s.memberRoles[name]; n++; } }
    if (n) { audit(s, me, 'Rol üyelerini düzenledi', `${r.name} · ${n} değişiklik`); pushSrv(s); }
    cb({ ok: true, changed: n });
  });
  // Sesli oda moderasyonu: sunucuda sustur, bağlantıyı kes, başka odaya taşı
  socket.on('voiceMod', ({ serverId, name, action, to } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!me || !s) return cb({ error: 'Yetkin yok' });
    cb(voiceModDo(s, me, name, action, to));
  });
  socket.on('memberRoles', ({ serverId, name, roles } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageRoles'); if (!s || !roleTarget(s, name)) return cb({ error: 'Yetkin yok' });
    if (name === s.owner && me !== s.owner) return cb({ error: 'Sunucu sahibinin rollerini sadece kendisi değiştirebilir' });
    if (name !== me && name !== BOT_NAME && !outranks(s, me, name)) return cb({ error: 'Senden yüksek ya da eşit birinin rollerini değiştiremezsin' });
    const old = s.memberRoles[name] || [];
    const want = (roles || []).filter(rid => s.customRoles.some(r => r.id === rid && !r.bot));
    for (const rid of new Set([...old, ...want])) if (old.includes(rid) !== want.includes(rid) && !outranksRole(s, s.customRoles.find(r => r.id === rid))) return cb({ error: 'Senden yüksek bir rolü veremez/alamazsın' });
    { const bad = want.filter(rid => !old.includes(rid)).map(rid => s.customRoles.find(r => r.id === rid)).find(r => !rolePermsOk(s, r)); if (bad) return cb({ error: `"${bad.name}" rolünde senin sahip olmadığın yetkiler var, bu rolü veremezsin` }); }
    if (want.length) s.memberRoles[name] = want; else delete s.memberRoles[name];
    audit(s, me, 'Rollerini değiştirdi', name); pushSrv(s); botMember(s, name, 'update'); cb({ ok: true });
  });
  socket.on('channelSave', ({ serverId, channelId, name, cat, perms, sync, topic, slow, limit, bitrate, news, icon, color, color2, font } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageChannels'); if (!s) return cb({ error: 'Oda yönetme yetkin yok' });
    const c = s.channels.find(x => x.id === channelId); if (!c) return cb({ error: 'Oda bulunamadı' });
    { // izin kontrolü hiçbir şey değişmeden önce: reddedilirse yarım kalan değişiklik olmasın
      const tk = cat !== undefined ? (cat ? s.categories.find(x => x.id === cat) : null) : catOf(s, c);
      const g = sync === true && tk ? ovGuard(s, ovOf(s, c), tk.perms || {}) : perms !== undefined ? ovGuard(s, ovOf(s, c), cleanPerms(s, perms)) : null;
      if (g) return cb({ error: g }); }
    if (name !== undefined) { name = clean(name, 30); if (c.type === 'text' || c.type === 'forum') name = name.toLowerCase().replace(/\s+/g, '-'); if (name) c.name = name; }
    if (cat !== undefined) {
      const k = cat && s.categories.find(x => x.id === cat);
      if (cat && !k) return cb({ error: 'Kategori bulunamadı' });
      // eşitli oda başka yere taşınınca eski kategorinin izinleri odada kalır (önceden gizli oda kategoriden çıkınca herkese açılıyordu)
      if ((c.cat || null) !== (k?.id || null)) { if (c.sync) { c.perms = JSON.parse(JSON.stringify(ovOf(s, c))); c.sync = false; } c.cat = k?.id || undefined; placeInCat(s, c, k); }
    }
    if (icon !== undefined) {
      if (!CHICON.allowed(s) && icon) return cb({ error: perkErr('chIcon') });
      const r = CHICON.clean(s, icon); if (r.error) return cb({ error: r.error });
      if ((c.icon || undefined) !== r.v) { if (r.v) c.icon = r.v; else delete c.icon; audit(s, me, r.v ? 'Oda simgesini değiştirdi' : 'Oda simgesini kaldırdı', c.name); }
    }
    if (color !== undefined) { if (color && !perkOn(s, 'chColor')) return cb({ error: perkErr('chColor') }); if (color) { if (!HEX.test(color)) return cb({ error: 'Geçersiz renk' }); c.color = color; } else { delete c.color; delete c.color2; } }
    // Oda adı renk geçişi (Energy Level 3): ikinci renk; ilk renk yoksa anlamı yok
    if (color2 !== undefined) { if (color2 && !perkOn(s, 'chGrad')) return cb({ error: perkErr('chGrad') }); if (color2 && c.color) { if (!HEX.test(color2)) return cb({ error: 'Geçersiz renk' }); c.color2 = color2; } else delete c.color2; }
    if (font !== undefined) { if (font && !perkOn(s, 'chFont')) return cb({ error: perkErr('chFont') }); if (font && FONT_IDS.includes(font)) c.font = font; else delete c.font; }
    if (topic !== undefined) c.topic = clean(topic, 160);
    if (slow !== undefined) c.slow = [0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 3600].includes(+slow) ? +slow : 0;
    if (limit !== undefined) c.limit = Math.max(0, Math.min(99, parseInt(limit) || 0));
    if (bitrate !== undefined) { if (bitrate === 'studio' && !energyPerk(s, 'studio')) return cb({ error: 'Stüdyo ses kalitesi Energy Level 2 ile açılır' }); c.bitrate = ['high', 'studio'].includes(bitrate) ? bitrate : 'std'; }
    if (news !== undefined && c.type === 'text') { c.news = !!news; if (!c.news) c.followers = []; }
    if (sync === true && catOf(s, c)) { audit(s, me, 'Odayı kategoriyle eşitledi', '#' + c.name); c.sync = true; c.perms = {}; }
    else if (perms !== undefined) { const np = cleanPerms(s, perms), d = permDiff(s, ovOf(s, c), np); if (d) audit(s, me, 'İzinleri değiştirdi', `#${c.name}: ${d}`); c.perms = np; c.sync = false; }
    if (s.owner === me) setupOf(s).channels = true;
    audit(s, me, 'Odayı düzenledi', c.name); save(); pushSrv(s); chEvent(s, 'ODA_GUNCELLENDI', c); cb({ ok: true });
  });
  socket.on('chDuplicate', ({ serverId, channelId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageChannels'); if (!s) return cb({ error: 'Oda yönetme yetkin yok' });
    const c = s.channels.find(x => x.id === channelId); if (!c) return cb({ error: 'Oda bulunamadı' });
    if (s.channels.length >= 200) return cb({ error: 'En fazla 200 oda olabilir' });
    const n = { ...JSON.parse(JSON.stringify(c)), id: id(), name: clean(c.name + (c.type === 'text' || c.type === 'forum' ? '-kopya' : ' kopya'), 30), followers: [] };
    s.channels.splice(idxOf(s.channels, c) + 1, 0, n);
    audit(s, me, 'Odayı çoğalttı', c.name); save(); pushSrv(s); cb({ ok: true, id: n.id });
  });
  socket.on('stageHand', (on, cb = () => {}) => {
    const f = myVoice && findChannel(myVoice); if (!f || f.c.type !== 'stage') return cb({ error: 'Sahnede değilsin' });
    const st = stageOf(myVoice); on ? st.hands.add(me) : st.hands.delete(me);
    io.to('v:' + myVoice).emit('stage', { ch: myVoice, ...stageView(myVoice) }); cb({ ok: true });
  });
  socket.on('stageSpeaker', ({ name, on } = {}, cb = () => {}) => {
    const f = myVoice && findChannel(myVoice); if (!f || f.c.type !== 'stage') return cb({ error: 'Sahnede değilsin' });
    const mod = f.s.owner === me || can(f.s, me, 'manageChannels') || chPermWith(f.s, ovOf(f.s, f.c), me, 'manage');
    if (!mod && !(name === me && !on)) return cb({ error: 'Sahne yönetme yetkin yok' });
    const st = stageOf(myVoice); if (on) { st.speakers.add(name); st.hands.delete(name); } else st.speakers.delete(name);
    io.to('v:' + myVoice).emit('stage', { ch: myVoice, ...stageView(myVoice) });
    pushServers(membersOf(f.s)); cb({ ok: true });
  });
  socket.on('newsFollow', ({ srcId, dstId, off } = {}, cb = () => {}) => {
    const src = findChannel(srcId); if (!src || !src.c.news || !seesChannel(src.s, src.c, me) || !(src.s.public || src.s.members.includes(me))) return cb({ error: 'Duyuru odası bulunamadı' });
    const dst = findChannel(dstId); if (!dst || dst.c.type !== 'text' || !can(dst.s, me, 'manageChannels') && dst.s.owner !== me) return cb({ error: 'Hedef odayı yönetme yetkin yok' });
    if (dst.c.id === src.c.id) return cb({ error: 'Aynı odayı takip edemezsin' });
    src.c.followers ||= [];
    src.c.followers = src.c.followers.filter(x => x.c !== dst.c.id);
    if (!off) { if (src.c.followers.length >= 50) return cb({ error: 'Bu oda en fazla 50 yerden takip edilebilir' }); src.c.followers.push({ s: dst.s.id, c: dst.c.id }); audit(dst.s, me, 'Duyuru takip etti', `${src.s.name} #${src.c.name} → #${dst.c.name}`); }
    save(); pushServers(membersOf(src.s)); cb({ ok: true });
  });
  socket.on('catSave', ({ serverId, catId, name, perms } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageChannels'); if (!s) return cb({ error: 'Kategori yönetme yetkin yok' });
    let k = catId && s.categories.find(x => x.id === catId);
    if (catId && !k) return cb({ error: 'Kategori bulunamadı' });
    if (name !== undefined) { name = clean(name, 30); if (!name) return cb({ error: 'Kategori adı gerekli' }); }
    const dk = 'mkcat|' + s.id + '|' + me + '|' + clean(name, 30).toLocaleLowerCase('tr'), dup = !k && recentCreate.get(dk); // çift tıklama: ikinci kategori açılmasın
    if (dup && Date.now() - dup.at < 4000 && s.categories.some(c => c.id === dup.id)) return cb({ ok: true, id: dup.id, dup: true });
    if (!k) { if (s.categories.length >= 50) return cb({ error: 'En fazla 50 kategori olabilir' }); k = { id: id(), name: name || 'Yeni kategori', perms: {} }; s.categories.push(k); audit(s, me, 'Kategori oluşturdu', k.name); recentCreate.set(dk, { at: Date.now(), id: k.id }); }
    else if (name) k.name = name;
    if (perms !== undefined) { const np = cleanPerms(s, perms), g = ovGuard(s, k.perms || {}, np); if (g) return cb({ error: g }); const d = permDiff(s, k.perms || {}, np); if (d) audit(s, me, 'Kategori izinlerini değiştirdi', `${k.name}: ${d}`); k.perms = np; }
    if (s.owner === me) setupOf(s).channels = true;
    save(); pushSrv(s); cb({ ok: true, id: k.id });
  });
  socket.on('catDelete', ({ serverId, catId } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageChannels'); if (!s) return cb({ error: 'Kategori yönetme yetkin yok' });
    const k = s.categories.find(x => x.id === catId); if (!k) return cb({ error: 'Kategori bulunamadı' });
    for (const c of s.channels) if (c.cat === k.id) { if (c.sync) { c.perms = { ...(k.perms || {}) }; c.sync = false; } delete c.cat; }
    s.categories = s.categories.filter(x => !sameObj(x, k));
    s.channels = [...s.channels.filter(c => !c.cat), ...s.channels.filter(c => c.cat)];
    audit(s, me, 'Kategoriyi sildi', k.name); save(); pushSrv(s); cb({ ok: true });
  });
  // Sürükle-bırak sonrası tüm düzen: { top: [odaId], cats: [{ id, channels: [odaId] }] }
  socket.on('chLayout', ({ serverId, top, cats } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageChannels'); if (!s) return cb({ error: 'Oda yönetme yetkin yok' });
    if (!Array.isArray(top) || !Array.isArray(cats)) return cb({ error: 'Geçersiz düzen' });
    const allIds = [...top, ...cats.flatMap(k => k.channels || [])], have = new Set(s.channels.map(c => c.id));
    if (allIds.length !== have.size || new Set(allIds).size !== have.size || allIds.some(x => !have.has(x))) return cb({ error: 'Düzen güncel değil, yenile' });
    const catIds = cats.map(k => k.id);
    if (catIds.length !== s.categories.length || catIds.some(x => !s.categories.some(k => k.id === x))) return cb({ error: 'Düzen güncel değil, yenile' });
    const byId = Object.fromEntries(s.channels.map(c => [c.id, c]));
    const moved = [];
    for (const x of top) { const c = byId[x]; if (c.cat) { moved.push(c); delete c.cat; if (c.sync) { c.perms = { ...(catOf(s, c)?.perms || {}) }; c.sync = false; } } }
    for (const k of cats) for (const x of k.channels) { const c = byId[x]; if (c.cat !== k.id) { if (c.sync && c.cat) { c.perms = { ...(catOf(s, c)?.perms || {}) }; c.sync = false; } c.cat = k.id; moved.push(c); } }
    s.categories = catIds.map(x => s.categories.find(k => k.id === x));
    s.channels = allIds.map(x => byId[x]);
    if (s.owner === me) setupOf(s).channels = true;
    save(); pushSrv(s); cb({ ok: true });
  });
  socket.on('channelMove', ({ serverId, channelId, dir } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageChannels'); if (!s) return cb({ error: 'Yetkin yok' });
    const i = s.channels.findIndex(x => x.id === channelId), j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= s.channels.length) return cb({ ok: true });
    [s.channels[i], s.channels[j]] = [s.channels[j], s.channels[i]]; if (s.owner === me) setupOf(s).channels = true; save(); pushSrv(s); cb({ ok: true });
  });
  socket.on('timeout', ({ serverId, name, minutes } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'timeout'); if (!s) return cb({ error: 'Susturma yetkin yok' });
    if (!membersOf(s).includes(name) || name === me || !outranks(s, me, name)) return cb({ error: 'Bu kişiyi susturamazsın' });
    minutes = [0, 1, 5, 10, 60, 1440, 10080].includes(+minutes) ? +minutes : 10;
    if (minutes) s.timeouts[name] = Date.now() + minutes * 60e3; else { delete s.timeouts[name]; floodClear(s, name); }
    audit(s, me, minutes ? 'Susturdu' : 'Susturmayı kaldırdı', minutes ? `${name} · ${minutes >= 1440 ? minutes / 1440 + ' gün' : minutes >= 60 ? minutes / 60 + ' saat' : minutes + ' dk'}` : name);
    if (minutes) io.to('user:' + name).emit('toast', `${s.name} sunucusunda ${minutes >= 60 ? Math.round(minutes / 60) + ' saat' : minutes + ' dakika'} susturuldun`);
    pushSrv(s); cb({ ok: true });
  });
  socket.on('ban', ({ serverId, name, reason, unban } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'ban'); if (!s) return cb({ error: 'Yasaklama yetkin yok' });
    if (s.public) return cb({ error: 'Herkese açık sunucuda yasak yok' });
    if (unban) { delete s.bans[name]; audit(s, me, 'Yasağı kaldırdı', name); pushSrv(s); return cb({ ok: true }); }
    if (!db.users[name] || name === me || !outranks(s, me, name)) return cb({ error: 'Bu kişiyi yasaklayamazsın' });
    if (nukeCheck(s, me, 'yasaklama')) return cb({ error: 'Kanka Bot: Kısa sürede çok fazla yasaklama yaptın, işlem durduruldu.' });
    s.bans[name] = { by: me, time: Date.now(), reason: clean(reason, 120) };
    s.members = s.members.filter(n => n !== name); wipeMember(s, name);
    audit(s, me, 'Yasakladı', name + (reason ? ' · ' + clean(reason, 120) : ''));
    voiceKick(s.channels.map(c => c.id), name, 'Sunucudan yasaklandın');
    save(); pushServers([name, ...s.members]);
    io.to('user:' + name).emit('toast', `${s.name} sunucusundan yasaklandın`); botMember(s, name, 'leave', { by: me, islem: 'yasaklandi', sebep: clean(reason, 120) });
    cb({ ok: true });
  });
  socket.on('kick', ({ serverId, name } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'kick'); if (!s) return cb({ error: 'Üye atma yetkin yok' });
    if (s.public) return cb({ error: 'Herkese açık sunucudan kimse atılamaz' });
    if (name === s.owner || name === me || !s.members.includes(name) || !outranks(s, me, name)) return cb({ error: 'Bu kişiyi atamazsın' });
    if (nukeCheck(s, me, 'üye atma')) return cb({ error: 'Kanka Bot: Kısa sürede çok fazla üye attın, işlem durduruldu.' });
    s.members = s.members.filter(n => n !== name); wipeMember(s, name);
    audit(s, me, 'Sunucudan attı', name);
    voiceKick(s.channels.map(c => c.id), name, 'Sunucudan çıkarıldın');
    save(); pushServers([name, ...s.members]);
    io.to('user:' + name).emit('toast', `${s.name} sunucusundan çıkarıldın`); botMember(s, name, 'leave', { by: me, islem: 'atildi' });
    cb({ ok: true });
  });
  socket.on('deleteChannel', ({ serverId, channelId } = {}, cb = () => {}) => {
    const s = adminServer(serverId, false); if (!s) return cb({ error: 'Yetkin yok' });
    const c = s.channels.find(c => c.id === channelId);
    if (!c) return cb({ error: 'Oda bulunamadı' });
    cb(removeChannel(s, me, c));
  });
  socket.on('renameChannel', ({ serverId, channelId, name } = {}, cb = () => {}) => {
    const s = adminServer(serverId, false); if (!s) return cb({ error: 'Yetkin yok' });
    const c = s.channels.find(c => c.id === channelId); name = clean(name, 30);
    if (!c || !name) return cb({ error: 'Geçersiz' });
    audit(s, me, 'Oda adını değiştirdi', `${c.name} → ${name}`);
    c.name = c.type === 'text' ? name.toLowerCase().replace(/\s+/g, '-') : name;
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });

  // ----- Arkadaşlar -----
  const U = n => { const u = db.users[n]; if (u) { u.friends ||= []; u.reqIn ||= []; u.reqOut ||= []; u.blocked ||= []; } return u; };
  const pull = (arr, n) => { const i = arr.indexOf(n); if (i >= 0) arr.splice(i, 1); };
  // ---- Tanıyor olabileceğin kişiler: ortak arkadaş, ortak (özel) sunucu, sohbet ettiğin ama arkadaş olmadığın kişiler ----
  // Yaş grubu farklıysa (18 altı / 18 üstü) önerilmez. "Gösterme" denenler bir daha çıkmaz.
  socket.on('friendSuggest', (_ = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('fsug|' + me, 30, 60e3)) return cb({ error: 'Biraz bekle' });
    const minor = isMinor(u), skip = new Set([me, BOT_NAME, ...(u.friends || []), ...(u.reqOut || []), ...(u.reqIn || []), ...(u.blocked || []), ...(u.fsHide || [])]);
    const ok = n => { const x = db.users[n]; return !minor && !!x && !x.bot && !skip.has(n) && !(x.blocked || []).includes(me) && !x.banned && !isMinor(x); }; // 18 altı hesap kimseye önerilmez, 18 altına da öneri yapılmaz
    const chatted = [];
    for (const d of dmsFor(me)) if (!d.group && ok(d.with)) { const l = msgRaw[d.id] || []; const both = l.some(m => m.author === me) && l.some(m => m.author === d.with); if (both) chatted.push({ name: d.with, last: d.last, n: l.length }); }
    chatted.sort((a, b) => b.last - a.last);
    const servers = new Map(), friendsOf = new Map();
    for (const sv of db.servers) if (!sv.public && sv.members.includes(me) && sv.members.length <= 2000) for (const n of sv.members) if (ok(n)) (servers.get(n) || servers.set(n, []).get(n)).push({ id: sv.id, ad: sv.name });
    for (const f of u.friends || []) for (const n of db.users[f]?.friends || []) if (ok(n)) friendsOf.set(n, (friendsOf.get(n) || 0) + 1);
    const seen = new Set(chatted.map(c => c.name));
    const cand = [...new Set([...servers.keys(), ...friendsOf.keys()])].filter(n => !seen.has(n)).map(n => {
      const sv = servers.get(n) || [], mf = friendsOf.get(n) || 0;
      return { name: n, sunucular: sv.slice(0, 3), sunucuSayisi: sv.length, ortakArkadas: mf, puan: mf * 3 + Math.min(sv.length, 5) * 2 + (isOnlineName(n) ? 1 : 0) };
    }).sort((a, b) => b.puan - a.puan).slice(0, 30);
    // Zevkine göre: dinlediğin müzik, oynadığın oyunlar ve Arena (sadece aynı yaş grubundan, son 30 günde aktif olanlar)
    let uyumlu = [];
    if (!u.matchOff && STAT.on()) {
      const me_ = tasteOf(me);
      if (me_.art.size || me_.game.size || me_.arena.size) {
        const cutoff = Date.now() - 30 * 864e5;
        uyumlu = Object.values(db.users).filter(x => ok(x.name) && !seen.has(x.name) && !x.matchOff && !x.wrapOff && Math.max(Date.parse(x.streak?.last || "") || 0, x.auto?.at || 0, x.createdAt || 0) > cutoff)
          .map(x => { const c = compat(me, x.name); return c && c.uyum >= 25 && c.neden ? { name: x.name, ...c } : null; }).filter(Boolean)
          .sort((a, b) => b.uyum - a.uyum).slice(0, 12);
        const um = new Map(uyumlu.map(x => [x.name, x]));
        for (const c of cand) { const x = um.get(c.name) || compat(me, c.name); if (x) { c.uyum = x.uyum; c.neden = x.neden; } }
      }
    }
    cb({ ok: true, sohbet: chatted.slice(0, 8).map(c => ({ name: c.name, last: c.last, n: c.n })), oneriler: cand, uyumlu, zevkYok: !u.matchOff && !uyumlu.length && !tasteOf(me).art.size && !tasteOf(me).game.size });
  });
  // Profilde: "Müzik uyumunuz %74" (yaş grubu farklıysa ya da biri kapattıysa gösterilmez)
  socket.on('compat', (name, cb = () => {}) => {
    if (typeof cb !== 'function') return; const u = db.users[me], o = typeof name === 'string' && db.users[name];
    if (!u || !o || name === me || o.bot || isMinor(u) !== isMinor(o) || (o.blocked || []).includes(me)) return cb(null);
    if (limited('cmp|' + me, 60, 60e3)) return cb(null);
    cb(compat(me, name));
  });
  // Gizlilik: yıllık özet için sayma (Wrapped) ve zevk eşleşmesi ayrı ayrı kapatılabilir
  socket.on('statPrefs', ({ wrapOff, matchOff, wipe } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (typeof wrapOff === 'boolean') u.wrapOff = wrapOff || undefined;
    if (typeof matchOff === 'boolean') u.matchOff = matchOff || undefined;
    if (wipe === true) STAT.wipe(me);
    tasteCache.delete(me); save(); cb({ ok: true, wrapOff: !!u.wrapOff, matchOff: !!u.matchOff });
  });
  socket.on('friendSuggestHide', (name, cb = () => {}) => {
    const u = db.users[me]; if (!u || typeof name !== 'string' || !db.users[name]) return cb({ error: 'Bulunamadı' });
    u.fsHide = [...new Set([...(u.fsHide || []), name])].slice(-300); save(); cb({ ok: true });
  });
  socket.on('friendRequest', (name, cb = () => {}) => {
    if (limited('fr|' + me, 20, 3600e3)) return cb({ error: 'Çok fazla istek gönderdin, sonra tekrar dene' });
    const a = U(me), b = U(name);
    if (!a || !b || name === me) return cb({ error: 'Kullanıcı bulunamadı' });
    if (a.friends.includes(name)) return cb({ error: 'Zaten arkadaşsınız' });
    if (b.blocked.includes(me)) return cb({ error: 'Bu kişiye istek gönderilemiyor' });
    if (!a.reqIn.includes(name) && !b.reqIn.includes(me)) { const e = frGate(me, name); if (e) return cb({ error: e }); }
    if (a.reqIn.includes(name)) { // karşı taraf zaten istek göndermişse kabul et
      pull(a.reqIn, name); pull(b.reqOut, me); a.friends.push(name); b.friends.push(me);
      save(); pushSocial(me, name); pushUsers();
      io.to('user:' + name).emit('toast', `${me} arkadaşlık isteğini kabul etti`);
    sendPush(name, { title: me, body: 'arkadaşlık isteğini kabul etti 🎉', tag: 'friends', friend: true, from: me });
      return cb({ ok: true, accepted: true });
    }
    if (!a.reqOut.includes(name)) { a.reqOut.push(name); b.reqIn.push(me); }
    save(); pushSocial(me, name);
    notifyUser(name, { from: me, text: 'sana arkadaşlık isteği gönderdi', where: 'Arkadaşlar', friend: true });
    cb({ ok: true });
  });
  socket.on('friendAccept', (name, cb = () => {}) => {
    const a = U(me), b = U(name);
    if (!a || !b || !a.reqIn.includes(name)) return cb({ error: 'İstek bulunamadı' });
    pull(a.reqIn, name); pull(b.reqOut, me); a.friends.push(name); b.friends.push(me);
    save(); pushSocial(me, name); pushUsers();
    io.to('user:' + name).emit('toast', `${me} arkadaşlık isteğini kabul etti`);
    onbFlag(me, 'invite'); onbFlag(name, 'invite'); cb({ ok: true });
  });
  socket.on('friendRemove', (name, cb = () => {}) => { // arkadaşlıktan çıkar / isteği reddet / isteği geri çek
    const a = U(me), b = U(name); if (!a || !b) return cb({ error: 'Kullanıcı bulunamadı' });
    pull(a.friends, name); pull(b.friends, me); pull(a.reqIn, name); pull(a.reqOut, name); pull(b.reqIn, me); pull(b.reqOut, me);
    save(); pushSocial(me, name); pushUsers(); cb({ ok: true });
  });
  socket.on('block', ({ name, on } = {}, cb = () => {}) => {
    const a = U(me), b = U(name); if (!a || !b || name === me) return cb({ error: 'Kullanıcı bulunamadı' });
    if (on) {
      if (!a.blocked.includes(name)) a.blocked.push(name);
      pull(a.friends, name); pull(b.friends, me); pull(a.reqIn, name); pull(a.reqOut, name); pull(b.reqIn, me); pull(b.reqOut, me);
    } else pull(a.blocked, name);
    save(); pushSocial(me, name); pushUsers(); cb({ ok: true });
  });

  // Yuva (ana sayfa) özeti: bu haftaki ses süresi gün gün, geçen haftanın toplamı, Kanka HQ sıralaması
  socket.on('yuva', (cb = () => {}) => {
    const u = db.users[me]; if (!u) return cb(null);
    const now = new Date(Date.now() + 3 * 3600e3), dow = (now.getUTCDay() + 6) % 7; // 0 = Pazartesi
    const day = i => u.vmin?.[dayKeyTR(Date.now() - (dow - i) * 864e5)] || 0;
    const week = [0, 1, 2, 3, 4, 5, 6].map(i => i <= dow ? day(i) : null);
    const last = [0, 1, 2, 3, 4, 5, 6].reduce((a, i) => a + (u.vmin?.[dayKeyTR(Date.now() - (dow + 7 - i) * 864e5)] || 0), 0);
    const hq = srvById('s1');
    let rank = null; if (hq) { const xp = u.xp || 0; rank = 1 + membersOf(hq).reduce((a, n) => a + ((db.users[n]?.xp || 0) > xp ? 1 : 0), 0); }
    const ps = db.servers.filter(x => isStar(x) && !x.bans?.[me]).sort((a, b) => a.id < b.id ? -1 : 1);
    let potw = null; if (ps.length) { const x = ps[Math.floor(Date.now() / (7 * 864e5)) % ps.length], mem = membersOf(x), on = new Set(onlineNames());
      potw = { id: x.id, name: x.name, icon: x.icon, iconImg: x.iconImg || null, banner: x.banner || null, bannerColor: x.bannerColor || null, description: x.description || '', members: mem.length, online: mem.filter(n => on.has(n)).length, invite: x.invite, joined: mem.includes(me) }; }
    cb({ week, today: dow, last, rank, potw });
  });
  // Yuva sağ panel: Kanka HQ'da en yüksek seviye ve en uzun seri
  socket.on('hqTops', (cb = () => {}) => {
    if (typeof cb !== 'function') return; const T = me && hqTopsData(); if (!T) return cb(null);
    const meU = db.users[me]; if (!meU) return cb(null);
    cb({ lvl: T.lvl, stk: T.stk, me: { ...hqRow(meU), lvlRank: 1 + kacBuyuk(T.xps, meU.xp || 0), stkRank: 1 + kacBuyuk(T.sts, meU.streak?.count || 0) } });
  });
  // Seviye paneli (seviye rozetine tıklayınca): seviye, XP, Kanka sırası; kendi panelinde bugünkü ses XP'si, seri ve mesaj XP'sinin hazır olup olmadığı
  socket.on('seviyeBilgi', (name, cb) => {
    if (typeof cb !== 'function') return; if (!me) return cb(null);
    const n = typeof name === 'string' && db.users[name] ? name : me, u = db.users[n]; if (!u || u.bot) return cb(null);
    const T = hqTopsData(), xp = u.xp || 0, d = dayKeyTR();
    const r = { name: n, xp, level: level(xp), rank: T ? 1 + kacBuyuk(T.xps, xp) : null, toplam: T ? T.xps.length : null, seri: u.streak?.count || 0, enIyi: u.streak?.best || 0 };
    if (n === me) { const H = u.xpGun || {}, gecmis = []; for (let i = 6; i >= 0; i--) { const k = ymd(new Date(Date.now() - i * 864e5)); gecmis.push({ d: k, ...(H[k] || {}) }); }
      Object.assign(r, { ses: u.vxp?.d === d ? u.vxp.n : 0, sesMax: 240, seriBugun: u.streak?.last === ymd(), mesajHazir: Date.now() - (u.xpAt || 0) >= 60e3, gorevler: gorevler(u), gecmis }); }
    cb(r);
  });
  socket.on('leaderboard', (serverId, cb) => {
    if (typeof cb !== 'function') return; const s = srvById(serverId);
    if (!s || !(s.public || isMember(s, me))) return cb([]);
    const L = lbData(s); // 20 sn önbellek: büyük sunucuda her açılışta binlerce üyeyi sıralamasın
    if (L.srv) { const X = unwrap(s.xp) || {}, i = L.pos.get(me) ?? -1;
      return cb(L.top.concat(i >= 25 ? [{ name: me, xp: X[me] || 0, level: level(X[me]), rank: i + 1, srv: true, me: true }] : [])); }
    cb(L.top);
  });

  // ----- Özel emojiler -----
  socket.on('addEmoji', ({ serverId, name, url } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageEmojis'); if (!s) return cb({ error: 'Emoji eklemek için emoji yönetme yetkin olmalı' });
    name = clean(name, 24).toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (name.length < 2) return cb({ error: 'Emoji adı en az 2 karakter olmalı (a-z, 0-9, _)' });
    if (!UPLOAD_RE.test(url || '')) return cb({ error: 'Geçersiz resim' });
    s.emojis ||= {};
    if (Object.keys(s.emojis).length >= emojiLimit(s)) return cb({ error: emojiLimit(s) < 200 ? `En fazla ${emojiLimit(s)} özel emoji eklenebilir. Yükselen sunucular 100, Kanka Partner sunucular 200 emoji ekleyebilir.` : `En fazla ${emojiLimit(s)} özel emoji eklenebilir` });
    s.emojis[name] = url;
    s.emojiMeta ||= {}; s.emojiMeta[name] = { by: me, at: Date.now() };
    audit(s, me, 'Emoji ekledi', ':' + name + ':');
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('editEmoji', ({ serverId, name, to, url } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageEmojis'); if (!s || !s.emojis?.[name]) return cb({ error: 'Yetkin yok' });
    to = clean(to, 24).toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (to.length < 2) return cb({ error: 'Emoji adı en az 2 karakter olmalı (a-z, 0-9, _)' });
    if (to !== name && s.emojis[to]) return cb({ error: 'Bu adda bir emoji zaten var' });
    if (url && !UPLOAD_RE.test(url)) return cb({ error: 'Geçersiz resim' });
    if (to !== name) {
      s.emojis[to] = url || s.emojis[name]; delete s.emojis[name];
      if (s.emojiMeta?.[name]) { s.emojiMeta[to] = s.emojiMeta[name]; delete s.emojiMeta[name]; }
    } else if (url) s.emojis[to] = url;
    if (to !== name || url) {
      audit(s, me, 'Emoji düzenledi', ':' + name + ':' + (to !== name ? ' → :' + to + ':' : '') + (url ? ' (görsel güncellendi)' : ''));
      save(); pushServers(membersOf(s));
    }
    cb({ ok: true, name: to });
  });
  socket.on('removeEmoji', ({ serverId, name } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageEmojis'); if (!s || !s.emojis?.[name]) return cb({ error: 'Yetkin yok' });
    delete s.emojis[name]; if (s.emojiMeta) delete s.emojiMeta[name];
    audit(s, me, 'Emoji sildi', ':' + name + ':');
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('audit', (serverId, cb) => {
    const s = permServer(serverId, 'viewAudit'); cb(s ? (s.audit || []).slice(0, 100) : []);
  });

  // ----- Konular -----
  socket.on('threadReply', ({ msgId, text } = {}, cb = () => {}) => {
    if (!canAccess(me, cur)) return cb({ error: 'Erişim yok' });
    { const fl = msgFlood(me, cur); if (fl) return cb({ error: fl }); }
    const msg = findMsg(cur, msgId); text = cleanMsg(text);
    if (!msg || !text || msg.kind === 'system') return cb({ error: 'Gönderilemedi' });
    if (db.e2e?.[cur]?.eps?.length) return cb({ error: 'Şifreli sohbette konu açılamıyor' });
    { const f = findChannel(cur); if (f && (!chPerm(f.s, f.c, me, 'send') && f.c.type !== 'forum' || !chPerm(f.s, f.c, me, 'thread'))) return cb({ error: 'Bu odada yanıt dizisine yazma iznin yok' }); if (f && timedOut(f.s, me)) return cb({ error: 'Susturuldun' }); }
    if (isPrivateChat(cur)) { const g = postGate(me, cur, text); if (g) return cb({ error: g }); } // DM/grup: engel ve mesaj isteği kuralları konu yanıtında da geçerli
    if (serverOf(cur)?.filter) text = filterText(text);
    (msg.thread ||= []).push({ id: id(), author: me, text, time: Date.now() });
    if (msg.thread.length > 300) msg.thread.shift();
    update(cur, msg);
    const who = new Set([msg.author, ...msg.thread.map(t => t.author)]); who.delete(me);
    for (const n of who) notifyUser(n, { from: me, text: `konuda yanıtladı: ${text.slice(0, 80)}`, channelId: cur, where: 'Konu', mention: true });
    cb({ ok: true });
  });

  // ----- Zamanlanmış mesajlar -----
  socket.on('schedule', ({ text, at } = {}, cb = () => {}) => {
    if (!canAccess(me, cur)) return cb({ error: 'Erişim yok' });
    text = cleanMsg(text); at = +at;
    if (!text) return cb({ error: 'Mesaj boş olamaz' });
    if (db.e2e?.[cur]?.eps?.length) return cb({ error: 'Şifreli sohbette zamanlanmış mesaj yok (sunucu metni görmesin diye)' });
    { const g = postGate(me, cur, text); if (g) return cb({ error: g }); }
    if (!(at > Date.now() + 30e3) || at > Date.now() + 30 * 864e5) return cb({ error: 'Zaman en az 1 dakika sonra, en fazla 30 gün içinde olmalı' });
    db.scheduled ||= [];
    if (db.scheduled.filter(x => x.author === me).length >= 20) return cb({ error: 'En fazla 20 zamanlanmış mesajın olabilir' });
    db.scheduled.push({ id: id(), chId: cur, author: me, text, at }); save();
    cb({ ok: true, list: db.scheduled.filter(x => x.author === me) });
  });
  socket.on('scheduledList', cb => cb((db.scheduled || []).filter(x => x.author === me)));
  socket.on('unschedule', (sid, cb = () => {}) => {
    db.scheduled = (db.scheduled || []).filter(x => !(x.id === sid && x.author === me)); save();
    cb((db.scheduled || []).filter(x => x.author === me));
  });

  // ----- Etkinlik -----
  socket.on('presenceKey', ({ renew } = {}, cb = () => {}) => {
    const u = db.users[me]; if (!u) return;
    if (!u.presenceKey || renew) { if (u.presenceKey) presIdx.delete(u.presenceKey); u.presenceKey = crypto.randomBytes(18).toString('hex'); presIdx.set(u.presenceKey, u.name); save(); }
    cb({ key: u.presenceKey, connected: !!(u.auto && Date.now() - u.auto.at < 45e3) });
  });

  // ----- Ses: konuşma göstergesi -----
  socket.on('media', st => {
    if (!myVoice) return;
    const was = voiceMedia.get(socket.id)?.screen, now = { cam: !!st?.cam, screen: !!st?.screen };
    { const f = findChannel(myVoice);
      if (f && (now.cam || now.screen) && isMinor(db.users[me])) { socket.emit('toast', '18 yaşından küçükler sunucularda kamera açamaz ve yayın yapamaz'); now.cam = now.screen = false; }
      if (f && now.cam && !chPerm(f.s, f.c, me, 'video')) { socket.emit('toast', 'Bu odada kamera açma iznin yok'); now.cam = false; }
      if (f && now.screen && !chPerm(f.s, f.c, me, 'stream')) { socket.emit('toast', 'Bu odada ekran paylaşma iznin yok'); now.screen = false; } }
    voiceMedia.set(socket.id, now);
    if (now.screen) { const lm = liveMeta.get(socket.id) || { since: Date.now() }; Object.assign(lm, { q: clean(st?.q, 12), viewers: Math.min(+st?.viewers || 0, 99), audio: !!st?.audio }); liveMeta.set(socket.id, lm); }
    else liveMeta.delete(socket.id);
    socket.to('v:' + myVoice).emit('media', { sid: socket.id, name: me, ...now, streamId: clean(st?.streamId, 80), viewers: Math.min(+st?.viewers || 0, 99), q: clean(st?.q, 12), audio: !!st?.audio });
    if (!!was !== now.screen) pushVoice(); else pushFlags();
  });
  // Yayın önizlemesi: yayıncı ~10 sn'de bir küçük bir kare gönderir; odayı görebilenler üstüne gelince görür
  socket.on('liveThumb', data => {
    const lm = liveMeta.get(socket.id); if (!lm || !myVoice) return;
    data = String(data || ''); if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 140e3) return;
    if (Date.now() - (lm.thumbAt || 0) < 4000) return;
    lm.thumb = data; lm.thumbAt = Date.now();
  });
  socket.on('liveInfo', ({ name, ch } = {}, cb = () => {}) => {
    if (!me) return cb(null);
    const f = findChannel(ch); if (!f || !chPerm(f.s, f.c, me, 'view')) return cb(null);
    const room = voice.get(ch); if (!room) return cb(null);
    const allowed = myVoice === ch || chPerm(f.s, f.c, me, 'connect'); // odaya girme yetkisi olmayan yayının görüntüsünü göremez
    for (const [sid, n] of room) if (n === name && voiceMedia.get(sid)?.screen) { const lm = liveMeta.get(sid) || {}; return cb(allowed ? { since: lm.since || null, q: lm.q || null, viewers: lm.viewers || 0, audio: !!lm.audio, thumb: lm.thumb || null, thumbAt: lm.thumbAt || null } : { locked: true, since: lm.since || null }); }
    cb(null);
  });
  // Yayın izleme: izleyici yayıncıya "izliyorum / bıraktım" der; yayıncı görüntüyü sadece izleyenlere gönderir
  socket.on('streamWatch', ({ to, on } = {}) => {
    if (!myVoice || !voice.get(myVoice)?.has(to)) return;
    io.to(to).emit('streamWatch', { from: socket.id, name: me, on: !!on });
  });

  socket.on('typing', () => { if (!me || !cur || !canAccess(me, cur)) return; { const f = isPrivateChat(cur) ? null : findChannel(cur); if (f && (timedOut(f.s, me) || !chPerm(f.s, f.c, me, 'send'))) return; } if (limited('typ|' + me, 30, 10e3)) return; socket.to(cur).emit('typing', { channelId: cur, name: me }); });

  // ----- Sunucular -----
  socket.on('createServer', (arg, cb = () => {}) => {
    setTimeout(() => onbAward(me), 800);
    if (!me) return;
    if (limited('srv|' + me, 5, 3600e3)) return cb({ error: 'Bir saatte en fazla 5 sunucu kurabilirsin' });
    const opts = typeof arg === 'string' ? { name: arg } : (arg || {});
    const name = clean(opts.name, 40); if (!name) return cb({ error: 'Sunucu adı gerekli' });
    const tpl = TEMPLATES[opts.template] || TEMPLATES.bos;
    const s = {
      id: id(), name, icon: [...name][0].toUpperCase(), owner: me, members: [me], joinedAt: { [me]: Date.now() }, createdAt: Date.now(), setup: {}, roles: {}, customRoles: [], memberRoles: {}, bans: {}, timeouts: {}, invite: newInviteCode(),
      channels: [], template: opts.template in TEMPLATES ? opts.template : 'bos', sys: { ...SYS_YENI }
    };
    const finish = () => { db.servers.push(s); save(); pushServers([me]); cb(serverView(s, me)); };
    if (opts.discord) {
      const code = dcCode(opts.discord); if (!code) return cb({ error: 'Geçerli bir şablon linki ya da kodu yaz' });
      return dcFetch(code).then(t => {
        if (t.error) return cb(t);
        const c = dcConvert(t);
        Object.assign(s, { customRoles: c.roles, categories: c.categories, channels: c.channels, template: 'discord', discordTemplate: code });
        if (c.afk) s.afk = c.afk;
        if (c.sysCh) s.sys = { ...SYS_YENI, ch: c.sysCh };
        if (c.lockChannels) s.lockChannels = true;
        finish();
      }).catch(e => { console.error('Discord şablonu aktarılamadı', e); cb({ error: 'Şablon aktarılamadı, biraz sonra tekrar dene' }); });
    }
    for (const r of tpl.roles || []) s.customRoles.push({ id: id(), ...r });
    for (const c of tpl.channels) {
      const ch = { id: id(), name: c.n, type: c.v ? 'voice' : 'text' };
      if (c.cat) ch.category = c.cat; if (c.ro) ch.readonly = true; // migrateCats dönüştürür
      if (c.priv) { ch.private = true; ch.allow = s.customRoles.filter(r => c.priv.includes(r.name)).map(r => r.id); }
      s.channels.push(ch);
    }
    migrateCats(s);
    if (tpl.welcome) s.welcome = { enabled: true, message: tpl.welcome.message, rules: [...tpl.welcome.rules],
      channels: tpl.welcome.channels.map(([n, d]) => ({ id: s.channels.find(c => c.name === n)?.id, desc: d })).filter(x => x.id) };
    finish();
  });
  socket.on('discordTemplate', async (link, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' });
    const code = dcCode(link); if (!code) return cb({ error: 'Geçerli bir şablon linki ya da kodu yaz' });
    if (limited('dctpl|' + me, 20, 600e3)) return cb({ error: 'Çok fazla deneme, biraz bekle' });
    try { const t = await dcFetch(code); cb(t.error ? t : dcPreview(dcConvert(t), code)); }
    catch (e) { console.error('Şablon okunamadı', e); cb({ error: 'Şablon okunamadı, biraz sonra tekrar dene' }); }
  });
  // ----- Mevcut sunucuya şablon uygulama (sadece sahip) -----
  // Şablon uygulama / geri alma: sahip ya da "Yönetici" yetkisi olanlar
  const ownedServer = serverId => { const s = me && srvById(serverId); return s && (s.owner === me || can(s, me, 'administrator')) ? s : null; };
  const tplLoad = async (serverId, link, builtin) => {
    if (!ownedServer(serverId)) return { error: 'Şablonu sadece sunucu sahibi ve yöneticiler uygulayabilir' };
    if (builtin) {
      const c = builtinConvert(String(builtin)); if (!c) return { error: 'Şablon bulunamadı' };
      const s = ownedServer(serverId); s.categories ||= []; s.customRoles ||= []; s.memberRoles ||= {};
      return { s, code: 'kanka:' + builtin, c };
    }
    const code = dcCode(link); if (!code) return { error: 'Geçerli bir şablon linki ya da kodu yaz' };
    if (limited('dctpl|' + me, 20, 600e3)) return { error: 'Çok fazla deneme, biraz bekle' };
    const t = await dcFetch(code); if (t.error) return t;
    const s = ownedServer(serverId); if (!s) return { error: 'Sunucu bulunamadı' };
    s.categories ||= []; s.customRoles ||= []; s.memberRoles ||= {};
    return { s, code, c: dcConvert(t) };
  };
  socket.on('tplPreview', async ({ serverId, link, builtin } = {}, cb = () => {}) => {
    try { const r = await tplLoad(serverId, link, builtin); if (r.error) return cb(r); const m = dcMerge(r.s, r.c, me); cb({ name: r.c.name, ...m.diff, skipped: m.skipped }); }
    catch (e) { console.error('Şablon önizlenemedi', e); cb({ error: 'Şablon okunamadı, biraz sonra tekrar dene' }); }
  });
  socket.on('tplApply', async ({ serverId, link, builtin } = {}, cb = () => {}) => {
    try {
      const r = await tplLoad(serverId, link, builtin); if (r.error) return cb(r);
      const { s, code, c } = r, m = dcMerge(s, c, me);
      s.tplUndo = { t: Date.now(), code, customRoles: s.customRoles, categories: s.categories, channels: s.channels, afk: s.afk || null, lockChannels: !!s.lockChannels, added: m.added, welcome: s.welcome ? JSON.parse(JSON.stringify(s.welcome)) : null };
      Object.assign(s, { customRoles: m.roles, categories: m.categories, channels: m.channels, afk: m.afk });
      // Kanka şablonunun karşılama ekranı: sunucuda açık bir karşılama yoksa kurulur
      if (c.welcome && !s.welcome?.enabled) s.welcome = { enabled: true, message: c.welcome.message, rules: [...c.welcome.rules],
        channels: c.welcome.channels.map(([n, d]) => ({ id: s.channels.find(ch => ch.name === n)?.id, desc: d })).filter(x => x.id) };
      if (m.lockChannels) s.lockChannels = true;
      audit(s, me, 'Şablon uyguladı', `${c.name} · ${m.added.channels.length} oda, ${m.added.categories.length} kategori, ${m.added.roles.length} rol eklendi`);
      pushSrv(s); cb({ ok: true });
    } catch (e) { console.error('Şablon uygulanamadı', e); cb({ error: 'Şablon uygulanamadı, biraz sonra tekrar dene' }); }
  });
  socket.on('tplUndo', ({ serverId } = {}, cb = () => {}) => {
    const s = ownedServer(serverId), u = s?.tplUndo;
    if (!s) return cb({ error: 'Sadece sunucu sahibi ve yöneticiler geri alabilir' });
    if (!u || Date.now() - u.t > TPL_UNDO_MS) return cb({ error: 'Geri alınacak şablon yok' });
    const addedCh = new Set(u.added.channels), addedK = new Set(u.added.categories), addedR = new Set(u.added.roles);
    const now = new Set(s.channels.map(ch => ch.id)), oldIds = new Set(u.channels.map(ch => ch.id));
    const oldC = u.channels.filter(ch => now.has(ch.id)); // sonradan silinen oda geri gelmez, mesajları gitti
    // Şablonla eklenen odalardan içine mesaj yazılmış olanlar kalır
    const gone = s.channels.filter(ch => addedCh.has(ch.id) && !(msgRaw[ch.id] || []).length);
    if (!oldC.some(ch => ch.type === 'text')) { const i = gone.findIndex(ch => ch.type === 'text'); if (i >= 0) gone.splice(i, 1); }
    const extra = s.channels.filter(ch => !oldIds.has(ch.id) && !gone.includes(ch));
    const curK = new Map(s.categories.map(k => [k.id, k])), oldK = new Set(u.categories.map(k => k.id));
    s.categories = [...u.categories, ...s.categories.filter(k => !oldK.has(k.id) && !addedK.has(k.id))];
    const catIds = new Set(s.categories.map(k => k.id));
    for (const ch of extra) if (ch.cat && !catIds.has(ch.cat)) { if (ch.sync) { ch.perms = { ...(curK.get(ch.cat)?.perms || {}) }; ch.sync = false; } delete ch.cat; }
    const all = [...oldC, ...extra];
    s.channels = [...all.filter(ch => !ch.cat || !catIds.has(ch.cat)), ...s.categories.flatMap(k => all.filter(ch => ch.cat === k.id))];
    const curR = s.customRoles, oldR = new Set(u.customRoles.map(r => r.id));
    // Sahip değilsen: senden yüksek/eşit rollerin şimdiki hali kalır, geri alma kimseye "Yönetici" yetkisi geri getiremez
    const geri = s.owner === me ? r => r : r => { const c = curR.find(x => x.id === r.id);
      if (c && rankOf(s, me) <= 1000 - curR.indexOf(c)) return c;
      return (r.perms || []).includes('administrator') && !(c?.perms || []).includes('administrator') ? { ...r, perms: r.perms.filter(p => p !== 'administrator') } : r; };
    s.customRoles = [...u.customRoles.filter(r => !r.bot || curR.some(x => x.id === r.id)).map(geri), ...curR.filter(r => !oldR.has(r.id) && !addedR.has(r.id))];
    const live = new Set(s.customRoles.map(r => r.id));
    for (const n in s.memberRoles) { s.memberRoles[n] = s.memberRoles[n].filter(x => live.has(x)); if (!s.memberRoles[n].length) delete s.memberRoles[n]; }
    for (const x of [...s.channels, ...s.categories]) for (const t in x.perms || {}) if (addedR.has(t)) delete x.perms[t];
    s.afk = u.afk && s.channels.some(ch => ch.id === u.afk.ch) ? u.afk : null;
    if (u.lockChannels) s.lockChannels = true; else delete s.lockChannels;
    if ('welcome' in u) { if (u.welcome) s.welcome = u.welcome; else delete s.welcome; }
    for (const ch of gone) { delete db.messages[ch.id]; delete db.playlists[ch.id]; }
    if (gone.length) voiceKick(gone.map(ch => ch.id), null, 'Bulunduğun ses odası kaldırıldı');
    delete s.tplUndo;
    audit(s, me, 'Şablonu geri aldı', `${gone.length} oda kaldırıldı`);
    pushSrv(s); cb({ ok: true, kept: s.channels.filter(ch => addedCh.has(ch.id)).length });
  });

  socket.on('createChannel', ({ serverId, name, type, cat, private: priv } = {}, cb = () => {}) => {
    const s = srvById(serverId);
    if (!me || !s || !(s.public || s.members.includes(me))) return cb({ error: 'Yetkin yok' });
    if ((s.customRoles?.length || s.lockChannels) && !can(s, me, 'manageChannels')) return cb({ error: 'Oda açma yetkin yok' });
    if (!can(s, me, 'manageChannels')) { if (priv) return cb({ error: 'Gizli oda açmak için oda yönetme yetkin olmalı' }); if (limited('mkch|' + s.id + '|' + me, 5, 600e3)) return cb({ error: 'Çok hızlı oda açıyorsun, biraz bekle' }); }
    if (s.owner === me) setupOf(s).channels = true;
    // Çift istek (çift tıklama, ağ tekrarı): aynı kişi aynı adı aynı yere 4 sn içinde ikinci kez açamaz, ilki döner
    const dk = 'mkch2|' + s.id + '|' + me + '|' + (cat || '') + '|' + clean(name, 30).toLocaleLowerCase('tr') + '|' + type, dup = recentCreate.get(dk);
    if (dup && Date.now() - dup.at < 4000) { const c0 = s.channels.find(c => c.id === dup.id); if (c0) return cb(chView(s, c0, me, true)); }
    const r = addChannel(s, me, { name, type: ['voice', 'stage', 'forum'].includes(type) ? type : 'text', cat, priv }); if (r.error) return cb(r);
    recentCreate.set(dk, { at: Date.now(), id: r.c.id }); if (recentCreate.size > 500) for (const [k, v] of recentCreate) if (Date.now() - v.at > 4000) recentCreate.delete(k);
    cb(chView(s, r.c, me, true));
  });
  socket.on('discover', ({ q, cat } = {}, cb = () => {}) => {
    if (!me) return cb([]);
    q = clean(q, 60).toLocaleLowerCase('tr');
    const on = new Set(onlineNames()), W = { resmi: 60, partner: 55, yildiz: 50, dogrulanmis: 20, yukselen: 20, topluluk: 10 };
    const catCounts = {}, onAll = new Set();
    let voiceTotal = 0;
    const mapped = db.servers.filter(s => (s.public || s.discoverable) && !s.bans?.[me]).map(s => {
      const mem = membersOf(s), b = srvBadges(s);
      const srvCat = s.public ? 'Sohbet' : (CATS.includes(s.category) ? s.category : 'Diğer');
      catCounts[srvCat] = (catCounts[srvCat] || 0) + 1;
      let onlineCnt = 0;
      for (const n of mem) if (on.has(n)) { onlineCnt++; onAll.add(n); }
      const vSet = new Set();
      for (const c of (s.channels || [])) {
        if (!voiceLike(c.type)) continue;
        const rm = voice.get(c.id);
        if (rm) for (const u of rm.values()) vSet.add(u);
      }
      voiceTotal += vSet.size;
      return {
        id: s.id, name: s.name, icon: s.icon, iconImg: s.iconImg || null, banner: s.banner || null, bannerColor: s.bannerColor || null,
        description: s.description || (s.public ? 'Kanka Chat\'in resmi sunucusu. Duyurular, yenilikler ve sohbet.' : ''),
        category: srvCat, badges: b, members: mem.length, online: onlineCnt, voice: vSet.size,
        energyLevel: energyLevel(s), channelCount: (s.channels || []).filter(c => !c.priv).length,
        hasGate: !!(s.gate?.approval || (s.gate?.questions || []).filter(Boolean).length),
        createdAt: s.createdAt || 0, since: s.discoverAt || s.createdAt || 0, invite: s.invite, joined: s.public || s.members.includes(me),
        _w: b.reduce((a, x) => a + (W[x.id] || 0), 0),
      };
    });
    const list = mapped
      .filter(s => !cat || s.category === cat)
      .filter(s => !q || s.name.toLocaleLowerCase('tr').includes(q) || (s.description || '').toLocaleLowerCase('tr').includes(q))
      .sort((a, b) => b._w - a._w || b.voice - a.voice || b.online - a.online || b.members - a.members).slice(0, 400); // 60'ta kesilince yeni ve küçük sunucular keşifte hiç görünmüyordu
    cb({ list, cats: CATS, catCounts, totals: { servers: mapped.length, online: onAll.size, voice: voiceTotal } });
  });
  socket.on('acceptRules', (serverId, cb = () => {}, answers) => {
    if (typeof serverId === 'object' && serverId) { answers = serverId.answers; serverId = serverId.serverId; }
    const s = srvById(serverId);
    if (!me || !s || !membersOf(s).includes(me)) return cb({ error: 'Geçersiz' });
    if (s.accepted?.[me]) return cb({ ok: true });
    const g = s.gate || {}, qs = (g.questions || []).filter(Boolean);
    if (s.owner !== me && (qs.length || g.approval)) {
      const ans = qs.map((q, i) => clean(Array.isArray(answers) ? answers[i] : '', 300));
      if (ans.some(a => !a)) return cb({ error: 'Tüm soruları cevapla', needAnswers: true });
      if (g.approval && !isMod(s, me)) {
        if (s.applications?.[me]?.st === 'bekliyor') return cb({ ok: true, pending: true });
        if (limited('basvuru|' + me + '|' + s.id, 3, 3600e3)) return cb({ error: 'Çok fazla başvuru yaptın, biraz bekle' });
        (s.applications ||= {})[me] = { st: 'bekliyor', at: Date.now(), q: qs, a: ans, via: s.joinVia?.[me] || null };
        save(); pushServers([me, ...membersOf(s).filter(n => isMod(s, n))]);
        for (const n of membersOf(s).filter(n => isMod(s, n) && n !== me)) io.to('user:' + n).emit('toast', `📝 ${me}, ${s.name} sunucusuna katılmak için başvurdu`);
        return cb({ ok: true, pending: true });
      }
      if (qs.length) (s.applications ||= {})[me] = { st: 'onay', at: Date.now(), q: qs, a: ans, auto: true };
    }
    (s.accepted ||= {})[me] = Date.now();
    if (botOn(s, 'autorole') && s.bot.autorole.when === 'rules') autoRoleGive(s, me);
    save(); pushServers([me]); cb({ ok: true });
  });
  // ----- Davet linkleri -----
  socket.on('invList', (serverId, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Yetkin yok' });
    s.invites = (s.invites || []).filter(i => invValid(i) || Date.now() - (i.exp || i.at) < 7 * 864e5); // bitenler 7 gün listede kalır
    const via = Object.values(s.joinVia || {}).filter(v => v === 'ana').length;
    cb({ main: { code: s.invite, uses: via }, list: s.invites.map(invOut).reverse() });
  });
  socket.on('invCreate', ({ serverId, exp, max, temp } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Yetkin yok' });
    if (limited('invc|' + me, 30, 3600e3)) return cb({ error: 'Çok fazla link oluşturdun, biraz bekle' });
    if ((s.invites || []).filter(invValid).length >= 50) return cb({ error: 'En fazla 50 aktif davet linki olabilir; eskileri iptal et' });
    const E = [0, 1800, 3600, 21600, 43200, 86400, 604800], M = [0, 1, 5, 10, 25, 50, 100];
    const i = { code: newInviteCode(), by: me, at: Date.now(), exp: E.includes(+exp) && +exp ? Date.now() + exp * 1000 : null, max: M.includes(+max) ? +max : 0, uses: 0, temp: !!temp };
    (s.invites ||= []).push(i); audit(s, me, 'Davet linki oluşturdu', `${i.exp ? 'süreli' : 'süresiz'}${i.max ? `, ${i.max} kullanım` : ''}${i.temp ? ', geçici üyelik' : ''}`); save();
    cb({ ok: true, inv: invOut(i) });
  });
  socket.on('invRevoke', ({ serverId, code } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Yetkin yok' });
    const i = s.invites?.find(x => x.code === code); if (!i) return cb({ error: 'Link bulunamadı' });
    i.revoked = Date.now(); audit(s, me, 'Davet linkini iptal etti', code); save(); cb({ ok: true });
  });
  // ----- Güvenlik seviyesi ve katılım kapısı -----
  socket.on('secSave', ({ serverId, level, questions, approval } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s || s.public) return cb({ error: 'Yetkin yok' });
    const L = Math.max(0, Math.min(4, +level || 0)), qs = (Array.isArray(questions) ? questions : []).map(q => clean(q, 150)).filter(Boolean).slice(0, 3);
    s.secLevel = L; s.gate = qs.length || approval ? { questions: qs, approval: !!approval } : null;
    if (s.gate && !s.welcome?.enabled) s.welcome = { ...(s.welcome || { rules: [], channels: [] }), enabled: true, message: s.welcome?.message || `${s.name} sunucusuna hoş geldin!` };
    audit(s, me, 'Katılım güvenliğini değiştirdi', `seviye: ${SEC_LEVELS[L]}${qs.length ? `, ${qs.length} soru` : ''}${approval ? ', onaylı katılım' : ''}`);
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('joinApps', (serverId, cb = () => {}) => {
    const s = srvById(serverId); if (!s || !me || !isMod(s, me)) return cb({ error: 'Yetkin yok' });
    cb({ list: Object.entries(s.applications || {}).filter(([n, a]) => a.st === 'bekliyor' && s.members.includes(n)).map(([n, a]) => ({ name: n, at: a.at, q: a.q, a: a.a, via: a.via,
      createdAt: db.users[n]?.createdAt || null, email: !!db.users[n]?.email, tfa: !!db.users[n]?.tfa?.on })).sort((x, y) => x.at - y.at) });
  });
  socket.on('joinDecide', ({ serverId, name, ok, note } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!s || !me || !isMod(s, me)) return cb({ error: 'Yetkin yok' });
    const a = s.applications?.[name]; if (!a || a.st !== 'bekliyor') return cb({ error: 'Başvuru bulunamadı' });
    note = clean(note, 200); Object.assign(a, { st: ok ? 'onay' : 'ret', by: me, decidedAt: Date.now(), note });
    if (ok) {
      (s.accepted ||= {})[name] = Date.now(); if (botOn(s, 'autorole') && s.bot.autorole.when === 'rules') autoRoleGive(s, name);
      audit(s, me, 'Katılım başvurusunu onayladı', name); io.to('user:' + name).emit('toast', `✅ ${s.name} sunucusuna katılım başvurun onaylandı, artık yazabilirsin!`);
    } else {
      s.members = s.members.filter(n => n !== name); wipeMember(s, name); voiceKick(s.channels.map(c => c.id), name, 'Başvurun reddedildi');
      audit(s, me, 'Katılım başvurusunu reddetti', name + (note ? ': ' + note : '')); io.to('user:' + name).emit('toast', `${s.name} sunucusuna katılım başvurun kabul edilmedi${note ? ': ' + note : ''}`);
    }
    save(); pushServers([name, ...membersOf(s)]); cb({ ok: true });
  });
  socket.on('picksSave', ({ serverId, enabled, title, multi, options } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s || s.public) return cb({ error: 'Sunucuyu yönetme yetkin yok' });
    if (!can(s, me, 'manageRoles')) return cb({ error: 'Rolleri yönetme yetkin olmalı' });
    const old = new Map((s.picks?.options || []).map(o => [o.id, o])), opts = [];
    for (const o of (Array.isArray(options) ? options : []).slice(0, 10)) {
      const label = clean(o?.label, 40); if (!label) continue;
      const roles = [...new Set((Array.isArray(o.roles) ? o.roles : []).map(String))].slice(0, 5);
      for (const rid of roles) { const r = pickRole(s, rid); if (!r) return cb({ error: `"${label}" seçeneğindeki rol bulunamadı ya da yetkili bir rol. Seçeneklere sadece yetkisi olmayan roller bağlanabilir.` });
        if (s.owner !== me && !(rankOf(s, me) > 1000 - idxOf(s.customRoles, r))) return cb({ error: `"${r.name}" rolü senin rolünden yukarıda, onu bağlayamazsın` }); }
      // Bağlı kategoriler: seçeneği seçen bu kategorileri görür, seçmeyen görmez (rol yoksa seçenek adıyla otomatik açılır)
      const cats = [...new Set((Array.isArray(o.cats) ? o.cats : []).map(String))].filter(k => (s.categories || []).some(c => c.id === k)).slice(0, 10);
      if (!roles.length && cats.length) {
        const ex = (s.customRoles || []).find(r => !r.bot && !r.perms?.length && tplKey(r.name) === tplKey(label));
        if (ex) roles.push(ex.id);
        else { if ((s.customRoles || []).length >= MAX_ROLES) return cb({ error: 'Rol sınırına ulaşıldı, yeni rol açılamadı' });
          const r = { id: id(), name: label, color: '#99aab5', perms: [], hoist: false }; (s.customRoles ||= []).push(r); roles.push(r.id); }
      }
      if (!roles.length) return cb({ error: `"${label}" seçeneğine bir rol ya da en az bir kategori bağla` });
      opts.push({ id: old.has(o.id) ? o.id : id(), emoji: clean(o.emoji, 8), label, desc: clean(o.desc, 80), roles, ...(cats.length ? { cats } : {}) });
    }
    picksCatPerms(s, [...old.values()], opts);
    if (enabled && !opts.length) return cb({ error: 'En az bir seçenek ekle' });
    s.picks = { enabled: !!enabled, title: clean(title, 80) || 'Neyle ilgileniyorsun?', multi: multi !== false, options: opts };
    audit(s, me, 'İlgi alanı seçimini düzenledi', `${opts.length} seçenek${enabled ? '' : ' (kapalı)'}`); save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('picksSet', ({ serverId, ids } = {}, cb = () => {}) => {
    const s = srvById(serverId); if (!me || !s || s.public || !s.members.includes(me)) return cb({ error: 'Geçersiz' });
    if (limited('picks|' + me, 20, 60e3)) return cb({ error: 'Biraz yavaş, birazdan tekrar dene' });
    if (!picksApply(s, me, ids)) return cb({ error: 'Bu sunucuda ilgi alanı seçimi kapalı' });
    save(); pushServers(membersOf(s)); cb({ ok: true, picks: s.pickDone[me] });
  });
  socket.on('welcomeSave', ({ serverId, enabled, message, rules, channels } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Sunucuyu yönetme yetkin yok' });
    s.welcome = { enabled: !!enabled, message: clean(message, 500), rules: (rules || []).map(r => clean(r, 200)).filter(Boolean).slice(0, 10),
      channels: (channels || []).filter(c => s.channels.some(x => x.id === c?.id && x.type === 'text')).slice(0, 5).map(c => ({ id: c.id, desc: clean(c.desc, 60) })) };
    audit(s, me, 'Hoş geldin ekranını düzenledi'); save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('discoverySave', ({ serverId, discoverable, description, category } = {}, cb = () => {}) => {
    const s = permServer(serverId, 'manageServer'); if (!s) return cb({ error: 'Sunucuyu yönetme yetkin yok' });
    if (discoverable && !clean(description, 200)) return cb({ error: 'Keşfette görünmek için kısa bir açıklama yaz' });
    if (discoverable && !s.discoverable) s.discoverAt = Date.now(); // "Yeni" sıralaması: keşfe açıldığı an
    s.discoverable = !!discoverable; s.description = clean(description, 200); s.category = CATS.includes(category) ? category : null;
    audit(s, me, s.discoverable ? 'Sunucuyu keşfete açtı' : 'Keşif ayarlarını değiştirdi'); save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  // Mesajlardaki davet linkleri için kart bilgisi (Discord'daki gibi)
  socket.on('invitePeek', (codes, cb = () => {}) => {
    if (!me || !Array.isArray(codes)) return cb({});
    const on = new Set(onlineNames()), out = {};
    for (const code of codes.slice(0, 10)) {
      if (typeof code !== 'string' || code.length > 300) continue;
      if (blockedUntil('u:' + me) || blockedUntil('ip:' + ip) || limited('peek|' + me, 120, 600e3)) { out[code] = null; continue; }
      const fi = resolveInvite(code), sv = fi?.s;
      if (!fi?.vanity) { inviteGuard('u:' + me, !!sv); inviteGuard('ip:' + ip, !!sv); } // özel link aramaları (kankahq.com/isim) tahmin sayılmaz
      if (!sv || sv.bans?.[me]) { out[code] = null; continue; }
      const mem = membersOf(sv);
      out[code] = { id: sv.id, name: sv.name, icon: sv.icon, iconImg: sv.iconImg || null, banner: sv.banner || null, bannerColor: sv.bannerColor || null, badges: srvBadges(sv),
        description: (sv.description || '').slice(0, 140), invite: code, members: mem.length, online: mem.filter(n => on.has(n)).length, joined: !!sv.public || sv.members.includes(me) };
    }
    cb(out);
  });
  socket.on('resetInvite', (serverId, cb = () => {}) => {
    const sv = srvById(serverId);
    if (!me || !sv || sv.public || !can(sv, me, 'manageServer')) return cb({ error: 'Yetkin yok' });
    if (limited('reinv|' + me, 10, 3600e3)) return cb({ error: 'Çok sık yeniledin, biraz bekle' });
    sv.invite = newInviteCode(); audit(sv, me, 'Davet linkini yeniledi', 'eski link artık çalışmıyor'); save(); pushServers(sv.members);
    cb({ ok: true, invite: sv.invite });
  });
  socket.on('joinInvite', (code, cb = () => {}) => {
    setTimeout(() => onbAward(me), 800);
    if (!me) return cb({ error: 'Giriş yapmalısın' });
    if (blockedUntil('u:' + me) || blockedUntil('ip:' + ip)) return cb({ error: 'Çok fazla geçersiz davet denedin. Bir saat sonra tekrar dene.' });
    if (limited('join|' + me, 15, 600e3)) return cb({ error: 'Çok hızlı sunucuya katılıyorsun, biraz bekle' });
    const fi = resolveInvite(code), s = fi?.s, inv = fi?.inv;
    if (!fi?.vanity) { inviteGuard('u:' + me, !!s); inviteGuard('ip:' + ip, !!s); } // özel link (kankahq.com/isim) tahmin sayılmaz
    if (!s) return cb({ error: fi?.expired ? 'Bu davetin süresi dolmuş ya da kullanım sınırına ulaşmış' : 'Davet kodu geçersiz. Linki ya da kodu tam kopyaladığından emin ol.' });
    if (s.bans?.[me]) return cb({ error: 'Bu sunucudan yasaklandın' });
    if (!s.public && !s.members.includes(me)) { wipeMember(s, me); s.members.push(me); (s.joinedAt ||= {})[me] = Date.now(); if (s.partnerCamp && Date.now() >= s.partnerCamp.start && Date.now() <= s.partnerCamp.end) (s.partnerJoins ||= {})[me] ||= Date.now(); if (inv) { inv.uses = (inv.uses || 0) + 1; if (inv.temp) (s.temp ||= {})[me] = Date.now(); } (s.joinVia ||= {})[me] = inv ? inv.code : 'ana'; const ar = autoRoleOnJoin(s, me); if (s.id === db.devServer) devRoleSync(me); save(); pushServers(s.members); botWelcome(s, me, ar); sysJoin(s, me); botMember(s, me, 'join'); }
    cb(serverView(s, me, socket.data.uy === true));
  });

  socket.on('leaveServer', (serverId, cb = () => {}) => {
    const s = srvById(serverId);
    if (!me || !s || s.public) return cb({ error: 'Bu sunucudan ayrılamazsın' });
    if (s.owner === me && s.members.some(n => n !== me)) return cb({ error: 'Sunucunun sahibisin. Ayrılmadan önce Sunucu ayarları → Genel → Sahipliği devret, ya da sunucuyu sil.', owner: true });
    s.members = s.members.filter(n => n !== me); wipeMember(s, me); botMember(s, me, 'leave', { islem: 'ayrildi' });
    for (const c of s.channels.filter(c => c.ticket && !c.ticket.closedAt && c.ticket.by === me)) closeTicket(s, c, me);
    botBye(s, me);
    voiceKick(s.channels.map(c => c.id), me, 'Sunucudan ayrıldın');
    if (s.owner === me) s.owner = s.members[0] || null;
    if (!s.members.length) db.servers = db.servers.filter(x => x !== s);
    save(); pushServers([me, ...s.members]); cb({ ok: true });
  });

  // ----- Sesli odalar (WebRTC sinyalleşme) -----
  function leaveVoice() {
    if (!myVoice) return;
    const left = myVoice;
    const room = voice.get(left);
    if (room) { room.delete(socket.id); if (!room.size) voice.delete(left); }
    if (left.startsWith('call:')) { const c = left.slice(5); if (voice.get(left)) callAloneWatch(c); else callEnded(c); }
    socket.to('v:' + left).emit('voiceLeft', socket.id);
    socket.leave('v:' + myVoice);
    voiceMedia.delete(socket.id); voiceFlags.delete(socket.id); delete socket.data.vold;
    dinleCikti(left, me);
    { const st = stage.get(myVoice); if (st && ![...(voice.get(myVoice)?.values() || [])].includes(me)) { st.speakers.delete(me); st.hands.delete(me); io.to('v:' + myVoice).emit('stage', { ch: myVoice, ...stageView(myVoice) }); } }
    myVoice = null;
    pushVoice();
  }
  socket.on('voiceJoin', (chId, cb = () => {}) => joinVoice(chId, typeof cb === 'function' ? cb : () => {}, null));
  // Sunucu güncellendikten sonra: aynı kişi yeni bağlantıyla odasına sessizce döner, diğerleri eski bağlantıyı yeni kimliğe taşır
  socket.on('voiceRejoin', ({ ch, old } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return;
    if (typeof ch !== 'string' || typeof old !== 'string' || old.length > 40 || myVoice) return cb({ error: 'geçersiz' });
    // Sunucu yeni açıldıysa (güncelleme) eski bağlantılar karşı tarafta duruyor: kesintisiz dönüş olur. Değilse sadece yeri tutulan dönebilir;
    // yeri bırakılmışsa karşı taraf bağlantıyı kapatmıştır, istemci baştan girsin (yoksa ses gelmeyen ölü bağlantı kalıyordu).
    if (Date.now() - BOOT_AT > REKEY_ACILIS && vGhost.get(old)?.name !== me) return cb({ error: 'yeniden', yeniden: true });
    joinVoice(ch, cb, old);
  });
  // ---- Kesintisiz güncelleme (masaüstü 1.2.19+): yeni sürüm gizli pencerede açılır ve sesi devralır ----
  // Aynı kişinin yeni sayfası eskisini atmadan aynı odaya girer, karşı taraf yeni bağlantıyı kurar (giriş sesi çalmaz). Devir bitince
  // (voiceDevirTamam) eski bağlantı odadan sessizce çıkar (önce 'voiceDevir', yeni istemciler çıkış sesi çalmaz). Aramalar devredilmez.
  socket.on('voiceDevral', ({ ch, eski } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return;
    if (!me || typeof ch !== 'string' || ch.startsWith('call:') || typeof eski !== 'string' || eski.length > 40 || eski === socket.id || myVoice) return cb({ error: 'geçersiz' });
    const room = voice.get(ch), f = findChannel(ch);
    if (!f || room?.get(eski) !== me || (online.get(eski) !== me && !vGhost.has(eski))) return cb({ error: 'devredilecek ses yok' });
    { const e = voiceDeny(ch, false, true); if (e) return cb({ error: e }); }
    const peers = [...room].filter(([sid]) => sid !== eski).map(([sid, name]) => ({ sid, name, media: voiceMedia.get(sid) || null }));
    room.set(socket.id, me); myVoice = ch; socket.join('v:' + ch); socket.data.devirEski = eski;
    if (voiceFlags.has(eski)) voiceFlags.set(socket.id, voiceFlags.get(eski));
    socket.to('v:' + ch).emit('voiceJoined', { sid: socket.id, name: me, devir: true });
    pushVoice();
    cb({ peers, stage: f.c.type === 'stage' ? stageView(ch) : null, srvMuted: srvMuted.has(f.s.id + '|' + me), srvDeaf: srvDeaf.has(f.s.id + '|' + me) });
  });
  socket.on('voiceDevirTamam', (_, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const eski = socket.data.devirEski; delete socket.data.devirEski;
    if (!eski || !myVoice) return cb({ error: 'devir yok' });
    socket.to('v:' + myVoice).emit('voiceDevir', { eski, sid: socket.id, name: me });
    const os = io.sockets.sockets.get(eski);
    if (os?.data.sesBirak) os.data.sesBirak(); // eski sayfa odadan çıkar (karşı tarafa voiceLeft gider)
    else { // eski bağlantı zaten kopmuş, yeri tutuluyorsa bırak
      const g = vGhost.get(eski); if (g) { clearTimeout(g.t); vGhost.delete(eski); }
      const r = voice.get(myVoice); if (r?.get(eski) === me) { r.delete(eski); io.to('v:' + myVoice).emit('voiceLeft', eski); }
      voiceMedia.delete(eski); voiceFlags.delete(eski); pushVoice();
    }
    cb({ ok: true });
  });
  socket.data.sesBirak = () => { if (!myVoice) return; leaveVoice(); socket.emit('voiceDevredildi'); };
  // Sesli odaya girme izni: hata metni ya da null. consume=false iken yetkili taşıma izni (voicePass) harcanmaz (ön kontrol için)
  function voiceDeny(chId, consume, devir) {
    const isCall = typeof chId === 'string' && chId.startsWith('call:');
    const f = isCall ? null : findChannel(chId);
    if (!me) return 'Erişim yok';
    if (isCall && chatMinorBlock(me, chId.slice(5))) return chatMinorBlock(me, chId.slice(5));
    if (isCall ? !canAccess(me, chId.slice(5)) || !isPrivateChat(chId.slice(5)) : (!f || !voiceLike(f.c.type) || !(f.s.public || f.s.members.includes(me)) || f.s.bans?.[me] || !seesChannel(f.s, f.c, me))) return 'Erişim yok';
    const pass = voicePass.get(socket.id), passOk = !!(f && pass && pass.ch === chId && pass.until >= Date.now()); // yetkili taşıdı
    if (f && !chPerm(f.s, f.c, me, 'connect') && !passOk) return 'Bu sesli odaya bağlanma iznin yok';
    if (f && timedOut(f.s, me)) return 'Susturulduğun için sesli odalara giremezsin';
    if (f && !f.s.public && f.s.welcome?.enabled && f.s.owner !== me && !f.s.accepted?.[me]) return f.s.applications?.[me]?.st === 'bekliyor' ? 'Katılım başvurun onay bekliyor' : 'Önce sunucu kurallarını kabul etmelisin';
    { const sb = f && secBlock(f.s, me); if (sb) return sb; }
    // dolu oda: sahip, oda yönetimi ya da üye taşıma yetkisi olan (Discord'daki gibi) ve yetkilinin taşıdığı kişi yine girer
    if (f?.c.limit && myVoice !== chId && !passOk && !devir && [...(voice.get(chId) || new Map())].filter(([sid, n]) => !(n === me && vGhost.has(sid))).length >= f.c.limit && !can(f.s, me, 'manageChannels') && !can(f.s, me, 'voiceMove') && f.s.owner !== me) return `Oda dolu (${f.c.limit}/${f.c.limit})`;
    if (passOk && consume) voicePass.delete(socket.id);
    return null;
  }
  // İstemci mikrofonu açmadan önce sorar: izin yoksa mikrofona hiç dokunulmaz
  socket.on('voiceCan', (chId, cb = () => {}) => { if (typeof cb === 'function') cb({ error: voiceDeny(chId, false) }); });
  function joinVoice(chId, cb, old) {
    const isCall = typeof chId === 'string' && chId.startsWith('call:');
    const f = isCall ? null : findChannel(chId);
    { const e = voiceDeny(chId, true); if (e) return cb({ error: e }); }
    leaveVoice();
    if (old) { const g = vGhost.get(old); // aynı kişi kopup döndü: tutulan yeri devral (karşı taraf "ayrıldı" görmedi, bağlantı sürüyor)
      if (g && g.name === me) { clearTimeout(g.t); vGhost.delete(old);
        const r0 = voice.get(g.ch); if (r0) { r0.delete(old); if (!r0.size) voice.delete(g.ch); }
        if (g.ch !== chId) io.to('v:' + g.ch).emit('voiceLeft', old);
        else { for (const M of [voiceFlags, voiceMedia, liveMeta]) if (M.has(old)) { M.set(socket.id, M.get(old)); M.delete(old); } }
      } }
    // Aynı hesap başka cihazda seste kalmasın (telefondan girince bilgisayardaki ses düşer, Discord'daki gibi)
    if (!old) { const mine = [...voice].filter(([, r]) => [...r].some(([sid, n]) => n === me && sid !== socket.id)).map(([c]) => c); if (mine.length) voiceKick(mine, me, 'Başka bir cihazdan sese bağlandın'); }
    const room = voice.get(chId) || new Map();
    const peers = [...room].map(([sid, name]) => ({ sid, name, media: voiceMedia.get(sid) || null, old: io.sockets.sockets.get(sid)?.data?.vold || null }));
    room.set(socket.id, me); voice.set(chId, room);
    if (old) socket.data.vold = old;
    if (isCall) {
      const c = chId.slice(5), s = callSessOf(c);
      if (!s.by) { s.by = me; if (!old) callMsg(c, { state: 'start', by: me }); }
      s.max = Math.max(s.max, room.size); s.names.add(me);
      callAloneWatch(c);
    }
    if (!old) onbFlag(me, 'voice');
    socket.to('v:' + chId).emit(old ? 'voiceRekey' : 'voiceJoined', { sid: socket.id, name: me, old });
    myVoice = chId; socket.join('v:' + chId);
    pushVoice();
    cb({ peers, stage: f?.c.type === 'stage' ? stageView(chId) : null, srvMuted: !!f && srvMuted.has(f.s.id + '|' + me), srvDeaf: !!f && srvDeaf.has(f.s.id + '|' + me) });
    if (!old) sbEntryPlay(chId);
    if (f && srvMuted.has(f.s.id + '|' + me)) socket.emit('srvMute', { on: true });
    if (f && srvDeaf.has(f.s.id + '|' + me)) socket.emit('srvDeaf', { on: true });
  }
  socket.on('voiceLeave', leaveVoice);
  // ----- Kanka Wrapped (yıl özeti) -----
  // Yıl sonunda (31 Aralık, Türkiye saati) herkese açılır; site yöneticileri "şimdiye kadar" önizlemesini her zaman görebilir.
  socket.on('wrapped', ({ year, server } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (!STAT.on()) return cb({ error: 'Yıl özeti şu an hazırlanamıyor' });
    if (limited('wr|' + me, 20, 60e3)) return cb({ error: 'Biraz bekle' });
    const now = new Date(Date.now() + 3 * 3600e3), cy = now.getUTCFullYear(), y = Number.isInteger(year) ? year : cy;
    const open = y < cy || (now.getUTCMonth() === 11 && now.getUTCDate() >= 31), preview = !open && siteAdmin(me);
    if (y > cy || y < 2026 || (!open && !preview)) return cb({ error: `${y} özetin 31 Aralık'ta açılacak`, opensAt: `${y}-12-31` });
    const A = STAT.all(server ? '#' + server : me, y), top = (pre, n = 5, f = x => x) => Object.entries(A).filter(([k]) => k.startsWith(pre)).map(([k, v]) => ({ k: k.slice(pre.length), v: Math.round(v) })).sort((a, b) => b.v - a.v).map(f).filter(Boolean).slice(0, n);
    const chName = id => { const f = findChannel(id); return f ? { id, ad: f.c.name, sv: f.s.name } : null; };
    const svName = id => { const s = srvById(id); return s && s.members.includes(me) ? { id, ad: s.name, simge: s.icon || null, simgeImg: s.iconImg || null } : null; };
    const hours = Array.from({ length: 24 }, (_, h) => Math.round(A[(server ? 'h:' : 'msgh:') + h] || 0));
    const peak = hours.indexOf(Math.max(...hours)), totalH = hours.reduce((a, b) => a + b, 0), night = totalH ? Math.round(hours.slice(0, 5).reduce((a, b) => a + b, 0) / totalH * 100) : 0;
    if (server) {
      const s = srvById(server); if (!s || !s.members.includes(me) || s.public) return cb({ error: 'Bu sunucunun özetini göremezsin' });
      const mem = {}; for (const [k, v] of Object.entries(A)) { const m = /^(m|v):(.+)$/.exec(k); if (m && s.members.includes(m[2])) mem[m[2]] = (mem[m[2]] || 0) + (m[1] === 'm' ? v * 2 : v); }
      return cb({ ok: true, year: y, preview, server: { id: s.id, ad: s.name, simge: s.icon || null, simgeImg: s.iconImg || null, uye: humans(s.members).length },
        msg: Math.round(A.msg || 0), ses: Math.round((A.vs || 0) / 60), peak, hours,
        uyeler: Object.entries(mem).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n]) => n),
        odalar: top('ch:', 3, x => { const c = chName(x.k); return c && { ...c, v: x.v }; }), sesOdalari: top('vch:', 3, x => { const c = chName(x.k); return c && { ...c, v: Math.round(x.v / 60) }; }),
        emoji: top('em:', 5) });
    }
    const vsMin = A.vs || 0;
    const kanka = {}; for (const [k, v] of Object.entries(A)) { const m = /^(vk|dm):(.+)$/.exec(k); if (m && db.users[m[2]] && !db.users[m[2]].bot) kanka[m[2]] = (kanka[m[2]] || 0) + (m[1] === 'vk' ? v : v * 3); }
    const arena = top('ar:', 20).filter(x => x.k.endsWith(':o')).map(x => ({ oyun: x.k.slice(0, -2), oynadi: x.v, kazandi: Math.round(A['ar:' + x.k.slice(0, -2) + ':w'] || 0) }));
    const pct = STAT.rankPct(y, 'vs', vsMin);
    const d = { ok: true, year: y, preview, me: { ad: me, gorunen: u.displayName || me },
      ses: Math.round(vsMin / 60 * 10) / 10, sesDk: Math.round(vsMin), sesYuzde: pct,
      kankalar: Object.entries(kanka).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, v]) => ({ ad: n, dk: Math.round(A['vk:' + n] || 0), msg: Math.round(A['dm:' + n] || 0) })),
      odalar: top('vch:', 3, x => { const c = chName(x.k); return c && { ...c, dk: x.v }; }),
      sunucular: (() => { const m = {}; for (const [k, v] of Object.entries(A)) { const r = /^(vsv|msgsv):(.+)$/.exec(k); if (r) m[r[2]] = (m[r[2]] || 0) + (r[1] === 'vsv' ? v : v * 2); } return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([id]) => svName(id)).filter(Boolean).slice(0, 3); })(),
      muzikDk: Math.round(A.mz || 0), sanatcilar: top('ma:', 5), sarkilar: top('ms:', 5, x => { const i = x.k.indexOf(' — '); return { sanatci: x.k.slice(0, i), ad: x.k.slice(i + 3), dk: x.v }; }),
      oyunDk: Math.round(A.oy || 0), oyunlar: top('og:', 5), arena, arenaGalibiyet: arena.reduce((a, b) => a + b.kazandi, 0),
      emoji: top('em:', 5), msg: Math.round(A.msg || 0), peak, hours, night, gun: Math.round(A.gun || 0), seri: u.streak?.best || 0 };
    // Yılın kişiliği
    const P = [[d.night >= 25 && d.msg >= 50, ['🦉', 'Gece Kuşu', 'Herkes uyurken sen sohbetin ortasındaydın']], [pct != null && pct <= 10 && vsMin >= 600, ['🎧', 'Ses Canavarı', 'Seste en çok kalanların arasındasın']],
      [d.arenaGalibiyet >= 10, ['🏆', 'Arena Efsanesi', 'Arena\'da rakip tanımadın']], [d.muzikDk >= 1200 && d.muzikDk >= d.oyunDk, ['🎵', 'Kankaların DJ\'i', 'Müziksiz bir an bile geçirmedin']],
      [d.oyunDk >= 1200, ['🎮', 'Oyun Kurdu', 'Bilgisayarın başından kalkmadın']], [d.msg >= 1000, ['💬', 'Geveze', 'Mesaj kutusu senden sorulur']], [d.kankalar.length >= 3, ['🤝', 'Sosyal Kelebek', 'Kankasız bir gün yok']], [true, ['🌱', 'Yeni Kanka', 'Bu daha başlangıç, seneye daha çok']]];
    d.kisilik = P.find(([c]) => c)[1];
    cb(d);
  });
  // ----- Kanka Arena -----
  let arWatchCh = null;
  const arLeaveRoom = () => { const cur = arenaSocks.get(socket.id); if (cur) { socket.leave('ar:' + cur); arenaSocks.delete(socket.id); } };
  socket.on('arenaWatch', ({ ch } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    if (arWatchCh) socket.leave('arch:' + arWatchCh); arWatchCh = null;
    const f = typeof ch === 'string' ? findChannel(ch) : null; if (!me || !f || !voiceLike(f.c.type) || !seesChannel(f.s, f.c, me) || !(f.s.public || f.s.members.includes(me))) return cb({ lobbies: [] });
    arWatchCh = ch; socket.join('arch:' + ch);
    cb({ lobbies: [...arenas.values()].filter(L => L.ch === ch).map(arenaSummary) });
  });
  socket.on('arenaCreate', ({ game } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const E = ARENA_GAMES[game];
    if (!me || !E) return cb({ error: 'Böyle bir oyun yok' });
    const f = myVoice && !myVoice.startsWith('call:') ? findChannel(myVoice) : null;
    if (!f) return cb({ error: 'Arena lobisi açmak için bir sunucunun sesli odasına katıl' });
    if (!chPerm(f.s, f.c, me, 'apps') || timedOut(f.s, me)) return cb({ error: 'Bu odada oyun açma iznin yok' });
    if (limited('arc|' + me, 8, 300e3)) return cb({ error: 'Çok hızlı lobi açıyorsun, biraz bekle' });
    if ([...arenas.values()].filter(L => L.ch === f.c.id).length >= 8) return cb({ error: 'Bu odada çok fazla lobi var. Birine katıl ya da bitmesini bekle.' });
    for (const L of [...arenas.values()]) if (L.players.includes(me) && L.state !== 'play') arenaDrop(L, me);
    if ([...arenas.values()].some(L => L.state === 'play' && L.st.ps.includes(me))) return cb({ error: 'Zaten bir oyundasın' });
    const L = { id: id(), ch: f.c.id, sv: f.s.id, game, host: me, players: [me], state: 'lobby', at: Date.now() };
    arenas.set(L.id, L);
    // odanın sohbetine davet kartı
    const u = db.users[me], list = (db.messages[L.ch] ||= []);
    const msg = { id: id(), author: me, color: u.color, time: Date.now(), kind: 'arena', reactions: {}, arena: { id: L.id, game, ad: E.ad, emoji: E.emoji, max: E.max, min: E.min, state: 'lobby', players: [me] } };
    list.push(msg); if (list.length > 2000) list.shift(); L.msg = msg.id; save();
    io.to(L.ch).emit('message', { channelId: L.ch, msg });
    arLeaveRoom(); socket.join('ar:' + L.id); arenaSocks.set(socket.id, L.id);
    arenaPush(L); arenaPushCh(L.ch); cb({ ok: true, lobby: arenaView(L, me) });
  });
  socket.on('arenaOpen', ({ id: lid } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const L = arenas.get(lid); if (!me || !L) return cb({ error: 'Bu lobi kapanmış' });
    const f = findChannel(L.ch); if (!f || !seesChannel(f.s, f.c, me) || !(f.s.public || f.s.members.includes(me))) return cb({ error: 'Bu lobiyi göremezsin' });
    arLeaveRoom(); socket.join('ar:' + L.id); arenaSocks.set(socket.id, L.id);
    cb({ ok: true, lobby: arenaView(L, me) }); setTimeout(() => arenaPush(L), 50); // izleyici sayısı güncellensin
  });
  socket.on('arenaClose', () => { const lid = arenaSocks.get(socket.id); arLeaveRoom(); const L = arenas.get(lid); if (L) arenaPush(L); });
  socket.on('arenaJoin', ({ id: lid } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const L = arenas.get(lid); if (!me || !L) return cb({ error: 'Bu lobi kapanmış' });
    const E = ARENA_GAMES[L.game];
    if (L.players.includes(me)) return cb({ ok: true });
    if (L.state === 'play') return cb({ error: 'Oyun başladı, bitince katılabilirsin. Şimdilik izleyebilirsin.' });
    if (myVoice !== L.ch) return cb({ error: 'Katılmak için önce bu sesli odaya gir', needVoice: L.ch });
    if (L.players.length >= E.max) return cb({ error: 'Lobi dolu' });
    if ([...arenas.values()].some(x => x.state === 'play' && x.st.ps.includes(me))) return cb({ error: 'Zaten bir oyundasın' });
    for (const x of [...arenas.values()]) if (x !== L && x.players.includes(me)) arenaDrop(x, me);
    L.players.push(me); arLeaveRoom(); socket.join('ar:' + L.id); arenaSocks.set(socket.id, L.id);
    arenaPush(L); arenaPushCh(L.ch); arenaCardUpdate(L); cb({ ok: true });
  });
  socket.on('arenaLeave', ({ id: lid } = {}, cb = () => {}) => { const L = arenas.get(lid); if (L && me && L.players.includes(me)) arenaDrop(L, me, 'Ayrıldı'); typeof cb === 'function' && cb({ ok: true }); });
  socket.on('arenaKick', ({ id: lid, name } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const L = arenas.get(lid); if (!L || L.host !== me || name === me || L.state === 'play' || !L.players.includes(name)) return cb({ error: 'Yapılamadı' });
    arenaDrop(L, name, 'Lobiden çıkarıldı'); io.to('user:' + name).emit('arenaNote', { id: L.id, text: 'Lobiden çıkarıldın' }); cb({ ok: true });
  });
  socket.on('arenaStart', ({ id: lid } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const L = arenas.get(lid); if (!L || L.host !== me) return cb({ error: 'Sadece lobiyi açan başlatabilir' });
    const E = ARENA_GAMES[L.game]; if (L.state === 'play') return cb({ error: 'Oyun zaten başladı' });
    if (L.players.length < E.min) return cb({ error: `En az ${E.min} oyuncu gerekli` });
    arenaStart(L); cb({ ok: true });
  });
  socket.on('arenaMove', ({ id: lid, mv } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const L = arenas.get(lid); if (!L || !me) return cb({ error: 'Lobi bulunamadı' });
    if (limited('arm|' + me, 12, 3e3)) return cb({ error: 'Çok hızlı' });
    const err = arenaMove(L, me, mv && typeof mv === 'object' ? mv : {}); cb(err ? { error: err } : { ok: true });
  });
  let arInT = 0, arInN = 0; // oyun girdisi: saniyede en çok 150 (fazlası sessizce atlanır, bağlantı kesilmez)
  socket.on('arenaIn', ({ id: lid, ...inp } = {}) => { const now = Date.now(); if (now - arInT > 1000) { arInT = now; arInN = 0; } if (++arInN > 150) return; const L = arenas.get(lid); if (!L || L.state !== 'play' || !me) return; const E = ARENA_GAMES[L.game]; if (E.rt) E.input(L.st, me, inp); });
  socket.on('arenaRematch', ({ id: lid } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    const L = arenas.get(lid); if (!L || L.state !== 'end' || !me) return cb({ error: 'Rövanş yapılamaz' });
    if (!L.players.includes(me)) { if (myVoice !== L.ch) return cb({ error: 'Önce bu sesli odaya gir', needVoice: L.ch }); if (L.players.length >= ARENA_GAMES[L.game].max) return cb({ error: 'Lobi dolu' }); L.players.push(me); arLeaveRoom(); socket.join('ar:' + L.id); arenaSocks.set(socket.id, L.id); }
    L.rematch = [...new Set([...(L.rematch || []), me])];
    const E = ARENA_GAMES[L.game], ready = L.players.filter(n => arenaInVoice(L.ch, n));
    if (ready.length >= E.min && ready.every(n => L.rematch.includes(n))) { L.players = ready; arenaStart(L); } else { arenaPush(L); arenaPushCh(L.ch); }
    cb({ ok: true });
  });
  socket.on('arenaTop', ({ game } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; if (!me) return cb({ error: 'Giriş yap' });
    const mine = db.users[me]?.arena || {};
    if (game && ARENA_GAMES[game]) {
      const list = Object.values(db.users).filter(u => u.arena?.[game]?.p && !u.bot).map(u => ({ name: u.name, ...u.arena[game] })).sort((a, b) => b.r - a.r || b.w - a.w);
      const i = list.findIndex(x => x.name === me);
      return cb({ game, list: list.slice(0, 50), me: mine[game] || null, myRank: i >= 0 ? i + 1 : null });
    }
    const all = arenaOverall(), i = all.findIndex(x => x.name === me);
    cb({ list: all.slice(0, 50), me: mine, myRank: i >= 0 ? i + 1 : null, champs: [...arenaChampions()] });
  });
  socket.on('disconnect', () => { arenaSocks.delete(socket.id); });
  // ----- Sunucu etiketi -----
  socket.on('tagSet', (sid, cb = () => {}) => {
    if (typeof cb !== 'function') return; const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (limited('tagset|' + me, 15, 3600e3)) return cb({ error: 'Etiketini çok sık değiştirdin, biraz bekle' });
    if (sid == null) { delete u.tag; save(); pushUsers(); return cb({ ok: true, tag: null }); }
    const s = srvById(sid); if (!TAG.canUse(me, s)) return cb({ error: 'Bu sunucunun etiketini takamazsın' });
    u.tag = s.id; (db.tagStats ||= {})[s.id] = (db.tagStats[s.id] || 0) + 1; save(); pushUsers(); cb({ ok: true, tag: s.id });
  });
  socket.on('srvTagSave', ({ serverId, t, i, c, st, fx, on } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const s = srvById(serverId);
    if (!me || !s || !(s.owner === me || can(s, me, 'manageServer') || (s.public && siteAdmin(me)))) return cb({ error: 'Yetkin yok' });
    if (!TAG.allowedServer(s)) return cb({ error: 'Sunucu etiketi şimdilik test aşamasında, sadece Kanka HQ\'da açık' });
    const txt = String(t ?? s.tag?.t ?? '').trim().toLocaleUpperCase('tr').replace(/\s+/g, '');
    if (!/^[A-Z0-9ÇĞİÖŞÜ]{2,4}$/u.test(txt)) return cb({ error: 'Etiket 2-4 harf ya da rakam olmalı' });
    BAD_RE.lastIndex = 0; const bad = BAD_RE.test(txt); BAD_RE.lastIndex = 0; if (bad) return cb({ error: 'Bu etiket uygun değil' });
    if (s.id !== 's1' && TAG_RESERVED.includes(txt)) return cb({ error: 'Bu etiket Kanka\'ya ayrılmış' });
    const freeAll = tagAllFree(s, me), en = energyTotal(s);
    const pxCost = tagPxCost(i);
    if (pxCost !== null && !freeAll && en < pxCost) return cb({ error: `Bu piksel rozet paketi için sunucuda en az ${pxCost} Energy gerekli (şu an ${en})` });
    const icon = (pxCost !== null || TAG_ICONS.includes(i)) ? i : s.tag?.i || TAG_ICONS[0];
    const col = TAG_COLORS.includes(c) ? c : s.tag?.c || TAG_COLORS[0];
    const style = TAG_STYLES.includes(st) ? st : (TAG_STYLES.includes(s.tag?.st) ? s.tag.st : 'soft');
    const effect = TAG_FX.includes(fx) ? fx : (TAG_FX.includes(s.tag?.fx) ? s.tag.fx : 'none');
    if (style !== 'soft' && !freeAll && en < 2) return cb({ error: 'Özel etiket çerçeve stilleri için sunucuda en az 2 Energy gerekli' });
    if (effect !== 'none' && !freeAll && en < 2) return cb({ error: 'Canlı etiket mikro-efektleri için sunucuda en az 2 Energy gerekli' });
    const changed = !s.tag || s.tag.t !== txt || s.tag.i !== icon || s.tag.c !== col || (s.tag.st || 'soft') !== style || (s.tag.fx || 'none') !== effect;
    if (changed && s.tag?.at && Date.now() - s.tag.at < 864e5 && !siteAdmin(me)) return cb({ error: 'Etiketi günde bir kez değiştirebilirsin' });
    s.tag = { t: txt, i: icon, c: col, st: style, fx: effect, on: on === undefined ? s.tag?.on ?? true : !!on, at: changed ? Date.now() : s.tag?.at || Date.now(), by: me };
    audit(s, me, 'Sunucu etiketini değiştirdi', `${icon.startsWith('px:') ? '[' + icon.slice(3) + ']' : icon} ${txt}${s.tag.on ? '' : ' (kapalı)'}`);
    save(); pushServers(membersOf(s)); TAG.push(); cb({ ok: true, tag: s.tag });
  });
  // Etikete tıklayınca açılan kart
  // Kanka Spark & Energy
  socket.on('sparkMe', (_, cb = () => {}) => { if (!me) return cb({ error: 'Giriş yap' }); const u = db.users[me]; if (u.spark && !sparkOn(u)) sparkExpire(u); else if (u.spark && sparkCredit(u)) save();
    cb({ ...sparkView(u), perMonth: SPARK_PER_MONTH, bonusEvery: SPARK_BONUS_EVERY, levels: ENERGY_LV, perks: ENERGY_PERKS.map(p => p?.items || []),
      playHazir: playReady(), playUrun: PLAY_SPARK[0], playHesap: playAcct(me), play: !!u.spark?.play, playYenile: u.spark?.play ? db.playSubs?.[u.spark.play]?.yenile !== false : null,
      appleHazir: appleReady(), appleUrun: APPLE_SPARK[0], appleHesap: appleAcct(me), apple: !!u.spark?.apple, appleYenile: u.spark?.apple ? db.appleSubs?.[u.spark.apple]?.yenile !== false : null }); });
  socket.on('energyInfo', ({ serverId } = {}, cb = () => {}) => { const s = srvById(serverId); if (!me || !s || !s.members.includes(me)) return cb({ error: 'Sunucu bulunamadı' }); cb(energyView(s, me)); });
  socket.on('energyMove', ({ serverId, n = 1, pull } = {}, cb = () => {}) => {
    const s = srvById(serverId), u = db.users[me];
    if (!me || !s || !s.members.includes(me)) return cb({ error: 'Bu sunucunun üyesi değilsin' });
    if (s.public) return cb({ error: 'Herkese açık topluluk sunucularına Energy gönderilmez' });
    if (!sparkOn(u)) return cb({ error: 'Energy göndermek için Kanka Spark gerekli' });
    if (limited('energy|' + me, 20, 60e3)) return cb({ error: 'Biraz yavaş: dakikada en fazla 20 işlem' });
    n = Math.max(1, Math.min(50, parseInt(n) || 1)); const before = energyLevel(s);
    const moved = energyMove(u, s, pull ? -n : n);
    if (!moved) return cb({ error: pull ? 'Bu sunucuda geri çekilecek Energy\'n yok' : 'Boşta Energy\'n yok. Önce başka bir sunucudan geri çek.' });
    audit(s, me, pull ? `Energy'yi geri çekti (${moved})` : `Sunucuya Energy gönderdi (${moved})`);
    const after = energyLevel(s); save(); pushServers(membersOf(s));
    if (!pull) { const ch = s.channels.find(c => c.id === s.bot?.welcome?.ch) || s.channels.find(c => (c.type || 'text') === 'text' && !everyoneDenied(ovOf(s, c), 'send'));
      if (ch) botPost(ch.id, { title: after > before ? `⚡ Energy Level ${after}!` : '⚡ Energy geldi!', tone: 'good', text: `${me} sunucuya ${moved} Energy gönderdi. Total Energy: ${energyTotal(s)}${after > before ? `. Sunucu Energy Level ${after}'e çıktı, yeni ayrıcalıklar açıldı 🎉` : ''}` }); }
    cb({ ok: true, moved, server: energyView(s, me), me: sparkView(u), levelUp: after > before, levelDown: after < before });
  });
  // Spark (yakında gelecek artı paket): bekleme listesi
  socket.on('playBuy', async ({ token } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' }); if (limited('playbuy|' + me, 20, 60e3)) return cb({ error: 'Biraz bekle' });
    token = String(token || ''); if (!token || token.length > 400) return cb({ error: 'Geçersiz satın alma' });
    if (!playReady()) return cb({ error: 'Satın alma doğrulaması henüz açık değil. Ödemen alınmadıysa sorun yok; alındıysa birkaç gün içinde Google otomatik iade eder.' });
    try { const r = await playSync(token, me); if (r.ok && !r.pending) secLog?.('play-satin-alma', me, `${r.active ? 'aktif' : r.state} · ${new Date(r.until).toISOString().slice(0, 10)}`); cb(r); }
    catch (e) { console.error('playBuy', e.message); cb({ error: 'Google Play ile doğrulanamadı, biraz sonra tekrar dene. Spark açılmazsa uygulama her açılışta tekrar dener.' }); }
  });
  socket.on('playRestore', async ({ tokens } = {}, cb = () => {}) => {
    if (!me || !playReady()) return cb({ ok: false }); if (limited('playrest|' + me, 6, 60e3)) return cb({ ok: false });
    const out = []; for (const t of (Array.isArray(tokens) ? tokens : []).slice(0, 5)) { if (typeof t !== 'string' || t.length > 400) continue;
      try { out.push(await playSync(t, me)); } catch (e) { out.push({ error: e.message }); } }
    cb({ ok: true, sonuc: out, me: sparkView(db.users[me]) });
  });
  socket.on('appleBuy', ({ jws } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' }); if (limited('applebuy|' + me, 20, 60e3)) return cb({ error: 'Biraz bekle' });
    if (!appleReady()) return cb({ error: 'Satın alma doğrulaması henüz açık değil. Ödemen alındıysa Apple\'dan iade isteyebilirsin; uygulama açılışta tekrar dener.' });
    try { const r = appleApply(appleJws(jws), me); if (r.ok) secLog?.('apple-satin-alma', me, `${r.active ? 'aktif' : 'bitmiş'} · ${new Date(r.until).toISOString().slice(0, 10)}${r.test ? ' · test' : ''}`); cb(r); }
    catch (e) { console.error('appleBuy', e.message); cb({ error: 'App Store satın alması doğrulanamadı. Spark açılmazsa uygulama her açılışta tekrar dener.' }); }
  });
  socket.on('appleRestore', ({ jwss } = {}, cb = () => {}) => {
    if (!me || !appleReady()) return cb({ ok: false }); if (limited('applerest|' + me, 6, 60e3)) return cb({ ok: false });
    const out = []; for (const j of (Array.isArray(jwss) ? jwss : []).slice(0, 5)) { if (typeof j !== 'string') continue;
      try { out.push(appleApply(appleJws(j), me)); } catch (e) { out.push({ error: e.message }); } }
    cb({ ok: true, sonuc: out, me: sparkView(db.users[me]) });
  });
  socket.on('sparkInfo', (_, cb = () => {}) => { if (!me) return cb({ error: 'Giriş yap' }); const w = db.sparkWait || {}; cb({ bekliyor: !!w[me], sayi: Object.keys(w).length }); });
  socket.on('sparkWait', ({ on } = {}, cb = () => {}) => {
    if (!me) return cb({ error: 'Giriş yap' }); if (limited('spark|' + me, 10, 60e3)) return cb({ error: 'Biraz bekle' });
    db.sparkWait ||= {}; if (on) db.sparkWait[me] = Date.now(); else delete db.sparkWait[me]; save();
    cb({ bekliyor: !!db.sparkWait[me], sayi: Object.keys(db.sparkWait).length });
  });
  socket.on('tagInfo', (sid, cb = () => {}) => {
    if (typeof cb !== 'function') return; const s = srvById(sid), d = TAG.defOf(s); if (!d) return cb(null);
    cb({ ...d, id: s.id, uye: humans(s.members).length || Object.keys(db.users).length, takan: tagTakan(s.id), member: s.public || s.members.includes(me), canUse: TAG.canUse(me, s), mine: db.users[me]?.tag === s.id, public: !!s.public,
      ...(siteAdmin(me) ? { tiklama: db.tagStats?.[s.id] || 0 } : {}) });
  });
  // Test ayarı (site yöneticisi): kimler takabilir
  socket.on('tagCfgSet', ({ who } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; if (!siteAdmin(me)) return cb({ error: 'Yetkin yok' });
    if (!['ekip', 'uye'].includes(who)) return cb({ error: 'Geçersiz' });
    TAG.cfg().who = who; save(); TAG.push(); cb({ ok: true, cfg: TAG.cfg() });
  });
  // ----- Ses paneli -----
  const sbServer = (serverId, cb) => { const s = srvById(serverId); if (!me || !s || !s.members.includes(me)) { cb({ error: 'Sunucu bulunamadı' }); return null; } return s; };
  socket.on('sbAdd', ({ serverId, data, name, emoji, vol } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const s = sbServer(serverId, cb); if (!s) return;
    if (!sbCanAdd(s, me)) return cb({ error: 'Bu sunucuya ses ekleme iznin yok' });
    if (limited('sbadd|' + me, 10, 600e3)) return cb({ error: 'Çok fazla ses ekledin, biraz bekle' });
    const sbMax = SB_MAX + energyPerk(s, 'sb'); if ((s.sounds || []).length >= sbMax) return cb({ error: `Bir sunucuda en fazla ${sbMax} ses olabilir. Önce birini sil.${sbMax === SB_MAX ? ' Energy Level 1 ile +10 yer açılır.' : ''}` });
    name = clean(name, 24); if (!name) return cb({ error: 'Sese bir ad ver' });
    const m = /^data:audio\/(?:wav|x-wav|wave);base64,(.+)$/.exec(String(data || '')); if (!m) return cb({ error: 'Ses okunamadı' });
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > SB_MAX_BYTES) return cb({ error: 'Ses dosyası çok büyük' });
    const w = wavInfo(buf); if (!w) return cb({ error: 'Ses bozuk ya da desteklenmiyor' });
    if (w.sec > SB_MAX_SEC) return cb({ error: 'Ses en fazla 5 saniye olabilir' });
    const fid = crypto.randomBytes(12).toString('hex');
    try { fs.writeFileSync(path.join(UPLOADS, fid + '.wav'), buf); } catch { return cb({ error: 'Kaydedilemedi, tekrar dene' }); }
    const snd = { id: id(), name, emoji: clean(emoji, 16) || '🔊', vol: Math.min(1, Math.max(0.05, +vol || 0.8)), url: `/uploads/${fid}.wav`, by: me, at: Date.now(), sec: Math.round(w.sec * 10) / 10 };
    (s.sounds ||= []).push(snd); audit(s, me, 'Ses paneline ses ekledi', name);
    save(); pushServers(membersOf(s)); cb({ ok: true, sound: snd });
  });
  socket.on('sbEdit', ({ serverId, id: sid, name, emoji, vol } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const s = sbServer(serverId, cb); if (!s) return;
    const x = (s.sounds || []).find(y => y.id === sid); if (!x) return cb({ error: 'Ses bulunamadı' });
    if (x.by !== me && !sbCanManage(s, me)) return cb({ error: 'Bu sesi düzenleme iznin yok' });
    if (name !== undefined) x.name = clean(name, 24) || x.name;
    if (emoji !== undefined) x.emoji = clean(emoji, 16) || '🔊';
    if (vol !== undefined) x.vol = Math.min(1, Math.max(0.05, +vol || 0.8));
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('sbDel', ({ serverId, id: sid } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const s = sbServer(serverId, cb); if (!s) return;
    const x = (s.sounds || []).find(y => y.id === sid); if (!x) return cb({ error: 'Ses bulunamadı' });
    if (x.by !== me && !sbCanManage(s, me)) return cb({ error: 'Bu sesi silme iznin yok' });
    s.sounds = s.sounds.filter(y => y !== x); audit(s, me, 'Ses panelinden ses sildi', x.name);
    if (!db.servers.some(o => (o.sounds || []).some(y => y.url === x.url))) try { fs.unlinkSync(path.join(UPLOADS, path.basename(x.url))); } catch {}
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  socket.on('sbSettings', ({ serverId, all } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') return; const s = sbServer(serverId, cb); if (!s) return;
    if (!sbCanManage(s, me)) return cb({ error: 'Yetkin yok' });
    s.sbAll = !!all; audit(s, me, 'Ses paneli ayarı', all ? 'herkes ses ekleyebilir' : 'sadece yetkililer ses ekler');
    save(); pushServers(membersOf(s)); cb({ ok: true });
  });
  // Çal: bulunduğun sesli odadaki herkes duyar (kişiden kişiye değil, herkes kendi tarafında çalar)
  function sbPlayIn(ch, snd, entry) {
    io.to('v:' + ch).emit('sbPlay', { by: me, id: snd.id, url: snd.url, vol: snd.vol, name: snd.name, emoji: snd.emoji, entry: !!entry });
  }
  function sbAllowed(f) { return !f || (chPerm(f.s, f.c, me, 'soundboard') && !timedOut(f.s, me) && !srvMuted.has(f.s.id + '|' + me) && !srvDeaf.has(f.s.id + '|' + me) && (f.c.type !== 'stage' || chPerm(f.s, f.c, me, 'speak'))); }
  // Enstrüman: nota olayı odadaki herkese gider, ses her cihazda yerelde üretilir (gecikme ve bant genişliği düşük)
  const INSTR = ['gitar', 'piyano', 'bas', 'davul', 'synth'];
  let insT = 0, insN = 0;
  socket.on('instr', ({ i, n, v } = {}) => {
    if (!me || !myVoice) return;
    const now = Date.now(); if (now - insT > 1000) { insT = now; insN = 0; } if (++insN > 24) return; // saniyede en çok 24 nota
    if (!INSTR.includes(i) || !Number.isInteger(n) || n < 24 || n > 96) return;
    const f = myVoice.startsWith('call:') ? null : findChannel(myVoice);
    if (f && !sbAllowed(f)) return;
    if (f && timedOut(f.s, me)) return;
    socket.to('v:' + myVoice).emit('instr', { sid: socket.id, name: me, i, n, v: Math.max(0.1, Math.min(1, +v || 0.8)) });
  });
  // Ekip geri sayımı: sesli odadaki herkesin ekranında aynı anda sayar (soygun, baskın, maç başlangıcı)
  let vcT = 0;
  socket.on('vCount', ({ n, label } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    if (!me || !myVoice) return cb({ error: 'Önce bir sesli odaya gir' });
    const now = Date.now(); if (now - vcT < 6000) return cb({ error: 'Biraz bekle, sayaç zaten çalışıyor' });
    const f = myVoice.startsWith('call:') ? null : findChannel(myVoice);
    if (f && timedOut(f.s, me)) return cb({ error: 'Zaman aşımındayken sayaç başlatamazsın' });
    n = [3, 5, 10].includes(+n) ? +n : 5; label = clean(label, 28) || 'BAŞLIYORUZ';
    vcT = now; io.to('v:' + myVoice).emit('vCount', { n, label, by: me, at: now + 400 }); cb({ ok: true });
  });
  // Kişisel notlar: sadece sahibi görür. Anahtar: oda/sohbet kimliği ya da 'genel'
  socket.on('noteGet', ({ key } = {}, cb = () => {}) => {
    if (typeof cb !== 'function' || !me) return; const u = db.users[me]; key = String(key || 'genel').slice(0, 80);
    cb({ text: u.notes?.[key]?.t || '', at: u.notes?.[key]?.at || null, keys: Object.entries(u.notes || {}).filter(([, x]) => x.t).map(([k, x]) => ({ k, at: x.at, len: x.t.length })).sort((a, b) => b.at - a.at).slice(0, 50) });
  });
  socket.on('noteSet', ({ key, text } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {}; if (!me) return cb({ error: 'Giriş yap' });
    if (limited('note|' + me, 40, 60e3)) return cb({ error: 'Çok hızlı kaydediyorsun' });
    const u = db.users[me]; key = String(key || 'genel').slice(0, 80); text = String(text ?? '').slice(0, 8000);
    u.notes ||= {};
    if (!text.trim()) delete u.notes[key];
    else { if (!u.notes[key] && Object.keys(u.notes).length >= 200) return cb({ error: 'En fazla 200 not' }); u.notes[key] = { t: text, at: Date.now() }; }
    save(); cb({ ok: true, at: u.notes[key]?.at || null });
    for (const sid2 of io.sockets.adapter.rooms.get('user:' + me) || []) if (sid2 !== socket.id) io.to(sid2).emit('noteChanged', { key }); // diğer cihazlar güncellensin
  });
  socket.on('sbPlay', ({ id: sid, from } = {}, cb = () => {}) => {
    if (typeof cb !== 'function') cb = () => {};
    if (!me || !myVoice) return cb({ error: 'Önce bir sesli odaya katıl' });
    const f = myVoice.startsWith('call:') ? null : findChannel(myVoice);
    if (!sbAllowed(f)) return cb({ error: 'Bu odada ses panelini kullanma iznin yok' });
    // başka bir sunucunun sesi de çalınabilir (üyesi olduğun sürece)
    const src = from && from !== f?.s.id ? db.servers.find(x => x.id === from && x.members.includes(me)) : f?.s;
    const snd = sbFind(src, sid); if (!snd) return cb({ error: 'Ses bulunamadı' });
    if (limited('sbp|' + me, 1, 1500) || limited('sbpm|' + me, 12, 60e3)) return cb({ error: 'Biraz yavaş, sesler üst üste binmesin', cool: true });
    sbPlayIn(myVoice, snd); cb({ ok: true });
  });
  // Giriş sesi: sesli odaya girince odadakiler duyar (hazır seslerden ya da üyesi olduğun bir sunucunun sesinden)
  socket.on('sbEntry', (v, cb = () => {}) => {
    if (typeof cb !== 'function') return; const u = db.users[me]; if (!u) return cb({ error: 'Giriş yap' });
    if (!v) { delete u.entrySound; save(); return cb({ ok: true, entry: null }); }
    const src = v.s ? db.servers.find(x => x.id === v.s && x.members.includes(me)) : null, snd = sbFind(src, v.id);
    if (!snd) return cb({ error: 'Ses bulunamadı' });
    u.entrySound = { s: snd.def ? null : src.id, id: snd.id, name: snd.name, emoji: snd.emoji }; save(); cb({ ok: true, entry: u.entrySound });
  });
  function sbEntryPlay(ch) {
    const u = db.users[me], e = u?.entrySound; if (!e) return;
    const f = ch.startsWith('call:') ? null : findChannel(ch); if (!sbAllowed(f)) return;
    const snd = sbFind(e.s ? db.servers.find(x => x.id === e.s && x.members.includes(me)) : null, e.id); if (!snd) return;
    if (limited('sbent|' + me, 3, 60e3)) return;
    setTimeout(() => { if (myVoice === ch) sbPlayIn(ch, snd, true); }, 700);
  }
  socket.on('vflags', ({ m, d } = {}) => {
    if (!myVoice) return;
    const sv = findChannel(myVoice)?.s; if (sv && !m && srvMuted.has(sv.id + '|' + me)) { m = true; socket.emit('srvMute', { on: true }); }
    if (sv && (!m || !d) && srvDeaf.has(sv.id + '|' + me)) { m = true; d = true; socket.emit('srvDeaf', { on: true }); }
    const pv = voiceFlags.get(socket.id) || {}; voiceFlags.set(socket.id, { m: !!m, d: !!d }); if (!!pv.m !== !!m || !!pv.d !== !!d) pushFlags(); });
  socket.on('signal', ({ to, data } = {}) => {
    if (!myVoice || !voice.get(myVoice)?.has(to)) return;
    if (botVoice.has(to)) { const bv = botVoice.get(to); if (data && typeof data === 'object' && JSON.stringify(data).length < 20000) gwSend(bv.conn, { op: 0, t: 'SES_SINYAL', d: { kimden: socket.id, veri: data, oda: bv.ch, sunucu: bv.srv, sid: to } }); return; }
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('disconnect', () => {
    if (myVoice && !shuttingDown && me && voice.get(myVoice)?.has(socket.id)) { // ses yeri kısa bir süre tutulur (yukarıda vGhost)
      const sid = socket.id, ch = myVoice;
      vGhost.set(sid, { ch, name: me, t: setTimeout(() => { if (vGhost.get(sid)?.ch === ch) { vGhost.delete(sid); leaveVoice(); } }, VOICE_GRACE) });
    } else leaveVoice();
    online.delete(socket.id); onSetCache.t = 0; desktopSockets.delete(socket.id); idleSockets.delete(socket.id); visibleSockets.delete(socket.id); mobileSockets.delete(socket.id); voicePass.delete(socket.id);
    pushPresence();
  });
});

setInterval(() => {
  const now = Date.now();
  let pres = false, prof = false;
  for (const u of usersWhere(u => (u.presenceUntil && u.presenceUntil <= now) || (u.statusUntil && u.statusUntil <= now))) {
    if (u.presenceUntil && u.presenceUntil <= now) { u.presence = 'online'; u.presenceUntil = null; pres = true; pushActivity(u); io.to('user:' + u.name).emit('myStatus', { st: 'online', until: null, expired: true }); }
    if (u.statusUntil && u.statusUntil <= now) { u.status = ''; u.statusUntil = null; prof = true; io.to('user:' + u.name).emit('customStatus', { text: '', until: null, expired: true }); }
  }
  if (pres) pushPresence(); if (prof) pushUsers(true); if (pres || prof) save();
}, 15e3);
setInterval(() => {
  const now = Date.now(), due = (db.scheduled || []).filter(x => x.at <= now);
  if (!due.length) return;
  db.scheduled = db.scheduled.filter(x => x.at > now);
  for (const x of due) if (db.users[x.author] && !isBanned(db.users[x.author]) && !postGate(x.author, x.chId, x.text)) {
    const r = postMessage(x.author, x.chId, { kind: 'text', text: x.text, scheduled: true });
    if (r.msg) { io.to('user:' + x.author).emit('toast', 'Zamanlanmış mesajın gönderildi'); }
  }
  save();
}, process.env.SCHED_MS ? +process.env.SCHED_MS : 10e3);

// ---------- Kanka Geliştiriciler: bot yazanların resmi sunucusu ----------
// İlk açılışta bir kez kurulur (sahibi Kanka HQ sahibi). Sonra her şey normal sunucu gibi yönetilir; silinirse yeniden kurulmaz.
const DEV_ROLES = { ekip: 'Kanka Ekibi', dogru: 'Doğrulanmış Geliştirici', gel: 'Geliştirici' };
function ensureDevServer() {
  if (db.devServer) return;
  const owner = srvById('s1')?.owner; if (!owner || !db.users[owner]) return;
  const team = [...new Set([owner, ...coOwnerNames()])].filter(n => db.users[n]);
  const s = {
    id: id(), name: 'Kanka Geliştiriciler', icon: 'K', iconImg: '/marka/gelistirici-sunucu.svg', bannerColor: '#f2652f', owner, members: team,
    joinedAt: Object.fromEntries(team.map(n => [n, Date.now()])), createdAt: Date.now(), setup: {}, roles: {}, customRoles: [], memberRoles: {}, bans: {}, timeouts: {},
    invite: newInviteCode(), channels: [], template: 'gelistirici', discoverable: true, category: 'Yazılım',
    description: "Kanka için bot yazanların resmi sunucusu. API duyuruları, SDK desteği, yardım ve bot vitrini.",
  };
  s.customRoles.push({ id: id(), name: DEV_ROLES.ekip, color: '#f2652f', perms: [...MOD, 'manageRoles'], hoist: true },
    { id: id(), name: DEV_ROLES.dogru, color: '#4cc38a', perms: [], hoist: true }, { id: id(), name: DEV_ROLES.gel, color: '#4aa8ff', perms: [], hoist: false });
  const ekip = s.customRoles[0].id; for (const n of team) s.memberRoles[n] = [ekip];
  const CH = [
    { n: 'hoş-geldin', cat: 'Bilgi', ro: 1, topic: 'Buradan başla: kurallar ve ilk adımlar' },
    { n: 'duyurular', cat: 'Bilgi', ro: 1, topic: 'API değişiklikleri, yeni özellikler, SDK sürümleri' },
    { n: 'değişiklik-günlüğü', cat: 'Bilgi', ro: 1, topic: 'Her API değişikliği, tarihiyle' },
    { n: 'genel', cat: 'Topluluk', topic: 'Geliştiricilerin genel sohbeti' },
    { n: 'yardım', cat: 'Topluluk', forum: 1, topic: 'Her soru ayrı başlık: kodunu ve hata mesajını ekle' },
    { n: 'botunu-tanıt', cat: 'Topluluk', forum: 1, topic: 'Yaptığın botu tanıt, ekleme linkini paylaş' },
    { n: 'fikirler', cat: 'Topluluk', forum: 1, topic: 'API ve SDK için istekler' },
    { n: 'kanka-js', cat: 'Teknik', topic: 'JavaScript SDK (kanka.js)' },
    { n: 'kanka-py', cat: 'Teknik', topic: 'Python SDK (kanka.py)' },
    { n: 'test-alanı', cat: 'Teknik', topic: 'Botlarını burada dene, spam serbest' },
    { n: 'hata-bildirimi', cat: 'Teknik', topic: 'API ya da SDK hatası mı buldun? Adımları yaz' },
    { n: 'Kod Sohbeti', cat: 'Sesli', v: 1 }, { n: 'Birlikte Kodlayalım', cat: 'Sesli', v: 1 },
  ];
  for (const c of CH) { const ch = { id: id(), name: c.n, type: c.v ? 'voice' : c.forum ? 'forum' : 'text' }; if (c.cat) ch.category = c.cat; if (c.ro) ch.readonly = true; if (c.topic) ch.topic = c.topic; if (/^(duyurular|değişiklik-günlüğü)$/.test(c.n)) ch.news = true; s.channels.push(ch); }
  migrateCats(s);
  const chId = n => s.channels.find(c => c.name === n)?.id;
  s.welcome = { enabled: true, message: 'Kanka Geliştiriciler\'e hoş geldin! Bot yazmaya yeni başlıyorsan belgelerle başla: kankahq.com/gelistirici',
    rules: ['Saygılı ol; herkes bir yerden başladı.', 'Soru sorarken kodunu ve tam hata mesajını ekle.', 'Token, şifre ya da anahtar paylaşma. Paylaştıysan hemen yenile.', 'Reklam ve bot tanıtımı sadece #botunu-tanıt kanalında.', 'Bot denemelerini #test-alanı kanalında yap.'],
    channels: [[chId('duyurular'), 'API ve SDK duyuruları'], [chId('yardım'), 'Takıldığın yeri sor'], [chId('botunu-tanıt'), 'Botunu göster']].filter(x => x[0]).map(([id, desc]) => ({ id, desc })) };
  db.servers.push(s); db.devServer = s.id;
  for (const a of Object.values(db.apps || {})) devRoleSync(a.owner);
  save(); console.log('Kanka Geliştiriciler sunucusu kuruldu:', s.id);
}
// Botu doğrulanmış geliştiricilere sunucuda "Doğrulanmış Geliştirici" rolü (doğrulama kalkarsa rol de kalkar)
function devRoleSync(name) {
  const s = db.devServer && srvById(db.devServer); if (!s || !name || !s.members.includes(name)) return;
  const r = s.customRoles.find(x => x.name === DEV_ROLES.dogru && !x.perms?.length); if (!r) return; // yetki eklenmiş rol otomatik verilmez
  const has = Object.values(db.apps || {}).some(a => a.owner === name && a.verified && !a.killed);
  const cur = s.memberRoles[name] || [], on = cur.includes(r.id);
  if (has && !on) s.memberRoles[name] = [...cur, r.id]; else if (!has && on) s.memberRoles[name] = cur.filter(x => x !== r.id); else return;
  try { pushServers([name]); } catch {}
}
app.get('/gelistirici-topluluk', (req, res) => { const s = db.devServer && srvById(db.devServer); res.redirect(s ? '/app?davet=' + encodeURIComponent(s.invite) : '/gelistirici'); });
ensureDevServer();
// Geçici üyelik: geçici davetle gelen kişi bağlantısı kopunca (ve kendisine rol verilmemişse) sunucudan çıkarılır
setInterval(() => {
  const on = new Set(onlineNames()); let ch = false;
  for (const s of db.servers) {
    if (!s.temp) continue;
    for (const n of Object.keys(s.temp)) {
      if (!s.members.includes(n) || (s.memberRoles?.[n] || []).length) { delete s.temp[n]; ch = true; continue; }
      if (on.has(n) || Date.now() - s.temp[n] < 60e3) continue;
      if ([...voice.values()].some(m => [...m.values()].includes(n))) continue;
      s.members = s.members.filter(x => x !== n); wipeMember(s, n); ch = true;
      try { pushServers([n, ...s.members]); } catch {}
    }
    if (!Object.keys(s.temp).length) delete s.temp;
  }
  if (ch) save();
}, 60e3);
migrateUids();
// En sonda: başka hiçbir sayfa/dosya eşleşmediyse kankahq.com/isim → o sunucunun daveti
app.get(/^\/([a-z0-9](?:[a-z0-9-]{1,22}[a-z0-9]))\/?$/i, (req, res, next) => { const s = vanityOf(req.params[0]); if (!s) return next(); res.redirect('/app?davet=' + encodeURIComponent(s.invite)); });

// ---------- Birleşik Hata Sayfaları (404 / 403 / 429 / 500 / 503) ----------
const errEsc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ERR_STATIC_RE = /^\/(api|socket\.io|_k|uploads|indir|dosya|emoji|fonts|avatar|effects|sdk|gimg|mail|marka|ses-paneli|vendor)(\/|$)/i;
const ERR_EXT_RE = /\.(json|js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp3|mp4|webm|wav|ogg|xml|txt|exe|nupkg)$/i;
const wantsHtml = req => req.method === 'GET' && !ERR_STATIC_RE.test(req.path) && !ERR_EXT_RE.test(req.path) && !!req.accepts('html');
const ERR_META = {
  404: {
    pill: 'HATA 404 · SAYFA BULUNAMADI', title: 'Bu oda haritada yok.', status: 'Sistemler aktif', dot: '#4ade80',
    desc: 'Aradığın sayfa, kanal ya da özel sunucu daveti taşınmış, silinmiş veya linki yanlış yazılmış olabilir.',
    accent: '#d4ff00', rgb: '212,255,0', btnText: 'Sohbete Dön →', btnHref: '/app', back: true,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12z"/></svg>'
  },
  403: {
    pill: 'HATA 403 · ERİŞİM ENGELLENDİ', title: 'Bu alana giriş yetkin yok.', status: 'Sistemler aktif', dot: '#4ade80',
    desc: 'Bu sayfayı veya kaynağı görüntülemek için gerekli yetkiye sahip değilsin.',
    accent: '#ff4d6d', rgb: '255,77,109', btnText: 'Sohbete Dön →', btnHref: '/app', back: true,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
  },
  429: {
    pill: 'HATA 429 · HIZ LİMİTİ', title: 'Biraz yavaş, kanka!', status: 'Hız koruması', dot: '#ffb703',
    desc: 'Çok kısa sürede fazla istek gönderdin. Birkaç saniye bekleyip tekrar deneyebilirsin.',
    accent: '#ffb703', rgb: '255,183,3', btnText: 'Tekrar Dene', btnReload: true, back: false,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>'
  },
  500: {
    pill: 'HATA 500 · SUNUCU HATASI', title: 'Kısa bir devre oldu.', status: 'Hata kaydedildi', dot: '#ff4d6d',
    desc: 'Beklenmeyen bir sunucu hatası oluştu. Ekibimiz kaydı gördü; sayfayı yenileyip tekrar deneyebilirsin.',
    accent: '#ff4d6d', rgb: '255,77,109', btnText: 'Sayfayı Yenile', btnReload: true, back: false,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/></svg>'
  },
  503: {
    pill: 'HATA 503 · BAKIM / YENİDEN BAŞLATMA', title: 'Sunucu nefes alıyor…', status: 'Yeniden bağlanılıyor', dot: '#ffb703',
    desc: 'Güncelleme veya kısa bir yeniden başlatma sürüyor. Birazdan her şey normale dönecek.',
    accent: '#ffb703', rgb: '255,183,3', btnText: 'Şimdi Dene', btnReload: true, back: false,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r=".8" fill="currentColor"/><circle cx="7" cy="17" r=".8" fill="currentColor"/></svg>'
  }
};
function renderErrorPage({ code = 404, reqPath = '/', refId = '' } = {}) {
  const m = ERR_META[code] || ERR_META[404];
  const safePath = String(reqPath || '/').slice(0, 80);
  const maybeInvite = code === 404 && /^\/[a-z0-9][a-z0-9_-]{1,30}\/?$/i.test(safePath);
  const extraBox = refId
    ? `<div class="ref-box"><span>Referans: <strong id="err-ref">${errEsc(refId)}</strong></span><button type="button" class="ref-cp" id="err-cp">Kopyala</button></div>`
    : maybeInvite
      ? `<div class="hint">Bir sunucu daveti mi arıyordun? Linkin yazımını kontrol et veya sunucu sahibinden yeni davet iste.</div>`
      : '';
  const primaryBtn = m.btnReload
    ? `<button type="button" class="btn btn-primary" onclick="location.reload()">${errEsc(m.btnText)}</button>`
    : `<a class="btn btn-primary" href="${m.btnHref}">${errEsc(m.btnText)}</a>`;
  const backBtn = m.back ? `<button type="button" class="btn btn-sec" onclick="history.length>1?history.back():location.href='/'">← Geri Git</button>` : '';
  return `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="theme-color" content="#09090d">
<title>Kanka Chat · ${code} ${errEsc(m.title)}</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 200 200'%3E%3Crect width='200' height='200' rx='44' fill='%2312131a'/%3E%3Cpath fill='%23f4f4f6' d='M48 58c0-10 8-16 17-16s15 6 15 16v28l42-39c8-7 21-6 28 2 6 8 5 20-3 27l-56 50c-6 5-11 11-11 18 0 7-6 12-16 12s-16-6-16-15z'/%3E%3Cpath fill='%23d4ff00' d='M119 116c6-6 16-6 22 0l11 12c7 8 3 28-12 28h-5c-8 0-14-4-18-10l-4-8c-4-8-1-16 6-22z'/%3E%3C/svg%3E">
<style>
  :root{--bg:#09090d;--card:rgba(16,17,24,.88);--line:rgba(255,255,255,.1);--ink:#f4f4f8;--muted:#9fa4b8;--accent:${m.accent};--rgb:${m.rgb};--lime:#d4ff00}
  *{box-sizing:border-box}html,body{height:100%;margin:0}
  body{background:var(--bg);color:var(--ink);font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Inter,Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:hidden;display:flex;flex-direction:column;min-height:100vh;position:relative}
  .bg-fx{position:fixed;inset:0;pointer-events:none;z-index:0;overflow:hidden;background-image:linear-gradient(rgba(255,255,255,.028) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.028) 1px,transparent 1px);background-size:40px 40px}
  .bg-fx::before,.bg-fx::after{content:'';position:absolute;border-radius:50%;filter:blur(96px);opacity:.26}
  .bg-fx::before{width:460px;height:460px;left:50%;top:12%;transform:translateX(-50%);background:radial-gradient(circle,rgba(var(--rgb),.72),transparent 70%)}
  .bg-fx::after{width:380px;height:380px;left:16%;bottom:10%;background:radial-gradient(circle,rgba(124,92,255,.52),transparent 70%)}
  header,main,footer{position:relative;z-index:2;width:100%;max-width:1120px;margin:0 auto;padding-left:24px;padding-right:24px}
  header{padding-top:24px;padding-bottom:12px;display:flex;align-items:center;justify-content:space-between;gap:12px}
  .brand{display:inline-flex;align-items:center;gap:11px;color:var(--ink);text-decoration:none;font-weight:800;font-size:16.5px;letter-spacing:-.01em}
  .brand-ic{width:34px;height:34px;border-radius:9px;background:#14151d;border:1px solid var(--line);display:grid;place-items:center;flex:0 0 auto}
  .brand-ic svg{width:22px;height:22px;display:block}
  .status-pill{display:inline-flex;align-items:center;gap:8px;padding:6px 13px;border-radius:99px;background:rgba(20,22,30,.85);border:1px solid var(--line);font-size:12px;font-weight:700;color:#d5d9e8}
  .sdot{width:8px;height:8px;border-radius:50%;background:${m.dot};box-shadow:0 0 10px ${m.dot}}
  main{flex:1;display:grid;place-items:center;padding-top:20px;padding-bottom:28px;position:relative}
  .wm{position:absolute;left:50%;top:50%;transform:translate(-50%,-56%);font-size:clamp(130px,24vw,240px);font-weight:900;letter-spacing:-.04em;color:rgba(255,255,255,.032);user-select:none;pointer-events:none;line-height:1}
  .card{position:relative;width:100%;max-width:600px;background:var(--card);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,.11);border-radius:22px;padding:34px 32px 30px;text-align:center;box-shadow:0 28px 68px rgba(0,0,0,.62)}
  .card::before{content:'';position:absolute;left:72px;right:72px;top:-1px;height:2px;background:linear-gradient(90deg,transparent,rgba(var(--rgb),.9),transparent);border-radius:2px}
  .pill{display:inline-flex;align-items:center;gap:6px;padding:5px 13px;border-radius:99px;background:rgba(var(--rgb),.12);border:1px solid rgba(var(--rgb),.38);color:var(--accent);font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase}
  .hero-ic{width:64px;height:64px;margin:18px auto 16px;border-radius:50%;background:rgba(24,26,36,.95);border:2px solid rgba(var(--rgb),.45);display:grid;place-items:center;box-shadow:0 0 28px rgba(var(--rgb),.16);color:var(--accent)}
  .hero-ic svg{width:28px;height:28px}
  h1{margin:0 0 10px;font-size:clamp(26px,4.5vw,34px);font-weight:900;letter-spacing:-.025em;line-height:1.15}
  .desc{margin:0 auto;max-width:460px;font-size:15px;line-height:1.55;color:var(--muted)}
  .hint{margin:18px auto 0;max-width:480px;padding:10px 14px;border-radius:11px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.09);color:#cdd2e4;font-size:13px;line-height:1.45}
  .ref-box{margin:18px auto 0;max-width:360px;padding:9px 12px 9px 14px;border-radius:11px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.1);display:flex;align-items:center;justify-content:space-between;gap:10px;font-family:Consolas,ui-monospace,monospace;font-size:12.5px;color:#d6daea}
  .ref-cp{border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.07);color:#f4f4f8;border-radius:8px;padding:5px 10px;font-size:11.5px;font-weight:700;cursor:pointer;font-family:inherit}
  .ref-cp:hover{background:rgba(255,255,255,.14)}
  .actions{margin-top:24px;display:flex;flex-wrap:wrap;justify-content:center;gap:10px}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:44px;padding:0 20px;border-radius:12px;font-size:14px;font-weight:800;text-decoration:none;cursor:pointer;border:1px solid transparent;transition:transform .13s ease,filter .13s ease,background .13s ease,border-color .13s ease;font-family:inherit}
  .btn:hover{transform:translateY(-1px)}.btn:active{transform:translateY(0)}
  .btn-primary{background:var(--accent);color:#0b0c10;box-shadow:0 8px 22px rgba(var(--rgb),.22)}
  .btn-primary:hover{filter:brightness(1.07)}
  .btn-sec{background:rgba(28,30,42,.95);color:#edf0fa;border-color:rgba(255,255,255,.14)}
  .btn-sec:hover{background:rgba(38,41,56,.98);border-color:rgba(255,255,255,.24)}
  .btn-ghost{background:rgba(20,22,31,.9);color:#c4c9dc;border-color:rgba(255,255,255,.1)}
  .btn-ghost:hover{background:rgba(30,33,46,.95);color:#fff;border-color:rgba(255,255,255,.2)}
  footer{padding-top:14px;padding-bottom:22px;border-top:1px solid rgba(255,255,255,.07);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:#7e849a}
  .diag{font-family:Consolas,ui-monospace,monospace;word-break:break-all}
  .flinks{display:flex;align-items:center;gap:14px}
  .flinks a{color:#a3a9bf;text-decoration:none;font-weight:700;transition:color .12s}
  .flinks a:hover{color:var(--lime)}
  @media (max-width:640px){header,main,footer{padding-left:16px;padding-right:16px}.card{padding:26px 20px 24px;border-radius:18px}.actions{flex-direction:column}.btn{width:100%}footer{justify-content:center;text-align:center}}
</style>
</head>
<body>
<div class="bg-fx" aria-hidden="true"></div>
<header>
  <a class="brand" href="/">
    <span class="brand-ic"><svg viewBox="0 0 200 200" aria-hidden="true"><path fill="#f4f4f6" d="M 48 58 C 48 48 56 42 65 42 C 74 42 80 48 80 58 L 80 86 L 122 47 C 130 40 143 41 150 49 C 156 57 155 69 147 76 L 91 126 C 85 131 80 137 80 144 C 80 151 74 156 64 156 C 55 156 48 150 48 141 Z"/><path fill="#d4ff00" d="M 119 116 C 125 110 135 110 141 116 L 152 128 C 159 136 155 156 140 156 L 135 156 C 127 156 121 152 117 146 L 113 138 C 109 130 112 122 119 116 Z"/></svg></span>
    <span>Kanka Chat</span>
  </a>
  <div class="status-pill"><span class="sdot"></span><span>${errEsc(m.status)}</span></div>
</header>
<main>
  <div class="wm" aria-hidden="true">${code}</div>
  <section class="card" role="alert">
    <div class="pill">${errEsc(m.pill)}</div>
    <div class="hero-ic" aria-hidden="true">${m.icon}</div>
    <h1>${errEsc(m.title)}</h1>
    <p class="desc">${errEsc(m.desc)}</p>
    ${extraBox}
    <div class="actions">${primaryBtn}${backBtn}<a class="btn btn-ghost" href="/">Ana Sayfa</a></div>
  </section>
</main>
<footer>
  <div class="diag">Kod: ${code} · Yol: ${errEsc(safePath)}${refId ? ' · Ref: ' + errEsc(refId) : ''} · kankahq.com</div>
  <nav class="flinks" aria-label="Hızlı bağlantılar">
    <a href="/destek">Destek</a>
    <a href="/guvenli">Güvenli mi?</a>
    <a href="/gelistirici">Geliştirici</a>
  </nav>
</footer>
${refId ? `<script>document.getElementById('err-cp')?.addEventListener('click',function(){var b=this,t=document.getElementById('err-ref')?.textContent||'';navigator.clipboard?.writeText(t).then(function(){b.textContent='Kopyalandı ✓';setTimeout(function(){b.textContent='Kopyala';},1600);}).catch(function(){});});</script>` : ''}
</body>
</html>`;
}
app.use((req, res) => {
  res.set('Cache-Control', 'no-store');
  if (wantsHtml(req)) return res.status(404).type('html').send(renderErrorPage({ code: 404, reqPath: req.path }));
  if (req.path.startsWith('/api/') || req.accepts('json') && !req.accepts('html')) return res.status(404).json({ hata: 'Bulunamadı' });
  res.status(404).end();
});
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const code = (err?.status === 403 || err?.status === 429 || err?.status === 503) ? err.status : 500;
  const refId = code >= 500 ? 'ERR-' + crypto.randomBytes(3).toString('hex').toUpperCase() : '';
  console.error(`[${refId || 'HTTP-' + code}] ${req.method} ${req.originalUrl}`, err?.stack || err);
  res.set('Cache-Control', 'no-store');
  if (wantsHtml(req)) return res.status(code).type('html').send(renderErrorPage({ code, reqPath: req.path, refId }));
  res.status(code).json({ hata: code === 429 ? 'Çok fazla istek' : code === 403 ? 'Yetkin yok' : 'Beklenmeyen bir sunucu hatası oluştu', ...(refId ? { ref: refId } : {}) });
});

server.listen(PORT, () => console.log(`Kanka Chat çalışıyor: http://localhost:${PORT}`));
