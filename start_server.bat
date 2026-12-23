@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set PYTHONUTF8=1

where py >nul 2>nul
if %errorlevel%==0 (
    set "PY_CMD=py -3"
) else (
    where python >nul 2>nul
    if %errorlevel%==0 (
        set "PY_CMD=python"
    ) else (
        echo Python 3가 설치되어 있지 않습니다. https://www.python.org 에서 설치해 주세요.
        pause
        exit /b 1
    )
)

start "" "http://127.0.0.1:8765"
%PY_CMD% -u server.py
pause
