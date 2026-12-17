# ArchCompare: uploads the source code and creates the GitHub release.
# Run it with PUBLISH.cmd (double-click), or:
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish.ps1 -RepoDir <repo> -ReleaseDir <files>
param(
  [Parameter(Mandatory = $true)][string]$RepoDir,
  [Parameter(Mandatory = $true)][string]$ReleaseDir,
  [string]$Repo = 'janithPriyankara/ArchCompare'
)

$ErrorActionPreference = 'Continue'   # native tools report errors through exit codes
$RepoUrl = "https://github.com/$Repo.git"

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Step($n, $text) { Write-Host ''; Write-Host "[$n/6] $text" -ForegroundColor Cyan }
function Fail($text) {
  Write-Host ''
  Write-Host "STOPPED: $text" -ForegroundColor Red
  Write-Host 'Nothing else was changed. Copy the messages above if you need help.' -ForegroundColor Red
  Write-Host ''
  Read-Host 'Press Enter to close'
  exit 1
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

$RepoDir = (Resolve-Path -LiteralPath $RepoDir).Path
$ReleaseDir = (Resolve-Path -LiteralPath $ReleaseDir).Path

# ------------------------------------------------------------------ 1. files
Step 1 'Checking the release files'
$pkg = Get-Content -Raw -LiteralPath (Join-Path $RepoDir 'app\package.json') | ConvertFrom-Json
$Version = $pkg.version
$Tag = "v$Version"
$files = @(
  (Join-Path $ReleaseDir "ArchCompare-Setup-$Version.exe"),
  (Join-Path $ReleaseDir "ArchCompare-$Version-Windows-x64-portable.zip"),
  (Join-Path $ReleaseDir 'SHA256SUMS.txt')
)
$notes = Join-Path $ReleaseDir 'RELEASE_NOTES.md'
foreach ($f in $files + @($notes)) {
  if (-not (Test-Path -LiteralPath $f)) { Fail "Missing file: $f" }
}
foreach ($line in Get-Content -LiteralPath (Join-Path $ReleaseDir 'SHA256SUMS.txt')) {
  if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
    $expected = $Matches[1].ToLower(); $name = $Matches[2].Trim()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $ReleaseDir $name)).Hash.ToLower()
    if ($actual -ne $expected) { Fail "Checksum mismatch for $name (the file is damaged or a different build). Download the package again." }
    Say "  OK  $name"
  }
}
Say "  Version: $Version   Tag: $Tag"

# ------------------------------------------------------------------ 2. tools
Step 2 'Checking Git and the GitHub CLI'
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Say '  Git is not installed. Installing it with winget...' Yellow
  winget install --id Git.Git -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'Git could not be installed. Install it from git-scm.com and run PUBLISH again.' }
}
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  Say '  GitHub CLI is not installed. Installing it with winget...' Yellow
  winget install --id GitHub.cli -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Fail 'GitHub CLI could not be installed. Install it from cli.github.com and run PUBLISH again.' }
}
Say ('  ' + (git --version))
Say ('  ' + ((gh --version) | Select-Object -First 1))

# ------------------------------------------------------------------ 3. sign in
Step 3 'Signing in to GitHub'
gh auth status -h github.com 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
  Say '  A browser window will open. Copy the one-time code shown here, paste it there and approve.' Yellow
  gh auth login -h github.com -p https -w
  if ($LASTEXITCODE -ne 0) { Fail 'GitHub sign-in did not complete.' }
}
gh auth setup-git -h github.com | Out-Null
$me = (gh api user --jq .login 2>$null)
Say "  Signed in as: $me"
gh repo view $Repo --json name 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "The repository $Repo was not found or this account cannot access it. Create it on github.com first (empty, no README) or sign in with the right account (gh auth logout, then run PUBLISH again)." }

# ------------------------------------------------------------------ 4. code
Step 4 'Uploading the source code'
Set-Location -LiteralPath $RepoDir
git config --global --add safe.directory ($RepoDir -replace '\\', '/') 2>$null
git rev-parse --verify $Tag 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "The repository folder does not contain tag $Tag." }

$remotes = @(git remote)
if ($remotes -contains 'origin') { git remote set-url origin $RepoUrl } else { git remote add origin $RepoUrl }

$remoteMain = (git ls-remote --heads origin main) | Select-Object -First 1
if ($LASTEXITCODE -ne 0) { Fail 'Could not contact GitHub. Check the internet connection and try again.' }

$force = $false
if ($remoteMain) {
  git fetch origin main --tags --force
  if ($LASTEXITCODE -ne 0) { Fail 'Could not download the current state of the GitHub repository.' }
  git merge-base --is-ancestor origin/main HEAD
  if ($LASTEXITCODE -ne 0) {
    Say ''
    Say '  GitHub already has different commits on main that are not part of this release:' Yellow
    git log --oneline -n 10 origin/main
    Say ''
    $answer = Read-Host '  Replace them with this code? Type YES to replace, anything else to stop'
    if ($answer -ne 'YES') { Fail 'Stopped without changing GitHub.' }
    $force = $true
  } else {
    Say '  GitHub is behind this release; adding the new commits.'
  }
} else {
  Say '  The GitHub repository is empty; uploading everything.'
}

if ($force) { git push --force-with-lease=main:origin/main -u origin main }
else { git push -u origin main }
if ($LASTEXITCODE -ne 0) { Fail 'Uploading the code failed.' }

# Tags: push all, replacing any tag with the same name that points elsewhere.
git push origin --tags --force
if ($LASTEXITCODE -ne 0) { Fail 'Uploading the version tags failed.' }
Say '  Code and tags uploaded.' Green

# ------------------------------------------------------------------ 5. release
Step 5 "Creating the release $Tag"
gh release view $Tag --repo $Repo --json tagName 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) {
  Say '  The release already exists; replacing its files and notes.'
  gh release upload $Tag @files --repo $Repo --clobber
  if ($LASTEXITCODE -ne 0) { Fail 'Uploading the release files failed.' }
  gh release edit $Tag --repo $Repo --title "ArchCompare $Version" --notes-file $notes --latest
  if ($LASTEXITCODE -ne 0) { Fail 'Updating the release notes failed.' }
} else {
  gh release create $Tag @files --repo $Repo --title "ArchCompare $Version" --notes-file $notes --verify-tag --latest
  if ($LASTEXITCODE -ne 0) { Fail 'Creating the release failed.' }
}

# ------------------------------------------------------------------ 6. verify
Step 6 'Checking the result on GitHub'
$assets = @(gh release view $Tag --repo $Repo --json assets --jq '.assets[].name')
foreach ($f in $files) {
  $n = Split-Path $f -Leaf
  if ($assets -contains $n) { Say "  OK  $n" } else { Fail "The release is missing $n." }
}
$url = "https://github.com/$Repo/releases/tag/$Tag"
Write-Host ''
Write-Host "DONE. ArchCompare $Version is published:" -ForegroundColor Green
Write-Host "  $url" -ForegroundColor Green
Write-Host "  Share this link with users: https://github.com/$Repo/releases/latest" -ForegroundColor Green
Write-Host ''
Start-Process $url
Read-Host 'Press Enter to close'
