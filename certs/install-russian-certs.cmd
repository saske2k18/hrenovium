@echo off
chcp 65001 >nul
echo Установка официальных сертификатов Минцифры России (НУЦ)...
certutil -user -addstore Root "%~dp0russian_trusted_root_ca_pem.crt"
certutil -user -addstore CA "%~dp0russian_trusted_sub_ca.cer"
certutil -user -addstore CA "%~dp0russian_trusted_sub_ca_2024.cer"
echo.
echo Готово! Перезапустите HrenOvium, если он был открыт.
pause
