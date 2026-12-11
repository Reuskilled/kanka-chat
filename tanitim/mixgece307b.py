#!/usr/bin/env python3
# "03:07. Yine." #2 müziği: 100 BPM, A minör (Am F C G). Her oda kendi ritmini ekler; sesler gece307b.html MARKS'tan, görüntüyle aynı anda.
# Döngü: taşan sesler başa sarılır. 20.4'te "SESSİZ OLUN!!" ile her şey kesilir, karanlıkta cırcır böcekleri, saat tiki geri gelir.
import numpy as np, json, wave, sys
from scipy.signal import lfilter
SR = 44100
M = json.load(open(sys.argv[1])); T = M['TOT']; N = int(round(T * SR)); K = M['M']
MUS = np.zeros((2, N)); FX = np.zeros((2, N)); rng = np.random.default_rng(3); BUF = [MUS]
def add(sig, at, g=1.0, pan=0.0):
    i = int(round(at * SR)); s = sig * g; idx = (np.arange(len(s)) + i) % N; B = BUF[0]
    np.add.at(B[0], idx, s * np.sqrt(.5 * (1 - pan))); np.add.at(B[1], idx, s * np.sqrt(.5 * (1 + pan)))
def env(n, a=.005, d=.2): x = np.arange(n) / SR; return np.minimum(1, x / a) * np.exp(-x / d)
def lp(x, c): return lfilter([c], [1, c - 1], x)
def hp(x, c): return x - lp(x, c)
def tn(f, n): return np.arange(n) / SR, 2 * np.pi * np.cumsum(np.broadcast_to(f, (n,)) if np.ndim(f) == 0 else f) / SR
CH = [[220, 261.6, 329.6], [174.6, 220, 261.6], [261.6, 329.6, 392], [196, 246.9, 293.7]]
ROOT = [55, 43.65, 65.41, 49]
def tick():
    n = int(.04 * SR); w = rng.standard_normal(n); return hp(w, .7) * env(n, .0003, .006) * .9 + np.sin(2 * np.pi * 3200 * np.arange(n) / SR) * env(n, .0005, .01) * .5
def kick():
    n = int(.4 * SR); x = np.arange(n) / SR; f = 48 + 120 * np.exp(-x * 30)
    return np.tanh(2.2 * np.sin(2 * np.pi * np.cumsum(f) / SR) * env(n, .001, .2))
def snare():
    n = int(.22 * SR); w = rng.standard_normal(n); x = np.arange(n) / SR
    return hp(w, .35) * env(n, .001, .06) + np.sin(2 * np.pi * 190 * x) * env(n, .001, .05) * .6
def bark():
    n = int(.22 * SR); x = np.arange(n) / SR; f = 620 * np.exp(-x * 4) + 280
    ph = 2 * np.pi * np.cumsum(f) / SR; s = np.sign(np.sin(ph)) * .4 + np.sin(ph) + .5 * np.sin(2 * ph)
    s = s + hp(rng.standard_normal(n), .4) * .4; return lp(s, .3) * env(n, .004, .07) * 1.3
def typ():
    n = int(.03 * SR); w = rng.standard_normal(n); return hp(w, .5) * env(n, .0003, .005)
def bass(f):
    n = int(.42 * SR); x = np.arange(n) / SR; s = 2 * ((f * x) % 1) - 1; s = lp(s, .06) + .6 * np.sin(2 * np.pi * f * x)
    return s * np.minimum(1, x / .005) * np.exp(-x / .25)
def bell(f, ln=1.0):
    n = int(ln * SR); x = np.arange(n) / SR
    return sum(np.sin(2 * np.pi * f * m * x) * a * np.exp(-x * (3 + m)) for m, a in ((1, 1), (2.76, .45), (5.4, .2)))
def cowbell():
    n = int(.25 * SR); x = np.arange(n) / SR; s = np.sign(np.sin(2 * np.pi * 540 * x)) + np.sign(np.sin(2 * np.pi * 800 * x))
    return lp(hp(s, .1), .4) * env(n, .001, .06) * .5
def rattle():
    n = int(.12 * SR); w = rng.standard_normal(n); x = np.arange(n) / SR; g = (np.sin(2 * np.pi * 45 * x) > 0) * .6 + .4
    return hp(w, .6) * g * env(n, .003, .05)
def saw(f, n): x = np.arange(n) / SR; return 2 * ((f * x) % 1) - 1
def pad(fs, n):
    s = sum(saw(f * (1 + d), n) for f in fs for d in (-.005, 0, .005)) / (len(fs) * 3); s = lp(s, .04)
    x = np.arange(n) / SR; return s * np.minimum(1, x / .08) * np.minimum(1, (n / SR - x) / .08)
def washer(fs):
    n = int(2.4 * SR); x = np.arange(n) / SR; w = lp(rng.standard_normal(n), .02) * (1 + .5 * np.sin(2 * np.pi * 1.666 * x))
    return pad([f * 2 for f in fs], n) * .8 + w * .3
def snore():
    n = int(.9 * SR); x = np.arange(n) / SR; f = 70 + 15 * np.sin(np.pi * x / .9)
    s = np.sin(2 * np.pi * np.cumsum(f) / SR) * (1 + .8 * np.sin(2 * np.pi * 28 * x)); s += lp(rng.standard_normal(n), .05) * 2
    return lp(s, .15) * np.sin(np.pi * np.clip(x / .9, 0, 1)) * .9
def meow(ln=.55, up=380):
    n = int(ln * SR); x = np.arange(n) / SR; f = 560 + up * np.sin(np.pi * np.clip(x / ln, 0, 1)) ** 1.4 + 20 * np.sin(2 * np.pi * 7 * x)
    ph = 2 * np.pi * np.cumsum(f) / SR; s = np.sin(ph) + .5 * np.sin(2 * ph) + .3 * np.sin(3 * ph)
    return lp(s, .35) * np.minimum(1, x / .03) * np.minimum(1, (ln - x) / (ln * .3))
def buzz():
    n = int(.3 * SR); x = np.arange(n) / SR; s = np.sign(np.sin(2 * np.pi * 150 * x)) * (np.sin(2 * np.pi * 28 * x) > -.2)
    return lp(s, .2) * env(n, .003, .2) * .6
def whoosh(ln=.5):
    n = int(ln * SR); w = rng.standard_normal(n); x = np.arange(n) / SR; return lp(w, .12) * np.sin(np.pi * x / ln) ** 2 * 1.4
def shout():
    n = int(.9 * SR); x = np.arange(n) / SR; f = 220 + 60 * np.sin(np.pi * x / .9)
    ph = 2 * np.pi * np.cumsum(f) / SR; s = sum(np.sin(k * ph) / k for k in range(1, 9)) + hp(rng.standard_normal(n), .3) * .8
    s = lp(s, .4) * np.minimum(1, x / .02) * np.minimum(1, (.9 - x) / .2)
    m = int(1.2 * SR); y = np.arange(m) / SR; imp = np.sin(2 * np.pi * np.cumsum(40 + 150 * np.exp(-y * 14)) / SR) * np.exp(-y * 4)
    out = np.zeros(m); out[:n] += s * .9; return out + imp
def cricket():
    n = int(.35 * SR); x = np.arange(n) / SR; return np.sin(2 * np.pi * 4300 * x) * (np.sin(2 * np.pi * 45 * x) > .3) * np.sin(np.pi * x / .35) * .15
STOP = next(m['t'] for m in K if m['k'] == 'quiet'); PHONE = next(m['t'] for m in K if m['k'] == 'phone')
# yapıştırıcı: telefon açılınca alçak pad, doruğa kadar
bar = int(PHONE // 2.4)
while bar * 2.4 < STOP - .01:
    at = max(PHONE, bar * 2.4); e = min(STOP, bar * 2.4 + 2.4); add(pad(CH[bar % 4], int((e - at) * SR)), at, .12 * min(1, (at - PHONE) / 6 + .3)); bar += 1
MEL = [0, 3, 7, 10, 7, 3, 12, 7]
for m in K:
    t, k = m['t'], m['k']; BUF[0] = FX if (k in ('quiet', 'flip') or t >= STOP) else MUS; b = m.get('bar', int(t // 2.4)) % 4; st = m.get('st', 0)
    if k == 'tick': add(tick(), t, .9 if (t < PHONE or t >= STOP) else .35 if t < 7 else .22, .3); add(bell(2637, .12), t, .05 if (t < PHONE or t >= STOP) else 0)
    elif k == 'kick': add(kick(), t, .95)
    elif k == 'snare': add(snare(), t, .55, -.1)
    elif k == 'hav': add(bark(), t, .5, .25)
    elif k == 'type': add(typ(), t, .28, -.35)
    elif k == 'bass': add(bass(ROOT[b] * 2), t, .5)
    elif k == 'ding': add(bell(CH[b][0] * 2 * 2 ** (MEL[(st + m.get('bar', 0)) % 8] / 12 / 2), .8), t, .2, -.3)
    elif k == 'ting': add(cowbell(), t, .35, .4)
    elif k == 'rattle': add(rattle(), t, .35, -.45)
    elif k == 'washer': add(washer(CH[b]), t, .3)
    elif k == 'snore': add(snore(), t, .5)
    elif k == 'meow': add(meow(), t, .45, -.2)
    elif k == 'bigmeow': add(meow(1.1, 520), t, .6)
    elif k == 'poke': add(buzz(), t + .35, .35); add(bell(1318.5, .4), t, .12)
    elif k == 'phone': add(bell(880, .6), t, .2)
    elif k == 'medal': [add(bell(f, 1.8), t + j * .06, .15) for j, f in enumerate((659.3, 784, 987.8))]
    elif k == 'zoom': add(whoosh(.8), t, .3)
    elif k == 'quiet': add(shout(), t, 1.0)
    elif k == 'flip': [add(tick(), t + j * .06, .4) for j in range(4)]
# sessizlikte cırcır böcekleri; kancada ve dönüşte alçak oda uğultusu (gece sessizliği boş kalmasın)
BUF[0] = FX
hum = lambda n: lp(rng.standard_normal(n), .01) * 3 + np.sin(2 * np.pi * 55 * np.arange(n) / SR) * .15
add(hum(int(PHONE * SR)) * np.minimum(1, (PHONE - np.arange(int(PHONE * SR)) / SR) / .3), 0, .35)
add(hum(int((T - 22.8) * SR)), 22.8, .35)
for j, t in enumerate(np.arange(STOP + 1.0, T - .4, .9)): add(cricket(), t, 1, .6 if j % 2 else -.6)
# doruk 20.4'te aniden kesilir: müzik tamponunda STOP'tan sonrası (ve başa sarılan kuyruklar hariç) susar
a = int(STOP * SR); f = int(.02 * SR)
MUS[:, a:a + f] *= np.linspace(1, 0, f); MUS[:, a + f:] = 0
mx = (MUS + FX).T; mx /= np.max(np.abs(mx)) / .9
with wave.open(sys.argv[2], 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes((mx * 32767).astype('<i2').tobytes())
print('ok', T)
