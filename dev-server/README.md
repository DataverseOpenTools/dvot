# Dataverse Open Tools — Local Dev Servers & Auth Proxies

Run any of the three equivalent local proxies in this folder to connect **Dataverse Open Tools** (`dvot_host.html` or GitHub Pages) to a live Dataverse environment without storing credentials or tokens in the browser.

All three options implement the exact same protocol on `http://127.0.0.1:8787`:
- Serves workspace HTML files & `tools/dvot_*.html` (`Cache-Control: no-store`)
- Acquires OAuth Bearer tokens server-side (`pac auth token`, `az account get-access-token`, JSON config `"token"`, or `DV_TOKEN`)
- Exposes `GET /_proxy/status` and `/api/data/*` with CORS + Private Network Access headers
- Merges un-uploaded local tools into `/api/data/*/webresourceset`

---

## 3-Step Quick Start

### Step 1: Sign In Locally First (Required)

Before starting a proxy, sign in on your machine with **either** Power Platform CLI or Azure CLI (unless using `"token"` in config or `DV_TOKEN`):

```bash
# Option A: Azure CLI (recommended — issues org-scoped Dataverse tokens cleanly)
az login

# Option B: Power Platform CLI (Windows, or cross-platform .NET global tool)
pac auth create --environment https://yourorg.crm.dynamics.com
```

> **Note (`pac` in VS Code vs PowerShell/CMD):** All three dev servers look for `pac` on `PATH` and also fall back automatically to VS Code's bundled **Power Platform Tools** path (`microsoft-isvexptools.powerplatform-vscode/pac/tools/pac[.exe]`) and `~/.dotnet/tools`. You can also install it globally via `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`.

> **Important (`pac auth token` vs Azure CLI `az`):** On newer PAC CLI versions, Universal auth profiles may make `pac auth token` return a **Power Platform API** token (`https://api.powerplatform.com` / `https://service.powerapps.com/`) instead of a **Dataverse org** token (`https://<yourorg>.crm.dynamics.com`), which Dataverse rejects with **HTTP 401**. The local dev servers check the JWT `aud` claim automatically: in `auto` mode they fall back to `az account get-access-token`, or in `pac` mode they report the exact audience mismatch. If `pac` returns a Power Platform API token, sign in with **`az login`** and run **`--auth az`** (`-Auth az`).

### Step 2: Start Any of the Three Proxies

*(Commands below assume you are in the cloned `dvot` root or extracted `.zip` parent folder. If you downloaded a single script file directly, omit `dev-server/` — e.g., `.\dev-server.ps1` or `node dev-server.js`.)*

#### 1. Windows PowerShell (`dev-server.ps1`) — Zero Installs Required
Works out of the box with Windows PowerShell 5.1+ or PowerShell 7 (`pwsh`):
```powershell
.\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com
```
*(If Windows blocks the downloaded script, run `Unblock-File .\dev-server.ps1` once or pass `-ExecutionPolicy Bypass`.)*

#### 2. C# / .NET (`DvOpenTools.Proxy.csproj`) — Native for C# Devs
Requires [.NET 8 SDK+](https://dotnet.microsoft.com/download) with zero external NuGet dependencies:
```powershell
dotnet run --project dev-server -- --env https://yourorg.crm.dynamics.com
```
*(If you downloaded `DvOpenTools.Proxy.csproj` and `Program.cs` into the current directory instead of `dev-server/`, run `dotnet run -- --env https://yourorg.crm.dynamics.com`.)*

#### 3. Node.js (`dev-server.js`)
Requires Node.js 18+ (Windows, macOS, or Linux) with zero npm dependencies:
```bash
node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
```

### Step 3: Open the Workbench

- **If you cloned the full `dvot` repository:** Open **`http://127.0.0.1:8787/dvot_host.html`** directly (same-origin, zero CORS, live reload for `tools/`).
- **If you downloaded only the `dev-server` proxy files (without `dvot_host.html`):** Open the hosted workbench at **`https://dataverseopentools.github.io/dvot/dvot_host.html`**, keep `http://127.0.0.1:8787` in the Proxy URL modal, and click **Test & Connect**. *(Opening `http://127.0.0.1:8787/dvot_host.html` without the repo files returns `404 Not Found`.)*

---

## Optional JSON Config (`dev-server.config.json`)

The config file is **completely optional**. If omitted, the dev servers work with CLI flags, environment variables, `pac auth list` / `pac org who` auto-detection, or `--local-only` mode.

To use a config file, create `dev-server.config.json` in the repo root or inside `dev-server/` (both locations are `.gitignore`d) or copy [`dev-server.config.example.json`](dev-server.config.example.json).

> **Important:** If you copy `dev-server.config.example.json`, remember to replace the sample `https://yourorg-*.crm.dynamics.com` URLs with your real environment URLs (especially `"dev"` when `"defaultEnvironment": "dev"` is set).

### Minimal Sample JSON (Single Environment)
```json
{
  "env": "https://yourorg.crm.dynamics.com"
}
```

### Multi-Environment Sample JSON (Copy & Paste)
```json
{
  "defaultEnvironment": "dev",
  "port": 8787,
  "auth": "auto",
  "localOnly": false,
  "readOnly": false,
  "minSecurityPolicy": "SAFE",
  "allowedOrigins": [
    "http://127.0.0.1:8787",
    "http://localhost:8787",
    "https://dataverseopentools.github.io"
  ],
  "environments": {
    "dev": {
      "url": "https://yourorg-dev.crm.dynamics.com",
      "auth": "auto",
      "token": "",
      "minSecurityPolicy": "SAFE",
      "readOnly": false
    },
    "uat": {
      "url": "https://yourorg-uat.crm.dynamics.com",
      "auth": "az",
      "bearerToken": "",
      "minSecurityPolicy": "SAFE",
      "readOnly": false
    },
    "prod": {
      "url": "https://yourorg-prod.crm.dynamics.com",
      "auth": "auto",
      "minSecurityPolicy": "STRICT",
      "readOnly": true
    }
  }
}
```

Then run without typing the URL (or switch profiles by name):
```powershell
dotnet run --project dev-server                # uses defaultEnvironment ("dev")
dotnet run --project dev-server -- --env uat   # switches to "uat" profile
dotnet run --project dev-server -- --env prod  # STRICT read-only guard on "prod"
.\dev-server\dev-server.ps1 -Env prod          # PowerShell equivalent
```

> **Visual Studio tip:** [Properties/launchSettings.json](Properties/launchSettings.json) exposes `Default (defaultEnvironment)`, `Profile: dev`, `Profile: uat`, `Profile: prod (Strict Read-Only)`, and `Local Only (UI Only)` directly in the Visual Studio Run dropdown (and via `dotnet run --project dev-server --launch-profile "Profile: prod (Strict Read-Only)"`).

### JSON Parameter Reference
Every field is optional:

| Parameter | Scope | Default | Description |
|---|---|---|---|
| `defaultEnvironment` | Top-level | `""` | Profile key under `environments` to use when started without `--env` / `-Env`. |
| `env` / `envUrl` | Top-level | `""` | Direct Dataverse URL when you only target one environment (no `environments` block needed). |
| `port` | Top-level or Profile | `8787` | Local HTTP port (`http://127.0.0.1:<port>`). |
| `auth` | Top-level or Profile | `"auto"` | Bearer token source: `"auto"`, `"pac"`, `"az"`, `"config"`, or `"env"`. |
| `logMode` | Top-level or Profile | `"api"` | Console request log filter: `"api"` (`/api/data/*` + errors), `"all"` (static files too), or `"quiet"` (errors only). |
| `localOnly` | Top-level or Profile | `false` | If `true`, serves HTML tools from disk without proxying calls to Dataverse. |
| `readOnly` | Top-level or Profile | `false` | If `true`, the proxy rejects all mutating Dataverse calls (`POST`, `PATCH`, `PUT`, `DELETE`) with HTTP `403`, allowing `GET`/`HEAD` only. |
| `minSecurityPolicy` / `policy` | Top-level or Profile | `""` (`SAFE` if `readOnly`) | Server-side trust floor (`"AUDIT"`, `"SAFE"`, `"STRICT"`, or `"read-only"`). Advertised on `/_proxy/status` so `dvot_host.html` locks out weaker browser settings. |
| `allowedOrigins` | Top-level or Profile | `["http://127.0.0.1:<port>", "http://localhost:<port>", "https://dataverseopentools.github.io"]` | Origin allowlist (array or comma-separated). Untrusted `Origin` requests receive HTTP `403` without CORS headers. Pass `"*"` for wildcard or `"null"` for `file://` hosts. |
| `environments` | Top-level | `{}` | Map of named environment profiles (e.g. `"dev"`, `"uat"`, `"prod"`) selectable via `--env <name>`. |
| `url` | Profile | `""` | Dataverse org URL for that profile (aliases: `envUrl`, `env`). |
| `token` / `bearerToken` | Top-level or Profile | `""` | Optional static JWT Bearer token (`"Bearer "` prefix stripped automatically). Kept strictly in server memory and never returned to the browser. |

**Precedence order:** CLI flags → Environment variables (`DV_ENV_URL`, `DV_TOKEN`, `PORT`, `DV_AUTH_MODE`, `DV_READ_ONLY`, `DV_SECURITY_POLICY`, `DV_ALLOW_ORIGINS`) → Active `environments.<name>` profile → Top-level JSON config → `pac auth list` / `pac org who` auto-detection.

---

## Server-Side Trust & Origin Enforcement

In addition to the browser-side Host Security Gateway in `dvot_host.html`, the local proxies provide a second server-side enforcement layer:
- **Read-Only Guard (`readOnly: true` / `--read-only`):** Blocks every `POST`, `PATCH`, `PUT`, and `DELETE` call at the proxy with HTTP `403` before it reaches Dataverse (ideal for `"prod"` profiles).
- **Minimum Policy Floor (`minSecurityPolicy` / `--policy`):** Sets `"AUDIT"`, `"SAFE"`, or `"STRICT"` (Zero Trust) on `GET /_proxy/status`; `dvot_host.html` automatically upgrades and locks the browser policy dropdown so it cannot be downgraded below the server's floor.
- **Strict Origin Allowlist (`allowedOrigins` / `--allow-origin`):** Rejects cross-origin requests from unrecognized browser tabs/sites (`403` + no `Access-Control-Allow-Origin`) instead of wildcard `*`. To open `dvot_host.html` directly from `file://` (`Origin: null`), add `"null"` to `allowedOrigins` or pass `--allow-origin null`.

---

## Auth Modes Explained (`--auth` / `-Auth` / `"auth"`)

| Mode | Token Source & Behavior | On HTTP `401` Expiry | Best Used When |
|---|---|---|---|
| **`auto`** *(default)* | Checks in order: `DV_TOKEN` env var → JSON config `token`/`bearerToken` → `pac auth token` → `az account get-access-token`. | Retries with a fresh token from the active source. | You want zero setup and automatic fallback. |
| **`pac`** | Runs `pac auth token` (requires `pac auth create` / `pac auth select --index <N>`). Ignores JSON token and `az`. | Re-runs `pac auth token` (cached for 40 min). | You switch orgs via PAC CLI and want to avoid accidental `az` fallback. |
| **`az`** | Runs `az account get-access-token --resource <url> --query accessToken -o tsv` scoped strictly to the target org URL. | Fetches a fresh token from Azure CLI (`az login`). | Working across multiple tenants/environments or with service principals. |
| **`config`** | Reads strictly `"token"` / `"bearerToken"` from `dev-server.config.json` (fails if empty; never runs `pac` or `az`). | Re-reads `dev-server.config.json` from disk so you can paste a fresh token without restarting. | Neither `pac` nor `az` is available and you paste tokens manually. |
| **`env`** | Reads strictly the `DV_TOKEN` environment variable from process memory. | Re-reads `DV_TOKEN`. | Running from CI/scripts without writing tokens to disk (`$env:DV_TOKEN = "eyJ..."`). |

---

## Common CLI Flags
| Flag (`.cs` / `.js`) | PowerShell Parameter | Description |
|---|---|---|
| `--env <url\|profile>` | `-Env <url\|profile>` | Target Dataverse org URL or named profile in config JSON (auto-detected via `pac auth list` / `pac org who` if omitted) |
| `--config <path>` | `-Config <path>` | Explicit path to JSON config (defaults to `./dev-server.config.json` or `dev-server/dev-server.config.json`) |
| `--port <num>` | `-Port <num>` | Local HTTP port (default `8787`) |
| `--auth auto\|pac\|az\|env\|config` | `-Auth auto\|pac\|az\|env\|config` | Bearer token source |
| `--policy audit\|safe\|strict\|read-only` | `-Policy audit\|safe\|strict\|read-only` | Server-side minimum security policy floor |
| `--read-only` | `-ReadOnly` | Block all mutating Dataverse API calls (`POST`/`PATCH`/`PUT`/`DELETE`) at proxy |
| `--allow-origin <origins>` | `-AllowOrigin <origins>` | Allowed browser `Origin` headers (comma-separated) |
| `--log api\|all\|quiet` (`--verbose`, `--quiet`) | `-LogMode api\|all\|quiet` (`-Verbose`, `-Quiet`) | Terminal request logging (`api` default skips static/preflight noise; tokens never logged) |
| `--local-only` | `-LocalOnly` | Serve local HTML tools without proxying Dataverse APIs |
| `--build-manifest` | `-BuildManifest` | Regenerate `tools/manifest.json` from `tools/dvot_*.html` |
| `--build-bundle [path]` | `-BuildBundle [-BundleOut path]` | Bundle all tools (without host) into one gzip-compressed HTML pack (default `dist/dvot_bundle_all.html`) |
| `--build-all-in-one [path]` | `-BuildAllInOne [-BundleOut path]` | Pack Host + all tools into one self-contained Web Resource HTML (default `dist/dvot_all_in_one.html`, or pass `--all-in-one` / `-AllInOne` with `--build-bundle`) |
| `--uncompressed` | `-Uncompressed` | Emit plain uncompressed JSON inside `--build-bundle` / `--build-all-in-one` instead of gzip (`bundleVersion: 1`) |

---

## Troubleshooting

- **Initial token fetch failed / HTTP `401`:**
  - Confirm `pac auth list` / `pac org who` shows your target org URL (switch with `pac auth select --index <N>` or create via `pac auth create --environment https://yourorg.crm.dynamics.com`), or run `az login` and pass `--auth az` / `-Auth az`.
  - If an error reports a **token audience mismatch** (for example `https://api.powerplatform.com` or `https://service.powerapps.com/` instead of `https://yourorg.crm.dynamics.com`), your active PAC Universal profile issued a Power Platform API token rather than a Dataverse org token — use **`az login`** + **`--auth az`**, or supply a Dataverse org token in `dev-server.config.json` / `DV_TOKEN`.
- **`404 Not Found` at `http://127.0.0.1:8787/dvot_host.html`:** You downloaded only the `dev-server` proxy without `dvot_host.html` and `tools/`. Keep the proxy running and open `https://dataverseopentools.github.io/dvot/dvot_host.html` instead (or clone the full `dvot` repo).
- **Browser cannot reach `http://127.0.0.1:8787` from `https://dataverseopentools.github.io`:** Click **Allow** on Chrome/Edge's Local Network Access prompt, disable Brave Shields for `dataverseopentools.github.io`, or clone the repo and browse to `http://127.0.0.1:8787/dvot_host.html` directly (works in Safari and Firefox too).
- **HTTP `403` (`Origin '...' is not in local dev-server allowedOrigins`):** If opening `dvot_host.html` via `file://`, add `--allow-origin null` (`-AllowOrigin null` in PowerShell). For custom local ports/domains, pass `--allow-origin https://your-host`.

