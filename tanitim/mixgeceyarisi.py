#!/usr/bin/env python3
# "2027 hediyeleri" müziği (gece-yarisi.html): Jingle Bells (1857, kamu malı) ilk karede tam orkestra başlar, 2. nakarat iki yarım ses yukarıda.
# Çalgılar mixagac.py'den (hepsi sentez): oradaki "müzik" bölümünün başına kadar olan kısım çalıştırılır. python3 mixgeceyarisi.py marks.json cikti.wav
import sys, os, wave
sys.argv = [sys.argv[0], sys.argv[1], sys.argv[2], '/tmp']
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mixagac.py'), encoding='utf-8').read()
exec(src[:src.index("T0, DROP, SES, OFF, ON, FIN =")])
i = src.index('def salon('); exec(src[i:src.index('def birak(')])
FIN = M['fin'][0]; KAY = 2  # 2. nakaratta yarım ses kayması
def kay(a, k): return [n + k for n in a]
def tam(b0, k, nefg):
    for i in range(16):
        at = (b0 + i) * BAR; a = AK[i]; ak = kay(a, k) if k else a
        if k: BS[id(ak)] = BS[id(a)] + k; TUT.append(ak)
        g = 1.
        melodi([(n + k, b, d) for n, b, d in MEL[i]], at, 1.12, nef=nefg if i % 8 < 4 else nefg * .8); ritim(at, ak, g)

        if i % 4 == 0 and (i or b0): fx.add(zilcrash(2.), at, .24); drm.add(timpani(BS[id(ak)]), at, .4)
        if i % 4 == 3:
            for z in range(6): drm.add(trampet(), at + 2 * Q + z * Q / 3, .1 + .045 * z, .1)
        if b0 or i >= 4:
            for z, n in enumerate([ak[0] + 24, ak[2] + 24, ak[1] + 24, ak[2] + 24]): mus.add(celesta(n + 12, .7), at + z * Q + Q / 2, .06, .6 if z % 2 else -.6)
        if i % 2 == 0:
            for n in ak: mus.add(nefes(n, .16), at, .1, .1)
TUT = []
# ilk karede vur
fx.add(zilcrash(), 0, .5); fx.add(dusus(), 0, .85); drm.add(timpani(36), 0, .7); pirilti(0, 24, .9, .1, False)
tam(0, 0, .95); tam(16, KAY, 1.15)
fx.add(terscrash(1.4), 16 * BAR - 1.4, .35)
# sahne geçişleri ve olaylar
for i, a in enumerate(M['cut']): fx.add(vuus(.42, 500, 6500, 1 if i % 2 else -1), a - .26, .5); fx.add(dusus(.7), a, .3)
for i, a in enumerate(M['num']): fx.add(celesta([84, 86, 88, 91, 93, 96, 98][i], 1.), a + .02, .2, -.5 + i * .16)
for a in M['tap']: fx.add(dugme(), a, .8)
fx.add(zilcrash(2.), M['wear'][0], .3); pirilti(M['wear'][0], 22, .8, .11)
pirilti(M['xp'][0], 16, .5, .12); fx.add(dusus(.7), M['xp'][0], .35)
fx.add(vuus(.25, 1200, 5000, 1), M['strike'][0] - .1, .45); fx.add(dusus(.7), M['hit'][0], .4); pirilti(M['hit'][0], 14, .45, .11)
fx.add(cam(91, 1.5), M['pill'][0], .16)
for i, a in enumerate(M['msg']): fx.add(celesta([88, 91, 93, 96, 98][i % 5], .6), a, .16, .3)
for i, a in enumerate(M['fw']):
    z = tt(1.); g = .42 if a >= FIN - .01 or a < .1 else .24
    fx.add(filt(rng.standard_normal(len(z)), 700) * np.exp(-z * 7) * 1.6, a, g, [-.6, .6, 0, -.3, .4][i % 5])
    for _ in range(18): fx.add(filt(rng.standard_normal(400), 4000, 'high') * np.hanning(400), a + .1 + rng.uniform(0, .6), g * .35 * rng.uniform(.3, 1), rng.uniform(-.8, .8))
# büyük final
k = KAY; fx.add(terscrash(1.3), FIN - 1.3, .4)
fx.add(zilcrash(), FIN, .6); fx.add(dusus(2.), FIN, .9); drm.add(timpani(36 + k, 2.5), FIN, .8); drm.add(davul(), FIN, .8)
for n in (48, 55, 60, 64, 67, 72): mus.add(yayli(n + k, 2.6), FIN, .15)
for n in (48, 60, 64, 67, 72): mus.add(nefes(n + k, .5), FIN, .14, (n - 60) / 20)
for i, n in enumerate((72, 76, 79, 84, 88, 91)): mus.add(cam(n + k, 4), FIN + i * .012, .22, -.6 + i * .24)
for i in range(12): drm.add(KZ[i % 8], FIN + i * Q, .34 * (1 - i / 13), .4 if i % 2 else -.4)
pirilti(FIN + .1, 30, 1.4, .11)
for i, n in enumerate((79, 76, 72)): mus.add(cam(n + 12 + k, 2.5), FIN + 1.52 + i * .19, .2, .3 - i * .3)

IR = salon(2.2, 3.1, 5200)
def rv(b, g): return b + g * np.stack([fftconvolve(filt(b[c], 160, 'high'), IR[c])[:b.shape[1]] for c in range(2)])
mx = (rv(mus.b, .36) + rv(drm.b, .16) * 1.12 + rv(fx.b, .28) * .8)[:, :N]
i = src.index('# ---- son işlem'); exec(src[i:src.index("if os.environ.get('OLC'):", i)].replace('int(.7 * SR)', 'int(.45 * SR)'))
