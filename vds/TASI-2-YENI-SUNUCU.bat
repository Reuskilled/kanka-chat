@echo off
chcp 65001 >nul
net session >nul 2>&1 || (powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs" & exit /b)
set "KANKA_SRC=%~dp0."
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = [IO.File]::ReadAllText('%~f0', [Text.Encoding]::UTF8); $i = $s.IndexOf('#PS-' + 'START'); Invoke-Expression $s.Substring($i)"
pause
exit /b
#PS-START
# YENI sunucuda calisir. Iki kez calistirilabilir:
#  - kanka-tasima.zip yoksa: HAZIRLIK. Node, kod, paketler, https, guvenlik duvari kurulur; uygulama acilmaz.
#  - kanka-tasima.zip masaustunde (ya da bu dosyanin yaninda) varsa: veriler yuklenir ve her sey acilir.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Domain = 'kankahq.com'
$Dst = 'C:\KankaChat'
$Host.UI.RawUI.WindowTitle = 'Kanka tasima 2/2: yeni sunucu'
function Adim($n, $t) { Write-Host ''; Write-Host "  [$n/8] $t" -ForegroundColor Yellow }
function Tamam($t) { Write-Host "        $t" -ForegroundColor Green }
$zip = @(([Environment]::GetFolderPath('Desktop') + '\kanka-tasima.zip'), "$env:KANKA_SRC\kanka-tasima.zip") | Where-Object { Test-Path $_ } | Select-Object -First 1
Write-Host ''
if ($zip) { Write-Host "  Veri paketi bulundu: $zip" -ForegroundColor Cyan } else { Write-Host '  kanka-tasima.zip yok: HAZIRLIK yapiliyor (uygulama acilmayacak).' -ForegroundColor Cyan }
try {
  # 1) Node.js
  Adim 1 'Node.js kontrol ediliyor'
  $nodeExe = "$env:ProgramFiles\nodejs\node.exe"
  $needNode = $true
  if (Test-Path $nodeExe) { $v = (& $nodeExe -v) -replace 'v', ''; if ([int]($v.Split('.')[0]) -ge 22) { $needNode = $false; Tamam "Node.js v$v zaten kurulu" } }
  if ($needNode) {
    $idx = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
    $ver = ($idx | Where-Object { $_.lts -and $_.files -contains 'win-x64-msi' } | Select-Object -First 1).version
    Write-Host "        Node.js $ver indiriliyor..."
    $msi = "$env:TEMP\node-$ver-x64.msi"
    Invoke-WebRequest "https://nodejs.org/dist/$ver/node-$ver-x64.msi" -OutFile $msi -UseBasicParsing
    Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait
    if (-not (Test-Path $nodeExe)) { throw 'Node.js kurulamadi' }
    Tamam "Node.js $ver kuruldu"
  }
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + $env:Path

  # 2) Calisan bir sey varsa durdur
  Adim 2 'Calisan eski kurulum varsa durduruluyor'
  foreach ($t in 'KankaChat-Guncelleyici', 'KankaChat-Uygulama', 'KankaChat-Https') { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server.js*' -or $_.CommandLine -like '*guncelleyici.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Get-Process caddy -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep 2
  Tamam 'Tamam'

  # 3) Kod: GitHub'daki son surum
  Adim 3 'Son surum GitHub''dan indiriliyor'
  New-Item -ItemType Directory -Force -Path $Dst, "$Dst\veri", "$Dst\kayitlar", "$Dst\indir" | Out-Null
  $tmp = Join-Path $env:TEMP 'kanka-kod'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  Invoke-WebRequest 'https://codeload.github.com/Reuskilled/kanka-chat/zip/refs/heads/main' -OutFile "$tmp\k.zip" -UseBasicParsing
  Expand-Archive -LiteralPath "$tmp\k.zip" -DestinationPath "$tmp\x" -Force
  $root = (Get-ChildItem "$tmp\x" -Directory | Select-Object -First 1).FullName
  foreach ($f in 'server.js', 'package.json', 'package-lock.json') { Copy-Item "$root\$f" "$Dst\$f" -Force }
  robocopy "$root\public" "$Dst\public" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
  Copy-Item "$root\vds\guncelleyici.js" "$Dst\guncelleyici.js" -Force
  Copy-Item "$root\vds\Caddyfile" "$Dst\Caddyfile" -Force
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Tamam 'Kod hazir'

  # 4) Veriler
  Adim 4 'Veriler'
  if ($zip) {
    if (Test-Path "$Dst\veri\data.json") {
      $bak = "$Dst\veri-onceki-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
      Move-Item "$Dst\veri" $bak; New-Item -ItemType Directory -Force -Path "$Dst\veri" | Out-Null
      Write-Host "        Yeni sunucudaki eski veri $bak klasorune alindi"
    }
    & tar.exe -x -f $zip -C $Dst
    if (-not (Test-Path "$Dst\veri\data.json")) { throw 'zip acildi ama veri\data.json yok' }
    Tamam ("Veriler yuklendi (data.json {0} MB)" -f [math]::Round((Get-Item "$Dst\veri\data.json").Length / 1MB))
  } else { Tamam 'Atlandi (hazirlik)' }

  # 5) Paketler
  Adim 5 'Paketler kuruluyor (npm install, birkac dakika surebilir)'
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c npm install --omit=dev --no-audit --no-fund' -WorkingDirectory $Dst -Wait -NoNewWindow -RedirectStandardOutput "$Dst\kayitlar\npm.log" -RedirectStandardError "$Dst\kayitlar\npm-hata.log"
  if (-not (Test-Path "$Dst\node_modules\socket.io")) { throw "npm install basarisiz. Kayit: $Dst\kayitlar\npm-hata.log" }
  Tamam 'Paketler kuruldu'

  # 6) Caddy + calistirma dosyalari
  Adim 6 'Https (Caddy) ve calistirma dosyalari'
  if (-not (Test-Path "$Dst\caddy.exe")) { Invoke-WebRequest 'https://caddyserver.com/api/download?os=windows&arch=amd64' -OutFile "$Dst\caddy.exe" -UseBasicParsing }
  if (-not (Test-Path "$Dst\calistir-uygulama.cmd")) {
    @"
@echo off
cd /d $Dst
set DATA_DIR=$Dst\veri
set PORT=3000
:dongu
"$nodeExe" server.js >> "$Dst\kayitlar\uygulama.log" 2>&1
timeout /t 3 /nobreak >nul
goto dongu
"@ | Set-Content -Encoding ASCII "$Dst\calistir-uygulama.cmd"
  }
  @"
@echo off
cd /d $Dst
set XDG_DATA_HOME=$Dst\caddy-veri
set XDG_CONFIG_HOME=$Dst\caddy-veri
:dongu
"$Dst\caddy.exe" run --config "$Dst\Caddyfile" --adapter caddyfile >> "$Dst\kayitlar\https.log" 2>&1
timeout /t 5 /nobreak >nul
goto dongu
"@ | Set-Content -Encoding ASCII "$Dst\calistir-https.cmd"
  @"
@echo off
cd /d $Dst
:dongu
"$nodeExe" guncelleyici.js >> "$Dst\kayitlar\guncelleyici-cikti.log" 2>&1
timeout /t 5 /nobreak >nul
goto dongu
"@ | Set-Content -Encoding ASCII "$Dst\calistir-guncelleyici.cmd"
  Tamam 'Hazir'

  # 7) Guvenlik duvari: web + sesli sohbet (TURN)
  Adim 7 'Guvenlik duvari: 80/443 TCP, 3478 UDP+TCP, 50000-50999 UDP'
  $rules = @(
    @('Kanka Chat (web)', 'TCP', '80,443'),
    @('Kanka Chat TURN 3478 UDP', 'UDP', '3478'),
    @('Kanka Chat TURN 3478 TCP', 'TCP', '3478'),
    @('Kanka Chat TURN 50000-50999', 'UDP', '50000-50999'))
  foreach ($r in $rules) {
    if (-not (Get-NetFirewallRule -DisplayName $r[0] -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName $r[0] -Direction Inbound -Protocol $r[1] -LocalPort ($r[2] -split ',') -Action Allow | Out-Null
    }
  }
  Tamam 'Acildi'

  # 8) Gorevler
  Adim 8 'Arka plan gorevleri (sunucu yeniden baslasa da acilir)'
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $trigger = New-ScheduledTaskTrigger -AtStartup
  foreach ($p in @(@('KankaChat-Uygulama', 'calistir-uygulama.cmd'), @('KankaChat-Https', 'calistir-https.cmd'), @('KankaChat-Guncelleyici', 'calistir-guncelleyici.cmd'))) {
    $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$Dst\$($p[1])`"" -WorkingDirectory $Dst
    Register-ScheduledTask -TaskName $p[0] -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    if ($zip) { Enable-ScheduledTask -TaskName $p[0] | Out-Null; Start-ScheduledTask -TaskName $p[0] } else { Disable-ScheduledTask -TaskName $p[0] | Out-Null }
  }
  if (-not $zip) {
    Write-Host ''
    Write-Host '  ==========================================' -ForegroundColor Green
    Write-Host '     HAZIRLIK TAMAM.' -ForegroundColor Green
    Write-Host '     Tasima zamani: eski sunucuda TASI-1, sonra' -ForegroundColor Green
    Write-Host '     zip masaustundeyken bu dosyayi tekrar calistir.' -ForegroundColor Green
    Write-Host '  ==========================================' -ForegroundColor Green
    Write-Host ''
    return
  }
  Tamam 'Basladi'

  # Kontrol
  Write-Host ''
  Write-Host '  Kontrol ediliyor...' -ForegroundColor Yellow
  $ok = $false
  for ($i = 0; $i -lt 45 -and -not $ok; $i++) { Start-Sleep 2; try { $ok = (Invoke-WebRequest 'http://127.0.0.1:3000' -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch {} }
  if (-not $ok) { throw "Uygulama acilmadi. Kayit: $Dst\kayitlar\uygulama.log" }
  Tamam 'Uygulama calisiyor (http://127.0.0.1:3000)'
  Write-Host ''
  Write-Host '  ==========================================' -ForegroundColor Green
  Write-Host '     YENI SUNUCU HAZIR.' -ForegroundColor Green
  Write-Host "     Simdi alan adinin DNS'inde $Domain A kaydini" -ForegroundColor White
  Write-Host '     bu sunucunun IP adresine cevir.' -ForegroundColor White
  Write-Host '  ==========================================' -ForegroundColor Green
} catch {
  Write-Host ''
  Write-Host "  HATA: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host '  Bu pencerenin ekran goruntusunu Claude''a gonder.' -ForegroundColor Red
}
Write-Host ''
