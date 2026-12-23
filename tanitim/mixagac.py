#!/usr/bin/env python3
# "Yılbaşı modu" videosunun sesi (agac.html). Hepsi sentez, hazır kayıt yok: çan, celesta, pizzicato, yaylı, üflemeli, timpani, kızak çanı, salon yankısı.
# Melodi Jingle Bells (1857, kamu malı), uygulamadaki ağaç düğmesiyle aynı hızda (onaltılık .19 sn). Giriş/yayın/arama sesleri uygulamanın kendisinden (yk/*.json).
import numpy as np, json, wave, sys, os
from scipy.signal import fftconvolve, butter, sosfilt, resample_poly
SR = 44100; E = .19; BAR = 4 * E
K = json.load(open(sys.argv[1])); M = K['M']; T = K['TOT']; N = int(T * SR); YK = sys.argv[3]
rng = np.random.default_rng(2027)
class Bus:
    def __init__(s): s.b = np.zeros((2, N + SR * 6))
    def add(s, x, at, g=1., pan=0.):
        i = int(at * SR)
        if x.ndim == 1: x = np.stack([x * np.cos((pan + 1) * np.pi / 4), x * np.sin((pan + 1) * np.pi / 4)]) * 1.2
        if i < 0: x = x[:, -i:]; i = 0
        j = min(s.b.shape[1], i + x.shape[1])
        if j > i: s.b[:, i:j] += x[:, :j - i] * g
mus, drm, fx, amb = Bus(), Bus(), Bus(), Bus()
if os.environ.get('OLC'):
    import collections; PAY = collections.defaultdict(lambda: np.zeros(N + SR * 6)); _a = Bus.add
    def _add(s, x, at, g=1., pan=0.):
        f = sys._getframe(1).f_code.co_name; k = f + ('/' + ('mus' if s is mus else 'drm' if s is drm else 'fx')); y = (x if x.ndim == 1 else x.mean(0)) * g; i = max(0, int(at * SR)); PAY[k][i:i + len(y)] += y[:len(PAY[k]) - i]; _a(s, x, at, g, pan)
    Bus.add = _add
tt = lambda d: np.arange(int(d * SR)) / SR
def filt(x, f, k='low', o=2): return sosfilt(butter(o, np.array(f) / (SR / 2), k, output='sos'), x)
mid = lambda n: 440 * 2 ** ((n - 69) / 12)
_c = {}
def memo(f):
    def g(*a):
        k = (f.__name__,) + a
        if k not in _c: _c[k] = f(*a)
        return _c[k]
    return g
# ---- çalgılar ----
@memo
def celesta(n, d=1.6):
    x = tt(d); f = mid(n); y = sum(a * np.sin(2 * np.pi * f * r * x + p) * np.exp(-x * k) for r, a, k, p in [(1, 1, 3.2, 0), (2.0, .18, 4.5, 1), (4.02, .32, 7, 2), (6.9, .1, 13, .5), (10.1, .05, 22, .2)] if f * r < 19000)
    return (y + rng.standard_normal(len(x)) * np.exp(-x * 500) * .15) * np.minimum(1, x / .0015)
@memo
def cam(n, d=3.):  # cam/boru çan: uzun, vuruşlu (iki yakın tel)
    x = tt(d); f = mid(n); y = 0
    for r, a, k in [(1, 1, 1.5), (2.0, .5, 2.2), (2.76, .32, 3.2), (4.07, .16, 4.5), (5.4, .16, 6), (8.93, .06, 10)]:
        if f * r < 19000: y = y + a * np.exp(-x * k) * (np.sin(2 * np.pi * f * r * x) + .5 * np.sin(2 * np.pi * f * r * 1.0013 * x + 1))
    return y * np.minimum(1, x / .001) * .6
@memo
def pizz(n, d=.6):  # Karplus-Strong tel
    f = mid(n); p = SR / f; L = int(p); m = int(d * SR); w = filt(rng.standard_normal(L), min(5200, f * 9)); out = np.zeros(m); out[:L] = w; g = .986
    for s in range(L, m, L):  # periyot periyot (vektörel)
        a = out[s - L:s]; b = np.concatenate([[out[s - L - 1] if s > L else 0], a[:-1]]); e = min(L, m - s); out[s:s + e] = ((a + b) * .5 * g)[:e]
    x = tt(d); return out[:m] / (np.max(np.abs(out)) + 1e-9) * np.exp(-x[:m] * 5) * np.minimum(1, (d - x[:m]) / .03)
def saw(f, d, ph=0): x = (f * tt(d) + ph) % 1; return 2 * x - 1
@memo
def yayli(n, d):  # yaylı topluluk: 7 ses, vibrato, stereo
    x = tt(d); f = mid(n); o = np.zeros((2, len(x)))
    for i in range(7):
        de = (i - 3) * .0035; v = 1 + .0028 * np.sin(2 * np.pi * (5 + i * .13) * x + i); ph = np.cumsum(f * (1 + de) * v) / SR + i * .37; s = 2 * (ph % 1) - 1; pn = (i - 3) / 3.2
        o[0] += s * np.cos((pn + 1) * np.pi / 4); o[1] += s * np.sin((pn + 1) * np.pi / 4)
    o = np.stack([filt(c, min(4200, f * 5)) for c in o]) / 5
    return o * np.minimum(1, x / .06) * np.minimum(1, np.maximum(0, d - x) / .12)
@memo
def nefes(n, d):  # üflemeli: parlayıp yumuşayan
    x = tt(d); f = mid(n); y = sum(saw(f * (1 + e), d, e * 90) for e in (-.003, 0, .0035)) / 3
    lo, hi = filt(y, f * 2.2), filt(y, min(7000, f * 8)); e = np.exp(-x * 7) * np.minimum(1, x / .025)
    return np.tanh((lo * .9 + hi * e * 1.1) * 1.3) * np.minimum(1, x / .018) * np.minimum(1, np.maximum(0, d - x) / .06)
@memo
def bas(n, d=.36):
    x = tt(d); f = mid(n); y = np.sin(2 * np.pi * f * x) + .5 * np.sin(4 * np.pi * f * x) * np.exp(-x * 8) + .25 * np.sin(6 * np.pi * f * x) * np.exp(-x * 14)
    return np.tanh(y * 1.4) * np.minimum(1, x / .006) * np.exp(-x * 3.5) * np.minimum(1, (d - x) / .03)
@memo
def davul():
    x = tt(.4); return np.tanh(2 * np.sin(2 * np.pi * np.cumsum(48 + 130 * np.exp(-x * 34)) / SR) * np.exp(-x * 9)) + filt(rng.standard_normal(len(x)), 3000, 'high') * np.exp(-x * 260) * .4
@memo
def trampet(v=0):
    x = tt(.28); w = rng.standard_normal(len(x)); return filt(w, [1400, 9000], 'band') * np.exp(-x * 17) * .8 + np.sin(2 * np.pi * 195 * x) * np.exp(-x * 28) * .7 + filt(w, 4000, 'high') * np.exp(-x * 80) * .5
@memo
def timpani(n, d=1.8):
    x = tt(d); f = mid(n); return sum(a * np.sin(2 * np.pi * f * r * x * (1 + .006 * np.exp(-x * 20))) * np.exp(-x * k) for r, a, k in [(1, 1, 2.2), (1.5, .5, 3), (1.98, .35, 4), (2.44, .2, 6)]) + filt(rng.standard_normal(len(x)), 900) * np.exp(-x * 60) * 1.2
def kizak():  # kızak çanı: her vuruşta 14 küçük çan, hepsi biraz farklı
    x = tt(.32); y = np.zeros(len(x))
    for _ in range(14):
        o = int(rng.exponential(.011) * SR); m = len(x) - o
        if m < 100: continue
        z = x[:m]; f = rng.uniform(4300, 11500); y[o:] += rng.uniform(.4, 1) * (np.sin(2 * np.pi * f * z + rng.uniform(0, 6)) + .5 * np.sin(2 * np.pi * f * 1.47 * z)) * np.exp(-z * rng.uniform(22, 48))
    return (y * .13 + filt(rng.standard_normal(len(x)), 7500, 'high') * np.exp(-x * 45) * .3)
KZ = [kizak() for _ in range(8)]
@memo
def zilcrash(d=3.2):
    o = []
    for c in range(2):
        x = tt(d); w = rng.standard_normal(len(x)); y = filt(w, 3500, 'high') * (np.exp(-x * 1.7) * .7 + np.exp(-x * 12)); y += sum(np.sin(2 * np.pi * rng.uniform(3000, 11000) * x + c) for _ in range(24)) * .04 * np.exp(-x * 2.2); o.append(y)
    return np.stack(o) * .6
def terscrash(d): return zilcrash(d)[:, ::-1] * (tt(d)[:zilcrash(d).shape[1]] / d) ** 1.5
# ---- efektler ----
def vuus(d=.8, f0=300, f1=4500, yon=1):  # kayan bant geçiren gürültü, sağdan sola
    x = tt(d); w = rng.standard_normal(len(x)); u = x / d; env = np.sin(np.pi * u ** .8) ** 2; out = np.zeros(len(x)); fs = np.geomspace(f0, f1, 9)
    for i, f in enumerate(fs): out += filt(w, [f * .75, f * 1.33], 'band') * np.exp(-((np.sin(np.pi * u) * 8 - i) ** 2) / 2.2)
    p = yon * (2 * u - 1) * .9; return np.stack([out * np.cos((p + 1) * np.pi / 4), out * np.sin((p + 1) * np.pi / 4)]) * env * 2.4
def dugme(ac=True):  # mekanik şalter: parmak + yay + gövde
    x = tt(.45); y = np.zeros(len(x))
    for o, f, a, k in [(0, 2900, .55, 260), (.012, 1650, .8, 170), (.034, 820 if ac else 640, 1, 95), (.036, 3900, .4, 420)]:
        i = int(o * SR); z = x[:len(x) - i]; y[i:] += a * (np.sin(2 * np.pi * f * z) * np.exp(-z * k) + filt(rng.standard_normal(len(z)), 2500, 'high') * np.exp(-z * k * 2.2) * .7)
    z = x; y += np.sin(2 * np.pi * np.cumsum(62 + 110 * np.exp(-z * 45)) / SR) * np.exp(-z * 13) * 1.1; return y
def ampul(f):  # ampul yanışı: cızırtı + cam tınısı
    x = tt(.5); b = np.sign(np.sin(2 * np.pi * 100 * x)) * filt(rng.standard_normal(len(x)), [1800, 7000], 'band') * np.exp(-x * 30) * .5; return b + np.sin(2 * np.pi * f * 4 * x) * np.exp(-x * 14) * .35 + np.sin(2 * np.pi * f * 6.7 * x) * np.exp(-x * 26) * .2
def pirilti(at, n=26, d=1.1, g=.1, yuk=True):  # peri tozu: pentatonik çan dizisi
    P = [84, 86, 88, 91, 93, 96, 98, 100, 103, 105, 108]
    for i in range(n): u = i / n; k = int(u * 10 + rng.uniform(-1, 1.6)) if yuk else int((1 - u) * 10 + rng.uniform(-1, 1)); fx.add(celesta(P[max(0, min(10, k))], .9), at + u * d + rng.uniform(0, .02), g * rng.uniform(.5, 1), rng.uniform(-.9, .9))
def dusus(d=1.6):  # sinematik alt darbe
    x = tt(d + .8); return np.tanh(1.6 * np.sin(2 * np.pi * np.cumsum(30 + 90 * np.exp(-x * 7)) / SR) * np.exp(-x * 2.1)) + filt(rng.standard_normal(len(x)), 500) * np.exp(-x * 7) * 1.2
def ruzgar(d):  # rüzgâr: yavaş gezinen iki bant, stereo
    x = tt(d); o = []
    for c in range(2):
        w = rng.standard_normal(len(x)); a, b, h = filt(w, [180, 420], 'band'), filt(w, [420, 900], 'band'), filt(w, [900, 1700], 'band'); l = .5 + .5 * np.sin(2 * np.pi * .23 * x + c * 1.1); o.append(a * (1 - l * .5) + b * l * .8 + h * l ** 3 * .5)
    return np.stack(o) * np.minimum(1, x / .5) * np.minimum(1, (d - x) / .4)
def tip():  # kar tanesi/imleç tıkı
    x = tt(.06); return np.sin(2 * np.pi * 2300 * x) * np.exp(-x * 130)
# ---- müzik ----
C, F, G, D7, Am = [48, 52, 55], [48, 53, 57], [47, 50, 55], [50, 54, 57], [45, 48, 52]
BS = {id(C): 36, id(F): 41, id(G): 43, id(D7): 38, id(Am): 33}
Q = E
NAK = [[(76, 0, 1), (76, 1, 1), (76, 2, 2)], [(76, 0, 1), (76, 1, 1), (76, 2, 2)], [(76, 0, 1), (79, 1, 1), (72, 2, 1.5), (74, 3.5, .5)], [(76, 0, 4)],
       [(77, 0, 1), (77, 1, 1), (77, 2, 1.5), (77, 3.5, .5)], [(77, 0, 1), (76, 1, 1), (76, 2, 1), (76, 3, .5), (76, 3.5, .5)], [(76, 0, 1), (74, 1, 1), (74, 2, 1), (76, 3, 1)], [(74, 0, 2), (79, 2, 2)]]
SON = NAK[:6] + [[(79, 0, 1), (79, 1, 1), (77, 2, 1), (74, 3, 1)], [(72, 0, 4)]]
MEL = NAK + SON; AK = [C, C, C, C, F, C, D7, G, C, C, C, C, F, C, G, C]
def melodi(notlar, at, g=1., oct2=True, nef=0.):
    for n, b, d in notlar:
        t = at + b * Q; v = g * (1.08 if b == 0 else .92)
        mus.add(celesta(n + 12), t, .24 * v, -.15); mus.add(cam(n, 2.2), t, .23 * v, .15)
        if oct2: mus.add(celesta(n + 24, 1.), t, .075 * v, .4)
        if nef: mus.add(nefes(n, d * Q + .05), t,   .2 * nef * v, -.3); mus.add(nefes(n - 12, d * Q + .05), t,   .17 * nef * v, .3)
def ritim(at, a, guc=1., tel=True, son=False):
    b = BS[id(a)]
    mus.add(bas(b), at, .5 * guc); mus.add(bas(b + 7 if b < 40 else b - 5), at + 2 * Q, .42 * guc)
    drm.add(davul(), at, .62 * guc); drm.add(trampet(), at + 2 * Q, .3 * guc, .1)
    if guc > .9: drm.add(davul(), at + 3.5 * Q, .25)
    for i in range(8): drm.add(KZ[rng.integers(8)], at + i * Q / 2, (.42 if i % 4 == 0 else .3 if i % 2 == 0 else .14) * guc, .35 if i % 2 else -.35)
    for i in (1, 3):
        for j, n in enumerate(a): mus.add(pizz(n + 12), at + i * Q + j * .004, .23 * guc, -.4 + j * .4)
    if tel:
        for n in a: mus.add(yayli(n + 12, BAR + .1), at, .17 * guc)
        mus.add(yayli(a[1] + 24, BAR + .1), at, .08 * guc)
        mus.add(nefes(a[0], BAR), at, .1 * guc, .25); mus.add(nefes(a[2], BAR), at, .09 * guc, -.25)
T0, DROP, SES, OFF, ON, FIN = M['ac'][0], M['drop'][0], M['ses'][0], M['kapa'][0], M['ac2'][0], M['fin'][0]
# 0) sessiz gece: rüzgâr, uzakta tek çan, tersten zil
amb.add(ruzgar(T0 + .6), 0, .8); fx.add(dusus(1.4), 0, .3)
for t, n in [(.38, 76), (1.52, 79), (2.28, 72)]: mus.add(cam(n, 3.5), t, .11, rng.uniform(-.5, .5))
fx.add(terscrash(1.6), T0 - 1.62, .22); fx.add(tip(), T0 - .35, .25)
# 1) tık → ampuller tek tek, uygulamanın melodisi
def acilis(t0, guc=1., n=4):
    fx.add(dugme(), t0, .95); fx.add(dusus(), t0 + .03, .5 * guc)
    for i in range(6): fx.add(ampul([523, 587, 659, 784, 880, 1047][i]), t0 + i * .19 + .06, .3, -.6 + i * .24)
    pirilti(t0 + 1.05, 18, .7, .1)
    for i in range(n): melodi(NAK[i], t0 + i * BAR, .95)
acilis(T0)
for i in range(int((DROP - T0) / Q)): drm.add(KZ[i % 8], T0 + i * Q, .12 + .25 * i * Q / (DROP - T0), .4 if i % 2 else -.4)
for i in range(2): [mus.add(yayli(n + 12, 2 * BAR + .1), T0 + i * 2 * BAR, .05 + .04 * i) for n in ([48, 55, 64] if i == 0 else [43, 55, 59])]
fx.add(vuus(1.3, 200, 3800), M['cek'][0], .5); fx.add(terscrash(1.5), DROP - 1.5, .4)
for i in range(8): drm.add(trampet(), DROP - 2 * Q + i * Q / 4, .08 + .035 * i, .1); 
for i in range(6): drm.add(timpani(43 if i < 4 else 36, 1.), DROP - BAR + i * Q * .66, .14 + .06 * i)
# 2) tam orkestra
fx.add(zilcrash(), DROP, .42); fx.add(dusus(), DROP, .75); drm.add(timpani(36), DROP, .6); pirilti(DROP, 24, .9, .09, False)
for i in range(16):
    at = DROP + i * BAR; melodi(MEL[i], at, 1., nef=1. if i >= 8 or i < 4 else .55); ritim(at, AK[i], 1.)
    if i % 4 == 0 and i: fx.add(zilcrash(2.), at, .2); drm.add(timpani(BS[id(AK[i])]), at, .35)
    if i % 4 == 3:
        for k in range(6): drm.add(trampet(), at + 2 * Q + k * Q / 3, .1 + .04 * k, .1)
    if i >= 4:  # karşı ezgi
        for k, n in enumerate([AK[i][0] + 24, AK[i][2] + 24, AK[i][1] + 24, AK[i][2] + 24]): mus.add(celesta(n + 12, .7), at + k * Q + Q / 2, .055, .6 if k % 2 else -.6)
    for n in AK[i] if i % 2 == 0 else []: mus.add(nefes(n, .16), at, .09, .1)
for a in M['gecis']: fx.add(vuus(.5, 500, 6000, rng.choice([-1, 1])), a - .27, .42)
for i, a in enumerate(M['pop']): fx.add(celesta([84, 86, 88, 91, 93, 96][i % 6]), a, .22, -.6 + i * .24); fx.add(tip(), a, .25)
# kardan adam: komik yükselen ıslık + kar gıcırtısı
s = M['kardan'][0]; x = tt(.42); fx.add(np.sin(2 * np.pi * np.cumsum(520 + 900 * (x / .42) ** 1.6 + 26 * np.sin(2 * np.pi * 9 * x)) / SR) * np.sin(np.pi * x / .42) ** .7, s, .13, -.2)
for k in range(5): z = tt(.07); fx.add(filt(rng.standard_normal(len(z)), [900, 3800], 'band') * np.sin(np.pi * z / .07), s + .05 + k * .075, .28, -.2)
# 3) uygulamanın gerçek sesleri: altta sadece kızak çanı, davul ve hafif yaylı
yk = lambda k: np.array(json.load(open(f'{YK}/{k}.json')))
for i in range(8):
    at = SES + i * BAR
    for k in range(4): drm.add(KZ[(i + k) % 8], at + k * Q, .2 if k % 2 == 0 else .1, .4 if k % 2 else -.4)
    drm.add(davul(), at, .2)
    if i < 4: mus.add(yayli(48 if i < 2 else 41, BAR + .1), at, .05)
for k, a, g in zip(('vIn', 'live', 'ring'), M['ses'], (1.9, 3.6, 2.5)):
    y = yk(k); y = y[:int((M['sesb'][M['ses'].index(a)] - a + .25) * SR)].copy(); m = int(.2 * SR); y[-m:] *= np.linspace(1, 0, m); fx.add(np.stack([y, np.roll(y, 90)]), a, g); fx.add(vuus(.4, 600, 5000), a - .3, .22)
at = OFF - BAR; ritim(at, G, 1.); melodi([(79, 0, 1), (79, 1, 1), (77, 2, 1), (74, 3, 1)], at, 1., nef=1.)
# 4) kapat: müzik kaset gibi yavaşlayıp durur (aşağıda), şalter, ışıklar söner, rüzgâr
fx2 = Bus(); fx2.add(dugme(False), OFF, 1.)
x = tt(1.1); fx2.add(np.tanh(2 * np.sin(2 * np.pi * np.cumsum(420 * np.exp(-x * 4.2) + 26) / SR)) * np.exp(-x * 2.6) * .5, OFF + .03, .42)
for i in range(6): fx2.add(ampul([1047, 880, 784, 659, 587, 523][i]) * .7, OFF + .05 + i * .06, .16, .6 - i * .24)
amb2 = Bus(); amb2.add(ruzgar(ON - OFF + .3), OFF + .1, .75)
for t in (OFF + 1.14, OFF + 1.9): fx2.add(cam(72 if t > OFF + 1.5 else 76, 2.5), t, .09)
fx2.add(terscrash(1.1), ON - 1.1, .3)
# ---- yankı ----
def salon(d, sonme, parlak):
    o = []
    for c in range(2):
        x = tt(d); w = rng.standard_normal(len(x)); y = filt(w, parlak) * np.exp(-x * sonme) + filt(w, [parlak * .3, parlak * 1.6], 'band') * np.exp(-x * sonme * 1.9) * .5; y[:int(.018 * SR)] *= .1
        for k in range(9): i = int(rng.uniform(.008, .07) * SR); y[i] += rng.uniform(.4, 1) * 6 * np.exp(-i / SR * 18)
        o.append(y / np.sqrt(np.sum(y ** 2)))
    return np.stack(o)
IR = salon(2.6, 2.7, 5200)
rev = lambda b, g: b * 1 + g * np.stack([fftconvolve(filt(b[c], 160, 'high'), IR[c])[:b.shape[1]] for c in range(2)])
def birak(bus):  # OFF anında sustur
    i = int(OFF * SR); y = bus.b.copy(); y[:, i:] = 0; return y
A = rev(birak(mus), .42) * 1. + rev(birak(drm), .2) * 1.; Af = rev(birak(fx), .34)
i0 = int(OFF * SR); seg = (A + Af)[:, i0 - int(1.2 * SR):i0]  # kaset duruşu: son 1,2 sn yavaşlayarak geri okunur
d = .85; x = tt(d); hiz = (1 - x / d) ** 1.4; pos = np.cumsum(hiz); L0 = seg.shape[1]; loop = np.concatenate([seg[:, -int(.76 * SR):], seg[:, -int(.76 * SR):]], 1); st = np.stack([np.interp(pos, np.arange(loop.shape[1]), loop[c]) for c in range(2)]) * (1 - x / d) ** .5
kuyruk = np.exp(-np.arange(A.shape[1] - i0) / SR * 9); A[:, i0:] *= kuyruk * .35; Af[:, i0:] *= kuyruk * .35
A[:, i0:i0 + st.shape[1]] += st * .9
# 5) yeniden aç + büyük final
for b in (mus, drm, fx): b.b[:] = 0
fx.add(dugme(), ON, 1.); fx.add(dusus(), ON + .02, .6)
for i in range(6): fx.add(ampul([523, 587, 659, 784, 880, 1047][i]), ON + i * .095 + .04, .26, -.6 + i * .24)
for i, (nt, ak) in enumerate([(NAK[4], F), (NAK[5], C), (SON[6], G)]): melodi(nt, ON + i * BAR, 1.05, nef=.5 + .3 * i); ritim(ON + i * BAR, ak, .75 + .15 * i)
fx.add(vuus(1.2, 200, 4200), M['cek'][1], .5); fx.add(terscrash(1.4), FIN - 1.4, .45)
for i in range(10): drm.add(trampet(), FIN - 2.5 * Q + i * Q / 4, .08 + .035 * i, .1)
fx.add(zilcrash(), FIN, .6); fx.add(zilcrash(), FIN + .02, .3); fx.add(dusus(2.), FIN, .95); drm.add(timpani(36, 2.5), FIN, .8); drm.add(davul(), FIN, .8)
for n in (48, 55, 60, 64, 67, 72): mus.add(yayli(n, 4.2), FIN, .15)
for n in (48, 60, 64, 67, 72): mus.add(nefes(n, .5), FIN, .13, (n - 60) / 20)
for i, n in enumerate((72, 76, 79, 84, 88, 91)): mus.add(cam(n, 5), FIN + i * .012, .22, -.6 + i * .24)
for i in range(16): drm.add(KZ[i % 8], FIN + i * Q, .34 * (1 - i / 17), .4 if i % 2 else -.4)
pirilti(FIN + .1, 34, 1.6, .11); pirilti(FIN + 1.7, 20, 1.2, .1, False)
for i, a in enumerate(M['patla']): z = tt(1.); fx.add(filt(rng.standard_normal(len(z)), 700) * np.exp(-z * 7) * 1.6, a, .4, [-.6, .6, 0, -.3, .4][i % 5]); [fx.add(filt(rng.standard_normal(400), 4000, 'high') * np.hanning(400), a + .1 + rng.uniform(0, .7), .16 * rng.uniform(.3, 1), rng.uniform(-.8, .8)) for _ in range(34)]
for i, n in enumerate((79, 76, 72)): mus.add(cam(n + 12, 3), FIN + 2.28 + i * .19, .2, .3 - i * .3)
for n in (72, 76, 79, 84): mus.add(cam(n, 3), FIN + 3.04, .13); mus.add(celesta(n + 12), FIN + 3.04, .12)
drm.add(timpani(36, 1.4), FIN + 3.04, .3)
Z = rev(mus.b, .46) + rev(drm.b, .22) + rev(fx.b, .36)
mx = (A + Af + Z + rev(fx2.b, .5) + amb.b + amb2.b)[:, :N]
# ---- son işlem: yumuşak sıkıştırma, hafif parlaklık, sınırlayıcı ----
mx = np.stack([filt(c, 28, 'high') for c in mx]); mx += .16 * np.stack([filt(c, 7000, 'high') for c in mx])
lv = np.sqrt(np.convolve(np.mean(mx ** 2, 0), np.ones(4410) / 4410, 'same')) + 1e-6; r = np.quantile(lv, .85); gr = np.minimum(1, (r / lv) ** .35); gr = np.convolve(gr, np.ones(2205) / 2205, 'same'); mx = mx * gr
mx = mx / np.quantile(np.abs(mx), .9985) * .92; mx = np.tanh(mx * 1.05) * .9
f = int(.7 * SR); mx[:, -f:] *= np.linspace(1, 0, f) ** 1.5
w = wave.open(sys.argv[2], 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((np.clip(mx, -1, 1).T * 32767).astype('<i2').tobytes()); w.close(); print('ok', T)

if os.environ.get('OLC'):
    a, b = int((DROP + .1) * SR), int((DROP + 11) * SR)
    for k, v in sorted(PAY.items()): print(k, 'nakarat dB', round(20 * np.log10(np.sqrt((v[a:b] ** 2).mean()) + 1e-9), 1))
    sp = np.abs(np.fft.rfft(mx[:, a:b].mean(0))) ** 2; fr = np.fft.rfftfreq(b - a, 1 / SR)
    for lo, hi in [(30, 60), (60, 120), (120, 250), (250, 500), (500, 1000), (1000, 2000), (2000, 4000), (4000, 8000), (8000, 16000)]: print(lo, hi, round(10 * np.log10(sp[(fr >= lo) & (fr < hi)].sum() / sp.sum()), 1))
    print('stereo iliski', round(np.corrcoef(mx[0, a:b], mx[1, a:b])[0, 1], 2))
