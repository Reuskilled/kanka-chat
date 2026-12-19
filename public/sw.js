// Kanka Chat service worker: uygulama dosyalarını ve resimleri önbellekte tutar; sunucuya ulaşılamazsa bekleme sayfası gösterir
const CACHE = 'kanka-v506';
const SHELL = ['/app', '/manifest.json', '/icon-192.png', '/icon-512.png', '/favicon.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Önbelleğe yazma: sadece tam (200) ve küçük yanıtlar. Parça (Range/206) yanıtlar, video/ses ve yarıda kesilen indirmeler
// Cache.put'ta hata veriyordu (konsolda "Cache.put() encountered a network error"); hata yakalanır, uygulama etkilenmez.
const MEDIA = /^(video|audio)\//;
function keep(req, res) {
  if (!res || res.status !== 200 || res.type !== 'basic' || req.headers.has('range')) return;
  const t = res.headers.get('content-type') || '', n = +res.headers.get('content-length') || 0;
  if (MEDIA.test(t) || n > 8e6) return;
  const c = res.clone(); caches.open(CACHE).then(x => x.put(req, c)).catch(() => {});
}
const cacheFirst = e => e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => { keep(e.request, res); return res; })));
// Sunucuya ulaşılamazsa (yeniden başlarken ya da internet gidince) tarayıcının hata sayfası yerine bu sayfa çıkar ve kendi kendine yeniden dener
const offline = () => new Response(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#09090d"><title>Kanka Chat · Bağlantı bekleniyor</title>
<style>:root{--bg:#09090d;--ink:#f4f4f8;--muted:#9fa4b8;--ac:#38bdf8;--rgb:56,189,248;--lime:#d4ff00}*{box-sizing:border-box}html,body{height:100%;margin:0}body{background:var(--bg);color:var(--ink);font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Inter,Roboto,Arial,sans-serif;display:flex;flex-direction:column;min-height:100vh;overflow-x:hidden;position:relative}.bg{position:fixed;inset:0;pointer-events:none;background-image:linear-gradient(rgba(255,255,255,.028) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.028) 1px,transparent 1px);background-size:40px 40px}.bg::before{content:'';position:absolute;width:440px;height:440px;left:50%;top:14%;transform:translateX(-50%);border-radius:50%;filter:blur(96px);opacity:.26;background:radial-gradient(circle,rgba(var(--rgb),.8),transparent 70%)}header,main,footer{position:relative;z-index:2;width:100%;max-width:1120px;margin:0 auto;padding:0 24px}header{padding-top:24px;display:flex;align-items:center;justify-content:space-between}.brand{display:inline-flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none;font-weight:800;font-size:16px}.bi{width:34px;height:34px;border-radius:9px;background:#14151d;border:1px solid rgba(255,255,255,.1);display:grid;place-items:center}.bi svg{width:22px;height:22px}.sp{display:inline-flex;align-items:center;gap:8px;padding:6px 13px;border-radius:99px;background:rgba(20,22,30,.85);border:1px solid rgba(255,255,255,.1);font-size:12px;font-weight:700;color:#d5d9e8}.sd{width:8px;height:8px;border-radius:50%;background:var(--ac);box-shadow:0 0 10px rgba(var(--rgb),.9);animation:p 1.6s ease-in-out infinite}@keyframes p{0%,100%{opacity:1}50%{opacity:.4}}main{flex:1;display:grid;place-items:center;padding:24px 0}.card{position:relative;width:100%;max-width:560px;background:rgba(16,17,24,.9);border:1px solid rgba(255,255,255,.11);border-radius:22px;padding:34px 28px 28px;text-align:center;box-shadow:0 28px 64px rgba(0,0,0,.62)}.card::before{content:'';position:absolute;left:72px;right:72px;top:-1px;height:2px;background:linear-gradient(90deg,transparent,rgba(var(--rgb),.9),transparent)}.pill{display:inline-flex;padding:5px 13px;border-radius:99px;background:rgba(var(--rgb),.12);border:1px solid rgba(var(--rgb),.4);color:var(--ac);font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase}.ic{width:64px;height:64px;margin:18px auto 16px;border-radius:50%;background:rgba(24,26,36,.95);border:2px solid rgba(var(--rgb),.4);display:grid;place-items:center;position:relative;color:var(--ac)}.ic i{position:absolute;inset:-6px;border-radius:50%;border:2px solid transparent;border-top-color:var(--ac);animation:r 1.4s linear infinite}@keyframes r{to{transform:rotate(1turn)}}.ic svg{width:28px;height:28px}h1{margin:0 0 10px;font-size:clamp(24px,4.5vw,32px);font-weight:900;letter-spacing:-.025em}.desc{margin:0 auto;max-width:430px;font-size:15px;line-height:1.55;color:var(--muted)}.box{margin:20px auto 0;max-width:420px;padding:12px 15px;border-radius:12px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.09);text-align:left}.row{display:flex;justify-content:space-between;gap:8px;font-family:Consolas,ui-monospace,monospace;font-size:12px;color:#dfe3f2}.prog{margin-top:8px;height:6px;border-radius:99px;background:rgba(255,255,255,.09);overflow:hidden}.prog b{display:block;height:100%;width:0%;border-radius:99px;background:linear-gradient(90deg,var(--ac),var(--lime));transition:width .2s linear}.acts{margin-top:22px;display:flex;flex-wrap:wrap;justify-content:center;gap:10px}.btn{display:inline-flex;align-items:center;justify-content:center;height:44px;padding:0 20px;border-radius:12px;font-size:14px;font-weight:800;text-decoration:none;cursor:pointer;border:1px solid transparent;font-family:inherit}.bp{background:var(--ac);color:#0b0c10}.bs{background:rgba(28,30,42,.95);color:#edf0fa;border-color:rgba(255,255,255,.14)}footer{padding:14px 24px 20px;border-top:1px solid rgba(255,255,255,.07);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;font-size:12px;color:#7e849a;font-family:Consolas,ui-monospace,monospace}@media (max-width:640px){.card{padding:26px 18px 22px}.acts{flex-direction:column}.btn{width:100%}}</style></head>
<body><div class="bg"></div>
<header><a class="brand" href="/"><span class="bi"><svg viewBox="0 0 200 200"><path fill="#f4f4f6" d="M48 58c0-10 8-16 17-16s15 6 15 16v28l42-39c8-7 21-6 28 2 6 8 5 20-3 27l-56 50c-6 5-11 11-11 18 0 7-6 12-16 12s-16-6-16-15z"/><path fill="#d4ff00" d="M119 116c6-6 16-6 22 0l11 12c7 8 3 28-12 28h-5c-8 0-14-4-18-10l-4-8c-4-8-1-16 6-22z"/></svg></span><span>Kanka Chat</span></a><div class="sp"><span class="sd"></span><span id="sp">Ağ dinleniyor</span></div></header>
<main><section class="card" role="alert"><div class="pill" id="pl">OFFLINE · BAĞLANTI KOPTU</div><div class="ic"><i></i><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1" fill="currentColor"/></svg></div><h1 id="ht">İnternet bağlantın yok.</h1><p class="desc" id="hd">Ağa tekrar bağlandığında veya sunucu yeniden başladığında Kanka sohbetin kendiliğinden açılacak.</p><div class="box"><div class="row"><span id="st">Bağlantı kontrol ediliyor…</span><span id="tn">1. deneme</span></div><div class="prog"><b id="pb"></b></div></div><div class="acts"><button type="button" class="btn bp" id="go">Bağlantıyı Kontrol Et</button><a class="btn bs" href="/">Ana Sayfa</a></div></section></main>
<footer><span>Durum: Offline / 503 · kankahq.com</span><span>Çevrimiçi olunca otomatik yenilenir</span></footer>
<script>(function(){var n=0,w=2500,s=Date.now(),tm=0,busy=false,st=document.getElementById('st'),tn=document.getElementById('tn'),pb=document.getElementById('pb'),ht=document.getElementById('ht'),pl=document.getElementById('pl'),sp=document.getElementById('sp');function syncMode(){if(navigator.onLine){pl.textContent='503 · BAĞLANILIYOR';ht.textContent="Kanka'ya bağlanılıyor…";sp.textContent='Yeniden deneniyor';}else{pl.textContent='OFFLINE · BAĞLANTI KOPTU';ht.textContent='İnternet bağlantın yok.';sp.textContent='Çevrimdışı';}}syncMode();function draw(){if(busy){pb.style.width='100%';return;}var e=Date.now()-s,l=Math.max(0,Math.ceil((w-e)/1000));pb.style.width=Math.min(100,Math.round(e/w*100))+'%';st.textContent=l>0?'Otomatik kontrol: '+l+' sn…':'Kontrol ediliyor…';}function next(ms){w=ms;s=Date.now();clearTimeout(tm);tm=setTimeout(go,ms);draw();}function go(){if(busy)return;busy=true;n++;tn.textContent=n+'. deneme';st.textContent='Sunucu kontrol ediliyor…';pb.style.width='100%';fetch(location.href,{cache:'no-store'}).then(function(r){if(r.status>=200&&r.status<500){location.reload();return;}throw 0;}).catch(function(){busy=false;syncMode();next(Math.min(14000,2500+n*1500));});}document.getElementById('go').onclick=function(){clearTimeout(tm);go();};addEventListener('online',function(){syncMode();clearTimeout(tm);go();});addEventListener('offline',syncMode);setInterval(draw,200);next(2500);})();</script></body></html>`,
  { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/socket.io')) return;
  if (u.pathname.startsWith('/_k/')) return cacheFirst(e); // uygulama paketi: adı içeriğe göre değişir, önbellekteki hep doğru
  if (u.pathname.startsWith('/emoji/')) return cacheFirst(e); // emoji resimleri: sürüm klasörlü, hiç değişmez
  if (u.pathname.startsWith('/uploads/') || u.pathname.startsWith('/gimg') || /^\/fonts\/.+\.woff2$/.test(u.pathname)) { // resimler ve yazı tipleri: önce önbellek
    if (e.request.headers.has('range')) return; // video/ses parça parça gelir: tarayıcıya bırak
    return cacheFirst(e);
  }
  const nav = e.request.mode === 'navigate';
  e.respondWith(fetch(e.request).then(res => { keep(e.request, res); return res; }) // diğerleri: önce ağ, olmazsa önbellek
    // Sayfa açılışı sunucusuz çalışamaz (Socket.IO gerekir): önbellekteki kabuk yerine bekleme sayfası. Diğerleri önbellekten.
    .catch(() => nav ? offline() : caches.match(e.request).then(r => r || Response.error())));
});
// Telefona bildirim: uygulama kapalıyken sunucudan gelir
// Uçtan uca şifreli mesaj: sunucu içeriği bilmez; önizleme bu cihazda kayıtlı sohbet anahtarıyla burada açılır
const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
function ckOf(key) { return new Promise(res => { try { const r = indexedDB.open('kanka-e2e', 1); r.onupgradeneeded = () => r.result.createObjectStore('k');
  r.onsuccess = () => { try { const q = r.result.transaction('k').objectStore('k').get(key); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); } catch { res(null); } }; r.onerror = () => res(null); } catch { res(null); } }); }
async function e2ePeek(d) {
  try {
    const raw = await ckOf('ck:' + d.ch + '|' + d.e.enc.ep); if (!raw) return null;
    const te = new TextEncoder(), C = crypto.subtle, key = await C.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const o = JSON.parse(new TextDecoder().decode(await C.decrypt({ name: 'AES-GCM', iv: b64d(d.e.enc.iv), additionalData: te.encode(d.e.cid || d.ch) }, key, b64d(d.e.enc.ct))));
    const hk = await C.importKey('raw', b64d(o.fk), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const fc = btoa(String.fromCharCode(...new Uint8Array(await C.sign('HMAC', hk, te.encode(o.p))))), x = JSON.parse(o.p);
    if (fc !== d.e.fc || x.a !== d.from) return null;
    return (typeof x.t === 'string' && x.t.trim() ? x.t : x.g ? 'GIF gönderdi' : x.au ? '🎤 Ses mesajı' : Array.isArray(x.f) && x.f.length ? '📎 Dosya gönderdi' : null)?.slice(0, 160) || null;
  } catch { return null; }
}
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async cs => {
    if (!d.test && cs.some(c => c.visibilityState === 'visible' && c.focused)) return; // zaten bakıyor (deneme bildirimi her zaman görünür)
    if (d.e?.enc && d.ch) d.body = await e2ePeek(d) || d.body;
    return self.registration.showNotification(d.title || 'Kanka Chat', {
      body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: d.tag || 'kanka', renotify: true,
      data: { ch: d.ch || null, from: d.from || null, dm: !!d.dm, friend: !!d.friend, tk: d.tk || null }, vibrate: [80, 40, 80] });
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const d = e.notification.data || {}, q = d.friend ? '?ac=arkadaslar' : d.tk && !d.ch ? `?takim=${encodeURIComponent(d.tk)}` : d.ch ? `?ac=${encodeURIComponent(d.ch)}${d.from ? '&kim=' + encodeURIComponent(d.from) : ''}` : '';
  // Açık Kanka sekmesi varsa yenisini açma: o sekmeyi öne getir ve sohbeti orada aç
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async cs => {
    // Uygulama sekmesi: /app ya da gezinirken aldığı /kanal/... adresi (tanıtım sayfası sekmesi sohbet açamaz). Eskiden sadece /app aranıyordu;
    // adres /kanal/... olunca açık pencere bulunamıyor, uygulama baştan yükleniyordu (önce son sunucu görünüyordu, DM'e sonradan geçiyordu)
    cs = cs.filter(c => { const u = new URL(c.url); return u.origin === self.location.origin && (u.pathname === '/app' || u.pathname === '/kanal' || u.pathname.startsWith('/kanal/')); });
    const c = cs.find(c => c.focused) || cs.find(c => c.visibilityState === 'visible') || cs[0];
    if (!c) return self.clients.openWindow('/app' + q);
    c.postMessage({ kankaOpen: d });
    try { return await c.focus(); }
    catch { try { const n = await c.navigate('/app' + q); return n?.focus(); } catch { return self.clients.openWindow('/app' + q); } }
  }));
});
