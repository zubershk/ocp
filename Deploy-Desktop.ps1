# Build the full OCP desktop app (Electron + Go backend + frontend) on Windows

$RepoRoot = (Get-Item $PSScriptRoot).FullName
$FrontendDir = Join-Path $RepoRoot "frontend"
$BotDir = Join-Path $RepoRoot "bot"
$ResourcesDir = Join-Path $FrontendDir "electron\resources\bot"
$EvoResourcesDir = Join-Path $FrontendDir "electron\resources\evolution-go"

Write-Host "=== Building Go backend (embedded SQLite — no external DB needed) ===" -ForegroundColor Cyan
Push-Location $BotDir
$env:CGO_ENABLED = "0"
$env:GOOS = "windows"
$env:GOARCH = "amd64"
go build -ldflags="-s -w" -o (Join-Path $ResourcesDir "bot-ocp.exe") .
Pop-Location
Write-Host "Backend built" -ForegroundColor Green

Write-Host "=== Building Evolution GO ===" -ForegroundColor Cyan
$EvoDir = Join-Path $RepoRoot "evolution-go"
if (Test-Path $EvoDir) {
    Push-Location $EvoDir
    $env:CGO_ENABLED = "0"
    $env:GOOS = "windows"
    $env:GOARCH = "amd64"
    go build -ldflags="-s -w" -o (Join-Path $EvoResourcesDir "evolution-go.exe") ./cmd/evolution-go/ 2>$null
    Pop-Location
    Write-Host "Evolution GO built" -ForegroundColor Green
} else {
    Write-Host "Evolution GO directory not found, skipping" -ForegroundColor Yellow
}

Write-Host "=== Building frontend ===" -ForegroundColor Cyan
Push-Location $FrontendDir
npm ci --ignore-scripts
npm run build
Pop-Location
Write-Host "Frontend built" -ForegroundColor Green

Write-Host "=== Packaging Electron app ===" -ForegroundColor Cyan
Push-Location $FrontendDir
npm run electron:build:win
Pop-Location
Write-Host "Desktop app packaged in: $FrontendDir\dist-electron\" -ForegroundColor Green

Write-Host "=== Done ===" -ForegroundColor Green