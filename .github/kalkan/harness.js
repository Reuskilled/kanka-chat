// Sunucu kalkanı denemesi: server.js'teki kalkan bölümünü çıkarıp gerçek wevtutil/netsh ile çalıştırır (Windows CI)
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const src = fs.readFileSync(process.argv[2], 'utf8').replace(/\r/g, '');
const a = src.indexOf('// ---------- Sunucu kalkanı (Windows)'), b = src.indexOf('// Temel güvenlik başlıkları');
if (a < 0 || b < a) { console.log('BOLUM BULUNAMADI'); process.exit(1); }
let kod = src.slice(a, b);
if (process.env.TEST_OZEL === '0') { const k2 = kod.replace("if (KL_OZEL.check(ip, v === 4 ? 'ipv4' : 'ipv6')) return null;", ''); if (k2 === kod) { console.log('YAMA OLMADI'); process.exit(1); } kod = k2; }
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-'));
const fn = new Function('fs', 'path', 'DATA_DIR', 'tuzakOzet', 'process', 'require', kod + '\nreturn { KL, klIp, klOlaylar, klKurallar, kalkanTur, kalkanOzet, klCalistir };');
const K = fn(fs, path, DATA_DIR, () => ({ istek: 0 }), process, require);
const sonuc = []; const ok = (ad, kosul, ek = '') => { sonuc.push(`${kosul ? 'GECTI' : 'KALDI'} ${ad} ${ek}`); if (!kosul) process.exitCode = 1; };
const kural = n => { try { return cp.execFileSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${n}`], { encoding: 'utf8' }); } catch (e) { return String(e.stdout || ''); } };
(async () => {
  // 1) ayrıştırma (örnek XML)
  const x = `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><EventID>4625</EventID><TimeCreated SystemTime='2026-12-15T21:10:11.1234567Z'/><EventRecordID>77</EventRecordID></System><EventData><Data Name='TargetUserName'>ADMIN</Data><Data Name='LogonType'>3</Data><Data Name='IpAddress'>203.0.113.5</Data></EventData></Event><Event><System><EventRecordID>78</EventRecordID></System><UserData><EventXML xmlns='Event_NS'><Param1>Administrator</Param1><Param2></Param2><Param3>88.230.1.2</Param3></EventXML></UserData></Event>`;
  const o = K.klOlaylar(x);
  ok('ayristirma', o.length === 2 && o[0].d('IpAddress') === '203.0.113.5' && o[0].d('TargetUserName') === 'ADMIN' && o[1].p('Param3') === '88.230.1.2' && o[0].t === Date.parse('2026-12-15T21:10:11.123Z'));
  ok('klIp', K.klIp('::ffff:203.0.113.5') === '203.0.113.5' && K.klIp('-') === null && K.klIp('') === null && (process.env.TEST_OZEL === '0' || (K.klIp('10.1.2.3') === null && K.klIp('192.168.1.1') === null && K.klIp('127.0.0.1') === null)));
  if (process.platform !== 'win32') { console.log(sonuc.join('\n')); return; }
  // 2) güvenlik duvarı: 650 IP -> 3 kural, boş -> hepsi silinir, özel IP -> kural yok
  const ipler = []; for (let i = 0; i < 650; i++) ipler.push(`203.0.${113 + Math.floor(i / 250)}.${(i % 250) + 1}`);
  K.KL.port = 3389;
  let t0 = Date.now(); const r1 = await K.klKurallar(ipler);
  const s1 = kural('KankaKalkan-1'), s3 = kural('KankaKalkan-3');
  ok('kural yazildi', r1 && /Block|Engelle/i.test(s1) && /3389,5985,5986/.test(s1) && /203\.0\.113\.1\b/.test(s1) && /203\.0\.115\./.test(s3), `${Date.now() - t0} ms`);
  console.log(s1.split('\n').slice(0, 14).join('\n'));
  t0 = Date.now(); await K.klKurallar([]);
  ok('kurallar silindi', !/KankaKalkan/.test(kural('KankaKalkan-1')) && !/KankaKalkan/.test(kural('KankaKalkan-3')), `${Date.now() - t0} ms`);
  // 3) gerçek başarısız girişler: denetim açık, SMB ile 12 yanlış şifre
  console.log(cp.spawnSync('auditpol', ['/set', '/subcategory:{0CCE9215-69AE-11D9-BED3-505054503030}', '/failure:enable'], { encoding: 'utf8' }).stdout);
  const benIp = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address;
  console.log('makine IP', benIp);
  for (let i = 0; i < 12; i++) cp.spawnSync('net', ['use', `\\\\${benIp}\\IPC$`, '/user:kankatest', 'yanlisSifre' + i], { encoding: 'utf8' });
  await new Promise(r => setTimeout(r, 3000));
  t0 = Date.now(); await K.kalkanTur(); const sure = Date.now() - t0;
  const oz = K.kalkanOzet();
  console.log(JSON.stringify({ okundu: K.KL.okundu, son: K.KL.son, hata: K.KL.hata, port: K.KL.port, f: [...K.KL.f].map(([ip, r]) => [ip, r.s.length, r.r.length, r.u]), yasak: K.KL.d.yasak, ozet: oz.rdp }, null, 1));
  ok('4625 okundu', K.KL.okundu.s === true, `tur ${sure} ms`);
  ok('rdp portu', K.KL.port === 3389);
  const hedef = [...K.KL.f].find(([, r]) => r.u.kankatest >= 10);
  ok('deneme sayildi', !!hedef, hedef ? hedef[0] : '');
  if (hedef) {
    ok('engellendi', !!K.KL.d.yasak[hedef[0]] && K.KL.d.yasak[hedef[0]].kez === 1);
    const s = kural('KankaKalkan-1'); ok('kuralda', s.includes(hedef[0]) || s.includes(hedef[0] + '/32'), '');
    // 4) süre dolunca kalkar, tekrar denerse 2. kez (1 gün)
    K.KL.d.yasak[hedef[0]].until = Date.now() - 1; await K.kalkanTur();
    ok('sure dolunca kalkti', !K.KL.d.yasak[hedef[0]] || K.KL.d.yasak[hedef[0]].kez === 2, JSON.stringify(K.KL.d.yasak[hedef[0]] || null));
    ok('ikinci kez 1 gun', !K.KL.d.yasak[hedef[0]] || K.KL.d.yasak[hedef[0]].until - Date.now() > 20 * 3600e3);
    // 5) güvenli IP hiç engellenmez
    K.KL.d.guvenli[hedef[0]] = Date.now(); delete K.KL.d.yasak[hedef[0]]; for (let i = 0; i < 12; i++) cp.spawnSync('net', ['use', `\\\\${benIp}\\IPC$`, '/user:kankatest', 'x' + i]);
    await new Promise(r => setTimeout(r, 2000)); await K.kalkanTur();
    ok('guvenli IP engellenmedi', !K.KL.d.yasak[hedef[0]]);
  }
  // 6) artımlı okuma: ikinci tur aynı olayları tekrar saymaz
  const once = K.kalkanOzet().rdp.deneme; await K.kalkanTur(); ok('tekrar sayilmadi', K.kalkanOzet().rdp.deneme === once, `${once}`);
  // 7) temizlik
  await K.klKurallar([]); ok('son temizlik', !/KankaKalkan/.test(kural('KankaKalkan-1')));
  console.log('RdpCoreTS:', cp.spawnSync('wevtutil', ['gl', 'Microsoft-Windows-RemoteDesktopServices-RdpCoreTS/Operational'], { encoding: 'utf8' }).stdout.split('\n')[0]);
  console.log('RCM:', cp.spawnSync('wevtutil', ['gl', 'Microsoft-Windows-TerminalServices-RemoteConnectionManager/Operational'], { encoding: 'utf8' }).stdout.split('\n')[0]);
  console.log(sonuc.join('\n'));
})().catch(e => { console.log('HATA', e); process.exitCode = 1; });
