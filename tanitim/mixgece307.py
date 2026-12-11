#!/usr/bin/env python3
# "03:07. Yine." döngü videosu müziği (24 sn, 80 BPM lo-fi, döngü: taşan sesler başa sarılır). Fonksiyonlar mix300.py'den.
# Fonksiyonlar mixyay.py'den; melodi Hicaz makamında (A Bb C# D E F G) kısa bir saz/pluck figürü.
import numpy as np, json, wave, sys
from scipy.signal import lfilter
SR = 44100
M = json.load(open(sys.argv[1])); T = M['TOT']; N = int(round(T * SR)); K = M['M']
L = np.zeros(N); R = np.zeros(N); rng = np.random.default_rng(7)
def add(sig, at, g=1.0, pan=0.0):
    i = int(round(at * SR)) % N
    s = sig * g; l = s * np.sqrt(.5 * (1 - pan)); r = s * np.sqrt(.5 * (1 + pan))
    idx = (np.arange(len(s)) + i) % N  # döngü: taşan kısım başa sarılır
    np.add.at(L, idx, l); np.add.at(R, idx, r)
def env(n, a=.005, d=.2): x = np.arange(n) / SR; return np.minimum(1, x / a) * np.exp(-x / d)
def lp(x, c): return lfilter([c], [1, c - 1], x)
B = .75
def kick():
    n = int(.34 * SR); x = np.arange(n) / SR; f = 45 + 130 * np.exp(-x * 26)
    return np.tanh(2.4 * np.sin(2 * np.pi * np.cumsum(f) / SR) * env(n, .001, .17))
def clap():
    n = int(.25 * SR); w = rng.standard_normal(n); e = np.zeros(n)
    for o in (0, .01, .021): k = int(o * SR); e[k:] += env(n - k, .0005, .012)
    e += env(n, .002, .1) * .5; return (w - lp(w, .25)) * e
def hat(op=False):
    n = int((.2 if op else .05) * SR); w = rng.standard_normal(n); return (w - lp(w, .6)) * env(n, .0005, .07 if op else .012)
def saw(f, n, d=0.): x = np.arange(n) / SR; return 2 * ((f * (1 + d) * x) % 1) - 1
def pad(fs, n):
    s = sum(saw(f, n, d) for f in fs for d in (-.006, 0, .006)) / (len(fs) * 3); s = lp(s, .05)
    x = np.arange(n) / SR; return s * np.minimum(1, x / .05) * np.minimum(1, (n / SR - x) / .05)
def impact(g=1.):
    n = int(1.4 * SR); x = np.arange(n) / SR; w = rng.standard_normal(n)
    return (np.sin(2 * np.pi * np.cumsum(38 + 170 * np.exp(-x * 16)) / SR) * np.exp(-x * 3.5) * 1.2 + lp(w, .3) * np.exp(-x * 8) * .8) * g
def pluck(f, ln=.35):
    n = int(ln * SR); x = np.arange(n) / SR
    s = (np.sin(2 * np.pi * f * x) + .5 * np.sin(2 * np.pi * 2 * f * x) + .25 * np.sign(np.sin(2 * np.pi * f * x)))
    return s * env(n, .002, .09)
def bell(f, ln=1.2):
    n = int(ln * SR); x = np.arange(n) / SR
    return sum(np.sin(2 * np.pi * f * m * x) * a * np.exp(-x * (2 + m)) for m, a in ((1, 1), (2.76, .5), (5.4, .25), (8.9, .12)))
def riser(ln):
    n = int(ln * SR); w = rng.standard_normal(n); x = np.arange(n) / SR
    y = lfilter([.08], [1, -.92], w) * 0  # yer tutucu
    cs = .01 + .6 * (x / ln) ** 2; a = 0.; y = np.zeros(n)
    for i in range(n): a += cs[i] * (w[i] - a); y[i] = a
    tone = np.sin(2 * np.pi * np.cumsum(180 + 1500 * (x / ln) ** 2) / SR) * .25
    return (y * 1.4 + tone) * (x / ln) ** 2

def whoosh(ln=.35):
    n = int(ln * SR); w = rng.standard_normal(n); x = np.arange(n) / SR
    return lp(w, .15) * np.sin(np.pi * x / ln) ** 2 * 1.5
CH = [[220, 261.6, 329.6], [174.6, 220, 261.6], [261.6, 329.6, 392], [196, 246.9, 293.7]]
BASS = [55, 43.65, 65.41, 49]
def music(a, b):
    bar = int(a // 2)
    while bar * 2 < b - .01:
        at = max(a, bar * 2); e = min(b, bar * 2 + 2); c = bar % 4; n = int((e - at) * SR)
        if n > 100:
            add(pad(CH[c], n), at, .22, -.2); add(pad([f * 2 for f in CH[c]], n), at, .08, .25)
            q = at
            while q < e - .01:
                m = int(.25 * SR); x = np.arange(m) / SR
                add(lp(saw(BASS[c] * 2, m), .1) * np.minimum(1, x / .01) * np.exp(-x / .15), q, .5); q += .25
        bar += 1
def drums(a, b, half=False, build=False):
    k = 0
    while a + k * B < b - .01:
        at = a + k * B
        if not half or k % 2 == 0: add(kick(), at, .9)
        if build: add(kick(), at + B / 2, .6)
        if (k % 2 == 1) and not half: add(clap(), at, .5)
        if half and k % 4 == 2: add(clap(), at, .55)
        add(hat(), at + B / 2, .2, .35); add(hat(), at + B * .75, .09, -.4)
        k += 1


def pop():
    n = int(.12 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * np.cumsum(500 + 900 * np.exp(-x * 40)) / SR) * env(n, .001, .04)
CH = [[220, 261.6, 329.6, 392], [174.6, 220, 261.6, 329.6], [196, 246.9, 293.7, 349.2], [164.8, 207.7, 246.9, 293.7]]
def lofi(a, b, beat=False):
    bar = int(a // 3)
    while bar * 3 < b - .01:
        at = max(a, bar * 3); e = min(b, bar * 3 + 3); c = bar % 4; n = int((e - at) * SR)
        if n > 100: add(pad(CH[c], n), at, .2, -.2); add(pad([f / 2 for f in CH[c][:2]], n), at, .14, .2)
        bar += 1
    if beat:
        k = int(np.ceil(a / B))
        while k * B < b - .01:
            at = k * B
            if k % 4 in (0, 2) or k % 8 == 7: add(kick(), at, .5)
            if k % 4 in (1, 3): add(clap(), at, .22)
            add(hat(), at + B / 2, .1, .3); k += 1
lofi(0, T); lofi(3.3, 20.4, True)
def meow():
    n = int(1.1 * SR); x = np.arange(n) / SR; f = 520 + 380 * np.sin(np.pi * np.clip(x / 1.0, 0, 1)) ** 1.5 + 18 * np.sin(2 * np.pi * 7 * x)
    ph = 2 * np.pi * np.cumsum(f) / SR; s = np.sin(ph) + .5 * np.sin(2 * ph) + .3 * np.sin(3 * ph)
    return lp(s, .35) * np.minimum(1, x / .05) * np.minimum(1, (1.1 - x) / .25)
def click():
    n = int(.05 * SR); w = rng.standard_normal(n); return (w - lp(w, .5)) * env(n, .0003, .006) * 1.5
for m in K:
    t, k = m['t'], m['k']
    if k == 'tik': add(click(), t, .8); add(bell(880, .8), t + .05, .1)
    elif k == 'ding': i = m['i']; f = 659.3 * 2 ** ([0, 3, 5, 7, 10, 12, 7, 5, 3, 0, 12][i % 11] / 12); add(bell(f, 1.2), t, .22, .5 * np.sin(i * 2)); add(bell(f * 1.5, 1.), t + .08, .12)
    elif k == 'off': add(click(), t, .6)
    elif k == 'meow': add(meow(), t, .55)
    elif k == 'medal': add(impact(.6), t, .5); [add(bell(f, 2.4), t + j * .07, .22) for j, f in enumerate((523.3, 659.3, 784, 1046.5))]
    elif k == 'flip': [add(click(), t + j * .07, .5) for j in range(4)]; add(bell(1760, .4), t + .3, .12)
    elif k in ('zoom', 'zoomin'): add(whoosh(.6), t, .35)
mx = np.stack([L, R], 1); mx /= np.max(np.abs(mx)) / .89
with wave.open(sys.argv[2], 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((mx * 32767).astype('<i2').tobytes())
print('ok', T)
