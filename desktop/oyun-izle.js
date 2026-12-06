// Oyun izleyicisinin PowerShell komutu (main.js ve Windows testi aynı komutu kullanır)
const fs = require('fs');
const path = require('path');
const enc = src => Buffer.from(src, 'utf16le').toString('base64');
function oyunIzleKomut(hwnd, fn = 'Run') {
  const cs = fs.readFileSync(path.join(__dirname, 'oyun-izle.cs'), 'utf8');
  const src = `$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @"\n${cs}\n"@\n[KankaOyun]::${fn}(${String(hwnd).replace(/\D/g, '')})`;
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(src)];
}
module.exports = { oyunIzleKomut };
