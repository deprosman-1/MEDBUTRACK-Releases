@echo off
setlocal EnableExtensions DisableDelayedExpansion

:: ============================================================================
:: MEDBUTRACK — Windows 10/11 Full-Screen Desktop App Shortcut Installer
:: Creates Desktop & Start Menu shortcuts launching Microsoft Edge or Google
:: Chrome in standalone full-screen app mode (no admin rights or emulator needed).
:: ============================================================================

set "APP_NAME=MEDBUTRACK"
set "APP_URL=https://deprosman-1.github.io/MEDBUTRACK-Releases/"

if not "%~1"=="" set "APP_URL=%~1"

echo.
echo [MEDBUTRACK] Preparing full-screen desktop shortcut...
echo Target URL: %APP_URL%
echo.

:: Validate scheme via PowerShell to prevent unsafe URL execution
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$u = $env:APP_URL; " ^
  "if (-not ($u -match '^https?://[A-Za-z0-9.-]+(:[0-9]+)?(/.*)?$')) { " ^
  "  Write-Error 'Invalid URL. Only http:// or https:// links are allowed.'; exit 1 " ^
  "}"
if errorlevel 1 (
  echo Installation aborted: invalid URL.
  pause
  exit /b 1
)

:: Locate Microsoft Edge or Google Chrome
set "BROWSER_EXE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER_EXE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER_EXE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER_EXE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER_EXE if exist "%LocalAppData%\Microsoft\Edge\Application\msedge.exe" set "BROWSER_EXE=%LocalAppData%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER_EXE if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER_EXE if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "BROWSER_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined BROWSER_EXE if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "BROWSER_EXE=%LocalAppData%\Google\Chrome\Application\chrome.exe"

if not defined BROWSER_EXE (
  echo Microsoft Edge or Google Chrome was not found. Opening link in default browser...
  start "" "%APP_URL%"
  exit /b 0
)

:: Create Desktop & Start Menu shortcuts using PowerShell (no admin rights needed)
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ws = New-Object -ComObject WScript.Shell; " ^
  "$desktop = [Environment]::GetFolderPath('Desktop'); " ^
  "$programs = [Environment]::GetFolderPath('Programs'); " ^
  "$args = '--app=\"' + $env:APP_URL + '\" --start-fullscreen --no-first-run'; " ^
  "foreach ($dir in @($desktop, $programs)) { " ^
  "  $lnkPath = Join-Path $dir ($env:APP_NAME + '.lnk'); " ^
  "  $sc = $ws.CreateShortcut($lnkPath); " ^
  "  $sc.TargetPath = $env:BROWSER_EXE; " ^
  "  $sc.Arguments = $args; " ^
  "  $sc.WorkingDirectory = Split-Path $env:BROWSER_EXE; " ^
  "  $sc.Description = 'Launch MEDBUTRACK full-screen on Windows'; " ^
  "  $sc.Save(); " ^
  "} " ^
  "Write-Host 'Created Desktop and Start Menu shortcuts for MEDBUTRACK.'"

echo.
echo [MEDBUTRACK] Launching full-screen window...
start "" "%BROWSER_EXE%" --app="%APP_URL%" --start-fullscreen --no-first-run
exit /b 0
