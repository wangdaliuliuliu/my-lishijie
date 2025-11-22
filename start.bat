@echo off
:: Simple script to install dependencies and start the server
echo Installing Node.js dependencies, please wait...
npm install
if %errorlevel% neq 0 (
  echo npm install failed. Aborting.
  exit /b 1
)
echo Starting My Lishijie server...
npm start
pause