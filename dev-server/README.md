# Dataverse Open Tools — Local Dev Servers & Auth Proxies

Run any of the three equivalent local proxies in this folder to connect **Dataverse Open Tools** (`dvot_host.html` or GitHub Pages) to a live Dataverse environment without storing credentials or tokens in the browser.

All three options implement the exact same protocol on `http://127.0.0.1:8787`:
- Serves workspace HTML files & `tools/dvot_*.html` (`Cache-Control: no-store`)
- Acquires OAuth Bearer tokens server-side in priority order: **1)** Bearer token (`--token` or JSON `"token"`), **2)** App Registration `clientSecret` (`--client-id` + `--client-secret` or JSON fallback), or **3)** Azure CLI (`az account get-access-token`)
- Exposes `GET /_proxy/status` and `/api/data/*` with CORS + Private Network Access headers
- Merges un-uploaded local tools into `/api/data/*/webresourceset`

---

## 3-Step Quick Start

### Step 1: Choose an Auth Method

1. **Bearer Token (CLI or JSON fallback):** Pass `--token <jwt>` (`-Token <jwt>`) or set `"token"` in `dev-server.config.json`.
2. **Client Secret (App Registration / Service Principal):** Pass `--client-id <id> --client-secret <secret>` (or set `"clientId"` + `"clientSecret"` in `dev-server.config.json`; optional `--tenant <id>` / `"tenantId"`, auto-discovered from Dataverse if omitted).
3. **Azure CLI (`az login`):** Sign in interactively once:

```bash
az login
```

*(Install Azure CLI if needed: `winget install Microsoft.AzureCLI` on Windows, `brew install azure-cli` on macOS, or see Microsoft Learn for Linux packages.)*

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

The config file is **completely optional**. If omitted, the dev servers work with CLI flags (`--env <url>`), environment variables (`DV_ENV_URL`), or `--local-only` UI preview mode.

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
      "clientId": "",
      "clientSecret": "",
      "tenantId": "",
      "minSecurityPolicy": "SAFE",
      "readOnly": false
    },
    "uat": {
      "url": "https://yourorg-uat.crm.dynamics.com",
      "auth": "clientSecret",
      "clientId": "",
      "clientSecret": "",
      "tenantId": "",
      "minSecurityPolicy": "SAFE",
      "readOnly": false
    },
    "prod": {
      "url": "https://yourorg-prod.crm.dynamics.com",
      "auth": "az",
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
| `auth` | Top-level or Profile | `"auto"` | Bearer token mode: `"auto"` (Bearer `token` -> `clientSecret` -> `az`), `"clientSecret"`, or `"az"`. |
| `logMode` | Top-level or Profile | `"api"` | Console request log filter: `"api"` (`/api/data/*` + errors), `"all"` (static files too), or `"quiet"` (errors only). |
| `localOnly` | Top-level or Profile | `false` | If `true`, serves HTML tools from disk without proxying calls to Dataverse. |
| `readOnly` | Top-level or Profile | `false` | If `true`, the proxy rejects all mutating Dataverse calls (`POST`, `PATCH`, `PUT`, `DELETE`) with HTTP `403`, allowing `GET`/`HEAD` only. |
| `minSecurityPolicy` / `policy` | Top-level or Profile | `""` (`SAFE` if `readOnly`) | Server-side trust floor (`"AUDIT"`, `"SAFE"`, `"STRICT"`, or `"read-only"`). Advertised on `/_proxy/status` so `dvot_host.html` locks out weaker browser settings. |
| `allowedOrigins` | Top-level or Profile | `["http://127.0.0.1:<port>", "http://localhost:<port>", "https://dataverseopentools.github.io"]` | Origin allowlist (array or comma-separated). Untrusted `Origin` requests receive HTTP `403` without CORS headers. Pass `"*"` for wildcard or `"null"` for `file://` hosts. |
| `environments` | Top-level | `{}` | Map of named environment profiles (e.g. `"dev"`, `"uat"`, `"prod"`) selectable via `--env <name>`. |
| `url` | Profile | `""` | Dataverse org URL for that profile (aliases: `envUrl`, `env`). |
| `token` / `bearerToken` | Top-level or Profile | `""` | Optional static JWT Bearer token (`"Bearer "` prefix stripped). Kept strictly in server memory and never returned to the browser. |
| `clientId` | Top-level or Profile | `""` | Entra App Registration Client ID for `clientSecret` auth (`client_credentials`). |
| `clientSecret` | Top-level or Profile | `""` | Entra App Registration Client Secret for `clientSecret` auth (`clientId` + `clientSecret` both required). Kept strictly in server memory. |
| `tenantId` / `tenant` | Top-level or Profile | `""` | Optional Entra Tenant ID (`<guid>` or domain). Auto-discovered from Dataverse `WWW-Authenticate` header if omitted. |

**Precedence order:** CLI flags → Environment variables (`DV_ENV_URL`, `PORT`, `DV_AUTH_MODE`, `DV_READ_ONLY`, `DV_SECURITY_POLICY`, `DV_ALLOW_ORIGINS`) → Active `environments.<name>` profile → Top-level JSON config → `--local-only` fallback.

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
| **`auto`** *(default)* | Checks in order: **1)** CLI `--token` / config `"token"`, **2)** `clientSecret` (`clientId` + `clientSecret`), **3)** Azure CLI (`az`). | Re-reads config / refreshes `clientSecret` or `az` token. | Normal day-to-day use (CLI params override `dev-server.config.json` fallback cleanly). |
| **`clientSecret`** | Exchanges `clientId` + `clientSecret` via Entra OAuth 2.0 `client_credentials` (`<envUrl>/.default`), auto-discovering tenant ID from Dataverse if omitted. Requires both `clientId` & `clientSecret`. | Requests a fresh `client_credentials` token. | Service-principal / headless Dev & UAT access without interactive `az login`. |
| **`az`** | Always runs `az account get-access-token --resource <url> --query accessToken -o tsv` scoped strictly to the target org URL (ignores `token` and `clientSecret`). | Fetches a fresh token from Azure CLI (`az login`). | Interactive multi-tenant / user-scoped sign-in. |

---

## Common CLI Flags
| Flag (`.cs` / `.js`) | PowerShell Parameter | Description |
|---|---|---|
| `--env <url\|profile>` | `-Env <url\|profile>` | Target Dataverse org URL or named profile in config JSON (starts in `--local-only` mode if omitted) |
| `--config <path>` | `-Config <path>` | Explicit path to JSON config (defaults to `./dev-server.config.json` or `dev-server/dev-server.config.json`) |
| `--port <num>` | `-Port <num>` | Local HTTP port (default `8787`) |
| `--auth auto\|clientSecret\|az` | `-Auth auto\|clientSecret\|az` | Bearer token mode (`auto` = `token` -> `clientSecret` -> `az`) |
| `--token <jwt>` | `-Token <jwt>` | Optional Bearer token override (falls back to JSON config `"token"` if omitted) |
| `--client-id <id>` | `-ClientId <id>` | Entra Client ID for `clientSecret` auth (falls back to JSON config `"clientId"`) |
| `--client-secret <sec>` | `-ClientSecret <sec>` | Entra Client Secret for `clientSecret` auth (falls back to JSON config `"clientSecret"`) |
| `--tenant <id>` | `-Tenant <id>` | Optional Entra Tenant ID (auto-discovered from Dataverse if omitted) |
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
  - Run `az login` (`brew install azure-cli` on macOS or `winget install Microsoft.AzureCLI` on Windows) and start with `--auth auto` or `--auth az` (`-Auth az`), or supply an org-scoped Bearer token in `dev-server.config.json`.
  - If an error reports a **token audience mismatch** (for example `https://api.powerplatform.com` instead of `https://yourorg.crm.dynamics.com`), check any pasted `dev-server.config.json` `"token"` value or switch to **`az login`** + **`--auth az`**.
- **`404 Not Found` at `http://127.0.0.1:8787/dvot_host.html`:** You downloaded only the `dev-server` proxy without `dvot_host.html` and `tools/`. Keep the proxy running and open `https://dataverseopentools.github.io/dvot/dvot_host.html` instead (or clone the full `dvot` repo).
- **Browser cannot reach `http://127.0.0.1:8787` from `https://dataverseopentools.github.io`:** Click **Allow** on Chrome/Edge's Local Network Access prompt, disable Brave Shields for `dataverseopentools.github.io`, or clone the repo and browse to `http://127.0.0.1:8787/dvot_host.html` directly (works in Safari and Firefox too).
- **HTTP `403` (`Origin '...' is not in local dev-server allowedOrigins`):** If opening `dvot_host.html` via `file://`, add `--allow-origin null` (`-AllowOrigin null` in PowerShell). For custom local ports/domains, pass `--allow-origin https://your-host`.

