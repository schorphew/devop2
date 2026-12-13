@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Microservices Lab - run and collect evidence
set P=mslab-labwork
if not exist evidence mkdir evidence
echo started %date% %time% > evidence\status.txt

where node >nul 2>&1 || (echo Node.js was not found. & echo FAIL node-missing >> evidence\status.txt & goto :end)
docker info >nul 2>&1 || (echo Docker is not running. Start Docker Desktop, wait until it says "Engine running", then run this file again. & echo FAIL docker-not-running >> evidence\status.txt & goto :end)
if not exist .env copy .env.example .env >nul

echo [1/3] Building and starting 5 containers (the first run downloads images, a few minutes)...
echo step1 >> evidence\status.txt
rem Removes only this project's own containers and database volume, so every run starts clean
docker compose -p %P% down -v > evidence\compose-up.log 2>&1
docker compose -p %P% up -d --build --wait >> evidence\compose-up.log 2>&1
if errorlevel 1 (
  type evidence\compose-up.log
  docker compose -p %P% logs --tail 40 > evidence\compose-logs-on-failure.log 2>&1
  echo FAIL compose-up >> evidence\status.txt
  goto :end
)
docker compose -p %P% ps

echo [2/3] Running checkpoints, e2e test and the 5 experiments (about 2 minutes)...
echo step2 >> evidence\status.txt
node tools\collect-evidence.mjs
if errorlevel 1 echo WARN collector-exit >> evidence\status.txt

echo [3/3] Fresh e2e run for the screenshot...
echo step3 >> evidence\status.txt
docker compose -p %P% restart gateway >nul 2>&1
docker compose -p %P% up -d --wait >nul 2>&1
cls
echo C:\...\lab-work^> node tests/e2e.mjs
node tests\e2e.mjs
echo.
echo ---------------------------------------------------------------
echo Maximize this window and close anything private on screen,
echo then press any key to save a screenshot of the whole screen.
pause >nul
powershell -NoProfile -ExecutionPolicy Bypass -File tools\screenshot.ps1 "%~dp0evidence\e2e-screenshot.png"
echo DONE >> evidence\status.txt
echo.
echo Finished. The containers are still running (stop them with: docker compose -p %P% down)

:end
echo.
pause
