#!/usr/bin/env python3
# "Android testi başladı" müziği: 128 BPM, mixtopluluk.py'den türedi; 14 gün sayarken davul çekilir, her gün bir nota yükselir, rozet anında patlar.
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
B = 60 / 128; bt = lambda n: n * B
GO = K['go'][0]; END = bt(41); HOOK = bt(6)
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
groove(0, HOOK, arp=False, kg=1.0)
for a in K['slam']: add(impact(), a, .55, rng.uniform(-.2, .2))
add(boom(), 0, .6); add(riser(bt(1.6)), bt(1.4), .3)
groove(HOOK, bt(28), arp=True)
for a in K['lvl']: add(ding(1318.5), a, .24); add(ding(1568), a + .07, .18)
for a in K['send']: add(sendsnd(), a, .4)
# 14 gün: davul çekilir, her gün bir nota yükselir, altında yükselen uğultu
UP = K['up'][0]; SC = [523.3, 587.3, 659.3, 784.0, 880.0, 1046.5, 1174.7, 1318.5, 1568.0, 1760.0, 2093.0, 2349.3, 2637.0, 3136.0]
for i, a in enumerate(K['xp']): add(ding(SC[i]), a, .24, -.5 + i / 13); add(hat(), a, .16)
for k in range(8): add(kick(), bt(28) + k * B, .7)
for c in range(2): add(pad(CH[c], int(bt(4) * SR)), bt(28) + c * bt(4), .22)
for k in range(8): add(clap(), bt(34) + k * B / 4, .12 + k * .04)
add(riser(bt(6)), bt(30) - .02, .55)
add(boom(3), UP, .95); add(impact(), UP, .75); chime(UP, .28)
groove(UP, END, hard=True); groove(END, T - B * 1.5, arp=True, hard=True, kg=.9)
add(boom(), END, .6); chime(bt(43.5), .16)
def whoosh():
    n = int(.45 * SR); w = rng.standard_normal(n); x = np.arange(n) / SR; return lpf(w, .12) * np.sin(np.pi * x / .45) ** 2 * 2.2
def pop():
    n = int(.12 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * (500 + 2400 * np.exp(-x * 40)) * x) * env(n, .001, .04)
def key():
    n = int(.035 * SR); w = rng.standard_normal(n); return (w - lpf(w, .3)) * env(n, .0005, .007)
def click():
    n = int(.09 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * 900 * x) * env(n, .0005, .02)
for a in K['whoosh']: add(whoosh(), a - .22, .5, rng.uniform(-.4, .4))
for a in K['pop']: add(pop(), a, .3, rng.uniform(-.3, .3))
for a in K['type']: add(key(), a + rng.uniform(0, .015), .3)
for a in K['tap']: add(click(), a, .55); add(key(), a, .6)
mx = np.stack([L, R]); mx = np.tanh(mx * 1.25) / np.tanh(1.25)
fo = int(.6 * SR); mx[:, -fo:] *= np.linspace(1, 0, fo)
mx = mx / np.max(np.abs(mx)) * .89
out = (mx.T * 32767).astype(np.int16)
w = wave.open(sys.argv[2], 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(out.tobytes()); w.close(); print('ok', T)
