# Dataverse Open Tools — Local Dev Servers & Auth Proxies

Run any of the three equivalent local proxies in this folder to connect **Dataverse Open Tools** (`dvot_host.html` or GitHub Pages) to a live Dataverse environment without storing credentials or tokens in the browser.

All three options implement the exact same protocol on `http://127.0.0.1:8787`:
- Serves workspace HTML files & `tools/dvot_*.html` (`Cache-Control: no-store`)
- Acquires Dataverse OAuth Bearer tokens server-side (built-in Microsoft Entra browser/device sign-in, `az account get-access-token`, legacy `pac auth token`, JSON config `"token"`, or `DV_TOKEN`)
- Exposes `GET /_proxy/status`, `POST /_proxy/auth/start`, and `/api/data/*` with CORS + Private Network Access headers
- Merges un-uploaded local tools into `/api/data/*/webresourceset`

---

## 3-Step Quick Start

### Step 1: Authenticate (Zero-CLI Built-In OAuth, `az`, or `pac`)

- **Option 1 — Built-in Microsoft Entra Sign-In (zero extra CLIs needed):** All three dev servers include native OAuth 2.0 browser sign-in (Auth Code + PKCE, or `--auth device` for headless/SSH) with automatic in-memory token refresh. If you already ran `pac auth create` (even a `UNIVERSAL` profile), the proxy still auto-detects your org URL from `pac auth list`, and automatically launches browser sign-in when `pac auth token` cannot supply a Dataverse-scoped token (or click **🔐 Sign in with Microsoft Entra** in the UI).
- **Option 2 — Pre-authenticated CLI (optional):**

```bash
# Azure CLI (non-interactive silent token per target org URL)
az login

# Power Platform CLI (auto-detects org URL via `pac auth list`; Universal profiles fall back to built-in Entra OAuth / `az` unless legacy `--url` was used)
pac auth create --environment https://yourorg.crm.dynamics.com
```

> **Note (`pac` in VS Code vs PowerShell/CMD):** All three dev servers look for `pac` on `PATH` and also fall back automatically to VS Code's bundled **Power Platform Tools** path (`microsoft-isvexptools.powerplatform-vscode/pac/tools/pac[.exe]`) and `~/.dotnet/tools`.

> **Why built-in OAuth matters for PAC `UNIVERSAL` profiles:** Modern `pac auth create` creates a `UNIVERSAL` profile whose `pac auth token` always outputs a **Power Platform API** token (`https://api.powerplatform.com`) rather than a **Dataverse org** token (`https://<yourorg>.crm.dynamics.com`), which Dataverse rejects with **HTTP 401**. In default `auto` mode, the dev server uses your `pac` profile to auto-detect `--env`, catches the `api.powerplatform.com` audience mismatch, tries `az` if installed, and otherwise prompts built-in Microsoft Entra sign-in scoped directly to your Dataverse org.

### Step 2: Start Any of the Three Proxies

*(Commands below assume you are in the cloned `dvot` root or extracted `.zip` parent folder. If you downloaded a single script file directly, omit `dev-server/` — e.g., `.\dev-server.ps1` or `node dev-server.js`.)*

#### 1. Windows PowerShell (`dev-server.ps1`) — Zero Installs Required
Works out of the box with Windows PowerShell 5.1+ or PowerShell 7 (`pwsh`):
```powershell
# Default (auto-detect from pac auth list / pac org who)
.\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com

# Built-in Microsoft Entra browser sign-in (PAC Universal profiles, no az required)
.\dev-server\dev-server.ps1 -Auth oauth -Env https://yourorg.crm.dynamics.com

# Headless / SSH — device code flow (enter code at microsoft.com/devicelogin)
.\dev-server\dev-server.ps1 -Auth device -Env https://yourorg.crm.dynamics.com
```
*(If Windows blocks the downloaded script, run `Unblock-File .\dev-server.ps1` once or pass `-ExecutionPolicy Bypass`.)*

#### 2. C# / .NET (`DvOpenTools.Proxy.csproj`) — Native for C# Devs
Requires [.NET 8 SDK+](https://dotnet.microsoft.com/download) with zero external NuGet dependencies:
```powershell
# Default (auto-detect from pac auth list / pac org who)
dotnet run --project dev-server -- --env https://yourorg.crm.dynamics.com

# Built-in Microsoft Entra browser sign-in
dotnet run --project dev-server -- --auth oauth --env https://yourorg.crm.dynamics.com

# Headless device code sign-in
dotnet run --project dev-server -- --auth device --env https://yourorg.crm.dynamics.com
```
*(If you downloaded `DvOpenTools.Proxy.csproj` and `Program.cs` into the current directory instead of `dev-server/`, run `dotnet run -- --env https://yourorg.crm.dynamics.com`.)*

#### 3. Node.js (`dev-server.js`)
Requires Node.js 18+ (Windows, macOS, or Linux) with zero npm dependencies:
```bash
# Default (auto-detect from pac auth list / pac org who)
node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com

# Built-in Microsoft Entra browser sign-in (no extra CLIs needed)
node dev-server/dev-server.js --auth oauth --env https://yourorg.crm.dynamics.com

# Headless / SSH — device code flow
node dev-server/dev-server.js --auth device --env https://yourorg.crm.dynamics.com
```

### Step 3: Open the Workbench

- **If you cloned the full `dvot` repository:** Open **`http://127.0.0.1:8787/dvot_host.html`** directly (same-origin, zero CORS, live reload for `tools/`).
- **If you downloaded only the `dev-server` proxy files (without `dvot_host.html`):** Open the hosted workbench at **`https://dataverseopentools.github.io/dvot/dvot_host.html`**, keep `http://127.0.0.1:8787` in the Proxy URL modal, and click **Test & Connect**. *(Opening `http://127.0.0.1:8787/dvot_host.html` without the repo files returns `404 Not Found`.)*

---

## Optional JSON Config (`dev-server.config.json`)

The config file is **completely optional**. If omitted, the dev servers work with CLI flags, environment variables, `pac org who` auto-detection, or `--local-only` mode.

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
      "auth": "pac",
      "token": "",
      "readOnly": false,
      "minSecurityPolicy": "AUDIT"
    },
    "uat": {
      "url": "https://yourorg-uat.crm.dynamics.com",
      "auth": "az",
      "bearerToken": "",
      "minSecurityPolicy": "SAFE"
    },
    "prod": {
      "url": "https://yourorg-prod.crm.dynamics.com",
      "auth": "az",
      "readOnly": true,
      "minSecurityPolicy": "STRICT"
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
| `auth` | Top-level or Profile | `"auto"` | Bearer token source: `"auto"`, `"oauth"`, `"device"`, `"pac"`, `"az"`, `"config"`, or `"env"`. |
| `clientId` | Top-level or Profile | Microsoft Entra public client ID | Custom Entra App Registration (public client) GUID for `"oauth"` / `"device"` flows. |
| `tenantId` | Top-level or Profile | `"organizations"` | Microsoft Entra tenant ID or domain (`--tenant` / `-Tenant`). |
| `logMode` | Top-level or Profile | `"api"` | Console request log filter: `"api"` (`/api/data/*` + errors), `"all"` (static files too), or `"quiet"` (errors only). |
| `localOnly` | Top-level or Profile | `false` | If `true`, serves HTML tools from disk without proxying calls to Dataverse. |
| `readOnly` | Top-level or Profile | `false` | If `true`, the proxy rejects all mutating Dataverse calls (`POST`, `PATCH`, `PUT`, `DELETE`) with HTTP `403`, allowing `GET`/`HEAD` only. |
| `minSecurityPolicy` / `policy` | Top-level or Profile | `""` (`SAFE` if `readOnly`) | Server-side trust floor (`"AUDIT"`, `"SAFE"`, `"STRICT"`, or `"read-only"`). Advertised on `/_proxy/status` so `dvot_host.html` locks out weaker browser settings. |
| `allowedOrigins` | Top-level or Profile | `["http://127.0.0.1:<port>", "http://localhost:<port>", "https://dataverseopentools.github.io"]` | Origin allowlist (array or comma-separated). Untrusted `Origin` requests receive HTTP `403` without CORS headers. Pass `"*"` for wildcard or `"null"` for `file://` hosts. |
| `environments` | Top-level | `{}` | Map of named environment profiles (e.g. `"dev"`, `"uat"`, `"prod"`) selectable via `--env <name>`. |
| `url` | Profile | `""` | Dataverse org URL for that profile (aliases: `envUrl`, `env`). |
| `token` / `bearerToken` | Top-level or Profile | `""` | Optional static JWT Bearer token (`"Bearer "` prefix stripped automatically). Kept strictly in server memory and never returned to the browser. |

**Precedence order:** CLI flags → Environment variables (`DV_ENV_URL`, `DV_TOKEN`, `PORT`, `DV_AUTH_MODE`, `DV_CLIENT_ID`, `DV_TENANT_ID`, `DV_READ_ONLY`, `DV_SECURITY_POLICY`, `DV_ALLOW_ORIGINS`) → Active `environments.<name>` profile → Top-level JSON config → `pac auth list` / `pac org who` auto-detection.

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
| **`auto`** *(default)* | Checks in order: `DV_TOKEN` env var → JSON config `token`/`bearerToken` → `pac auth token` → `az account get-access-token`. In interactive terminals (or via the UI dialog), falls back to built-in Entra OAuth if PAC returns `api.powerplatform.com` and `az` is unavailable. | Refreshes OAuth `refresh_token` or re-runs active CLI source. | You want zero setup with automatic CLI + browser sign-in fallback. |
| **`oauth`** / **`login`** | Opens browser Microsoft Entra sign-in (Auth Code + PKCE on `http://localhost:<port>/callback`) scoped directly to `<env>/.default offline_access`. Keeps tokens + refresh token strictly in memory. | Refreshes silently via Entra `refresh_token`. | PAC Universal profiles return `api.powerplatform.com` and `az` is not installed. |
| **`device`** | Prints an Entra Device Code URL + 8-char code for headless terminals or SSH sessions (`grant_type=device_code`). | Refreshes silently via Entra `refresh_token`. | Running over SSH / headless environments without a local browser. |
| **`pac`** | Runs `pac auth token` (requires `pac auth create` / `pac auth select`). Ignores JSON token and `az` (still supports clicking Entra Sign-In in the UI). | Re-runs `pac auth token` (or refreshes UI Entra session). | Legacy `DATAVERSE` PAC profiles (`--url`) or testing strict `pac` behavior. |
| **`az`** | Runs `az account get-access-token --resource <url> --query accessToken -o tsv` scoped strictly to the target org URL. | Fetches a fresh token from Azure CLI (`az login`). | Working across multiple tenants/environments or with service principals. |
| **`config`** | Reads strictly `"token"` / `"bearerToken"` from `dev-server.config.json` (fails if empty; never runs CLIs). | Re-reads `dev-server.config.json` from disk so you can paste a fresh token without restarting. | Neither `pac` nor `az` is available and you paste tokens manually. |
| **`env`** | Reads strictly the `DV_TOKEN` environment variable from process memory. | Re-reads `DV_TOKEN`. | Running from CI/scripts without writing tokens to disk (`$env:DV_TOKEN = "eyJ..."`). |

---

## Common CLI Flags
| Flag (`.cs` / `.js`) | PowerShell Parameter | Description |
|---|---|---|
| `--env <url\|profile>` | `-Env <url\|profile>` | Target Dataverse org URL or named profile in config JSON (auto-detected via `pac auth list` / `pac org who` if omitted) |
| `--config <path>` | `-Config <path>` | Explicit path to JSON config (defaults to `./dev-server.config.json` or `dev-server/dev-server.config.json`) |
| `--port <num>` | `-Port <num>` | Local HTTP port (default `8787`) |
| `--auth auto\|oauth\|device\|pac\|az\|env\|config` | `-Auth auto\|oauth\|device\|pac\|az\|env\|config` | Bearer token source |
| `--client-id <guid>` | `-ClientId <guid>` | Custom Microsoft Entra public client ID for `--auth oauth` / `device` (optional) |
| `--tenant <id\|domain>` | `-Tenant <id\|domain>` | Entra tenant ID or domain for OAuth/device flows (default `organizations`) |
| `--policy audit\|safe\|strict\|read-only` | `-Policy audit\|safe\|strict\|read-only` | Server-side minimum security policy floor |
| `--read-only` | `-ReadOnly` | Block all mutating Dataverse API calls (`POST`/`PATCH`/`PUT`/`DELETE`) at proxy |
| `--allow-origin <origins>` | `-AllowOrigin <origins>` | Allowed browser `Origin` headers (comma-separated) |
| `--log api\|all\|quiet` (`--verbose`, `--quiet`) | `-LogMode api\|all\|quiet` (`-Verbose`, `-Quiet`) | Terminal request logging (`api` default skips static/preflight noise; tokens never logged) |
| `--local-only` | `-LocalOnly` | Serve local HTML tools without proxying Dataverse APIs |
| `--build-manifest` | `-BuildManifest` | Regenerate `tools/manifest.json` from `tools/dvot_*.html` |
| `--build-bundle [path]` | `-BuildBundle [-BundleOut path]` | Bundle all tools (without host) into one gzip-compressed HTML pack (default `dist/dvot_bundle_all.html`) |
| `--uncompressed` | `-Uncompressed` | Emit plain uncompressed JSON inside `--build-bundle` instead of gzip (`bundleVersion: 1`) |

---

## Troubleshooting

- **Initial token fetch failed / HTTP `401`:**
  - Click **🔐 Sign in with Microsoft Entra** (or **📱 Use Device Code**) directly inside the 401 reconnect modal, or start the server with **`--auth oauth`** / **`--auth device`** (`-Auth oauth` / `-Auth device` in PowerShell).
  - If an error reports a **token audience mismatch** (`https://api.powerplatform.com` instead of `https://yourorg.crm.dynamics.com`), your active PAC Universal profile issued a Power Platform API token — use built-in **`--auth oauth`**, **`az login` + `--auth az`**, or supply a Dataverse token in `dev-server.config.json` / `DV_TOKEN`.
- **`404 Not Found` at `http://127.0.0.1:8787/dvot_host.html`:** You downloaded only the `dev-server` proxy without `dvot_host.html` and `tools/`. Keep the proxy running and open `https://dataverseopentools.github.io/dvot/dvot_host.html` instead (or clone the full `dvot` repo).
- **Browser cannot reach `http://127.0.0.1:8787` from `https://dataverseopentools.github.io`:** Click **Allow** on Chrome/Edge's Local Network Access prompt, disable Brave Shields for `dataverseopentools.github.io`, or clone the repo and browse to `http://127.0.0.1:8787/dvot_host.html` directly (works in Safari and Firefox too).
- **HTTP `403` (`Origin '...' is not in local dev-server allowedOrigins`):** If opening `dvot_host.html` via `file://`, add `--allow-origin null` (`-AllowOrigin null` in PowerShell). For custom local ports/domains, pass `--allow-origin https://your-host`.

