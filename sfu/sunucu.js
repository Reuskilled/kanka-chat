// Kanka SFU: yayın dağıtıcısı (ses VDS'inde çalışır).
// Yayıncı görüntüyü bir kez buraya yükler, burası her izleyiciye ayrı gönderir. Eşten eşe yayında yayıncı her izleyici için
// ayrı kodlayıp ayrı yüklüyordu (3 izleyici = 3 kat yükleme, 3 kodlayıcı); burada izleyici sayısı yayıncıyı etkilemez.
// İstemciler buraya sadece medya için bağlanır (WebRTC, tek UDP/TCP portu). Sinyal ana sunucudan gelir: ana sunucu bu
// sürece imzalı bir WebSocket ile bağlanır (gizli anahtar coturn'ünkiyle aynı: /etc/kanka-turn-secret).
// Kişilerin IP'si birbirine görünmez: herkes sadece bu sunucunun adresini görür.
'use strict';
const os = require('os'), fs = require('fs'), crypto = require('crypto'), http = require('http');
const mediasoup = require('mediasoup');
const { WebSocketServer } = require('ws');

const ENV = process.env;
const PORT = +ENV.SFU_PORT || 4443;                    // ana sunucunun bağlandığı sinyal portu (güvenlik duvarında sadece ana sunucuya açık)
const MEDYA_PORT = +ENV.SFU_MEDYA_PORT || 44444;       // işçi başına bir port: 44444, 44445, ... (UDP + TCP)
const DIS_IP = ENV.SFU_IP || '';                       // bu sunucunun herkese açık IP'si (adaylarda bu yazılır)
const DINLE_IP = ENV.SFU_DINLE || '0.0.0.0';
const IZINLI = (ENV.SFU_IZINLI || '').split(',').map(s => s.trim()).filter(Boolean); // boşsa her yerden (imza yine şart)
// systemd LoadCredential ile gelir (vds/sfu-kur.sh): dosyanın kendisi kök kullanıcıya ait kalır
const SIR = (ENV.SFU_SIR || (() => { try { return fs.readFileSync(ENV.SFU_SIR_DOSYA || (ENV.CREDENTIALS_DIRECTORY ? ENV.CREDENTIALS_DIRECTORY + '/turn-secret' : '/etc/kanka-turn-secret'), 'utf8').trim(); } catch { return ''; } })());
const ISCI = Math.max(1, Math.min(+ENV.SFU_ISCI || os.cpus().length, 8));
const SINIR = { oda: 1000, kisi: 80, tasima: 4, uretici: 4, tuketici: 24 };
if (!SIR) { console.error('Gizli anahtar yok (SFU_SIR ya da /etc/kanka-turn-secret)'); process.exit(1); }
if (!DIS_IP) console.warn('SFU_IP verilmedi: adaylarda dinlenen adres yazılacak (sadece yerel deneme için uygun)');

// Yönlendiricinin desteklediği kodlayıcılar. x-google-start-bitrate: yayıncı Chrome'u videoya düşük bit hızıyla başlayıp yavaş
// yavaş artırıyordu (ilk saniyeler bulanık); başlangıç hızı buradan yayıncının SDP'sine gider.
const KODEK = [
  { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
  { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: { 'x-google-start-bitrate': 2500 } },
  { kind: 'video', mimeType: 'video/VP9', clockRate: 90000, parameters: { 'profile-id': 0, 'x-google-start-bitrate': 2500 } },
  { kind: 'video', mimeType: 'video/H264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'profile-level-id': '640032', 'level-asymmetry-allowed': 1, 'x-google-start-bitrate': 2500 } },
  { kind: 'video', mimeType: 'video/H264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'profile-level-id': '4d0032', 'level-asymmetry-allowed': 1, 'x-google-start-bitrate': 2500 } },
  { kind: 'video', mimeType: 'video/H264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'profile-level-id': '42e01f', 'level-asymmetry-allowed': 1, 'x-google-start-bitrate': 2500 } },
  { kind: 'video', mimeType: 'video/AV1', clockRate: 90000 },
];

const isciler = []; let siradaki = 0;
const odalar = new Map(); // oda -> { router, isci, kisiler: Map(kisi -> { tasimalar: Map, ureticiler: Map, tuketiciler: Map }) }
let ana = null, anaYok = 0; // ana sunucu bağlantısı (tek); anaYok: koptuğu an
// Ana sunucu 10 dakika dönmezse (kapatıldı/taşındı) kimse yönetmiyor demektir: her şey kapanır
setInterval(() => { if (!ana && anaYok && Date.now() - anaYok > 600e3) { for (const o of [...odalar.keys()]) for (const k of [...(odalar.get(o)?.kisiler.keys() || [])]) kisiKapat(o, k); anaYok = 0; } }, 60e3).unref();

async function isciKur(i) {
  const w = await mediasoup.createWorker({ logLevel: 'warn', rtcMinPort: 40000 + i * 1000, rtcMaxPort: 40999 + i * 1000 });
  const listenInfos = ['udp', 'tcp'].map(protocol => ({ protocol, ip: DINLE_IP, ...(DIS_IP ? { announcedAddress: DIS_IP } : {}), port: MEDYA_PORT + i }));
  const srv = await w.createWebRtcServer({ listenInfos });
  const o = { w, srv, i };
  w.on('died', () => { console.error(`İşçi ${i} öldü, süreç yeniden başlıyor`); setTimeout(() => process.exit(1), 500); });
  return o;
}

async function oda(ad) {
  let r = odalar.get(ad); if (r) return r;
  if (odalar.size >= SINIR.oda) throw new Error('oda-siniri');
  const isci = isciler[siradaki++ % isciler.length];
  r = { router: null, isci, kisiler: new Map(), hazir: null };
  odalar.set(ad, r);
  r.hazir = isci.w.createRouter({ mediaCodecs: KODEK }).then(x => { r.router = x; return r; }, e => { odalar.delete(ad); throw e; });
  return r.hazir;
}
const odaHazir = async ad => { const r = odalar.get(ad); if (r?.router) return r; if (r?.hazir) return r.hazir; return oda(ad); };
function kisi(r, ad) {
  let k = r.kisiler.get(ad); if (k) return k;
  if (r.kisiler.size >= SINIR.kisi) throw new Error('kisi-siniri');
  k = { tasimalar: new Map(), ureticiler: new Map(), tuketiciler: new Map() }; r.kisiler.set(ad, k); return k;
}
function kisiKapat(odaAd, ad) {
  const r = odalar.get(odaAd); if (!r) return;
  const k = r.kisiler.get(ad); if (k) { for (const t of k.tasimalar.values()) try { t.close(); } catch {} r.kisiler.delete(ad); }
  if (!r.kisiler.size) { try { r.router?.close(); } catch {} odalar.delete(odaAd); }
}
const bildir = (n, d) => { try { ana?.send(JSON.stringify({ n, d })); } catch {} };
const uretici = (r, pid) => { for (const k of r.kisiler.values()) { const p = k.ureticiler.get(pid); if (p) return p; } return null; };

const ISLEM = {
  async caps({ oda: o }) { const r = await odaHazir(o); return r.router.rtpCapabilities; },
  async tasima({ oda: o, kisi: ad, yon }) {
    const r = await odaHazir(o), k = kisi(r, ad);
    if (k.tasimalar.size >= SINIR.tasima) throw new Error('tasima-siniri');
    // İzleyiciye giden hat yüksek hızla başlar (yoksa ilk saniyeler düşük katmanda, bulanık); hat yetmezse mediasoup düşürür
    const t = await r.router.createWebRtcTransport({ webRtcServer: r.isci.srv, enableUdp: true, enableTcp: true, preferUdp: true,
      initialAvailableOutgoingBitrate: yon === 'recv' ? 6e6 : 1e6, appData: { kisi: ad, yon } });
    if (yon === 'send') await t.setMaxIncomingBitrate(40e6).catch(() => {});
    t.on('dtlsstatechange', s => { if (s === 'failed' || s === 'closed') { try { t.close(); } catch {} k.tasimalar.delete(t.id); } });
    k.tasimalar.set(t.id, t);
    return { id: t.id, iceParameters: t.iceParameters, iceCandidates: t.iceCandidates, dtlsParameters: t.dtlsParameters };
  },
  async baglan({ oda: o, kisi: ad, tid, dtlsParameters }) {
    const t = odalar.get(o)?.kisiler.get(ad)?.tasimalar.get(tid); if (!t) throw new Error('tasima-yok');
    await t.connect({ dtlsParameters }); return true;
  },
  async uret({ oda: o, kisi: ad, tid, kind, rtpParameters, appData, durdur }) {
    const r = odalar.get(o), k = r?.kisiler.get(ad), t = k?.tasimalar.get(tid); if (!t) throw new Error('tasima-yok');
    if (k.ureticiler.size >= SINIR.uretici) throw new Error('uretici-siniri');
    // keyFrameRequestDelay: kayıp yaşayan bir izleyicinin anahtar kare istekleri yayıncıyı (dolayısıyla herkesi) boğmasın
    const p = await t.produce({ kind, rtpParameters, paused: !!durdur, keyFrameRequestDelay: kind === 'video' ? 400 : 0, appData: { ...(appData || {}), kisi: ad } });
    p._tuk = new Set();
    p.on('transportclose', () => k.ureticiler.delete(p.id));
    k.ureticiler.set(p.id, p);
    return { id: p.id };
  },
  async ureticiDurum({ oda: o, kisi: ad, pid, dur }) {
    const p = odalar.get(o)?.kisiler.get(ad)?.ureticiler.get(pid); if (!p) throw new Error('uretici-yok');
    if (dur) await p.pause(); else { await p.resume(); for (const c of p._tuk) if (!c.closed && !c.paused) c.requestKeyFrame().catch(() => {}); }
    return true;
  },
  async ureticiKapat({ oda: o, kisi: ad, pid }) {
    const k = odalar.get(o)?.kisiler.get(ad), p = k?.ureticiler.get(pid); if (!p) return false;
    p.close(); k.ureticiler.delete(pid); return true;
  },
  async tuket({ oda: o, kisi: ad, tid, pid, rtpCapabilities }) {
    const r = odalar.get(o), k = r?.kisiler.get(ad), t = k?.tasimalar.get(tid); if (!t) throw new Error('tasima-yok');
    const p = uretici(r, pid); if (!p) throw new Error('uretici-yok');
    if (!r.router.canConsume({ producerId: pid, rtpCapabilities })) throw new Error('kodek-uyumsuz');
    if (k.tuketiciler.size >= SINIR.tuketici) throw new Error('tuketici-siniri');
    const c = await t.consume({ producerId: pid, rtpCapabilities, paused: true, appData: { kisi: ad } });
    k.tuketiciler.set(c.id, c); p._tuk.add(c);
    c.observer.once('close', () => { k.tuketiciler.delete(c.id); p._tuk.delete(c); }); // hangi yoldan kapanırsa kapansın listeden düşer
    c.on('producerclose', () => bildir('tuketiciBitti', { oda: o, kisi: ad, cid: c.id, neden: 'yayin-bitti' }));
    c.on('producerpause', () => bildir('tuketiciDurum', { oda: o, kisi: ad, cid: c.id, dur: true }));
    c.on('producerresume', () => bildir('tuketiciDurum', { oda: o, kisi: ad, cid: c.id, dur: false }));
    return { id: c.id, producerId: pid, kind: c.kind, rtpParameters: c.rtpParameters, type: c.type, producerPaused: c.producerPaused };
  },
  async devam({ oda: o, kisi: ad, cid }) {
    const c = odalar.get(o)?.kisiler.get(ad)?.tuketiciler.get(cid); if (!c) throw new Error('tuketici-yok');
    await c.resume(); c.requestKeyFrame().catch(() => {}); return true;
  },
  async tuketiciKapat({ oda: o, kisi: ad, cid }) { const k = odalar.get(o)?.kisiler.get(ad), c = k?.tuketiciler.get(cid); if (!c) return false; c.close(); k.tuketiciler.delete(cid); return true; },
  async katman({ oda: o, kisi: ad, cid, uzam, zaman }) {
    const c = odalar.get(o)?.kisiler.get(ad)?.tuketiciler.get(cid); if (!c || c.type !== 'simulcast' && c.type !== 'svc') return false;
    await c.setPreferredLayers({ spatialLayer: Math.max(0, uzam | 0), ...(zaman != null ? { temporalLayer: Math.max(0, zaman | 0) } : {}) }); return true;
  },
  async istatistik({ oda: o, kisi: ad, cid }) {
    const c = odalar.get(o)?.kisiler.get(ad)?.tuketiciler.get(cid); if (!c) throw new Error('tuketici-yok');
    const s = await c.getStats().catch(() => []), out = s.find(x => x.type === 'outbound-rtp') || {};
    return { skor: c.score, katman: c.currentLayers || null, bitrate: out.bitrate || 0, kayip: out.packetsLost || 0, nack: out.nackCount || 0, pli: out.pliCount || 0 };
  },
  async kisiKapat({ oda: o, kisi: ad }) { kisiKapat(o, ad); return true; },
  // Ana sunucu yeniden başlayınca: buradaki kişileri öğrenir, aynı kişi geri dönünce devralır (yayın kesilmez)
  async liste() { const l = []; for (const [o, r] of odalar) for (const [ad, k] of r.kisiler) l.push({ oda: o, kisi: ad, ureticiler: [...k.ureticiler.values()].map(p => ({ id: p.id, kind: p.kind, dur: p.paused })), tuketici: k.tuketiciler.size }); return l; },
  async durum() {
    let kisiler = 0, ureticiler = 0, tuketiciler = 0;
    for (const r of odalar.values()) for (const k of r.kisiler.values()) { kisiler++; ureticiler += k.ureticiler.size; tuketiciler += k.tuketiciler.size; }
    const kul = await Promise.all(isciler.map(x => x.w.getResourceUsage().catch(() => null)));
    return { surum: SURUM, odalar: odalar.size, kisiler, ureticiler, tuketiciler, isci: isciler.length, cpu: kul.map(u => u ? Math.round((u.ru_utime + u.ru_stime) / 1000) : null), ip: DIS_IP || DINLE_IP, port: MEDYA_PORT };
  },
};
const SURUM = '1.0.0';
function olduMu(neden) { console.error(`İşçi bozuk (${neden}), süreç yeniden başlıyor`); setTimeout(() => process.exit(1), 300); }

// İmza: "<zaman>.<hmac-sha256(sir, 'kanka-sfu:' + zaman)>", 2 dk geçerli
function imzaOk(h) {
  const [ts, mac] = String(h || '').split('.'); const t = +ts;
  if (!t || Math.abs(Date.now() - t) > 120e3 || !/^[0-9a-f]{64}$/.test(mac || '')) return false;
  const bek = crypto.createHmac('sha256', SIR).update('kanka-sfu:' + ts).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(bek), Buffer.from(mac));
}

// Durdurma (systemctl stop/restart): işçileri kapatıp hemen çık. Node varsayılanda çıkıyor sanılır ama işçiler sinyali alıp kapanınca
// süreç ayakta kalıyordu (yoklama 20 sn sonra fark ediyordu); güncelleme bu yüzden uzuyordu.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { console.log(`${sig}: kapanıyor`); for (const x of isciler) try { x.w.close(); } catch {} setTimeout(() => process.exit(0), 200); });
(async () => {
  for (let i = 0; i < ISCI; i++) isciler.push(await isciKur(i));
  const hs = http.createServer((q, s) => { s.writeHead(q.url === '/saglik' ? 200 : 404, { 'content-type': 'text/plain' }); s.end(q.url === '/saglik' ? 'ok' : ''); });
  const wss = new WebSocketServer({ server: hs, maxPayload: 256 * 1024,
    verifyClient: ({ req }) => {
      const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (IZINLI.length && !IZINLI.includes(ip)) return false;
      return imzaOk(req.headers['x-kanka-imza']);
    } });
  wss.on('connection', ws => {
    // Tek ana sunucu: yeni bağlantı gelince eskisi kapanır. Kayıtlar kapanmaz: ana sunucu yeniden başlarken yayınlar sürer,
    // yeni süreç 'liste' ile öğrenip geri dönenleri devralır, dönmeyenleri kendisi kapatır.
    if (ana && ana !== ws) try { ana.close(4000, 'yeni-baglanti'); } catch {}
    ana = ws; ws.canli = true; anaYok = 0;
    console.log('Ana sunucu bağlandı');
    ws.on('pong', () => { ws.canli = true; });
    ws.on('message', async raw => {
      let q; try { q = JSON.parse(raw); } catch { return; }
      const f = ISLEM[q?.m]; if (!f) return ws.send(JSON.stringify({ id: q?.id, ok: false, e: 'bilinmeyen' }));
      try { const d = await f(q.d || {}); ws.send(JSON.stringify({ id: q.id, ok: true, d })); }
      catch (e) { ws.send(JSON.stringify({ id: q.id, ok: false, e: String(e?.message || e) })); if (/Channel closed|InvalidStateError: Worker closed/i.test(String(e?.message))) olduMu('istek hatası'); }
    });
    ws.on('close', () => { if (ana === ws) { ana = null; anaYok = Date.now(); console.log('Ana sunucu bağlantısı koptu'); } });
  });
  // İşçi sessizce giderse (sinyalle kapanıp 'died' gelmezse) süreç çıkar, systemd yeniden başlatır: bozuk halde ayakta kalmasın
  setInterval(async () => { for (const x of isciler) { if (x.w.closed) return olduMu('işçi kapalı');
    const t = await Promise.race([x.w.getResourceUsage().then(() => true, () => false), new Promise(r => setTimeout(() => r(false), 5000))]); if (!t) return olduMu('işçi cevap vermiyor'); } }, 20e3).unref();
  setInterval(() => { for (const ws of wss.clients) { if (!ws.canli) { try { ws.terminate(); } catch {} continue; } ws.canli = false; try { ws.ping(); } catch {} } }, 15e3).unref();
  hs.listen(PORT, ENV.SFU_SINYAL_IP || '0.0.0.0', () => console.log(`Kanka SFU ${SURUM}: sinyal ${PORT}, medya ${MEDYA_PORT}-${MEDYA_PORT + ISCI - 1} (UDP+TCP), ${ISCI} işçi, IP ${DIS_IP || DINLE_IP}`));
})().catch(e => { console.error('Açılamadı:', e); process.exit(1); });
