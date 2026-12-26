using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace DvOpenTools.Proxy;

internal static class Program
{
    private const string ToolPrefix = "dvot_";
    private static readonly TimeSpan TokenTtl = TimeSpan.FromMinutes(40);
    private static readonly Regex ManifestScriptRegex = new(
        @"<script[^>]+id=[""']dvopentools-manifest[""'][^>]*>([\s\S]*?)<\/script>",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex WebResourceDiscoveryRegex = new(
        @"/api/data/v[^/]+/webresourceset",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex WebResourcePrefixRegex = new(
        @"startswith\(name,'([^']+)'\)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly SemaphoreSlim TokenLock = new(1, 1);
    private static CachedToken? _cachedToken;

    private static readonly HttpClient Http = new(new HttpClientHandler
    {
        AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate | DecompressionMethods.Brotli,
        AllowAutoRedirect = false
    })
    {
        Timeout = TimeSpan.FromSeconds(120)
    };

    private sealed record CachedToken(string Value, string Source, string Aud, string EnvUrl, string Auth, DateTimeOffset FetchedAtUtc);

    private sealed class ProxyOptions
    {
        public string ConfigFile { get; set; } = "";
        public string ConfigFullPath { get; set; } = "";
        public string ActiveEnvName { get; set; } = "";
        public string CliToken { get; set; } = "";
        public string ConfigToken { get; set; } = "";
        public string ClientId { get; set; } = "";
        public string ClientSecret { get; set; } = "";
        public string Tenant { get; set; } = "";
        public string EnvUrl { get; set; } = "";
        public int Port { get; set; } = 8787;
        public string Auth { get; set; } = "auto";
        public string LogMode { get; set; } = "api";
        public bool ReadOnly { get; set; }
        public string MinSecurityPolicy { get; set; } = "";
        public List<string> AllowedOrigins { get; set; } = new();
        public bool BuildManifest { get; set; }
        public bool BuildBundle { get; set; }
        public bool AllInOne { get; set; }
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
            var (outPath, count, bytes, compressed) = BuildToolsBundle(rootDir, toolsDir, opts.BundleOut, compress: !opts.Uncompressed, includeHost: opts.AllInOne);
            var kind = $"{(compressed ? "gzip" : "raw")}{(opts.AllInOne ? ", all-in-one" : "")}";
            Console.WriteLine($"[dev-server] Wrote {Path.GetRelativePath(rootDir, outPath)} ({count} tools, {bytes / 1024.0:F1} KB, {kind}).");
            return 0;
        }

        if (!string.IsNullOrEmpty(opts.ConfigFile))
        {
            var profMsg = string.IsNullOrEmpty(opts.ActiveEnvName) ? "" : $" (profile: {opts.ActiveEnvName})";
            Console.WriteLine($"[dev-server] Loaded config: {opts.ConfigFile}{profMsg}");
        }

        if (string.IsNullOrEmpty(opts.EnvUrl))
        {
            Console.Error.WriteLine("[dev-server] Error: No target Dataverse environment URL configured. Pass --env <url|profile> or set \"url\" / \"defaultEnvironment\" in dev-server.config.json.");
            return 1;
        }

        try
        {
            await GetBearerTokenAsync(opts, forceRefresh: false);
            Console.WriteLine($"[dev-server] Server-side Bearer token acquired via {_cachedToken?.Source} (kept in .NET memory only).");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[dev-server] Warning: Initial token fetch failed ({ex.Message}). API calls will retry when requested.");
        }

        using var listener = new HttpListener();
        var prefix = $"http://127.0.0.1:{opts.Port}/";
        listener.Prefixes.Add(prefix);
        listener.Start();

        Console.WriteLine();
        Console.WriteLine($"⚡ Dataverse Open Tools Local Server (.NET) running at: {prefix}dvot_host.html");
        Console.WriteLine($"   Workspace root: {rootDir}");
        Console.WriteLine($"   Mode: Proxying /api/data/* -> {opts.EnvUrl}");
        var floorDesc = string.IsNullOrEmpty(opts.MinSecurityPolicy) ? "Floor: UI-controlled" : $"Floor: {opts.MinSecurityPolicy}";
        var rwDesc = opts.ReadOnly ? "READ-ONLY (writes blocked)" : "Read/Write";
        Console.WriteLine($"   Trust: {rwDesc} · {floorDesc} · Origins: {string.Join(", ", opts.AllowedOrigins)}");
        Console.WriteLine($"   Request log: {opts.LogMode} · Local tools auto-discovered: {ListLocalToolWebResources(rootDir, toolsDir).Count}");
        Console.WriteLine("   Press Ctrl+C to stop.");
        Console.WriteLine();

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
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

        return 0;
    }

    private static void PrintUsage()
    {
        Console.WriteLine("""
Dataverse Open Tools — Local C# (.NET) Dev Server & Auth Proxy

Usage:
  dotnet run --project dev-server -- --env <url|profile> [--config dev-server.config.json] [--port 8787] [--auth auto|clientSecret|az] [--token <jwt>] [--client-id <id> --client-secret <secret>]

Options:
  --env <val>            Target Dataverse org URL or named environment in dev-server.config.json (or set in config JSON)
  --config <path>        Path to JSON environment config (default: ./dev-server.config.json or dev-server/dev-server.config.json)
  --port <num>           Local HTTP port (default: 8787)
  --auth <mode>          Token mode: auto (default: token -> clientSecret -> az), clientSecret, or az (`az account get-access-token`)
  --token <jwt>          Optional Bearer token override (falls back to JSON config "token")
  --client-id <id>       Entra App Registration Client ID for clientSecret auth (falls back to JSON config "clientId")
  --client-secret <sec>  Entra App Registration Client Secret for clientSecret auth (falls back to JSON config "clientSecret")
  --tenant <id>          Optional Entra Tenant ID (auto-discovered from Dataverse if omitted)
  --policy <mode>        Server-side floor: audit, safe, strict, or read-only (overrides browser downgrade)
  --read-only            Block all mutating Dataverse API requests (POST/PATCH/PUT/DELETE) at proxy
  --allow-origin         Allowed browser Origin(s), comma-separated or repeatable (default: localhost, 127.0.0.1, dataverseopentools.github.io)
  --log <mode>           Request logging: api (default, /api/data/* only), all (--verbose), or quiet (--quiet)
  --verbose              Log all requests including static files, /WebResources/*, and OPTIONS
  --quiet                Only log 5xx / proxy errors
  --build-manifest       Regenerate tools/manifest.json from tools/dvot_*.html and exit
  --build-bundle         Generate a gzip-compressed tool bundle HTML (default: dist/dvot_bundle_all.html)
  --build-all-in-one     Generate one self-contained HTML with Host + all tools (default: dist/dvot_all_in_one.html)
  --all-in-one           Embed the Host UI when running --build-bundle
  --uncompressed         Emit plain uncompressed JSON inside --build-bundle / --build-all-in-one instead of gzip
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

    private static ProxyOptions ParseArgs(string[] args, string rootDir)
    {
        var configPath = "";
        var rawEnv = "";
        int? cliPort = null;
        var cliAuth = "";
        var cliToken = "";
        var cliClientId = "";
        var cliClientSecret = "";
        var cliTenant = "";
        var cliLog = "";
        bool? cliReadOnly = null;
        var cliPolicy = "";
        var cliOrigins = new List<string>();
        var buildManifest = false;
        var buildBundle = false;
        var allInOne = false;
        var bundleOut = "";
        var uncompressed = false;
        var help = false;

        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (arg is "--help" or "-h") help = true;
            else if (arg == "--read-only") cliReadOnly = true;
            else if (arg == "--build-manifest") buildManifest = true;
            else if (arg == "--build-bundle")
            {
                buildBundle = true;
                if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal)) bundleOut = args[++i];
            }
            else if (arg.StartsWith("--build-bundle=", StringComparison.Ordinal)) { buildBundle = true; bundleOut = arg[15..]; }
            else if (arg == "--build-all-in-one")
            {
                buildBundle = true;
                allInOne = true;
                if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal)) bundleOut = args[++i];
            }
            else if (arg.StartsWith("--build-all-in-one=", StringComparison.Ordinal)) { buildBundle = true; allInOne = true; bundleOut = arg[19..]; }
            else if (arg == "--all-in-one") allInOne = true;
            else if (arg == "--uncompressed") uncompressed = true;
            else if (arg == "--config" && i + 1 < args.Length) configPath = args[++i];
            else if (arg.StartsWith("--config=", StringComparison.Ordinal)) configPath = arg[9..];
            else if (arg == "--env" && i + 1 < args.Length) rawEnv = args[++i];
            else if (arg.StartsWith("--env=")) rawEnv = arg[6..];
            else if (arg == "--port" && i + 1 < args.Length) cliPort = int.TryParse(args[++i], out var pv) && pv > 0 ? pv : null;
            else if (arg.StartsWith("--port=")) cliPort = int.TryParse(arg[7..], out var pv2) && pv2 > 0 ? pv2 : null;
            else if (arg == "--auth" && i + 1 < args.Length) cliAuth = args[++i].Trim().ToLowerInvariant();
            else if (arg.StartsWith("--auth=")) cliAuth = arg[7..].Trim().ToLowerInvariant();
            else if (arg == "--token" && i + 1 < args.Length) cliToken = args[++i];
            else if (arg.StartsWith("--token=")) cliToken = arg[8..];
            else if (arg == "--client-id" && i + 1 < args.Length) cliClientId = args[++i];
            else if (arg.StartsWith("--client-id=")) cliClientId = arg[12..];
            else if (arg == "--client-secret" && i + 1 < args.Length) cliClientSecret = args[++i];
            else if (arg.StartsWith("--client-secret=")) cliClientSecret = arg[16..];
            else if (arg == "--tenant" && i + 1 < args.Length) cliTenant = args[++i];
            else if (arg.StartsWith("--tenant=")) cliTenant = arg[9..];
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

        var activeEnvName = "";
        JsonObject? profile = null;
        var envsObj = cfg?["environments"] as JsonObject;
        var requestedEnv = rawEnv;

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
            ? Str(profile, "url")
            : (!string.IsNullOrEmpty(requestedEnv) ? requestedEnv : Str(cfg, "url"));

        var cfgAuth = Str(profile, "auth") is { Length: > 0 } pa ? pa : Str(cfg, "auth");
        var cfgLog = Str(profile, "logMode") is { Length: > 0 } pl ? pl : Str(cfg, "logMode");
        var rawCfgToken = Str(profile, "token") is { Length: > 0 } pt ? pt : Str(cfg, "token");

        var cfgClientId = Str(profile, "clientId") is { Length: > 0 } pci ? pci : Str(cfg, "clientId");
        var cfgClientSecret = Str(profile, "clientSecret") is { Length: > 0 } pcs ? pcs : Str(cfg, "clientSecret");
        var cfgTenant = Str(profile, "tenantId") is { Length: > 0 } pti ? pti : Str(cfg, "tenantId");

        var resolvedPort = cliPort ?? Num(profile, "port") ?? Num(cfg, "port") ?? 8787;
        var rawPolicy = !string.IsNullOrEmpty(cliPolicy) ? cliPolicy
            : (Str(profile, "minSecurityPolicy") is { Length: > 0 } pmp ? pmp : Str(cfg, "minSecurityPolicy"));

        var policyIsReadOnly = Regex.IsMatch(rawPolicy.Trim(), @"^read-?only$", RegexOptions.IgnoreCase);
        var readOnly = cliReadOnly ?? Bool(profile, "readOnly") ?? Bool(cfg, "readOnly") ?? false;
        if (policyIsReadOnly) readOnly = true;

        var minSecurityPolicy = NormalizeSecurityPolicy(rawPolicy);
        if (readOnly && (string.IsNullOrEmpty(minSecurityPolicy) || minSecurityPolicy == "AUDIT"))
            minSecurityPolicy = "SAFE";

        var cfgOrigins = OriginsFromJson(profile, "allowedOrigins");
        if (cfgOrigins.Count == 0) cfgOrigins = OriginsFromJson(cfg, "allowedOrigins");
        var defaultOrigins = new List<string> { $"http://127.0.0.1:{resolvedPort}", $"http://localhost:{resolvedPort}", "https://dataverseopentools.github.io" };
        var allowedOrigins = cliOrigins.Count > 0 ? cliOrigins : (cfgOrigins.Count > 0 ? cfgOrigins : defaultOrigins);

        return new ProxyOptions
        {
            ConfigFile = loadedCfg is not null ? Path.GetRelativePath(rootDir, loadedCfg.Value.Path) : "",
            ConfigFullPath = loadedCfg is not null ? loadedCfg.Value.Path : "",
            ActiveEnvName = activeEnvName,
            CliToken = CleanBearer(cliToken),
            ConfigToken = CleanBearer(rawCfgToken),
            ClientId = (!string.IsNullOrEmpty(cliClientId) ? cliClientId : cfgClientId).Trim(),
            ClientSecret = (!string.IsNullOrEmpty(cliClientSecret) ? cliClientSecret : cfgClientSecret).Trim(),
            Tenant = (!string.IsNullOrEmpty(cliTenant) ? cliTenant : cfgTenant).Trim(),
            EnvUrl = NormalizeEnvUrl(rawResolvedUrl),
            Port = resolvedPort,
            Auth = !string.IsNullOrEmpty(cliAuth) ? cliAuth : (!string.IsNullOrEmpty(cfgAuth) ? cfgAuth.Trim().ToLowerInvariant() : "auto"),
            LogMode = !string.IsNullOrEmpty(cliLog) ? cliLog : (!string.IsNullOrEmpty(cfgLog) ? cfgLog.Trim().ToLowerInvariant() : "api"),
            ReadOnly = readOnly,
            MinSecurityPolicy = minSecurityPolicy,
            AllowedOrigins = allowedOrigins,
            BuildManifest = buildManifest,
            BuildBundle = buildBundle,
            AllInOne = allInOne,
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
        catch when (OperatingSystem.IsWindows())
        {
            result = Exec("cmd.exe", $"/d /s /c {fileName} {arguments}", timeoutMs);
        }

        if (result.exitCode != 0)
        {
            var msg = string.IsNullOrWhiteSpace(result.stderr) ? result.stdout : result.stderr;
            throw new InvalidOperationException($"`{fileName}` exited with {result.exitCode}: {msg.Trim()}");
        }
        return result.stdout;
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
                return (false, expAud, $"Token from {sourceLabel} expired at {expTime:O}. Re-authenticate (`az login`) or update your token in `dev-server.config.json`.");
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
                var fixHint = $"Run `az login` and start with `--auth az`, or provide a Dataverse org token for '{envUrl}' in `dev-server.config.json`.";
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
            var tok = S(prof, "token") is { Length: > 0 } pt ? pt : S(cfg, "token");
            return CleanBearer(tok);
        }
        catch
        {
            return opts.ConfigToken;
        }
    }

    private static string NormalizeAuthMode(string? raw)
    {
        var s = (raw ?? "").Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(s)) return "auto";
        if (s is "clientsecret" or "client-secret" or "client_secret") return "clientSecret";
        return s;
    }

    private static async Task<string> ResolveClientSecretTokenUrlAsync(string envUrl, string tenant)
    {
        var cleanTenant = (tenant ?? "").Trim().TrimEnd('/');
        if (!string.IsNullOrEmpty(cleanTenant))
        {
            if (cleanTenant.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                cleanTenant.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                if (cleanTenant.EndsWith("/oauth2/v2.0/token", StringComparison.OrdinalIgnoreCase) ||
                    cleanTenant.EndsWith("/oauth2/token", StringComparison.OrdinalIgnoreCase))
                    return cleanTenant;
                return $"{cleanTenant}/oauth2/v2.0/token";
            }
            return $"https://login.microsoftonline.com/{Uri.EscapeDataString(cleanTenant)}/oauth2/v2.0/token";
        }

        var probeUrl = new Uri(new Uri(envUrl), "/api/data/v9.2/");
        using var req = new HttpRequestMessage(HttpMethod.Get, probeUrl);
        req.Headers.TryAddWithoutValidation("Accept", "application/json");
        using var res = await Http.SendAsync(req);
        var wwwAuth = string.Join(", ", res.Headers.WwwAuthenticate.Select(x => x.ToString()));
        if (string.IsNullOrEmpty(wwwAuth) && res.Headers.TryGetValues("WWW-Authenticate", out var rawHdrs))
            wwwAuth = string.Join(", ", rawHdrs);

        var m = Regex.Match(wwwAuth, @"authorization_uri\s*=\s*""?([^"",\s]+)""?", RegexOptions.IgnoreCase);
        if (m.Success)
        {
            var authUri = Regex.Replace(m.Groups[1].Value, @"/oauth2/.*$", "", RegexOptions.IgnoreCase).TrimEnd('/');
            if (!string.IsNullOrEmpty(authUri) && !Regex.IsMatch(authUri, @"/(?:common|organizations|consumers)$", RegexOptions.IgnoreCase))
                return $"{authUri}/oauth2/v2.0/token";
        }
        throw new InvalidOperationException("Could not auto-discover Entra tenant ID from Dataverse WWW-Authenticate header. Pass `--tenant <tenant-id>` or set `\"tenantId\"` in `dev-server.config.json`.");
    }

    private static async Task<(string Value, string Source, string Aud)?> AcquireTokenAsync(ProxyOptions opts, bool forceRefresh)
    {
        var envUrl = opts.EnvUrl;
        var authMode = NormalizeAuthMode(opts.Auth);

        (string Value, string Source, string Aud)? TryStaticToken()
        {
            var cliTok = CleanBearer(opts.CliToken);
            if (!string.IsNullOrEmpty(cliTok))
            {
                var chkCli = ValidateJwtForDataverse(cliTok, envUrl, "CLI --token");
                if (!chkCli.Ok) throw new InvalidOperationException(chkCli.Reason);
                return (cliTok, "CLI --token", chkCli.Aud);
            }
            var raw = CleanBearer(forceRefresh ? ReloadConfigTokenFromDisk(opts) : opts.ConfigToken);
            if (string.IsNullOrEmpty(raw)) return null;
            var srcName = string.IsNullOrEmpty(opts.ConfigFile) ? "dev-server.config.json" : opts.ConfigFile;
            var chk = ValidateJwtForDataverse(raw, envUrl, $"{srcName} token");
            if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
            return (raw, $"{srcName} token", chk.Aud);
        }

        async Task<(string Value, string Source, string Aud)> TryClientSecretAsync()
        {
            var clientId = (opts.ClientId ?? "").Trim();
            var clientSecret = (opts.ClientSecret ?? "").Trim();
            if (string.IsNullOrEmpty(clientId) || string.IsNullOrEmpty(clientSecret))
                throw new InvalidOperationException("Both `clientId` and `clientSecret` are required for clientSecret auth (`--client-id` + `--client-secret`, or `dev-server.config.json`).");
            if (string.IsNullOrEmpty(envUrl))
                throw new InvalidOperationException("Environment URL is required for `clientSecret` auth.");

            var tokenUrl = await ResolveClientSecretTokenUrlAsync(envUrl, opts.Tenant);
            var scope = $"{NormalizeAudTarget(envUrl)}/.default";
            using var content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["grant_type"] = "client_credentials",
                ["client_id"] = clientId,
                ["client_secret"] = clientSecret,
                ["scope"] = scope
            });
            using var resp = await Http.PostAsync(tokenUrl, content);
            var body = await resp.Content.ReadAsStringAsync();
            JsonNode? parsed = null;
            try { parsed = JsonNode.Parse(body); } catch { }
            var accessToken = parsed?["access_token"]?.GetValueKind() == JsonValueKind.String
                ? parsed["access_token"]!.GetValue<string>()
                : "";
            if (!resp.IsSuccessStatusCode || string.IsNullOrWhiteSpace(accessToken))
            {
                var detail = parsed?["error_description"]?.ToString()
                    ?? parsed?["error"]?.ToString()
                    ?? $"HTTP {(int)resp.StatusCode}";
                throw new InvalidOperationException($"OAuth clientSecret token request failed: {detail.Trim()}");
            }
            var chk = ValidateJwtForDataverse(accessToken.Trim(), envUrl, "clientSecret (OAuth client_credentials)");
            if (!chk.Ok) throw new InvalidOperationException(chk.Reason);
            return (accessToken.Trim(), "clientSecret (OAuth client_credentials)", chk.Aud);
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

        if (authMode == "clientSecret") return await TryClientSecretAsync();
        if (authMode == "az") return TryAz();
        if (authMode != "auto")
            throw new InvalidOperationException($"Unsupported auth mode '{opts.Auth}'. Supported modes: auto, clientSecret, az.");

        var tok = TryStaticToken();
        if (tok is not null) return tok;

        if (!string.IsNullOrWhiteSpace(opts.ClientId) || !string.IsNullOrWhiteSpace(opts.ClientSecret))
            return await TryClientSecretAsync();

        return TryAz();
    }

    private static async Task<string?> GetBearerTokenAsync(ProxyOptions opts, bool forceRefresh)
    {
        if (string.IsNullOrEmpty(opts.EnvUrl)) return null;
        var authNorm = NormalizeAuthMode(opts.Auth);

        await TokenLock.WaitAsync();
        try
        {
            if (!forceRefresh && _cachedToken is not null &&
                string.Equals(_cachedToken.EnvUrl, opts.EnvUrl, StringComparison.OrdinalIgnoreCase) &&
                _cachedToken.Auth == authNorm &&
                DateTimeOffset.UtcNow - _cachedToken.FetchedAtUtc < TokenTtl)
            {
                return _cachedToken.Value;
            }
            var acquired = await AcquireTokenAsync(opts, forceRefresh);
            if (acquired is null) return null;
            _cachedToken = new CachedToken(acquired.Value.Value, acquired.Value.Source, acquired.Value.Aud, opts.EnvUrl, authNorm, DateTimeOffset.UtcNow);
            return _cachedToken.Value;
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

    // Only these project files may leave the server. Everything else (dev-server.config.json, .git, and any
    // unrelated folder the proxy is started from) must stay unreachable.
    private static readonly HashSet<string> ServableFiles = new(StringComparer.Ordinal)
    {
        "index.html",
        "dvot_host.html",
        "DV-Open-Tools-Developer-Guide.md",
        "tools/manifest.json",
        "tools/site-meta.json",
        "dev-server/dev-server.ps1",
        "dev-server/DvOpenTools.Proxy.csproj",
        "dev-server/Properties/launchSettings.json",
        "dev-server/Program.cs",
        "dev-server/dev-server.js",
        "dev-server/dev-server.config.example.json",
        "dev-server/README.md"
    };

    private static string? ResolveServableFile(string urlPath, string rootDir)
    {
        var rel = Uri.UnescapeDataString(urlPath.Split('?')[0]).TrimStart('/');
        if (!ServableFiles.Contains(rel) &&
            !Regex.IsMatch(rel, @"\A(?:tools/[A-Za-z0-9_-][A-Za-z0-9_.-]*|(?:dist/)?[A-Za-z0-9_-]*dvot_[A-Za-z0-9_.-]+)\.html\z"))
        {
            return null;
        }
        return ResolveSafeLocalFile(rel, rootDir);
    }

    // The server only listens on loopback, so any other Host means DNS rebinding (or a misrouted request).
    private static bool IsLoopbackHost(string? hostHeader) =>
        Regex.IsMatch((hostHeader ?? "").Trim(), @"\A(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?\z", RegexOptions.IgnoreCase);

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

    private static readonly char[] B91Alpha = BuildB91Alphabet();

    private static char[] BuildB91Alphabet()
    {
        var list = new List<char>(91);
        for (var c = 33; c <= 126; c++)
        {
            if (c != 38 && c != 60 && c != 62) list.Add((char)c);
        }
        return [.. list];
    }

    private static string EncodeBase91(byte[] bytes)
    {
        var sb = new StringBuilder((int)(bytes.Length * 1.25) + 4);
        int b = 0, n = 0;
        for (var i = 0; i < bytes.Length; i++)
        {
            b |= bytes[i] << n;
            n += 8;
            if (n > 13)
            {
                var v = b & 8191;
                if (v > 88) { b >>= 13; n -= 13; }
                else { v = b & 16383; b >>= 14; n -= 14; }
                sb.Append(B91Alpha[v % 91]);
                sb.Append(B91Alpha[v / 91]);
            }
        }
        if (n > 0)
        {
            sb.Append(B91Alpha[b % 91]);
            if (n > 7 || b > 90) sb.Append(B91Alpha[b / 91]);
        }
        return sb.ToString();
    }

    private static byte[] DeflateRawBytes(string text)
    {
        using var ms = new MemoryStream();
        using (var ds = new DeflateStream(ms, CompressionLevel.Optimal, leaveOpen: true))
        {
            var raw = Encoding.UTF8.GetBytes(text);
            ds.Write(raw, 0, raw.Length);
        }
        return ms.ToArray();
    }

    private static (string OutPath, int Count, int Bytes, bool Compressed) BuildToolsBundle(string rootDir, string toolsDir, string? outPath, string prefix = ToolPrefix, bool compress = true, bool includeHost = false)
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
            var entry = new JsonObject
            {
                ["id"] = item["id"]?.DeepClone(),
                ["wrName"] = wrName,
                ["html"] = toolHtml
            };
            bundleTools.Add(entry);

            var icon = WebUtility.HtmlEncode(item["icon"]?.GetValue<string>() ?? "🔧");
            var name = WebUtility.HtmlEncode(item["name"]?.GetValue<string>() ?? wrName);
            var cat = WebUtility.HtmlEncode(item["category"]?.GetValue<string>() ?? "General");
            var ver = WebUtility.HtmlEncode(item["version"]?.GetValue<string>() ?? "1.0.0");
            var sizeKb = (item["sizeBytes"]?.GetValue<long>() ?? 0) / 1024.0;
            rows.AppendLine($"      <tr><td>{icon} {name}</td><td><code>{WebUtility.HtmlEncode(wrName)}</code></td><td>{cat}</td><td>v{ver}</td><td>{sizeKb:F1} KB</td></tr>");
        }

        var jsonOpts = new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
        var createdAt = DateTimeOffset.UtcNow.ToString("O");
        var bundleTitle = includeHost ? "Dataverse Open Tools All-in-One" : "Dataverse Open Tools Complete Bundle";
        string html;
        if (compress)
        {
            // v3 uses DeflateStream (deflate-raw) + Base91 (replaces v2 GZipStream + Base64)
            if (includeHost)
            {
                var hostRaw = File.ReadAllText(Path.Combine(rootDir, "dvot_host.html"), Encoding.UTF8);
                var solidJson = new JsonObject { ["h"] = hostRaw, ["t"] = bundleTools }.ToJsonString(jsonOpts);
                var encoded = EncodeBase91(DeflateRawBytes(solidJson));
                const string endSc = "</" + "script>";
                html = $$$"""
<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Dataverse Open Tools</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0%25' stop-color='%23066fcb'/%3E%3Cstop offset='100%25' stop-color='%230e7679'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' rx='14' fill='url(%23g)'/%3E%3Cg fill='%23f59f0c'%3E%3Cpath d='M19 18L5 32l14 14v-4l-10-10 10-10z'/%3E%3Cpath d='M45 18l14 14-14 14v-4l10-10-10-10z'/%3E%3Cpath d='M41 8L18 35.5h12.8L22.5 56 46 28.5H33.2z'/%3E%3C/g%3E%3C/svg%3E"><style>body{margin:0;font-family:Segoe UI,system-ui,sans-serif;background:#1e1e1e;color:#d4d4d4;display:grid;place-items:center;height:100vh;font-size:13px}</style></head><body><div>Loading Dataverse Open Tools...</div><script type="text/plain" id="dvopentools-bundle">DVOTAIO1
{{{encoded}}}{{{endSc}}}<script>(async()=>{let B='';for(let c=33;c<=126;c++)if(c!==38&&c!==60&&c!==62)B+=String.fromCharCode(c);const D=new Int8Array(128).fill(-1);for(let i=0;i<91;i++)D[B.charCodeAt(i)]=i;const s=document.getElementById('dvopentools-bundle').textContent,r=s.slice(s.indexOf('\n')+1),o=[];let v=-1,b=0,n=0;for(let i=0;i<r.length;i++){const k=r.charCodeAt(i),c=k<128?D[k]:-1;if(c<0)continue;if(v<0)v=c;else{v+=c*91;b|=v<<n;n+=(v&8191)>88?13:14;do{o.push(b&255);b>>=8;n-=8}while(n>7);v=-1}}if(v>=0)o.push((b|(v<<n))&255);const j=JSON.parse(await new Response(new Blob([new Uint8Array(o)]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()),t='<script type="application/json" id="dvopentools-bundle">'+JSON.stringify({bundleVersion:1,tools:j.t}).replace(/</g,'\\u003c')+'{{{endSc}}}',x=j.h.includes('<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->')?j.h.replace('<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->',()=>t):j.h.replace(/<\/body>/i,()=>t+'</body>');document.open();document.write(x);document.close()})().catch(e=>{document.body.textContent='Failed to load Dataverse Open Tools: '+(e?.message||e)})</script></body></html>
""";
            }
            else
            {
                var innerJson = new JsonObject { ["tools"] = bundleTools }.ToJsonString(jsonOpts);
                var encoded = EncodeBase91(DeflateRawBytes(innerJson));
                var scriptTag = $"<script type=\"text/plain\" id=\"dvopentools-bundle\">DVOT3\t{bundleTitle}\t{createdAt}\t{bundleTools.Count}\n{encoded}</script>";
                html = $$"""
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools — Bundled Tool Pack ({{bundleTools.Count}} tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>📦 Dataverse Open Tools — Bundled Tool Pack ({{bundleTools.Count}} tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>. <strong>Deflate+Base91 compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code>).</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
{{rows}}    </tbody>
  </table>
  {{scriptTag}}
</body>
</html>
""";
            }
        }
        else
        {
            var payload = new JsonObject
            {
                ["bundleVersion"] = 1,
                ["name"] = bundleTitle,
                ["createdAt"] = createdAt,
                ["tools"] = bundleTools
            };
            var rawJson = payload.ToJsonString(jsonOpts).Replace("<", "\\u003c");
            var scriptTag = $"<script type=\"application/json\" id=\"dvopentools-bundle\">{rawJson}</script>";
            if (includeHost)
            {
                var hostRaw = File.ReadAllText(Path.Combine(rootDir, "dvot_host.html"), Encoding.UTF8);
                const string slotMarker = "<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->";
                if (hostRaw.Contains(slotMarker, StringComparison.Ordinal))
                {
                    html = hostRaw.Replace(slotMarker, scriptTag, StringComparison.Ordinal);
                }
                else
                {
                    var idx = hostRaw.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
                    html = idx >= 0 ? $"{hostRaw[..idx]}  {scriptTag}\n{hostRaw[idx..]}" : $"{hostRaw}\n{scriptTag}\n";
                }
            }
            else
            {
                html = $$"""
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools — Bundled Tool Pack ({{bundleTools.Count}} tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>📦 Dataverse Open Tools — Bundled Tool Pack ({{bundleTools.Count}} tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>.</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
{{rows}}    </tbody>
  </table>
  {{scriptTag}}
</body>
</html>
""";
            }
        }
        var defaultName = includeHost ? "dvot_all_in_one.html" : "dvot_bundle_all.html";
        var resolvedOut = string.IsNullOrWhiteSpace(outPath)
            ? Path.Combine(rootDir, "dist", defaultName)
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
            if (!IsLoopbackHost(req.Headers["Host"]))
            {
                category = "error";
                note = "blocked host";
                var errJson = JsonSerializer.Serialize(new { error = new { message = "Blocked by local dev-server: Host header must be 127.0.0.1 or localhost." } });
                await WriteBytesAsync(res, 403, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                return;
            }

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
                var payload = JsonSerializer.Serialize(new
                {
                    ok = true,
                    readOnly = opts.ReadOnly,
                    minSecurityPolicy = opts.MinSecurityPolicy ?? "",
                    activeProfile = opts.ActiveEnvName ?? "",
                    allowedOrigins = opts.AllowedOrigins,
                    targetUrl = opts.EnvUrl ?? "",
                    targetHost,
                    localToolsCount = ListLocalToolWebResources(rootDir, toolsDir).Count
                });
                await WriteBytesAsync(res, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(payload), "no-store");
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
                var localTool = ResolveServableFile("tools/" + wrName, rootDir) ?? ResolveServableFile(wrName, rootDir);
                if (localTool is not null) { note = "local"; await ServeFileAsync(res, localTool); return; }

                if (!string.IsNullOrEmpty(opts.EnvUrl))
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
                if (string.IsNullOrEmpty(opts.EnvUrl))
                {
                    note = "no-env";
                    var errJson = JsonSerializer.Serialize(new
                    {
                        error = new { message = "No target Dataverse environment URL configured (pass --env https://yourorg.crm.dynamics.com)." }
                    });
                    await WriteBytesAsync(res, 503, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(errJson));
                    return;
                }

                note = await ProxyToDataverseAsync(req, res, rawUrl, rootDir, toolsDir, opts, body, retried: false);
                return;
            }

            var otherLocal = ResolveServableFile(reqPath, rootDir);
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
                var err401Msg = $"Dataverse returned HTTP 401 Unauthorized (token source: {srcInfo}{audInfo}, target: {opts.EnvUrl}{wwwAuth}). Run `az login` with `--auth az` (or set a token in `dev-server.config.json`) and click Test & Retry Connection.";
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
