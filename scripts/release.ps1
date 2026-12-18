#requires -Version 7.4
# Run only from a reviewed, clean checkout on a trusted Windows workstation.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$')][string]$Repository,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
  [Parameter(Mandatory)][string]$ProfilePath,
  [long]$RunId,
  [guid]$PreviousVersion,
  [switch]$Publish
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path $PSScriptRoot
Set-Location -LiteralPath $root

function Get-RepositoryData([string]$Path) {
  gh api "repos/$Repository/$Path" | ConvertFrom-Json
}

function Confirm-Approval {
  $branch = Get-RepositoryData 'branches/main'
  $run = Get-RepositoryData "actions/runs/$RunId"
  $checks = Get-RepositoryData "actions/workflows/verify.yml/runs?branch=main&event=push&head_sha=$Commit"
  $reviews = Get-RepositoryData "actions/runs/$RunId/approvals"
  $passed = $reviews | Where-Object {
    $_.state -eq 'approved' -and $_.environments.name -contains 'production' -and
    $_.user.login -eq $profileData.reviewer
  }
  if (!$branch.protected -or $branch.commit.sha -ne $Commit -or
      $run.head_sha -ne $Commit -or $run.head_branch -ne 'main' -or
      $run.path -ne '.github/workflows/release.yml' -or
      $run.event -ne 'workflow_dispatch' -or $run.run_attempt -ne 1 -or
      $run.conclusion -ne 'success' -or !$passed -or
      $checks.workflow_runs[0].conclusion -ne 'success') {
    throw 'Expected an approved first run for the current verified main commit.'
  }
}

function Get-WorkerData([string]$Path) {
  $uri = "https://api.cloudflare.com/client/v4/accounts/$($profileData.account)/workers/scripts/$($profileData.worker)/$Path"
  try {
    $response = Invoke-RestMethod $uri -Headers @{ Authorization = "Bearer $credential" }
    if (!$response.success) { throw }
    return $response.result
  } catch { throw 'Could not confirm Worker settings.' }
}

function Confirm-Version([string]$Expected) {
  $versions = (Get-WorkerData 'deployments').deployments[0].versions
  if ($versions.Count -ne 1 -or $versions[0].percentage -ne 100 -or $versions[0].version_id -ne $Expected) {
    throw 'Unexpected deployment. Inspect the current version before proceeding.'
  }
}

function Invoke-PrivateWrangler {
  # Never stream binding values or Wrangler output to the console.
  try { return (node node_modules/wrangler/bin/wrangler.js @args 2>&1 | Out-String) }
  catch { throw 'Wrangler failed. Verify deployment state before retrying.' }
}

if (!$IsWindows -or (git rev-parse HEAD) -ne $Commit -or (git status --porcelain)) {
  throw 'Use a clean Windows checkout at the reviewed commit.'
}
$credential = $env:CLOUDFLARE_API_TOKEN
Remove-Item Env:CLOUDFLARE_API_TOKEN -ErrorAction SilentlyContinue
$ProfilePath = (Resolve-Path -LiteralPath $ProfilePath).Path
$profileData = [Net.NetworkCredential]::new('', (Import-Clixml -LiteralPath $ProfilePath)).Password |
  ConvertFrom-Json -AsHashtable
if ($profileData.repository -ne $Repository -or $profileData.worker -notmatch '^[a-z0-9-]+$' -or
    $profileData.account -notmatch '^[a-f0-9]{32}$') { throw 'Incorrect release profile.' }
if ($Publish) {
  if (!$RunId -or !$PreviousVersion -or !$credential) { throw 'Missing approval, rollback version or credential.' }
  Confirm-Approval
  Confirm-Version $PreviousVersion
  $before = (Get-WorkerData "versions/$PreviousVersion").resources.bindings
}
$stage = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))
Push-Location -LiteralPath $stage.FullName
try {
  git -C $root archive --format=zip "--output=$($stage.FullName)\source.zip" $Commit
  Expand-Archive -LiteralPath source.zip -DestinationPath .
  if ([int](node -p "process.versions.node.split('.')[0]") -lt 24) { throw 'Node 24 or newer is required.' }
  $npmCli = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm/bin/npm-cli.js'
  node $npmCli ci --ignore-scripts --no-audit --no-fund
  $toml = $profileData.config
  if ($toml -notmatch ('(?m)^name\s*=\s*"' + [regex]::Escape($profileData.worker) + '"\s*$')) {
    throw 'Worker name mismatch.'
  }
  Set-Content -LiteralPath wrangler.toml -Value $toml -Encoding utf8NoBOM
  $env:CLOUDFLARE_ACCOUNT_ID = $profileData.account
  $env:WRANGLER_SEND_METRICS = 'false'
  $env:NO_COLOR = '1'
  $env:WRANGLER_LOG_PATH = Join-Path $stage.FullName 'wrangler.log'
  $null = Invoke-PrivateWrangler versions upload --dry-run --outdir checked
  Write-Host "Compiled $Commit with the private configuration."
  if (!$Publish) { return }

  Confirm-Approval
  Confirm-Version $PreviousVersion
  $env:CLOUDFLARE_API_TOKEN = $credential
  $upload = Invoke-PrivateWrangler versions upload --outdir uploaded --message "Release $Commit"
  if ($upload -notmatch 'Worker Version ID:\s*([a-f0-9-]{36})') { throw 'Upload unconfirmed.' }
  $next = [guid]$Matches[1]
  if ((Get-FileHash checked/index.js).Hash -ne (Get-FileHash uploaded/index.js).Hash) {
    throw 'Uploaded bundle differs from the dry run.'
  }
  $after = (Get-WorkerData "versions/$next").resources.bindings
  foreach ($binding in $before) {
    $match = $after | Where-Object { $_.name -ceq $binding.name -and $_.type -eq $binding.type }
    if (!$match -or ($binding.type -eq 'd1' -and $match.id -ne $binding.id) -or
        ($binding.type -eq 'plain_text' -and $match.text -cne $binding.text)) {
      throw 'Unexpected binding change. Version remains inactive.'
    }
  }
  foreach ($item in $profileData.required.GetEnumerator()) {
    if (!($after | Where-Object { $_.name -ceq $item.Key -and $_.text -ceq $item.Value })) {
      throw 'Missing required setting. Version remains inactive.'
    }
  }
  $record = @{ revision=$Commit; approval=$RunId; previous="$PreviousVersion"; version="$next";
    bundle=(Get-FileHash uploaded/index.js).Hash; timestamp=[datetime]::UtcNow } | ConvertTo-Json
  ConvertTo-SecureString $record -AsPlainText -Force |
    Export-Clixml -LiteralPath "$ProfilePath.$RunId.xml" -NoClobber
  Confirm-Approval
  Confirm-Version $PreviousVersion
  $null = Invoke-PrivateWrangler versions deploy "$next@100%" -y --message "Release $Commit"
  Confirm-Version $next
  Write-Host "Confirmed deployment of $Commit. Check the application and synchronization."
} finally {
  Remove-Item Env:CLOUDFLARE_API_TOKEN -ErrorAction SilentlyContinue
  Pop-Location
  $target = (Resolve-Path -LiteralPath $stage.FullName).Path
  if ((Split-Path $target) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and
      (Split-Path $target -Leaf) -match '^[a-f0-9-]{36}$') {
    Remove-Item -LiteralPath $target -Recurse -Force
  }
}
