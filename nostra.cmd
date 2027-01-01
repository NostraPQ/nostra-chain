@echo off
rem nostra: mine, run a node, use the wallet and watch the live screen on Nostra (Windows; --network testnet: the testnet).
rem   nostra mine <address>     mine to an address (with no address: mine to your wallet, or make one first)
rem   nostra node [--public]    run a full node that helps the network, without mining
rem   nostra wallet new         make a wallet (nostra wallet help lists the other wallet commands)
rem   nostra tx <id>            look up one payment and check both of its signatures
rem   nostra watch              the live screen of a node that's already running
rem   nostra version
rem   nostra help [command]     every command, or one of them
rem   nostra update [--check]   says whether there is a newer release, and how to install it
rem Your chain is kept in %USERPROFILE%\nostra\data and your wallet in %USERPROFILE%\nostra\wallet.json.
rem If the node stops because of an error, it starts again by itself after 10 seconds.
setlocal
rem Windows looks for a program in the current folder first: a node.exe lying there would run instead of Node.js. This turns that off.
set "NoDefaultCurrentDirectoryInExePath=1"
if "%NOSTRA_HOME%"=="" if exist "%~dp0..\app\chain\start.js" set "NOSTRA_HOME=%~dp0.."
if "%NOSTRA_HOME%"=="" set "NOSTRA_HOME=%USERPROFILE%\nostra"
set "APP=%~dp0chain"
if not exist "%APP%\start.js" set "APP=%NOSTRA_HOME%\app\chain"
if "%NOSTRA_DATA%"=="" set "NOSTRA_DATA=%NOSTRA_HOME%\data"
if "%NOSTRA_WALLET%"=="" set "NOSTRA_WALLET=%NOSTRA_HOME%\wallet.json"
set "NOSTRA_LAUNCHER=1"

where $PATH:node >nul 2>nul
if errorlevel 1 (
  echo Nostra needs Node.js 22 or later, and it isn't installed. Get the LTS version from https://nodejs.org
  exit /b 1
)
if exist "%APP%\start.js" goto installed
echo Nostra isn't installed in "%NOSTRA_HOME%". Install it with: irm https://nostra.sh/install.ps1 ^| iex
exit /b 1

:installed
if not exist "%NOSTRA_DATA%" mkdir "%NOSTRA_DATA%"

set "COMMAND=%~1"
set "ARGS="
set "WHAT="
if "%COMMAND%"=="" goto help
rem Everything after the command word, in ARGS. For help: the command it is about, in WHAT, and what follows that, in ARGS.
shift
if /i "%COMMAND%"=="help" goto what
if /i "%COMMAND%"=="--help" goto what
if /i "%COMMAND%"=="-h" goto what
goto collect

:what
set "WHAT=%~1"
if "%WHAT%"=="" goto dispatch
if not "%WHAT:~0,1%"=="-" goto named
set "WHAT="
goto collect

:named
shift
:collect
if [%1]==[] goto dispatch
set ARGS=%ARGS% %1
shift
goto collect

:dispatch
if /i "%COMMAND%"=="mine" goto mine
if /i "%COMMAND%"=="node" goto node
if /i "%COMMAND%"=="wallet" goto wallet
if /i "%COMMAND%"=="tx" goto tx
if /i "%COMMAND%"=="watch" goto watch
if /i "%COMMAND%"=="update" goto update
if /i "%COMMAND%"=="version" goto version
if /i "%COMMAND%"=="--version" goto version
if /i "%COMMAND%"=="-v" goto version
if /i "%COMMAND%"=="help" goto help
if /i "%COMMAND%"=="--help" goto help
if /i "%COMMAND%"=="-h" goto help
echo nostra doesn't know "%COMMAND%". Run nostra help to see the commands. 1>&2
exit /b 1

:mine
rem An address can go anywhere after mine; with none, it offers your wallet, or to make one.
set "NOSTRA_COMMAND=mine"
goto run

:node
set "NOSTRA_COMMAND=node"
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

:update
node "%APP%\update.js"%ARGS%
exit /b %errorlevel%

:wallet
node "%APP%\wallet.js"%ARGS%
exit /b %errorlevel%

:tx
node "%APP%\wallet.js" tx%ARGS%
exit /b %errorlevel%

:watch
node "%APP%\watch.js"%ARGS%
exit /b %errorlevel%

:version
if not defined ARGS goto showversion
echo nostra version takes nothing after it. 1>&2
exit /b 1

:showversion
for /f "delims=" %%v in ('node -p "require(process.argv[1]).version" "%APP%\package.json"') do echo nostra %%v
exit /b 0

:help
if "%WHAT%"=="" goto helpall
if /i "%WHAT%"=="mine" goto helpall
if /i "%WHAT%"=="node" goto helpall
if /i "%WHAT%"=="wallet" goto helpwallet
if /i "%WHAT%"=="tx" goto helptx
if /i "%WHAT%"=="watch" goto helpwatch
if /i "%WHAT%"=="update" goto helpupdate
if /i "%WHAT%"=="version" goto helpversion
if /i "%WHAT%"=="help" goto helphelp
echo nostra doesn't know "%WHAT%". Run nostra help to see the commands. 1>&2
exit /b 1

:helpall
node "%APP%\start.js" --help%ARGS%
exit /b %errorlevel%

:helpwallet
node "%APP%\wallet.js" help%ARGS%
exit /b %errorlevel%

:helptx
node "%APP%\wallet.js" help tx%ARGS%
exit /b %errorlevel%

:helpwatch
node "%APP%\watch.js" --help%ARGS%
exit /b %errorlevel%

:helpupdate
node "%APP%\update.js" --help%ARGS%
exit /b %errorlevel%

:helpversion
echo nostra version: the installed version.
exit /b 0

:helphelp
echo nostra help: every command. nostra help watch: one of them.
exit /b 0
