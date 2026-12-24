#!/usr/bin/env python3
# "2027'ye yalnız mı gireceksin?" sesi. Çalgılar mixagac.py'den (hepsi sentez); melodi Auld Lang Syne (18. yy, kamu malı).
import re, os, sys
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mixagac.py')).read().split('# ---- müzik ----')[0]
sys.argv.append('x') if len(sys.argv) < 4 else None; OUT = sys.argv[2]
exec(src)
Z, CD, J0 = M['zero'][0], M['cd'][0], M['join'][0]; ST = M['cd'][1] - CD
def saat(ince=False):  # duvar saati tiki
    x = tt(.12); return (np.sin(2*np.pi*(1900 if ince else 1250)*x)*np.exp(-x*85) + filt(rng.standard_normal(len(x)), [1500, 6000], 'band')*np.exp(-x*140)*.8)
def kalp():
    x = tt(.4); y = np.sin(2*np.pi*np.cumsum(42+50*np.exp(-x*26))/SR)*np.exp(-x*11); return np.tanh(2*(y + .6*np.roll(y, int(.17*SR))*(x > .17)))
def baloncuk(k): x = tt(.14); return np.sin(2*np.pi*np.cumsum((380+90*k)*(1+1.1*x/.14))/SR)*np.sin(np.pi*x/.14)
def darbe(): return filt(rng.standard_normal(int(.5*SR)), 900)*np.exp(-tt(.5)*13)*1.4
def fisek(at, g=1., pan=0.):  # ıslık (öncesinde), patlama, çıtırtı
    x = tt(.32); fx.add(np.sin(2*np.pi*np.cumsum(700+1900*x/.32)/SR)*np.sin(np.pi*x/.32)*.5, at-.32, .07*g, pan)
    x = tt(1.7); w = rng.standard_normal(len(x)); y = filt(w, 260)*np.exp(-x*6)*3.2 + filt(w, [400, 2600], 'band')*np.exp(-x*15)*.9
    c = np.zeros(len(x));
    for _ in range(70): i = int(rng.uniform(.18, 1.25)*SR); m = min(len(x)-i, 500); c[i:i+m] += rng.standard_normal(m)*np.exp(-np.arange(m)/60)*rng.uniform(.2, 1)
    fx.add(y + filt(c, 2500, 'high')*np.exp(-x*1.6)*.55, at, .34*g, pan)
# 1) kanca: yalnız oda (rüzgâr, saat, kalp, tek çan)
amb.add(ruzgar(M['drop'][0]+.2), 0, .7); fx.add(dusus(1.5), 0, .75)
for i, t in enumerate(M['tick']): fx.add(saat(), t, .55, .15); fx.add(kalp(), t+.02, .5)
for t, n in [(0, 69), (1.1, 72), (1.75, 65), (2.6, 62)]: mus.add(cam(n, 3.5), t, .2, -.2)
for n in (50, 57, 65): mus.add(yayli(n, 4.7), 0, .085)
for i, t in enumerate(M['bub']): fx.add(baloncuk(i), t, .3, [-.4, .4, -.4, -.4][i])
for i, t in enumerate(M['slam']): fx.add(darbe(), t, .8); fx.add(dusus(.9), t, .55)
A2 = M['drop'][0]; fx.add(terscrash(1.), A2-1., .3)
# 2) ayni odaya gecin
fx.add(zilcrash(2.2), A2, .38); fx.add(dusus(), A2, .85); drm.add(davul(), A2, .9); pirilti(A2, 14, .7, .1)
for n in (53, 57, 60, 65): mus.add(nefes(n, .8), A2, .13)
# 3) geri sayim: her saniye bir perde yukari, davul sıklaşır
AKR = [(41, 53, 57, 60), (41, 53, 57, 60), (38, 50, 57, 65), (38, 50, 57, 65), (46, 58, 62, 65), (46, 58, 62, 65), (43, 55, 58, 62), (43, 55, 58, 65), (36, 55, 60, 64), (36, 58, 60, 64)]
for i, t in enumerate(M['cd']):
    a = AKR[i]; g = .55+.05*i; fx.add(saat(), t, .55); mus.add(cam([72, 72, 74, 74, 77, 77, 79, 79, 82, 84][i], 1.6), t, .3); mus.add(celesta([84, 84, 86, 86, 89, 89, 91, 91, 94, 96][i]), t, .2)
    drm.add(davul(), t, .8*g+.2); drm.add(davul(), t+ST/2, .5*g); drm.add(trampet(), t+ST/2, .18+.03*i, .1)
    for k in range(4): mus.add(bas(a[0], .19), t+k*ST/4, .34*g); drm.add(KZ[(i+k) % 8], t+k*ST/4, .16+.015*i, .4 if k % 2 else -.4)
    for k in range(4): mus.add(pizz(a[1+k % 3]+12), t+k*ST/4, .2*g, -.4+k*.27)
    for n in a[1:]: mus.add(yayli(n, ST+.05), t, .05+.012*i)
for t in M['type']: x = tt(.05); fx.add(filt(rng.standard_normal(len(x)), [1200, 5000], 'band')*np.exp(-x*110), t, .4, rng.uniform(-.3, .3))
fx.add(celesta(91), M['link'][0]+.02, .3); fx.add(vuus(.4, 600, 6000), M['link'][0]-.2, .4)
for i, t in enumerate(M['rep']): fx.add(baloncuk(2+i), t, .3, -.4)
for i, t in enumerate(M['join']):  # odaya girme: iki notalı neşeli zil
    p = [-.6, .6, -.6, .6][i]; b = [77, 79, 81, 84][i]; fx.add(cam(b, 1.4), t, .34, p); fx.add(cam(b+7, 1.4), t+.09, .34, p); fx.add(baloncuk(3+i), t, .3, p)
x = tt(2.2); fx.add(filt(rng.standard_normal(len(x)), 1500, 'high')*(x/2.2)**2.4, Z-2.2, .16); fx.add(terscrash(1.5), Z-1.5, .45)
for i in range(16): drm.add(trampet(), Z-2*ST+i*ST/8, .06+.028*i, .1)
for i in range(8): drm.add(timpani(36, 1.), Z-2*ST+i*ST/4, .1+.05*i)
# 4) sifir: hepsi birden
fx.add(zilcrash(3.2), Z, .6); fx.add(dusus(), Z, 1.); drm.add(timpani(41), Z, .7); pirilti(Z, 26, 1., .11, False)
for i, t in enumerate(M['fw']): fisek(t, 1.1 if i == 0 else .75 if t < M['end'][0] else .45, [0, -.6, .6, -.4, .5, -.7, .7, -.5, .6, 0, -.7, .7][i])
for i, t in enumerate(M['msg']): fx.add(baloncuk(3+i), t, .28, -.2)
b = .4  # Auld Lang Syne, Fa majör
ME = [(65, 0, 1.5), (65, 1.5, .5), (65, 2, 1), (69, 3, 1), (67, 4, 1.5), (65, 5.5, .5), (67, 6, 1), (69, 7, 1), (65, 8, 1.5), (65, 9.5, .5), (69, 10, 1), (72, 11, 1), (74, 12, 3), (72, 15, 1), (69, 16, 3)]
for n, p, d in ME:
    t = Z+p*b; mus.add(cam(n+12, 2.6), t, .3, .1); mus.add(celesta(n+24), t, .2, -.2); mus.add(nefes(n, d*b+.06), t, .24, -.3); mus.add(nefes(n+12, d*b+.06), t, .13, .3)
for i, (r, a) in enumerate([(41, (53, 57, 60)), (36, (52, 58, 60)), (41, (53, 57, 63)), (46, (53, 58, 62)), (41, (53, 57, 60))]):
    t = Z+i*4*b; L = 4*b if i < 4 else 2.4
    for n in a: mus.add(yayli(n, L+.1), t, .15); mus.add(yayli(n+12, L+.1), t, .08)
    if i < 4:
        for k in range(4): mus.add(bas(r if k % 2 == 0 else r+7 if r < 42 else r-5), t+k*b, .5); drm.add(davul(), t+k*b, .75); drm.add(KZ[k], t+k*b+b/2, .4, .3); drm.add(KZ[k+4], t+k*b, .25, -.3)
        for k in (1, 3): drm.add(trampet(), t+k*b, .42, .1)
        for k in range(8): mus.add(pizz(a[k % 3]+12), t+k*b/2, .15, .4 if k % 2 else -.4)
    else: mus.add(bas(r, 1.6), t, .55); drm.add(timpani(41), t, .5); fx.add(zilcrash(3.), t, .28)
fx.add(vuus(.6, 400, 5000), M['end'][0]-.3, .4)
def salon(d, s, pr):
    o = []
    for c in range(2): x = tt(d); y = filt(rng.standard_normal(len(x)), pr)*np.exp(-x*s); y[:int(.016*SR)] *= .1; o.append(y/np.sqrt(np.sum(y**2)))
    return np.stack(o)
IR = salon(2.3, 2.9, 5200); rev = lambda b, g: b+g*np.stack([fftconvolve(filt(b[c], 170, 'high'), IR[c])[:b.shape[1]] for c in range(2)])
y = (rev(mus.b, .4)+rev(drm.b, .13)*.95+rev(fx.b, .22)+amb.b)[:, :N]
kapi = np.ones(N); i = int((Z-.11)*SR); kapi[i:int(Z*SR)] = .12  # sıfırdan hemen önce bir nefes sessizlik
y *= kapi; y[:, -int(.5*SR):] *= np.linspace(1, 0, int(.5*SR))
y = np.stack([filt(c, 28, 'high') for c in y]); y = np.tanh(y/np.max(np.abs(y))*2.3); y *= .86/np.max(np.abs(y))
with wave.open(OUT, 'wb') as w: w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((y.T*32767).astype('<i2').tobytes())
for a, c in [(0, 2.5), (2.5, 4.75), (4.75, CD), (CD, 10), (10, Z), (Z, 17), (17, T)]: print(a, c, round(20*np.log10(np.sqrt(np.mean(y[:, int(a*SR):int(c*SR)]**2))), 1))
