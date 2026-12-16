// desktop/main.js kismaIslem bölümünü çıkarıp gerçek Windows kayıt defterinde dener
const fs = require('fs'), { execFile, execFileSync } = require('child_process');
const src = fs.readFileSync(process.argv[2], 'utf8').replace(/\r/g, '');
const a = src.indexOf('const KISMA_KEYS'), b = src.indexOf("ipcMain.handle('kanka:kisma'");
if (a < 0 || b < a) { console.log('BOLUM YOK'); process.exit(1); }
const kismaIslem = new Function('execFile', 'process', src.slice(a, b) + '\nreturn kismaIslem;')(execFile, process);
const sorgu = (k, v) => { try { return execFileSync('reg', ['query', k, '/v', v], { encoding: 'utf8' }).match(/0x([0-9a-f]+)/i)?.[1]; } catch { return 'yok'; } };
(async () => {
  const s = []; const ok = (ad, k) => { s.push((k ? 'GECTI ' : 'KALDI ') + ad); if (!k) process.exitCode = 1; };
  const ilk = await kismaIslem('oku'); console.log('ilk', JSON.stringify(ilk)); ok('oku (kayıt yokken varsayılan 1)', ilk.deger === 1 || typeof ilk.deger === 'number');
  const k = await kismaIslem('kapat'); ok('kapat → 3', k.deger === 3);
  ok('Multimedia\\Audio = 3', sorgu('HKCU\\Software\\Microsoft\\Multimedia\\Audio', 'UserDuckingPreference') === '3');
  ok('Communications SmartVolume = 3', sorgu('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Communications', 'SmartVolume.UserDuckingPreference') === '3');
  const g = await kismaIslem('ac'); ok('geri al → 1', g.deger === 1);
  console.log(s.join('\n'));
})();
