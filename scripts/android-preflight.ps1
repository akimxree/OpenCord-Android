[CmdletBinding()]
param(
    [switch]$InitializeAndroidProject,
    [switch]$BuildApk
)

$ErrorActionPreference = 'Continue'
$script:Failures = 0
$script:Warnings = 0

function Write-Check {
    param([string]$Name, [bool]$Passed, [string]$Details, [switch]$Warning)
    if ($Passed) {
        Write-Host "[ OK ] $Name - $Details" -ForegroundColor Green
    } elseif ($Warning) {
        $script:Warnings++
        Write-Host "[WARN] $Name - $Details" -ForegroundColor Yellow
    } else {
        $script:Failures++
        Write-Host "[FAIL] $Name - $Details" -ForegroundColor Red
    }
}

function Get-CommandVersion {
    param([string]$Command, [string[]]$Arguments = @('--version'))
    $resolved = Get-Command $Command -ErrorAction SilentlyContinue
    if (-not $resolved) { return $null }
    try {
        $output = & $resolved.Source @Arguments 2>&1 | Out-String
        return $output.Trim()
    } catch { return $null }
}

function Get-DisplayValue {
    param($Value, [string]$Fallback)
    if ($null -ne $Value -and -not [string]::IsNullOrWhiteSpace([string]$Value)) { return [string]$Value }
    return $Fallback
}

function Get-MajorVersion {
    param([string]$Text)
    if ($Text -match '(?<!\d)(\d+)\.') { return [int]$Matches[1] }
    return $null
}

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $projectRoot
Write-Host "OpenCord Android preflight" -ForegroundColor Cyan
Write-Host "Project: $projectRoot"
Write-Host "This check does not change system settings or install packages.`n"

$nodeVersion = Get-CommandVersion 'node'
$nodeMajor = if ($nodeVersion) { Get-MajorVersion $nodeVersion } else { $null }
Write-Check 'Node.js' ($null -ne $nodeMajor -and $nodeMajor -ge 20) (Get-DisplayValue $nodeVersion 'not found; install Node.js 20 or newer')

$npmVersion = Get-CommandVersion 'npm'
Write-Check 'npm' ($null -ne $npmVersion) (Get-DisplayValue $npmVersion 'not found')

$rustVersion = Get-CommandVersion 'rustc'
Write-Check 'Rust compiler' ($null -ne $rustVersion) (Get-DisplayValue $rustVersion 'not found; install Rust with rustup')

$rustupVersion = Get-CommandVersion 'rustup'
Write-Check 'rustup' ($null -ne $rustupVersion) (Get-DisplayValue $rustupVersion 'not found; Android targets cannot be managed')

$javaVersion = Get-CommandVersion 'java'
$javaMajor = if ($javaVersion) { Get-MajorVersion $javaVersion } else { $null }
Write-Check 'Java/JDK' ($null -ne $javaMajor -and $javaMajor -ge 17) (Get-DisplayValue $javaVersion 'not found; Android Studio JBR/JDK 17+ is required')

$androidHome = $env:ANDROID_HOME
if (-not $androidHome) { $androidHome = $env:ANDROID_SDK_ROOT }
if (-not $androidHome) { $androidHome = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$sdkExists = Test-Path $androidHome
Write-Check 'Android SDK' $sdkExists $androidHome
Write-Check 'Android SDK platform 36' (Test-Path (Join-Path $androidHome 'platforms\android-36\android.jar')) (Join-Path $androidHome 'platforms\android-36')

$platformTools = Join-Path $androidHome 'platform-tools\adb.exe'
Write-Check 'Android platform-tools (adb)' (Test-Path $platformTools) $platformTools

$cmdlineTools = Test-Path (Join-Path $androidHome 'cmdline-tools')
Write-Check 'Android command-line tools' $cmdlineTools (Join-Path $androidHome 'cmdline-tools')

$ndkHome = $env:NDK_HOME
if (-not $ndkHome) {
    $ndkRoot = Join-Path $androidHome 'ndk'
    if (Test-Path $ndkRoot) {
        $latestNdk = Get-ChildItem $ndkRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
        if ($latestNdk) { $ndkHome = $latestNdk.FullName }
    }
}
Write-Check 'Android NDK' ($ndkHome -and (Test-Path $ndkHome)) (Get-DisplayValue $ndkHome 'not found; install NDK (Side by side) in Android Studio SDK Manager')

$targetList = if (Get-Command rustup -ErrorAction SilentlyContinue) { (& rustup target list --installed 2>$null | Out-String) } else { '' }
$hasArm64 = $targetList -match '(?m)^aarch64-linux-android\s*$'
Write-Check 'Rust Android ARM64 target' $hasArm64 'aarch64-linux-android (required for OnePlus 13R)'

$nodeModules = Test-Path (Join-Path $projectRoot 'node_modules')
Write-Check 'Frontend dependencies' $nodeModules 'node_modules' -Warning

$tauriCli = Test-Path (Join-Path $projectRoot 'node_modules\.bin\tauri.cmd')
Write-Check 'Local Tauri CLI' $tauriCli 'node_modules\.bin\tauri.cmd' -Warning

$androidProject = Test-Path (Join-Path $projectRoot 'src-tauri\gen\android\gradlew.bat')
Write-Check 'Generated Android project' $androidProject 'src-tauri\gen\android\gradlew.bat' -Warning

if ($InitializeAndroidProject -and -not $androidProject) {
    if (-not $tauriCli) {
        Write-Check 'Android project initialization' $false 'Run npm ci first, then rerun with -InitializeAndroidProject'
    } else {
        Write-Host "`nInitializing Tauri Android project..." -ForegroundColor Cyan
        & npm run tauri android init
        if ($LASTEXITCODE -ne 0) {
            Write-Check 'Android project initialization' $false "tauri android init exited with code $LASTEXITCODE"
        } else {
            $androidProject = Test-Path (Join-Path $projectRoot 'src-tauri\gen\android\gradlew.bat')
            Write-Check 'Generated Android project' $androidProject 'src-tauri\gen\android\gradlew.bat'
        }
    }
}

if ($BuildApk) {
    $hardBlockers = $script:Failures -gt 0 -or -not $nodeModules -or -not $tauriCli -or -not $androidProject
    if ($hardBlockers) {
        Write-Check 'APK build' $false 'Preflight has blockers. Fix them and rerun without guessing.'
    } else {
        Write-Host "`nBuilding ARM64 APK. This can take several minutes..." -ForegroundColor Cyan
        & npm run tauri android build -- --apk --target aarch64
        if ($LASTEXITCODE -ne 0) {
            Write-Check 'APK build' $false "tauri android build exited with code $LASTEXITCODE"
        } else {
            $apkFiles = Get-ChildItem (Join-Path $projectRoot 'src-tauri\gen\android') -Filter '*.apk' -Recurse -ErrorAction SilentlyContinue
            if ($apkFiles) {
                Write-Check 'APK artifact' $true (($apkFiles | Select-Object -ExpandProperty FullName) -join '; ')
            } else {
                Write-Check 'APK artifact' $false 'Build command succeeded but no APK was found under src-tauri\gen\android'
            }
        }
    }
}

Write-Host "`nSummary: $script:Failures failure(s), $script:Warnings warning(s)." -ForegroundColor Cyan
if ($script:Failures -gt 0) { exit 1 }
exit 0
