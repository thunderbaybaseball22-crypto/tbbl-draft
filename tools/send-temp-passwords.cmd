@echo off
rem COMMISSIONER ONLY. Email every owner a temporary password from %USERPROFILE%\.tbbl\temp-passwords.csv.
rem   send-temp-passwords.cmd --template   make the blank sheet
rem   send-temp-passwords.cmd              check it (nothing is sent)
rem   send-temp-passwords.cmd --send       set the passwords and email them
cd /d "%~dp0.."
set NODE_OPTIONS=--use-system-ca
set "TBBL_NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%TBBL_NODE%" set "TBBL_NODE=node"
"%TBBL_NODE%" tools\send-temp-passwords.mjs %*
pause
