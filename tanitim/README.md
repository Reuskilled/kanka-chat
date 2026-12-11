# Kanka tanıtım videoları (kaynak)

Her video tek bir HTML sahnesi: `setT(t)` o saniyenin karesini çizer, `MARKS` ses efektlerinin zamanlarını tutar.

```bash
npm i -g playwright            # + Google Chrome, ffmpeg, python3 numpy
node r.js p yk2 1.5 4 9        # önizleme kareleri → out/yk2-pv*.jpg
node r.js v yk2                # 1080×1920 30 fps video → out/yk2-v.mp4 + out/yk2-marks.json
python3 mix2.py out/yk2-marks.json out/yk2.wav          # müzik + efektler
ffmpeg -i out/yk2-v.mp4 -i out/yk2.wav -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k -shortest yorumlarla-kanka-2.mp4
```

- `rr-yorum.html` + `mixr.py`: Yorumlarla Kanka #1 (Rob Run)
- `yk2.html` + `mix2.py`: Yorumlarla Kanka #2 (telefon uygulaması)
- `yk3.html` + `mixyk3.py`: Yorumlarla Kanka #3 (yayın güncellemesi, pazar gecesi, 24,4 sn): gerçek yorum (sweanzy: ses sekiyor, sinema modu / farklı ekrana alma yok) → YAPTIK → tam ekran oyun + alta alınca duraklama → sinema modu (T) → ayrı pencere ikinci ekrana → telefonu yan çevir (düşüş) → liste → kankahq.com. Ekranlar `k/yayin/`: yerel test sunucusundan Playwright ile (1,5x / telefon 3x); yayındaki oyun tuvalde çizilmiş uydurma neon yarış
- `rozet3.html` + `mixr3.py`: "Sende kaç tane var?" 16 rozet, 16 sn döngü (son kare = ilk kare, ses kuyrukları başa sarılır)
- `beta50.html` + `mixb50.py`: "Kendi Discord'umuzu yaptık" → Beta Tester rozeti için 50 yer kaldı (15 sn)
- `beta50s.html` + `mixb50s.py`: aynı videonun ElevenLabs seslendirmeli sürümü (22,5 sn). Sahne zamanları dosyanın başındaki sabitlerde; ses `sidechaincompress` ile müziğin üstüne bindirilir
- `beta50v.html` (+ `b50kod.js`): beta 50'nin ikinci tarzı: gerçek kod akışı, ekran kaydı görünümü, CapCut tarzı altyazı. Ses: `mixb50s.py` + seslendirme (beta50s ile aynı zamanlar)
- `beta50p.html` + `mix8.py`: beta 50'nin 8-bit sürümü. 270×480 çizilir, `node r8.js v beta50p` piksel piksel 1080×1920'ye büyütür. Yazı tipi `fonts/` (Press Start 2P, OFL); fontta İ olmadığı için noktası CSS ile çiziliyor
- `cep.html` + `mixcep.py`: "Kanka artık cebinde": telefon uygulaması kapalı testi + 📱 Cep Öncüsü rozeti (21 sn). Madalya CSS ile çiziliyor (holografik mühür, yay yazı, kurdele)
- `discord.html` (+ `mixyay.py` müziği): "Discord kapandı": `DISCORD KAPANALI 781 GÜN` sayacı, bağlantı hatası, düşen VPN/DNS/Proxy denemeleri → logo → sunucunu taşı, VPN'siz, sesli oda, Arena, telefon → kankahq.com (22 sn). yayinci.html motorundan türedi; gün sayısını güncellerken `781` geçen yerleri değiştir
  - Seslendirmeli sürüm `discords.html` (26,2 sn, ElevenLabs Roger): sahne ve yazı zamanları seste; ses yayinci1s ile aynı şekilde bindirilir
- `yayinci.html` + `mixyay.py`: "Yayıncı mısın?": canlı yayın sohbetine yağan "discord linki?" mesajlarıyla kanca → DISCORD KAPANDI → şablon aktar, VPN'siz, sesli odada yayın, Arena, Kanka Partner → yayıncı iş birliği e-postası (22 sn)
  - Üç kanca seçeneği aynı dosyada: `yayinci1.html` (bildirim yağmuru), `yayinci2.html` (sesli odadan takipçiler çıkıyor), `yayinci3.html` (POV) bu dosyaya bağlantı; kanca dosya adındaki rakamdan seçilir. `node r.js v yayinci2`
  - Seslendirmeli sürüm `yayinci1s.html` (kanca 1, 29,4 sn): sahne ve yazı zamanları ElevenLabs sesindeki cümlelere göre. Ses: `mixyay.py` müziği + seslendirme `loudnorm`, müzik `sidechaincompress` ile konuşmanın altında kısılır
- `cumartesi.html` + `mixcmt.py`: "Cumartesi Masası" (21 sn): grup sohbeti kancası ("okey?" "taş da yok masa da yok") → sesli odada 2.5D okey masası (dağıtma, soldan taş alma, ıstakayı dizme, okey, BİTTİ) → özellikler → kankahq.com. Bitiş eli geçerli: kırmızı 3-6, sarı 9-12, üç 8, siyah 1-2 + okey (gösterge mavi 6)
- `uc-yuz.html` + `mix300.py`: "300 Kanka" (18,5 sn): sayaç 300'e çıkar (300 nokta) → Beta Tester rozeti "KONTENJAN DOLDU" (gerçek: rozet ilk 300 kişiye) → betada yapılanlar → 300 noktalık kalp → "301. kanka sen ol"
- `uc-yuz-2.html` + `mix300b.py`: "Son rozet gitti" (300 Kanka, kancalı, 16,5 sn): bildirim + SON ROZET GİTTİ (glitch) → Beta Tester 300/300 KONTENJAN DOLDU → "Peki ne kaçırdın?" → gerçek uygulama ekranları (`k/ekran/`: yerel test sunucusundan Playwright ile 2x çekildi; bildirim ve ipucu baloncukları gizlenerek) → sıradaki rozet Cep Öncüsü → kankahq.com
- `uc-yuz-3.html`: "Son rozet gitti" seslendirmeli (22 sn). Seslendirme ElevenLabs (Furkan, Bilingual Turkish Narrator), repoda yok: `out/vo.mp3` olarak koy. Sahne ve yazı anları seslendirmedeki cümle başlangıçlarına göre (dosyanın başındaki not). Müzik `mix300b.py`, sonra ffmpeg ile ses gelince müzik kısılır (sidechaincompress) ve seslendirme eklenir
- `k/` logo, `e2/` telefon uygulaması ekran görüntüleri, `f2/` eski web ekranları
- #1'in `rr/` ekran görüntüleri büyük olduğu için repoda yok.

- `dk.html` + `mixdk.py`: "Discord kapandı. Ama sunucun ölmedi." (23 sn; şablon aktar akışı). `node r.js v dk && python3 mixdk.py out/dk-marks.json out/dk.wav`
- `dk2.html`: "Discord kapandı #2: ama guild'in dağılmadı" (ilgi alanı seçimi). Ses: `python3 mixdk.py out/dk2-marks.json out/dk2.wav`
- `spo.html`: "Discord kapandı #3: 'Spotify dinliyor' geri geldi" (23 sn; Bağlantılar özelliği, Last.fm). Ses: `python3 mixdk.py out/spo-marks.json out/spo.wav`. Şarkı ve sanatçı adları uydurma (gerçek şarkı kullanma)
- `sesoda.html` + `mixsesoda.py`: "Bu Discord değil" (19,5 sn): canlı yayın ekranı üstünde BU DISCORD DEĞİL. (glitch) → "Bu Kanka." → 6 gerçek ekran (`k/sesoda/`: yayın izle, kişiye odaklan, sohbet sağda, sunucuda sağırlaştır, kendi tuşun, ayarlarda ara; yerel test sunucusundan Playwright ile 2x, yayındaki oyun tuvalde çizilmiş uydurma neon yarış, avatarlar emoji) → VPN'siz / ücretsiz / Türkçe → kankahq.com. `node r.js v sesoda && python3 mixsesoda.py out/sesoda-marks.json out/sesoda.wav`
- `dort-yuz.html` + `mixdortyuz.py`: "400 Kanka" (24,5 sn): sayaç 400'e çıkar (400 nokta) → 16 gerçek rozet ızgarası (efsaneviler parlar, "Sende kaç tane var?") → Kanka Bot (spam link silinir + susturma, hoş geldin kartı, `/çal`; anti-nuke, kendi botunu yaz) → Yıldız Sunucu ve Kanka Partner (HQ'da rol, ekiple salon, rozet) → yayıncılar (uydurma neon yarış yayını + OBS canlı filigranı, kankahq.com/yayinci) → "Hedef 500." kankahq.com. Sohbetteki adlar uydurma. `node r.js v dort-yuz && python3 mixdortyuz.py out/dort-yuz-marks.json out/dort-yuz.wav`
- `dort-yuz-2.html` + `mixdortyuz2.py`: "400 Kanka" döngü sürümü (20 sn, son kare = ilk kare). Kanca: gerçek Beta Tester madalyası "bu rozet bir daha verilmeyecek" + 300/300 DOLDU → gerçek Kanka Bot karşılama kartı "400. kanka" → gerçek spam susturma kartı → Kanka Bot ayarları → 16 gerçek rozet (uygulamanın `medal()` SVG'leri, `k/dortyuz/m-*.png`) → sunucu kademeleri (Rozetler sayfası) → Kanka Partner → yayın + gerçek OBS filigranı → /yayinci → profildeki Beta Tester kartına yakınlaşıp başa döner. Ekranlar `k/dortyuz/`: yerel test sunucusundan 432×768 @2.5 (telefon görünümü); test verisinde 399 sahte üye vardı, yeni_kanka kaydolunca Kanka Bot gerçekten "400. kanka" yazdı. Ses döngülü (taşan sesler başa sarılır). `node r.js v dort-yuz-2 && python3 mixdortyuz2.py out/dort-yuz-2-marks.json out/dort-yuz-2.wav`
- `gece307.html` + `mixgece307.py`: "03:07. Yine." (24 sn döngü, tamamen tuvalde kendi çizimimiz; viral "gece apartmanı zincirleme" kalıbından esinlendi): 3B'de uyuyamayan biri Kanka'yı açar (TIK) → bütün apartman pencere pencere "DİNG" ile aynı sesli odaya (Gece Lobisi, kişi sayacı) katılır, balonlarda kısa cümleler → çatıdaki kedi MİYAAAV diye katılır → gerçek Gece kuşu rozeti (gece 00:00-05:00 arası yaz) → ışıklar tek tek söner → saat 04:59'dan yine 03:07'ye döner, 3B'ye yakınlaşıp başa bağlanır. Ses 80 BPM lo-fi (24 sn = 8 ölçü, döngü). `node r.js v gece307 && python3 mixgece307.py out/gece307-marks.json out/gece307.wav`
