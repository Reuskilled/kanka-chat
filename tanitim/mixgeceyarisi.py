#!/usr/bin/env python3
# "Gece Yarısı 2027" müziği (gece-yarisi.html): 120 BPM, araçlar mixnasil.py'den. Bütün sesler sentez.
import numpy as np, json, wave, sys
SR = 44100
M = json.load(open(sys.argv[1])); T = M['TOT']; N = int(T * SR); K = M['M']
L = np.zeros(N); R = np.zeros(N); rng = np.random.default_rng(55)
def add(sig, at, g=1.0, pan=0.0):
    i = int(at * SR)
    if i >= N: return
    if i < 0: sig = sig[-i:]; i = 0
    j = min(N, i + len(sig)); s = sig[:j - i] * g
    L[i:j] += s * np.sqrt(.5 * (1 - pan)); R[i:j] += s * np.sqrt(.5 * (1 + pan))
def env(n, a=.005, d=.2): x = np.arange(n) / SR; return np.minimum(1, x / a) * np.exp(-x / d)
def lp(x, c):
    y = np.zeros_like(x); a = 0.
    for i in range(len(x)): a += c * (x[i] - a); y[i] = a
    return y
def kick(g=1):
    n = int(.34 * SR); x = np.arange(n) / SR; f = 45 + 120 * np.exp(-x * 26)
    return np.tanh(2.2 * np.sin(2 * np.pi * np.cumsum(f) / SR) * env(n, .001, .18)) * g + rng.standard_normal(n) * env(n, .0004, .004) * .3
_cl = None
def clap():
    global _cl
    if _cl is None:
        n = int(.25 * SR); w = rng.standard_normal(n); e = np.zeros(n)
        for o in (0, .01, .021): k = int(o * SR); e[k:] += env(n - k, .0005, .012)
        e += env(n, .002, .1) * .5; _cl = (w - lp(w, .25)) * e
    return _cl
_ht = {}
def hat(op=False):
    if op not in _ht:
        n = int((.2 if op else .05) * SR); w = rng.standard_normal(n); _ht[op] = (w - lp(w, .6)) * env(n, .0005, .07 if op else .012)
    return _ht[op]
def saw(f, n, d=0.): x = np.arange(n) / SR; return 2 * ((f * (1 + d) * x) % 1) - 1
def lpf(x, c):  # hızlı tek kutuplu süzgeç (scipy yoksa da çalışsın)
    from scipy.signal import lfilter; return lfilter([c], [1, c - 1], x)
def pad(fs, n):
    s = sum(saw(f, n, d) for f in fs for d in (-.005, 0, .005)) / (len(fs) * 3); s = lpf(s, .05)
    x = np.arange(n) / SR; return s * np.minimum(1, x / .2) * np.minimum(1, (n / SR - x) / .2)
def boom(ln=2.4):
    n = int(ln * SR); x = np.arange(n) / SR
    return np.sin(2 * np.pi * np.cumsum(28 + 100 * np.exp(-x * 5)) / SR) * np.exp(-x * 1.5) + rng.standard_normal(n) * np.exp(-x * 10) * .6
def impact():
    n = int(1.2 * SR); x = np.arange(n) / SR; w = rng.standard_normal(n)
    return np.sin(2 * np.pi * np.cumsum(40 + 160 * np.exp(-x * 18)) / SR) * np.exp(-x * 4) * 1.2 + lpf(w, .3) * np.exp(-x * 9) * .9
def glitch(ln=.35):
    n = int(ln * SR); out = np.zeros(n); k = 0
    while k < n:
        m = int(rng.uniform(.012, .04) * SR); f = rng.choice([180, 360, 720, 1440, 95])
        x = np.arange(min(m, n - k)) / SR; out[k:k + len(x)] = np.sign(np.sin(2 * np.pi * f * x)) * rng.uniform(.3, 1); k += m
    return out * np.linspace(1, .2, n)
def bip(f):  # bot kayıt bildirimi: kısa dijital bip
    n = int(.07 * SR); x = np.arange(n) / SR; return (np.sign(np.sin(2 * np.pi * f * x)) * .5 + np.sin(2 * np.pi * f * 2 * x) * .3) * env(n, .001, .025)
def alarm(ln):  # iki tonlu alarm
    n = int(ln * SR); x = np.arange(n) / SR; f = np.where((x * 4) % 1 < .5, 880, 660)
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * .5 * np.minimum(1, x / .05) * np.minimum(1, (ln - x) / .1)
def deny():  # red vızıltısı + metal tık
    n = int(.22 * SR); x = np.arange(n) / SR
    return (saw(110, n) * .5 + saw(116, n) * .5) * env(n, .002, .08) * .8 + np.sin(2 * np.pi * 1800 * x) * env(n, .0005, .01) * .5
def shield():  # kalkan: parlak yükselen + derin darbe
    n = int(1.6 * SR); x = np.arange(n) / SR
    return np.sin(2 * np.pi * np.cumsum(300 + 900 * (1 - np.exp(-x * 6))) / SR) * np.exp(-x * 2.5) * .35 + np.sin(2 * np.pi * np.cumsum(32 + 90 * np.exp(-x * 7)) / SR) * np.exp(-x * 1.8)
def riser(ln):
    n = int(ln * SR); w = rng.standard_normal(n); x = np.arange(n) / SR
    tone = np.sin(2 * np.pi * np.cumsum(200 + 1400 * (x / ln) ** 2) / SR) * .25
    return (lpf(w, .05) * 1.6 + tone) * (x / ln) ** 2
def scan():  # tarama sesi
    n = int(.75 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * np.cumsum(500 + 1500 * x / .75) / SR) * np.sin(np.pi * x / .75) ** 2 * .35
CH = [[220.0, 261.6, 329.6], [174.6, 220.0, 261.6], [261.6, 329.6, 392.0], [196.0, 246.9, 293.7]]
CHM = [[220.0, 261.6, 329.6], [207.7, 261.6, 311.1], [196.0, 233.1, 293.7], [207.7, 246.9, 311.1]]  # kancada gergin (minör, kromatik iniş)
BASS = [55.0, 43.65, 65.41, 49.0]; BASSM = [55.0, 51.9, 49.0, 51.9]
def groove(a, b, arp=True, hard=False, kg=.95, ch=CH, bs=BASS):
    k = 0
    while a + k * B < b - .01:
        at = a + k * B; q = k % 4
        add(kick(), at, kg)
        if q in (1, 3): add(clap(), at, .55)
        add(hat(), at + B / 2, .22, .35); add(hat(), at + B * .75, .1, -.4)
        if hard: add(hat(True), at + B / 2, .12, -.3)
        k += 1
    i = 0
    while a + i * bt(4) < b - .01:
        at = a + i * bt(4); n = int(min(bt(4), b - at) * SR); c = int(round(at / bt(4))) % 4
        add(pad(ch[c], n), at, .26, -.2); add(pad([f * 2 for f in ch[c]], n), at, .1, .25)
        for q in range(8):
            a2 = at + q * B / 2
            if a2 >= b - .02: break
            m = int(B / 2 * SR); x = np.arange(m) / SR
            add(lpf(saw(bs[c] * 2, m), .09) * np.minimum(1, x / .03) * np.exp(-x / .2), a2, .55)
        if arp:
            nts = ch[c] + [ch[c][0] * 2]
            for q in range(16):
                a2 = at + q * B / 4
                if a2 >= b - .02: break
                f = nts[q % 4] * 2; m = int(.12 * SR); x = np.arange(m) / SR
                add((np.sign(np.sin(2 * np.pi * f * x)) * .4 + np.sin(2 * np.pi * f * x)) * env(m, .002, .05), a2, .07, .5 if q % 2 else -.5)
        i += 1

def ding(f):  # XP: kısa parlak çan
    n = int(.25 * SR); x = np.arange(n) / SR
    return (np.sin(2 * np.pi * f * x) + .4 * np.sin(2 * np.pi * f * 2.01 * x)) * env(n, .001, .09)
def chime(at, g=.3):  # seviye atlama: yükselen arpej
    for i, f in enumerate([523.3, 659.3, 784.0, 1046.5, 1318.5]): add(ding(f), at + i * .055, g, -.4 + .2 * i)
def sendsnd():
    n = int(.3 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * np.cumsum(600 + 900 * x / .3) / SR) * np.sin(np.pi * x / .3) ** 2 * .5
# ---- Gece Yarısı 2027: saat tıkları → 23:45 çanı → ritim → 3 2 1 → gece yarısı Auld Lang Syne (18. yy, kamu malı) + havai fişek
def tick(hi):
    n = int(.09 * SR); x = np.arange(n) / SR
    return (np.sin(2 * np.pi * (2300 if hi else 1700) * x) * env(n, .0004, .012) + np.sin(2 * np.pi * 420 * x) * env(n, .0005, .02) * .8) + (rng.standard_normal(n)) * env(n, .0003, .003) * .4
def can(f, d=3.2, g=1.):  # kule çanı: uyumsuz üst sesler
    n = int(d * SR); x = np.arange(n) / SR; s = np.zeros(n)
    for r, a, k in ((.5, .5, 1.), (1, 1, .8), (1.19, .45, .55), (1.5, .35, .5), (2, .55, .4), (2.74, .25, .25), (4.1, .14, .14)): s += a * np.sin(2 * np.pi * f * r * x) * np.exp(-x / (d * .32 * k))
    return s * np.minimum(1, x / .002) * g
def kizak(g=1.):  # kızak çanı
    n = int(.16 * SR); x = np.arange(n) / SR
    return sum(np.sin(2 * np.pi * f * x) for f in (5210, 6120, 7030, 8290, 9410)) / 5 * env(n, .001, .035) * g
def mel(f, d):  # celesta + yumuşak pirinç
    n = int((d + .5) * SR); x = np.arange(n) / SR
    c = (np.sin(2 * np.pi * f * 2 * x) + .35 * np.sin(2 * np.pi * f * 4 * x) * np.exp(-x * 5) + .12 * np.sin(2 * np.pi * f * 8.02 * x) * np.exp(-x * 12)) * np.exp(-x * 2.4)
    v = 1 + .004 * np.sin(2 * np.pi * 5.2 * x) * np.minimum(1, x / .3); ph = np.cumsum(f * v) / SR
    p = lpf(sum(2 * ((ph * (1 + e)) % 1) - 1 for e in (-.004, 0, .004)) / 3, .16) * np.minimum(1, x / .035) * np.minimum(1, np.maximum(0, (d + .12 - x)) / .12)
    return c * np.minimum(1, x / .002) * .55 + p * .75
def firek(g=1.):  # havai fişek: ıslık + patlama + çıtırtı
    n = int(2.0 * SR); x = np.arange(n) / SR; w = rng.standard_normal(n); o = np.zeros(n); k = int(.42 * SR)
    xs = x[:k]; o[:k] += np.sin(2 * np.pi * np.cumsum(700 + 1500 * (xs / .42) ** .6) / SR) * np.sin(np.pi * xs / .42) * .06
    y = x[:n - k]; o[k:] += np.sin(2 * np.pi * np.cumsum(38 + 90 * np.exp(-y * 14)) / SR) * np.exp(-y * 5) * 1.1 + lpf(w[k:], .12) * np.exp(-y * 6) * 1.6
    for _ in range(46): i = k + int(rng.uniform(.12, 1.2) * SR); m = int(.006 * SR); e = min(n, i + m); o[i:e] += rng.standard_normal(max(0, e - i)) * .22 * (1 - (i - k) / (1.35 * SR))
    return o * g
nf = lambda m: 440 * 2 ** ((m - 69) / 12)
OP = K['open'][0]; LN = K['line'][0]; GF = K['gift'][0]; CD = K['cd']; NY = K['ny'][0]; ED = K['end'][0]; WR = K['wear'][0]
CH = [[293.7, 349.2, 440.0], [233.1, 293.7, 349.2], [174.6, 261.6, 349.2], [261.6, 329.6, 392.0]]; BASS = [36.71 * 1, 58.27, 43.65, 65.41]
B = .5; bt = lambda n: n * B
for i, a in enumerate(K['tick']): add(tick(i == 4), a - .02, .75 + .05 * i, -.25 if i % 2 else .25)
add(riser(OP - .3), .3, .5)
# 23:45: çan + düşüş
add(can(233.1, 4.5), OP, .42); add(can(116.5, 5), OP, .3); add(boom(3), OP, .85); add(impact(), OP, .6)
def yurut(a, b, g=1., snare=True, arp=True):
    k = 0
    while a + k * B < b - .01:
        at = a + k * B; q = k % 4; ci = (k // 4) % 4
        add(kick(), at, .78 * g)
        if snare and q in (1, 3): add(clap(), at, .42 * g)
        for h in range(4): add(kizak(), at + h * B / 4, (.3 if h == 2 else .13) * g, .4 if h % 2 else -.4)
        for h in (0, 1):
            m = int(B / 2 * SR); x = np.arange(m) / SR; f = BASS[ci] * 2 if BASS[ci] < 50 else BASS[ci]
            add(lpf(saw(f, m) + .5 * saw(f * 2, m), .08) * np.minimum(1, x / .01) * np.exp(-x / .16), at + h * B / 2 + (.0 if h else .0), .5 * g * (.7 if h == 0 else 1))
        if q == 0: ln = min(bt(4), b - at); add(pad(CH[ci], int(ln * SR)), at, .3 * g, -.2); add(pad([f * 2 for f in CH[ci]], int(ln * SR)), at, .12 * g, .25)
        if arp:
            nt = CH[ci] + [CH[ci][1] * 2]
            for h in range(4): add(ding(nt[(k * 4 + h * 3) % 4] * 2), at + h * B / 4, .1 * g, .5 if h % 2 else -.5)
        k += 1
yurut(OP + bt(2), LN, .85, arp=False); yurut(LN, GF - B, 1.)
for a, n in zip(K['k'], (74, 81, 69)): add(can(nf(n), 1.6), a, .22)
add(riser(bt(1)), GF - bt(1), .25); add(impact(), GF, .5); add(can(nf(77), 2), GF, .22); chime(GF + .1, .2)
yurut(GF + bt(2.5), WR, .7, arp=False)
add(boom(2), WR + .1, .5); chime(WR + .15, .3); yurut(WR + .1 - .3 + .2, CD[0] - .02, .95)
# 3 2 1: ritim susar, her sayıda darbe + çan
for i, a in enumerate(CD): add(impact(), a, .55 + .1 * i); add(can(nf(62 + 5 * i), 1.4), a, .24)
add(riser(CD[2] + B - CD[0]), CD[0], .42)
# gece yarısı: kıta + kapanış, Auld Lang Syne (fa majör)
add(boom(3.2), NY, 1.); add(impact(), NY, .7); add(can(nf(53), 5), NY, .4); add(can(nf(65), 4), NY, .26)
MZ = [(-1, 60, 1), (0, 65, 1.5), (1.5, 65, .5), (2, 65, 1), (3, 69, 1), (4, 67, 1.5), (5.5, 65, .5), (6, 67, 1), (7, 69, 1), (8, 65, 1.5), (9.5, 62, .5), (10, 62, 1), (11, 60, 1), (12, 65, 3),
      (16, 72, 1.5), (17.5, 69, .5), (18, 69, 1), (19, 65, 1), (20, 67, 1.5), (21.5, 65, .5), (22, 67, 1), (23, 69, 1), (24, 65, 1.5), (25.5, 62, .5), (26, 62, 1), (27, 60, 1), (28, 65, 3),
      (32, 72, 1.5), (33.5, 69, .5), (34, 69, 1), (35, 67, 1), (36, 65, 1.8)]
for b0, n, d in MZ:
    a = NY + b0 * B; add(mel(nf(n), d * B), a, .42); add(mel(nf(n + 12), d * B), a, .17, .3)
    if b0 >= 0: add(can(nf(n + 12), 1.6), a, .07, -.35)
CH = [[174.6, 220.0, 261.6], [196.0, 261.6, 329.6], [174.6, 233.1, 293.7], [174.6, 220.0, 261.6]]; BASS = [43.65, 65.41, 58.27, 43.65]
yurut(NY, NY + bt(16), .9, arp=False)
CH = [[174.6, 220.0, 261.6], [196.0, 261.6, 329.6], [174.6, 233.1, 293.7], [174.6, 220.0, 261.6]]; BASS = [43.65, 65.41, 58.27, 43.65]
yurut(NY + bt(16), NY + bt(32), 1.); yurut(NY + bt(32), NY + bt(36), .95)
for a in K['h']: add(impact(), a, .3); add(can(nf(77), 1.4), a, .1)
add(ding(1046.5), K['xp'][0], .3); add(ding(1568), K['xp'][0] + .07, .3); chime(K['xp'][1], .2)
add(riser(bt(2)), ED - bt(2), .22); add(impact(), ED, .4)
EN = NY + bt(36)
add(pad(CH[3], int(bt(2) * SR)), EN, .3); add(pad([f * 2 for f in CH[3]], int(bt(2) * SR)), EN, .13); add(kick(), EN, .8); add(can(nf(53), 3), EN, .25)
for i in range(16): add(kizak(), EN + i * B / 4, .22 * (1 - i / 16))
for i, a in enumerate(K['fw']): add(firek(), a - .42, .42 if a < NY + 1.5 else .26, rng.uniform(-.6, .6))
for a in K['msg']: add(ding(1174.7), a, .16); add(ding(1568), a + .06, .12)
def whoosh():
    n = int(.45 * SR); w = rng.standard_normal(n); x = np.arange(n) / SR; return lpf(w, .12) * np.sin(np.pi * x / .45) ** 2 * 2.2
def pop():
    n = int(.12 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * (500 + 2400 * np.exp(-x * 40)) * x) * env(n, .001, .04)
def key():
    n = int(.035 * SR); w = rng.standard_normal(n); return (w - lpf(w, .3)) * env(n, .0005, .007)
def click():
    n = int(.09 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * 900 * x) * env(n, .0005, .02)
for a in K['whoosh']: add(whoosh(), a - .22, .5, rng.uniform(-.4, .4))
for a in K['tap']: add(click(), a, .55); add(key(), a, .6)
mx = np.stack([L, R]); mx = np.tanh(mx * 1.25) / np.tanh(1.25)
fo = int(.6 * SR); mx[:, -fo:] *= np.linspace(1, 0, fo)
mx = mx / np.max(np.abs(mx)) * .89
out = (mx.T * 32767).astype(np.int16)
w = wave.open(sys.argv[2], 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(out.tobytes()); w.close(); print('ok', T)
