#!/usr/bin/env python3
# Yorumlarla Kanka #4 (oyun sesi kısılıyor) müziği: 128 BPM, mixyk3.py'den türedi.
# Hikâye seste de: kancada "ses gider" (müzik boğuklaşıp kısılır, Windows'un kısması gibi), "Kısmayı kapat"a basınca (GO) müzik tam sesiyle geri gelir.
import numpy as np, json, wave, sys
from scipy.signal import lfilter, butter, sosfilt
SR = 44100
M = json.load(open(sys.argv[1])); T = M['TOT']; N = int(T * SR); K = M['M']
ML = np.zeros(N); MR = np.zeros(N); L = np.zeros(N); R = np.zeros(N); rng = np.random.default_rng(41)
def put(bl, br, sig, at, g, pan):
    i = int(at * SR)
    if i >= N: return
    if i < 0: sig = sig[-i:]; i = 0
    j = min(N, i + len(sig)); s = sig[:j - i] * g
    bl[i:j] += s * np.sqrt(.5 * (1 - pan)); br[i:j] += s * np.sqrt(.5 * (1 + pan))
def addm(sig, at, g=1.0, pan=0.0): put(ML, MR, sig, at, g, pan)   # müzik (boğuklaşan)
def add(sig, at, g=1.0, pan=0.0): put(L, R, sig, at, g, pan)      # efektler (hep net)
def env(n, a=.005, d=.2): x = np.arange(n) / SR; return np.minimum(1, x / a) * np.exp(-x / d)
def lp(x, c): return lfilter([c], [1, c - 1], x)
B = 60 / 128; bt = lambda n: n * B
DUCK = K['duck'][0]; GO = K['go'][0]; CTA = K.get('cta', [bt(32)])[0]; G2 = K.get('g2', [bt(10)])[0]; RIS = K.get('riser', [bt(19)])[0]  # yk4s: esnetilmiş zamanlar
def kick(g=1):
    n = int(.34 * SR); x = np.arange(n) / SR; f = 45 + 120 * np.exp(-x * 26)
    return np.tanh(2.2 * np.sin(2 * np.pi * np.cumsum(f) / SR) * env(n, .001, .18)) * g + rng.standard_normal(n) * env(n, .0004, .004) * .3
def clap():
    n = int(.25 * SR); w = rng.standard_normal(n); e = np.zeros(n)
    for o in (0, .01, .021): k = int(o * SR); e[k:] += env(n - k, .0005, .012)
    e += env(n, .002, .1) * .5; return (w - lp(w, .25)) * e
def hat(op=False):
    n = int((.2 if op else .05) * SR); w = rng.standard_normal(n); return (w - lp(w, .6)) * env(n, .0005, .07 if op else .012)
def saw(f, n, d=0.): x = np.arange(n) / SR; return 2 * ((f * (1 + d) * x) % 1) - 1
def pad(fs, n):
    s = sum(saw(f, n, d) for f in fs for d in (-.005, 0, .005)) / (len(fs) * 3); s = lp(s, .05)
    x = np.arange(n) / SR; return s * np.minimum(1, x / .2) * np.minimum(1, (n / SR - x) / .2)
def boom(ln=2.4):
    n = int(ln * SR); x = np.arange(n) / SR
    return np.sin(2 * np.pi * np.cumsum(28 + 100 * np.exp(-x * 5)) / SR) * np.exp(-x * 1.5) + rng.standard_normal(n) * np.exp(-x * 10) * .6
def impact():
    n = int(1.2 * SR); x = np.arange(n) / SR; w = rng.standard_normal(n)
    return np.sin(2 * np.pi * np.cumsum(40 + 160 * np.exp(-x * 18)) / SR) * np.exp(-x * 4) * 1.2 + lp(w, .3) * np.exp(-x * 9) * .9
def glitch(ln=.35):
    n = int(ln * SR); out = np.zeros(n); k = 0
    while k < n:
        m = int(rng.uniform(.012, .04) * SR); f = rng.choice([180, 360, 720, 1440, 95])
        x = np.arange(min(m, n - k)) / SR; out[k:k + len(x)] = np.sign(np.sin(2 * np.pi * f * x)) * rng.uniform(.3, 1); k += m
    return out * np.linspace(1, .2, n)
def riser(ln):
    n = int(ln * SR); w = rng.standard_normal(n); x = np.arange(n) / SR; y = np.zeros(n); a = 0.
    cs = .004 + .5 * (x / ln) ** 2
    for i in range(n): a += cs[i] * (w[i] - a); y[i] = a
    tone = np.sin(2 * np.pi * np.cumsum(200 + 1400 * (x / ln) ** 2) / SR) * .25
    return (y * 1.6 + tone) * (x / ln) ** 2
def sesgitti():  # "teyp yavaşlaması": inen ton + filtreli gürültü
    n = int(.7 * SR); x = np.arange(n) / SR; f = 700 * np.exp(-x * 4.5) + 60
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-x * 2.6) * .8 + lp(rng.standard_normal(n), .08) * np.exp(-x * 5) * .7
CH = [[220.0, 261.6, 329.6], [174.6, 220.0, 261.6], [261.6, 329.6, 392.0], [196.0, 246.9, 293.7]]
BASS = [55.0, 43.65, 65.41, 49.0]
def groove(a, b, arp=True, hard=False, kg=.95):
    k = 0
    while a + k * B < b - .01:
        at = a + k * B; q = k % 4
        addm(kick(), at, kg)
        if q in (1, 3): addm(clap(), at, .55)
        addm(hat(), at + B / 2, .22, .35); addm(hat(), at + B * .75, .1, -.4)
        if hard: addm(hat(True), at + B / 2, .12, -.3)
        k += 1
    i = 0
    while a + i * bt(4) < b - .01:
        at = a + i * bt(4); n = int(min(bt(4), b - at) * SR); c = int(round(at / bt(4))) % 4
        addm(pad(CH[c], n), at, .26, -.2); addm(pad([f * 2 for f in CH[c]], n), at, .1, .25)
        for q in range(8):
            a2 = at + q * B / 2
            if a2 >= b - .02: break
            m = int(B / 2 * SR); x = np.arange(m) / SR
            addm(lp(saw(BASS[c] * 2, m), .09) * np.minimum(1, x / .03) * np.exp(-x / .2), a2, .55)
        if arp:
            nts = CH[c] + [CH[c][0] * 2]
            for q in range(16):
                a2 = at + q * B / 4
                if a2 >= b - .02: break
                f = nts[q % 4] * 2; m = int(.12 * SR); x = np.arange(m) / SR
                addm((np.sign(np.sin(2 * np.pi * f * x)) * .4 + np.sin(2 * np.pi * f * x)) * env(m, .002, .05), a2, .07, .5 if q % 2 else -.5)
        i += 1
# kanca: tam enerjiyle başlar (oyun sesi gibi), DUCK'ta boğuklaşır
groove(0, G2, arp=True, kg=1.0)
for a in K['slam']: add(impact(), a, .55, rng.uniform(-.2, .2))
for a in K.get('glitch', []): add(glitch(), a, .2, rng.uniform(-.3, .3))
add(boom(), 0, .6); add(sesgitti(), DUCK, .55)
groove(G2, GO, arp=False)
add(riser(GO - RIS - .02), RIS, .55)
# GO: kısma kapandı, müzik tam sesiyle döner
add(boom(3), GO, 1.0); add(impact(), GO, .7)
n = int(2.5 * SR); w = rng.standard_normal(n); add((w - lp(w, .5)) * np.exp(-np.arange(n) / SR * 1.8), GO, .3)
groove(GO, CTA - B, hard=True)
add(boom(), CTA, .8)
nn = int((T - CTA) * SR); addm(pad([220.0, 261.6, 329.6, 440.0], nn) * np.exp(-np.arange(nn) / SR / 4), CTA, .45)
for k in range(int((T - CTA - 1) / B)):
    at = CTA + bt(2) + k * B
    if at < T - .6: addm(kick(), at, .55); addm(hat(), at + B / 2, .14, .3)
# boğukluk: DUCK→GO arası müzik alçak geçiren süzgeçten geçer ve ~-8 dB kısılır (yumuşak geçişlerle)
sos = butter(4, 520, 'low', fs=SR, output='sos')
mL, mR = sosfilt(sos, ML), sosfilt(sos, MR)
x = np.arange(N) / SR
m = np.clip((x - DUCK) / .25, 0, 1) * np.clip((GO - x) / .04, 0, 1)
ML = ML * (1 - m) + mL * m * .55; MR = MR * (1 - m) + mR * m * .55
L += ML; R += MR
def whoosh():
    n = int(.45 * SR); w = rng.standard_normal(n); x = np.arange(n) / SR; y = lp(w, .12)
    return y * np.sin(np.pi * x / .45) ** 2 * 2.2
def pop():
    n = int(.12 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * (500 + 2400 * np.exp(-x * 40)) * x) * env(n, .001, .04)
def key():
    n = int(.035 * SR); w = rng.standard_normal(n); return (w - lp(w, .3)) * env(n, .0005, .007)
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
