# Private releases from a public repository

Public CI uses hosted runners and synthetic data. The release workflow records approval of an exact revision. A trusted Windows workstation performs the actual upload and promotion. A green approval job alone does not mean traffic has switched. Never attach a persistent self-hosted runner to the public repo or store a shared Cloudflare credential in GitHub.

## Set up once

1. Use the README for a new installation. This release path updates one existing Worker with one active version. It leaves routes, schedules, D1 data and runtime secrets in place. Handle schema, route and configuration changes separately.
2. Protect main with required pull requests and the `verify` check. Limit the GitHub environment named `production` to main, require the designated reviewer and disable administrator bypass. Leave its secrets empty. A solo maintainer needs permission to approve their own dispatch.
3. Install Git, GitHub CLI, PowerShell 7.4+ and Node 24. Use a trusted account and local drive. Keep the release profile outside all checkouts and backups that can be made public. It is encrypted for this Windows user on this machine. Save a separate secure recovery copy of your own configuration.
4. Prepare a trusted private Wrangler TOML with only deployment settings, the existing D1 binding and exact current variables. Leave credentials in Worker secret bindings. Use your own values for the placeholders below. Include any additional required variables in the checks.

```powershell
$profilePath = Join-Path $env:LOCALAPPDATA 'calendar-release.xml'
@{
  repository = 'owner/repository'
  reviewer = 'github-login'
  account = 'cloudflare-account-id'
  worker = 'worker-name'
  config = Get-Content -LiteralPath 'wrangler.toml' -Raw
  required = @{ X_AUTH_ENABLED = 'true'; X_AUTH_ISSUER = 'https://auth.example.com/api/auth' }
} | ConvertTo-Json | ConvertTo-SecureString -AsPlainText -Force |
  Export-Clixml -LiteralPath $profilePath -NoClobber
```

## Release

Review changes including workflows, dependencies and this script before merging. From a clean checkout of the reviewed main commit, run the following in a fresh PowerShell process. Use the full 40-character SHA. The default operation builds a temporary archive and runs Wrangler locally without uploading.

```powershell
$release = @{ Repository = 'owner/repository'; Commit = 'reviewed-sha'; ProfilePath = $profilePath }
./scripts/release.ps1 @release
```

Run **Approve release** on main and approve the environment for the same SHA. Record the workflow run ID and the full currently active Worker version ID. Load a restricted deployment token into the process variable `CLOUDFLARE_API_TOKEN` using your local credential manager. Keep it out of command arguments. Use a fresh dispatch for every release.

```powershell
./scripts/release.ps1 @release -RunId 12345 -PreviousVersion 'current-version-uuid' -Publish
```

The script checks main, the push verification and the reviewer's approval. It checks the current deployment, compares dry-run and uploaded bundle hashes, validates the previous bindings and records both version IDs in an encrypted file next to the profile before promotion. Do not run concurrent deployments.

Check public health, anonymous dashboard redirects, owner and restricted behavior, scheduled sync, calendar count and confirmed notifications. If a deployment fails, first check which version is active. If a rollback is needed, restore the recorded previous version at 100% through the Cloudflare dashboard and repeat those checks. Worker rollback cannot reverse database changes.
