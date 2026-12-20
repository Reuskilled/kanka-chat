#!/usr/bin/env node
// E-postayla gelen şifreli Kanka yedeğini açar: node scripts/yedek-ac.js kanka-data-2026-12-20.json.gz.enc
// Parçalı geldiyse önce birleştir (Windows: copy /b a.parca1+a.parca2 a.enc · Mac/Linux: cat a.parca* > a.enc).
// Çıktı: aynı adın .enc'siz hâli (data-....json.gz). Yönetim › Yedekler'de belirlediğin yedek şifresini sorar.
const fs = require('fs'), crypto = require('crypto'), readline = require('readline');
const f = process.argv[2];
if (!f || !fs.existsSync(f)) { console.error('Kullanım: node scripts/yedek-ac.js <dosya.enc>'); process.exit(1); }
const b = fs.readFileSync(f);
if (b.subarray(0, 9).toString() !== 'KANKAYDK1') { console.error('Bu bir şifreli Kanka yedeği değil'); process.exit(1); }
const salt = b.subarray(9, 25), iv = b.subarray(25, 37), tag = b.subarray(b.length - 16), govde = b.subarray(37, b.length - 16);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question('Yedek şifresi: ', sifre => {
  rl.close();
  try {
    const key = crypto.scryptSync(sifre, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag);
    const hedef = /\.enc$/.test(f) ? f.replace(/\.enc$/, '') : f + '.acik.gz';
    fs.writeFileSync(hedef, Buffer.concat([d.update(govde), d.final()]));
    console.log('Açıldı:', hedef);
  } catch { console.error('Şifre yanlış ya da dosya bozuk'); process.exit(1); }
});
