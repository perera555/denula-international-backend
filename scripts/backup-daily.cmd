@echo off
rem Daily Denula backup (run by the Windows scheduled task "Denula daily backup").
rem Keeps the newest 14 backups; the log is backups\backup.log
rem Calls node directly - npm starts very slowly inside scheduled tasks.
cd /d "%~dp0.."
if not exist backups mkdir backups
node scripts\db-backup.mjs --keep 14 >> backups\backup.log 2>&1
