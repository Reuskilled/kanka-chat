#!/usr/bin/env python3
# "Kanka Şehri" Bölüm 1 müziği: 8-bit (kare/üçgen dalga + gürültü davul), piksel sanata uygun. Hepsi burada sentezlenir.
# Gri ada: yağmur + yavaş La minör arpej · köprü: bas girer · yalnız: seyrek notalar · sayaç: hızlanan arpej + "+1" jetonları
# · tam sayı: Do majör tam şarkı · son: yükselen kapanış arpeji.  Kullanım: python3 mixsehir1.py out/sehir1-marks.json out/sehir1.wav
import numpy as np, json, wave, sys
SR = 44100
M = json.load(open(sys.argv[1])); T = M['TOT']; N = int(round(T * SR))
ts = [m['t'] for m in M['M']]
V = dict(bak=ts[1], yuru=ts[2], bayrak=ts[3], yalniz=ts[4], sayac=ts[5], gercek=ts[6], akin=ts[7], tam=ts[8], hedef=ts[9], sen=ts[10], url=ts[11])
L = np.zeros(N); R = np.zeros(N); rng = np.random.default_rng(7)
def add(sig, at, g=1.0, pan=0.0):
    i = int(round(at * SR))
    if i >= N or i < 0: return
    s = sig[:N - i] * g; L[i:i + len(s)] += s * (1 - max(pan, 0)); R[i:i + len(s)] += s * (1 + min(pan, 0))
f = lambda m: 440 * 2 ** ((m - 69) / 12)
def env(n, a=.004, d=None, rel=.02):
    t = np.arange(n) / SR; e = np.minimum(1, t / a)
    if d: e = e * np.exp(-t / d)
    r = int(rel * SR); e[-r:] *= np.linspace(1, 0, r); return e
def sq(m, dur, duty=.5, d=None):
    n = int(dur * SR); t = np.arange(n) / SR; ph = (t * f(m)) % 1; return np.where(ph < duty, 1., -1.) * env(n, d=d)
def tri(m, dur, d=None):
    n = int(dur * SR); t = np.arange(n) / SR; ph = (t * f(m)) % 1; return (4 * np.abs(ph - .5) - 1) * env(n, d=d)
def noise(dur, d=.05, step=1):
    n = int(dur * SR); w = np.repeat(rng.choice([-1., 1.], n // step + 1), step)[:n]; return w * env(n, a=.001, d=d)
def kick():
    n = int(.12 * SR); t = np.arange(n) / SR; fr = 160 * np.exp(-t * 30) + 45; ph = np.cumsum(fr) / SR; return np.where(ph % 1 < .5, 1., -1.) * env(n, a=.001, d=.05)
snare = lambda: noise(.14, .05, 2) * .8
hat = lambda: noise(.04, .012, 1) * .5
def coin():
    return np.concatenate([sq(83, .06, .25), sq(88, .22, .25, d=.08)])
def sweep(dur, up=True):
    n = int(dur * SR); t = np.arange(n) / SR; fr = (200 + 1800 * (t / dur)) if up else (1600 - 1400 * (t / dur)); ph = np.cumsum(fr) / SR
    return np.where(ph % 1 < .5, 1., -1.) * env(n, a=.002) * (t / dur if up else 1 - t / dur) * .5
BEAT = .5; E = BEAT / 2; S = BEAT / 4
T0 = ts[0]  # hook + geri sarmadan sonra hikâyenin başladığı an
# --- yağmur (T0 → yürüyüş)
n = int((V['yuru'] - T0) * SR); w = rng.standard_normal(n); y = np.zeros(n); a = .18
for i in range(1, n): y[i] = y[i - 1] + a * (w[i] - y[i - 1])
add((w * .3 - y) * np.minimum(1, np.linspace(V['yuru'] - T0, 0, n) / 1.2) * np.minimum(1, np.arange(n) / (SR * .15)) * .22, T0)
# --- A: La minör arpej (Am F C E), üçgen, yavaş
CH_A = [[57, 60, 64], [53, 57, 60], [48, 55, 60], [52, 56, 59]]
t = T0; k = 0
while t < V['yalniz']:
    ch = CH_A[(k // 8) % 4]; add(tri(ch[k % 3] + 12, E * .95, d=.3), t, .32); t += E; k += 1
# köprüde bas + hafif hat
t = V['yuru']; k = 0
while t < V['yalniz']:
    ch = CH_A[(int((t) / (E * 8))) % 4]; add(sq(ch[0] - 12, E * .8, .25, d=.15), t, .16); add(hat(), t + E / 2, .25); t += E; k += 1
# --- B: yalnız (seyrek)
for i, m in enumerate([69, 67, 64, 62, 64]): add(tri(m, .45, d=.35), V['yalniz'] + .1 + i * .45, .3)
# --- sayaç geldi
add(sweep(.35, False), V['sayac'], .35); add(kick(), V['sayac'], .9); add(noise(.5, .2, 3), V['sayac'], .35)
t = V['sayac'] + .5
while t < V['akin']:
    add(tri([45, 45, 52, 45][int((t - V['sayac']) / BEAT) % 4] + 12, E * .8, d=.2), t, .28); add(kick() if int((t - V['sayac']) / E) % 2 == 0 else hat(), t, .6); t += E
add(coin(), V['gercek'], .35)
# --- C: akın: hızlanan, yükselen arpej + jetonlar + yükselen süpürme
dur = V['tam'] - V['akin']; t = V['akin']; k = 0
CH_C = [[57, 60, 64], [53, 57, 60], [55, 59, 62], [52, 56, 59]]
while t < V['tam']:
    u = (t - V['akin']) / dur; ch = CH_C[int(u * 4) % 4]; add(sq(ch[k % 3] + 12 + int(u * 7), S * .9, .25, d=.08), t, .2, .3 * ((k % 2) * 2 - 1))
    if k % 4 == 0: add(kick(), t, .7)
    if k % 2 == 0: add(sq(ch[0] - 12, S * 1.6, .5, d=.1), t, .15)
    t += S * (1.0 - .35 * u); k += 1
q = V['akin'] + .2; i = 0
while q < V['tam'] - .1:
    u = (q - V['akin']) / dur; add(coin(), q, .14, (i % 3 - 1) * .4); q += .55 - .38 * u; i += 1
add(sweep(dur), V['akin'], .2); add(noise(dur, None, 1) * np.linspace(0, .25, int(dur * SR) + 1)[:int(dur * SR)], V['akin'], .5)
# --- D: Do majör şarkı (C G Am F), kare melodi + bas + davul
MEL = [[76, 79, 84, 79, 76, 79, 81, 79], [74, 79, 83, 79, 74, 71, 74, 79], [72, 76, 81, 76, 84, 83, 81, 76], [77, 81, 84, 81, 79, 77, 76, 74]]
BAS = [48, 43, 45, 41]
def song(t, t1, g=1.0):
  k = 0
  while t < t1:
    bar = (k // 8) % 4; add(sq(MEL[bar][k % 8], E * .9, .5 if bar % 2 == 0 else .25, d=.25), t, .2 * g)
    add(sq(BAS[bar] - (12 if k % 2 else 0), E * .85, .5, d=.2), t, .2 * g)
    if k % 2 == 0: add(tri(MEL[bar][k % 8] - 12, BEAT * .9, d=.4), t, .2 * g)
    add([kick, hat, snare, hat][k % 4](), t, [.8, .35, .55, .35][k % 4] * g)
    t += E; k += 1
song(V['tam'], V['url'])
# --- hook: 0'da şarkı başlar, geri sarmada teyp durması + aşağı süpürme
HK = ts[13]
add(kick(), 0, 1); add(noise(.4, .15, 4), 0, .3); song(0, HK - .05)
n = int((T0 - HK) * SR); tt = np.arange(n) / SR; fr = 523 * (1 - tt / (T0 - HK)) ** 2 + 40; ph = np.cumsum(fr) / SR
add(np.where(ph % 1 < .5, 1., -1.) * (1 - tt / (T0 - HK)) * .5 + noise(T0 - HK, None, 3)[:n] * .15, HK, .5)
fr2 = 1046 * (1 - tt / (T0 - HK)) + 60; add(np.where((np.cumsum(fr2) / SR) % 1 < .25, 1., -1.) * .25 * (1 - tt / (T0 - HK)), HK, .4)
add(sweep(.3, False), V['hedef'] - .1, .25); add(coin(), V['sen'], .35)
# vuruşlar: bayrak ve tam sayı
for at in (V['bayrak'], V['tam']): add(kick(), at, 1); add(noise(.6, .18, 4), at, .45); add(sq(60, .5, .5, d=.2) + sq(67, .5, .5, d=.2), at, .18)
add(sweep(.3), V['bak'] - .1, .2)
# yürüyüş adımları
q = V['yuru']
while q < V['bayrak'] - .3: add(noise(.03, .008, 6), q, .3); q += .22
# --- E: kapanış arpeji + akor
for i, m in enumerate([60, 64, 67, 72, 76, 79, 84]): add(sq(m, .5, .25, d=.3), V['url'] + i * .07, .2)
add(tri(48, 3.2, d=1.5) + tri(60, 3.2, d=1.5) * .6, V['url'], .4); add(kick(), V['url'], 1); add(noise(1, .3, 4), V['url'], .3)
# sonlandırma
fade = np.ones(N); fl = int(1.0 * SR); fade[-fl:] = np.linspace(1, 0, fl); L *= fade; R *= fade
m = max(np.abs(L).max(), np.abs(R).max()); L /= m / .9; R /= m / .9
out = (np.stack([L, R], 1) * 32767).astype(np.int16)
with wave.open(sys.argv[2], 'wb') as fo: fo.setnchannels(2); fo.setsampwidth(2); fo.setframerate(SR); fo.writeframes(out.tobytes())
print('yazıldı', sys.argv[2], T, 'sn')
