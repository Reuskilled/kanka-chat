#!/usr/bin/env python3
# "VPN'e gerek yok" döngülü Shorts müziği (12 sn, 120 BPM, 6 ölçü). Döngü: taşan sesler başa sarılır, son yükseliş
# baştaki VPN anahtarı vuruşuna (0,5 sn) bağlanır. Fonksiyonlar mixdortyuz2.py'den; yazma/tıklama sesleri burada.
# Kullanım: node r.js v vpn && python3 mixvpn.py out/vpn-marks.json out/vpn.wav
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
B = .5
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

def click(f=2400, ln=.03, g=1.):
    n = int(ln * SR); x = np.arange(n) / SR; w = rng.standard_normal(n)
    return ((w - lp(w, .5)) * env(n, .0003, .006) * .8 + np.sin(2 * np.pi * f * x) * env(n, .0005, .01)) * g
def key():
    n = int(.04 * SR); w = rng.standard_normal(n); b = w - lp(w, .35)
    return (b * env(n, .0003, .008) + np.sin(2 * np.pi * rng.uniform(900, 1400) * np.arange(n) / SR) * env(n, .0005, .006) * .4)
SC = [0, 3, 5, 7, 10, 12, 15]
music(0, T)
drums(.5, 2.0, half=True)
k = 0
while 2.0 + k * B < 3.5 - .01: add(hat(), 2.0 + k * B + B / 2, .18, .3); k += 1
drums(3.5, 8.5); drums(9.0, 10.5); drums(10.5, T, half=True, build=True)
for m in K:
    t, k = m['t'], m['k']
    if k == 'tap': add(click(2600, .03), t, .55); add(click(900, .05), t + .01, .35)
    elif k == 'hook': add(impact(1.1), t, 1.); add(kick(), t, 1.); add(clap(), t, .35)
    elif k == 'cut': add(whoosh(.32), t - .12, .45)
    elif k == 'type': add(key(), t, .32 + .08 * np.sin(m['i'] * 1.7), .3 * np.sin(m['i']))
    elif k == 'enter': add(click(1800, .05), t, .7); add(kick(), t, .5)
    elif k == 'pop': add(pop(), t, .42, [-.4, .4, -.2, .2][m['i']]); add(pluck(330 * 2 ** (SC[m['i']] / 12), .2), t, .25)
    elif k == 'word': add(kick(), t, .6); add(clap(), t, .3); add(pluck(440 * 2 ** (SC[m['i'] + 2] / 12), .25), t, .22)
    elif k == 'feat': add(whoosh(.24), t - .1, .4); add(kick(), t, .55); add(impact(.4), t, .35)
    elif k == 'stamp': add(impact(.9), t, .95); add(kick(), t, .8); add(clap(), t, .5)
    elif k == 'hit': add(impact(.6), t, .6); [add(bell(f, 1.6), t + j * .05, .18) for j, f in enumerate((523.3, 659.3, 784, 1046.5))]
    elif k == 'ping': add(bell(1318.5, 1.0), t, .16)
    elif k == 'rise': add(riser(T - t), t, .42)
mx = np.stack([L, R], 1); mx /= np.max(np.abs(mx)) / .89
with wave.open(sys.argv[2], 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((mx * 32767).astype('<i2').tobytes())
print('ok', T)
