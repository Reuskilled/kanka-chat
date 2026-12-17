// Kanka Chat masaüstü uygulaması
// Sohbeti kendi penceresinde açar, sistem tepsisinde yaşar, oyun ve Spotify'ı arka planda algılar.
// Kurulum/kaldırma sırasında Squirrel kısayolları oluşturur ve hemen çıkar
if (require('electron-squirrel-startup')) process.exit(0);
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, dialog, Notification, autoUpdater, screen, globalShortcut, powerMonitor } = require('electron');
// Köprü çağrıları sadece Kanka'nın kendi sayfasından gelirse çalışsın (başka bir sayfa/çerçeve bilgisayara erişemesin)
{ const trusted = e => { try { const u = new URL(e.senderFrame?.url || ''); return u.origin === new URL(config.server).origin && e.senderFrame === e.sender.mainFrame; } catch { return false; } };
  const h = ipcMain.handle.bind(ipcMain), o = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (ch, fn) => h(ch, (e, ...a) => trusted(e) ? fn(e, ...a) : null);
  ipcMain.on = (ch, fn) => o(ch, (e, ...a) => { if (trusted(e)) fn(e, ...a); }); }
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
// Ana süreçte beklenmeyen bir hata olursa kullanıcıya çirkin hata kutusu gösterme, sadece kaydet
process.on('uncaughtException', e => { try { console.error('[kanka] hata:', e?.stack || e); } catch {} });

const DEFAULT_SERVER = 'https://kankahq.com';
const isOldServer = u => /^https:\/\/[\d-]+\.sslip\.io\/?$/.test(String(u || '')); // eski sürümlerin bağlandığı geçici adres
const CONFIG = () => path.join(app.getPath('userData'), 'ayarlar.json');
let config = { server: DEFAULT_SERVER, presenceKey: null, startHidden: false };
// Windows'ta pencere kısmen kapalıyken ayarlar ekranının bozuk çizilmesini önler
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// Oyun oynarken Kanka arka planda (simge durumunda / tepside) kalıyor. Chromium arka plandaki sayfanın önceliğini ve
// zamanlayıcılarını kısıyordu: yayın kodlaması ve ses işleme oyunla yarışıp takılıyor, izleyenlere ses kesik gidiyordu.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
try { Object.assign(config, JSON.parse(fs.readFileSync(CONFIG(), 'utf8'))); } catch {}
// Eski sürümler yerel sunucuya bağlıydı: kullanıcı adresi kendisi seçmediyse yeni sunucuya geç
if ((!config.serverChosen || isOldServer(config.server)) && config.server !== DEFAULT_SERVER) { config.server = DEFAULT_SERVER; config.presenceKey = null; }
const saveConfig = () => { try { fs.writeFileSync(CONFIG(), JSON.stringify(config, null, 2)); } catch {} };
// Bu bilgisayarın kimliği: aynı hesap birden fazla bilgisayarda açıkken sunucu bildirimleri karıştırmasın
if (!config.devId) { config.devId = require('crypto').randomBytes(8).toString('hex'); saveConfig(); }

let win = null, tray = null, quitting = false, splash = null, splashShown = 0;
const ICON = path.join(__dirname, 'icon.png');

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => showWindow());
app.setAppUserModelId('com.kanka.chat');

function showWindow() {
  // Kapanış yarıda kaldıysa ya da pencere yok olduysa: takılı kalma, temiz başla
  if (quitting) { app.relaunch(); app.exit(0); return; }
  if (!win || win.isDestroyed()) { win = null; return createWindow(); }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  if (win._maxla) { delete win._maxla; win.maximize(); }
}

function createSplash() {
  splash = new BrowserWindow({ width: 300, height: 340, frame: false, resizable: false, transparent: true, alwaysOnTop: true, skipTaskbar: false,
    center: true, show: false, title: 'Kanka Chat', icon: ICON, webPreferences: { contextIsolation: true } });
  splash.loadFile(path.join(__dirname, 'splash.html'));
  splash.once('ready-to-show', () => { splash.show(); splashShown = Date.now(); });
}
const setSplash = (t, sub = '', pct = null) => splash && !splash.isDestroyed() && splash.webContents.executeJavaScript(`setStatus(${JSON.stringify(t)}, ${JSON.stringify(sub)}, ${pct})`).catch(() => {});
function finishSplash() {
  if (!splash || splash.isDestroyed()) return;
  setSplash('Hazır!');
  const wait = Math.max(0, 1400 - (Date.now() - splashShown)); // çok hızlı açılsa bile animasyon görünsün
  setTimeout(() => {
    if (win && !win.isDestroyed() && !(config.startHidden && (process.argv.includes('--hidden') || process.argv.includes('--autostart')))) { win.show(); win.focus(); }
    splash?.destroy(); splash = null;
  }, wait);
}

// ---------------- Otomatik güncelleme (Squirrel) ----------------
// Açılışta (pencere gelmeden önce) yeni sürüm varsa indirilip hemen kurulur. Uygulama AÇILDIKTAN sonra inen güncelleme
// uygulamayı ASLA kendiliğinden kapatmaz: "güncelleme hazır" çubuğu çıkar; kişi isterse yeniden başlatır, istemezse
// bir sonraki açılışta ya da uygulama kimse kullanmıyorken (tepside/simge durumunda, seste değil, bilgisayar 15 dk boşta)
// sessizce kurulur ve yine tepside açılır.
// 1.2.17'ye kadar: açılıştaki once('update-downloaded') dinleyicisi açılış bitince silinmiyordu; 10 dakikalık kontrolde yeni
// sürüm inince uygulama 0,9 sn sonra aniden kapanıp yeniden açılıyordu (seste olanların bile).
let startupUpd = false;
function checkUpdates() {
  return new Promise(resolve => {
    if (!app.isPackaged || process.platform !== 'win32') return resolve();
    let done = false, t = null;
    const off = () => { for (const [ev, f] of [['update-not-available', end], ['error', end], ['update-available', onAvail], ['update-downloaded', onDl]]) autoUpdater.removeListener(ev, f); };
    function end() { if (done) return; done = true; startupUpd = false; clearTimeout(t); off(); resolve(); }
    // Yeni sürüm bulundu: indirme bitene kadar açılış ekranında bekle (en fazla 60 sn; yavaş internette sonra arka planda iner)
    function onAvail() { setSplash('Güncelleme indiriliyor…', 'Yeni özellikler geliyor'); clearTimeout(t); t = setTimeout(end, 60e3); }
    function onDl() { if (done || !startupUpd) return; off(); setSplash('Güncelleme kuruluyor…', 'Kanka Chat yeniden başlayacak'); if (!splash) { config.sessizBasla = true; saveConfig(); } setTimeout(() => { quitting = true; autoUpdater.quitAndInstall(); }, 900); }
    try {
      startupUpd = true;
      autoUpdater.setFeedURL({ url: config.server.replace(/\/$/, '') + '/indir' });
      autoUpdater.on('update-not-available', end); autoUpdater.on('error', end); autoUpdater.on('update-available', onAvail); autoUpdater.on('update-downloaded', onDl);
      autoUpdater.checkForUpdates();
      t = setTimeout(end, 8000); // sunucu yavaşsa açılışı bekletme; indirme arka planda sürer
    } catch { end(); }
  });
}
autoUpdater.on?.('error', e => { try { console.warn('[kanka] güncelleme denetlenemedi:', e?.message || e); } catch {} }); // sunucu güncellenirken /indir birkaç sn cevap vermez: hata yutulur, 10 dk sonra yeniden denenir
setInterval(() => { try { if (app.isPackaged && process.platform === 'win32' && !updateReady && !startupUpd) autoUpdater.checkForUpdates(); } catch {} }, 10 * 60e3);
let updateReady = false;
autoUpdater.on?.('update-downloaded', (e, notes, version) => {
  if (startupUpd) return; // açılıştaysa checkUpdates kurar
  updateReady = true;
  if (win && !win.isDestroyed()) win.webContents.send('kanka:update-ready', version || '');
  if (!win?.isVisible() && Notification.isSupported()) {
    const n = new Notification({ title: 'Kanka Chat güncellemesi hazır', body: 'Yeniden başlatmak için tıkla. Tıklamazsan uygulama boştayken kendiliğinden kurulur.', icon: ICON });
    n.on('click', () => { quitting = true; autoUpdater.quitAndInstall(); }); n.show();
  }
});
// Hazır güncelleme, kimse kullanmıyorken sessizce kurulur: pencere gizli ya da simge durumunda (ya da ekran kilitli),
// seste değil (katman durumu boş) ve bilgisayar 15 dakikadır boşta. Yeniden açılınca tepside başlar, kimse fark etmez.
setInterval(() => {
  if (!updateReady || quitting || ovState) return;
  let idle = 0; try { idle = powerMonitor.getSystemIdleTime(); } catch { return; }
  const away = screenLocked || !win || win.isDestroyed() || !win.isVisible() || win.isMinimized();
  if (!away || idle < 15 * 60) return;
  config.sessizBasla = true; saveConfig(); quitting = true;
  try { autoUpdater.quitAndInstall(); } catch { quitting = false; }
}, 60e3);
ipcMain.handle('kanka:install-update', () => { if (!updateReady) return { ok: false }; quitting = true; setTimeout(() => autoUpdater.quitAndInstall(), 200); return { ok: true }; });
ipcMain.handle('kanka:update-pending', () => updateReady);

function createWindow(o = {}) {
  const gizli = !!o.gizli; // gizli: kesintisiz güncellemede yeni sürüm arka planda açılır, hazır olunca eskisiyle yer değiştirir
  const w = new BrowserWindow({
    width: 1280, height: 820, minWidth: 420, minHeight: 560,
    backgroundColor: '#09090b', title: 'Kanka Chat', icon: ICON, show: false, autoHideMenuBar: true,
    // Windows'un açık renkli başlık çubuğu yerine temaya uyan koyu çubuk (butonlar Windows'un kendi butonları)
    titleBarStyle: 'hidden', titleBarOverlay: { color: config.tbColor || '#09090b', symbolColor: config.tbSymbol || '#a1a1aa', height: 34 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false, backgroundThrottling: false },
  });
  w.removeMenu();
  if (!gizli) win = w;
  w.loadURL(gizli ? appUrl() + '?devir=1' : config.server).catch(() => gizli ? devirIptal('yüklenemedi') : showOffline());
  w.webContents.on('did-fail-load', (e, code, desc, url, isMain) => { if (!isMain || code === -3) return; if (w !== win) return devirIptal('yüklenemedi'); showOffline(); });
  // Sunucu güncellenirken (birkaç saniye kapalı) yenilenirse 502/503 boş sayfası gelir: karanlık ekranda kalma, kendiliğinden tekrar dene
  w.webContents.on('did-navigate', (e, url, code) => { if (/^https?:/.test(url) && code >= 500) { if (w !== win) return devirIptal('sunucu hatası'); showOffline(true); } else if (/^https?:/.test(url) && w === win) offlineTries = 0; });
  // Sayfa çöktü ya da dondu: boş pencere bırakma, yeniden yükle
  w.webContents.on('render-process-gone', (e, d) => { if (d.reason === 'clean-exit') return; if (w !== win) return devirIptal('sayfa çöktü'); setTimeout(() => !w.isDestroyed() && w.loadURL(appUrl()).catch(() => showOffline()), 800); });
  w.on('unresponsive', () => { clearTimeout(w._hang); w._hang = setTimeout(() => { if (w && !w.isDestroyed()) w.webContents.reload(); }, 8000); });
  w.on('responsive', () => clearTimeout(w?._hang));
  // Bazı ekran kartlarında yenilemeden sonra pencere karanlık kalıyordu: her yüklemede bir kez yeniden çizdir
  w.webContents.on('did-finish-load', () => { for (const t of [300, 1200]) setTimeout(() => { try { if (w && !w.isDestroyed()) w.webContents.invalidate(); } catch {} }, t); });
  if (!gizli) { w.webContents.once('did-finish-load', finishSplash); w.webContents.once('did-fail-load', () => setTimeout(finishSplash, 500)); }
  // Dış linkleri tarayıcıda aç
  // Yayını ayrı pencerede izleme (Discord'daki "pencereye al"): sayfa boş bir pencere açıp yayını içine koyar.
  // Pencere normal bir penceredir: başka ekrana taşınabilir, tam ekran yapılabilir.
  w.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (url === 'about:blank' && frameName === 'kanka-yayin') return { action: 'allow', overrideBrowserWindowOptions: {
      width: 1280, height: 760, minWidth: 320, minHeight: 200, backgroundColor: '#000000', title: 'Kanka Chat · Yayın', icon: ICON, autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } } };
    if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' };
  });
  w.webContents.on('did-create-window', w => { try { w.removeMenu(); w.webContents.on('will-navigate', e => e.preventDefault()); w.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch {} });
  // Sadece Kanka'nın kendi adresinde gezinilsin (ör. "kankahq.com.sahte-site.com" gibi benzer adresler engellenir)
  const sameOrigin = url => { try { return new URL(url).origin === new URL(config.server).origin; } catch { return false; } };
  const guard = (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } };
  w.webContents.on('will-navigate', guard);
  w.webContents.on('will-redirect', guard);
  // Mikrofon, kamera, ekran paylaşımı ve bildirim izinleri
  w.webContents.session.setPermissionRequestHandler((wc, perm, cb) => cb(['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen', 'display-capture'].includes(perm)));
  w.webContents.session.setDisplayMediaRequestHandler((req, cb) => {
    const { desktopCapturer } = require('electron');
    const chosen = pendingPick; pendingPick = null;
    desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } }).then(async sources => {
      let s = chosen && sources.find(x => x.id === chosen.id);
      // Oyun penceresi seçildiyse ve oyun tam ekrandaysa: Windows pencerenin görüntüsünü vermiyor (yayında siyah).
      // Onun yerine oyunun bulunduğu ekranı yakala; sayfa, oyun o ekranda görünmediği sürece yayını duraklatır.
      const hm = chosen && process.platform === 'win32' && chosen.mode !== 'window' && /^window:(\d+):/.exec(chosen.id);
      if (hm) { try { const g = gameWatch(hm[1]); const st = g.st || await g.ready; if (st?.mon && (st.full || chosen.mode === 'monitor')) { const scr = screenFor(st.mon, sources); if (scr) s = scr; } } catch {} }
      if (s) return cb(chosen.audio && process.platform === 'win32' ? { video: s, audio: 'loopback' } : { video: s });
      pickSource(sources, cb);
    }).catch(() => cb({}));
  }, { useSystemPicker: true });
  // Kapatınca tepsiye küçült
  w.on('closed', () => { if (win === w) win = null; });
  w.on('close', e => {
    if (quitting || w !== win) return;
    e.preventDefault(); w.hide();
    if (!config.trayHintShown && Notification.isSupported()) {
      new Notification({ title: 'Kanka Chat arka planda', body: 'Saatin yanındaki simgeden tekrar açabilirsin. Kapatmak için simgeye sağ tıkla › Çıkış.', icon: ICON }).show();
      config.trayHintShown = true; saveConfig();
    }
  });
  return w;
}

// ---------------- Kesintisiz güncelleme (devir) ----------------
// Sayfanın yeni sürümü çıkınca sayfa yenilenmez: yeni sürüm gizli bir pencerede açılır, aynı sohbeti açar, sesteysen odaya mikrofonu
// kapalı bağlanır. Hazır olunca eski pencere susar, yenisi aynı yerde ve boyutta gösterilir, eskisi kapanır. 45 sn'de hazır olmazsa iptal.
let devir = null;
function devirKapat() { if (!devir) return; const { eski } = devir; clearTimeout(devir.t); clearTimeout(devir.bitis); devir = null; try { if (eski && !eski.isDestroyed()) eski.destroy(); } catch {} }
function devirIptal(neden) {
  if (!devir || devir.gecti) return;
  const { w, eski } = devir; clearTimeout(devir.t); devir = null;
  try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
  try { if (eski && !eski.isDestroyed()) eski.webContents.send('kanka:devir', 'iptal'); } catch {}
  console.warn('[kanka] kesintisiz güncelleme iptal:', neden);
}
ipcMain.handle('kanka:devir-baslat', (e, st) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents || devir || quitting || !st || typeof st !== 'object') return false;
  let durum; try { durum = JSON.parse(JSON.stringify(st)); } catch { return false; }
  const eski = win; devir = { eski, st: durum, w: null };
  try { devir.w = createWindow({ gizli: true }); } catch (er) { devir = null; return false; }
  devir.t = setTimeout(() => devirIptal('zaman aşımı'), 45e3);
  return true;
});
ipcMain.handle('kanka:devir-durum', e => devir && devir.w && e.sender === devir.w.webContents ? devir.st : null);
ipcMain.on('kanka:devir-iptal', e => { if (devir && devir.w && e.sender === devir.w.webContents) devirIptal('sayfa vazgeçti'); });
ipcMain.on('kanka:devir-hazir', e => {
  if (!devir || !devir.w || e.sender !== devir.w.webContents || devir.gecti) return;
  const { w, eski } = devir; clearTimeout(devir.t); devir.gecti = true;
  try { if (!eski.isDestroyed()) eski.webContents.send('kanka:devir', 'sus'); } catch {}
  try { w.webContents.send('kanka:devir', 'tamam'); } catch {}
  // Yer değiştir: aynı boyut ve konum, aynı görünürlük (tepsideyse tepside kalır)
  try {
    const gorunur = !eski.isDestroyed() && eski.isVisible() && !eski.isMinimized(), odak = !eski.isDestroyed() && eski.isFocused();
    if (!eski.isDestroyed()) {
      if (eski.isFullScreen()) { if (odak) w.setFullScreen(true); }
      else { w.setBounds(eski.getNormalBounds ? eski.getNormalBounds() : eski.getBounds()); if (eski.isMaximized()) { if (gorunur && odak) w.maximize(); else w._maxla = true; } }
      if (eski.isMinimized()) w.minimize();
    }
    if (gorunur && odak) w.show();
    else if (gorunur) {
      // Kanka görünür ama başka uygulama (oyun) önde: yeni pencere en üstte açılırsa oyunun önüne fırlıyordu (tam ekran oyun alta iniyordu).
      // Eski pencerenin z-sırasına, etkinleştirmeden konur (moveAbove: SWP_NOACTIVATE + SWP_SHOWWINDOW); oyun önde ve odakta kalır.
      // Büyütülmüşse büyütme etkinleştirdiği için şimdilik aynı alanı kaplar, kişi pencereye dönünce büyütülür.
      if (eski.isMaximized() || eski.isFullScreen()) { w.setBounds(eski.getBounds()); w._maxla = eski.isMaximized(); }
      try { w.moveAbove(eski.getMediaSourceId()); } catch {}
      w.showInactive(); // zaten görünürse z-sırasına dokunmaz; Chromium'un "gösterildi" durumu da kesinleşir
      if (w._maxla) w.once('focus', () => { if (w._maxla && !w.isDestroyed()) { delete w._maxla; w.maximize(); } });
    }
    if (!eski.isDestroyed()) eski.hide();
  } catch {}
  win = w;
  devir.bitis = setTimeout(devirKapat, 4000); // yeni sayfa sesi devraldığını söyleyince (ya da en geç 4 sn) eski pencere kapanır
});
ipcMain.on('kanka:devir-bitti', e => { if (devir && devir.w && e.sender === devir.w.webContents && devir.gecti) devirKapat(); });

// Windows'ta bazı ekran kartlarında pencerenin bir kısmı çizilmeden kalabiliyor: sayfa isteyince tüm pencereyi yeniden çiz
ipcMain.on('kanka:repaint', () => { try { if (win && !win.isDestroyed()) win.webContents.invalidate(); } catch {} });
// Uygulama içi yayın seçicisi: pencere ve ekranları küçük resimleriyle listeler
let pendingPick = null;
ipcMain.handle('kanka:sources', async () => {
  const { desktopCapturer } = require('electron');
  const list = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 384, height: 216 }, fetchWindowIcons: true });
  return list.filter(x => x.name && !/^Kanka Chat$/.test(x.name)).map(x => ({ id: x.id, name: x.name, screen: x.id.startsWith('screen:'), thumb: x.thumbnail.toDataURL(), icon: x.appIcon && !x.appIcon.isEmpty() ? x.appIcon.resize({ width: 32 }).toDataURL() : null }));
});
ipcMain.handle('kanka:pick', (e, p) => { pendingPick = p && typeof p.id === 'string' ? { id: p.id, audio: !!p.audio, mode: ['auto', 'window', 'monitor'].includes(p.mode) ? p.mode : 'auto' } : null; return true; });
// ---- Tam ekran oyun yakalama ----
// Seçilen oyun penceresini küçük bir yardımcı izler (oyun-izle.cs, PowerShell ile derlenir): tam ekran mı, ekranda gerçekten
// oyun mu görünüyor. Durum sayfaya 'kanka:gameCap' ile gider; sayfa tam ekranda ekran yakalamaya geçer, oyun alta alınınca
// yayını duraklatır (masaüstü/başka pencere yayına gitmez), oyun pencereye alınınca pencere yakalamaya döner.
let gameW = null;
function gameWatchStop() { try { gameW?.proc?.kill(); } catch {} gameW = null; }
function gameWatch(hwnd) {
  hwnd = String(hwnd).replace(/\D/g, '');
  if (gameW && gameW.hwnd === hwnd) return gameW;
  gameWatchStop();
  const g = { hwnd, st: null }; let done; g.ready = new Promise(r => { done = r; setTimeout(() => r(null), 5000); });
  try { g.proc = spawn('powershell', require('./oyun-izle.js').oyunIzleKomut(hwnd), { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { done(null); return g; }
  let buf = '';
  g.proc.stdout.setEncoding('utf8');
  g.proc.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!l) continue;
    const m = /^([01])([01])([01])\|(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/.exec(l);
    g.st = l === 'yok' ? { gone: true } : m ? { full: m[1] === '1', vis: m[2] === '1', win: m[3] === '1', mon: m.slice(4).map(Number) } : g.st;
    done(g.st); if (gameW === g && win && !win.isDestroyed()) win.webContents.send('kanka:gameCap', g.st); } });
  g.proc.on('exit', () => { done(null); if (gameW === g) { gameW = null; if (win && !win.isDestroyed()) win.webContents.send('kanka:gameCap', { gone: true }); } });
  gameW = g; return g;
}
// Oyunun bulunduğu ekranın yakalama kaynağı (ekranın fiziksel köşesi Electron ekranlarıyla eşleştirilir)
function screenFor(mon, sources) {
  const scr = sources.filter(x => x.id.startsWith('screen:'));
  if (scr.length === 1) return scr[0];
  try {
    const d = screen.getAllDisplays().find(d => { const r = process.platform === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds; return Math.abs(r.x - mon[0]) <= 2 && Math.abs(r.y - mon[1]) <= 2; });
    if (d) return scr.find(x => String(x.display_id) === String(d.id)) || null;
  } catch {}
  return null;
}
ipcMain.on('kanka:gameCapStop', () => gameWatchStop());
app.on('will-quit', () => gameWatchStop());

function pickSource(sources, cb) {
  // Sistem seçicisi yoksa: basit bir seçim penceresi
  const names = sources.map(s => s.name.slice(0, 60));
  dialog.showMessageBox(win, { type: 'question', title: 'Ekran paylaş', message: 'Neyi paylaşmak istiyorsun?', buttons: [...names.slice(0, 8), 'Vazgeç'], cancelId: Math.min(names.length, 8) })
    .then(r => { const s = sources[r.response]; s ? cb({ video: s }) : cb({}); });
}

let offlineTries = 0, offlineT = null;
const appUrl = () => config.server.replace(/\/$/, '') + '/app';
function showOffline(updating) {
  if (!win || win.isDestroyed()) return;
  offlineTries++; clearTimeout(offlineT);
  const wait = Math.min(3000 * offlineTries, 15000); // 3, 6, 9… en çok 15 sn
  offlineT = setTimeout(() => win && !win.isDestroyed() && win.loadURL(appUrl()).catch(() => {}), wait);
  if (updating && offlineTries < 4) { // güncelleme sırasında kısa kesinti: sade bir bekleme ekranı
    const w = `<html><body style="margin:0;height:100vh;-webkit-app-region:drag;display:flex;align-items:center;justify-content:center;background:#09090b;color:#a1a1aa;font-family:Segoe UI,sans-serif">Kanka Chat güncelleniyor, birkaç saniye…</body></html>`;
    return win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(w)).catch(() => {});
  }
  const html = `<html><body style="margin:0;height:100vh;-webkit-app-region:drag;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;font-family:Segoe UI,sans-serif;text-align:center">
    <div><div style="font-size:22px;font-weight:800;margin-bottom:8px">Kanka Chat'e bağlanılamadı</div>
    <div style="color:#a1a1aa;margin-bottom:18px">Sunucu: ${config.server}<br>İnternetini kontrol et. ${Math.round(wait / 1000)} saniye içinde kendiliğinden tekrar denenecek.</div>
    <a href="${appUrl()}" style="color:#d4ff00;font-weight:800;-webkit-app-region:no-drag">Şimdi tekrar dene</a></div></body></html>`;
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
}

function buildTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Kanka Chat');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Kanka Chat\'i aç', click: showWindow },
    { type: 'separator' },
    { label: lastStatus, enabled: false },
    { label: 'Bilgisayar açılınca başlat', type: 'checkbox', checked: autostartOn(),
      click: i => { setAutostart(i.checked); } },
    { label: 'Sunucu adresini değiştir…', click: changeServer },
    { type: 'separator' },
    { label: 'Çıkış', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu());
  tray.on('click', showWindow);
  { let son = lastStatus; setInterval(() => { if (lastStatus !== son) { son = lastStatus; tray.setContextMenu(menu()); } }, 15000); } // menü sadece durum değişince yeniden kurulur
}

async function changeServer() {
  showWindow();
  const cur = config.server;
  const v = await win.webContents.executeJavaScript(`prompt('Kanka Chat sunucu adresi:', ${JSON.stringify(cur)})`).catch(() => null);
  if (v && /^https?:\/\/\S+$/.test(v.trim())) { config.server = v.trim().replace(/\/$/, ''); config.serverChosen = true; config.presenceKey = null; saveConfig(); win.loadURL(config.server).catch(() => showOffline()); }
}

// ---------------- Oyun ve Spotify algılama ----------------
const RICH = require('./rich');
app.whenReady().then(() => { try { RICH.setLog(path.join(app.getPath('userData'), 'mac-gunlugu.txt')); } catch {} });
// PowerShell betikleri: Türkçe karakterler bozulmasın diye UTF-8, komut satırına UTF-16 base64 olarak verilir
const enc = src => Buffer.from(src, 'utf16le').toString('base64');
const PS_MEDIA = enc(`[Console]::OutputEncoding=[Text.Encoding]::UTF8
Get-Process Spotify,javaw -ErrorAction SilentlyContinue | Where-Object MainWindowTitle | ForEach-Object { 'T' + (@{ p = $_.ProcessName; t = $_.MainWindowTitle } | ConvertTo-Json -Compress) }
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $at = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
  function W($op, $t) { $task = $at.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(3000); $task.Result }
  $M = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $P = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
  $mgr = W ($M::RequestAsync()) $M
  foreach ($x in $mgr.GetSessions()) {
    if ([string]$x.GetPlaybackInfo().PlaybackStatus -ne 'Playing') { continue }
    $p = W ($x.TryGetMediaPropertiesAsync()) $P
    $tl = $x.GetTimelineProperties()
    $age = 0; try { $age = [int]([DateTimeOffset]::Now - $tl.LastUpdatedTime).TotalMilliseconds } catch {}
    'M' + (@{ app = $x.SourceAppUserModelId; artist = $p.Artist; title = $p.Title; album = $p.AlbumTitle; pos = [int]$tl.Position.TotalMilliseconds; end = [int]$tl.EndTime.TotalMilliseconds; age = $age } | ConvertTo-Json -Compress)
  }
} catch {}`);
const PS_LOL = enc(`(Get-CimInstance Win32_Process -Filter "Name='LeagueClientUx.exe'" -ErrorAction SilentlyContinue | Select-Object -First 1).CommandLine`);
// Listede olmayan oyunlar: Steam / Epic / Xbox oyun klasöründen çalışan ve penceresi olan program oyun sayılır, adı klasörden gelir
const PS_WIN = enc('Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.ProcessName }'); // penceresi olan işlemler
const PS_LIB = enc(`[Console]::OutputEncoding=[Text.Encoding]::UTF8
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -match '\\\\(steamapps\\\\common|Epic Games|XboxGames)\\\\' } | ForEach-Object { $_.Path }`);
const LIB_SKIP = /(launcher|crash|setup|redist|anticheat|easyanticheat|battleye|unins|updater|helper|bootstrap|report|vcredist|dxsetup|overlay)/i;
const LIB_TOOLS = /^(steamworks shared|steamvr|wallpaper[ _]engine|soundpad|steam controller configs|common redistributables|lossless scaling|obs studio)$/i;
function libGame(out) {
  for (const p of out.split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const m = /\\(?:steamapps\\common|Epic Games|XboxGames)\\([^\\]+)\\/i.exec(p), exe = p.split('\\').pop();
    if (!m || LIB_SKIP.test(exe) || LIB_TOOLS.test(m[1])) continue;
    return m[1].replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  return null;
}
const ps = b64 => run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64]);
// Tek, sürekli açık PowerShell yardımcısı: her 10 saniyede yeni PowerShell açmak (her seferinde .NET'i baştan yüklemek)
// uygulamanın işlemci kullanımının büyük kısmıydı. Yardımcı bir kez açılır, komut alır, cevabı verir.
// Çalışmazsa eski yönteme (her seferinde ayrı çağrı) düşülür, algılama bozulmaz.
const PSH_END = '<<KANKA-SON>>';
const PSH_SRC = `$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$script:mr = $false
function Init-Media {
  if ($script:mr) { return }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $script:at = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
  $script:M = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $script:P = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
  $script:mr = $true
}
function W($op, $t) { $task = $script:at.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(3000); $task.Result }
while ($true) {
  $cmd = [Console]::In.ReadLine()
  if ($cmd -eq $null) { break }
  try {
    if ($cmd -eq 'PROCS') { Get-Process | ForEach-Object { $_.ProcessName + '|' + $_.Id + '|' + [int]($_.MainWindowHandle -ne 0) } }
    elseif ($cmd -eq 'LIB') { Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -match '\\\\(steamapps\\\\common|Epic Games|XboxGames)\\\\' } | ForEach-Object { $_.Path } }
    elseif ($cmd -eq 'LOL') { (Get-CimInstance Win32_Process -Filter "Name='LeagueClientUx.exe'" | Select-Object -First 1).CommandLine }
    elseif ($cmd -eq 'MEDIA') {
      Get-Process Spotify,javaw | Where-Object MainWindowTitle | ForEach-Object { 'T' + (@{ p = $_.ProcessName; t = $_.MainWindowTitle } | ConvertTo-Json -Compress) }
      try {
        Init-Media
        $mgr = W ($script:M::RequestAsync()) $script:M
        foreach ($x in $mgr.GetSessions()) {
          if ([string]$x.GetPlaybackInfo().PlaybackStatus -ne 'Playing') { continue }
          $p = W ($x.TryGetMediaPropertiesAsync()) $script:P
          $tl = $x.GetTimelineProperties()
          $age = 0; try { $age = [int]([DateTimeOffset]::Now - $tl.LastUpdatedTime).TotalMilliseconds } catch {}
          'M' + (@{ app = $x.SourceAppUserModelId; artist = $p.Artist; title = $p.Title; album = $p.AlbumTitle; pos = [int]$tl.Position.TotalMilliseconds; end = [int]$tl.EndTime.TotalMilliseconds; age = $age } | ConvertTo-Json -Compress)
        }
      } catch {}
    }
  } catch {}
  [Console]::Out.WriteLine('${PSH_END}'); [Console]::Out.Flush()
}`;
let psh = null, pshBuf = '', pshWait = null, pshChain = Promise.resolve(), pshFails = 0;
function pshStart() {
  if (psh) return psh;
  try {
    psh = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(PSH_SRC)], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    psh.stdout.setEncoding('utf8'); pshBuf = '';
    psh.stdout.on('data', d => { pshBuf += d; const i = pshBuf.indexOf(PSH_END); if (i >= 0 && pshWait) { const out = pshBuf.slice(0, i); pshBuf = pshBuf.slice(i + PSH_END.length).replace(/^\r?\n/, ''); const w = pshWait; pshWait = null; w(out); } });
    psh.on('exit', () => { psh = null; if (pshWait) { const w = pshWait; pshWait = null; w(null); } });
    psh.on('error', () => { psh = null; });
  } catch { psh = null; }
  return psh;
}
// Bir komut gönder, cevabı bekle. Yardımcı çalışmıyorsa null döner (çağıran eski yönteme düşer).
function psq(cmd) {
  if (process.platform !== 'win32' || pshFails >= 3) return Promise.resolve(null);
  const job = pshChain.then(() => new Promise(res => {
    const p = pshStart(); if (!p) { pshFails++; return res(null); }
    const t = setTimeout(() => { if (pshWait) { pshWait = null; pshFails++; try { p.kill(); } catch {} psh = null; res(null); } }, 12000);
    pshWait = out => { clearTimeout(t); if (out === null) pshFails++; else pshFails = 0; res(out); };
    try { p.stdin.write(cmd + '\n'); } catch { clearTimeout(t); pshWait = null; pshFails++; res(null); }
  }));
  pshChain = job.catch(() => {});
  return job;
}
app.on('will-quit', () => { try { psh?.kill(); } catch {} });
let games = {}, lastStatus = 'Etkinlik: bekleniyor', lolPid = null, detectN = 0, lastLibGame = null;
const run = (cmd, args) => new Promise(res => execFile(cmd, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, out) => res(e ? '' : String(out))));
const csvRow = l => (l.match(/"([^"]*)"/g) || []).map(x => x.slice(1, -1));

async function loadGames() {
  try { const r = await fetch(config.server + '/api/presence/games', { signal: AbortSignal.timeout(8000) }); if (r.ok) games = await r.json(); } catch {}
}
// CS2 için Game State Integration: Steam klasörünü bul, ayar dosyasını yaz, yerel dinleyiciyi aç
async function setupCS2() {
  if (process.platform !== 'win32') return;
  RICH.startGSI();
  const out = await run('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']);
  const sp = out.match(/SteamPath\s+REG_SZ\s+(.+)/)?.[1]?.trim().replace(/\//g, '\\');
  RICH.installGSI([sp, 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'].filter(Boolean));
}

async function detect() {
  if (process.platform !== 'win32') return { game: null, detail: '', music: null };
  detectN++;
  // İşlem listesi (ad, pid, penceresi var mı) tek seferde yardımcıdan; olmazsa eski yöntem (tasklist)
  const pq = await psq('PROCS');
  let lines, winSet = null;
  if (pq !== null) {
    const rows = pq.split(/\r?\n/).map(l => l.trim().split('|')).filter(r => r[0]);
    lines = rows.map(r => `"${r[0]}.exe","${r[1]}"`); winSet = new Set(rows.filter(r => r[2] === '1').map(r => r[0].toLowerCase()));
  } else lines = (await run('tasklist', ['/fo', 'csv', '/nh'])).split(/\r?\n/);
  let best = 0, game = null, detail = '';
  const cands = [];
  for (const l of lines) {
    const name = (csvRow(l)[0] || '').replace(/\.exe$/i, '');
    const hit = games[name] || Object.entries(games).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    if (hit) cands.push([name, hit]);
  }
  // Sadece penceresi açık olan oyun sayılır: kapatılan oyunların arka planda kalan işlemi
  // (ör. RobloxPlayerBeta) saatlerce "oynuyor" gösteriyordu.
  if (cands.length) {
    const withWin = winSet || new Set((await ps(PS_WIN)).split(/\r?\n/).map(x => x.trim().toLowerCase()).filter(Boolean));
    for (const [name, hit] of cands) {
      if (withWin.size && !withWin.has(name.toLowerCase())) continue;
      const score = ['Lobide', 'Açılıyor', 'Başlatıcıda'].includes(hit[1]) ? 1 : 2;
      if (score > best) { best = score; game = hit[0]; detail = hit[1] || ''; }
      if (best === 2) break;
    }
  }
  // Steam/Epic klasöründen oyun arama (tüm işlemlerin yolunu okur, pahalı): her 3 turda bir, oyun bulunmadıysa
  if (!game && (detectN % 3 === 1 || lastLibGame)) { const o = await psq('LIB'); const g = libGame(o ?? await ps(PS_LIB)); lastLibGame = g; if (g) { game = g; detail = ''; } }
  const names = new Map(lines.map(l => { const r = csvRow(l); return [(r[0] || '').toLowerCase(), r[1]]; }));
  // Oyunların kendi yerel servislerinden ayrıntı: şampiyon, mod, derece, skor, KDA
  let rich = null;
  try {
    if (game === 'League of Legends' && names.has('leagueclientux.exe')) {
      const pid = names.get('leagueclientux.exe'); if (pid !== lolPid) { lolPid = pid; RICH.resetLol(); }
      rich = await RICH.lolRich(async () => (await psq('LOL')) ?? ps(PS_LOL));
    } else if (game === 'Valorant') rich = await RICH.valorantRich();
    else if (game === 'Counter-Strike 2') rich = RICH.cs2Rich();
  } catch { rich = null; }
  // Maç bitti ama oyun artık "oynuyor" sayılmıyor (oyun kapandı, istemci penceresi görünmüyor/küçültüldü): maç sonucunu yine de al
  try {
    const bk = RICH.pending();
    if (bk.lol && game !== 'League of Legends' && names.has('leagueclientux.exe')) await RICH.lolRich(async () => (await psq('LOL')) ?? ps(PS_LOL));
    if (bk.val && game !== 'Valorant') await RICH.valorantRich();
    RICH.tick();
  } catch {}
  // Pencere başlıkları ve Windows medya oturumu (Spotify şarkısı, süresi, Minecraft sürümü)
  let titles = [], media = [];
  if (names.has('spotify.exe') || (!game && names.has('javaw.exe')) || game === 'Minecraft') {
    for (const l of ((await psq('MEDIA')) ?? await ps(PS_MEDIA)).split(/\r?\n/).filter(Boolean)) {
      try { const j = JSON.parse(l.slice(1)); if (l[0] === 'M') media.push({ ...j, app: String(j.app || '').toLowerCase() }); else if (l[0] === 'T') titles.push([String(j.p).toLowerCase(), String(j.t || '').trim()]); } catch {}
    }
  }
  const mc = titles.find(([p, t]) => p === 'javaw' && t.startsWith('Minecraft'));
  if (mc && (!game || game === 'Minecraft')) {
    game = 'Minecraft'; const v = mc[1].match(/Minecraft\*?\s+([\d.]+)/)?.[1], t = mc[1];
    const where = /Multiplayer|Çok Oyunculu/i.test(t) ? 'Çok oyunculu' : /Singleplayer|Tek Oyunculu/i.test(t) ? 'Tek oyunculu' : /LAN/i.test(t) ? 'LAN' : '';
    detail = ['Java', v].filter(Boolean).join(' ');
    if (where) rich = { mode: where, state: v ? `Java ${v}` : 'Java' };
  }
  let music = null;
  // 1) Windows medya oturumu: Spotify küçültülmüş ya da tepsideyken de çalışır, süre ve konum da gelir
  const sm = media.find(m => m.app.includes('spotify') && m.title);
  if (sm) {
    music = { artist: sm.artist || '', title: sm.title, album: sm.album || '' };
    if (sm.end > 1000) { music.dur = sm.end; music.pos = Math.min(sm.end, Math.max(0, sm.pos + Math.max(0, sm.age || 0))); }
  }
  // 2) Yedek: pencere başlığı "Sanatçı - Şarkı"
  if (!music) {
    const sp = titles.find(([p, t]) => p === 'spotify' && !/^Spotify/i.test(t) && t.includes(' - '));
    if (sp) { const t = sp[1], i = t.indexOf(' - '); music = { artist: t.slice(0, i), title: t.slice(i + 3) }; }
  }
  return { game, detail, music, rich };
}

async function presenceLoop() {
  if (config.presenceKey) {
    const st = await detect();
    if (st.game !== currentGame) { currentGame = st.game; updateOverlay(); }
    try {
      const matches = config.matchCards === false ? [] : RICH.takeMatches(); // biten maçlar: sunucu maç sonu kartı yapar
      const r = await fetch(config.server + '/api/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: config.presenceKey, dev: config.devId, ...st, matches }), signal: AbortSignal.timeout(8000) });
      if (r.ok) for (const m of matches) RICH.doneMatch(m.key);
      lastStatus = st.game ? `Oynuyor: ${st.game}${st.rich?.state ? ' · ' + st.rich.state : ''}` : st.music ? `Dinliyor: ${st.music.title}` : 'Etkinlik: boşta';
    } catch { lastStatus = 'Etkinlik: sunucuya ulaşılamadı'; }
  }
  setTimeout(presenceLoop, currentGame ? 10000 : 15000); // oyun yokken daha seyrek bak
}

ipcMain.handle('kanka:presenceKey', (e, key) => {
  if (typeof key === 'string' && /^[a-f0-9]{20,80}$/.test(key) && key !== config.presenceKey) { config.presenceKey = key; saveConfig(); }
  return { ok: true };
});
ipcMain.handle('kanka:info', () => ({ version: app.getVersion(), platform: process.platform, connected: !!config.presenceKey, status: lastStatus }));
ipcMain.on('kanka:titlebar', (e, color, symbol) => {
  if (!/^#[0-9a-f]{6}$/i.test(color) || !/^#[0-9a-f]{6}$/i.test(symbol)) return;
  try { win?.setTitleBarOverlay({ color, symbolColor: symbol, height: 34 }); win?.setBackgroundColor(color); } catch {}
  if (config.tbColor !== color || config.tbSymbol !== symbol) { config.tbColor = color; config.tbSymbol = symbol; saveConfig(); }
});
// ---------------- Bilgisayar açılınca başlat ----------------
// Squirrel kurulumunda uygulama klasörü (app-1.2.x) her güncellemede değişir; kayıt kalıcı bir dosyayı göstermeli.
// Önce kök klasördeki başlatıcı (…\kanka-chat\Kanka Chat.exe): Squirrel onu her güncellemede en yeni sürümü açacak şekilde yazar ve
// içine uygulamanın adını/simgesini/yayıncısını kopyalar. Update.exe'nin bilgileri Squirrel'in kendisinin ("Update", yayıncı "GitHub"):
// Görev Yöneticisi › Başlangıç uygulamalarında Kanka Chat "Update · GitHub" görünüyordu (1.2.19'a kadar). Başlatıcı yoksa eski yol.
const UPDATE_EXE = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
const STUB_EXE = path.resolve(path.dirname(process.execPath), '..', path.basename(process.execPath));
const loginOpts = () => fs.existsSync(STUB_EXE) && STUB_EXE !== process.execPath ? { path: STUB_EXE, args: ['--autostart'] }
  : fs.existsSync(UPDATE_EXE)
  // Tırnak ekleme: Electron boşluklu argümanları kendisi tırnaklar. Elle eklenen tırnaklar kaçışlanıp
  // "\"Kanka Chat.exe\"" olur ve Squirrel uygulamayı bulamaz (1.0.9'a kadarki hata).
  ? { path: UPDATE_EXE, args: ['--processStart', path.basename(process.execPath), '--process-start-args', '--autostart'] }
  : { args: ['--autostart'] };
const autostartOn = () => { try { return app.getLoginItemSettings(loginOpts()).openAtLogin; } catch { return false; } };
function setAutostart(on) {
  if (!app.isPackaged) return;
  try { app.setLoginItemSettings({ ...loginOpts(), openAtLogin: !!on }); } catch {}
  try { app.setLoginItemSettings({ openAtLogin: false, args: ['--hidden'] }); } catch {} // eski sürümün (klasöre bağlı) kaydını temizle
  if (!!on) app.setLoginItemSettings({ ...loginOpts(), openAtLogin: true });
  config.autostart = !!on; saveConfig();
}
ipcMain.handle('kanka:autostart', (e, p) => {
  if (p && typeof p.on === 'boolean') setAutostart(p.on);
  if (p && typeof p.hidden === 'boolean') { config.startHidden = p.hidden; saveConfig(); }
  return { on: autostartOn(), hidden: !!config.startHidden };
});
// ---------------- Oyun içi katman: sesli odadakiler ve kim konuşuyor ----------------
// Her zaman üstte, şeffaf, tıklamaları oyuna geçiren küçük bir pencere. Kenarlıksız/pencereli tam ekran oyunlarda görünür.
config.overlay = { on: true, pos: 'tl', onlyGame: true, onlySpeaking: false, opacity: 1, size: 1, notifs: true, style: 'minimal', hideHeader: false, ...(config.overlay || {}) };
let overlay = null, ovState = null, ovHidden = false, ovPreview = 0, currentGame = null, ovNotes = [];
const NOTE_MS = 6500;
const OV_W = 300, OV_H = 560;
function placeOverlay() {
  if (!alive(overlay)) return;
  const b = screen.getPrimaryDisplay().bounds, sz = config.overlay.size || 1, w = Math.round(OV_W * sz), h = Math.round(OV_H * sz), m = 12, p = config.overlay.pos;
  overlay.setBounds({ x: b.x + (p[1] === 'r' ? b.width - w - m : m), y: b.y + (p[0] === 'b' ? b.height - h - m : m), width: w, height: h });
}
function ensureOverlay() {
  if (overlay && !overlay.isDestroyed()) return overlay;
  overlay = new BrowserWindow({ width: OV_W, height: OV_H, frame: false, transparent: true, resizable: false, movable: false, minimizable: false, maximizable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, show: false, alwaysOnTop: true, backgroundColor: '#00000000', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  overlay.setAlwaysOnTop(true, 'screen-saver'); overlay.setIgnoreMouseEvents(true); overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.loadFile(path.join(__dirname, 'overlay.html')).then(() => updateOverlay(true)).catch(() => {});
  overlay.on('closed', () => { overlay = null; });
  placeOverlay();
  return overlay;
}
const SAMPLE = { room: 'Kanka HQ!', server: 'Önizleme', users: [{ n: 'Sen', c: '#23d18b', sp: true, l: true, v: 2 }, { n: 'Kanka', c: '#38bdf8', w: true }, { n: 'Ayşe', c: '#b07cff', m: true, w: true }] };
const alive = w => !!w && !w.isDestroyed();
function updateOverlay(force) {
  try { updateOverlay_(force); } catch (e) { console.warn('overlay', e?.message); }
}
function updateOverlay_(force) {
  if (quitting) return;
  const c = config.overlay, preview = Date.now() < ovPreview, st0 = preview ? (ovState || SAMPLE) : ovState;
  const away = !(alive(win) && win.isFocused() && win.isVisible());
  ovNotes = ovNotes.filter(n => Date.now() - n.at < NOTE_MS);
  const notes = preview && !ovNotes.length && c.notifs ? [{ t: 'Kanka seni etiketledi', x: 'akşam valo var mı?', w: 'Önizleme · #genel', c: '#38bdf8', i: 'K' }] : (c.notifs && !ovHidden && away && (!c.onlyGame || currentGame) ? ovNotes : []);
  const voiceOk = !!st0 && (preview || (c.on && !ovHidden && st0.users?.length && (!c.onlyGame || currentGame) && away));
  const want = voiceOk || notes.length > 0;
  if (!want) { if (alive(overlay) && overlay.isVisible()) overlay.hide(); return; }
  const o = ensureOverlay();
  const cfg = { pos: c.pos, onlySpeaking: preview ? false : c.onlySpeaking, opacity: c.opacity, scale: c.size, style: c.style === 'card' ? 'card' : 'minimal', hideHeader: !!c.hideHeader };
  o.webContents.executeJavaScript(`window.render && window.render(${JSON.stringify(voiceOk ? st0 : null)}, ${JSON.stringify(cfg)}, ${JSON.stringify(notes)})`).catch(() => {});
  if (!o.isVisible() || force) { o.showInactive(); o.setAlwaysOnTop(true, 'screen-saver'); }
}
ipcMain.on('kanka:overlay', (e, st) => {
  if (e.sender !== win?.webContents) return;
  if (st && typeof st === 'object' && Array.isArray(st.users)) {
    const s = v => String(v ?? '').slice(0, 60);
    ovState = { room: s(st.room), server: s(st.server), users: st.users.slice(0, 40).map(u => ({ k: s(u.k), n: s(u.n), c: /^#[0-9a-f]{3,8}$/i.test(u.c) ? u.c : null, av: /^https:\/\//.test(u.av || '') ? String(u.av).slice(0, 400) : null, sp: !!u.sp, m: !!u.m, d: !!u.d, s: !!u.s, l: !!u.l, v: Math.max(0, Math.min(999, +u.v || 0)), w: !!u.w })) };
  } else ovState = null;
  updateOverlay();
});
// Oyundayken gelen özel mesaj / etiket bildirimi: katmanın köşesinde birkaç saniye görünür
ipcMain.on('kanka:overlayNotify', (e, n) => {
  if (e.sender !== win?.webContents || !n || typeof n !== 'object' || !config.overlay.notifs) return;
  const s = (v, m) => String(v ?? '').slice(0, m);
  ovNotes.push({ at: Date.now(), t: s(n.t, 80), x: s(n.x, 140), w: s(n.w, 60), c: /^#[0-9a-f]{3,8}$/i.test(n.c) ? n.c : '#3a3f54', av: /^https:\/\//.test(n.av || '') ? s(n.av, 400) : null, i: s(n.i, 2) });
  ovNotes = ovNotes.slice(-3);
  updateOverlay();
  setTimeout(() => updateOverlay(), NOTE_MS + 100);
});
ipcMain.handle('kanka:overlayConfig', (e, p) => {
  if (p && typeof p === 'object') {
    const o = config.overlay;
    if (typeof p.on === 'boolean') o.on = p.on;
    if (['tl', 'tr', 'bl', 'br'].includes(p.pos)) o.pos = p.pos;
    if (['minimal', 'card'].includes(p.style)) o.style = p.style;
    if (typeof p.hideHeader === 'boolean') o.hideHeader = p.hideHeader;
    if (typeof p.onlyGame === 'boolean') o.onlyGame = p.onlyGame;
    if (typeof p.onlySpeaking === 'boolean') o.onlySpeaking = p.onlySpeaking;
    if (typeof p.notifs === 'boolean') o.notifs = p.notifs;
    if (+p.opacity >= .3 && +p.opacity <= 1) o.opacity = +p.opacity;
    if (+p.size >= .8 && +p.size <= 1.3) o.size = +p.size;
    saveConfig(); placeOverlay();
    if (p.preview) { ovPreview = Date.now() + 6000; setTimeout(() => updateOverlay(), 6100); }
    updateOverlay(true);
  }
  return { ...config.overlay, game: currentGame, hotkey: 'Ctrl+Shift+O' };
});
ipcMain.handle('kanka:logout', () => { config.presenceKey = null; saveConfig(); return { ok: true }; });
// Sunucu yedeğini yöneticinin bilgisayarına indir: sunucu tamamen giderse bile veri burada durur
const backupDir = () => path.join(app.getPath('documents'), 'Kanka Yedekleri');
ipcMain.handle('kanka:saveBackup', async (e, token) => {
  try {
    if (typeof token !== 'string' || !token) return { ok: false, error: 'Oturum yok' };
    const r = await fetch(config.server + '/api/yedek/son', { headers: { Authorization: 'Bearer ' + token, 'X-Kanka-Via': 'masaustu' }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) return { ok: false, error: 'Sunucu ' + r.status };
    const name = (r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || `kanka-data-${new Date().toISOString().slice(0, 10)}.json.gz`;
    if (!/^kanka-data-\d{4}-\d{2}-\d{2}\.json(\.gz)?$/.test(name)) return { ok: false, error: 'Beklenmeyen dosya' };
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length < 20) return { ok: false, error: 'Boş yedek' };
    const dir = backupDir(); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name + '.tmp'), buf); fs.renameSync(path.join(dir, name + '.tmp'), path.join(dir, name));
    const all = fs.readdirSync(dir).filter(n => /^kanka-data-.*\.json(\.gz)?$/.test(n)).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 30))) { try { fs.unlinkSync(path.join(dir, old)); } catch {} }
    return { ok: true, dir, name, size: buf.length };
  } catch (err) { return { ok: false, error: String(err?.message || err) }; }
});
ipcMain.handle('kanka:openBackups', () => { const d = backupDir(); try { fs.mkdirSync(d, { recursive: true }); } catch {} return shell.openPath(d); });
// Gerçek boşta süresi: Windows'un kendi sayacı (oyunda klavye/fare kullanmak da sayılır), ekran kilitliyse hemen boşta
let screenLocked = false;
// Bas-konuş: pencere odakta değilken de (oyundayken) tuşu yakala. Tek bir gizli PowerShell tuşun durumunu 25 ms'de bir okur,
// sadece basılma/bırakılma anında satır yazar. Ek yerel modül gerekmez.
let pttProc = null, pttVk = 0, pttSlow = false;
function stopPtt() { try { pttProc?.kill(); } catch {} pttProc = null; pttVk = 0; }
// Devirde eski sayfa sesten çıkarken bas-konuşu/kısayolları kapatıyordu (ortak dinleyici): yeni sayfada oyundayken ses gitmiyordu.
// Artık sadece asıl pencere (ve devirde hazırlanan yeni pencere) değiştirebilir; yerini devreden eski pencerenin isteği yok sayılır.
const asilWc = e => (win && !win.isDestroyed() && e.sender === win.webContents) || (devir?.w && !devir.w.isDestroyed() && e.sender === devir.w.webContents);
ipcMain.handle('kanka:ptt', (e, vk) => asilWc(e) ? startPtt(vk) : false);
function startPtt(vk) {
  vk = Number(vk) | 0;
  if (process.platform !== 'win32' || vk < 1 || vk > 254) { stopPtt(); return false; }
  if (pttProc && pttVk === vk) return true;
  stopPtt(); pttVk = vk;
  // Döngü C# olarak derlenip çalışır (PowerShell döngüsü saniyede 40 kez yorumlanınca işlemci yiyordu); derlenemezse eski PowerShell döngüsü
  const fast = `Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Threading;
public static class KankaPtt {
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int v);
  public static void Run(int vk) { bool p = false; while (true) { bool d = (GetAsyncKeyState(vk) & 0x8000) != 0; if (d != p) { p = d; Console.Out.WriteLine(d ? "1" : "0"); Console.Out.Flush(); } Thread.Sleep(15); } }
}
"@
[KankaPtt]::Run(${vk})`;
  const slow = `Add-Type -Name K -Namespace KC -MemberDefinition '[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int v);'
$p = $false; while ($true) { $d = ([KC.K]::GetAsyncKeyState(${vk}) -band 0x8000) -ne 0; if ($d -ne $p) { $p = $d; [Console]::Out.WriteLine([int]$d); [Console]::Out.Flush() }; Start-Sleep -Milliseconds 25 }`;
  const src = pttSlow ? slow : fast, t0 = Date.now();
  const pr = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(src)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  pttProc = pr; let buf = '';
  pr.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if ((l === '1' || l === '0') && win && !win.isDestroyed()) win.webContents.send('kanka:ptt-state', l === '1'); } });
  pr.on('exit', code => { if (pttProc !== pr) return; pttProc = null; pttVk = 0;
    if (!pttSlow && Date.now() - t0 < 15000) { pttSlow = true; startPtt(vk); } }); // C# derlenemedi: eski yönteme geç
  return true;
}
// Kısayollar (mikrofon/kulaklık/ayrıl/odaya git): sesli odadayken uygulama arka plandayken de çalışsın. Bas-konuş gibi
// GetAsyncKeyState ile okunur (tuşu oyundan çalmaz, sadece görür). Satır: "<sıra>" = o kısayol basıldı. Fare tuşları da (VK 4/5/6).
let ksProc = null, ksSig = '', ksIds = [];
function stopKs() { try { ksProc?.kill(); } catch {} ksProc = null; ksSig = ''; ksIds = []; }
ipcMain.handle('kanka:kisayol', (e, list) => {
  if (process.platform !== 'win32' || !asilWc(e)) return false;
  const L = (Array.isArray(list) ? list : []).slice(0, 8).map(o => ({ id: String(o?.id || '').slice(0, 12), vk: Number(o?.vk) | 0, mod: (Array.isArray(o?.mod) ? o.mod : []).map(Number).filter(v => [16, 17, 18, 91].includes(v)) }))
    .filter(o => /^[a-z]+$/.test(o.id) && o.vk > 0 && o.vk < 255);
  const sig = JSON.stringify(L); if (sig === ksSig && ksProc) return true;
  stopKs(); if (!L.length) return true; ksSig = sig; ksIds = L.map(o => o.id);
  // her kısayol "vk:ctrl,alt..." (16 Shift, 17 Ctrl, 18 Alt, 91 Win; 1 = basılı olmalı, 0 = basılı olmamalı)
  const arg = L.map(o => o.vk + ':' + [16, 17, 18, 91].map(m => o.mod.includes(m) ? 1 : 0).join(',')).join(';');
  const src = `Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Threading;
public static class KankaKs {
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int v);
  static bool D(int v) { return (GetAsyncKeyState(v) & 0x8000) != 0; }
  public static void Run(string a) {
    string[] r = a.Split(';'); int n = r.Length; int[] vk = new int[n]; int[][] md = new int[n][]; bool[] p = new bool[n]; int[] m = {16,17,18,91};
    for (int i = 0; i < n; i++) { string[] q = r[i].Split(':'); vk[i] = int.Parse(q[0]); string[] w = q[1].Split(','); md[i] = new int[4]; for (int j = 0; j < 4; j++) md[i][j] = int.Parse(w[j]); }
    while (true) { for (int i = 0; i < n; i++) { bool d = D(vk[i]);
        for (int j = 0; j < 4 && d; j++) { bool x = D(m[j]) || (m[j] == 91 && D(92)); if (x != (md[i][j] == 1)) d = false; }
        if (d && !p[i]) { Console.Out.WriteLine(i); Console.Out.Flush(); } p[i] = d; }
      Thread.Sleep(15); } }
}
"@
[KankaKs]::Run('${arg}')`;
  const pr = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(src)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  ksProc = pr; let buf = '';
  pr.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); const id = ksIds[+l];
    if (/^\d+$/.test(l) && id && win && !win.isDestroyed() && !win.isFocused()) win.webContents.send('kanka:kisayol', id); } });
  pr.on('exit', () => { if (ksProc === pr) { ksProc = null; ksSig = ''; } });
  return true;
});
// Mesaj bildirimleri ana süreçte gösterilir: sayfanın kendi bildirimi Windows'ta tıklanınca çoğu zaman hiçbir şey yapmıyordu
// (bildirim nesnesi çöpe gidince tıklama olayı kayboluyor). Burada referansı tutup tıklanınca pencereyi açıp sohbete götürüyoruz.
const liveNotifs = new Map();
ipcMain.handle('kanka:notify', (e, n) => {
  if (!n || !Notification.isSupported()) return false;
  const tag = String(n.tag || 'kanka').slice(0, 80);
  try { liveNotifs.get(tag)?.close(); } catch {}
  const x = new Notification({ title: String(n.title || 'Kanka Chat').slice(0, 120), body: String(n.body || '').slice(0, 300), icon: ICON, silent: true });
  const data = n.data && typeof n.data === 'object' ? { ch: typeof n.data.ch === 'string' ? n.data.ch.slice(0, 120) : null, from: typeof n.data.from === 'string' ? n.data.from.slice(0, 40) : null, dm: !!n.data.dm, friend: !!n.data.friend } : {};
  x.on('click', () => { showWindow(); setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.send('kanka:notif-open', data); }, 150); liveNotifs.delete(tag); });
  x.on('close', () => { if (liveNotifs.get(tag) === x) liveNotifs.delete(tag); });
  liveNotifs.set(tag, x); x.show();
  return true;
});
ipcMain.on('kanka:show', () => showWindow());
// Windows "iletişim etkinliği" kısması: sesli sohbet başlayınca Windows diğer sesleri (oyun, müzik) kendiliğinden kısar (varsayılan %80).
// Kanka'dayken oyun sesi azalıyorsa sebep bu. Ayar kullanıcıya ait (HKCU, yönetici gerekmez): 0 sessize al, 1 %80, 2 %50, 3 hiçbir şey yapma.
// Windows 11'in "Uyarlanabilir iletişim ses seviyeleri" ayarı ayrıca Communications altında tutulur: ikisi birlikte yazılır.
const KISMA_KEYS = [['HKCU\\Software\\Microsoft\\Multimedia\\Audio', 'UserDuckingPreference'], ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Communications', 'SmartVolume.UserDuckingPreference']];
const regRun = args => new Promise(r => execFile('reg', args, { windowsHide: true, timeout: 8000 }, (err, out) => r({ err, out: String(out || '') })));
async function kismaIslem(islem) {
  if (process.platform !== 'win32') return { yok: true };
  if (islem === 'kapat' || islem === 'ac') for (const [k, v] of KISMA_KEYS) await regRun(['add', k, '/v', v, '/t', 'REG_DWORD', '/d', islem === 'kapat' ? '3' : '1', '/f']);
  if (islem === 'pencere') { execFile('control', ['mmsys.cpl,,3'], { windowsHide: false }, () => {}); return { ok: true }; } // Ses › İletişim sekmesi
  const r = await regRun(['query', KISMA_KEYS[0][0], '/v', KISMA_KEYS[0][1]]);
  const m = /UserDuckingPreference\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.out);
  return { deger: m ? parseInt(m[1], 16) : 1 }; // kayıt yoksa Windows varsayılanı: %80
}
ipcMain.handle('kanka:kisma', (e, islem) => kismaIslem(String(islem || 'oku')).catch(() => ({ deger: null })));
ipcMain.handle('kanka:idle', () => { try { return screenLocked ? -1 : powerMonitor.getSystemIdleTime(); } catch { return null; } });
app.whenReady().then(() => { try { powerMonitor.on('lock-screen', () => { screenLocked = true; }); powerMonitor.on('unlock-screen', () => { screenLocked = false; }); powerMonitor.on('suspend', () => { screenLocked = true; }); powerMonitor.on('resume', () => { screenLocked = false; }); } catch {} });
ipcMain.on('kanka:badge', (e, n) => { if (win && process.platform === 'win32') win.setOverlayIcon(n ? nativeImage.createFromPath(path.join(__dirname, 'dot.png')) : null, n ? `${n} okunmamış` : ''); win?.flashFrame(!!n && !win.isFocused()); });

app.whenReady().then(async () => {
  // İlk açılışta varsayılan olarak "bilgisayar açılınca başlat" açık
  if (config.autostart === undefined) setAutostart(true);
  else if (config.autostart) setAutostart(true); // her açılışta kaydı yeniden yaz: eski/bozuk kayıtlar kendiliğinden onarılır
  // Boştayken sessizce güncellendiyse yine tepside (pencere açılmadan) başla
  const sessiz = !!config.sessizBasla; if (sessiz) { delete config.sessizBasla; saveConfig(); }
  const hidden = sessiz || (config.startHidden && (process.argv.includes('--hidden') || process.argv.includes('--autostart')));
  if (!hidden) createSplash();
  await new Promise(r => setTimeout(r, 350));
  setSplash('Güncellemeler denetleniyor…');
  await checkUpdates();
  setSplash('Sunucuya bağlanılıyor…', config.server.replace(/^https?:\/\//, ''));
  createWindow(); buildTray();
  await loadGames(); setInterval(loadGames, 10 * 60e3);
  setupCS2().catch(() => {});
  presenceLoop();
  try { globalShortcut.register('Control+Shift+O', () => { ovHidden = !ovHidden; updateOverlay(true); }); } catch {}
  win?.on('focus', () => updateOverlay()); win?.on('blur', () => setTimeout(() => updateOverlay(), 150)); win?.on('hide', () => updateOverlay()); win?.on('show', () => updateOverlay());
  screen.on('display-metrics-changed', placeOverlay);
});
app.on('before-quit', () => {
  quitting = true; try { overlay?.destroy(); } catch {}
  // Kapanış bir yerde takılırsa süreç arkada asılı kalmasın (yoksa uygulama bir daha açılmıyor)
  setTimeout(() => app.exit(0), 6000).unref?.();
});
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch {} stopPtt(); stopKs(); });
app.on('window-all-closed', e => e.preventDefault());
