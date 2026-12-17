// Sayfa ile masaüstü uygulaması arasındaki güvenli köprü
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('kankaDesktop', {
  isDesktop: true,
  customTitlebar: true,
  setTitlebar: (color, symbol) => ipcRenderer.send('kanka:titlebar', color, symbol),
  setPresenceKey: key => ipcRenderer.invoke('kanka:presenceKey', key),
  info: () => ipcRenderer.invoke('kanka:info'),
  sources: () => ipcRenderer.invoke('kanka:sources'),
  autostart: p => ipcRenderer.invoke('kanka:autostart', p || null),
  pickSource: (id, audio, mode) => ipcRenderer.invoke('kanka:pick', { id, audio, mode }),
  // Tam ekran oyun yakalama: oyun penceresinin durumu ({ full, vis, mon } ya da { gone }); yayın bitince gameCapStop
  onGameCap: cb => { ipcRenderer.removeAllListeners('kanka:gameCap'); ipcRenderer.on('kanka:gameCap', (e, st) => cb(st || {})); },
  gameCapStop: () => ipcRenderer.send('kanka:gameCapStop'),
  logout: () => ipcRenderer.invoke('kanka:logout'),
  badge: n => ipcRenderer.send('kanka:badge', n),
  onUpdateReady: cb => { ipcRenderer.on('kanka:update-ready', (e, v) => cb(v)); ipcRenderer.invoke('kanka:update-pending').then(p => p && cb('')); },
  installUpdate: () => ipcRenderer.invoke('kanka:install-update'),
  repaint: () => ipcRenderer.send('kanka:repaint'),
  overlay: st => ipcRenderer.send('kanka:overlay', st),
  overlayConfig: p => ipcRenderer.invoke('kanka:overlayConfig', p || null),
  overlayNotify: n => ipcRenderer.send('kanka:overlayNotify', n),
  // Bilgisayarın genelinde (oyun dahil) son klavye/fare hareketinden bu yana geçen saniye; ekran kilitliyse -1
  idleTime: () => ipcRenderer.invoke('kanka:idle'),
  // Kanka yönetimi: sunucu yedeğini bu bilgisayara indir (Belgeler/Kanka Yedekleri)
  saveBackup: token => ipcRenderer.invoke('kanka:saveBackup', token),
  openBackups: () => ipcRenderer.invoke('kanka:openBackups'),
  // Bas-konuş: Windows tuş kodu (vk) verilince uygulama arka plandayken de tuşu dinler; 0 verilince durur
  ptt: vk => ipcRenderer.invoke('kanka:ptt', vk || 0),
  kisayol: list => ipcRenderer.invoke('kanka:kisayol', Array.isArray(list) ? list : []),
  // Windows'un sesli sohbette diğer sesleri kısma ayarı: 'oku' | 'kapat' | 'ac' | 'pencere'
  kisma: islem => ipcRenderer.invoke('kanka:kisma', islem),
  onKisayol: cb => { ipcRenderer.removeAllListeners('kanka:kisayol'); ipcRenderer.on('kanka:kisayol', (e, id) => cb(String(id))); },
  onPtt: cb => { ipcRenderer.removeAllListeners('kanka:ptt-state'); ipcRenderer.on('kanka:ptt-state', (e, down) => cb(!!down)); },
  // Bildirime tıklanınca gizli/küçük pencereyi öne getir
  show: () => ipcRenderer.send('kanka:show'),
  // Sistem bildirimi (tıklanınca pencere açılır ve onNotifOpen ile hangi sohbet olduğu gelir)
  notify: n => ipcRenderer.invoke('kanka:notify', n),
  onNotifOpen: cb => { ipcRenderer.removeAllListeners('kanka:notif-open'); ipcRenderer.on('kanka:notif-open', (e, d) => cb(d || {})); },
  // Kesintisiz güncelleme: yeni sürüm gizli pencerede açılır, sesi devralır, sonra pencereler yer değiştirir
  devirBaslat: st => ipcRenderer.invoke('kanka:devir-baslat', st),
  devirZ: true, // 1.2.28+: devirde yeni pencere öndeki oyunun önüne çıkmaz, eski pencere bas-konuşu kapatamaz
  devirDurum: () => ipcRenderer.invoke('kanka:devir-durum'),
  devirHazir: () => ipcRenderer.send('kanka:devir-hazir'),
  devirBitti: () => ipcRenderer.send('kanka:devir-bitti'),
  devirIptal: () => ipcRenderer.send('kanka:devir-iptal'),
  onDevir: cb => { ipcRenderer.removeAllListeners('kanka:devir'); ipcRenderer.on('kanka:devir', (e, c) => cb(String(c || ''))); },
});
