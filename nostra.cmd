@echo off
rem nostra: mine, run a node, use the wallet and watch the live screen on the Nostra testnet (Windows).
rem   nostra mine <address>     mine to an address (with no address: mine to your wallet, or make one first)
rem   nostra node               run a node without mining
rem   nostra wallet new         make a wallet (also: address, balance, pay <address> <coins>, change-keys)
rem   nostra watch              the live screen of a node that's already running
rem   nostra version
rem Your chain is kept in %USERPROFILE%\nostra\data and your wallet in %USERPROFILE%\nostra\wallet.json.
rem If the node stops because of an error, it starts again by itself after 10 seconds.
setlocal
if "%NOSTRA_HOME%"=="" if exist "%~dp0..\app\chain\start.js" set "NOSTRA_HOME=%~dp0.."
if "%NOSTRA_HOME%"=="" set "NOSTRA_HOME=%USERPROFILE%\nostra"
set "APP=%~dp0chain"
if not exist "%APP%\start.js" set "APP=%NOSTRA_HOME%\app\chain"
if "%NOSTRA_DATA%"=="" set "NOSTRA_DATA=%NOSTRA_HOME%\data"
if "%NOSTRA_WALLET%"=="" set "NOSTRA_WALLET=%NOSTRA_HOME%\wallet.json"
set "NOSTRA_LAUNCHER=1"

where node >nul 2>nul
if errorlevel 1 (
  echo Nostra needs Node.js 22 or later, and it isn't installed. Get the LTS version from https://nodejs.org
  exit /b 1
)
if not exist "%APP%\start.js" (
  echo Nostra isn't installed in %NOSTRA_HOME%. Install it with: irm https://nostra.sh/install.ps1 ^| iex
  exit /b 1
)
if not exist "%NOSTRA_DATA%" mkdir "%NOSTRA_DATA%"

set "COMMAND=%~1"
if "%COMMAND%"=="" goto help
set "FIRST=%~2"
rem Everything after the command word, in ARGS.
set "ARGS="
shift
:collect
if "%~1"=="" goto dispatch
set ARGS=%ARGS% %1
shift
goto collect

:dispatch
if /i "%COMMAND%"=="mine" goto mine
if /i "%COMMAND%"=="node" goto node
if /i "%COMMAND%"=="wallet" goto wallet
if /i "%COMMAND%"=="watch" goto watch
if /i "%COMMAND%"=="version" goto version
if /i "%COMMAND%"=="help" goto help
echo nostra doesn't know "%COMMAND%". Try: nostra mine ^<address^>, nostra node, nostra wallet new, nostra watch, nostra help
exit /b 1

:mine
rem nostra mine 0x... becomes --mine 0x...; with no address it offers your wallet, or to make one.
if /i "%FIRST:~0,2%"=="0x" set ARGS=--mine%ARGS%
goto run

:node
set "NOSTRA_NO_OFFER=1"
goto run

:run
node "%APP%\start.js"%ARGS%
set "CODE=%errorlevel%"
if "%CODE%"=="0" exit /b 0
rem 2 means it crashed while running; anything else means it couldn't start, and the message above says why.
if not "%CODE%"=="2" exit /b %CODE%
echo The node stopped. It starts again in 10 seconds (Ctrl+C to quit).
timeout /t 10 /nobreak >nul
goto run

:wallet
node "%APP%\wallet.js"%ARGS%
exit /b %errorlevel%

:watch
node "%APP%\watch.js"%ARGS%
exit /b %errorlevel%

:version
for /f "delims=" %%v in ('node -p "require(process.argv[1]).version" "%APP%\package.json"') do echo nostra %%v
exit /b 0

:help
echo   nostra mine ^<address^>     mine to an address (with no address: mine to your wallet, or make one first)
echo   nostra node [--public]    run a full node that helps the network, without mining (--public: others can connect; open port 4300)
echo   nostra wallet new         make a wallet (also: receive, balance, send, history, restore, export-backup; nostra wallet help)
echo   nostra watch              the live screen of a node that's already running
echo   nostra version
exit /b 0
