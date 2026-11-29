using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace DvOpenTools.Proxy;

internal static class Program
{
    private const string ToolPrefix = "dvot_";
    private const string DefaultEntraClientId = "51f81489-12ee-4a9e-aaae-a2591f45987d";
    private const string DefaultEntraTenant = "organizations";
    private static readonly TimeSpan TokenTtl = TimeSpan.FromMinutes(40);
    private static readonly Regex ManifestScriptRegex = new(
        @"<script[^>]+id=[""']dvopentools-manifest[""'][^>]*>([\s\S]*?)<\/script>",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex PacUrlRegex = new(
        @"https://[a-zA-Z0-9.-]+\.(?:dynamics\.com|dynamics\.cn|microsoftdynamics\.us|appsplatform\.us)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex WebResourceDiscoveryRegex = new(
        @"/api/data/v[^/]+/webresourceset",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex WebResourcePrefixRegex = new(
        @"startswith\(name,'([^']+)'\)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly SemaphoreSlim TokenLock = new(1, 1);
    private static readonly object OAuthStateLock = new();
    private static CachedToken? _cachedToken;
    private static PendingAuthInfo? _pendingAuth;
    private static Task<CachedToken?>? _inFlightOAuthTask;
    private static CancellationTokenSource? _oauthCts;
    private static Action? _oauthTeardown;
    private static bool _userOAuthActive;

    private static readonly HttpClient Http = new(new HttpClientHandler
    {
        AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate | DecompressionMethods.Brotli,
        AllowAutoRedirect = false
    })
    {
        Timeout = TimeSpan.FromSeconds(120)
    };

    private sealed record CachedToken(
        string Value,
        string Source,
        string Aud,
        DateTimeOffset FetchedAtUtc,
        string RefreshToken = "",
        string Authority = "",
        string ClientId = "",
        string TenantId = "");

    private sealed record PendingAuthInfo(
        string Flow,
        string Status,
        string AuthorizeUrl = "",
        string VerificationUri = "",
        string UserCode = "",
        string Message = "",
        string Error = "");

    private sealed class ProxyOptions
    {
        public string ConfigFile { get; set; } = "";
        public string ConfigFullPath { get; set; } = "";
        public string ActiveEnvName { get; set; } = "";
        public string ConfigToken { get; set; } = "";
        public string EnvUrl { get; set; } = "";
        public int Port { get; set; } = 8787;
        public string Auth { get; set; } = "auto";
        public string ClientId { get; set; } = DefaultEntraClientId;
        public string TenantId { get; set; } = DefaultEntraTenant;
        public string LogMode { get; set; } = "api";
        public bool LocalOnly { get; set; }
        public bool ReadOnly { get; set; }
        public string MinSecurityPolicy { get; set; } = "";
        public List<string> AllowedOrigins { get; set; } = new();
        public bool BuildManifest { get; set; }
        public bool BuildBundle { get; set; }
        public string BundleOut { get; set; } = "";
        public bool Uncompressed { get; set; }
        public bool Help { get; set; }
    }

    public static async Task<int> Main(string[] args)
    {
        var rootDir = ResolveWorkspaceRoot();
        var toolsDir = Path.Combine(rootDir, "tools");
        var opts = ParseArgs(args, rootDir);

        if (opts.Help)
        {
            PrintUsage();
            return 0;
        }

        if (opts.BuildManifest)
        {
            var items = BuildToolsManifest(rootDir, toolsDir);
            Console.WriteLine($"[dev-server] Wrote tools/manifest.json ({items.Count} tools).");
            return 0;
        }

        if (opts.BuildBundle)
        {
            var (outPath, count, bytes, compressed) = BuildToolsBundle(rootDir, toolsDir, opts.BundleOut, compress: !opts.Uncompressed);
            Console.WriteLine($"[dev-server] Wrote {Path.GetRelativePath(rootDir, outPath)} ({count} tools, {bytes / 1024.0:F1} KB, {(compressed ? "gzip" : "raw")}).");
            return 0;
        }

        if (!string.IsNullOrEmpty(opts.ConfigFile))
        {
            var profMsg = string.IsNullOrEmpty(opts.ActiveEnvName) ? "" : $" (profile: {opts.ActiveEnvName})";
            Console.WriteLine($"[dev-server] Loaded config: {opts.ConfigFile}{profMsg}");
        }

        if (!opts.LocalOnly && string.IsNullOrEmpty(opts.EnvUrl))
        {
            var detected = DetectPacOrgUrl();
            if (!string.IsNullOrEmpty(detected))
            {
                opts.EnvUrl = detected;
                Console.WriteLine($"[dev-server] Auto-detected Dataverse org from active PAC profile: {detected}");
            }
            else
            {
                Console.WriteLine("[dev-server] No --env provided and no active PAC org found; starting in --local-only UI mode.");
                opts.LocalOnly = true;
            }
        }

        Exception? initialErr = null;
        if (!opts.LocalOnly && !IsPkceAuthMode(opts.Auth) && !IsDeviceAuthMode(opts.Auth))
        {
            try
            {
                await GetBearerTokenAsync(opts, forceRefresh: false);
                Console.WriteLine($"[dev-server] Server-side Bearer token acquired via {_cachedToken?.Source} (kept in .NET memory only).");
            }
            catch (Exception ex)
            {
                initialErr = ex;
                Console.Error.WriteLine($"[dev-server] Warning: Initial non-interactive token fetch failed ({ex.Message}).");
            }
        }

        using var listener = new HttpListener();
        var prefix = $"http://127.0.0.1:{opts.Port}/";
        listener.Prefixes.Add(prefix);
        listener.Start();

        Console.WriteLine();
        Console.WriteLine($"⚡ Dataverse Open Tools Local Server (.NET) running at: {prefix}dvot_host.html");
        Console.WriteLine($"   Workspace root: {rootDir}");
        Console.WriteLine($"   Mode: {(opts.LocalOnly ? "Local UI only (no Dataverse proxy)" : $"Proxying /api/data/* -> {opts.EnvUrl}")}");
        var floorDesc = string.IsNullOrEmpty(opts.MinSecurityPolicy) ? "Floor: UI-controlled" : $"Floor: {opts.MinSecurityPolicy}";
        var rwDesc = opts.ReadOnly ? "READ-ONLY (writes blocked)" : "Read/Write";
        Console.WriteLine($"   Trust: {rwDesc} · {floorDesc} · Origins: {string.Join(", ", opts.AllowedOrigins)}");
        Console.WriteLine($"   Request log: {opts.LogMode} · Local tools auto-discovered: {ListLocalToolWebResources(rootDir, toolsDir).Count}");
        Console.WriteLine("   Press Ctrl+C to stop.");
        Console.WriteLine();

        if (!opts.LocalOnly && _cachedToken is null)
        {
            var isInteractiveTerminal = !Console.IsOutputRedirected && Environment.GetEnvironmentVariable("DV_NO_INTERACTIVE") != "1";
            var explicitOAuth = IsPkceAuthMode(opts.Auth) || IsDeviceAuthMode(opts.Auth);
            if (explicitOAuth || (opts.Auth == "auto" && initialErr is not null && isInteractiveTerminal))
            {
                _ = Task.Run(async () =>
                {
                    try { await StartInteractiveAuthAsync(opts, flow: "", openBrowser: true, userInitiated: explicitOAuth); }
                    catch (Exception ex) { Console.Error.WriteLine($"[dev-server] Could not start Entra sign-in: {ex.Message}"); }
                });
            }
        }

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
            CleanupPendingAuth();
            try { listener.Stop(); } catch { }
        };

        try
        {
            while (!cts.IsCancellationRequested && listener.IsListening)
            {
                HttpListenerContext ctx;
                try
                {
                    ctx = await listener.GetContextAsync();
                }
                catch (HttpListenerException) when (cts.IsCancellationRequested || !listener.IsListening)
                {
                    break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }

                _ = Task.Run(() => HandleRequestAsync(ctx, rootDir, toolsDir, opts));
            }
        }
        catch (OperationCanceledException) { }
        finally
        {
            CleanupPendingAuth();
        }

        return 0;
    }

    private static void PrintUsage()
    {
        Console.WriteLine("""
Dataverse Open Tools — Local C# (.NET) Dev Server & Auth Proxy

Usage:
  dotnet run --project dev-server -- [--env <url|profile>] [--config dev-server.config.json] [--port 8787] [--auth auto|oauth|device|pac|az|env|config] [--local-only]

Options:
  --env <val>       Target Dataverse org URL or named environment in dev-server.config.json (auto-detected via active PAC profile if omitted)
  --config <path>   Path to JSON environment config (default: ./dev-server.config.json or dev-server/dev-server.config.json)
  --port <num>      Local HTTP port (default: 8787)
  --auth <mode>     Token source: auto (default), oauth/login (browser PKCE), device (headless code), pac, az, config (JSON token), or env (DV_TOKEN)
  --client-id <id>  Custom Microsoft Entra application (client) ID for OAuth/device flows (optional)
  --tenant <id>     Entra tenant ID or domain for OAuth/device flows (default: organizations)
  --policy <mode>   Server-side floor: audit, safe, strict, or read-only (overrides browser downgrade)
  --read-only       Block all mutating Dataverse API requests (POST/PATCH/PUT/DELETE) at proxy
  --allow-origin    Allowed browser Origin(s), comma-separated or repeatable (default: localhost, 127.0.0.1, dataverseopentools.github.io)
  --log <mode>      Request logging: api (default, /api/data/* only), all (--verbose), or quiet (--quiet)
  --verbose         Log all requests including static files, /WebResources/*, and OPTIONS
  --quiet           Only log 5xx / proxy errors
  --local-only      Serve local HTML tools without proxying Dataverse API calls
  --build-manifest  Regenerate tools/manifest.json from tools/dvot_*.html and exit
  --build-bundle    Generate a gzip-compressed tool bundle HTML (default: dist/dvot_bundle_all.html)
  --uncompressed    Emit plain uncompressed JSON inside --build-bundle instead of gzip
""");
    }

    private static string ResolveWorkspaceRoot()
    {
        var candidates = new[]
        {
            Directory.GetCurrentDirectory(),
            Path.GetFullPath(Path.Combine(Directory.GetCurrentDirectory(), "..")),
            AppContext.BaseDirectory,
            Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", ".."))
        };

        foreach (var c in candidates)
        {
            var dir = c;
            for (var i = 0; i < 6 && !string.IsNullOrEmpty(dir); i++)
            {
                if (File.Exists(Path.Combine(dir, "dvot_host.html")) &&
                    Directory.Exists(Path.Combine(dir, "tools")))
                {
                    return Path.GetFullPath(dir);
                }
                dir = Directory.GetParent(dir)?.FullName ?? "";
            }
        }
        return Directory.GetCurrentDirectory();
    }

    private static (string Path, JsonObject Data)? LoadDevServerConfig(string explicitPath, string rootDir)
    {
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(explicitPath))
        {
            candidates.Add(Path.IsPathRooted(explicitPath) ? explicitPath : Path.GetFullPath(Path.Combine(Directory.GetCurrentDirectory(), explicitPath)));
        }
        else
        {
            candidates.Add(Path.Combine(rootDir, "dev-server.config.json"));
            candidates.Add(Path.Combine(rootDir, "dev-server", "dev-server.config.json"));
        }

        foreach (var candidate in candidates)
        {
            if (File.Exists(candidate))
            {
                var raw = File.ReadAllText(candidate, Encoding.UTF8);
                var docOpts = new JsonNodeOptions();
                var parsed = JsonNode.Parse(raw, docOpts, new JsonDocumentOptions
                {
                    CommentHandling = JsonCommentHandling.Skip,
                    AllowTrailingCommas = true
                }) as JsonObject;
                if (parsed is not null) return (candidate, parsed);
            }
        }

        if (!string.IsNullOrWhiteSpace(explicitPath))
            throw new FileNotFoundException($"Config file not found: {explicitPath}");
        return null;
    }

    private static (string Name, JsonObject Profile)? FindNamedEnvironment(JsonObject? envsObj, string rawName)
    {
        if (envsObj is null || string.IsNullOrWhiteSpace(rawName)) return null;
        var target = rawName.Trim();
        foreach (var kv in envsObj)
        {
            if (string.Equals(kv.Key, target, StringComparison.OrdinalIgnoreCase) && kv.Value is JsonObject profile)
            {
                return (kv.Key, profile);
            }
        }
        return null;
    }

    private static string NormalizeSecurityPolicy(string? raw)
    {
        var s = (raw ?? "").Trim().ToUpperInvariant();
        return s is "AUDIT" or "SAFE" or "STRICT" ? s : "";
    }

    private static List<string> ParseOriginsList(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return new List<string>();
        return raw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(x => !string.IsNullOrEmpty(x))
            .ToList();
    }

    private static bool? ParseBoolEnv(string? raw)
    {
        var s = (raw ?? "").Trim().ToLowerInvariant();
        if (s is "1" or "true" or "yes") return true;
        if (s is "0" or "false" or "no") return false;
        return null;
    }

    private static ProxyOptions ParseArgs(string[] args, string rootDir)
    {
        var configPath = (Environment.GetEnvironmentVariable("DV_CONFIG") ?? "").Trim();
        var rawEnv = "";
        int? cliPort = null;
        var cliAuth = "";
        var cliClientId = "";
        var cliTenant = "";
        var cliLog = "";
        bool? cliLocalOnly = null;
        bool? cliReadOnly = null;
        var cliPolicy = "";
        var cliOrigins = new List<string>();
        var buildManifest = false;
        var buildBundle = false;
        var bundleOut = "";
        var uncompressed = false;
        var help = false;

        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (arg is "--help" or "-h") help = true;
            else if (arg == "--local-only") cliLocalOnly = true;
            else if (arg == "--read-only") cliReadOnly = true;
            else if (arg == "--build-manifest") buildManifest = true;
            else if (arg == "--build-bundle")
            {
                buildBundle = true;
                if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal)) bundleOut = args[++i];
            }
            else if (arg.StartsWith("--build-bundle=", StringComparison.Ordinal)) { buildBundle = true; bundleOut = arg[15..]; }
            else if (arg is "--uncompressed" or "--no-compress") uncompressed = true;
            else if (arg == "--config" && i + 1 < args.Length) configPath = args[++i];
            else if (arg.StartsWith("--config=", StringComparison.Ordinal)) configPath = arg[9..];
            else if (arg == "--env" && i + 1 < args.Length) rawEnv = args[++i];
            else if (arg.StartsWith("--env=")) rawEnv = arg[6..];
            else if (arg == "--port" && i + 1 < args.Length) cliPort = int.TryParse(args[++i], out var pv) && pv > 0 ? pv : null;
            else if (arg.StartsWith("--port=")) cliPort = int.TryParse(arg[7..], out var pv2) && pv2 > 0 ? pv2 : null;
            else if (arg == "--auth" && i + 1 < args.Length) cliAuth = args[++i].Trim().ToLowerInvariant();
            else if (arg.StartsWith("--auth=")) cliAuth = arg[7..].Trim().ToLowerInvariant();
            else if (arg == "--client-id" && i + 1 < args.Length) cliClientId = args[++i].Trim();
            else if (arg.StartsWith("--client-id=", StringComparison.Ordinal)) cliClientId = arg[12..].Trim();
            else if ((arg == "--tenant" || arg == "--tenant-id") && i + 1 < args.Length) cliTenant = args[++i].Trim();
            else if (arg.StartsWith("--tenant=", StringComparison.Ordinal)) cliTenant = arg[9..].Trim();
            else if (arg.StartsWith("--tenant-id=", StringComparison.Ordinal)) cliTenant = arg[12..].Trim();
            else if (arg == "--policy" && i + 1 < args.Length) cliPolicy = args[++i].Trim().ToLowerInvariant();
            else if (arg.StartsWith("--policy=", StringComparison.Ordinal)) cliPolicy = arg[9..].Trim().ToLowerInvariant();
            else if (arg == "--allow-origin" && i + 1 < args.Length) cliOrigins.AddRange(ParseOriginsList(args[++i]));
            else if (arg.StartsWith("--allow-origin=", StringComparison.Ordinal)) cliOrigins.AddRange(ParseOriginsList(arg[15..]));
            else if (arg is "--verbose" or "-v") cliLog = "all";
            else if (arg is "--quiet" or "-q") cliLog = "quiet";
            else if (arg == "--log" && i + 1 < args.Length) cliLog = args[++i].Trim().ToLowerInvariant();
            else if (arg.StartsWith("--log=", StringComparison.Ordinal)) cliLog = arg[6..].Trim().ToLowerInvariant();
        }

        var loadedCfg = (help || buildManifest || buildBundle) ? null : LoadDevServerConfig(configPath, rootDir);
        var cfg = loadedCfg?.Data;

        var envVarUrl = (Environment.GetEnvironmentVariable("DV_ENV_URL") ?? "").Trim();
        var envVarPort = int.TryParse(Environment.GetEnvironmentVariable("PORT"), out var ep) && ep > 0 ? ep : (int?)null;
        var envVarAuth = (Environment.GetEnvironmentVariable("DV_AUTH_MODE") ?? "").Trim().ToLowerInvariant();
        var envVarClientId = (Environment.GetEnvironmentVariable("DV_CLIENT_ID") ?? "").Trim();
        var envVarTenantId = (Environment.GetEnvironmentVariable("DV_TENANT_ID") ?? "").Trim();
        var envVarLog = (Environment.GetEnvironmentVariable("DV_LOG_MODE") ?? "").Trim().ToLowerInvariant();
        var envVarReadOnly = ParseBoolEnv(Environment.GetEnvironmentVariable("DV_READ_ONLY"));
        var envVarPolicy = (Environment.GetEnvironmentVariable("DV_SECURITY_POLICY") ?? "").Trim().ToLowerInvariant();
        var envVarOrigins = ParseOriginsList(Environment.GetEnvironmentVariable("DV_ALLOW_ORIGINS"));

        var activeEnvName = "";
        JsonObject? profile = null;
        var envsObj = cfg?["environments"] as JsonObject;
        var requestedEnv = !string.IsNullOrEmpty(rawEnv) ? rawEnv : envVarUrl;

        if (!string.IsNullOrEmpty(requestedEnv))
        {
            var found = FindNamedEnvironment(envsObj, requestedEnv);
            if (found is not null)
            {
                activeEnvName = found.Value.Name;
                profile = found.Value.Profile;
            }
        }
        else
        {
            var defName = cfg?["defaultEnvironment"]?.GetValue<string>() ?? "";
            var found = FindNamedEnvironment(envsObj, defName);
            if (found is not null)
            {
                activeEnvName = found.Value.Name;
                profile = found.Value.Profile;
            }
        }

        static string Str(JsonObject? obj, string key) => obj?[key]?.GetValueKind() == JsonValueKind.String ? obj[key]!.GetValue<string>() : "";
        static int? Num(JsonObject? obj, string key) => obj?[key] is JsonValue jv && jv.TryGetValue<int>(out var n) && n > 0 ? n : null;
        static bool? Bool(JsonObject? obj, string key) => obj?[key] is JsonValue jv && jv.TryGetValue<bool>(out var b) ? b : null;
        static List<string> OriginsFromJson(JsonObject? obj, string key)
        {
            if (obj?[key] is JsonArray arr)
            {
                return arr.Select(x => x?.GetValueKind() == JsonValueKind.String ? x.GetValue<string>().Trim() : "")
                    .Where(x => !string.IsNullOrEmpty(x)).ToList();
            }
            if (obj?[key]?.GetValueKind() == JsonValueKind.String)
                return ParseOriginsList(obj[key]!.GetValue<string>());
            return new List<string>();
        }

        var rawResolvedUrl = profile is not null
            ? (Str(profile, "url") is { Length: > 0 } u ? u : (Str(profile, "envUrl") is { Length: > 0 } eu ? eu : Str(profile, "env")))
            : (!string.IsNullOrEmpty(requestedEnv) ? requestedEnv : (Str(cfg, "envUrl") is { Length: > 0 } ceu ? ceu : Str(cfg, "env")));

        var cfgAuth = Str(profile, "auth") is { Length: > 0 } pa ? pa : Str(cfg, "auth");
        var cfgClientId = Str(profile, "clientId") is { Length: > 0 } pci ? pci : Str(cfg, "clientId");
        var cfgTenantId = Str(profile, "tenantId") is { Length: > 0 } pti ? pti : Str(cfg, "tenantId");
        var cfgLog = Str(profile, "logMode") is { Length: > 0 } pl ? pl : Str(cfg, "logMode");
        var rawCfgToken = Str(profile, "token") is { Length: > 0 } pt ? pt
            : (Str(profile, "bearerToken") is { Length: > 0 } pbt ? pbt
            : (Str(cfg, "token") is { Length: > 0 } ct ? ct : Str(cfg, "bearerToken")));

        var resolvedPort = cliPort ?? envVarPort ?? Num(profile, "port") ?? Num(cfg, "port") ?? 8787;
        var rawPolicy = !string.IsNullOrEmpty(cliPolicy) ? cliPolicy
            : (!string.IsNullOrEmpty(envVarPolicy) ? envVarPolicy
            : (Str(profile, "minSecurityPolicy") is { Length: > 0 } pmp ? pmp
            : (Str(profile, "policy") is { Length: > 0 } pp ? pp
            : (Str(cfg, "minSecurityPolicy") is { Length: > 0 } cmp ? cmp : Str(cfg, "policy")))));

        var policyIsReadOnly = Regex.IsMatch(rawPolicy.Trim(), @"^read-?only$", RegexOptions.IgnoreCase);
        var readOnly = cliReadOnly ?? envVarReadOnly ?? Bool(profile, "readOnly") ?? Bool(cfg, "readOnly") ?? false;
        if (policyIsReadOnly) readOnly = true;

        var minSecurityPolicy = NormalizeSecurityPolicy(rawPolicy);
        if (readOnly && (string.IsNullOrEmpty(minSecurityPolicy) || minSecurityPolicy == "AUDIT"))
            minSecurityPolicy = "SAFE";

        var cfgOrigins = OriginsFromJson(profile, "allowedOrigins");
        if (cfgOrigins.Count == 0) cfgOrigins = OriginsFromJson(cfg, "allowedOrigins");
        var defaultOrigins = new List<string> { $"http://127.0.0.1:{resolvedPort}", $"http://localhost:{resolvedPort}", "https://dataverseopentools.github.io" };
        var allowedOrigins = cliOrigins.Count > 0 ? cliOrigins : (envVarOrigins.Count > 0 ? envVarOrigins : (cfgOrigins.Count > 0 ? cfgOrigins : defaultOrigins));

        return new ProxyOptions
        {
            ConfigFile = loadedCfg is not null ? Path.GetRelativePath(rootDir, loadedCfg.Value.Path) : "",
            ConfigFullPath = loadedCfg is not null ? loadedCfg.Value.Path : "",
            ActiveEnvName = activeEnvName,
            ConfigToken = CleanBearer(rawCfgToken),
            EnvUrl = NormalizeEnvUrl(rawResolvedUrl),
            Port = resolvedPort,
            Auth = !string.IsNullOrEmpty(cliAuth) ? cliAuth : (!string.IsNullOrEmpty(envVarAuth) ? envVarAuth : (!string.IsNullOrEmpty(cfgAuth) ? cfgAuth.Trim().ToLowerInvariant() : "auto")),
            ClientId = !string.IsNullOrEmpty(cliClientId) ? cliClientId : (!string.IsNullOrEmpty(envVarClientId) ? envVarClientId : (!string.IsNullOrEmpty(cfgClientId) ? cfgClientId.Trim() : DefaultEntraClientId)),
            TenantId = !string.IsNullOrEmpty(cliTenant) ? cliTenant : (!string.IsNullOrEmpty(envVarTenantId) ? envVarTenantId : (!string.IsNullOrEmpty(cfgTenantId) ? cfgTenantId.Trim() : DefaultEntraTenant)),
            LogMode = !string.IsNullOrEmpty(cliLog) ? cliLog : (!string.IsNullOrEmpty(envVarLog) ? envVarLog : (!string.IsNullOrEmpty(cfgLog) ? cfgLog.Trim().ToLowerInvariant() : "api")),
            LocalOnly = cliLocalOnly ?? Bool(profile, "localOnly") ?? Bool(cfg, "localOnly") ?? false,
            ReadOnly = readOnly,
            MinSecurityPolicy = minSecurityPolicy,
            AllowedOrigins = allowedOrigins,
            BuildManifest = buildManifest,
            BuildBundle = buildBundle,
            BundleOut = bundleOut,
            Uncompressed = uncompressed,
            Help = help
        };
    }

    private static string CleanBearer(string? raw)
    {
        var s = (raw ?? "").Trim();
        if (s.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            s = s[7..].Trim();
        return s;
    }

    private static string NormalizeEnvUrl(string raw)
    {
        var s = (raw ?? "").Trim();
        if (string.IsNullOrEmpty(s)) return "";
        if (!s.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !s.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            s = "https://" + s;
        }
        return Uri.TryCreate(s, UriKind.Absolute, out var uri)
            ? uri.GetLeftPart(UriPartial.Authority)
            : s.TrimEnd('/');
    }

    private static string ResolveVsCodePacPath()
    {
        var candidates = new List<string>();
        var exeName = OperatingSystem.IsWindows() ? "pac.exe" : "pac";
        if (OperatingSystem.IsWindows())
        {
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            if (!string.IsNullOrEmpty(appData))
            {
                candidates.Add(Path.Combine(appData, "Code", "User", "globalStorage", "microsoft-isvexptools.powerplatform-vscode", "pac", "tools", "pac.exe"));
                candidates.Add(Path.Combine(appData, "Code - Insiders", "User", "globalStorage", "microsoft-isvexptools.powerplatform-vscode", "pac", "tools", "pac.exe"));
            }
        }
        else
        {
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (!string.IsNullOrEmpty(home))
            {
                if (OperatingSystem.IsMacOS())
                    candidates.Add(Path.Combine(home, "Library", "Application Support", "Code", "User", "globalStorage", "microsoft-isvexptools.powerplatform-vscode", "pac", "tools", "pac"));
                else
                    candidates.Add(Path.Combine(home, ".config", "Code", "User", "globalStorage", "microsoft-isvexptools.powerplatform-vscode", "pac", "tools", "pac"));
                candidates.Add(Path.Combine(home, ".dotnet", "tools", exeName));
            }
        }
        return candidates.FirstOrDefault(File.Exists) ?? "";
    }

    private static string RunCli(string fileName, string arguments, int timeoutMs = 15000)
    {
        static (int exitCode, string stdout, string stderr) Exec(string exe, string args, int ms)
        {
            var psi = new ProcessStartInfo
            {
                FileName = exe,
                Arguments = args,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start `{exe}`.");
            var stdoutTask = proc.StandardOutput.ReadToEndAsync();
            var stderrTask = proc.StandardError.ReadToEndAsync();
            if (!proc.WaitForExit(ms))
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                throw new TimeoutException($"`{exe}` timed out after {ms}ms.");
            }
            return (proc.ExitCode, stdoutTask.GetAwaiter().GetResult(), stderrTask.GetAwaiter().GetResult());
        }

        (int exitCode, string stdout, string stderr) result;
        try
        {
            result = Exec(fileName, arguments, timeoutMs);
        }
        catch (Exception ex) when (fileName == "pac" || OperatingSystem.IsWindows())
        {
            if (OperatingSystem.IsWindows())
            {
                try
                {
                    result = Exec("cmd.exe", $"/d /s /c {fileName} {arguments}", timeoutMs);
                }
                catch when (fileName == "pac")
                {
                    var vsPac = ResolveVsCodePacPath();
                    if (string.IsNullOrEmpty(vsPac)) throw;
                    result = Exec(vsPac, arguments, timeoutMs);
                }
            }
            else if (fileName == "pac")
            {
                var vsPac = ResolveVsCodePacPath();
                if (string.IsNullOrEmpty(vsPac)) throw new InvalidOperationException($"`pac` not found: {ex.Message}", ex);
                result = Exec(vsPac, arguments, timeoutMs);
            }
            else
            {
                throw;
            }
        }

        if (result.exitCode != 0)
        {
            var msg = string.IsNullOrWhiteSpace(result.stderr) ? result.stdout : result.stderr;
            throw new InvalidOperationException($"`{fileName}` exited with {result.exitCode}: {msg.Trim()}");
        }
        return result.stdout;
    }

    private static string DetectPacOrgUrl()
    {
        try
        {
            var listOut = Regex.Replace(RunCli("pac", "auth list", 15000) ?? "", @"\x1B\[[0-9;]*[A-Za-z]", "");
            foreach (var line in listOut.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (Regex.IsMatch(line, @"^\s*\[\d+\]\s+\*"))
                {
                    var lm = PacUrlRegex.Match(line);
                    if (lm.Success) return lm.Value.TrimEnd('/');
                }
            }
        }
        catch
        {
            // Fall back to `pac org who` below.
        }
        try
        {
            var output = Regex.Replace(RunCli("pac", "org who", 45000) ?? "", @"\x1B\[[0-9;]*[A-Za-z]", "");
            var match = PacUrlRegex.Match(output);
            return match.Success ? match.Value.TrimEnd('/') : "";
        }
        catch
        {
            return "";
        }
    }

    private static string ExtractJwtFromOutput(string? raw)
    {
        var clean = Regex.Replace(raw ?? "", @"\x1B\[[0-9;]*[A-Za-z]", "");
        var eyMatches = Regex.Matches(clean, @"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+");
        if (eyMatches.Count > 0) return eyMatches[^1].Value;
        var lines = clean.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        for (var i = lines.Length - 1; i >= 0; i--)
        {
            var ln = lines[i];
            if (!ln.Any(char.IsWhiteSpace) && ln.Length > 40 && ln.Split('.').Length == 3)
                return ln;
        }
        return "";
    }

    private static string NormalizeAudTarget(string? raw)
    {
        var s = (raw ?? "").Trim().TrimEnd('/').ToLowerInvariant();
        if (string.IsNullOrEmpty(s)) return "";
        if (s.StartsWith("http://", StringComparison.Ordinal) || s.StartsWith("https://", StringComparison.Ordinal))
        {
            return Uri.TryCreate(s, UriKind.Absolute, out var u) ? u.GetLeftPart(UriPartial.Authority).ToLowerInvariant() : s;
        }
        return s;
    }

    private static bool IsPkceAuthMode(string mode) => mode is "oauth" or "login" or "interactive";
    private static bool IsDeviceAuthMode(string mode) => mode is "device" or "devicecode";

    private static string GetEntraAuthority(string envUrl, string tenantId)
    {
        var tenant = Uri.EscapeDataString(string.IsNullOrWhiteSpace(tenantId) ? DefaultEntraTenant : tenantId.Trim());
        var host = "https://login.microsoftonline.com";
        if (Uri.TryCreate(envUrl, UriKind.Absolute, out var u))
        {
            var h = u.Host.ToLowerInvariant();
            if (h.EndsWith(".dynamics.cn", StringComparison.Ordinal)) host = "https://login.chinacloudapi.cn";
            else if (h.EndsWith(".microsoftdynamics.us", StringComparison.Ordinal) || h.EndsWith(".appsplatform.us", StringComparison.Ordinal))
                host = "https://login.microsoftonline.us";
        }
        return $"{host}/{tenant}";
    }

    private static void CleanupPendingAuth()
    {
        Action? teardown;
        CancellationTokenSource? cts;
        lock (OAuthStateLock)
        {
            teardown = _oauthTeardown;
            cts = _oauthCts;
            _oauthTeardown = null;
            _oauthCts = null;
        }
        try { cts?.Cancel(); } catch { }
        try { teardown?.Invoke(); } catch { }
        try { cts?.Dispose(); } catch { }
    }

    private static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static string HtmlEncode(string? s) => WebUtility.HtmlEncode(s ?? "");

    private static string RenderOAuthCallbackHtml(bool ok, string title, string detail)
    {
        var accent = ok ? "#107c10" : "#d13438";
        return $$"""
<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>{{HtmlEncode(title)}}</title>
<style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#1e293b}
.card{border:1px solid #e2e8f0;border-top:4px solid {{accent}};border-radius:10px;padding:24px;box-shadow:0 4px 16px rgba(0,0,0,.06)}
h1{font-size:19px;margin:0 0 10px}p{font-size:14px;line-height:1.55;color:#475569;margin:0}</style></head>
<body><div class="card"><h1>{{HtmlEncode(title)}}</h1><p>{{HtmlEncode(detail)}}</p></div></body></html>
""";
    }

    private static bool OpenSystemBrowser(string targetUrl)
    {
        if (Environment.GetEnvironmentVariable("DV_NO_BROWSER") == "1") return false;
        try
        {
            if (OperatingSystem.IsMacOS())
                Process.Start(new ProcessStartInfo("open", targetUrl) { UseShellExecute = false });
            else if (OperatingSystem.IsWindows())
                Process.Start(new ProcessStartInfo(targetUrl) { UseShellExecute = true });
            else
                Process.Start(new ProcessStartInfo("xdg-open", targetUrl) { UseShellExecute = false });
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static async Task<(int Status, JsonObject? Json, string Raw)> FormPostJsonAsync(string url, IEnumerable<KeyValuePair<string, string>> formParams, CancellationToken ct = default)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new FormUrlEncodedContent(formParams)
        };
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var resp = await Http.SendAsync(req, ct);
        var text = await resp.Content.ReadAsStringAsync(ct);
        JsonObject? json = null;
        try { json = JsonNode.Parse(text) as JsonObject; } catch { }
        return ((int)resp.StatusCode, json, text);
    }

    private static Dictionary<string, string> ParseQueryString(string query)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var q = (query ?? "").TrimStart('?');
        if (string.IsNullOrEmpty(q)) return result;
        foreach (var pair in q.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var idx = pair.IndexOf('=');
            if (idx < 0)
            {
                result[Uri.UnescapeDataString(pair.Replace('+', ' '))] = "";
            }
            else
            {
                var k = Uri.UnescapeDataString(pair[..idx].Replace('+', ' '));
                var v = Uri.UnescapeDataString(pair[(idx + 1)..].Replace('+', ' '));
                result[k] = v;
            }
        }
        return result;
    }

    private static (bool Ok, string Aud, string Reason) ValidateJwtForDataverse(string token, string envUrl, string sourceLabel)
    {
        var parts = (token ?? "").Trim().Split('.');
        if (parts.Length != 3) return (true, "", "");
        JsonObject? claims;
        try
        {
            var b64 = parts[1].Replace('-', '+').Replace('_', '/');
            b64 += (b64.Length % 4) switch { 2 => "==", 3 => "=", _ => "" };
            var json = Encoding.UTF8.GetString(Convert.FromBase64String(b64));
            claims = JsonNode.Parse(json) as JsonObject;
        }
        catch
        {
            return (true, "", "");
        }
        if (claims is null) return (true, "", "");

        if (claims["exp"] is JsonValue expVal && expVal.TryGetValue<long>(out var expUnix))
        {
            var expTime = DateTimeOffset.FromUnixTimeSeconds(expUnix);
            if (expTime <= DateTimeOffset.UtcNow.AddSeconds(15))
            {
                var expAud = claims["aud"]?.ToString() ?? "";
                return (false, expAud, $"Token from {sourceLabel} expired at {expTime:O}. Re-authenticate (`--auth oauth`, `--auth az`, or `pac auth create --environment {(string.IsNullOrEmpty(envUrl) ? "https://yourorg.crm.dynamics.com" : envUrl)}`).");
            }
        }

        var rawAuds = new List<string>();
        var audNode = claims["aud"];
        if (audNode is JsonArray arr)
        {
            foreach (var item in arr)
            {
                var s = item?.ToString();
                if (!string.IsNullOrWhiteSpace(s)) rawAuds.Add(s);
            }
        }
        else if (audNode is not null)
        {
            var s = audNode.ToString();
            if (!string.IsNullOrWhiteSpace(s)) rawAuds.Add(s);
        }

        var joinedAud = string.Join(", ", rawAuds);
        if (!string.IsNullOrEmpty(envUrl) && rawAuds.Count > 0)
        {
            var targetOrigin = NormalizeAudTarget(envUrl);
            var matched = rawAuds.Any(a =>
            {
                var norm = NormalizeAudTarget(a);
                return norm == targetOrigin || norm == "00000007-0000-0000-c000-000000000000";
            });
            if (!matched)
            {
                var isPp = rawAuds.Any(a => Regex.IsMatch(a, @"powerplatform\.com|powerapps\.com|bap\.microsoft\.com|graph\.microsoft\.com", RegexOptions.IgnoreCase));
                var fixHint = isPp
                    ? $"Newer PAC CLI profiles (UNIVERSAL) return a Power Platform API token ({joinedAud}) from `pac auth token` instead of a Dataverse org token. Fix: sign in via built-in Entra OAuth (`--auth oauth` or `--auth device`), run `az login` with `--auth az`, or set a Dataverse token in `dev-server.config.json` / `DV_TOKEN`."
                    : $"Switch your active PAC profile (`pac auth list` / `pac auth select` / `pac auth create --environment {envUrl}`), use `--auth oauth`, or start with `--auth az`.";
                return (false, joinedAud, $"Token from {sourceLabel} has audience '{joinedAud}' which does not match target Dataverse URL '{envUrl}'. {fixHint}");
            }
        }

        return (true, joinedAud, "");
    }

    private static string ReloadConfigTokenFromDisk(ProxyOptions opts)
    {
        if (string.IsNullOrEmpty(opts.ConfigFullPath) || !File.Exists(opts.ConfigFullPath))
            return opts.ConfigToken;
        try
        {
            var raw = File.ReadAllText(opts.ConfigFullPath, Encoding.UTF8);
            var cfg = JsonNode.Parse(raw, new JsonNodeOptions(), new JsonDocumentOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true
            }) as JsonObject;
            if (cfg is null) return opts.ConfigToken;
            var prof = !string.IsNullOrEmpty(opts.ActiveEnvName)
                ? FindNamedEnvironment(cfg["environments"] as JsonObject, opts.ActiveEnvName)?.Profile
                : null;
            static string S(JsonObject? o, string k) => o?[k]?.GetValueKind() == JsonValueKind.String ? o[k]!.GetValue<string>() : "";
            var tok = S(prof, "token") is { Length: > 0 } pt ? pt
                : (S(prof, "bearerToken") is { Length: > 0 } pbt ? pbt
                : (S(cfg, "token") is { Length: > 0 } ct ? ct : S(cfg, "bearerToken")));
            return CleanBearer(tok);
        }
        catch
        {
            return opts.ConfigToken;
        }
    }

    private static CachedToken CacheOAuthTokenResponse(ProxyOptions opts, JsonObject? json, string sourceLabel, string authority, string clientId, string tenantId, bool userInitiated)
    {
        var accessToken = json?["access_token"]?.GetValueKind() == JsonValueKind.String ? json["access_token"]!.GetValue<string>() : "";
        if (string.IsNullOrWhiteSpace(accessToken))
        {
            var errDesc = json?["error_description"]?.ToString() ?? json?["error"]?.ToString() ?? "OAuth token endpoint returned no access_token.";
            throw new InvalidOperationException(errDesc.Split('\r', '\n')[0]);
        }
        var chk = ValidateJwtForDataverse(accessToken, opts.EnvUrl, sourceLabel);
        if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
        var refreshToken = json?["refresh_token"]?.GetValueKind() == JsonValueKind.String ? json["refresh_token"]!.GetValue<string>() : "";
        lock (OAuthStateLock)
        {
            if (string.IsNullOrEmpty(refreshToken) && _cachedToken is not null)
                refreshToken = _cachedToken.RefreshToken;
            _cachedToken = new CachedToken(accessToken, sourceLabel, chk.Aud, DateTimeOffset.UtcNow, refreshToken, authority, clientId, tenantId);
            if (userInitiated) _userOAuthActive = true;
            _pendingAuth = null;
            return _cachedToken;
        }
    }

    private static async Task<CachedToken?> RefreshOAuthTokenAsync(ProxyOptions opts)
    {
        CachedToken? prev;
        lock (OAuthStateLock) { prev = _cachedToken; }
        if (prev is null || string.IsNullOrEmpty(prev.RefreshToken) || string.IsNullOrEmpty(opts.EnvUrl)) return null;

        var clientId = string.IsNullOrEmpty(prev.ClientId) ? opts.ClientId : prev.ClientId;
        var tenantId = string.IsNullOrEmpty(prev.TenantId) ? opts.TenantId : prev.TenantId;
        var authority = string.IsNullOrEmpty(prev.Authority) ? GetEntraAuthority(opts.EnvUrl, tenantId) : prev.Authority;
        var scope = $"{NormalizeEnvUrl(opts.EnvUrl)}/.default offline_access";

        var resp = await FormPostJsonAsync($"{authority}/oauth2/v2.0/token", new[]
        {
            new KeyValuePair<string, string>("client_id", clientId),
            new KeyValuePair<string, string>("grant_type", "refresh_token"),
            new KeyValuePair<string, string>("refresh_token", prev.RefreshToken),
            new KeyValuePair<string, string>("scope", scope)
        });
        var hasAccess = resp.Json?["access_token"]?.GetValueKind() == JsonValueKind.String;
        if (!hasAccess)
        {
            lock (OAuthStateLock) { _cachedToken = null; }
            var errMsg = resp.Json?["error_description"]?.ToString() ?? resp.Json?["error"]?.ToString() ?? $"HTTP {resp.Status}";
            throw new InvalidOperationException($"Entra OAuth refresh failed: {errMsg.Split('\r', '\n')[0]}");
        }
        bool userInit;
        lock (OAuthStateLock) { userInit = _userOAuthActive; }
        return CacheOAuthTokenResponse(opts, resp.Json, string.IsNullOrEmpty(prev.Source) ? "Entra OAuth (refresh)" : prev.Source, authority, clientId, tenantId, userInit);
    }

    private sealed record PublicAuthStatusInfo(string AuthMode, bool OauthSupported, bool Authenticated, string TokenSource, object? PendingAuth);

    private static PublicAuthStatusInfo GetPublicAuthStatus(ProxyOptions opts)
    {
        CachedToken? cached;
        PendingAuthInfo? p;
        lock (OAuthStateLock)
        {
            cached = _cachedToken;
            p = _pendingAuth;
        }
        var hasValidToken = cached is not null && !string.IsNullOrEmpty(cached.Value) && DateTimeOffset.UtcNow - cached.FetchedAtUtc < TokenTtl;
        object? pendingObj = p is null ? null : new
        {
            flow = p.Flow,
            status = p.Status,
            authorizeUrl = p.AuthorizeUrl,
            verificationUri = p.VerificationUri,
            userCode = p.UserCode,
            message = p.Message,
            error = p.Error
        };
        return new PublicAuthStatusInfo(
            AuthMode: opts.Auth,
            OauthSupported: !opts.LocalOnly && !string.IsNullOrEmpty(opts.EnvUrl),
            Authenticated: hasValidToken,
            TokenSource: hasValidToken ? cached!.Source : "",
            PendingAuth: pendingObj);
    }

    private static async Task WriteTcpHttpResponseAsync(NetworkStream stream, int statusCode, string reason, string contentType, string bodyText)
    {
        var bodyBytes = Encoding.UTF8.GetBytes(bodyText ?? "");
        var header = $"HTTP/1.1 {statusCode} {reason}\r\nContent-Type: {contentType}\r\nContent-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n";
        var hdrBytes = Encoding.ASCII.GetBytes(header);
        await stream.WriteAsync(hdrBytes);
        if (bodyBytes.Length > 0) await stream.WriteAsync(bodyBytes);
        await stream.FlushAsync();
    }

    private static Task<PendingAuthInfo> StartPkceAuthFlowAsync(ProxyOptions opts, bool openBrowser, bool userInitiated)
    {
        if (string.IsNullOrEmpty(opts.EnvUrl))
            throw new InvalidOperationException("Target Dataverse Environment URL is required for Entra OAuth sign-in.");

        lock (OAuthStateLock)
        {
            if (_inFlightOAuthTask is not null && !_inFlightOAuthTask.IsCompleted && _pendingAuth is { Flow: "pkce", Status: "pending" })
            {
                if (openBrowser && !string.IsNullOrEmpty(_pendingAuth.AuthorizeUrl))
                    OpenSystemBrowser(_pendingAuth.AuthorizeUrl);
                return Task.FromResult(_pendingAuth);
            }
        }

        CleanupPendingAuth();

        var clientId = string.IsNullOrEmpty(opts.ClientId) ? DefaultEntraClientId : opts.ClientId;
        var tenantId = string.IsNullOrEmpty(opts.TenantId) ? DefaultEntraTenant : opts.TenantId;
        var authority = GetEntraAuthority(opts.EnvUrl, tenantId);
        var scope = $"{NormalizeEnvUrl(opts.EnvUrl)}/.default offline_access";
        var verifierBytes = RandomNumberGenerator.GetBytes(32);
        var codeVerifier = Base64UrlEncode(verifierBytes);
        var codeChallenge = Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(codeVerifier)));
        var expectedState = Base64UrlEncode(RandomNumberGenerator.GetBytes(16));

        var tcp4 = new TcpListener(IPAddress.Loopback, 0);
        tcp4.Start();
        var cbPort = ((IPEndPoint)tcp4.LocalEndpoint).Port;
        TcpListener? tcp6 = null;
        try
        {
            tcp6 = new TcpListener(IPAddress.IPv6Loopback, cbPort);
            tcp6.Start();
        }
        catch
        {
            try { tcp6?.Stop(); } catch { }
            tcp6 = null;
        }

        var redirectUri = $"http://localhost:{cbPort}/callback";
        var authorizeUrl = $"{authority}/oauth2/v2.0/authorize?" +
            $"client_id={Uri.EscapeDataString(clientId)}" +
            $"&response_type=code" +
            $"&redirect_uri={Uri.EscapeDataString(redirectUri)}" +
            $"&response_mode=query" +
            $"&scope={Uri.EscapeDataString(scope)}" +
            $"&state={Uri.EscapeDataString(expectedState)}" +
            $"&code_challenge={Uri.EscapeDataString(codeChallenge)}" +
            $"&code_challenge_method=S256" +
            $"&prompt=select_account";

        var cts = new CancellationTokenSource(TimeSpan.FromMinutes(5));
        void Teardown()
        {
            try { tcp4.Stop(); } catch { }
            try { tcp6?.Stop(); } catch { }
        }

        var pending = new PendingAuthInfo(
            Flow: "pkce",
            Status: "pending",
            AuthorizeUrl: authorizeUrl,
            Message: "Complete Microsoft Entra sign-in in your browser, then return here.");

        var opened = openBrowser && OpenSystemBrowser(authorizeUrl);
        Console.WriteLine($"\n[dev-server] Microsoft Entra Browser Sign-In ({opts.EnvUrl}):");
        Console.WriteLine($"  {(opened ? "Opened browser tab. If needed, open" : "Open")} URL: {authorizeUrl}\n");

        var bgTask = Task.Run<CachedToken?>(async () =>
        {
            try
            {
                while (!cts.IsCancellationRequested)
                {
                    var tasks = new List<Task<TcpClient>> { tcp4.AcceptTcpClientAsync(cts.Token).AsTask() };
                    if (tcp6 is not null) tasks.Add(tcp6.AcceptTcpClientAsync(cts.Token).AsTask());
                    foreach (var t in tasks)
                        _ = t.ContinueWith(static x => _ = x.Exception, TaskContinuationOptions.OnlyOnFaulted);
                    var done = await Task.WhenAny(tasks);
                    using var client = await done;
                    using var stream = client.GetStream();
                    using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
                    var reqLine = await reader.ReadLineAsync();
                    if (string.IsNullOrEmpty(reqLine)) continue;
                    string? hdr;
                    while (!string.IsNullOrEmpty(hdr = await reader.ReadLineAsync())) { }

                    var parts = reqLine.Split(' ');
                    var rawTarget = parts.Length >= 2 ? parts[1] : "/";
                    var qIdx = rawTarget.IndexOf('?');
                    var pathOnly = qIdx >= 0 ? rawTarget[..qIdx] : rawTarget;
                    if (!string.Equals(pathOnly, "/callback", StringComparison.Ordinal))
                    {
                        await WriteTcpHttpResponseAsync(stream, 404, "Not Found", "text/plain; charset=utf-8", "Not Found");
                        continue;
                    }

                    var queryMap = ParseQueryString(qIdx >= 0 ? rawTarget[qIdx..] : "");
                    queryMap.TryGetValue("error", out var errCode);
                    queryMap.TryGetValue("error_description", out var errDesc);
                    queryMap.TryGetValue("code", out var code);
                    queryMap.TryGetValue("state", out var retState);

                    var stA = Encoding.UTF8.GetBytes(retState ?? "");
                    var stB = Encoding.UTF8.GetBytes(expectedState);
                    var stateOk = stA.Length == stB.Length && stA.Length > 0 && CryptographicOperations.FixedTimeEquals(stA, stB);

                    if (!string.IsNullOrEmpty(errCode) || string.IsNullOrEmpty(code) || !stateOk)
                    {
                        var errMsg = !string.IsNullOrEmpty(errDesc) ? errDesc : (!string.IsNullOrEmpty(errCode) ? errCode : (!stateOk ? "OAuth state validation failed." : "Missing authorization code."));
                        await WriteTcpHttpResponseAsync(stream, 400, "Bad Request", "text/html; charset=utf-8",
                            RenderOAuthCallbackHtml(false, "Dataverse sign-in failed", errMsg));
                        lock (OAuthStateLock)
                        {
                            _pendingAuth = new PendingAuthInfo("pkce", "error", AuthorizeUrl: authorizeUrl, Error: errMsg);
                            _inFlightOAuthTask = null;
                        }
                        return null;
                    }

                    try
                    {
                        var tokResp = await FormPostJsonAsync($"{authority}/oauth2/v2.0/token", new[]
                        {
                            new KeyValuePair<string, string>("client_id", clientId),
                            new KeyValuePair<string, string>("grant_type", "authorization_code"),
                            new KeyValuePair<string, string>("code", code!),
                            new KeyValuePair<string, string>("redirect_uri", redirectUri),
                            new KeyValuePair<string, string>("code_verifier", codeVerifier),
                            new KeyValuePair<string, string>("scope", scope)
                        });
                        var cached = CacheOAuthTokenResponse(opts, tokResp.Json, "Entra OAuth (browser)", authority, clientId, tenantId, userInitiated);
                        await WriteTcpHttpResponseAsync(stream, 200, "OK", "text/html; charset=utf-8",
                            RenderOAuthCallbackHtml(true, "Signed in to Dataverse Open Tools", "Authentication succeeded. You can close this tab and return to the workbench."));
                        Console.WriteLine($"[dev-server] Entra OAuth browser sign-in succeeded ({cached.Aud}, kept in .NET memory only).");
                        lock (OAuthStateLock) { _inFlightOAuthTask = null; }
                        return cached;
                    }
                    catch (Exception ex)
                    {
                        await WriteTcpHttpResponseAsync(stream, 500, "Error", "text/html; charset=utf-8",
                            RenderOAuthCallbackHtml(false, "Dataverse sign-in failed", ex.Message));
                        lock (OAuthStateLock)
                        {
                            _pendingAuth = new PendingAuthInfo("pkce", "error", AuthorizeUrl: authorizeUrl, Error: ex.Message);
                            _inFlightOAuthTask = null;
                        }
                        return null;
                    }
                }
            }
            catch (OperationCanceledException)
            {
                lock (OAuthStateLock)
                {
                    if (_pendingAuth is { Flow: "pkce", Status: "pending" })
                        _pendingAuth = new PendingAuthInfo("pkce", "error", AuthorizeUrl: authorizeUrl, Error: "Timed out waiting for browser sign-in callback (5 min).");
                    _inFlightOAuthTask = null;
                }
            }
            catch (Exception ex)
            {
                lock (OAuthStateLock)
                {
                    if (_pendingAuth is { Flow: "pkce", Status: "pending" })
                        _pendingAuth = new PendingAuthInfo("pkce", "error", AuthorizeUrl: authorizeUrl, Error: ex.Message);
                    _inFlightOAuthTask = null;
                }
            }
            finally
            {
                Teardown();
            }
            return null;
        });

        lock (OAuthStateLock)
        {
            _oauthCts = cts;
            _oauthTeardown = Teardown;
            _pendingAuth = pending;
            _inFlightOAuthTask = bgTask;
        }
        return Task.FromResult(pending);
    }

    private static async Task<PendingAuthInfo> StartDeviceCodeAuthFlowAsync(ProxyOptions opts, bool userInitiated)
    {
        if (string.IsNullOrEmpty(opts.EnvUrl))
            throw new InvalidOperationException("Target Dataverse Environment URL is required for Entra Device Code sign-in.");

        lock (OAuthStateLock)
        {
            if (_inFlightOAuthTask is not null && !_inFlightOAuthTask.IsCompleted && _pendingAuth is { Flow: "device", Status: "pending" })
                return _pendingAuth;
        }

        CleanupPendingAuth();

        var clientId = string.IsNullOrEmpty(opts.ClientId) ? DefaultEntraClientId : opts.ClientId;
        var tenantId = string.IsNullOrEmpty(opts.TenantId) ? DefaultEntraTenant : opts.TenantId;
        var authority = GetEntraAuthority(opts.EnvUrl, tenantId);
        var scope = $"{NormalizeEnvUrl(opts.EnvUrl)}/.default offline_access";

        var dcResp = await FormPostJsonAsync($"{authority}/oauth2/v2.0/devicecode", new[]
        {
            new KeyValuePair<string, string>("client_id", clientId),
            new KeyValuePair<string, string>("scope", scope)
        });
        var dc = dcResp.Json;
        var deviceCode = dc?["device_code"]?.ToString() ?? "";
        var userCode = dc?["user_code"]?.ToString() ?? "";
        if (string.IsNullOrEmpty(deviceCode) || string.IsNullOrEmpty(userCode))
        {
            var err = dc?["error_description"]?.ToString() ?? dc?["error"]?.ToString() ?? $"HTTP {dcResp.Status}";
            throw new InvalidOperationException($"Device code request failed: {err.Split('\r', '\n')[0]}");
        }

        var verificationUri = dc?["verification_uri"]?.ToString() ?? dc?["verification_url"]?.ToString() ?? "https://microsoft.com/devicelogin";
        var msg = dc?["message"]?.ToString() ?? $"Open {verificationUri} and enter code {userCode}.";
        var expiresSec = dc?["expires_in"] is JsonValue ev && ev.TryGetValue<int>(out var es) && es > 0 ? es : 900;
        var intervalSec = dc?["interval"] is JsonValue iv && iv.TryGetValue<int>(out var ins) && ins > 0 ? ins : 5;

        var cts = new CancellationTokenSource(TimeSpan.FromSeconds(expiresSec));
        var pending = new PendingAuthInfo("device", "pending", VerificationUri: verificationUri, UserCode: userCode, Message: msg);

        Console.WriteLine($"\n[dev-server] Microsoft Entra Device Code Sign-In ({opts.EnvUrl}):");
        Console.WriteLine($"  1. Open: {verificationUri}");
        Console.WriteLine($"  2. Enter code: {userCode}\n");

        var bgTask = Task.Run<CachedToken?>(async () =>
        {
            var delayMs = Math.Max(1000, intervalSec * 1000);
            try
            {
                while (!cts.IsCancellationRequested)
                {
                    await Task.Delay(delayMs, cts.Token);
                    var tokResp = await FormPostJsonAsync($"{authority}/oauth2/v2.0/token", new[]
                    {
                        new KeyValuePair<string, string>("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                        new KeyValuePair<string, string>("client_id", clientId),
                        new KeyValuePair<string, string>("device_code", deviceCode)
                    }, cts.Token);
                    var body = tokResp.Json;
                    if (body?["access_token"]?.GetValueKind() == JsonValueKind.String)
                    {
                        var cached = CacheOAuthTokenResponse(opts, body, "Entra OAuth (device code)", authority, clientId, tenantId, userInitiated);
                        Console.WriteLine($"[dev-server] Entra Device Code sign-in succeeded ({cached.Aud}, kept in .NET memory only).");
                        lock (OAuthStateLock) { _inFlightOAuthTask = null; }
                        return cached;
                    }
                    var errCode = body?["error"]?.ToString() ?? "";
                    if (errCode == "authorization_pending") continue;
                    if (errCode == "slow_down") { delayMs += 5000; continue; }
                    var errMsg = body?["error_description"]?.ToString() ?? errCode;
                    if (string.IsNullOrEmpty(errMsg)) errMsg = $"HTTP {tokResp.Status}";
                    lock (OAuthStateLock)
                    {
                        _pendingAuth = new PendingAuthInfo("device", "error", VerificationUri: verificationUri, UserCode: userCode, Error: errMsg.Split('\r', '\n')[0]);
                        _inFlightOAuthTask = null;
                    }
                    return null;
                }
            }
            catch (OperationCanceledException)
            {
                lock (OAuthStateLock)
                {
                    if (_pendingAuth is { Flow: "device", Status: "pending" })
                        _pendingAuth = new PendingAuthInfo("device", "error", VerificationUri: verificationUri, UserCode: userCode, Error: "Device code expired before sign-in completed.");
                    _inFlightOAuthTask = null;
                }
            }
            catch (Exception ex)
            {
                lock (OAuthStateLock)
                {
                    if (_pendingAuth is { Flow: "device", Status: "pending" })
                        _pendingAuth = new PendingAuthInfo("device", "error", VerificationUri: verificationUri, UserCode: userCode, Error: ex.Message);
                    _inFlightOAuthTask = null;
                }
            }
            return null;
        });

        lock (OAuthStateLock)
        {
            _oauthCts = cts;
            _pendingAuth = pending;
            _inFlightOAuthTask = bgTask;
        }
        return pending;
    }

    private static bool ShouldPreferDeviceCode(ProxyOptions opts)
    {
        if (IsDeviceAuthMode(opts.Auth)) return true;
        if (OperatingSystem.IsLinux() && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("DISPLAY")) && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WAYLAND_DISPLAY")))
            return true;
        if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("SSH_CONNECTION")) && !OperatingSystem.IsMacOS() && !OperatingSystem.IsWindows())
            return true;
        return false;
    }

    private static Task<PendingAuthInfo> StartInteractiveAuthAsync(ProxyOptions opts, string flow = "", bool openBrowser = true, bool userInitiated = false)
    {
        var chosen = !string.IsNullOrEmpty(flow) ? flow : (ShouldPreferDeviceCode(opts) ? "device" : "pkce");
        return chosen == "device"
            ? StartDeviceCodeAuthFlowAsync(opts, userInitiated)
            : StartPkceAuthFlowAsync(opts, openBrowser, userInitiated);
    }

    private static (string Value, string Source, string Aud)? AcquireToken(ProxyOptions opts, bool forceRefresh)
    {
        var envUrl = opts.EnvUrl;
        var authMode = opts.Auth;

        (string Value, string Source, string Aud)? TryEnv()
        {
            var raw = CleanBearer(Environment.GetEnvironmentVariable("DV_TOKEN"));
            if (string.IsNullOrEmpty(raw)) return null;
            var chk = ValidateJwtForDataverse(raw, envUrl, "DV_TOKEN env");
            if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
            return (raw, "DV_TOKEN env", chk.Aud);
        }

        (string Value, string Source, string Aud)? TryConfig()
        {
            var raw = CleanBearer(forceRefresh ? ReloadConfigTokenFromDisk(opts) : opts.ConfigToken);
            if (string.IsNullOrEmpty(raw)) return null;
            var srcName = string.IsNullOrEmpty(opts.ConfigFile) ? "dev-server.config.json" : opts.ConfigFile;
            var chk = ValidateJwtForDataverse(raw, envUrl, $"{srcName} token");
            if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
            return (raw, $"{srcName} token", chk.Aud);
        }

        (string Value, string Source, string Aud) TryPac()
        {
            var output = RunCli("pac", "auth token", 15000);
            var jwt = ExtractJwtFromOutput(output);
            if (string.IsNullOrEmpty(jwt))
                throw new InvalidOperationException($"Could not find JWT in `pac auth token` output. Run `pac auth create --environment {(string.IsNullOrEmpty(envUrl) ? "https://yourorg.crm.dynamics.com" : envUrl)}` or try `--auth oauth` / `--auth az`.");
            var chk = ValidateJwtForDataverse(jwt, envUrl, "pac auth token");
            if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
            return (jwt, "pac auth token", chk.Aud);
        }

        (string Value, string Source, string Aud) TryAz()
        {
            if (string.IsNullOrEmpty(envUrl))
                throw new InvalidOperationException("Environment URL is required for `az account get-access-token`.");
            var output = RunCli("az", $"account get-access-token --resource \"{envUrl}\" --query accessToken -o tsv", 15000).Trim();
            var jwt = ExtractJwtFromOutput(output);
            if (string.IsNullOrEmpty(jwt))
                throw new InvalidOperationException("Invalid token returned by `az account get-access-token`. Run `az login` first.");
            var chk = ValidateJwtForDataverse(jwt, envUrl, "az account get-access-token");
            if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
            return (jwt, "az account get-access-token", chk.Aud);
        }

        if (authMode == "env") return TryEnv() ?? throw new InvalidOperationException("DV_TOKEN env var is not set.");
        if (authMode == "config") return TryConfig() ?? throw new InvalidOperationException("No token/bearerToken found in JSON config.");
        if (authMode == "pac") return TryPac();
        if (authMode == "az") return TryAz();
        if (IsPkceAuthMode(authMode) || IsDeviceAuthMode(authMode))
            throw new InvalidOperationException("Entra OAuth sign-in is required (click \"Sign in with Microsoft Entra\" in the UI or restart with --auth oauth / --auth device).");

        var envTok = TryEnv();
        if (envTok is not null) return envTok;
        var cfgTok = TryConfig();
        if (cfgTok is not null) return cfgTok;

        var errs = new List<string>();
        try { return TryPac(); } catch (Exception ex) { errs.Add(ex.Message); }
        try { return TryAz(); } catch (Exception ex) { errs.Add(ex.Message); }
        throw new InvalidOperationException($"No non-interactive token source succeeded:\n  - {string.Join("\n  - ", errs)}\n  - Built-in Entra OAuth: start with --auth oauth / --auth device, or click \"Sign in with Microsoft Entra\" in the workbench.");
    }

    private static async Task<string?> GetBearerTokenAsync(ProxyOptions opts, bool forceRefresh)
    {
        if (opts.LocalOnly || string.IsNullOrEmpty(opts.EnvUrl)) return null;

        await TokenLock.WaitAsync();
        try
        {
            CachedToken? existing;
            PendingAuthInfo? pending;
            bool userOAuth;
            lock (OAuthStateLock)
            {
                existing = _cachedToken;
                pending = _pendingAuth;
                userOAuth = _userOAuthActive;
            }

            if (!forceRefresh && existing is not null && DateTimeOffset.UtcNow - existing.FetchedAtUtc < TokenTtl)
                return existing.Value;

            if (existing is not null && !string.IsNullOrEmpty(existing.RefreshToken) &&
                (opts.Auth == "auto" || IsPkceAuthMode(opts.Auth) || IsDeviceAuthMode(opts.Auth) || userOAuth))
            {
                try
                {
                    var refreshed = await RefreshOAuthTokenAsync(opts);
                    if (refreshed is not null) return refreshed.Value;
                }
                catch
                {
                    if (IsPkceAuthMode(opts.Auth) || IsDeviceAuthMode(opts.Auth) || userOAuth) throw;
                }
            }

            if (userOAuth && !forceRefresh && existing is not null)
                return existing.Value;

            if ((IsPkceAuthMode(opts.Auth) || IsDeviceAuthMode(opts.Auth)) && pending is { Status: "pending" })
            {
                var hint = pending.Flow == "device"
                    ? $"Open {pending.VerificationUri} and enter code {pending.UserCode}"
                    : $"Complete browser login at {pending.AuthorizeUrl}";
                throw new InvalidOperationException($"Microsoft Entra sign-in in progress ({hint}).");
            }

            var acquired = AcquireToken(opts, forceRefresh);
            if (acquired is null) return null;
            lock (OAuthStateLock)
            {
                _cachedToken = new CachedToken(acquired.Value.Value, acquired.Value.Source, acquired.Value.Aud, DateTimeOffset.UtcNow);
                return _cachedToken.Value;
            }
        }
        finally
        {
            TokenLock.Release();
        }
    }

    private static string? ResolveSafeLocalFile(string relName, string baseDir)
    {
        var pathPart = relName.Split('?')[0];
        var clean = Uri.UnescapeDataString(pathPart).TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
        var fullBase = Path.GetFullPath(baseDir);
        var resolved = Path.GetFullPath(Path.Combine(fullBase, clean));
        if (!resolved.StartsWith(fullBase + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(resolved, fullBase, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        return File.Exists(resolved) ? resolved : null;
    }

    private static List<(string Name, string DisplayName)> ListLocalToolWebResources(string rootDir, string toolsDir, string prefix = ToolPrefix)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var dir in new[] { toolsDir, rootDir })
        {
            if (!Directory.Exists(dir)) continue;
            foreach (var filePath in Directory.EnumerateFiles(dir, "*.html"))
            {
                var name = Path.GetFileName(filePath);
                if (name.StartsWith(prefix, StringComparison.Ordinal) &&
                    !string.Equals(name, $"{prefix}host.html", StringComparison.Ordinal) &&
                    !string.Equals(name, $"{prefix}template.html", StringComparison.Ordinal))
                {
                    seen.Add(name);
                }
            }
        }

        return seen
            .OrderBy(n => n, StringComparer.Ordinal)
            .Select(n => (n, n[prefix.Length..^5]))
            .ToList();
    }

    private static List<JsonObject> BuildToolsManifest(string rootDir, string toolsDir, string prefix = ToolPrefix)
    {
        var items = new List<(string Category, string Name, JsonObject Obj)>();
        foreach (var (wrName, _) in ListLocalToolWebResources(rootDir, toolsDir, prefix))
        {
            var fullPath = ResolveSafeLocalFile(wrName, toolsDir) ?? ResolveSafeLocalFile(wrName, rootDir);
            if (fullPath is null) continue;
            var raw = File.ReadAllText(fullPath, Encoding.UTF8);
            JsonObject? meta = null;
            var m = ManifestScriptRegex.Match(raw);
            if (m.Success)
            {
                try { meta = JsonNode.Parse(m.Groups[1].Value) as JsonObject; } catch { }
            }

            var fallbackName = wrName[prefix.Length..^5];
            var category = meta?["category"]?.GetValue<string>() ?? "General";
            var name = meta?["name"]?.GetValue<string>() ?? fallbackName;

            var obj = new JsonObject
            {
                ["wrName"] = wrName,
                ["id"] = meta?["id"]?.GetValue<string>() ?? fallbackName.ToLowerInvariant(),
                ["name"] = name,
                ["icon"] = meta?["icon"]?.GetValue<string>() ?? "🔧",
                ["category"] = category,
                ["version"] = meta?["version"]?.GetValue<string>() ?? "1.0.0",
                ["minHostVersion"] = meta?["minHostVersion"]?.DeepClone(),
                ["description"] = meta?["description"]?.GetValue<string>() ?? "",
                ["sizeBytes"] = new FileInfo(fullPath).Length
            };
            items.Add((category, name, obj));
        }

        var sorted = items
            .OrderBy(x => x.Category, StringComparer.Ordinal)
            .ThenBy(x => x.Name, StringComparer.Ordinal)
            .Select(x => x.Obj)
            .ToList();

        if (Directory.Exists(toolsDir))
        {
            var arr = new JsonArray(sorted.Cast<JsonNode?>().ToArray());
            var json = arr.ToJsonString(new JsonSerializerOptions
            {
                WriteIndented = true,
                Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
            }) + "\n";
            File.WriteAllText(Path.Combine(toolsDir, "manifest.json"), json, new UTF8Encoding(false));
        }

        return sorted;
    }

    private static (string OutPath, int Count, int Bytes, bool Compressed) BuildToolsBundle(string rootDir, string toolsDir, string? outPath, string prefix = ToolPrefix, bool compress = true)
    {
        var manifest = BuildToolsManifest(rootDir, toolsDir, prefix);
        var bundleTools = new JsonArray();
        var rows = new StringBuilder();
        foreach (var item in manifest)
        {
            var wrName = item["wrName"]?.GetValue<string>() ?? "";
            var fullPath = ResolveSafeLocalFile(wrName, toolsDir) ?? ResolveSafeLocalFile(wrName, rootDir);
            if (fullPath is null) continue;
            var toolHtml = File.ReadAllText(fullPath, Encoding.UTF8);
            var clone = item.DeepClone().AsObject();
            clone["html"] = toolHtml;
            bundleTools.Add(clone);

            var icon = WebUtility.HtmlEncode(item["icon"]?.GetValue<string>() ?? "🔧");
            var name = WebUtility.HtmlEncode(item["name"]?.GetValue<string>() ?? wrName);
            var cat = WebUtility.HtmlEncode(item["category"]?.GetValue<string>() ?? "General");
            var ver = WebUtility.HtmlEncode(item["version"]?.GetValue<string>() ?? "1.0.0");
            var sizeKb = (item["sizeBytes"]?.GetValue<long>() ?? 0) / 1024.0;
            rows.AppendLine($"      <tr><td>{icon} {name}</td><td><code>{WebUtility.HtmlEncode(wrName)}</code></td><td>{cat}</td><td>v{ver}</td><td>{sizeKb:F1} KB</td></tr>");
        }

        var jsonOpts = new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
        var createdAt = DateTimeOffset.UtcNow.ToString("O");
        JsonObject payload;
        if (compress)
        {
            var innerJson = new JsonObject { ["tools"] = bundleTools }.ToJsonString(jsonOpts);
            using var ms = new MemoryStream();
            using (var gzip = new GZipStream(ms, CompressionLevel.Optimal, leaveOpen: true))
            {
                var innerBytes = Encoding.UTF8.GetBytes(innerJson);
                gzip.Write(innerBytes, 0, innerBytes.Length);
            }
            var gzB64 = Convert.ToBase64String(ms.ToArray());
            payload = new JsonObject
            {
                ["bundleVersion"] = 2,
                ["compression"] = "gzip",
                ["encoding"] = "base64",
                ["name"] = "Dataverse Open Tools Complete Bundle",
                ["createdAt"] = createdAt,
                ["toolCount"] = bundleTools.Count,
                ["data"] = gzB64
            };
        }
        else
        {
            payload = new JsonObject
            {
                ["bundleVersion"] = 1,
                ["name"] = "Dataverse Open Tools Complete Bundle",
                ["createdAt"] = createdAt,
                ["tools"] = bundleTools
            };
        }
        var rawJson = payload.ToJsonString(jsonOpts).Replace("<", "\\u003c");
        var compNote = compress
            ? " <strong>Gzip-compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code> v2025.11.1+)."
            : "";
        var html = $$"""
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools — Bundled Tool Pack ({{bundleTools.Count}} tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>📦 Dataverse Open Tools — Bundled Tool Pack ({{bundleTools.Count}} tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>.{{compNote}}</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
{{rows}}    </tbody>
  </table>
  <script type="application/json" id="dvopentools-bundle">{{rawJson}}</script>
</body>
</html>
""";
        var resolvedOut = string.IsNullOrWhiteSpace(outPath)
            ? Path.Combine(rootDir, "dist", "dvot_bundle_all.html")
            : Path.GetFullPath(Path.Combine(rootDir, outPath));
        Directory.CreateDirectory(Path.GetDirectoryName(resolvedOut)!);
        var bytes = Encoding.UTF8.GetBytes(html);
        File.WriteAllBytes(resolvedOut, bytes);
        return (resolvedOut, bundleTools.Count, bytes.Length, compress);
    }

    private static string MimeTypeFor(string filePath) => Path.GetExtension(filePath).ToLowerInvariant() switch
    {
        ".html" or ".htm" => "text/html; charset=utf-8",
        ".js" => "application/javascript; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".json" => "application/json; charset=utf-8",
        ".md" => "text/markdown; charset=utf-8",
        _ => "application/octet-stream"
    };

    private static bool IsOriginAllowed(string? origin, List<string> allowedOrigins)
    {
        if (string.IsNullOrEmpty(origin)) return true;
        if (allowedOrigins.Contains("*")) return true;
        var norm = origin.Trim();
        return allowedOrigins.Any(a => string.Equals(a.Trim(), norm, StringComparison.OrdinalIgnoreCase));
    }

    private static void ApplyCorsHeaders(HttpListenerRequest req, HttpListenerResponse res, ProxyOptions opts)
    {
        var origin = req.Headers["Origin"];
        if (opts.AllowedOrigins.Contains("*"))
        {
            res.Headers["Access-Control-Allow-Origin"] = "*";
        }
        else if (!string.IsNullOrEmpty(origin) && IsOriginAllowed(origin, opts.AllowedOrigins))
        {
            res.Headers["Access-Control-Allow-Origin"] = origin;
            res.Headers["Vary"] = "Origin";
        }
        res.Headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, PUT, DELETE, OPTIONS";
        res.Headers["Access-Control-Allow-Headers"] = req.Headers["Access-Control-Request-Headers"]
            ?? "Content-Type, Accept, OData-MaxVersion, OData-Version, Prefer, If-Match, If-None-Match, MSCRMCallerID, CallerObjectId";
        res.Headers["Access-Control-Expose-Headers"] = "*";
        res.Headers["Access-Control-Allow-Private-Network"] = "true";
    }

    private static async Task WriteBytesAsync(HttpListenerResponse res, int statusCode, string contentType, byte[] bytes, string? cacheControl = null)
    {
        res.StatusCode = statusCode;
        res.ContentType = contentType;
        if (!string.IsNullOrEmpty(cacheControl))
            res.Headers["Cache-Control"] = cacheControl;
        res.ContentLength64 = bytes.Length;
        await res.OutputStream.WriteAsync(bytes);
        res.OutputStream.Close();
    }

    private static async Task ServeFileAsync(HttpListenerResponse res, string filePath)
    {
        var bytes = await File.ReadAllBytesAsync(filePath);
        await WriteBytesAsync(res, 200, MimeTypeFor(filePath), bytes, "no-store");
    }

    private static string TruncateLogUrl(string? rawUrl, int maxLen = 140)
    {
        var s = string.IsNullOrEmpty(rawUrl) ? "/" : rawUrl;
        return s.Length > maxLen ? s[..(maxLen - 3)] + "..." : s;
    }

    private static void LogHttpRequest(ProxyOptions opts, string? method, string? rawUrl, int status, long elapsedMs, string category = "static", string note = "")
    {
        var mode = (opts.LogMode ?? "api").Trim().ToLowerInvariant();
        var isError = status >= 500 || category == "error";
        if (mode == "quiet" && !isError) return;
        if (mode == "api" && category != "api" && !isError) return;
        var time = DateTime.Now.ToString("HH:mm:ss");
        var suffix = string.IsNullOrEmpty(note) ? "" : $" [{note}]";
        Console.WriteLine($"[{time}] {(method ?? "GET"),-4} {TruncateLogUrl(rawUrl)} -> {status} ({elapsedMs}ms){suffix}");
    }

    private static async Task HandleRequestAsync(HttpListenerContext ctx, string rootDir, string toolsDir, ProxyOptions opts)
    {
        var req = ctx.Request;
        var res = ctx.Response;
        var sw = Stopwatch.StartNew();
        var rawUrl = req.RawUrl ?? "/";
        var category = "static";
        var note = "";
        try
        {
            ApplyCorsHeaders(req, res, opts);

            var origin = req.Headers["Origin"];
            if (!string.IsNullOrEmpty(origin) && !IsOriginAllowed(origin, opts.AllowedOrigins))
            {
                category = "error";
                note = "blocked origin";
                var errJson = JsonSerializer.Serialize(new { error = new { message = $"Origin '{origin}' is not in local dev-server allowedOrigins." } });
                await WriteBytesAsync(res, 403, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                return;
            }

            if (string.Equals(req.HttpMethod, "OPTIONS", StringComparison.OrdinalIgnoreCase))
            {
                res.StatusCode = 204;
                res.Close();
                return;
            }

            var reqPath = rawUrl.Split('?')[0];

            if (reqPath == "/_proxy/status")
            {
                var targetHost = Uri.TryCreate(opts.EnvUrl, UriKind.Absolute, out var u) ? u.Host : "";
                var authSt = GetPublicAuthStatus(opts);
                var payload = JsonSerializer.Serialize(new
                {
                    ok = true,
                    localOnly = opts.LocalOnly,
                    readOnly = opts.ReadOnly,
                    minSecurityPolicy = opts.MinSecurityPolicy ?? "",
                    activeProfile = opts.ActiveEnvName ?? "",
                    allowedOrigins = opts.AllowedOrigins,
                    targetUrl = opts.EnvUrl ?? "",
                    targetHost,
                    localToolsCount = ListLocalToolWebResources(rootDir, toolsDir).Count,
                    authMode = authSt.AuthMode,
                    oauthSupported = authSt.OauthSupported,
                    authenticated = authSt.Authenticated,
                    tokenSource = authSt.TokenSource,
                    pendingAuth = authSt.PendingAuth
                });
                await WriteBytesAsync(res, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(payload), "no-store");
                return;
            }

            if (reqPath == "/_proxy/auth/start" && string.Equals(req.HttpMethod, "POST", StringComparison.OrdinalIgnoreCase))
            {
                category = "api";
                if (opts.LocalOnly || string.IsNullOrEmpty(opts.EnvUrl))
                {
                    note = "oauth local-only";
                    var errJson = JsonSerializer.Serialize(new { error = new { message = "Interactive Entra sign-in requires a target Dataverse --env (disabled in --local-only mode)." } });
                    await WriteBytesAsync(res, 400, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                    return;
                }
                var bodyBytes = await ReadRequestBodyAsync(req);
                var reqFlow = "";
                var openBrowser = true;
                if (bodyBytes.Length > 0)
                {
                    try
                    {
                        var bj = JsonNode.Parse(bodyBytes) as JsonObject;
                        var f = bj?["flow"]?.ToString()?.Trim().ToLowerInvariant() ?? "";
                        if (f is "pkce" or "device") reqFlow = f;
                        if (bj?["openBrowser"] is JsonValue ob && ob.TryGetValue<bool>(out var obBool)) openBrowser = obBool;
                    }
                    catch { }
                }
                var started = await StartInteractiveAuthAsync(opts, reqFlow, openBrowser, userInitiated: true);
                note = $"oauth start ({started.Flow})";
                var okJson = JsonSerializer.Serialize(new
                {
                    ok = true,
                    flow = started.Flow,
                    authorizeUrl = started.AuthorizeUrl,
                    verificationUri = started.VerificationUri,
                    userCode = started.UserCode,
                    message = started.Message
                });
                await WriteBytesAsync(res, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(okJson), "no-store");
                return;
            }

            if (reqPath is "/" or "/index.html")
            {
                var homeFile = ResolveSafeLocalFile("index.html", rootDir) ?? ResolveSafeLocalFile("dvot_host.html", rootDir);
                if (homeFile is not null) { await ServeFileAsync(res, homeFile); return; }
            }

            if (reqPath == "/dvot_host.html")
            {
                var hostFile = ResolveSafeLocalFile("dvot_host.html", rootDir);
                if (hostFile is not null) { await ServeFileAsync(res, hostFile); return; }
            }

            if (reqPath.StartsWith("/WebResources/", StringComparison.Ordinal))
            {
                var wrName = reqPath["/WebResources/".Length..];
                var localTool = ResolveSafeLocalFile(wrName, toolsDir) ?? ResolveSafeLocalFile(wrName, rootDir);
                if (localTool is not null) { note = "local"; await ServeFileAsync(res, localTool); return; }

                if (!opts.LocalOnly && !string.IsNullOrEmpty(opts.EnvUrl))
                {
                    category = "api";
                    if (opts.ReadOnly && !string.Equals(req.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase) && !string.Equals(req.HttpMethod, "HEAD", StringComparison.OrdinalIgnoreCase))
                    {
                        note = "read-only";
                        var errJson = JsonSerializer.Serialize(new { error = new { message = "Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed)." } });
                        await WriteBytesAsync(res, 403, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                        return;
                    }
                    var body = await ReadRequestBodyAsync(req);
                    note = await ProxyToDataverseAsync(req, res, rawUrl, rootDir, toolsDir, opts, body, retried: false);
                    return;
                }
            }

            if (reqPath.StartsWith("/api/data/", StringComparison.Ordinal))
            {
                category = "api";
                if (opts.ReadOnly && !string.Equals(req.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase) && !string.Equals(req.HttpMethod, "HEAD", StringComparison.OrdinalIgnoreCase))
                {
                    note = "read-only";
                    var errJson = JsonSerializer.Serialize(new { error = new { message = "Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed)." } });
                    await WriteBytesAsync(res, 403, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                    return;
                }
                var body = await ReadRequestBodyAsync(req);
                if (opts.LocalOnly || string.IsNullOrEmpty(opts.EnvUrl))
                {
                    note = "local-only";
                    if (Regex.IsMatch(reqPath, @"/webresourceset", RegexOptions.IgnoreCase))
                    {
                        var localList = ListLocalToolWebResources(rootDir, toolsDir)
                            .Select(x => new { name = x.Name, displayname = x.DisplayName });
                        var json = JsonSerializer.Serialize(new { value = localList });
                        await WriteBytesAsync(res, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json));
                        return;
                    }

                    var errJson = JsonSerializer.Serialize(new
                    {
                        error = new { message = "Running in local-only mode (pass --env https://yourorg.crm.dynamics.com to proxy live Dataverse calls)." }
                    });
                    await WriteBytesAsync(res, 503, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                    return;
                }

                note = await ProxyToDataverseAsync(req, res, rawUrl, rootDir, toolsDir, opts, body, retried: false);
                return;
            }

            var otherLocal = ResolveSafeLocalFile(reqPath, rootDir);
            if (otherLocal is not null) { await ServeFileAsync(res, otherLocal); return; }

            await WriteBytesAsync(res, 404, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Not Found"));
        }
        catch (Exception ex)
        {
            category = "error";
            note = ex.Message;
            try
            {
                var errJson = JsonSerializer.Serialize(new { error = new { message = $"Local .NET proxy error: {ex.Message}" } });
                await WriteBytesAsync(res, 500, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
            }
            catch { }
        }
        finally
        {
            sw.Stop();
            int code = 500;
            try { code = res.StatusCode; } catch { }
            LogHttpRequest(opts, req.HttpMethod, rawUrl, code, sw.ElapsedMilliseconds, category, note);
        }
    }

    private static async Task<byte[]> ReadRequestBodyAsync(HttpListenerRequest req)
    {
        if (!req.HasEntityBody) return Array.Empty<byte>();
        using var ms = new MemoryStream();
        await req.InputStream.CopyToAsync(ms);
        return ms.ToArray();
    }

    private static async Task<string> ProxyToDataverseAsync(
        HttpListenerRequest req,
        HttpListenerResponse res,
        string rawUrl,
        string rootDir,
        string toolsDir,
        ProxyOptions opts,
        byte[] reqBody,
        bool retried)
    {
        string? token;
        try
        {
            token = await GetBearerTokenAsync(opts, retried);
        }
        catch (Exception ex)
        {
            var errJson = JsonSerializer.Serialize(new { error = new { message = $"Local dev-server token error: {ex.Message}" } });
            await WriteBytesAsync(res, 401, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
            return "token error";
        }

        var targetUri = new Uri(new Uri(opts.EnvUrl), rawUrl);
        using var msg = new HttpRequestMessage(new HttpMethod(req.HttpMethod), targetUri);
        msg.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        msg.Headers.TryAddWithoutValidation("Accept", req.Headers["Accept"] ?? "application/json");
        msg.Headers.TryAddWithoutValidation("OData-MaxVersion", req.Headers["OData-MaxVersion"] ?? "4.0");
        msg.Headers.TryAddWithoutValidation("OData-Version", req.Headers["OData-Version"] ?? "4.0");

        if (!string.IsNullOrEmpty(req.Headers["Prefer"]))
            msg.Headers.TryAddWithoutValidation("Prefer", req.Headers["Prefer"]);
        if (!string.IsNullOrEmpty(req.Headers["If-Match"]))
            msg.Headers.TryAddWithoutValidation("If-Match", req.Headers["If-Match"]);
        if (!string.IsNullOrEmpty(req.Headers["If-None-Match"]))
            msg.Headers.TryAddWithoutValidation("If-None-Match", req.Headers["If-None-Match"]);
        if (!string.IsNullOrEmpty(req.Headers["MSCRMCallerID"]))
            msg.Headers.TryAddWithoutValidation("MSCRMCallerID", req.Headers["MSCRMCallerID"]);
        if (!string.IsNullOrEmpty(req.Headers["CallerObjectId"]))
            msg.Headers.TryAddWithoutValidation("CallerObjectId", req.Headers["CallerObjectId"]);

        if (reqBody.Length > 0)
        {
            msg.Content = new ByteArrayContent(reqBody);
            if (!string.IsNullOrEmpty(req.ContentType))
                msg.Content.Headers.TryAddWithoutValidation("Content-Type", req.ContentType);
        }

        HttpResponseMessage proxyRes;
        try
        {
            proxyRes = await Http.SendAsync(msg, HttpCompletionOption.ResponseHeadersRead);
        }
        catch (Exception ex)
        {
            var errJson = JsonSerializer.Serialize(new { error = new { message = $"Dataverse proxy error: {ex.Message}" } });
            await WriteBytesAsync(res, 502, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
            return ex.Message;
        }

        using (proxyRes)
        {
            if (proxyRes.StatusCode == HttpStatusCode.Unauthorized && !retried)
            {
                return await ProxyToDataverseAsync(req, res, rawUrl, rootDir, toolsDir, opts, reqBody, retried: true);
            }

            var isWebResourceDiscovery = string.Equals(req.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase) &&
                                         WebResourceDiscoveryRegex.IsMatch(rawUrl);

            var respBytes = await proxyRes.Content.ReadAsByteArrayAsync();
            CopySanitizedResponseHeaders(proxyRes, res);

            if (isWebResourceDiscovery && proxyRes.StatusCode == HttpStatusCode.OK)
            {
                try
                {
                    var node = JsonNode.Parse(respBytes)?.AsObject();
                    var valueArr = node?["value"]?.AsArray();
                    if (node is not null && valueArr is not null)
                    {
                        var prefixMatch = WebResourcePrefixRegex.Match(Uri.UnescapeDataString(rawUrl));
                        var prefix = prefixMatch.Success ? prefixMatch.Groups[1].Value : ToolPrefix;
                        var seen = new HashSet<string>(
                            valueArr.Select(x => x?["name"]?.GetValue<string>() ?? "").Where(x => !string.IsNullOrEmpty(x)),
                            StringComparer.OrdinalIgnoreCase);

                        foreach (var wr in ListLocalToolWebResources(rootDir, toolsDir, prefix))
                        {
                            if (!seen.Contains(wr.Name))
                            {
                                valueArr.Add(new JsonObject
                                {
                                    ["name"] = wr.Name,
                                    ["displayname"] = wr.DisplayName
                                });
                            }
                        }

                        var merged = Encoding.UTF8.GetBytes(node.ToJsonString());
                        await WriteBytesAsync(res, 200, "application/json; charset=utf-8", merged);
                        return retried ? "token refreshed" : "";
                    }
                }
                catch { }
            }

            var contentType = proxyRes.Content.Headers.ContentType?.ToString() ?? "application/octet-stream";
            if (proxyRes.StatusCode == HttpStatusCode.Unauthorized && respBytes.Length == 0)
            {
                var cached = _cachedToken;
                var wwwAuth = proxyRes.Headers.WwwAuthenticate.Count > 0 ? $", www-authenticate: {string.Join(", ", proxyRes.Headers.WwwAuthenticate)}" : "";
                var cachedAud = cached?.Aud ?? "";
                var audInfo = cachedAud.Length > 0 ? $", aud: {cachedAud}" : "";
                var srcInfo = cached?.Source ?? opts.Auth;
                var err401Msg = $"Dataverse returned HTTP 401 Unauthorized (token source: {srcInfo}{audInfo}, target: {opts.EnvUrl}{wwwAuth}). Sign in via built-in Entra OAuth (`--auth oauth` or click \"Sign in with Microsoft Entra\"), run `az login` with `--auth az`, or update `dev-server.config.json` / `DV_TOKEN`, then click Test & Retry Connection.";
                respBytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { error = new { message = err401Msg } }));
                contentType = "application/json; charset=utf-8";
            }
            await WriteBytesAsync(res, (int)proxyRes.StatusCode, contentType, respBytes);
            return retried ? "token refreshed" : "";
        }
    }

    private static void CopySanitizedResponseHeaders(HttpResponseMessage src, HttpListenerResponse dst)
    {
        static bool Skip(string name)
        {
            var lk = name.ToLowerInvariant();
            return lk is "connection" or "keep-alive" or "transfer-encoding" or "content-length" or "content-encoding" or "set-cookie" or "content-type"
                || lk.StartsWith("access-control-", StringComparison.Ordinal);
        }

        foreach (var h in src.Headers)
        {
            if (Skip(h.Key)) continue;
            try { dst.Headers[h.Key] = string.Join(", ", h.Value); } catch { }
        }
        foreach (var h in src.Content.Headers)
        {
            if (Skip(h.Key)) continue;
            try { dst.Headers[h.Key] = string.Join(", ", h.Value); } catch { }
        }
    }
}
