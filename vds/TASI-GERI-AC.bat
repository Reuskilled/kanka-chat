@echo off
chcp 65001 >nul
net session >nul 2>&1 || (powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs" & exit /b)
powershell -NoProfile -ExecutionPolicy Bypass -Command "foreach ($t in 'KankaChat-Uygulama','KankaChat-Guncelleyici') { Enable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null; Start-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue }; Write-Host ''; Write-Host '  Eski sunucu yeniden acildi.' -ForegroundColor Green"
pause
