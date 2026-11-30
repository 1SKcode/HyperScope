# Start HyperScope and open it in the default browser
$ErrorActionPreference = "Stop"
$Port = if ($env:PORT) { $env:PORT } else { 3456 }
$env:PORT = $Port
Start-Process "http://127.0.0.1:$Port"
node (Join-Path $PSScriptRoot "server.js")
