# Starts the whole demo, each process in its own window so you can watch its logs.
# Stop: close the windows, then `docker compose down`.
$root = $PSScriptRoot
$python = "$root\backend\.venv\Scripts\python.exe"

docker compose -f "$root\docker-compose.yml" up -d --wait
if (-not $?) { throw 'MongoDB did not start. Is Docker Desktop running?' }

function Start-Window($title, $dir, $command) {
    Start-Process powershell -WorkingDirectory $dir -ArgumentList '-NoExit', '-Command',
        "`$Host.UI.RawUI.WindowTitle = '$title'; $command"
}

$worker = "`$env:DEV_MODE = '1'; & '$python' -m uvicorn app.main:app --timeout-graceful-shutdown 2"
Start-Window 'worker-1' "$root\backend" "`$env:WORKER_NAME = 'worker-1'; $worker --port 8001"
Start-Window 'worker-2' "$root\backend" "`$env:WORKER_NAME = 'worker-2'; $worker --port 8002"
Start-Window 'angular' "$root\frontend" 'npx ng serve --open'
