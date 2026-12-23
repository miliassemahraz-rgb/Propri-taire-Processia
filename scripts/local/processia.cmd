@echo off
rem Processia en local sous Windows : double-cliquer sur ce fichier.
rem   processia.cmd          prepare puis demarre la plateforme (http://localhost:3000)
rem   processia.cmd stop     arrete les services Docker (donnees conservees)
rem   processia.cmd status   etat des services
rem Prerequis : WSL 2 avec Ubuntu, Docker Desktop avec l'integration WSL activee pour Ubuntu.
setlocal
chcp 65001 >nul
title Processia (local)
set "REPO=https://github.com/miliassemahraz-rgb/Propri-taire-Processia.git"
set "ACTION=%~1"
if "%ACTION%"=="" set "ACTION=start"

where wsl.exe >nul 2>&1 || goto :nowsl
wsl.exe -e bash -c "command -v apt-get >/dev/null" >nul 2>&1 || goto :nowsl

wsl.exe -e bash -lc "set -e; command -v git >/dev/null || { echo 'Installation de git (mot de passe Ubuntu)'; sudo apt-get update -qq && sudo apt-get install -y -qq git; }; if [ ! -d ~/processia/.git ]; then echo 'Telechargement de Processia dans ~/processia'; git clone -q %REPO% ~/processia; fi; exec bash ~/processia/scripts/local/processia-local.sh %ACTION%"
echo.
pause
exit /b

:nowsl
echo.
echo WSL 2 avec Ubuntu est necessaire.
echo  1. Ouvrir PowerShell en administrateur et lancer : wsl --install -d Ubuntu
echo  2. Redemarrer Windows, ouvrir Ubuntu une fois pour creer l'utilisateur.
echo  3. Installer Docker Desktop, puis Settings ^> Resources ^> WSL integration : activer Ubuntu.
echo  4. Relancer processia.cmd.
echo.
pause
exit /b 1
