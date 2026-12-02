@echo off
chcp 65001 >nul
net session >nul 2>&1 || (powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs" & exit /b)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = [IO.File]::ReadAllText('%~f0', [Text.Encoding]::UTF8); $i = $s.IndexOf('#PS-' + 'START'); Invoke-Expression $s.Substring($i)"
pause
exit /b
#PS-START
# ESKI sunucuda calisir: uygulamayi duzgunce durdurur, verileri masaustune kanka-tasima.zip olarak paketler.
# Uygulama KAPALI kalir (yeni sunucuya gecene kadar veri ayrismasin diye). Geri acmak icin: TASI-GERI-AC.bat
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$App = 'C:\KankaChat'
$Out = [Environment]::GetFolderPath('Desktop') + '\kanka-tasima.zip'
$Host.UI.RawUI.WindowTitle = 'Kanka tasima 1/2: eski sunucu'
function Adim($n, $t) { Write-Host ''; Write-Host "  [$n/4] $t" -ForegroundColor Yellow }
function Tamam($t) { Write-Host "        $t" -ForegroundColor Green }
try {
  if (-not (Test-Path "$App\veri\data.json")) { throw "$App\veri\data.json yok. Bu betik ESKI sunucuda calistirilmali." }

  Adim 1 'Guncelleyici ve uygulama durduruluyor (yeniden acilmasinlar diye gecici olarak devre disi)'
  foreach ($t in 'KankaChat-Guncelleyici', 'KankaChat-Uygulama') {
    Disable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null
    Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
  }
  # Duzgun kapanis: sunucu kayitlari diske yazar, kullanicilara "guncelleniyor" der
  try {
    $key = (Get-Content "$App\veri\kapat.anahtar" -Raw).Trim()
    Invoke-WebRequest 'http://127.0.0.1:3000/api/_kapat' -Method Post -Headers @{ 'x-kapat-anahtar' = $key } -UseBasicParsing -TimeoutSec 5 | Out-Null
    Start-Sleep 4
  } catch {}
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server.js*' -or $_.CommandLine -like '*guncelleyici.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Sleep 2
  Tamam 'Durdu (site su an bakimda)'

  Adim 2 'Paketlenecek dosyalar hazirlaniyor'
  $tmp = Join-Path $env:TEMP 'kanka-tasima'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  # yedekler ve onceki-surum tasinmaz (buyuk ve yeni sunucuda gereksiz)
  robocopy "$App\veri" "$tmp\veri" /E /NFL /NDL /NJH /NJS /NP /XD yedekler onceki-surum | Out-Null
  if ($LASTEXITCODE -ge 8) { throw 'veri klasoru kopyalanamadi' }
  if (Test-Path "$App\caddy-veri") { robocopy "$App\caddy-veri" "$tmp\caddy-veri" /E /NFL /NDL /NJH /NJS /NP | Out-Null }
  foreach ($f in 'calistir-uygulama.cmd') { if (Test-Path "$App\$f") { Copy-Item "$App\$f" "$tmp\$f" } }
  $mb = [math]::Round(((Get-ChildItem $tmp -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB)
  Tamam "Hazir ($mb MB)"

  Adim 3 'Masaustune kanka-tasima.zip yaziliyor'
  Remove-Item $Out -Force -ErrorAction SilentlyContinue
  & tar.exe -a -c -f $Out -C $tmp .
  if (-not (Test-Path $Out)) { throw 'zip olusturulamadi' }
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Tamam ("{0} ({1} MB)" -f $Out, [math]::Round((Get-Item $Out).Length / 1MB))

  Adim 4 'Kontrol'
  $list = & tar.exe -t -f $Out
  if (-not ($list -match 'veri/data.json')) { throw 'zip icinde veri/data.json yok' }
  Tamam 'zip saglam'
  Write-Host ''
  Write-Host '  ==========================================' -ForegroundColor Green
  Write-Host '     TAMAM. Simdi masaustundeki kanka-tasima.zip' -ForegroundColor Green
  Write-Host '     dosyasini YENI sunucunun masaustune kopyala.' -ForegroundColor Green
  Write-Host '  ==========================================' -ForegroundColor Green
  Write-Host '  Vazgecersen ayni klasordeki TASI-GERI-AC.bat eski sunucuyu geri acar.' -ForegroundColor Gray
} catch {
  Write-Host ''
  Write-Host "  HATA: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host '  Bu pencerenin ekran goruntusunu Claude''a gonder.' -ForegroundColor Red
}
Write-Host ''
