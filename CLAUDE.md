# Kanka Chat: Claude için devir notu

Bu dosya, projeyi başka bir Claude oturumundan devralan Claude için. Önce bunu oku, sonra kaldığın yerden devam et.
Son güncelleme: 27 Kasım 2026.

## Proje
Türkçe, Discord tarzı sohbet uygulaması. Tek geliştirici: Reuskilled (kullanıcı). Canlı: https://kankahq.com

| Repo | İçerik |
| --- | --- |
| `Reuskilled/kanka-chat` (bu repo) | `server.js` (Node, Express, Socket.IO, tek dosya), `public/` web arayüzü (`index.html` tek dosya), `desktop/` Electron, `vds/` sunucu güncelleyici, `tanitim/` tanıtım videosu kaynakları, `magaza/` Play ve App Store gönderim rehberleri ile mağaza metinleri |
| `Reuskilled/kanka-chat-mobile` | Yerel telefon uygulaması: Expo SDK 58, RN 0.88, Expo Router, TypeScript. Kendi `CLAUDE.md`'si var |

**Yayına alma:** `main`'e push = 1 dakika içinde canlı sunucuda (VDS güncelleyicisi depoyu izliyor). Yani her push canlıya gider; test etmeden push etme.

**İki repo da herkese açık.** Şifre, anahtar, keystore, google-services.json, sunucu ayarı asla commit edilmez.

## Kullanıcıyla çalışma kuralları
- Türkçe, samimi, kısa konuş ("kanka" tonu). Uzun açıklama değil, doğrudan iş.
- Sorma, yap. Belirsizse makul olanı seç ve söyle.
- Hukuki konuları ağır anlatma; basit ve pratik tut.
- **Topluluk geri bildirimi akışı:** Kullanıcı bir üyenin şikayetini/ekran görüntüsünü getirince: düzelt → test et (yerel sunucu + Playwright) → push → cevabın sonunda küçük harfle yazılmış, samimi bir **"Topluluk için cevap"** metni ver.
- `public/degisiklik-gunlugu.json`'a **sadece Kanka Bot ile ilgili** değişiklikler girer (en üste eklenir: id, baslik, metin).
- Commit mesajları Türkçe.
- **Güvenlik:** Şifre veya API anahtarını hiçbir alana sen girme; sırları (Play hizmet hesabı, Firebase, APNs, GitHub secrets) kullanıcı kendisi yükler. Ürettiğin anahtarları kullanıcıya ver ve kendi kopyanı sil. claude-mem kurulum seçimlerini kullanıcı adına yapma. Cloudflare aktif olmadan `cloudflare-kilit.ps1` çalıştırma.

## Yerel test
```bash
npm install
PORT=3313 DATA_DIR=/tmp/kanka-test node server.js     # boş veriyle başlar; test kullanıcılarını kayıtla aç
```
Önceki oturumdaki test verisinde kullanıcılar `sahip`, `uye` ("Mert"), `ucuncu` (şifre `sifre123`), sunucular `s1` "Kanka HQ" (herkese açık) ve `2fc1550663` "Gece Lobisi" vardı. Yeni ortamda bu veri yok; gerekirse yeniden oluştur.
Testler Playwright ile, sayfa içinden `socket.emit(...)` çağırarak yazılıyor (web: `http://localhost:3313/app`).

## Son durum (27 Kasım 2026)
- **Kanka Bot otomatik moderasyon:** Yönetim ekibi (`isStaff`: sahip, yönetici, moderatör, ya da administrator/manageServer/manageRoles/manageChannels/manageMessages/kick/ban/timeout yetkisi olan) hiçbir kuraldan etkilenmez.
- **Mesaj seli cezası (`msgFlood`):** Yere bağlı (sunucu ya da DM). Sunucuda normal susturma (`s.timeouts`) olarak uygulanır, yetkili kaldırabilir. Sahip ve yönetim ekibi kendi sunucusunda ceza almaz. Sahip hiçbir zaman susturulmuş sayılmaz (`timedOut`).
- **Spark (ücretli abonelik):** Vergi levhası çıkana kadar ertelendi. Sunucu kodu hazır (Google Play ve App Store doğrulaması). Uygulamada satış kapalıyken Spark ve Energy girişleri gizli (giriş yanıtında `magaza: {play, apple}`).
- **iOS:** App Store gönderim rehberi Claude Docs'ta hazırlandı (önceki hesapta). Gizlilik manifesti ve şifreleme beyanı (`usesNonExemptEncryption: true`, standart algoritma) ayarlı.

## Bekleyen işler
**Kullanıcıda olanlar**
- **YouTube Data API anahtarı (6 Aralık 2026):** Birlikte dinle'de isimle arama (`/çal`, `/play`, paneldeki Ara) için. Yönetim › Mobil bildirimler › YouTube arama (ya da `YT_KEY`). Girilene kadar sadece link çalışır.
- ~~Last.fm API anahtarı~~ **İptal (5 Aralık 2026):** Last.fm 1 Aralık 2026'dan beri API anahtarı için Pro abonelik ($4.99/ay) istiyor; kullanıcı istemedi. Kod duruyor, anahtar girilmediği için Bağlantılar'da "yakında" görünür. Bedava seçenek (Android'de çalan müziği bildirim erişimiyle okumak) önerildi, şimdilik yapılmayacak.
- GitHub secrets: Android (`ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASS`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASS`, `GOOGLE_SERVICES_JSON`) ve iOS (`APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY`, `IOS_DIST_KEY`).
- Firebase `google-services.json`: gelmeden Android'de telefon bildirimi çalışmaz.
- Apple Developer üyeliği ve App Store Connect kaydı. APNs anahtarı sunucu ayarına: `"apns": {key, keyId, teamId, bundle, prod: true}`.
- Spark: vergi levhasından sonra Play ve App Store ürünleri. App Store bildirim adresi `https://kankahq.com/apple/bildirim`, ayara `"apple": {"on": true}`.

**Claude'da olanlar**
- **Mobil 4. grup (4 Aralık 2026):** (1) oda/kategori ayarları ve izinleri mobilde tam, (2) "Neler yeni" paneli, (3) hesap değiştirme (mobil + web/masaüstü; `kanka-hesaplar` deposu, en fazla 5) **bitti**. Kalan: (4) iPhone ekran paylaşımı (broadcast extension, TestFlight'ta cihaz testi gerekiyor). Telefonda bildirimler kayıtlı tüm hesaplara gelir: `pushNative` `alts` (diğer hesapların oturumları) alır, o hesaplara `alt: true` jeton yazar; yan hesap bildirimi "@ad · …" başlıklı, `acct` verisiyle gelir, basınca o hesaba geçilir.
- **VDS taşıması bitti (4 Aralık 2026, yeni sunucu 45.74.177.172, Cloudflare DNS only).** Eski sunucu (185.208.172.60) birkaç gün yedek olarak duruyor; eski 14 günlük yedekler onun `C:\KankaChat\veri\yedekler` klasöründe. Cloudflare proxy (turuncu bulut) henüz açılmadı.
- **Satır deposu (4 Aralık 2026):** Üyeler, sunucular, oturumlar ve diğer sözlükler Proxy ile takip edilir; her kayıtta sadece değişen satırlar `mesajlar.db`'deki `satir` tablosuna yazılır (günlük). `data.json` her zaman eksiksiz kopya: 10 dakikada bir parça parça (`snapshotAsync`) ve kapanırken (`snapshotSync`) yazılır; günlük `satirTaban` damgasıyla o data.json'a bağlıdır. Açılışta data.json + sonraki satırlar uygulanır. Tam görüntü takipten kaçan değişikliği bulursa yazar ve "takipten kaçan" diye loglar. Kapatma: `KANKA_SATIR=0` (sadece satır deposu) ya da `KANKA_SQLITE=0` (her şey eski usul tam data.json). Test: `test/sqlite-mesaj-testi.js` (`sqlite/**` dalına push = Windows'ta çalışır). 10 bin kişilik ölçüm: kayıt 660 ms → 0,5 ms, mesaj cevabı p50 1050 ms → 1 ms.
- **10 bin kişide darboğazlar (4 Aralık 2026):** `flushUsers` artık sadece kaydı değişenleri (satır deposunun `pubDirty`'si) karşılaştırıyor: 215 ms → 0 ms; tam tarama en fazla 10 sn'de bir, 8 ms'lik parçalarla (`flushUsersFull`). `pushUsers(true)` = sadece kişinin kendi kaydı değişti (XP, profil, durum). Girişteki liste `allUsersFast()` ile hazır nesnelerden (`usersPub`). **Kalan:** girişte yine 10 bin kişilik liste gidiyor (~6 MB); çözümü üyeleri ihtiyaç oldukça istemek (web + mobil istemci değişikliği). Günlük yedek e-postası 18 MB üstünde parçalara bölünür (en fazla 10 parça, `mailBackup`), gönderilemezse nedeni Yönetim › Yedekler'de görünür.
- **Ayrı ses sunucusu (5 Aralık 2026):** Ses VDS'i 45.74.177.173 (Linux). Kurulum `vds/coturn-kur.sh` (coturn, use-auth-secret; gizli anahtar `/etc/kanka-turn-secret`). Sunucu tarafı: Yönetim › Mobil bildirimler › Ses sunucusu (`npCfg.turnExt {host, secret}`, kaydederken STUN ile ulaşılabilirlik dener). `iceServers()` dış sunucu varsa önce onu (2 günlük HMAC şifre, 12 saatte bir `ice` yayını), yanında yedek iç TURN verir. Yerelde gerçek coturn ile denendi.
- **VDS taşıması (Türkiye):** Uygulama için Ekiphost Ryzen VDS-4 (Windows) ya da White Bilişim PRO-4; TURN için ayrı küçük Linux VDS (Ekiphost TR-VDS-1 / White ENT-2) ve node-turn yerine coturn. Satın almadan önce sağlayıcıya TURN trafiği (adil kullanım) ve UDP 3478 + 50000-60000 sorulacak.
- **TURN düzeltmesi (5 Aralık 2026):** node-turn 0.0.6 istemciden gelen ChannelData'yı hiç işlemiyordu ve ChannelBind cevabına MESSAGE-INTEGRITY koymuyordu; WebRTC kanal bağlamayı deneyip TURN bağlantısını düşürüyordu ("telefonda seste birkaç dakika sonra ses kesiliyor": mobil veride hep TURN). İkisi de `startTurn` içinde yamalı. Yerel deneme: `TURN=on PUBLIC_IP=127.0.0.1 PORT=3314 node server.js` + iki Chrome bağlantısı `iceTransportPolicy: 'relay'`, 7 dk kesintisiz. Ayrıntılı kayıt: `TURN_DEBUG=TRACE`.
- TestFlight'tan sonra: iOS CallKit/PushKit ve iOS ekran paylaşımı (broadcast extension).
- **Birlikte dinle (6 Aralık 2026):** Sesli odada ortak YouTube sırası; Kanka ses çalmaz, herkes kendi resmi YouTube oynatıcısıyla dinler (telif yükü yok, YouTube kuralı: oynatıcı en az 200x200, gizlenemez). Sunucu sırayı ve zamanı tutar (`dinle` Map, `dinle*` olayları), süreyi istemciler bildirir. Spotify sadece Jam bağlantısı (çoklu yayın yasak). Sohbette `/çal` · `/play` (`dnKomut`). İsimle arama `ytAra` (search.list 100 birim, ~100 arama/gün; 24 saat önbellek, kişi başı günde 40). Bot API'si `bot-dinle` dalında bekliyor (kullanıcı şimdilik istemedi): botlar ses çalmadan aynı sıraya ekler.
- `wip/masaustu-oyun-algilama` dalı: masaüstü oyun algılama, yarım kaldı. Kullanıcı istemeden dokunma.
- **Tam ekran oyun yakalama (6 Aralık 2026, masaüstü 1.2.15):** Windows tam ekran oyunun görüntüsünü pencere yakalamaya vermiyor (yayında siyah). Oyun penceresi seçilince `desktop/oyun-izle.cs` (PowerShell Add-Type ile derlenen yardımcı, `oyun-izle.js` komutu kurar) pencereyi 200 ms'de bir izler: `<tam><görünür><açık>|ekran`. Tam ekransa `setDisplayMediaRequestHandler` oyunun ekranını verir (`screenFor`), sayfa (`gc*` fonksiyonları) oyun görünmezken yer tutucu görüntü gönderir (`holdTrack`), mod değişince `gcSwap` ile yayın kesilmeden kaynak değişir. Oyuna enjeksiyon YOK (hile koruması riski). Gerçek "özel tam ekran"da ekran yakalama da siyahsa siyah görüntü uyarısı (`blackWatchSend`, izleyende `bwRecvSync`) kenarlıksız pencere önerir. Windows testi: `oyun/**` dalına push (`.github/workflows/oyun-izle.yml`). Discord gibi oyun içi kanca (graphics hook) istenirse: büyük iş + hile koruması riski, kullanıcıya sorulmadan yapılmaz.
- **Yayın (6 Aralık 2026):** sinema modu (T), ayrı pencere (`popOut`, masaüstünde `window.open('', 'kanka-yayin')` izni 1.2.14), telefonda yan çevirme (web `rotate`, uygulamada `expo-screen-orientation` + `BuyukGoruntu`), yayın sesi 128 kbps yüksek öncelik, izleyende yayın sesine 250 ms tampon.
- **Yayıncı köşesi (5 Aralık 2026):** `/yayinci` (`public/yayinci.html`), dosyalar `public/yayinci/`. OBS canlı filigranı `/yayinci/filigran.html?davet=KOD&yazi=…&stil=sade` (Tarayıcı kaynağı 480x150, şeffaf). Sunucu Davetler panelinde ve ana sayfa altlığında bağlantı var.
- **Etkinlik gizliliği (5 Aralık 2026):** `u.actCfg` (`ACT_DEF`'ten farklı olanlar): `on, game, music, detail, time, kim: 'herkes'|'arkadas', gizli: [oyun]`. `activitiesOf` süzer; gizli oyunda maç kartı da oluşmaz. `kim: 'arkadas'`: herkese açık listede `activities: null, aktArk: true`, `pushActivity` sadece kendine + arkadaşlara, `privProfiles` arkadaşlara etkinliği verir (18 altı mekanizmasıyla aynı). `u.gamesSeen`: son 30 oyun (sadece kendisi görür). Web: Ayarlar › Etkinlik `#ax-priv`.
- **Mesaj istekleri ve gizlilik (5 Aralık 2026):** `u.privCfg` (`PRIV_DEF`'ten farklı olanlar): `dm: herkes|ortak|arkadas`, `istek`, `bulanik`, `frHerkes/frArk/frOrtak`, `grup: herkes|arkadas`, `arama: herkes|arkadas`. Ortak sunucu = herkese açık olmayan, ikisinin de üye olduğu sunucu. `dmReqFor(r, chId)`: arkadaş değil, `r.dmKabul`'da yok, r hiç yazmamış, sohbet `db.dmReqSince`'ten sonra başlamış. `dmGate` (message / forward / postGate): ayar, kabul edilmemiş istekte en fazla 3 mesaj, yeni hesaba ilk gün 5 istek. İstek DM'leri bildirim göndermez; `dmsFor` `req` (bana gelen) / `bekliyor` (benim gönderdiğim) işaretler, silinenler `u.dmSil`. Olaylar `privCfgGet/Set`, `dmReqAct {chId, act: kabul|sil|engelle|hepsiniSil}`. Web: sol menüde Mesaj istekleri (`showFriends('istek')`), sohbette `#rq-bar`, Ayarlar › Gizlilik ve güvenlik (`wirePrivPage`).
- **Kaydedilenler ve hatırlatıcılar (9 Aralık 2026):** `u.saved` (en fazla 300: `{id, ch, mid, at, remind, fired, snap}`), olaylar `savedList` / `savedAdd {ch, mid, remind?}` / `savedDel (id|mid|'*')`, değişince `savedChanged`. `remindTick` 15 sn'de bir süresi gelenlere `notifyUser(kind: 'hatirlat')` (başlık "⏰ Hatırlatma"). Web: mesaj menüsünde Kaydet / Bana hatırlat (`remindPick`), sol menüde Kaydedilenler (`showFriends('kayit')`). Web taslakları artık `localStorage`'da (`kanka-taslak`, 2 gün), güncelleme yenilemesi taslak yüzünden beklemez.
- **Shift hızlı işlemler (9 Aralık 2026):** Webde Shift basılıyken (`body.shift-on`) mesaj araç çubuğunda `shiftTools(m)`: 3 hızlı tepki, Kaydet, bağlantı, metni kopyala, sabitle, düzenle, onaysız sil (`data-qa`). Menüden Shift+Sil de onay sormaz.
- **Emoji/GIF paneli telefonda (9 Aralık 2026):** `epDokunmatik()` (coarse pointer ya da `EP_DAR`) iken panel arama kutusuna odaklanmaz, emoji seçince yazma kutusuna odaklanmaz (klavye açılmaz, art arda seçilir), `#emojipanel.ep-dokun` bilgi satırını ve görünmez yıldızı kapatır (köşeye dokunmak favorilemesin; favori = basılı tut). Geri tuşu paneli kapatır (`ovOpen('emoji'|'gif')`), yazma kutusuna dokununca kapanır, üst kısımdan aşağı kaydırınca kapanır, klavye açıkken `epKlavye()` paneli klavyenin üstüne alır.
- **Seste sunucu susturma/sağırlaştırma (9 Aralık 2026):** `srvMuted` + `srvDeaf` (sunucuId|isim) setleri, `voiceModDo` `mute/unmute/deafen/undeafen` (izin `voiceMute`), bayraklar `sm`/`sd`. Sağırlaştırılan duymaz ve konuşamaz, kendi açamaz (`srvDeaf` olayı; web `srvDeafNow`, mobil `srvDeaf`). Kenar listesinde kendi kapattığı simgeler gri, yetkilinin yaptığı kırmızı (`.vstat.srv`). Webde kişiye sağ tık: kırmızı, tikli "Sunucuda Sustur" / "Sunucuda Sağırlaştır" (`.srvchk`). Küçük profil kartından mesaj gönderince DM'e geçer.
- **Ses pratikleri (9 Aralık 2026):** Ses çubuğundaki oda adı (`#vname`) tıklanınca o odaya gider (`goVoiceRoom`: sunucuya geçer, oda görünümünü açar; aramada DM'e). Küçük profil kartında kişi sesteyse "Seste · Sunucu › Oda" (`#vp-where`: Katıl / Odaya git). Kısayollar kullanıcı tarafından atanır: Ayarlar › Ses ve görüntü › Kısayollar (`ksPanel`, `kanka-kisayol`, `KS_DEF`: mikrofon Ctrl+Shift+M, kulaklık Ctrl+Shift+D, ayrıl ve odaya git boş). Tek harf atanırsa yazı yazarken çalışmaz.

## Tanıtım videoları
Kaynaklar `tanitim/` klasöründe; nasıl render edildiği `tanitim/README.md`'de. Seri: **Yorumlarla Kanka** (bir üyenin yorumu → "Tamam kanka. YAPTIK." → özellik → "sıradaki bölüm senin yorumun"). #1 Rob Run, #2 telefon uygulaması. Bir sonraki bölüm için gerçek bir yorum kullan, uydurma yorum koyma.
