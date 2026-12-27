#!/usr/bin/env python3
# scripts/dil/<dil>.txt (Türkçe|çeviri) → public/dil/<dil>.json. Yeni dil: aynı biçimde bir dosya ekle, index.html DILLER listesine yaz.
import glob, json, os, sys
K = os.path.dirname(os.path.abspath(__file__)); O = os.path.join(K, '..', '..', 'public', 'dil')
for p in glob.glob(K + '/*.txt'):
    d = {}
    for i, l in enumerate(open(p, encoding='utf8'), 1):
        l = l.rstrip('\n')
        if not l or l.startswith('#'): continue
        if l.count('|') != 1: sys.exit(f'{p}:{i} tek | olmalı: {l[:80]}')
        a, b = l.split('|')
        if a in d and d[a] != b: sys.exit(f'{p}:{i} iki farklı çeviri: {a}')
        d[a] = b
    ad = os.path.basename(p)[:-4]; json.dump(d, open(f'{O}/{ad}.json', 'w', encoding='utf8'), ensure_ascii=False, separators=(',', ':')); print(ad, len(d))
