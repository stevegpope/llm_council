@echo off
REM Builds LLMCouncil.exe. Run from this folder in a normal Command Prompt/PowerShell.
REM Requires Python 3.9+ from python.org (with tcl/tk, the default) on PATH.
setlocal
cd /d "%~dp0"

if not exist .venv\Scripts\python.exe (
    py -m venv .venv || python -m venv .venv || goto :fail
)
call .venv\Scripts\python.exe -m pip install --upgrade pip || goto :fail
call .venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller || goto :fail

REM --onefile = single exe (slower start, more antivirus false positives).
REM Swap for --onedir if Defender/SmartScreen complains.
call .venv\Scripts\python.exe -m PyInstaller --noconfirm --clean --onefile --windowed ^
    --name LLMCouncil --collect-data certifi gui.py || goto :fail

echo.
echo Built: dist\LLMCouncil.exe
echo Copy it into the folder with your llms.txt / prompt.txt (e.g. C:\code\llm_runner).
exit /b 0

:fail
echo.
echo Build failed - see messages above.
exit /b 1
