#!/usr/bin/env python3
# "Kanka Şehri" Bölüm 1: SALDIRI müziği. 8-bit (kare/üçgen dalga + gürültü davul), hepsi burada sentezlenir.
# alarm + La minör saldırı ritmi · kalkan açılış arpeji · çatlak: kırılma + gerilim · sesli oda: katılma sesleri hızlanır, yükselir
# · dalga: patlama + Do majör zafer şarkısı · "mı?": kesilir · dev: alçak uğultu + kalp atışı + göz açılma vuruşu · sonda gerilimli kapanış.
# Kullanım: python3 mixsehir1.py out/sehir1-marks.json out/sehir1.wav
import numpy as np, json, wave, sys
SR = 44100
M = json.load(open(sys.argv[1])); T = M['TOT']; N = int(round(T * SR))
V = {m['k']: m['t'] for m in M['M']}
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
def siren(at, dur):
    n = int(dur * SR); tt = np.arange(n) / SR; fr = 700 + 250 * np.sin(2 * np.pi * 1.6 * tt); ph = np.cumsum(fr) / SR
    add(np.where(ph % 1 < .5, 1., -1.) * env(n, a=.01), at, .11)
def saldiri(t0, t1, g=1.0, davul=True):
    BAS = [45, 45, 48, 45, 43, 43, 47, 43]; t = t0; k = 0
    while t < t1:
        add(sq(BAS[(k // 4) % 8] - 12 + (12 if k % 4 == 2 else 0), S * .85, .5, d=.08), t, .2 * g)
        if davul:
            if k % 4 == 0: add(kick(), t, .8 * g)
            if k % 8 == 4: add(snare(), t, .55 * g)
            if k % 2 == 1: add(hat(), t, .25 * g)
        if k % 16 in (0, 3, 6) : add(sq([69, 72, 76][(k // 16) % 3], S * 1.5, .25, d=.1), t, .12 * g)
        t += S; k += 1
MEL = [[76, 79, 84, 79, 76, 79, 81, 79], [74, 79, 83, 79, 74, 71, 74, 79], [72, 76, 81, 76, 84, 83, 81, 76], [77, 81, 84, 81, 79, 77, 76, 74]]
BASM = [48, 43, 45, 41]
def song(t, t1, g=1.0):
    k = 0
    while t < t1:
        bar = (k // 8) % 4; add(sq(MEL[bar][k % 8], E * .9, .5 if bar % 2 == 0 else .25, d=.25), t, .2 * g)
        add(sq(BASM[bar] - (12 if k % 2 else 0), E * .85, .5, d=.2), t, .2 * g)
        if k % 2 == 0: add(tri(MEL[bar][k % 8] - 12, BEAT * .9, d=.4), t, .2 * g)
        add([kick, hat, snare, hat][k % 4](), t, [.8, .35, .55, .35][k % 4] * g)
        t += E; k += 1
# 0: alarm vuruşu + siren + saldırı ritmi
add(kick(), 0, 1); add(noise(.6, .2, 4), 0, .5); add(sq(45, .6, .5, d=.3) + sq(52, .6, .5, d=.3), 0, .2)
siren(0, V['kalkan'] - .1)
saldiri(.05, V['catlak'])
# sprey fısıltıları
q = V['sprey']
while q < V['catlak']: add(noise(.12, .05, 1), q, .12, ((q * 7) % 1) - .5); q += .37
# kalkan açılır
for i, m in enumerate([60, 64, 67, 72, 76, 79]): add(sq(m, .3, .25, d=.15), V['kalkan'] + i * .05, .2)
add(sweep(.5), V['kalkan'] - .2, .25)
# çatlak: kırılma + gerilim (sadece bas + kalp atışı)
for i in range(3): add(noise(.25, .07, 2), V['catlak'] + i * .5, .6); add(sweep(.25, False), V['catlak'] + i * .5, .25)
saldiri(V['catlak'], V['ses'], .7, davul=False)
q = V['catlak']
while q < V['ses']: add(kick(), q, .7); add(kick(), q + .18, .45); q += .8
# sesli oda: katılma sesleri (iki nota yukarı), hızlanır; altta yükselen arpej
q = V['ses'] + .3; i = 0
while q < V['dalga'] - .1:
    u = (q - V['ses']) / (V['dalga'] - V['ses']); add(np.concatenate([sq(79, .05, .25), sq(84, .09, .25, d=.05)]), q, .13, ((i % 5) - 2) * .2); q += .3 - .22 * u; i += 1
t = V['ses']; k = 0; dur = V['dalga'] - V['ses']
while t < V['dalga']:
    u = (t - V['ses']) / dur; ch = [[57, 60, 64], [53, 57, 60], [55, 59, 62], [60, 64, 67]][int(u * 4) % 4]
    add(sq(ch[k % 3] + 12 + int(u * 5), S * .9, .25, d=.08), t, .15); add(kick() if k % 4 == 0 else hat(), t, .5 if k % 4 == 0 else .2); t += S * (1 - .3 * u); k += 1
add(sweep(dur), V['ses'], .2); add(noise(dur, None, 1) * np.linspace(0, .3, int(dur * SR) + 1)[:int(dur * SR)], V['ses'], .4)
# dalga: patlama + zafer
add(kick(), V['dalga'], 1); add(noise(1.0, .3, 6), V['dalga'], .7); add(sq(48, .8, .5, d=.4) + sq(55, .8, .5, d=.4) + sq(60, .8, .5, d=.4), V['dalga'], .16)
for i in range(16): add(noise(.1, .03, 3), V['dalga'] + .12 + i * .07, .25, ((i % 5) - 2) * .25)
song(V['dalga'] + .25, V['sus'])
# "mı?" sonrası sessizlik → dev: alçak uğultu, kalp atışı, göz açılma vuruşu
n = int((T - V['dev']) * SR); tt = np.arange(n) / SR
drone = (np.where((tt * f(33)) % 1 < .5, 1., -1.) * .6 + np.where((tt * f(33.1) * 2) % 1 < .3, 1., -1.) * .3) * np.minimum(1, tt / 1.5) * np.minimum(1, (T - V['dev'] - tt) / 1.0)
add(drone, V['dev'], .12)
q = V['dev'] + .3
while q < V['url']: add(kick(), q, .7); add(kick(), q + .2, .45); q += .9
add(noise(1.2, .4, 8), V['dev'], .3)
gozt = V['dev'] + 1.5; add(kick(), gozt, 1); add(noise(.8, .25, 3), gozt, .6); add(sq(57, 1.2, .5, d=.5) + sq(56, 1.2, .5, d=.5), gozt, .2)
saldiri(V['sayi'], V['url'], .5)
for k in ('sayi', 'yorum'): add(coin(), V[k], .3)
# son: gerilimli kapanış ("devamı gelecek")
for i, m in enumerate([57, 60, 64, 69, 72, 68]): add(sq(m, .45, .25, d=.3), V['url'] + i * .08, .2)
add(kick(), V['url'], 1); add(tri(33, 2.5, d=1.2) + tri(45, 2.5, d=1.2) * .6, V['url'], .45)
fade = np.ones(N); fl = int(1.0 * SR); fade[-fl:] = np.linspace(1, 0, fl); L *= fade; R *= fade
m = max(np.abs(L).max(), np.abs(R).max()); L /= m / .9; R /= m / .9
out = (np.stack([L, R], 1) * 32767).astype(np.int16)
with wave.open(sys.argv[2], 'wb') as fo: fo.setnchannels(2); fo.setsampwidth(2); fo.setframerate(SR); fo.writeframes(out.tobytes())
print('yazıldı', sys.argv[2], T, 'sn')
