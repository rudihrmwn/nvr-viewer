@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js belum terpasang. Unduh versi LTS di https://nodejs.org lalu jalankan lagi.
  pause
  exit /b 1
)
if not exist go2rtc.exe (
  echo go2rtc.exe tidak ada di folder ini. Unduh go2rtc_win64.zip dari
  echo https://github.com/AlexxIT/go2rtc/releases lalu letakkan go2rtc.exe di sini.
  pause
  exit /b 1
)
node server.js
pause
