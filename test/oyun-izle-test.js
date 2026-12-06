// Windows'ta oyun izleyicisi testi (GitHub Actions windows-latest): kenarlıksız tam ekran pencere, simge durumu,
// normal pencere ve kapanmış pencere için yardımcının çıktısını denetler. main.js ile aynı komut kullanılır.
const { spawn } = require('child_process');
const { oyunIzleKomut } = require('../desktop/oyun-izle.js');
const enc = s => Buffer.from(s, 'utf16le').toString('base64');
const form = `Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'; $f.StartPosition = 'Manual'; $f.TopMost = $false; $f.BackColor = 'Black'
$s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $f.Bounds = $s
$f.Show(); [System.Windows.Forms.Application]::DoEvents()
[Console]::Out.WriteLine('HWND ' + $f.Handle.ToInt64()); [Console]::Out.Flush()
while ($true) { $c = [Console]::In.ReadLine(); if ($c -eq $null -or $c -eq 'kapat') { break }
  if ($c -eq 'kucult') { $f.WindowState = 'Minimized' }
  if ($c -eq 'ortu') { $o = 'Add-Type -AssemblyName System.Windows.Forms; $g = New-Object System.Windows.Forms.Form; $g.TopMost = $true; $g.StartPosition = ''Manual''; $g.Bounds = New-Object System.Drawing.Rectangle(50, 50, ' + ($s.Width - 100) + ', ' + ($s.Height - 100) + '); $g.Show(); while ($true) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 50 }'
    $script:op = Start-Process powershell -ArgumentList '-NoProfile', '-Command', $o -PassThru; Start-Sleep -Seconds 4 }
  if ($c -eq 'ac') { Stop-Process -Id $script:op.Id -Force; Start-Sleep -Milliseconds 500; $f.Activate() }
  if ($c -eq 'pencere') { $f.WindowState = 'Normal'; $f.FormBorderStyle = 'Sizable'; $f.TopMost = $false; $f.Bounds = New-Object System.Drawing.Rectangle(100, 100, 800, 600) }
  for ($i = 0; $i -lt 10; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 50 }
  [Console]::Out.WriteLine('OK'); [Console]::Out.Flush() }
$f.Close()`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const fp = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(form)], { stdio: ['pipe', 'pipe', 'inherit'] });
  let fbuf = ''; fp.stdout.setEncoding('utf8'); fp.stdout.on('data', d => fbuf += d);
  const waitF = async re => { for (let i = 0; i < 200; i++) { const m = re.exec(fbuf); if (m) { fbuf = fbuf.slice(m.index + m[0].length); return m; } await sleep(100); } throw new Error('form cevap vermedi: ' + fbuf); };
  const hwnd = (await waitF(/HWND (\d+)/))[1]; console.log('form', hwnd);
  const w = spawn('powershell', oyunIzleKomut(hwnd), { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = []; let wb = ''; w.stdout.setEncoding('utf8'); w.stdout.on('data', d => { wb += d; let i; while ((i = wb.indexOf('\n')) >= 0) { const l = wb.slice(0, i).trim(); wb = wb.slice(i + 1); if (l) { lines.push(l); console.log('izleyici:', l); } } });
  const last = async (ms = 1500) => { await sleep(ms); return lines[lines.length - 1] || ''; };
  const fails = [];
  const check = (name, got, re) => { const ok = re.test(got); console.log((ok ? 'TAMAM ' : 'HATA  ') + name + ' -> ' + got); if (!ok) fails.push(name); };
  check('tam ekran, görünür', await last(9000), /^111\|/);
  fp.stdin.write('ortu\n'); await waitF(/OK/); check('üstüne başka pencere geldi (gizlilik)', await last(), /^101\|/);
  fp.stdin.write('ac\n'); await waitF(/OK/); check('pencere kapandı, oyun yine görünür', await last(), /^111\|/);
  fp.stdin.write('kucult\n'); await waitF(/OK/); check('simge durumunda', await last(), /^000\|/);
  fp.stdin.write('pencere\n'); await waitF(/OK/); check('normal pencere', await last(), /^001\|/);
  fp.stdin.write('kapat\n'); check('kapandı', await last(2500), /^yok$/);
  try { w.kill(); fp.kill(); } catch {}
  // Tarayıcılar tam ekran sayılmaz (F11 / tam ekran video bütün monitörü yayına vermesin)
  { const cs = require('fs').readFileSync(require('path').join(__dirname, '../desktop/oyun-izle.cs'), 'utf8');
    const src = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @"\n${cs}\n"@\n[Console]::Out.WriteLine(([KankaOyun]::Muaf('Brave')).ToString() + ',' + ([KankaOyun]::Muaf('chrome')).ToString() + ',' + ([KankaOyun]::Muaf('powershell')).ToString() + ',' + ([KankaOyun]::Muaf('VALORANT-Win64-Shipping')).ToString())`;
    const out = require('child_process').execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(src)], { encoding: 'utf8' }).trim();
    check('tarayıcı muaf, oyun değil', out, /^True,True,False,False$/); }
  if (fails.length) { console.log('BAŞARISIZ:', fails.join(', ')); process.exit(1); }
  console.log('hepsi tamam'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
