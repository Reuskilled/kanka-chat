#!/usr/bin/env python3
# "Yılın İlk Mesajı" Reels müziği (ilk-mesaj.html). Kanca + geri sayım: Jingle Bells minörde (kalp atışı, saat tıkı, yükselen gerilim), 00:00'da majör tam orkestra patlar.
# Jingle Bells 1857, kamu malı; çalgılar mixagac.py'den (hepsi sentez). python3 mixilkmesaj.py marks.json cikti.wav
import sys, os, wave
sys.argv = [sys.argv[0], sys.argv[1], sys.argv[2], '/tmp']
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mixagac.py'), encoding='utf-8').read()
exec(src[:src.index("T0, DROP, SES, OFF, ON, FIN =")])
i = src.index('def salon('); exec(src[i:src.index('def birak(')])
H2, CD, DR, RV, K6, EN, FIN = (M[k] for k in ('H2', 'CD', 'DR', 'RV', 'K6', 'EN', 'FIN')); TUT = []
def tam(b0, idx, k):
    for j, i in enumerate(idx):
        at = (b0 + j) * BAR; a = AK[i]; ak = [n + k for n in a]; BS[id(ak)] = BS[id(a)] + k; TUT.append(ak)
        melodi([(n + k, b, d) for n, b, d in MEL[i]], at, 1.12, nef=1.05 if i % 8 < 4 else .85); ritim(at, ak, 1.)
        if j % 4 == 0: fx.add(zilcrash(2.), at, .22); drm.add(timpani(BS[id(ak)]), at, .4)
        if j % 4 == 3:
            for z in range(6): drm.add(trampet(), at + 2 * Q + z * Q / 3, .1 + .045 * z, .1)
        for z, n in enumerate([ak[0] + 24, ak[2] + 24, ak[1] + 24, ak[2] + 24]): mus.add(celesta(n + 12, .7), at + z * Q + Q / 2, .06, .6 if z % 2 else -.6)
        if j % 2 == 0:
            for n in ak: mus.add(nefes(n, .16), at, .1, .1)
def tik(f=2100):
    x = tt(.07); return (np.sin(2 * np.pi * f * x) + .6 * np.sin(2 * np.pi * f * 1.51 * x)) * np.exp(-x * 85) + filt(rng.standard_normal(len(x)), 3000, 'high') * np.exp(-x * 300) * .5
# 1) kanca: minör ezgi, her vuruşta kalp, saat tıkı
fx.add(dusus(1.8), 0, 1.); drm.add(davul(), 0, 1.); drm.add(timpani(36, 2.), 0, .8); fx.add(zilcrash(2.4), 0, .4); fx.add(cam(75, 2.5), 0, .22)
MIN = {76: 75, 79: 79, 72: 72, 74: 74, 77: 77}
for b in range(4):
    at = b * BAR
    for n, x, d in NAK[b if b < 3 else 0] if b < 3 else [(75, 0, 4)]:
        n = MIN.get(n, n); mus.add(celesta(n + 12), at + x * Q, .3, -.15); mus.add(cam(n, 2.), at + x * Q, .26, .15); mus.add(pizz(n - 12), at + x * Q, .3, .3)
    for x, g in ((0, .95), (.7, .5), (2, .95), (2.7, .5)): drm.add(davul(), at + x * Q, g)
    mus.add(yayli(36, BAR + .1), at, .3); mus.add(yayli(48, BAR + .1), at, .16); mus.add(yayli(51 if b % 2 == 0 else 50, BAR + .1), at, .1)
    for x in range(8): drm.add(KZ[x], at + x * Q / 2, .2 if x % 2 == 0 else .1, .4 if x % 2 else -.4)
    for x in range(2): fx.add(tik(2100 if x == 0 else 1700), at + x * 2 * Q, .32, .5 if x else -.5)
for i, a in enumerate(M['flash']): fx.add(vuus(.3, 900, 6000, 1 if i % 2 else -1), a - .05, .28)
fx.add(vuus(.45, 300, 5000, 1), H2 - .3, .6); fx.add(dusus(.8), H2, .5)
for i, a in enumerate(M['key']): fx.add(tik(3300 + 250 * (i % 4)) * .8, a, .2, .1 * (i % 3 - 1))
# 2) geri sayım: her saniye darbe, tıklar sıklaşır, yaylı tırmanır, son anda sessizlik
for i, a in enumerate(M['count']):
    drm.add(timpani(36 + i * 2, 1.6), a, .95); drm.add(davul(), a, 1.); fx.add(dusus(1.), a, .75); fx.add(tik(1900 + 250 * i), a, .7); fx.add(cam([72, 75, 78][i], 1.6), a, .3); fx.add(cam([84, 87, 90][i], 1.6), a, .12)
    for z in range(1, [4, 8, 16][i]): fx.add(tik(2300 + 200 * i), a + z * BAR / [4, 8, 16][i], .22 + .1 * i, .5 if z % 2 else -.5)
    for x, g in ((.7, .5), (2, .8), (2.7, .5)): drm.add(davul(), a + x * Q, g)
    for n in ([48, 51, 55], [50, 53, 57], [51, 54, 60])[i]: mus.add(yayli(n + 12, BAR - (.14 if i == 2 else -.05)), a, .12 + .05 * i)
for z in range(22): drm.add(trampet(), DR - .14 - (22 - z) * BAR / 24, .05 + .018 * z, .1)
x = tt(DR - CD - .12); u = x / x[-1]; fx.add(np.sin(2 * np.pi * np.cumsum(180 * 2 ** (u * 2.6)) / SR) * u ** 2 * .5 + filt(rng.standard_normal(len(x)), [1500, 9000], 'band') * u ** 2.5 * .8, CD, .42)
# 3) 00:00: patlama + majör orkestra
fx.add(zilcrash(), DR, .62); fx.add(dusus(2.), DR, 1.); drm.add(timpani(36, 2.2), DR, .85); pirilti(DR, 28, .9, .11, False); fx.add(dugme(), DR, .8)
tam(7, list(range(16)), 0); tam(23, [8, 9, 10, 11, 12, 13, 14, 15], 2)
for i, a in enumerate(M['msg']): fx.add(celesta([88, 84, 91, 93, 96][i], .7), a, .28, .3)
fx.add(cam(91, 1.6), M['msg'][1], .2)
fx.add(zilcrash(), RV, .5); fx.add(dusus(1.4), RV, .85); fx.add(vuus(.4, 400, 7000, -1), RV - .28, .7); pirilti(RV + .05, 26, 1., .13); fx.add(cam(96, 1.6), M['pill'][0], .16)
for a in M['g']: fx.add(dusus(.7), a, .4)
for i, a in enumerate(M['cut']): fx.add(vuus(.4, 500, 6500, 1 if i % 2 else -1), a - .25, .5); fx.add(dusus(.7), a, .3)
for i, a in enumerate(M['num']): fx.add(celesta([86, 88, 91, 93, 96, 98][i], 1.), a + .02, .22, -.5 + i * .2)
pirilti(M['xp'][0], 14, .45, .12); fx.add(vuus(.25, 1200, 5000, 1), M['strike'][0] - .1, .45); fx.add(dusus(.7), M['hit'][0], .5); pirilti(M['hit'][0], 14, .45, .11); fx.add(zilcrash(2.), M['wear'][0], .22)
for i, a in enumerate(M['fw']):
    z = tt(1.); g = .24; fx.add(filt(rng.standard_normal(len(z)), 700) * np.exp(-z * 7) * 1.6, a, g, [-.6, .6, 0, -.3, .4][i % 5])
    for _ in range(18): fx.add(filt(rng.standard_normal(400), 4000, 'high') * np.hanning(400), a + .1 + rng.uniform(0, .6), g * .35 * rng.uniform(.3, 1), rng.uniform(-.8, .8))
# 4) son vuruş: majör kapanış, altında kalp atışı (video başa sarınca kancaya bağlanır)
k = 2; fx.add(terscrash(1.2), FIN - 1.2, .4); fx.add(zilcrash(), FIN, .6); fx.add(dusus(2.), FIN, .9); drm.add(timpani(38, 2.5), FIN, .8); drm.add(davul(), FIN, .8)
for n in (48, 55, 60, 64, 67, 72): mus.add(yayli(n + k, 2.), FIN, .14); mus.add(nefes(n + k, .45), FIN, .12, (n - 60) / 20)
for i, n in enumerate((72, 76, 79, 84, 88)): mus.add(cam(n + k, 3), FIN + i * .012, .22, -.6 + i * .3)
for b in range(3):
    for x, g in ((2, .7), (2.7, .4)): drm.add(davul(), FIN + (b * 4 - 2 + x + 4) * Q, g)
    fx.add(tik(2100), FIN + (b * 4 + 4) * Q, .3)
IR = salon(2.0, 3.2, 5200)
def rv(b, g): return b + g * np.stack([fftconvolve(filt(b[c], 160, 'high'), IR[c])[:b.shape[1]] for c in range(2)])
mx = (rv(mus.b, .34) + rv(drm.b, .15) * 1.12 + rv(fx.b, .26) * .8)[:, :N]
a, b = int((DR - .11) * SR), int(DR * SR); w = np.ones(N); w[a:b] = np.maximum(.05, 1 - np.arange(b - a) / (.03 * SR)); mx = mx * w  # patlamadan önce bir nefes sessizlik
i = src.index('# ---- son işlem'); exec(src[i:src.index("if os.environ.get('OLC'):", i)].replace('int(.7 * SR)', 'int(.12 * SR)'))
