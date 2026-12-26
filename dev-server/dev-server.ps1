<#
.SYNOPSIS
    Dataverse Open Tools - Zero-Install PowerShell Local Dev Server & Dataverse Auth Proxy
.DESCRIPTION
    Serves index.html, dvot_host.html, and tools/dvot_*.html on http://127.0.0.1:8787
    and proxies /api/data/* requests to Dataverse using locally acquired OAuth Bearer tokens
    (`az account get-access-token` or JSON config "token").
.EXAMPLE
    .\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com
#>
[CmdletBinding()]
param(
    [string]$Env = '',
    [string]$Config = '',
    [int]$Port = 0,
    [ValidateSet('', 'auto', 'clientSecret', 'client-secret', 'client_secret', 'az')]
    [string]$Auth = '',
    [string]$Token = '',
    [string]$ClientId = '',
    [string]$ClientSecret = '',
    [string]$Tenant = '',
    [ValidateSet('', 'api', 'all', 'quiet')]
    [string]$LogMode = '',
    [switch]$Quiet,
    [switch]$ReadOnly,
    [string]$Policy = '',
    [string[]]$AllowOrigin = @(),
    [switch]$BuildManifest,
    [switch]$BuildBundle,
    [switch]$BuildAllInOne,
    [switch]$AllInOne,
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
        elseif ($a -eq '--build-all-in-one') {
            $BuildBundle = $true; $AllInOne = $true
            if (($i + 1) -lt $ExtraArgs.Count -and -not $ExtraArgs[$i + 1].StartsWith('--')) { $BundleOut = $ExtraArgs[++$i] }
        }
        elseif ($a.StartsWith('--build-all-in-one=')) { $BuildBundle = $true; $AllInOne = $true; $BundleOut = $a.Substring(19) }
        elseif ($a -eq '--all-in-one') { $AllInOne = $true }
        elseif ($a -eq '--uncompressed') { $Uncompressed = $true }
        elseif ($a -eq '--config' -and ($i + 1) -lt $ExtraArgs.Count) { $Config = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--config=')) { $Config = $a.Substring(9) }
        elseif ($a -eq '--env' -and ($i + 1) -lt $ExtraArgs.Count) { $Env = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--env=')) { $Env = $a.Substring(6) }
        elseif ($a -eq '--port' -and ($i + 1) -lt $ExtraArgs.Count) { $Port = [int]$ExtraArgs[++$i] }
        elseif ($a.StartsWith('--port=')) { $Port = [int]$a.Substring(7) }
        elseif ($a -eq '--auth' -and ($i + 1) -lt $ExtraArgs.Count) { $Auth = $ExtraArgs[++$i].ToLowerInvariant() }
        elseif ($a.StartsWith('--auth=')) { $Auth = $a.Substring(7).ToLowerInvariant() }
        elseif ($a -eq '--token' -and ($i + 1) -lt $ExtraArgs.Count) { $Token = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--token=')) { $Token = $a.Substring(8) }
        elseif ($a -eq '--client-id' -and ($i + 1) -lt $ExtraArgs.Count) { $ClientId = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--client-id=')) { $ClientId = $a.Substring(12) }
        elseif ($a -eq '--client-secret' -and ($i + 1) -lt $ExtraArgs.Count) { $ClientSecret = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--client-secret=')) { $ClientSecret = $a.Substring(16) }
        elseif ($a -eq '--tenant' -and ($i + 1) -lt $ExtraArgs.Count) { $Tenant = $ExtraArgs[++$i] }
        elseif ($a.StartsWith('--tenant=')) { $Tenant = $a.Substring(9) }
        elseif ($a -in @('--verbose', '-v')) { $LogMode = 'all' }
        elseif ($a -in @('--quiet', '-q')) { $Quiet = $true; $LogMode = 'quiet' }
        elseif ($a -eq '--log' -and ($i + 1) -lt $ExtraArgs.Count) { $LogMode = $ExtraArgs[++$i].ToLowerInvariant() }
        elseif ($a.StartsWith('--log=')) { $LogMode = $a.Substring(6).ToLowerInvariant() }
    }
}

if ($Help) {
    Write-Host @"
Dataverse Open Tools - PowerShell Local Dev Server & Auth Proxy

Usage:
  .\dev-server\dev-server.ps1 -Env <url|profile> [-Config dev-server.config.json] [-Port 8787] [-Auth auto|clientSecret|az] [-Token <jwt>] [-ClientId <id> -ClientSecret <secret>] [-Verbose|-Quiet]

Options:
  -Env <val>          Target Dataverse org URL or named environment in dev-server.config.json (or set in config JSON)
  -Config <path>      Path to JSON environment config (default: ./dev-server.config.json or dev-server/dev-server.config.json)
  -Port <num>         Local HTTP port (default: 8787)
  -Auth <mode>        Token mode: auto (default: token -> clientSecret -> az), clientSecret, or az (``az account get-access-token``)
  -Token <jwt>        Optional Bearer token override (falls back to JSON config "token")
  -ClientId <id>      Entra App Registration Client ID for clientSecret auth (falls back to JSON config "clientId")
  -ClientSecret <sec> Entra App Registration Client Secret for clientSecret auth (falls back to JSON config "clientSecret")
  -Tenant <id>        Optional Entra Tenant ID (auto-discovered from Dataverse if omitted)
  -Policy <mode>      Server-side floor: audit, safe, strict, or read-only (overrides browser downgrade)
  -ReadOnly           Block all mutating Dataverse API requests (POST/PATCH/PUT/DELETE) at proxy
  -AllowOrigin        Allowed browser Origin(s), comma-separated (default: localhost, 127.0.0.1, dataverseopentools.github.io)
  -LogMode <mode>     Request logging: api (default, /api/data/* only), all (-Verbose), or quiet (-Quiet)
  -Verbose / -Quiet   Log all requests including static files (-Verbose) or errors only (-Quiet)
  -BuildManifest      Regenerate tools/manifest.json from tools/dvot_*.html and exit
  -BuildBundle        Generate a gzip-compressed tool bundle HTML (default: dist/dvot_bundle_all.html)
  -BuildAllInOne      Generate one self-contained HTML with Host + all tools (default: dist/dvot_all_in_one.html)
  -AllInOne           Embed the Host UI when running -BuildBundle
  -Uncompressed       Emit plain uncompressed JSON inside -BuildBundle / -BuildAllInOne instead of gzip
"@
    exit 0
}

Add-Type -AssemblyName System.Net.Http
try {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
} catch {}

function Clean-BearerToken([string]$Raw) {
    if (-not $Raw) { return '' }
    return ($Raw.Trim() -replace '^(?i)Bearer\s+', '')
}

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ToolsDir = Join-Path $RootDir 'tools'
$Script:TokenTtlSeconds = 40 * 60
$Script:CachedToken = $null
$Script:CliToken = Clean-BearerToken $Token
$Script:ConfigToken = ''
$Script:ClientId = if ($ClientId) { $ClientId.Trim() } else { '' }
$Script:ClientSecret = if ($ClientSecret) { $ClientSecret.Trim() } else { '' }
$Script:Tenant = if ($Tenant) { $Tenant.Trim() } else { '' }
$Script:LoadedConfigPath = ''
$Script:ActiveEnvName = ''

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
                return @{ Ok = $false; Aud = $expAud; Reason = "Token from $SourceLabel expired at $($expTime.ToString('O')). Re-authenticate (``az login``) or update your token in dev-server.config.json." }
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
            $fixHint = "Run ``az login`` and start with ``-Auth az``, or provide a Dataverse org token for '$EnvUrl' in dev-server.config.json."
            return @{ Ok = $false; Aud = $joinedAud; Reason = "Token from $SourceLabel has audience '$joinedAud' which does not match target Dataverse URL '$EnvUrl'. $fixHint" }
        }
    }
    return @{ Ok = $true; Aud = $joinedAud; Reason = '' }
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
        if (-not $tok) { $tok = Get-ObjProp $c 'token' }
        return (Clean-BearerToken ([string]$tok))
    } catch {
        return $Script:ConfigToken
    }
}

function Normalize-AuthMode([string]$Raw) {
    $s = if ($Raw) { $Raw.Trim().ToLowerInvariant() } else { '' }
    if (-not $s) { return 'auto' }
    if ($s -in @('clientsecret', 'client-secret', 'client_secret')) { return 'clientSecret' }
    return $s
}

function Resolve-ClientSecretTokenUrl([string]$EnvUrl, [string]$TenantVal) {
    $cleanTenant = if ($TenantVal) { $TenantVal.Trim().TrimEnd('/') } else { '' }
    if ($cleanTenant) {
        if ($cleanTenant -match '^https?://') {
            if ($cleanTenant -match '/oauth2(?:/v2\.0)?/token$') { return $cleanTenant }
            return "$cleanTenant/oauth2/v2.0/token"
        }
        return "https://login.microsoftonline.com/$([Uri]::EscapeDataString($cleanTenant))/oauth2/v2.0/token"
    }
    $probeUri = [Uri]::new([Uri]$EnvUrl, '/api/data/v9.2/')
    $probeReq = New-Object System.Net.Http.HttpRequestMessage ([System.Net.Http.HttpMethod]::Get), $probeUri
    [void]$probeReq.Headers.TryAddWithoutValidation('Accept', 'application/json')
    try {
        $probeRes = $Script:HttpClient.SendAsync($probeReq).GetAwaiter().GetResult()
        try {
            $wwwAuth = ($probeRes.Headers.WwwAuthenticate | ForEach-Object { $_.ToString() }) -join ', '
            if (-not $wwwAuth -and $probeRes.Headers.Contains('WWW-Authenticate')) {
                $wwwAuth = ($probeRes.Headers.GetValues('WWW-Authenticate')) -join ', '
            }
            if ($wwwAuth -match 'authorization_uri\s*=\s*"?([^",\s]+)"?') {
                $authUri = ($Matches[1] -replace '(?i)/oauth2/.*$', '').TrimEnd('/')
                if ($authUri -and ($authUri -notmatch '(?i)/(?:common|organizations|consumers)$')) {
                    return "$authUri/oauth2/v2.0/token"
                }
            }
        } finally {
            $probeRes.Dispose()
        }
    } finally {
        $probeReq.Dispose()
    }
    throw 'Could not auto-discover Entra tenant ID from Dataverse WWW-Authenticate header. Pass -Tenant <tenant-id> or set "tenantId" in dev-server.config.json.'
}

function Acquire-TokenFromCli([string]$EnvUrl, [string]$AuthMode, [bool]$ForceRefresh = $false) {
    $normAuth = Normalize-AuthMode $AuthMode

    $tryStaticToken = {
        $cliTok = Clean-BearerToken $Script:CliToken
        if ($cliTok) {
            $chkCli = Validate-JwtForDataverse $cliTok $EnvUrl 'CLI -Token'
            if (-not $chkCli.Ok) { throw $chkCli.Reason }
            return @{ Value = $cliTok; Source = 'CLI -Token'; Aud = $chkCli.Aud }
        }
        $raw = if ($ForceRefresh) { Reload-ConfigTokenFromDisk } else { $Script:ConfigToken }
        $t = Clean-BearerToken $raw
        if (-not $t) { return $null }
        $chk = Validate-JwtForDataverse $t $EnvUrl 'dev-server.config.json token'
        if (-not $chk.Ok) { throw $chk.Reason }
        return @{ Value = $t; Source = 'dev-server.config.json token'; Aud = $chk.Aud }
    }

    $tryClientSecret = {
        if (-not $Script:ClientId -or -not $Script:ClientSecret) {
            throw 'Both clientId and clientSecret are required for clientSecret auth (-ClientId + -ClientSecret, or dev-server.config.json).'
        }
        if (-not $EnvUrl) { throw 'Environment URL is required for clientSecret auth.' }
        $tokenUrl = Resolve-ClientSecretTokenUrl $EnvUrl $Script:Tenant
        $scope = "$(Normalize-AudTarget $EnvUrl)/.default"
        $pairs = New-Object 'System.Collections.Generic.List[System.Collections.Generic.KeyValuePair[string, string]]'
        $pairs.Add([System.Collections.Generic.KeyValuePair[string, string]]::new('grant_type', 'client_credentials'))
        $pairs.Add([System.Collections.Generic.KeyValuePair[string, string]]::new('client_id', $Script:ClientId))
        $pairs.Add([System.Collections.Generic.KeyValuePair[string, string]]::new('client_secret', $Script:ClientSecret))
        $pairs.Add([System.Collections.Generic.KeyValuePair[string, string]]::new('scope', $scope))
        $content = New-Object System.Net.Http.FormUrlEncodedContent($pairs)
        try {
            $resp = $Script:HttpClient.PostAsync($tokenUrl, $content).GetAwaiter().GetResult()
            try {
                $bodyText = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                $parsed = $null
                try { $parsed = $bodyText | ConvertFrom-Json } catch {}
                $jwt = if ($parsed -and $parsed.PSObject.Properties['access_token'] -and $parsed.access_token) { [string]$parsed.access_token } else { '' }
                if (-not $resp.IsSuccessStatusCode -or -not $jwt) {
                    $detail = if ($parsed -and $parsed.PSObject.Properties['error_description'] -and $parsed.error_description) { [string]$parsed.error_description }
                              elseif ($parsed -and $parsed.PSObject.Properties['error'] -and $parsed.error) { [string]$parsed.error }
                              else { "HTTP $([int]$resp.StatusCode)" }
                    throw "OAuth clientSecret token request failed: $($detail.Trim())"
                }
                $chk = Validate-JwtForDataverse $jwt.Trim() $EnvUrl 'clientSecret (OAuth client_credentials)'
                if (-not $chk.Ok) { throw $chk.Reason }
                return @{ Value = $jwt.Trim(); Source = 'clientSecret (OAuth client_credentials)'; Aud = $chk.Aud }
            } finally {
                $resp.Dispose()
            }
        } finally {
            $content.Dispose()
        }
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

    if ($normAuth -eq 'clientSecret') { return (& $tryClientSecret) }
    if ($normAuth -eq 'az') { return (& $tryAz) }
    if ($normAuth -ne 'auto') {
        throw "Unsupported auth mode '$AuthMode'. Supported modes: auto, clientSecret, az."
    }

    $tok = & $tryStaticToken
    if ($tok) { return $tok }

    if ($Script:ClientId -or $Script:ClientSecret) {
        return (& $tryClientSecret)
    }

    return (& $tryAz)
}

function Get-BearerToken([string]$EnvUrl, [string]$AuthMode, [bool]$ForceRefresh = $false) {
    if (-not $EnvUrl) { return $null }
    if (-not $ForceRefresh -and $Script:CachedToken) {
        $age = ([DateTimeOffset]::UtcNow - $Script:CachedToken.FetchedAt).TotalSeconds
        if ($age -lt $Script:TokenTtlSeconds) { return $Script:CachedToken.Value }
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

# Only these project files may leave the server. Everything else (dev-server.config.json, .git, and the whole
# parent folder when this script is downloaded on its own) must stay unreachable.
$ServableFiles = @(
    'index.html',
    'dvot_host.html',
    'DV-Open-Tools-Developer-Guide.md',
    'tools/manifest.json',
    'tools/site-meta.json',
    'dev-server/dev-server.ps1',
    'dev-server/DvOpenTools.Proxy.csproj',
    'dev-server/Properties/launchSettings.json',
    'dev-server/Program.cs',
    'dev-server/dev-server.js',
    'dev-server/dev-server.config.example.json',
    'dev-server/README.md'
)

function Resolve-ServableFile([string]$UrlPath) {
    $rel = [System.Uri]::UnescapeDataString(($UrlPath -split '\?', 2)[0]).TrimStart('/')
    $isTool = $rel -cmatch '\A(?:tools/[A-Za-z0-9_-][A-Za-z0-9_.-]*|(?:dist/)?[A-Za-z0-9_-]*dvot_[A-Za-z0-9_.-]+)\.html\z'
    if (-not $isTool -and $ServableFiles -cnotcontains $rel) { return $null }
    return Resolve-SafeLocalFile $rel $RootDir
}

# The server only listens on loopback, so any other Host means DNS rebinding (or a misrouted request).
function Test-LoopbackHost([string]$HostHeader) {
    return "$HostHeader".Trim() -match '\A(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\z'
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
            icon           = if ($meta -and $meta.icon) { $meta.icon } else { [char]::ConvertFromUtf32(0x1F527) }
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

function Build-ToolsBundle([string]$OutPath = '', [string]$Prefix = 'dvot_', [bool]$Compress = $true, [bool]$IncludeHost = $false) {
    $manifest = Build-ToolsManifest $Prefix
    $bundleTools = @()
    $rows = New-Object System.Text.StringBuilder
    foreach ($item in $manifest) {
        $fullPath = Resolve-SafeLocalFile $item.wrName $ToolsDir
        if (-not $fullPath) { $fullPath = Resolve-SafeLocalFile $item.wrName $RootDir }
        if (-not $fullPath) { continue }
        $toolHtml = [System.IO.File]::ReadAllText($fullPath, [System.Text.Encoding]::UTF8)
        $bundleTools += [pscustomobject]@{
            id     = $item.id
            wrName = $item.wrName
            html   = $toolHtml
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
    $bundleTitle = if ($IncludeHost) { 'Dataverse Open Tools All-in-One' } else { 'Dataverse Open Tools Complete Bundle' }
    if ($Compress) {
        try { Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue } catch {}
        # v3 uses DeflateStream + Base91 (smaller than v2 gzip + Base64)
        $b91Chars = New-Object System.Collections.Generic.List[char]
        for ($ci = 33; $ci -le 126; $ci++) { if ($ci -ne 38 -and $ci -ne 60 -and $ci -ne 62) { [void]$b91Chars.Add([char]$ci) } }
        $b91Alpha = $b91Chars.ToArray()
        function Compress-AndEncodeBase91([string]$Text) {
            $rawBytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
            $ms = New-Object System.IO.MemoryStream
            $def = New-Object System.IO.Compression.DeflateStream($ms, [System.IO.Compression.CompressionLevel]::Optimal, $true)
            $def.Write($rawBytes, 0, $rawBytes.Length)
            $def.Dispose()
            $inBytes = $ms.ToArray()
            $ms.Dispose()
            $sb = New-Object System.Text.StringBuilder ([int]($inBytes.Length * 1.25) + 4)
            [int]$b = 0; [int]$n = 0
            for ($i = 0; $i -lt $inBytes.Length; $i++) {
                $b = $b -bor ([int]$inBytes[$i] -shl $n)
                $n += 8
                if ($n -gt 13) {
                    $v = $b -band 8191
                    if ($v -gt 88) { $b = $b -shr 13; $n -= 13 }
                    else { $v = $b -band 16383; $b = $b -shr 14; $n -= 14 }
                    [void]$sb.Append($b91Alpha[$v % 91])
                    [void]$sb.Append($b91Alpha[[Math]::Floor($v / 91)])
                }
            }
            if ($n -gt 0) {
                [void]$sb.Append($b91Alpha[$b % 91])
                if ($n -gt 7 -or $b -gt 90) { [void]$sb.Append($b91Alpha[[Math]::Floor($b / 91)]) }
            }
            return $sb.ToString()
        }
        if ($IncludeHost) {
            $hostRaw = [System.IO.File]::ReadAllText((Join-Path $RootDir 'dvot_host.html'), [System.Text.Encoding]::UTF8)
            $solidJson = (@{ h = $hostRaw; t = @($bundleTools) } | ConvertTo-Json -Depth 10 -Compress)
            $encoded = Compress-AndEncodeBase91 $solidJson
            $endSc = '</' + 'script>'
            $bootHead = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Dataverse Open Tools</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns=''http://www.w3.org/2000/svg'' viewBox=''0 0 64 64''%3E%3Cdefs%3E%3ClinearGradient id=''g'' x1=''0'' y1=''0'' x2=''1'' y2=''1''%3E%3Cstop offset=''0%25'' stop-color=''%23066fcb''/%3E%3Cstop offset=''100%25'' stop-color=''%230e7679''/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width=''64'' height=''64'' rx=''14'' fill=''url(%23g)''/%3E%3Cg fill=''%23f59f0c''%3E%3Cpath d=''M19 18L5 32l14 14v-4l-10-10 10-10z''/%3E%3Cpath d=''M45 18l14 14-14 14v-4l10-10-10-10z''/%3E%3Cpath d=''M41 8L18 35.5h12.8L22.5 56 46 28.5H33.2z''/%3E%3C/g%3E%3C/svg%3E"><style>body{margin:0;font-family:Segoe UI,system-ui,sans-serif;background:#1e1e1e;color:#d4d4d4;display:grid;place-items:center;height:100vh;font-size:13px}</style></head><body><div>Loading Dataverse Open Tools...</div><script type="text/plain" id="dvopentools-bundle">DVOTAIO1' + "`n" + $encoded + $endSc
            $bootJs = '<script>(async()=>{let B='''';for(let c=33;c<=126;c++)if(c!==38&&c!==60&&c!==62)B+=String.fromCharCode(c);const D=new Int8Array(128).fill(-1);for(let i=0;i<91;i++)D[B.charCodeAt(i)]=i;const s=document.getElementById(''dvopentools-bundle'').textContent,r=s.slice(s.indexOf(''\n'')+1),o=[];let v=-1,b=0,n=0;for(let i=0;i<r.length;i++){const k=r.charCodeAt(i),c=k<128?D[k]:-1;if(c<0)continue;if(v<0)v=c;else{v+=c*91;b|=v<<n;n+=(v&8191)>88?13:14;do{o.push(b&255);b>>=8;n-=8}while(n>7);v=-1}}if(v>=0)o.push((b|(v<<n))&255);const j=JSON.parse(await new Response(new Blob([new Uint8Array(o)]).stream().pipeThrough(new DecompressionStream(''deflate-raw''))).text()),t=''<script type="application/json" id="dvopentools-bundle">''+JSON.stringify({bundleVersion:1,tools:j.t}).replace(/</g,''\\u003c'')+''' + $endSc + ''',x=j.h.includes(''<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->'')?j.h.replace(''<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->'',()=>t):j.h.replace(/<\/body>/i,()=>t+''</body>'');document.open();document.write(x);document.close()})().catch(e=>{document.body.textContent=''Failed to load Dataverse Open Tools: ''+(e?.message||e)})' + $endSc + '</body></html>' + "`n"
            $html = $bootHead + $bootJs
        } else {
            $innerJson = (@{ tools = @($bundleTools) } | ConvertTo-Json -Depth 10 -Compress)
            $encoded = Compress-AndEncodeBase91 $innerJson
            $scriptTag = "<script type=`"text/plain`" id=`"dvopentools-bundle`">DVOT3`t$bundleTitle`t$createdAt`t$($bundleTools.Count)`n$encoded</script>"
            $html = @"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools &mdash; Bundled Tool Pack ($($bundleTools.Count) tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>&#128230; Dataverse Open Tools &mdash; Bundled Tool Pack ($($bundleTools.Count) tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>. <strong>Deflate+Base91 compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code>).</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
$($rows.ToString())    </tbody>
  </table>
  $scriptTag
</body>
</html>
"@
        }
    } else {
        $payload = [ordered]@{
            bundleVersion = 1
            name          = $bundleTitle
            createdAt     = $createdAt
            tools         = $bundleTools
        }
        $safeJson = ($payload | ConvertTo-Json -Depth 10 -Compress).Replace('<', '\u003c')
        $scriptTag = "<script type=`"application/json`" id=`"dvopentools-bundle`">$safeJson</script>"
        if ($IncludeHost) {
            $hostRaw = [System.IO.File]::ReadAllText((Join-Path $RootDir 'dvot_host.html'), [System.Text.Encoding]::UTF8)
            $slotMarker = '<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->'
            if ($hostRaw.Contains($slotMarker)) {
                $html = $hostRaw.Replace($slotMarker, $scriptTag)
            } else {
                $idx = $hostRaw.LastIndexOf('</body>', [System.StringComparison]::OrdinalIgnoreCase)
                $html = if ($idx -ge 0) { $hostRaw.Substring(0, $idx) + "  $scriptTag`n" + $hostRaw.Substring($idx) } else { "$hostRaw`n$scriptTag`n" }
            }
        } else {
            $html = @"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools &mdash; Bundled Tool Pack ($($bundleTools.Count) tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>&#128230; Dataverse Open Tools &mdash; Bundled Tool Pack ($($bundleTools.Count) tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>.</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
$($rows.ToString())    </tbody>
  </table>
  $scriptTag
</body>
</html>
"@
        }
    }
    $defaultName = if ($IncludeHost) { 'dvot_all_in_one.html' } else { 'dvot_bundle_all.html' }
    $resolvedOut = if ($OutPath) { [System.IO.Path]::GetFullPath((Join-Path $RootDir $OutPath)) } else { Join-Path (Join-Path $RootDir 'dist') $defaultName }
    $outDir = [System.IO.Path]::GetDirectoryName($resolvedOut)
    if (-not [System.IO.Directory]::Exists($outDir)) { [void][System.IO.Directory]::CreateDirectory($outDir) }
    $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($html)
    [System.IO.File]::WriteAllBytes($resolvedOut, $bytes)
    return @{ OutPath = $resolvedOut; Count = $bundleTools.Count; Bytes = $bytes.Length; Compressed = $Compress; IncludeHost = $IncludeHost }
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
    if (-not $Req.HasEntityBody) { return ,([byte[]]@()) }
    $ms = New-Object System.IO.MemoryStream
    try {
        $Req.InputStream.CopyTo($ms)
        return ,$ms.ToArray()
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
    $meth = $(if ($Method) { $Method } else { 'GET' }).PadRight(4)
    $suffix = if ($Note) { " [$Note]" } else { '' }
    Write-Host "[$time] $meth $u -> $Status ($($ElapsedMs)ms)$suffix"
}

function Invoke-DataverseProxy($Req, $Res, [string]$RawUrl, [string]$EnvUrl, [string]$AuthMode, [byte[]]$BodyBytes, [bool]$Retried = $false) {
    $Script:LastProxyNote = if ($Retried) { 'token refreshed' } else { '' }
    $token = $null
    try {
        $token = Get-BearerToken $EnvUrl $AuthMode $Retried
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
                $err401 = "Dataverse returned HTTP 401 Unauthorized (token source: $srcInfo$audInfo, target: $EnvUrl$wwwAuth). Run ``az login`` with ``-Auth az`` (or set a token in dev-server.config.json) and click Test & Retry Connection."
                $respBytes = [System.Text.Encoding]::UTF8.GetBytes((@{ error = @{ message = $err401 } } | ConvertTo-Json -Compress))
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

if ($BuildBundle -or $BuildAllInOne) {
    $withHost = [bool]($BuildAllInOne -or $AllInOne)
    $res = Build-ToolsBundle $BundleOut 'dvot_' (-not $Uncompressed) $withHost
    $modeStr = "$(if ($res.Compressed) { 'gzip' } else { 'raw' })$(if ($res.IncludeHost) { ', all-in-one' } else { '' })"
    Write-Host "[dev-server] Wrote $($res.OutPath) ($($res.Count) tools, $([Math]::Round($res.Bytes / 1024, 1)) KB, $modeStr)."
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

$activeEnvName = ''
$profileObj = $null
$envsSection = Get-ObjProp $cfg 'environments'
$requestedEnv = if ($Env) { $Env.Trim() } else { '' }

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
    $Env = [string](Get-ObjProp $profileObj 'url')
} elseif ($requestedEnv) {
    $Env = $requestedEnv
} else {
    $cUrl = Get-ObjProp $cfg 'url'
    $Env = if ($cUrl) { [string]$cUrl } else { '' }
}

if ($Port -le 0) {
    $pPort = [int](Get-ObjProp $profileObj 'port')
    $cPort = [int](Get-ObjProp $cfg 'port')
    $Port = if ($pPort -gt 0) { $pPort } elseif ($cPort -gt 0) { $cPort } else { 8787 }
}

if (-not $Auth) {
    $pAuth = [string](Get-ObjProp $profileObj 'auth')
    $cAuth = [string](Get-ObjProp $cfg 'auth')
    $Auth = if ($pAuth) { $pAuth.Trim().ToLowerInvariant() } elseif ($cAuth) { $cAuth.Trim().ToLowerInvariant() } else { 'auto' }
}

if ($PSBoundParameters.ContainsKey('Verbose')) {
    $LogMode = 'all'
} elseif ($Quiet) {
    $LogMode = 'quiet'
} elseif (-not $LogMode) {
    $pLog = [string](Get-ObjProp $profileObj 'logMode')
    $cLog = [string](Get-ObjProp $cfg 'logMode')
    $LogMode = if ($pLog) { $pLog.Trim().ToLowerInvariant() } elseif ($cLog) { $cLog.Trim().ToLowerInvariant() } else { 'api' }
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

$rawPolicy = if ($Policy) { $Policy } else {
    $v = [string](Get-ObjProp $profileObj 'minSecurityPolicy')
    if (-not $v) { $v = [string](Get-ObjProp $cfg 'minSecurityPolicy') }
    $v
}

if (-not $ReadOnly) {
    $pRo = Get-ObjProp $profileObj 'readOnly'
    $cRo = Get-ObjProp $cfg 'readOnly'
    if ($null -ne $pRo) { $ReadOnly = [bool]$pRo }
    elseif ($null -ne $cRo) { $ReadOnly = [bool]$cRo }
}
if ($rawPolicy -match '^(?i)read-?only$') { $ReadOnly = $true }

$MinSecurityPolicy = Normalize-SecurityPolicy $rawPolicy
if ($ReadOnly -and (-not $MinSecurityPolicy -or $MinSecurityPolicy -eq 'AUDIT')) {
    $MinSecurityPolicy = 'SAFE'
}

$cliOriginsList = @(Parse-OriginsList $AllowOrigin)
$cfgOriginsList = @(Parse-OriginsList (Get-ObjProp $profileObj 'allowedOrigins'))
if ($cfgOriginsList.Count -eq 0) { $cfgOriginsList = @(Parse-OriginsList (Get-ObjProp $cfg 'allowedOrigins')) }
$defaultOrigins = @("http://127.0.0.1:$Port", "http://localhost:$Port", 'https://dataverseopentools.github.io')
[string[]]$AllowedOrigins = if ($cliOriginsList.Count -gt 0) { $cliOriginsList } elseif ($cfgOriginsList.Count -gt 0) { $cfgOriginsList } else { $defaultOrigins }

$rawCfgTok = Get-ObjProp $profileObj 'token'
if (-not $rawCfgTok) { $rawCfgTok = Get-ObjProp $cfg 'token' }
$Script:ConfigToken = Clean-BearerToken ([string]$rawCfgTok)
if (-not $Script:ClientId) {
    $v = Get-ObjProp $profileObj 'clientId'; if (-not $v) { $v = Get-ObjProp $cfg 'clientId' }
    $Script:ClientId = if ($v) { ([string]$v).Trim() } else { '' }
}
if (-not $Script:ClientSecret) {
    $v = Get-ObjProp $profileObj 'clientSecret'; if (-not $v) { $v = Get-ObjProp $cfg 'clientSecret' }
    $Script:ClientSecret = if ($v) { ([string]$v).Trim() } else { '' }
}
if (-not $Script:Tenant) {
    $v = Get-ObjProp $profileObj 'tenantId'; if (-not $v) { $v = Get-ObjProp $cfg 'tenantId' }
    $Script:Tenant = if ($v) { ([string]$v).Trim() } else { '' }
}
$Script:LoadedConfigPath = if ($loadedCfg) { $loadedCfg.Path } else { '' }
$Script:ActiveEnvName = $activeEnvName

if ($loadedCfg) {
    $profSuffix = if ($activeEnvName) { " (profile: $activeEnvName)" } else { '' }
    Write-Host "[dev-server] Loaded config: $($loadedCfg.Path)$profSuffix"
}

$Env = Normalize-EnvUrl $Env
if (-not $Env) {
    [Console]::Error.WriteLine('[dev-server] Error: No target Dataverse environment URL configured. Pass -Env <url|profile> or set "url" / "defaultEnvironment" in dev-server.config.json.')
    exit 1
}

try {
    [void](Get-BearerToken $Env $Auth $false)
    Write-Host "[dev-server] Server-side Bearer token acquired via $($Script:CachedToken.Source) (kept in PowerShell memory only)."
} catch {
    Write-Warning "[dev-server] Initial token fetch failed ($($_.Exception.Message)). API calls will retry when requested."
}

$listener = New-Object System.Net.HttpListener
$prefixUrl = "http://127.0.0.1:$Port/"
$listener.Prefixes.Add($prefixUrl)
$listener.Start()

try {
    $trustSummary = "$(if ($ReadOnly) { 'READ-ONLY (writes blocked)' } else { 'Read/Write' }) | $(if ($MinSecurityPolicy) { "Floor: $MinSecurityPolicy" } else { 'Floor: UI-controlled' }) | Origins: $($AllowedOrigins -join ', ')"
    Write-Host "`n[dvot] Dataverse Open Tools Local Server (PowerShell) running at: ${prefixUrl}dvot_host.html"
    Write-Host "   Mode: Proxying /api/data/* -> $Env"
    Write-Host "   Trust: $trustSummary"
    Write-Host "   Request log: $LogMode | Local tools auto-discovered: $(@(Get-LocalToolWebResources).Count)"
    Write-Host "   Press Ctrl+C to stop.`n"

    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        $res = $ctx.Response
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $rawUrl = if ($req.RawUrl) { $req.RawUrl } else { '/' }
        $logCat = 'static'
        $Script:LastProxyNote = ''
        try {
            if (-not (Test-LoopbackHost $req.Headers['Host'])) {
                $logCat = 'error'
                $Script:LastProxyNote = 'blocked host'
                $errJson = (@{ error = @{ message = 'Blocked by local dev-server: Host header must be 127.0.0.1 or localhost.' } } | ConvertTo-Json -Compress)
                Write-ResponseBytes $res 403 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                continue
            }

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
                $statusJson = (@{
                    ok                = $true
                    readOnly          = [bool]$ReadOnly
                    minSecurityPolicy = $MinSecurityPolicy
                    activeProfile     = $activeEnvName
                    allowedOrigins    = @($AllowedOrigins)
                    targetUrl         = if ($Env) { $Env } else { '' }
                    targetHost        = $targetHost
                    localToolsCount   = @(Get-LocalToolWebResources).Count
                } | ConvertTo-Json -Compress)
                Write-ResponseBytes $res 200 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($statusJson)) 'no-store'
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
                $localFile = Resolve-ServableFile "tools/$wrName"
                if (-not $localFile) { $localFile = Resolve-ServableFile $wrName }
                if ($localFile) { $Script:LastProxyNote = 'local'; Serve-LocalFile $res $localFile; continue }

                if ($Env) {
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
                if (-not $Env) {
                    $Script:LastProxyNote = 'no-env'
                    $errJson = (@{ error = @{ message = 'No target Dataverse environment URL configured (pass -Env https://yourorg.crm.dynamics.com).' } } | ConvertTo-Json -Compress)
                    Write-ResponseBytes $res 503 'application/json; charset=utf-8' ([System.Text.Encoding]::UTF8.GetBytes($errJson))
                    continue
                }
                Invoke-DataverseProxy $req $res $rawUrl $Env $Auth $bodyBytes $false
                continue
            }

            $otherFile = Resolve-ServableFile $reqPath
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
    if ($listener.IsListening) { $listener.Stop() }
    $listener.Close()
    $Script:HttpClient.Dispose()
}
