<# 
  Fitnix Backend – Refactor Cleanup Script
  
  Removes old layered directories (domain, repositories, schemas, services, events, tests)
  that only contained .gitkeep placeholders. Also fixes binary-encoded serverless.yml files
  that the write_file tool couldn't overwrite.
  
  Run from: d:\Startup\fitnix\backend
#>

$base = Join-Path $PSScriptRoot '..' 'services'
$services = @('identityservice','gymservice','memberservice','staffservice','attendanceservice','paymentservice','analyticsservice','crmservice','notificationservice')
$oldDirs = @('domain','repositories','schemas','services','events','tests')

Write-Host "=== Cleaning old layered directories ===" -ForegroundColor Cyan

foreach ($svc in $services) {
    foreach ($dir in $oldDirs) {
        $path = Join-Path $base $svc $dir
        if (Test-Path $path) {
            Remove-Item -Recurse -Force $path
            Write-Host "  Removed $svc/$dir" -ForegroundColor Yellow
        }
    }
}

# Fix binary-encoded serverless.yml files that the tool couldn't overwrite
$svcConfigs = @{
    'gymservice' = @"
# gymservice - serverless configuration
service: fitnix-gymservice

provider:
  name: aws
  runtime: nodejs20.x
  stage: `${opt:stage, 'dev'}
  architecture: arm64
  memorySize: 128

functions: {}
"@
    'memberservice' = @"
# memberservice - serverless configuration
service: fitnix-memberservice

provider:
  name: aws
  runtime: nodejs20.x
  stage: `${opt:stage, 'dev'}
  architecture: arm64
  memorySize: 128

functions: {}
"@
    'staffservice' = @"
# staffservice - serverless configuration
service: fitnix-staffservice

provider:
  name: aws
  runtime: nodejs20.x
  stage: `${opt:stage, 'dev'}
  architecture: arm64
  memorySize: 128

functions: {}
"@
    'attendanceservice' = @"
# attendanceservice - serverless configuration
service: fitnix-attendanceservice

provider:
  name: aws
  runtime: nodejs20.x
  stage: `${opt:stage, 'dev'}
  architecture: arm64
  memorySize: 128

functions: {}
"@
    'analyticsservice' = @"
# analyticsservice - serverless configuration
service: fitnix-analyticsservice

provider:
  name: aws
  runtime: nodejs20.x
  stage: `${opt:stage, 'dev'}
  architecture: arm64
  memorySize: 128

functions: {}
"@
    'crmservice' = @"
# crmservice - serverless configuration
service: fitnix-crmservice

provider:
  name: aws
  runtime: nodejs20.x
  stage: `${opt:stage, 'dev'}
  architecture: arm64
  memorySize: 128

functions: {}
"@
}

Write-Host "`n=== Fixing binary-encoded serverless.yml files ===" -ForegroundColor Cyan

foreach ($svc in $svcConfigs.Keys) {
    $path = Join-Path $base $svc 'serverless.yml'
    # Force UTF-8 no BOM
    [System.IO.File]::WriteAllText($path, $svcConfigs[$svc], [System.Text.UTF8Encoding]::new($false))
    Write-Host "  Fixed $svc/serverless.yml" -ForegroundColor Green
}

Write-Host "`n=== Done! ===" -ForegroundColor Green
Write-Host "Run 'tree /F /A' from d:\Startup\fitnix\backend to verify the structure."
