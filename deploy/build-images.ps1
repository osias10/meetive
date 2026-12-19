# Build the services defined by Compose without starting containers.
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('cpu', 'gpu', 'mock')]
    [string]$Mode = 'cpu',
    [switch]$Pull,
    [switch]$NoCache
)

$ErrorActionPreference = 'Stop'
if (-not (Get-Command docker -CommandType Application -ErrorAction SilentlyContinue)) {
    throw 'Docker CLI with Docker Compose is required.'
}

switch ($Mode) {
    'cpu'  { $compose = 'compose.cpu.yaml';  $envFile = '.env.cpu' }
    'gpu'  { $compose = 'compose.yaml';      $envFile = '.env' }
    'mock' { $compose = 'compose.mock.yaml'; $envFile = $null }
}

$composeArgs = @('compose')
if ($envFile) {
    # Compose interpolates runtime settings even for a build.
    $envPath = Join-Path $PSScriptRoot $envFile
    if (-not (Test-Path -LiteralPath $envPath -PathType Leaf)) {
        $envPath += '.example'
        Write-Host "Using $envFile.example for this build only."
    }
    $composeArgs += @('--env-file', $envPath)
}
$composeArgs += @('-f', (Join-Path $PSScriptRoot $compose), 'build')
if ($Pull) { $composeArgs += '--pull' }
if ($NoCache) { $composeArgs += '--no-cache' }

Write-Host "Building Meetive images with $compose"
& docker @composeArgs
exit $LASTEXITCODE
