<#
.SYNOPSIS
    Dataverse Open Tools — Zero-Install PowerShell Local Dev Server & Dataverse Auth Proxy
.DESCRIPTION
    Serves index.html, dvot_host.html, and tools/dvot_*.html on http://127.0.0.1:8787
    and proxies /api/data/* requests to Dataverse using locally acquired OAuth Bearer tokens
    (`pac auth token`, `az account get-access-token`, or $env:DV_TOKEN).
.EXAMPLE
    .\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com
.EXAMPLE
    .\dev-server\dev-server.ps1 -LocalOnly
#>
[CmdletBinding()]
param(
    [Alias('EnvUrl')]
    [string]$Env = '',
    [string]$Config = $(if ($env:DV_CONFIG) { $env:DV_CONFIG } else { '' }),
    [int]$Port = 0,
    [ValidateSet('', 'auto', 'oauth', 'login', 'interactive', 'device', 'devicecode', 'pac', 'az', 'env', 'config')]
    [string]$Auth = $(if ($env:DV_AUTH_MODE) { '' } else { '' }),
    [string]$ClientId = '',
    [string]$Tenant = '',
    [ValidateSet('', 'api', 'all', 'quiet')]
    [string]$LogMode = '',
    [switch]$Quiet,
    [switch]$LocalOnly,
    [switch]$ReadOnly,
    [string]$Policy = '',
    [string[]]$AllowOrigin = @(),
    [switch]$BuildManifest,
    [switch]$BuildBundle,
    [string]$BundleOut = '',
    [switch]$Uncompressed,
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Parse POSIX-style (--env, --port, ...) flags for parity with Node & .NET CLIs
if ($ExtraArgs) {
    for ($i = 0; $i -lt $ExtraArgs.Count; $i++) {
        $a = $ExtraArgs[$i]
        if ($a -in @('--help', '-h')) { $Help = $true }
        elseif ($a -eq '--local-only') { $LocalOnly = $true }
        elseif ($a -eq '--read-only') { $ReadOnly = $true }
        elseif ($a -eq '--policy' -and ($i + 1) -lt $ExtraArgs.Count) { $Policy = $ExtraArgs[++$i].Trim().ToLowerInvariant() }
        elseif ($a.StartsWith('--policy=')) { $Policy = $a.Substring(9).Trim().ToLowerInvariant() }
        elseif ($a -eq '--allow-origin' -and ($i + 1) -lt $ExtraArgs.Count) { $AllowOrigin += @($ExtraArgs[++$i] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
        elseif ($a.StartsWith('--allow-origin=')) { $AllowOrigin += @($a.Substring(15) -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
        elseif ($a -eq '--build-manifest') { $BuildManifest = $true }
        elseif ($a -eq '--build-bundle') {
            $BuildBundle = $true
            if (($i + 1) -lt $ExtraArgs.Count -and -not $ExtraArgs[$i + 1].StartsWith('--')) { $BundleOut = $ExtraArgs[++$i] }
        }
        elseif ($a.StartsWith('--build-bundle=')) { $BuildBundle = $true; $BundleOut = $a.Substring(15) }
        elseif ($a -in @('--uncompressed', '--no-compress')) { $Uncompressed = $true }
        elseif ($a -eq '--config' -and ($i + 1) -lt $ExtraArgs.Count) { $Config = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--config=')) { $Config = $a.Substring(9) }
        elseif ($a -eq '--env' -and ($i + 1) -lt $ExtraArgs.Count) { $Env = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--env=')) { $Env = $a.Substring(6) }
        elseif ($a -eq '--port' -and ($i + 1) -lt $ExtraArgs.Count) { $Port = [int]$ExtraArgs[++$i] }
        elseif ($a.StartsWith('--port=')) { $Port = [int]$a.Substring(7) }
        elseif ($a -eq '--auth' -and ($i + 1) -lt $ExtraArgs.Count) { $Auth = $ExtraArgs[++$i].ToLowerInvariant() }
        elseif ($a.StartsWith('--auth=')) { $Auth = $a.Substring(7).ToLowerInvariant() }
        elseif ($a -eq '--client-id' -and ($i + 1) -lt $ExtraArgs.Count) { $ClientId = $ExtraArgs[++$i].Trim() }
        elseif ($a.StartsWith('--client-id=')) { $ClientId = $a.Substring(12).Trim() }
        elseif (($a -eq '--tenant' -or $a -eq '--tenant-id') -and ($i + 1) -lt $ExtraArgs.Count) { $Tenant = $ExtraArgs[++$i].Trim() }
        elseif ($a.StartsWith('--tenant=')) { $Tenant = $a.Substring(9).Trim() }
        elseif ($a.StartsWith('--tenant-id=')) { $Tenant = $a.Substring(12).Trim() }
        elseif ($a -in @('--verbose', '-v')) { $LogMode = 'all' }
        elseif ($a -in @('--quiet', '-q')) { $Quiet = $true; $LogMode = 'quiet' }
        elseif ($a -eq '--log' -and ($i + 1) -lt $ExtraArgs.Count) { $LogMode = $ExtraArgs[++$i].ToLowerInvariant() }
        elseif ($a.StartsWith('--log=')) { $LogMode = $a.Substring(6).ToLowerInvariant() }
    }
}

if ($Help) {
    Write-Host @"
Dataverse Open Tools — PowerShell Local Dev Server & Auth Proxy

Usage:
  .\dev-server\dev-server.ps1 [-Env <url|profile>] [-Config dev-server.config.json] [-Port 8787] [-Auth auto|oauth|device|pac|az|env|config] [-Verbose|-Quiet] [-LocalOnly]

Options:
  -Env <val>        Target Dataverse org URL or named environment in dev-server.config.json (auto-detected via active PAC profile if omitted)
  -Config <path>    Path to JSON environment config (default: ./dev-server.config.json or dev-server/dev-server.config.json)
  -Port <num>       Local HTTP port (default: 8787)
  -Auth <mode>      Token source: auto (default), oauth/login (browser PKCE), device (headless code), pac, az, config (JSON token), or env (DV_TOKEN)
  -ClientId <id>    Custom Microsoft Entra application (client) ID for OAuth/device flows (optional)
  -Tenant <id>      Entra tenant ID or domain for OAuth/device flows (default: organizations)
  -Policy <mode>    Server-side floor: audit, safe, strict, or read-only (overrides browser downgrade)
  -ReadOnly         Block all mutating Dataverse API requests (POST/PATCH/PUT/DELETE) at proxy
  -AllowOrigin      Allowed browser Origin(s), comma-separated (default: localhost, 127.0.0.1, dataverseopentools.github.io)
  -LogMode <mode>   Request logging: api (default, /api/data/* only), all (-Verbose), or quiet (-Quiet)
  -Verbose / -Quiet Log all requests including static files (-Verbose) or errors only (-Quiet)
  -LocalOnly        Serve local HTML tools without proxying Dataverse API calls
  -BuildManifest    Regenerate tools/manifest.json from tools/dvot_*.html and exit
  -BuildBundle      Generate a gzip-compressed tool bundle HTML (default: dist/dvot_bundle_all.html)
  -Uncompressed     Emit plain uncompressed JSON inside -BuildBundle instead of gzip
"@
    exit 0
}

Add-Type -AssemblyName System.Net.Http
try {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
} catch {}

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ToolsDir = Join-Path $RootDir 'tools'
$Script:DefaultEntraClientId = '51f81489-12ee-4a9e-aaae-a2591f45987d'
$Script:DefaultEntraTenant = 'organizations'
$Script:TokenTtlSeconds = 40 * 60
$Script:CachedToken = $null
$Script:PendingAuth = $null
$Script:UserOAuthActive = $false
$Script:OAuthSync = $null
$Script:OAuthBg = $null
$Script:ConfigToken = ''
$Script:LoadedConfigPath = ''
$Script:ActiveEnvName = ''
$Script:EntraClientId = $Script:DefaultEntraClientId
$Script:EntraTenantId = $Script:DefaultEntraTenant

function Normalize-EnvUrl([string]$Raw) {
    $s = if ($Raw) { $Raw.Trim() } else { '' }
    if (-not $s) { return '' }
    if ($s -notmatch '^https?://') { $s = "https://$s" }
    try {
        return ([System.Uri]$s).GetLeftPart([System.UriPartial]::Authority)
    } catch {
        return $s.TrimEnd('/')
    }
}

function Resolve-PacExecutable {
    $cmd = Get-Command pac -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @()
    $appData = [Environment]::GetFolderPath('ApplicationData')
    $homeDir = [Environment]::GetFolderPath('UserProfile')
    if ($appData) {
        $candidates += (Join-Path $appData 'Code\User\globalStorage\microsoft-isvexptools.powerplatform-vscode\pac\tools\pac.exe')
        $candidates += (Join-Path $appData 'Code - Insiders\User\globalStorage\microsoft-isvexptools.powerplatform-vscode\pac\tools\pac.exe')
        $candidates += (Join-Path $appData 'Code/User/globalStorage/microsoft-isvexptools.powerplatform-vscode/pac/tools/pac')
    }
    if ($homeDir) {
        $candidates += (Join-Path $homeDir '.dotnet/tools/pac')
        $candidates += (Join-Path $homeDir '.dotnet\tools\pac.exe')
    }
    foreach ($c in $candidates) {
        if ($c -and [System.IO.File]::Exists($c)) { return $c }
    }
    return 'pac'
}

function Detect-PacOrgUrl {
    try {
        $pacExe = Resolve-PacExecutable
        $urlPattern = 'https://[a-zA-Z0-9.-]+\.(?:dynamics\.com|dynamics\.cn|microsoftdynamics\.us|appsplatform\.us)'
        $listOut = ((& $pacExe auth list 2>&1 | Out-String) -replace '\x1B\[[0-9;]*[A-Za-z]', '')
        if ($LASTEXITCODE -eq 0) {
            foreach ($line in ($listOut -split "`r?`n")) {
                if ($line -match '^\s*\[\d+\]\s+\*' -and $line -match $urlPattern) {
                    return $Matches[0].TrimEnd('/')
                }
            }
        }
        $out = ((& $pacExe org who 2>&1 | Out-String) -replace '\x1B\[[0-9;]*[A-Za-z]', '')
        if ($LASTEXITCODE -eq 0 -and $out -match $urlPattern) {
            return $Matches[0].TrimEnd('/')
        }
    } catch {}
    return ''
}

function Extract-JwtFromOutput([string]$Raw) {
    $clean = if ($Raw) { ($Raw -replace '\x1B\[[0-9;]*[A-Za-z]', '') } else { '' }
    $ms = [regex]::Matches($clean, 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+')
    if ($ms.Count -gt 0) { return $ms[$ms.Count - 1].Value }
    $lines = $clean -split "`r?`n" | ForEach-Object { "$_".Trim() } | Where-Object { $_ }
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        $ln = $lines[$i]
        if ($ln -notmatch '\s' -and $ln.Length -gt 40 -and ($ln -split '\.').Count -eq 3) { return $ln }
    }
    return ''
}

function Normalize-AudTarget([string]$Raw) {
    $s = if ($Raw) { $Raw.Trim().TrimEnd('/').ToLowerInvariant() } else { '' }
    if (-not $s) { return '' }
    if ($s -match '^https?://') {
        try { return ([System.Uri]$s).GetLeftPart([System.UriPartial]::Authority).ToLowerInvariant() } catch { return $s }
    }
    return $s
}

function Validate-JwtForDataverse([string]$Token, [string]$EnvUrl, [string]$SourceLabel = 'token') {
    $parts = ($Token.Trim() -split '\.')
    if ($parts.Count -ne 3) { return @{ Ok = $true; Aud = ''; Reason = '' } }
    $claims = $null
    try {
        $b64 = $parts[1].Replace('-', '+').Replace('_', '/')
        switch ($b64.Length % 4) { 2 { $b64 += '==' } 3 { $b64 += '=' } }
        $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
        $claims = $json | ConvertFrom-Json
    } catch {
        return @{ Ok = $true; Aud = ''; Reason = '' }
    }
    if (-not $claims) { return @{ Ok = $true; Aud = ''; Reason = '' } }

    if ($claims.PSObject.Properties['exp'] -and $null -ne $claims.exp) {
        try {
            $expSec = [long]$claims.exp
            $expTime = [DateTimeOffset]::FromUnixTimeSeconds($expSec)
            if ($expTime -le [DateTimeOffset]::UtcNow.AddSeconds(15)) {
                $expAud = if ($claims.PSObject.Properties['aud'] -and $claims.aud) { [string]$claims.aud } else { '' }
                $hintEnv = if ($EnvUrl) { $EnvUrl } else { 'https://yourorg.crm.dynamics.com' }
                return @{ Ok = $false; Aud = $expAud; Reason = "Token from $SourceLabel expired at $($expTime.ToString('O')). Re-authenticate (``pac auth create --environment $hintEnv`` or ``az login``)." }
            }
        } catch {}
    }

    $rawAuds = @()
    if ($claims.PSObject.Properties['aud'] -and $null -ne $claims.aud) {
        if ($claims.aud -is [System.Collections.IEnumerable] -and -not ($claims.aud -is [string])) {
            foreach ($x in $claims.aud) { if ($x) { $rawAuds += [string]$x } }
        } else {
            $rawAuds += [string]$claims.aud
        }
    }
    $joinedAud = $rawAuds -join ', '
    if ($EnvUrl -and $rawAuds.Count -gt 0) {
        $targetOrigin = Normalize-AudTarget $EnvUrl
        $matched = $false
        foreach ($a in $rawAuds) {
            $norm = Normalize-AudTarget $a
            if ($norm -eq $targetOrigin -or $norm -eq '00000007-0000-0000-c000-000000000000') { $matched = $true; break }
        }
        if (-not $matched) {
            $isPp = ($joinedAud -match '(?i)powerplatform\.com|powerapps\.com|bap\.microsoft\.com|graph\.microsoft\.com')
            $fixHint = if ($isPp) {
                "Newer PAC CLI profiles (UNIVERSAL) return a Power Platform API token ($joinedAud) from ``pac auth token`` instead of a Dataverse org token. Fix: sign in via built-in Entra OAuth (``-Auth oauth`` or ``-Auth device``), run ``az login`` with ``-Auth az``, or provide a Dataverse token in dev-server.config.json / DV_TOKEN."
            } else {
                "Switch your active PAC profile (``pac auth list`` / ``pac auth select`` / ``pac auth create --environment $EnvUrl``), use ``-Auth oauth``, or start with ``-Auth az``."
            }
            return @{ Ok = $false; Aud = $joinedAud; Reason = "Token from $SourceLabel has audience '$joinedAud' which does not match target Dataverse URL '$EnvUrl'. $fixHint" }
        }
    }
    return @{ Ok = $true; Aud = $joinedAud; Reason = '' }
}

function Clean-BearerToken([string]$Raw) {
    if (-not $Raw) { return '' }
    return ($Raw.Trim() -replace '^(?i)Bearer\s+', '')
}

function Test-PkceAuthMode([string]$Mode) {
    return $Mode -in @('oauth', 'login', 'interactive')
}

function Test-DeviceAuthMode([string]$Mode) {
    return $Mode -in @('device', 'devicecode')
}

function ConvertTo-Base64Url([byte[]]$Bytes) {
    return ([Convert]::ToBase64String($Bytes)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Get-EntraAuthority([string]$EnvUrl, [string]$TenantId) {
    $t = if ($TenantId) { [System.Uri]::EscapeDataString($TenantId.Trim()) } else { $Script:DefaultEntraTenant }
    $authHost = 'https://login.microsoftonline.com'
    if ($EnvUrl) {
        try {
            $h = ([System.Uri]$EnvUrl).Host.ToLowerInvariant()
            if ($h.EndsWith('.dynamics.cn')) { $authHost = 'https://login.chinacloudapi.cn' }
            elseif ($h.EndsWith('.microsoftdynamics.us') -or $h.EndsWith('.appsplatform.us')) { $authHost = 'https://login.microsoftonline.us' }
        } catch {}
    }
    return "$authHost/$t"
}

function Open-SystemBrowser([string]$TargetUrl) {
    if ($env:DV_NO_BROWSER -eq '1') { return $false }
    try {
        if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Unix) {
            $uname = (& uname 2>$null | Out-String).Trim()
            if ($uname -eq 'Darwin') { Start-Process -FilePath 'open' -ArgumentList $TargetUrl | Out-Null; return $true }
            Start-Process -FilePath 'xdg-open' -ArgumentList $TargetUrl | Out-Null
            return $true
        }
        Start-Process -FilePath $TargetUrl | Out-Null
        return $true
    } catch { return $false }
}

function Invoke-OAuthFormPost([string]$Url, [hashtable]$FormFields) {
    $pairs = @()
    foreach ($k in $FormFields.Keys) {
        $pairs += "$([System.Uri]::EscapeDataString([string]$k))=$([System.Uri]::EscapeDataString([string]$FormFields[$k]))"
    }
    $bodyStr = $pairs -join '&'
    $reqMsg = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::Post, $Url)
    $reqMsg.Content = New-Object System.Net.Http.StringContent ($bodyStr, [System.Text.Encoding]::UTF8, 'application/x-www-form-urlencoded')
    $reqMsg.Headers.Accept.Add((New-Object System.Net.Http.Headers.MediaTypeWithQualityHeaderValue 'application/json'))
    try {
        $resp = $Script:HttpClient.SendAsync($reqMsg).GetAwaiter().GetResult()
        $text = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $jsonObj = $null
        try { $jsonObj = $text | ConvertFrom-Json } catch {}
        return @{ Status = [int]$resp.StatusCode; Json = $jsonObj; Raw = $text }
    } finally {
        $reqMsg.Dispose()
    }
}

function Stop-OAuthBackground {
    if ($Script:OAuthSync) {
        $Script:OAuthSync.Stop = $true
        try { if ($Script:OAuthSync.Listener) { $Script:OAuthSync.Listener.Stop() } } catch {}
        try { if ($Script:OAuthSync.Listener6) { $Script:OAuthSync.Listener6.Stop() } } catch {}
    }
    if ($Script:OAuthBg) {
        try { $Script:OAuthBg.Ps.Stop() } catch {}
        try { $Script:OAuthBg.Ps.Dispose() } catch {}
        $Script:OAuthBg = $null
    }
}

function Sync-OAuthBackgroundState([string]$EnvUrl) {
    if (-not $Script:OAuthSync) { return }
    if ($Script:OAuthSync.Done) {
        if ($Script:OAuthSync.Result) {
            $r = $Script:OAuthSync.Result
            $chk = Validate-JwtForDataverse $r.AccessToken $EnvUrl $r.Source
            if ($chk.Ok) {
                $prevRef = if ($Script:CachedToken -and $Script:CachedToken.ContainsKey('RefreshToken')) { $Script:CachedToken.RefreshToken } else { '' }
                $Script:CachedToken = @{
                    Value        = $r.AccessToken
                    RefreshToken = if ($r.RefreshToken) { $r.RefreshToken } else { $prevRef }
                    Source       = $r.Source
                    Aud          = $chk.Aud
                    FetchedAt    = [DateTimeOffset]::UtcNow
                    Authority    = $r.Authority
                    ClientId     = $r.ClientId
                    TenantId     = $r.TenantId
                }
                if ($r.UserInitiated) { $Script:UserOAuthActive = $true }
                $Script:PendingAuth = $null
                Write-Host "[dev-server] Entra OAuth sign-in succeeded ($($chk.Aud), kept in PowerShell memory only)."
            } else {
                $Script:PendingAuth = @{ flow = $Script:PendingAuth.flow; status = 'error'; error = $chk.Reason }
            }
        } elseif ($Script:OAuthSync.Error) {
            if ($Script:PendingAuth) {
                $Script:PendingAuth.status = 'error'
                $Script:PendingAuth.error = $Script:OAuthSync.Error
            }
        }
        Stop-OAuthBackground
        $Script:OAuthSync = $null
    }
}

function Invoke-OAuthRefresh([string]$EnvUrl) {
    if (-not $Script:CachedToken -or -not $Script:CachedToken.ContainsKey('RefreshToken') -or -not $Script:CachedToken.RefreshToken -or -not $EnvUrl) {
        return $null
    }
    $prev = $Script:CachedToken
    $cid = if ($prev.ClientId) { $prev.ClientId } else { $Script:EntraClientId }
    $tid = if ($prev.TenantId) { $prev.TenantId } else { $Script:EntraTenantId }
    $auth = if ($prev.Authority) { $prev.Authority } else { Get-EntraAuthority $EnvUrl $tid }
    $scope = "$(Normalize-EnvUrl $EnvUrl)/.default offline_access"
    $resp = Invoke-OAuthFormPost "$auth/oauth2/v2.0/token" @{
        client_id     = $cid
        grant_type    = 'refresh_token'
        refresh_token = $prev.RefreshToken
        scope         = $scope
    }
    if (-not $resp.Json -or -not $resp.Json.PSObject.Properties['access_token'] -or -not $resp.Json.access_token) {
        $Script:CachedToken = $null
        $desc = if ($resp.Json -and $resp.Json.PSObject.Properties['error_description']) { $resp.Json.error_description } elseif ($resp.Json -and $resp.Json.PSObject.Properties['error']) { $resp.Json.error } else { "HTTP $($resp.Status)" }
        throw "Entra OAuth refresh failed: $((([string]$desc) -split "`r?`n")[0])"
    }
    $tok = [string]$resp.Json.access_token
    $chk = Validate-JwtForDataverse $tok $EnvUrl $prev.Source
    if (-not $chk.Ok) { throw $chk.Reason }
    $newRef = if ($resp.Json.PSObject.Properties['refresh_token'] -and $resp.Json.refresh_token) { [string]$resp.Json.refresh_token } else { $prev.RefreshToken }
    return @{
        Value        = $tok
        RefreshToken = $newRef
        Source       = $prev.Source
        Aud          = $chk.Aud
        Authority    = $auth
        ClientId     = $cid
        TenantId     = $tid
    }
}

function Get-PublicAuthStatus([string]$EnvUrl, [string]$AuthMode, [bool]$IsLocalOnly) {
    Sync-OAuthBackgroundState $EnvUrl
    $valid = $false
    $src = ''
    if ($Script:CachedToken) {
        $age = ([DateTimeOffset]::UtcNow - $Script:CachedToken.FetchedAt).TotalSeconds
        if ($age -lt $Script:TokenTtlSeconds) {
            $valid = $true
            $src = [string]$Script:CachedToken.Source
        }
    }
    return @{
        authMode       = $AuthMode
        oauthSupported = (-not $IsLocalOnly) -and [bool]$EnvUrl
        authenticated  = $valid
        tokenSource    = $src
        pendingAuth    = $Script:PendingAuth
    }
}

function Start-OAuthPkceFlow([string]$EnvUrl, [bool]$OpenBrowser = $true, [bool]$UserInitiated = $false) {
    if (-not $EnvUrl) { throw 'Target Dataverse Environment URL is required for Entra OAuth sign-in.' }
    Sync-OAuthBackgroundState $EnvUrl
    if ($Script:PendingAuth -and $Script:PendingAuth.flow -eq 'pkce' -and $Script:PendingAuth.status -eq 'pending' -and $Script:OAuthBg) {
        if ($OpenBrowser -and $Script:PendingAuth.authorizeUrl) { [void](Open-SystemBrowser $Script:PendingAuth.authorizeUrl) }
        return $Script:PendingAuth
    }
    Stop-OAuthBackground

    $cid = if ($Script:EntraClientId) { $Script:EntraClientId } else { $Script:DefaultEntraClientId }
    $tid = if ($Script:EntraTenantId) { $Script:EntraTenantId } else { $Script:DefaultEntraTenant }
    $authority = Get-EntraAuthority $EnvUrl $tid
    $scope = "$(Normalize-EnvUrl $EnvUrl)/.default offline_access"

    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $vBytes = New-Object byte[] 32
    $sBytes = New-Object byte[] 16
    $rng.GetBytes($vBytes); $rng.GetBytes($sBytes)
    $rng.Dispose()
    $codeVerifier = ConvertTo-Base64Url $vBytes
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $codeChallenge = ConvertTo-Base64Url ($sha.ComputeHash([System.Text.Encoding]::ASCII.GetBytes($codeVerifier)))
    $sha.Dispose()
    $expectedState = ConvertTo-Base64Url $sBytes

    $tcp4 = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
    $tcp4.Start()
    $cbPort = ([System.Net.IPEndPoint]$tcp4.LocalEndpoint).Port
    $tcp6 = $null
    try {
        $tcp6 = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::IPv6Loopback, $cbPort)
        $tcp6.Start()
    } catch {
        try { if ($tcp6) { $tcp6.Stop() } } catch {}
        $tcp6 = $null
    }

    $redirectUri = "http://localhost:$cbPort/callback"
    $authorizeUrl = "$authority/oauth2/v2.0/authorize?client_id=$([System.Uri]::EscapeDataString($cid))&response_type=code&redirect_uri=$([System.Uri]::EscapeDataString($redirectUri))&response_mode=query&scope=$([System.Uri]::EscapeDataString($scope))&state=$([System.Uri]::EscapeDataString($expectedState))&code_challenge=$([System.Uri]::EscapeDataString($codeChallenge))&code_challenge_method=S256&prompt=select_account"

    $Script:OAuthSync = [hashtable]::Synchronized(@{
        Done      = $false
        Stop      = $false
        Result    = $null
        Error     = ''
        Listener  = $tcp4
        Listener6 = $tcp6
    })

    $ps = [PowerShell]::Create()
    [void]$ps.AddScript({
        param($Sync, $Tcp4, $Tcp6, $ExpectedState, $RedirectUri, $CodeVerifier, $Authority, $ClientId, $TenantId, $Scope, $UserInitiated)
        function Write-CbHttp($Stream, [int]$Code, [string]$Reason, [string]$BodyHtml, [string]$Ct = 'text/html; charset=utf-8') {
            $b = [System.Text.Encoding]::UTF8.GetBytes($BodyHtml)
            $h = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $Code $Reason`r`nContent-Type: $Ct`r`nContent-Length: $($b.Length)`r`nConnection: close`r`n`r`n")
            $Stream.Write($h, 0, $h.Length)
            if ($b.Length -gt 0) { $Stream.Write($b, 0, $b.Length) }
            $Stream.Flush()
        }
        try {
            $deadline = [DateTimeOffset]::UtcNow.AddMinutes(5)
            while (-not $Sync.Stop -and [DateTimeOffset]::UtcNow -lt $deadline) {
                $pending = $null
                if ($Tcp4.Pending()) { $pending = $Tcp4 }
                elseif ($Tcp6 -and $Tcp6.Pending()) { $pending = $Tcp6 }
                if (-not $pending) { Start-Sleep -Milliseconds 100; continue }
                $client = $pending.AcceptTcpClient()
                try {
                    $stream = $client.GetStream()
                    $reader = New-Object System.IO.StreamReader ($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
                    $reqLine = $reader.ReadLine()
                    if (-not $reqLine) { continue }
                    while ($reader.ReadLine()) {}
                    $parts = $reqLine -split ' '
                    $rawTarget = if ($parts.Count -ge 2) { $parts[1] } else { '/' }
                    $qIdx = $rawTarget.IndexOf('?')
                    $pathOnly = if ($qIdx -ge 0) { $rawTarget.Substring(0, $qIdx) } else { $rawTarget }
                    if ($pathOnly -ne '/callback') {
                        Write-CbHttp $stream 404 'Not Found' 'Not Found' 'text/plain; charset=utf-8'
                        continue
                    }
                    $qMap = @{}
                    if ($qIdx -ge 0) {
                        foreach ($pair in ($rawTarget.Substring($qIdx + 1) -split '&')) {
                            if (-not $pair) { continue }
                            $eq = $pair.IndexOf('=')
                            if ($eq -ge 0) {
                                $k = [System.Uri]::UnescapeDataString($pair.Substring(0, $eq).Replace('+', ' '))
                                $v = [System.Uri]::UnescapeDataString($pair.Substring($eq + 1).Replace('+', ' '))
                                $qMap[$k] = $v
                            }
                        }
                    }
                    if ($qMap.ContainsKey('error') -or -not $qMap['code'] -or $qMap['state'] -cne $ExpectedState) {
                        $errMsg = if ($qMap['error_description']) { $qMap['error_description'] } elseif ($qMap['error']) { $qMap['error'] } elseif ($qMap['state'] -cne $ExpectedState) { 'OAuth state validation failed.' } else { 'Missing authorization code.' }
                        $enc = [System.Net.WebUtility]::HtmlEncode($errMsg)
                        Write-CbHttp $stream 400 'Bad Request' "<!DOCTYPE html><html><body style='font-family:Segoe UI,sans-serif;margin:48px'><h3>Dataverse sign-in failed</h3><p>$enc</p></body></html>"
                        $Sync.Error = $errMsg
                        break
                    }
                    $http = New-Object System.Net.Http.HttpClient
                    try {
                        $bodyStr = "client_id=$([System.Uri]::EscapeDataString($ClientId))&grant_type=authorization_code&code=$([System.Uri]::EscapeDataString($qMap['code']))&redirect_uri=$([System.Uri]::EscapeDataString($RedirectUri))&code_verifier=$([System.Uri]::EscapeDataString($CodeVerifier))&scope=$([System.Uri]::EscapeDataString($Scope))"
                        $msg = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::Post, "$Authority/oauth2/v2.0/token")
                        $msg.Content = New-Object System.Net.Http.StringContent ($bodyStr, [System.Text.Encoding]::UTF8, 'application/x-www-form-urlencoded')
                        $resp = $http.SendAsync($msg).GetAwaiter().GetResult()
                        $jsonText = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                        $json = $jsonText | ConvertFrom-Json
                        if ($json -and $json.PSObject.Properties['access_token'] -and $json.access_token) {
                            Write-CbHttp $stream 200 'OK' "<!DOCTYPE html><html><body style='font-family:Segoe UI,sans-serif;margin:48px'><h3 style='color:#107c10'>Signed in to Dataverse Open Tools</h3><p>Authentication succeeded. You can close this browser tab and return to the workbench.</p></body></html>"
                            $Sync.Result = @{
                                AccessToken   = [string]$json.access_token
                                RefreshToken  = if ($json.PSObject.Properties['refresh_token'] -and $json.refresh_token) { [string]$json.refresh_token } else { '' }
                                Source        = 'Entra OAuth (browser)'
                                Authority     = $Authority
                                ClientId      = $ClientId
                                TenantId      = $TenantId
                                UserInitiated = [bool]$UserInitiated
                            }
                        } else {
                            $errMsg = if ($json -and $json.PSObject.Properties['error_description']) { [string]$json.error_description } else { "HTTP $([int]$resp.StatusCode)" }
                            $enc = [System.Net.WebUtility]::HtmlEncode($errMsg)
                            Write-CbHttp $stream 500 'Error' "<!DOCTYPE html><html><body style='font-family:Segoe UI,sans-serif;margin:48px'><h3>Dataverse sign-in failed</h3><p>$enc</p></body></html>"
                            $Sync.Error = $errMsg
                        }
                    } finally { $http.Dispose() }
                    break
                } finally { $client.Close() }
            }
            if (-not $Sync.Result -and -not $Sync.Error -and -not $Sync.Stop) {
                $Sync.Error = 'Timed out waiting for browser sign-in callback (5 min).'
            }
        } catch {
            if (-not $Sync.Stop) { $Sync.Error = $_.Exception.Message }
        } finally {
            try { $Tcp4.Stop() } catch {}
            try { if ($Tcp6) { $Tcp6.Stop() } } catch {}
            $Sync.Done = $true
        }
    })
    [void]$ps.AddArgument($Script:OAuthSync).AddArgument($tcp4).AddArgument($tcp6).AddArgument($expectedState).AddArgument($redirectUri).AddArgument($codeVerifier).AddArgument($authority).AddArgument($cid).AddArgument($tid).AddArgument($scope).AddArgument($UserInitiated)
    $ar = $ps.BeginInvoke()
    $Script:OAuthBg = @{ Ps = $ps; Handle = $ar }

    $Script:PendingAuth = @{
        flow         = 'pkce'
        status       = 'pending'
        authorizeUrl = $authorizeUrl
        message      = 'Complete Microsoft Entra sign-in in your browser, then return here.'
        error        = ''
    }
    $opened = if ($OpenBrowser) { Open-SystemBrowser $authorizeUrl } else { $false }
    Write-Host "`n[dev-server] Microsoft Entra Browser Sign-In ($EnvUrl):"
    Write-Host "  $(if ($opened) { 'Opened browser tab. If needed, open' } else { 'Open' }) URL: $authorizeUrl`n"
    return $Script:PendingAuth
}

function Start-OAuthDeviceCodeFlow([string]$EnvUrl, [bool]$UserInitiated = $false) {
    if (-not $EnvUrl) { throw 'Target Dataverse Environment URL is required for Entra Device Code sign-in.' }
    Sync-OAuthBackgroundState $EnvUrl
    if ($Script:PendingAuth -and $Script:PendingAuth.flow -eq 'device' -and $Script:PendingAuth.status -eq 'pending' -and $Script:OAuthBg) {
        return $Script:PendingAuth
    }
    Stop-OAuthBackground

    $cid = if ($Script:EntraClientId) { $Script:EntraClientId } else { $Script:DefaultEntraClientId }
    $tid = if ($Script:EntraTenantId) { $Script:EntraTenantId } else { $Script:DefaultEntraTenant }
    $authority = Get-EntraAuthority $EnvUrl $tid
    $scope = "$(Normalize-EnvUrl $EnvUrl)/.default offline_access"

    $dcResp = Invoke-OAuthFormPost "$authority/oauth2/v2.0/devicecode" @{
        client_id = $cid
        scope     = $scope
    }
    $dc = $dcResp.Json
    if (-not $dc -or -not $dc.PSObject.Properties['device_code'] -or -not $dc.PSObject.Properties['user_code']) {
        $err = if ($dc -and $dc.PSObject.Properties['error_description']) { $dc.error_description } else { "HTTP $($dcResp.Status)" }
        throw "Device code request failed: $((([string]$err) -split "`r?`n")[0])"
    }

    $verUri = if ($dc.PSObject.Properties['verification_uri'] -and $dc.verification_uri) { [string]$dc.verification_uri } else { 'https://microsoft.com/devicelogin' }
    $userCode = [string]$dc.user_code
    $msg = if ($dc.PSObject.Properties['message'] -and $dc.message) { [string]$dc.message } else { "Open $verUri and enter code $userCode." }
    $expiresSec = if ($dc.PSObject.Properties['expires_in'] -and [int]$dc.expires_in -gt 0) { [int]$dc.expires_in } else { 900 }
    $intervalSec = if ($dc.PSObject.Properties['interval'] -and [int]$dc.interval -gt 0) { [int]$dc.interval } else { 5 }

    $Script:OAuthSync = [hashtable]::Synchronized(@{ Done = $false; Stop = $false; Result = $null; Error = ''; Listener = $null; Listener6 = $null })
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript({
        param($Sync, $Authority, $ClientId, $TenantId, $DeviceCode, $ExpiresSec, $IntervalSec, $UserInitiated)
        $http = New-Object System.Net.Http.HttpClient
        try {
            $deadline = [DateTimeOffset]::UtcNow.AddSeconds($ExpiresSec)
            $delayMs = [Math]::Max(1000, $IntervalSec * 1000)
            while (-not $Sync.Stop -and [DateTimeOffset]::UtcNow -lt $deadline) {
                Start-Sleep -Milliseconds $delayMs
                if ($Sync.Stop) { break }
                $bodyStr = "grant_type=$([System.Uri]::EscapeDataString('urn:ietf:params:oauth:grant-type:device_code'))&client_id=$([System.Uri]::EscapeDataString($ClientId))&device_code=$([System.Uri]::EscapeDataString($DeviceCode))"
                $msgReq = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::Post, "$Authority/oauth2/v2.0/token")
                $msgReq.Content = New-Object System.Net.Http.StringContent ($bodyStr, [System.Text.Encoding]::UTF8, 'application/x-www-form-urlencoded')
                $resp = $http.SendAsync($msgReq).GetAwaiter().GetResult()
                $json = $null
                try { $json = ($resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()) | ConvertFrom-Json } catch {}
                if ($json -and $json.PSObject.Properties['access_token'] -and $json.access_token) {
                    $Sync.Result = @{
                        AccessToken   = [string]$json.access_token
                        RefreshToken  = if ($json.PSObject.Properties['refresh_token'] -and $json.refresh_token) { [string]$json.refresh_token } else { '' }
                        Source        = 'Entra OAuth (device code)'
                        Authority     = $Authority
                        ClientId      = $ClientId
                        TenantId      = $TenantId
                        UserInitiated = [bool]$UserInitiated
                    }
                    break
                }
                $errCode = if ($json -and $json.PSObject.Properties['error']) { [string]$json.error } else { '' }
                if ($errCode -eq 'authorization_pending') { continue }
                if ($errCode -eq 'slow_down') { $delayMs += 5000; continue }
                $Sync.Error = if ($json -and $json.PSObject.Properties['error_description']) { [string]$json.error_description } elseif ($errCode) { $errCode } else { "HTTP $([int]$resp.StatusCode)" }
                break
            }
            if (-not $Sync.Result -and -not $Sync.Error -and -not $Sync.Stop) {
                $Sync.Error = 'Device code expired before sign-in completed.'
            }
        } catch {
            if (-not $Sync.Stop) { $Sync.Error = $_.Exception.Message }
        } finally {
            $http.Dispose()
            $Sync.Done = $true
        }
    })
    [void]$ps.AddArgument($Script:OAuthSync).AddArgument($authority).AddArgument($cid).AddArgument($tid).AddArgument([string]$dc.device_code).AddArgument($expiresSec).AddArgument($intervalSec).AddArgument($UserInitiated)
    $ar = $ps.BeginInvoke()
    $Script:OAuthBg = @{ Ps = $ps; Handle = $ar }

    $Script:PendingAuth = @{
        flow            = 'device'
        status          = 'pending'
        verificationUri = $verUri
        userCode        = $userCode
        message         = $msg
        error           = ''
    }
    Write-Host "`n[dev-server] Microsoft Entra Device Code Sign-In ($EnvUrl):"
    Write-Host "  1. Open: $verUri"
    Write-Host "  2. Enter code: $userCode`n"
    return $Script:PendingAuth
}

function Start-InteractiveAuth([string]$EnvUrl, [string]$AuthMode, [string]$Flow = '', [bool]$OpenBrowser = $true, [bool]$UserInitiated = $false) {
    $chosen = if ($Flow) { $Flow } elseif (Test-DeviceAuthMode $AuthMode) { 'device' } elseif ($env:SSH_CONNECTION -and [System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Unix -and -not $env:DISPLAY -and -not $env:WAYLAND_DISPLAY) { 'device' } else { 'pkce' }
    if ($chosen -eq 'device') { return (Start-OAuthDeviceCodeFlow $EnvUrl $UserInitiated) }
    return (Start-OAuthPkceFlow $EnvUrl $OpenBrowser $UserInitiated)
}

function Reload-ConfigTokenFromDisk {
    if (-not $Script:LoadedConfigPath -or -not [System.IO.File]::Exists($Script:LoadedConfigPath)) { return $Script:ConfigToken }
    try {
        $c = ([System.IO.File]::ReadAllText($Script:LoadedConfigPath, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
        $prof = $null
        if ($Script:ActiveEnvName -and $c.PSObject.Properties['environments']) {
            $found = Find-NamedEnvironment $c.environments $Script:ActiveEnvName
            if ($found) { $prof = $found.Profile }
        }
        $tok = Get-ObjProp $prof 'token'
        if (-not $tok) { $tok = Get-ObjProp $prof 'bearerToken' }
        if (-not $tok) { $tok = Get-ObjProp $c 'token' }
        if (-not $tok) { $tok = Get-ObjProp $c 'bearerToken' }
        return (Clean-BearerToken ([string]$tok))
    } catch {
        return $Script:ConfigToken
    }
}

function Acquire-TokenFromCli([string]$EnvUrl, [string]$AuthMode, [bool]$ForceRefresh = $false) {
    $tryEnv = {
        $t = Clean-BearerToken $env:DV_TOKEN
        if (-not $t) { return $null }
        $chk = Validate-JwtForDataverse $t $EnvUrl 'DV_TOKEN env'
        if (-not $chk.Ok) { throw $chk.Reason }
        return @{ Value = $t; Source = 'DV_TOKEN env'; Aud = $chk.Aud }
    }

    $tryConfig = {
        $raw = if ($ForceRefresh) { Reload-ConfigTokenFromDisk } else { $Script:ConfigToken }
        $t = Clean-BearerToken $raw
        if (-not $t) { return $null }
        $chk = Validate-JwtForDataverse $t $EnvUrl 'dev-server.config.json token'
        if (-not $chk.Ok) { throw $chk.Reason }
        return @{ Value = $t; Source = 'dev-server.config.json token'; Aud = $chk.Aud }
    }

    $tryPac = {
        $pacExe = Resolve-PacExecutable
        $out = (& $pacExe auth token 2>&1 | Out-String)
        if ($LASTEXITCODE -ne 0) {
            $detail = $out.Trim()
            throw $(if ($detail) { "pac auth token failed ($LASTEXITCODE): $detail" } else { "pac auth token exited with $LASTEXITCODE" })
        }
        $jwt = Extract-JwtFromOutput $out
        if (-not $jwt) {
            $hintUrl = if ($EnvUrl) { $EnvUrl } else { 'https://yourorg.crm.dynamics.com' }
            throw "Could not find JWT in ``pac auth token`` output. Run ``pac auth create --environment $hintUrl`` or try ``-Auth oauth`` / ``-Auth az``."
        }
        $chk = Validate-JwtForDataverse $jwt $EnvUrl 'pac auth token'
        if (-not $chk.Ok) { throw $chk.Reason }
        return @{ Value = $jwt; Source = 'pac auth token'; Aud = $chk.Aud }
    }

    $tryAz = {
        if (-not $EnvUrl) { throw 'Environment URL is required for `az account get-access-token`.' }
        $out = (& az account get-access-token --resource $EnvUrl --query accessToken -o tsv 2>&1 | Out-String).Trim()
        $jwt = if ($LASTEXITCODE -eq 0) { Extract-JwtFromOutput $out } else { '' }
        if (-not $jwt) {
            $detail = $out.Trim()
            throw $(if ($detail) { "az account get-access-token failed: $detail" } else { 'Invalid token returned by `az`. Run `az login` first.' })
        }
        $chk = Validate-JwtForDataverse $jwt $EnvUrl 'az account get-access-token'
        if (-not $chk.Ok) { throw $chk.Reason }
        return @{ Value = $jwt; Source = 'az account get-access-token'; Aud = $chk.Aud }
    }

    if ($AuthMode -eq 'env') {
        $t = & $tryEnv
        if (-not $t) { throw 'DV_TOKEN env var is not set.' }
        return $t
    }
    if ($AuthMode -eq 'config') {
        $t = & $tryConfig
        if (-not $t) { throw 'No token/bearerToken found in JSON config.' }
        return $t
    }
    if ($AuthMode -eq 'pac') { return (& $tryPac) }
    if ($AuthMode -eq 'az') { return (& $tryAz) }
    if ((Test-PkceAuthMode $AuthMode) -or (Test-DeviceAuthMode $AuthMode)) {
        throw 'Entra OAuth sign-in is required (click "Sign in with Microsoft Entra" in the UI or restart with -Auth oauth / -Auth device).'
    }

    $envTok = & $tryEnv
    if ($envTok) { return $envTok }
    $cfgTok = & $tryConfig
    if ($cfgTok) { return $cfgTok }

    $errs = @()
    foreach ($fn in @($tryPac, $tryAz)) {
        try { return (& $fn) } catch { $errs += $_.Exception.Message }
    }
    throw "No non-interactive token source succeeded:`n  - $($errs -join "`n  - ")`n  - Built-in Entra OAuth: start with -Auth oauth / -Auth device, or click `"Sign in with Microsoft Entra`" in the workbench."
}

function Get-BearerToken([string]$EnvUrl, [string]$AuthMode, [bool]$IsLocalOnly, [bool]$ForceRefresh = $false) {
    if ($IsLocalOnly -or -not $EnvUrl) { return $null }
    Sync-OAuthBackgroundState $EnvUrl
    if (-not $ForceRefresh -and $Script:CachedToken) {
        $age = ([DateTimeOffset]::UtcNow - $Script:CachedToken.FetchedAt).TotalSeconds
        if ($age -lt $Script:TokenTtlSeconds) { return $Script:CachedToken.Value }
    }
    if ($Script:CachedToken -and $Script:CachedToken.ContainsKey('RefreshToken') -and $Script:CachedToken.RefreshToken -and ($AuthMode -eq 'auto' -or (Test-PkceAuthMode $AuthMode) -or (Test-DeviceAuthMode $AuthMode) -or $Script:UserOAuthActive)) {
        try {
            $refreshed = Invoke-OAuthRefresh $EnvUrl
            if ($refreshed) {
                $Script:CachedToken = @{
                    Value        = $refreshed.Value
                    RefreshToken = $refreshed.RefreshToken
                    Source       = $refreshed.Source
                    Aud          = $refreshed.Aud
                    FetchedAt    = [DateTimeOffset]::UtcNow
                    Authority    = $refreshed.Authority
                    ClientId     = $refreshed.ClientId
                    TenantId     = $refreshed.TenantId
                }
                return $Script:CachedToken.Value
            }
        } catch {
            if ((Test-PkceAuthMode $AuthMode) -or (Test-DeviceAuthMode $AuthMode) -or $Script:UserOAuthActive) { throw }
        }
    }
    if ($Script:UserOAuthActive -and -not $ForceRefresh -and $Script:CachedToken) { return $Script:CachedToken.Value }
    if (((Test-PkceAuthMode $AuthMode) -or (Test-DeviceAuthMode $AuthMode)) -and $Script:PendingAuth -and $Script:PendingAuth.status -eq 'pending') {
        $hint = if ($Script:PendingAuth.flow -eq 'device') { "Open $($Script:PendingAuth.verificationUri) and enter code $($Script:PendingAuth.userCode)" } else { "Complete browser login at $($Script:PendingAuth.authorizeUrl)" }
        throw "Microsoft Entra sign-in in progress ($hint)."
    }
    $acq = Acquire-TokenFromCli $EnvUrl $AuthMode $ForceRefresh
    if (-not $acq) { return $null }
    $Script:CachedToken = @{
        Value     = $acq.Value
        Source    = $acq.Source
        Aud       = $(if ($acq.ContainsKey('Aud')) { $acq.Aud } else { '' })
        FetchedAt = [DateTimeOffset]::UtcNow
    }
    return $Script:CachedToken.Value
}

function Resolve-SafeLocalFile([string]$RelName, [string]$BaseDir) {
    $pathPart = ($RelName -split '\?', 2)[0]
    $clean = [System.Uri]::UnescapeDataString($pathPart).TrimStart('/') -replace '/', [System.IO.Path]::DirectorySeparatorChar
    $fullBase = [System.IO.Path]::GetFullPath($BaseDir)
    $resolved = [System.IO.Path]::GetFullPath((Join-Path $fullBase $clean))
    $sep = [System.IO.Path]::DirectorySeparatorChar
    if (-not ($resolved.StartsWith("$fullBase$sep", [System.StringComparison]::OrdinalIgnoreCase) -or $resolved.Equals($fullBase, [System.StringComparison]::OrdinalIgnoreCase))) {
        return $null
    }
    if ([System.IO.File]::Exists($resolved)) { return $resolved }
    return $null
}

function Get-LocalToolWebResources([string]$Prefix = 'dvot_') {
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
    foreach ($dir in @($ToolsDir, $RootDir)) {
        if (-not [System.IO.Directory]::Exists($dir)) { continue }
        foreach ($f in [System.IO.Directory]::EnumerateFiles($dir, '*.html')) {
            $name = [System.IO.Path]::GetFileName($f)
            if ($name.StartsWith($Prefix, [System.StringComparison]::Ordinal) -and
                $name -ne "${Prefix}host.html" -and
                $name -ne "${Prefix}template.html") {
                [void]$seen.Add($name)
            }
        }
    }
    $sorted = $seen | Sort-Object
    $list = @()
    foreach ($n in $sorted) {
        $list += [ordered]@{
            name        = $n
            displayname = $n.Substring($Prefix.Length, $n.Length - $Prefix.Length - 5)
        }
    }
    return $list
}

function Build-ToolsManifest([string]$Prefix = 'dvot_') {
    $items = @()
    foreach ($wr in (Get-LocalToolWebResources $Prefix)) {
        $wrName = $wr.name
        $fullPath = Resolve-SafeLocalFile $wrName $ToolsDir
        if (-not $fullPath) { $fullPath = Resolve-SafeLocalFile $wrName $RootDir }
        if (-not $fullPath) { continue }
        $raw = [System.IO.File]::ReadAllText($fullPath, [System.Text.Encoding]::UTF8)
        $meta = $null
        if ($raw -match '(?si)<script[^>]+id=["'']dvopentools-manifest["''][^>]*>([\s\S]*?)<\/script>') {
            try { $meta = $Matches[1] | ConvertFrom-Json } catch {}
        }
        $fallback = $wr.displayname
        $items += [pscustomobject]@{
            wrName         = $wrName
            id             = if ($meta -and $meta.id) { $meta.id } else { $fallback.ToLowerInvariant() }
            name           = if ($meta -and $meta.name) { $meta.name } else { $fallback }
            icon           = if ($meta -and $meta.icon) { $meta.icon } else { '🔧' }
            category       = if ($meta -and $meta.category) { $meta.category } else { 'General' }
            version        = if ($meta -and $meta.version) { $meta.version } else { '1.0.0' }
            minHostVersion = if ($meta -and $meta.PSObject.Properties['minHostVersion']) { $meta.minHostVersion } else { $null }
            description    = if ($meta -and $meta.description) { $meta.description } else { '' }
            sizeBytes      = (Get-Item $fullPath).Length
        }
    }
    $sorted = $items | Sort-Object -Property category, name
    if ([System.IO.Directory]::Exists($ToolsDir)) {
        $json = ($sorted | ConvertTo-Json -Depth 10) + "`n"
        [System.IO.File]::WriteAllText((Join-Path $ToolsDir 'manifest.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
    }
    return $sorted
}

function Build-ToolsBundle([string]$OutPath = '', [string]$Prefix = 'dvot_', [bool]$Compress = $true) {
    $manifest = Build-ToolsManifest $Prefix
    $bundleTools = @()
    $rows = New-Object System.Text.StringBuilder
    foreach ($item in $manifest) {
        $fullPath = Resolve-SafeLocalFile $item.wrName $ToolsDir
        if (-not $fullPath) { $fullPath = Resolve-SafeLocalFile $item.wrName $RootDir }
        if (-not $fullPath) { continue }
        $toolHtml = [System.IO.File]::ReadAllText($fullPath, [System.Text.Encoding]::UTF8)
        $bundleTools += [pscustomobject]@{
            id             = $item.id
            wrName         = $item.wrName
            name           = $item.name
            icon           = $item.icon
            category       = $item.category
            version        = $item.version
            minHostVersion = $item.minHostVersion
            description    = $item.description
            sizeBytes      = $item.sizeBytes
            html           = $toolHtml
        }
        $escIcon = [System.Net.WebUtility]::HtmlEncode($item.icon)
        $escName = [System.Net.WebUtility]::HtmlEncode($item.name)
        $escWr   = [System.Net.WebUtility]::HtmlEncode($item.wrName)
        $escCat  = [System.Net.WebUtility]::HtmlEncode($item.category)
        $escVer  = [System.Net.WebUtility]::HtmlEncode($item.version)
        $kb      = [Math]::Round($item.sizeBytes / 1024, 1)
        [void]$rows.AppendLine("      <tr><td>$escIcon $escName</td><td><code>$escWr</code></td><td>$escCat</td><td>v$escVer</td><td>$kb KB</td></tr>")
    }
    $createdAt = [DateTimeOffset]::UtcNow.ToString('O')
    if ($Compress) {
        try { Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue } catch {}
        $innerJson = (@{ tools = @($bundleTools) } | ConvertTo-Json -Depth 10 -Compress)
        $rawBytes = [System.Text.Encoding]::UTF8.GetBytes($innerJson)
        $ms = New-Object System.IO.MemoryStream
        $gzip = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionLevel]::Optimal, $true)
        $gzip.Write($rawBytes, 0, $rawBytes.Length)
        $gzip.Dispose()
        $gzB64 = [Convert]::ToBase64String($ms.ToArray())
        $ms.Dispose()
        $payload = [ordered]@{
            bundleVersion = 2
            compression   = 'gzip'
            encoding      = 'base64'
            name          = 'Dataverse Open Tools Complete Bundle'
            createdAt     = $createdAt
            toolCount     = $bundleTools.Count
            data          = $gzB64
        }
    } else {
        $payload = [ordered]@{
            bundleVersion = 1
            name          = 'Dataverse Open Tools Complete Bundle'
            createdAt     = $createdAt
            tools         = $bundleTools
        }
    }
    $safeJson = ($payload | ConvertTo-Json -Depth 10 -Compress).Replace('<', '\u003c')
    $compNote = if ($Compress) { ' <strong>Gzip-compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code> v2025.11.1+).' } else { '' }
    $html = @"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools — Bundled Tool Pack ($($bundleTools.Count) tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>📦 Dataverse Open Tools — Bundled Tool Pack ($($bundleTools.Count) tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>.$compNote</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
$($rows.ToString())    </tbody>
  </table>
  <script type="application/json" id="dvopentools-bundle">$safeJson</script>
</body>
</html>
"@
    $resolvedOut = if ($OutPath) { [System.IO.Path]::GetFullPath((Join-Path $RootDir $OutPath)) } else { Join-Path (Join-Path $RootDir 'dist') 'dvot_bundle_all.html' }
    $outDir = [System.IO.Path]::GetDirectoryName($resolvedOut)
    if (-not [System.IO.Directory]::Exists($outDir)) { [void][System.IO.Directory]::CreateDirectory($outDir) }
    $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($html)
    [System.IO.File]::WriteAllBytes($resolvedOut, $bytes)
    return @{ OutPath = $resolvedOut; Count = $bundleTools.Count; Bytes = $bytes.Length; Compressed = $Compress }
}

function Get-MimeType([string]$FilePath) {
    switch ([System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()) {
        '.html' { return 'text/html; charset=utf-8' }
        '.htm'  { return 'text/html; charset=utf-8' }
        '.js'   { return 'application/javascript; charset=utf-8' }
        '.css'  { return 'text/css; charset=utf-8' }
        '.json' { return 'application/json; charset=utf-8' }
        '.md'   { return 'text/markdown; charset=utf-8' }
        default { return 'application/octet-stream' }
    }
}

function Test-OriginAllowed([string]$Origin, [string[]]$AllowedOrigins) {
    if (-not $Origin) { return $true }
    if ($AllowedOrigins -contains '*') { return $true }
    $norm = $Origin.Trim()
    foreach ($a in $AllowedOrigins) {
        if ($a -and $a.Trim().Equals($norm, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Apply-CorsHeaders($Req, $Res, [string[]]$AllowedOrigins) {
    $origin = $Req.Headers['Origin']
    if ($AllowedOrigins -contains '*') {
        $Res.Headers['Access-Control-Allow-Origin'] = '*'
    } elseif ($origin -and (Test-OriginAllowed $origin $AllowedOrigins)) {
        $Res.Headers['Access-Control-Allow-Origin'] = $origin
        $Res.Headers['Vary'] = 'Origin'
    }
    $Res.Headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, PUT, DELETE, OPTIONS'
    $reqHdrs = $Req.Headers['Access-Control-Request-Headers']
    $Res.Headers['Access-Control-Allow-Headers'] = if ($reqHdrs) { $reqHdrs } else { 'Content-Type, Accept, OData-MaxVersion, OData-Version, Prefer, If-Match, If-None-Match, MSCRMCallerID, CallerObjectId' }
    $Res.Headers['Access-Control-Expose-Headers'] = '*'
    $Res.Headers['Access-Control-Allow-Private-Network'] = 'true'
}

function Write-ResponseBytes($Res, [int]$StatusCode, [string]$ContentType, [byte[]]$Bytes, [string]$CacheControl = $null) {
    $Res.StatusCode = $StatusCode
    $Res.ContentType = $ContentType
    if ($CacheControl) { $Res.Headers['Cache-Control'] = $CacheControl }
    $Res.ContentLength64 = $Bytes.Length
    $Res.OutputStream.Write($Bytes, 0, $Bytes.Length)
    $Res.OutputStream.Close()
}

function Serve-LocalFile($Res, [string]$FilePath) {
    $bytes = [System.IO.File]::ReadAllBytes($FilePath)
    Write-ResponseBytes $Res 200 (Get-MimeType $FilePath) $bytes 'no-store'
}

function Read-RequestBody($Req) {
    if (-not $Req.HasEntityBody) { return [byte[]]@() }
    $ms = New-Object System.IO.MemoryStream
    try {
        $Req.InputStream.CopyTo($ms)
        return $ms.ToArray()
    } finally {
        $ms.Dispose()
    }
}

$handler = New-Object System.Net.Http.HttpClientHandler
$handler.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
$handler.AllowAutoRedirect = $false
$Script:HttpClient = New-Object System.Net.Http.HttpClient($handler)
$Script:HttpClient.Timeout = [TimeSpan]::FromSeconds(120)

function Write-HttpLog([string]$Mode, [string]$Method, [string]$RawUrl, [int]$Status, [long]$ElapsedMs, [string]$Category = 'static', [string]$Note = '') {
    $m = if ($Mode) { $Mode.Trim().ToLowerInvariant() } else { 'api' }
    $isErr = ($Status -ge 500) -or ($Category -eq 'error')
    if ($m -eq 'quiet' -and -not $isErr) { return }
    if ($m -eq 'api' -and $Category -ne 'api' -and -not $isErr) { return }
    $u = if ($RawUrl) { $RawUrl } else { '/' }
    if ($u.Length -gt 140) { $u = $u.Substring(0, 137) + '...' }
    $time = (Get-Date).ToString('HH:mm:ss')
    $meth = (if ($Method) { $Method } else { 'GET' }).PadRight(4)
    $suffix = if ($Note) { " [$Note]" } else { '' }
    Write-Host "[$time] $meth $u -> $Status ($($ElapsedMs)ms)$suffix"
}

function Invoke-DataverseProxy($Req, $Res, [string]$RawUrl, [string]$EnvUrl, [string]$AuthMode, [byte[]]$BodyBytes, [bool]$Retried = $false) {
    $Script:LastProxyNote = if ($Retried) { 'token refreshed' } else { '' }
    $token = $null
    try {
        $token = Get-BearerToken $EnvUrl $AuthMode $false $Retried
    } catch {
        $Script:LastProxyNote = 'token error'
        $errJson = (@{ error = @{ message = "Local dev-server token error: $($_.Exception.Message)" } } | ConvertTo-Json -Compress)
        Write-ResponseBytes $Res 401 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
        return
    }

    $targetUri = New-Object System.Uri((New-Object System.Uri($EnvUrl)), $RawUrl)
    $msg = New-Object System.Net.Http.HttpRequestMessage((New-Object System.Net.Http.HttpMethod($Req.HttpMethod)), $targetUri)
    try {
        $msg.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)
        [void]$msg.Headers.TryAddWithoutValidation('Accept', $(if ($Req.Headers['Accept']) { $Req.Headers['Accept'] } else { 'application/json' }))
        [void]$msg.Headers.TryAddWithoutValidation('OData-MaxVersion', $(if ($Req.Headers['OData-MaxVersion']) { $Req.Headers['OData-MaxVersion'] } else { '4.0' }))
        [void]$msg.Headers.TryAddWithoutValidation('OData-Version', $(if ($Req.Headers['OData-Version']) { $Req.Headers['OData-Version'] } else { '4.0' }))
        if ($Req.Headers['Prefer']) { [void]$msg.Headers.TryAddWithoutValidation('Prefer', $Req.Headers['Prefer']) }
        if ($Req.Headers['If-Match']) { [void]$msg.Headers.TryAddWithoutValidation('If-Match', $Req.Headers['If-Match']) }
        if ($Req.Headers['If-None-Match']) { [void]$msg.Headers.TryAddWithoutValidation('If-None-Match', $Req.Headers['If-None-Match']) }
        if ($Req.Headers['MSCRMCallerID']) { [void]$msg.Headers.TryAddWithoutValidation('MSCRMCallerID', $Req.Headers['MSCRMCallerID']) }
        if ($Req.Headers['CallerObjectId']) { [void]$msg.Headers.TryAddWithoutValidation('CallerObjectId', $Req.Headers['CallerObjectId']) }

        if ($BodyBytes.Length -gt 0) {
            $msg.Content = New-Object System.Net.Http.ByteArrayContent(,$BodyBytes)
            if ($Req.ContentType) { [void]$msg.Content.Headers.TryAddWithoutValidation('Content-Type', $Req.ContentType) }
        }

        $proxyRes = $Script:HttpClient.SendAsync($msg).GetAwaiter().GetResult()
        try {
            $status = [int]$proxyRes.StatusCode
            if ($status -eq 401 -and -not $Retried) {
                Invoke-DataverseProxy $Req $Res $RawUrl $EnvUrl $AuthMode $BodyBytes $true
                return
            }

            $respBytes = $proxyRes.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
            $skipHeaders = @('connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'set-cookie', 'content-type')
            foreach ($h in $proxyRes.Headers) {
                $lk = $h.Key.ToLowerInvariant()
                if ($lk -notin $skipHeaders -and -not $lk.StartsWith('access-control-')) {
                    try { $Res.Headers[$h.Key] = ($h.Value -join ', ') } catch {}
                }
            }
            foreach ($h in $proxyRes.Content.Headers) {
                $lk = $h.Key.ToLowerInvariant()
                if ($lk -notin $skipHeaders -and -not $lk.StartsWith('access-control-')) {
                    try { $Res.Headers[$h.Key] = ($h.Value -join ', ') } catch {}
                }
            }

            $isWrDisc = ($Req.HttpMethod -ieq 'GET') -and ($RawUrl -match '/api/data/v[^/]+/webresourceset')
            if ($isWrDisc -and $status -eq 200) {
                try {
                    $parsed = ([System.Text.Encoding]::UTF8.GetString($respBytes)) | ConvertFrom-Json
                    $prefix = 'dvot_'
                    $decodedUrl = [System.Uri]::UnescapeDataString($RawUrl)
                    if ($decodedUrl -match "startswith\(name,'([^']+)'\)") { $prefix = $Matches[1] }
                    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
                    $mergedList = New-Object System.Collections.ArrayList
                    if ($parsed.PSObject.Properties['value'] -and $parsed.value) {
                        foreach ($item in $parsed.value) {
                            if ($item.PSObject.Properties['name'] -and $item.name) { [void]$seen.Add([string]$item.name) }
                            [void]$mergedList.Add($item)
                        }
                    }
                    foreach ($wr in (Get-LocalToolWebResources $prefix)) {
                        if (-not $seen.Contains($wr.name)) { [void]$mergedList.Add($wr) }
                    }
                    $parsed.value = @($mergedList)
                    $outJson = $parsed | ConvertTo-Json -Depth 15 -Compress
                    Write-ResponseBytes $Res 200 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($outJson))
                    return
                } catch {}
            }

            $ct = if ($proxyRes.Content.Headers.ContentType) { $proxyRes.Content.Headers.ContentType.ToString() } else { 'application/octet-stream' }
            if ($status -eq 401 -and $respBytes.Length -eq 0) {
                $wwwAuth = if ($proxyRes.Headers.WwwAuthenticate.Count -gt 0) { ", www-authenticate: $($proxyRes.Headers.WwwAuthenticate -join ', ')" } else { '' }
                $srcInfo = if ($Script:CachedToken -and $Script:CachedToken.Source) { $Script:CachedToken.Source } else { $AuthMode }
                $audInfo = if ($Script:CachedToken -and $Script:CachedToken.Aud) { ", aud: $($Script:CachedToken.Aud)" } else { '' }
                $msg = "Dataverse returned HTTP 401 Unauthorized (token source: $srcInfo$audInfo, target: $EnvUrl$wwwAuth). Sign in via built-in Entra OAuth (``-Auth oauth`` or click `"Sign in with Microsoft Entra`"), run ``az login`` with ``-Auth az``, or update dev-server.config.json / DV_TOKEN, then click Test & Retry Connection."
                $respBytes = [System.Text.Encoding]::UTF8.GetBytes((@{ error = @{ message = $msg } } | ConvertTo-Json -Compress))
                $ct = 'application/json; charset=utf-8'
            }
            Write-ResponseBytes $Res $status $ct $respBytes
        } finally {
            $proxyRes.Dispose()
        }
    } catch {
        $errJson = (@{ error = @{ message = "Dataverse proxy error: $($_.Exception.Message)" } } | ConvertTo-Json -Compress)
        Write-ResponseBytes $Res 502 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
    } finally {
        $msg.Dispose()
    }
}

if ($BuildManifest) {
    $built = Build-ToolsManifest
    Write-Host "[dev-server] Wrote tools/manifest.json ($($built.Count) tools)."
    exit 0
}

if ($BuildBundle) {
    $res = Build-ToolsBundle $BundleOut 'dvot_' (-not $Uncompressed)
    Write-Host "[dev-server] Wrote $($res.OutPath) ($($res.Count) tools, $([Math]::Round($res.Bytes / 1024, 1)) KB, $(if ($res.Compressed) { 'gzip' } else { 'raw' }))."
    exit 0
}

function Load-DevServerConfig([string]$ExplicitPath) {
    $candidates = @()
    if ($ExplicitPath) {
        $candidates += if ([System.IO.Path]::IsPathRooted($ExplicitPath)) { $ExplicitPath } else { Join-Path (Get-Location).Path $ExplicitPath }
    } else {
        $candidates += (Join-Path $RootDir 'dev-server.config.json')
        $candidates += (Join-Path $PSScriptRoot 'dev-server.config.json')
    }
    foreach ($c in $candidates) {
        if ([System.IO.File]::Exists($c)) {
            $parsed = ([System.IO.File]::ReadAllText($c, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
            return @{ Path = $c; Data = $parsed }
        }
    }
    if ($ExplicitPath) { throw "Config file not found: $ExplicitPath" }
    return $null
}

function Find-NamedEnvironment($EnvsObj, [string]$RawName) {
    if (-not $EnvsObj -or -not $RawName) { return $null }
    $target = $RawName.Trim()
    foreach ($prop in $EnvsObj.PSObject.Properties) {
        if ($prop.Name.Equals($target, [System.StringComparison]::OrdinalIgnoreCase) -and $prop.Value) {
            return @{ Name = $prop.Name; Profile = $prop.Value }
        }
    }
    return $null
}

function Get-ObjProp($Obj, [string]$Key) {
    if ($Obj -and $Obj.PSObject.Properties[$Key]) { return $Obj.$Key }
    return $null
}

$loadedCfg = Load-DevServerConfig $Config
$cfg = if ($loadedCfg) { $loadedCfg.Data } else { $null }
$envVarUrl = if ($env:DV_ENV_URL) { $env:DV_ENV_URL.Trim() } else { '' }
$envVarPort = if ($env:PORT -as [int]) { [int]$env:PORT } else { 0 }
$envVarAuth = if ($env:DV_AUTH_MODE) { $env:DV_AUTH_MODE.Trim().ToLowerInvariant() } else { '' }

$activeEnvName = ''
$profileObj = $null
$envsSection = Get-ObjProp $cfg 'environments'
$requestedEnv = if ($Env) { $Env.Trim() } else { $envVarUrl }

if ($requestedEnv) {
    $found = Find-NamedEnvironment $envsSection $requestedEnv
    if ($found) { $activeEnvName = $found.Name; $profileObj = $found.Profile }
} else {
    $defName = [string](Get-ObjProp $cfg 'defaultEnvironment')
    if ($defName) {
        $found = Find-NamedEnvironment $envsSection $defName
        if ($found) { $activeEnvName = $found.Name; $profileObj = $found.Profile }
    }
}

if ($profileObj) {
    $pUrl = Get-ObjProp $profileObj 'url'
    if (-not $pUrl) { $pUrl = Get-ObjProp $profileObj 'envUrl' }
    if (-not $pUrl) { $pUrl = Get-ObjProp $profileObj 'env' }
    $Env = [string]$pUrl
} elseif ($requestedEnv) {
    $Env = $requestedEnv
} else {
    $cUrl = Get-ObjProp $cfg 'envUrl'
    if (-not $cUrl) { $cUrl = Get-ObjProp $cfg 'env' }
    $Env = if ($cUrl) { [string]$cUrl } else { '' }
}

if ($Port -le 0) {
    $pPort = [int](Get-ObjProp $profileObj 'port')
    $cPort = [int](Get-ObjProp $cfg 'port')
    $Port = if ($envVarPort -gt 0) { $envVarPort } elseif ($pPort -gt 0) { $pPort } elseif ($cPort -gt 0) { $cPort } else { 8787 }
}

if (-not $Auth) {
    $pAuth = [string](Get-ObjProp $profileObj 'auth')
    $cAuth = [string](Get-ObjProp $cfg 'auth')
    $Auth = if ($envVarAuth) { $envVarAuth } elseif ($pAuth) { $pAuth.Trim().ToLowerInvariant() } elseif ($cAuth) { $cAuth.Trim().ToLowerInvariant() } else { 'auto' }
}

$envVarLog = if ($env:DV_LOG_MODE) { $env:DV_LOG_MODE.Trim().ToLowerInvariant() } else { '' }
if ($PSBoundParameters.ContainsKey('Verbose')) {
    $LogMode = 'all'
} elseif ($Quiet) {
    $LogMode = 'quiet'
} elseif (-not $LogMode) {
    $pLog = [string](Get-ObjProp $profileObj 'logMode')
    $cLog = [string](Get-ObjProp $cfg 'logMode')
    $LogMode = if ($envVarLog) { $envVarLog } elseif ($pLog) { $pLog.Trim().ToLowerInvariant() } elseif ($cLog) { $cLog.Trim().ToLowerInvariant() } else { 'api' }
}

if (-not $PSBoundParameters.ContainsKey('LocalOnly') -and -not $LocalOnly) {
    $pLocal = Get-ObjProp $profileObj 'localOnly'
    $cLocal = Get-ObjProp $cfg 'localOnly'
    if ($null -ne $pLocal) { $LocalOnly = [bool]$pLocal }
    elseif ($null -ne $cLocal) { $LocalOnly = [bool]$cLocal }
}

function Normalize-SecurityPolicy([string]$Raw) {
    $s = if ($Raw) { $Raw.Trim().ToUpperInvariant() } else { '' }
    if ($s -in @('AUDIT', 'SAFE', 'STRICT')) { return $s }
    return ''
}

function Parse-OriginsList($Val) {
    if (-not $Val) { return @() }
    $rawItems = if ($Val -is [System.Collections.IEnumerable] -and -not ($Val -is [string])) { @($Val) } else { @(([string]$Val) -split ',') }
    $out = @()
    foreach ($x in $rawItems) {
        $s = ([string]$x).Trim()
        if ($s) { $out += $s }
    }
    return $out
}

$envVarPolicy = if ($env:DV_SECURITY_POLICY) { $env:DV_SECURITY_POLICY.Trim().ToLowerInvariant() } else { '' }
$rawPolicy = if ($Policy) { $Policy } elseif ($envVarPolicy) { $envVarPolicy } else {
    $v = [string](Get-ObjProp $profileObj 'minSecurityPolicy')
    if (-not $v) { $v = [string](Get-ObjProp $profileObj 'policy') }
    if (-not $v) { $v = [string](Get-ObjProp $cfg 'minSecurityPolicy') }
    if (-not $v) { $v = [string](Get-ObjProp $cfg 'policy') }
    $v
}

if (-not $ReadOnly) {
    $envRo = if ($env:DV_READ_ONLY) { $env:DV_READ_ONLY.Trim().ToLowerInvariant() } else { '' }
    if ($envRo -in @('1', 'true', 'yes')) { $ReadOnly = $true }
    elseif ($envRo -in @('0', 'false', 'no')) { $ReadOnly = $false }
    else {
        $pRo = Get-ObjProp $profileObj 'readOnly'
        $cRo = Get-ObjProp $cfg 'readOnly'
        if ($null -ne $pRo) { $ReadOnly = [bool]$pRo }
        elseif ($null -ne $cRo) { $ReadOnly = [bool]$cRo }
    }
}
if ($rawPolicy -match '^(?i)read-?only$') { $ReadOnly = $true }

$MinSecurityPolicy = Normalize-SecurityPolicy $rawPolicy
if ($ReadOnly -and (-not $MinSecurityPolicy -or $MinSecurityPolicy -eq 'AUDIT')) {
    $MinSecurityPolicy = 'SAFE'
}

$cliOriginsList = Parse-OriginsList $AllowOrigin
$envOriginsList = Parse-OriginsList $env:DV_ALLOW_ORIGINS
$cfgOriginsList = Parse-OriginsList (Get-ObjProp $profileObj 'allowedOrigins')
if ($cfgOriginsList.Count -eq 0) { $cfgOriginsList = Parse-OriginsList (Get-ObjProp $cfg 'allowedOrigins') }
$defaultOrigins = @("http://127.0.0.1:$Port", "http://localhost:$Port", 'https://dataverseopentools.github.io')
[string[]]$AllowedOrigins = if ($cliOriginsList.Count -gt 0) { $cliOriginsList } elseif ($envOriginsList.Count -gt 0) { $envOriginsList } elseif ($cfgOriginsList.Count -gt 0) { $cfgOriginsList } else { $defaultOrigins }

$rawCfgTok = Get-ObjProp $profileObj 'token'
if (-not $rawCfgTok) { $rawCfgTok = Get-ObjProp $profileObj 'bearerToken' }
if (-not $rawCfgTok) { $rawCfgTok = Get-ObjProp $cfg 'token' }
if (-not $rawCfgTok) { $rawCfgTok = Get-ObjProp $cfg 'bearerToken' }
$Script:ConfigToken = Clean-BearerToken ([string]$rawCfgTok)
$Script:LoadedConfigPath = if ($loadedCfg) { $loadedCfg.Path } else { '' }
$Script:ActiveEnvName = $activeEnvName

$cfgClientId = [string](Get-ObjProp $profileObj 'clientId')
if (-not $cfgClientId) { $cfgClientId = [string](Get-ObjProp $cfg 'clientId') }
$cfgTenantId = [string](Get-ObjProp $profileObj 'tenantId')
if (-not $cfgTenantId) { $cfgTenantId = [string](Get-ObjProp $cfg 'tenantId') }
$Script:EntraClientId = if ($ClientId) { $ClientId } elseif ($env:DV_CLIENT_ID) { $env:DV_CLIENT_ID.Trim() } elseif ($cfgClientId) { $cfgClientId.Trim() } else { $Script:DefaultEntraClientId }
$Script:EntraTenantId = if ($Tenant) { $Tenant } elseif ($env:DV_TENANT_ID) { $env:DV_TENANT_ID.Trim() } elseif ($cfgTenantId) { $cfgTenantId.Trim() } else { $Script:DefaultEntraTenant }

if ($loadedCfg) {
    $profSuffix = if ($activeEnvName) { " (profile: $activeEnvName)" } else { '' }
    Write-Host "[dev-server] Loaded config: $($loadedCfg.Path)$profSuffix"
}

$Env = Normalize-EnvUrl $Env
if (-not $LocalOnly -and -not $Env) {
    $detected = Detect-PacOrgUrl
    if ($detected) {
        $Env = $detected
        Write-Host "[dev-server] Auto-detected Dataverse org from active PAC profile: $detected"
    } else {
        Write-Host '[dev-server] No -Env provided and no active PAC org found; starting in -LocalOnly UI mode.'
        $LocalOnly = $true
    }
}

$initialErr = $null
if (-not $LocalOnly -and -not (Test-PkceAuthMode $Auth) -and -not (Test-DeviceAuthMode $Auth)) {
    try {
        [void](Get-BearerToken $Env $Auth $false $false)
        Write-Host "[dev-server] Server-side Bearer token acquired via $($Script:CachedToken.Source) (kept in PowerShell memory only)."
    } catch {
        $initialErr = $_.Exception
        Write-Warning "[dev-server] Initial non-interactive token fetch failed ($($_.Exception.Message))."
    }
}

$listener = New-Object System.Net.HttpListener
$prefixUrl = "http://127.0.0.1:$Port/"
$listener.Prefixes.Add($prefixUrl)
$listener.Start()

try {
    $trustSummary = "$(if ($ReadOnly) { 'READ-ONLY (writes blocked)' } else { 'Read/Write' }) · $(if ($MinSecurityPolicy) { "Floor: $MinSecurityPolicy" } else { 'Floor: UI-controlled' }) · Origins: $($AllowedOrigins -join ', ')"
    Write-Host "`n⚡ Dataverse Open Tools Local Server (PowerShell) running at: ${prefixUrl}dvot_host.html"
    Write-Host "   Mode: $(if ($LocalOnly) { 'Local UI only (no Dataverse proxy)' } else { "Proxying /api/data/* -> $Env" })"
    Write-Host "   Trust: $trustSummary"
    Write-Host "   Request log: $LogMode · Local tools auto-discovered: $((Get-LocalToolWebResources).Count)"
    Write-Host "   Press Ctrl+C to stop.`n"

    if (-not $LocalOnly -and -not $Script:CachedToken) {
        $explicitOAuth = (Test-PkceAuthMode $Auth) -or (Test-DeviceAuthMode $Auth)
        $isTty = (-not [Console]::IsOutputRedirected) -and ($env:DV_NO_INTERACTIVE -ne '1')
        if ($explicitOAuth -or ($Auth -eq 'auto' -and $null -ne $initialErr -and $isTty)) {
            try { [void](Start-InteractiveAuth $Env $Auth '' $true $explicitOAuth) }
            catch { Write-Warning "[dev-server] Could not start Entra sign-in: $($_.Exception.Message)" }
        }
    }

    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        $res = $ctx.Response
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $rawUrl = if ($req.RawUrl) { $req.RawUrl } else { '/' }
        $logCat = 'static'
        $Script:LastProxyNote = ''
        try {
            Apply-CorsHeaders $req $res $AllowedOrigins
            $originHdr = $req.Headers['Origin']
            if ($originHdr -and -not (Test-OriginAllowed $originHdr $AllowedOrigins)) {
                $logCat = 'error'
                $Script:LastProxyNote = 'blocked origin'
                $errJson = (@{ error = @{ message = "Origin '$originHdr' is not in local dev-server allowedOrigins." } } | ConvertTo-Json -Compress)
                Write-ResponseBytes $res 403 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                continue
            }

            if ($req.HttpMethod -ieq 'OPTIONS') {
                $res.StatusCode = 204
                $res.Close()
                continue
            }

            $reqPath = ($rawUrl -split '\?', 2)[0]

            if ($reqPath -eq '/_proxy/status') {
                $targetHost = ''
                if ($Env) { try { $targetHost = ([System.Uri]$Env).Host } catch {} }
                $authSt = Get-PublicAuthStatus $Env $Auth ([bool]$LocalOnly)
                $statusJson = (@{
                    ok                = $true
                    localOnly         = [bool]$LocalOnly
                    readOnly          = [bool]$ReadOnly
                    minSecurityPolicy = $MinSecurityPolicy
                    activeProfile     = $activeEnvName
                    allowedOrigins    = @($AllowedOrigins)
                    targetUrl         = if ($Env) { $Env } else { '' }
                    targetHost        = $targetHost
                    localToolsCount   = (Get-LocalToolWebResources).Count
                    authMode          = $authSt.authMode
                    oauthSupported    = $authSt.oauthSupported
                    authenticated     = $authSt.authenticated
                    tokenSource       = $authSt.tokenSource
                    pendingAuth       = $authSt.pendingAuth
                } | ConvertTo-Json -Depth 5 -Compress)
                Write-ResponseBytes $res 200 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($statusJson)) 'no-store'
                continue
            }

            if ($reqPath -eq '/_proxy/auth/start' -and $req.HttpMethod -ieq 'POST') {
                $logCat = 'api'
                if ($LocalOnly -or -not $Env) {
                    $Script:LastProxyNote = 'oauth local-only'
                    $errJson = (@{ error = @{ message = 'Interactive Entra sign-in requires a target Dataverse -Env (disabled in -LocalOnly mode).' } } | ConvertTo-Json -Compress)
                    Write-ResponseBytes $res 400 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                    continue
                }
                $bodyBytes = Read-RequestBody $req
                $reqFlow = ''
                $openBr = $true
                if ($bodyBytes.Length -gt 0) {
                    try {
                        $bj = ([System.Text.Encoding]::UTF8.GetString($bodyBytes)) | ConvertFrom-Json
                        if ($bj.PSObject.Properties['flow'] -and $bj.flow -in @('pkce', 'device')) { $reqFlow = [string]$bj.flow }
                        if ($bj.PSObject.Properties['openBrowser']) { $openBr = [bool]$bj.openBrowser }
                    } catch {}
                }
                $started = Start-InteractiveAuth $Env $Auth $reqFlow $openBr $true
                $Script:LastProxyNote = "oauth start ($($started.flow))"
                $okJson = (@{
                    ok              = $true
                    flow            = $started.flow
                    authorizeUrl    = $(if ($started.ContainsKey('authorizeUrl')) { $started.authorizeUrl } else { '' })
                    verificationUri = $(if ($started.ContainsKey('verificationUri')) { $started.verificationUri } else { '' })
                    userCode        = $(if ($started.ContainsKey('userCode')) { $started.userCode } else { '' })
                    message         = $(if ($started.ContainsKey('message')) { $started.message } else { '' })
                } | ConvertTo-Json -Compress)
                Write-ResponseBytes $res 200 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($okJson)) 'no-store'
                continue
            }

            if ($reqPath -eq '/' -or $reqPath -eq '/index.html') {
                $homeFile = Resolve-SafeLocalFile 'index.html' $RootDir
                if (-not $homeFile) { $homeFile = Resolve-SafeLocalFile 'dvot_host.html' $RootDir }
                if ($homeFile) { Serve-LocalFile $res $homeFile; continue }
            }

            if ($reqPath -eq '/dvot_host.html') {
                $hostFile = Resolve-SafeLocalFile 'dvot_host.html' $RootDir
                if ($hostFile) { Serve-LocalFile $res $hostFile; continue }
            }

            if ($reqPath.StartsWith('/WebResources/', [System.StringComparison]::Ordinal)) {
                $wrName = $reqPath.Substring('/WebResources/'.Length)
                $localFile = Resolve-SafeLocalFile $wrName $ToolsDir
                if (-not $localFile) { $localFile = Resolve-SafeLocalFile $wrName $RootDir }
                if ($localFile) { $Script:LastProxyNote = 'local'; Serve-LocalFile $res $localFile; continue }

                if (-not $LocalOnly -and $Env) {
                    $logCat = 'api'
                    if ($ReadOnly -and $req.HttpMethod -ine 'GET' -and $req.HttpMethod -ine 'HEAD') {
                        $Script:LastProxyNote = 'read-only'
                        $errJson = (@{ error = @{ message = 'Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed).' } } | ConvertTo-Json -Compress)
                        Write-ResponseBytes $res 403 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                        continue
                    }
                    $bodyBytes = Read-RequestBody $req
                    Invoke-DataverseProxy $req $res $rawUrl $Env $Auth $bodyBytes $false
                    continue
                }
            }

            if ($reqPath.StartsWith('/api/data/', [System.StringComparison]::Ordinal)) {
                $logCat = 'api'
                if ($ReadOnly -and $req.HttpMethod -ine 'GET' -and $req.HttpMethod -ine 'HEAD') {
                    $Script:LastProxyNote = 'read-only'
                    $errJson = (@{ error = @{ message = 'Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed).' } } | ConvertTo-Json -Compress)
                    Write-ResponseBytes $res 403 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                    continue
                }
                $bodyBytes = Read-RequestBody $req
                if ($LocalOnly -or -not $Env) {
                    $Script:LastProxyNote = 'local-only'
                    if ($reqPath -match '/webresourceset') {
                        $wrJson = (@{ value = @(Get-LocalToolWebResources) } | ConvertTo-Json -Depth 5 -Compress)
                        Write-ResponseBytes $res 200 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($wrJson))
                        continue
                    }
                    $errJson = (@{ error = @{ message = 'Running in local-only mode (pass -Env https://yourorg.crm.dynamics.com to proxy live Dataverse calls).' } } | ConvertTo-Json -Compress)
                    Write-ResponseBytes $res 503 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                    continue
                }
                Invoke-DataverseProxy $req $res $rawUrl $Env $Auth $bodyBytes $false
                continue
            }

            $otherFile = Resolve-SafeLocalFile $reqPath $RootDir
            if ($otherFile) { Serve-LocalFile $res $otherFile; continue }

            Write-ResponseBytes $res 404 'text/plain; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes('Not Found'))
        } catch {
            $logCat = 'error'
            $Script:LastProxyNote = $_.Exception.Message
            try {
                $errJson = (@{ error = @{ message = "Local PowerShell proxy error: $($_.Exception.Message)" } } | ConvertTo-Json -Compress)
                Write-ResponseBytes $res 500 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
            } catch {}
        } finally {
            $sw.Stop()
            $code = 500
            try { $code = [int]$res.StatusCode } catch {}
            Write-HttpLog $LogMode $req.HttpMethod $rawUrl $code $sw.ElapsedMilliseconds $logCat $Script:LastProxyNote
        }
    }
} finally {
    Stop-OAuthBackground
    if ($listener.IsListening) { $listener.Stop() }
    $listener.Close()
    $Script:HttpClient.Dispose()
}
