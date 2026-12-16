#!/usr/bin/env python3
# "Android Öncüsü rozeti" Shorts seslendirmesi: ElevenLabs kaydını sessizliklerden bölüp her cümleyi sahnesine koyar, müziği konuşmanın altında kısar.
# Kullanım: python3 voandroidrozet.py out/android-rozet.wav ses.wav out/android-rozet-vo.wav
import numpy as np, wave, sys
SR = 44100
def oku(p):
    w = wave.open(p); a = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768
    return a.reshape(-1, w.getnchannels())
muz = oku(sys.argv[1]); ses = oku(sys.argv[2])[:, 0]; N = len(muz)
# kayıttaki cümle parçaları (sn, silencedetect -38 dB) → videodaki konuşma başlangıcı
PARCA = [((0.00, 0.79), 0.85), ((1.10, 2.10), 1.75),                       # Bu rozet... / henüz kimsede yok.
         ((2.66, 3.56), 3.05), ((4.06, 4.80), 4.05), ((5.10, 6.33), 4.95),  # Android Öncüsü. / Efsanevi, / adının yanında parlar.
         ((6.83, 7.57), 6.60), ((8.03, 9.69), 7.55), ((10.11, 11.06), 10.5),  # Nasıl mı alınır? / ...teste katıl... / on dört gün kullan.
         ((11.47, 12.68), 13.1), ((12.90, 13.65), 14.6), ((13.94, 14.74), 15.55),  # On dört gün dolunca... / rozet senin. / Hem de kalıcı!
         ((15.15, 16.59), 16.7), ((16.77, 17.79), 18.3)]                    # Kontenjan dolmadan katıl, / link ekranda!
vo = np.zeros(N); akt = np.zeros(N)
for (a, b), t in PARCA:
    i0 = max(0, int((a - .05) * SR)); i1 = min(len(ses), int((b + .12) * SR)); p = ses[i0:i1].copy()
    f = int(.012 * SR); p[:f] *= np.linspace(0, 1, f); p[-f:] *= np.linspace(1, 0, f)
    j = int((t - .05) * SR); p = p[:N - j]; vo[j:j + len(p)] += p; akt[j:j + len(p)] = 1
# konuşma: hafif yumuşak sınırlayıcı + seviye
vo = np.tanh(vo / np.abs(vo).max() * 1.6) / np.tanh(1.6)
# müzik kısma zarfı: konuşmadan 80 ms önce iner, 250 ms sonra kalkar
k = np.convolve(akt, np.ones(int(.33 * SR)), 'same') > 0
g = np.where(k, .42, 1.0); a = np.exp(-1 / (.06 * SR)); y = np.empty(N); s = 1.0
for i in range(N): s = a * s + (1 - a) * g[i]; y[i] = s
L = muz[:, 0] * y * .8 + vo * .62; R = muz[:, 1] * y * .8 + vo * .62
m = max(np.abs(L).max(), np.abs(R).max()); L /= m / .9; R /= m / .9
out = (np.stack([L, R], 1) * 32767).astype(np.int16)
with wave.open(sys.argv[3], 'wb') as w: w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(out.tobytes())
print('yazıldı', sys.argv[3])
