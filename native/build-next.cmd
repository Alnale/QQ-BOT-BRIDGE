@echo off
call "%~dp0build.cmd" --test-only
exit /b %errorlevel%
