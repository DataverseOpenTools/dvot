# <img src="https://dataverseopentools.github.io/assets/logo.svg" alt="" width="28" height="28" align="absmiddle" /> Dataverse Open Tools (`dvot`)

Zero-trust, single-file HTML developer workbench and tool suite for **Microsoft Dataverse & Power Platform**.

- **Public Website & Bundle Builder:** https://dataverseopentools.github.io/
- **Setup & Usage Guide:** https://dataverseopentools.github.io/setup/
- **Tool User Guides:** https://dataverseopentools.github.io/guides/
- **Hosted Workbench:** https://dataverseopentools.github.io/dvot/dvot_host.html

---

## Which Setup Mode Should You Use?

| Mode | Best For | Requirements |
|---|---|---|
| **1. Inside Dynamics 365 (Web Resources)** | Teams & makers who want zero CLI / zero local server setup | Power Apps Maker access to upload & publish 1 All-in-One HTML Web Resource (or Host + Bundle) |
| **2. Hosted Direct Token (`github.io/dvot`)** | Fastest external connection over HTTPS without running any local proxy server | Org-scoped Bearer token from `az account get-access-token` (held strictly in JS memory) |
| **3. Hosted Workbench + Local Proxy** | Multi-env profiles, `MSCRMCallerID` impersonation, Conditional Access, or auto token refresh | `az` CLI login + any `dev-server` proxy |
| **4. Local Repo Clone** | Tool authors, offline preview, or browsers blocking `https://` → `127.0.0.1` | `git clone` + `az` CLI login + any `dev-server` proxy |

---

## Option 1: Deploy Inside Dynamics 365 / Power Platform (No Terminal)

### Single-File Option (Recommended - Zero Prefix Config)
1. Download [`dvot_all_in_one.html`](https://dataverseopentools.github.io/dvot/dvot_all_in_one.html) (or customize a subset via the [website Bundle Builder](https://dataverseopentools.github.io/#tools)), or build it locally:
   ```bash
   node dev-server/dev-server.js --build-all-in-one
   # Outputs dist/dvot_all_in_one.html (~585 KB total, gzip-compressed tools inside dvot_host.html)
   ```
2. In Power Apps (`make.powerapps.com`), open your unmanaged **Solution** → **+ New → More → Web resource** → **Type: Webpage (HTML)**, upload `dvot_all_in_one.html` (any publisher prefix & `.html` name works), **Publish All Customizations**, and open its URL.

### 2-File Modular Option (Slim Host + Separate Bundle)
1. **Download the Host & a Tool Bundle:**
   - Download [`dvot_host.html`](dvot_host.html) (or from the [website](https://dataverseopentools.github.io/#tools)).
   - Uncheck **All-in-One** in the website **Bundle Builder**, or generate a standalone bundle locally:
     ```bash
     node dev-server/dev-server.js --build-bundle
     # Outputs dist/dvot_bundle_all.html (~415 KB gzip-compressed; pass --uncompressed for raw JSON)
     ```
2. **Upload as HTML Web Resources:** Upload `dvot_host.html` and `dvot_bundle_all.html` (or individual `tools/dvot_*.html` files) with **Type: Webpage (HTML)** and `.html` at the end of each Web Resource Name.
3. **Publish All Customizations**, then open `dvot_host.html` (or add it to a Model-Driven App SiteMap).

> **Important - Publisher Prefix (`new_` / `contoso_`) for the 2-File Option:**
> With **All-in-One**, tools are embedded inside the single file so publisher prefixes require zero configuration (and no `dvot_*` discovery query runs on startup). With the **2-file** option, if your publisher prefix is not `dvot`, open the uploaded host → **⚙️ Settings** → set **Tool Web Resource Prefix** (e.g. `new_dvot_`) → **Save & Apply** (and click **↻** anytime you add standalone custom Web Resources).

---

## Option 2: Hosted Workbench Direct Bearer Token (No Local Proxy)

Dataverse Web API (`/api/data/v9.2/*`) supports cross-origin CORS requests directly from HTTPS origins such as **https://dataverseopentools.github.io/dvot/dvot_host.html**:

1. Acquire an org-scoped Bearer token (valid ~60m):
   ```bash
   az account get-access-token --resource https://yourorg.crm.dynamics.com --query accessToken -o tsv
   ```
2. Open **https://dataverseopentools.github.io/dvot/dvot_host.html**, stay on **🌐 Direct Token (Online HTTPS)**, paste your Bearer token (the **Environment URL** auto-populates from the token's `aud` claim), and click **Test & Connect**.
3. The token stays strictly in page JS memory (never written to `localStorage`, `sessionStorage`, or URLs) and validates `exp`/`aud` client-side before sending requests.
4. **Notes:** Works over `https://` (not `file://`); cross-user `MSCRMCallerID` impersonation, custom `/WebResources` scans, and Conditional Access/IP restrictions may require Option 3 (**Local Proxy**).

---

## Option 3 & 4: Local Proxy Setup (Hosted UI or Cloned Repo)

When using `file://` (`Origin: null`), long sessions with automatic token refresh, `MSCRMCallerID` impersonation, or Conditional Access, the local proxy bridges `/api/data/*` while keeping tokens strictly in local process memory.

### Step 1: Sign in on your machine first

```bash
# 1) Azure CLI (interactive sign-in)
az login
```
*(Install Azure CLI if missing: `winget install Microsoft.AzureCLI` on Windows or `brew install azure-cli` on macOS. Alternatively, pass a Bearer `--token <jwt>`, or pass `--client-id` + `--client-secret` for App Registration `clientSecret` auth - or put those fields in `dev-server.config.json` as fallback.)*

> **Dataverse (`az login`) vs. Power Platform API (`pac auth token`):**
> The local `dev-server` proxies **Dataverse Web API** calls (`https://<org>.crm*.dynamics.com`) using `az` or `clientSecret`. Two opt-in features - **Power Platform API** (`dvot_powerplatformapi.html`) and **Environment Timeline → ⚡ Live Flows** - call `https://api.powerplatform.com` directly from your browser via CORS instead, using a pasted `pac auth token` held strictly in page memory (never saved to browser storage). Do **not** pass a `pac auth token` to `dev-server`.

### Step 2: Start a local proxy from the repo root

```powershell
# Windows PowerShell (zero installs)
.\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com

# C# (.NET 8+)
dotnet run --project dev-server -- --env https://yourorg.crm.dynamics.com

# Node.js 18+
node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
```

### Step 3: Open the Workbench

- **Cloned repo:** Open **http://127.0.0.1:8787/dvot_host.html** (same-origin, zero CORS, live reload when editing `tools/`).
- **Standalone proxy downloaded without the repo:** Open **https://dataverseopentools.github.io/dvot/dvot_host.html**, switch to the **🔌 Local Proxy (127.0.0.1)** tab, keep `http://127.0.0.1:8787`, and click **Test & Connect**.

For multi-environment `dev-server.config.json` profiles (`dev` / `uat` / `prod`), `--read-only`, `--policy`, and origin allowlists, see [dev-server/README.md](dev-server/README.md).

---

## Using the Workbench

- **Sidebar & Pinning:** Filter tools in the sidebar, hover to pin favorites (`☆`/`★`), or click `+` / `Ctrl`-click / middle-click to open multiple tabs of the same tool.
- **Shortcuts:** `Ctrl+K` (`Cmd+K`) Quick Open Command Palette · `Ctrl+B` Collapse sidebar · `Ctrl+W` Close tab · `Ctrl+,` Settings · `Ctrl+O` Load local `.html` tool or bundle (drag-and-drop also supported).
- **Tab Help (`?`):** Click `?` on any open tab to jump straight to that tool's User Guide.
- **Security Gateway (`🛡️`):** Defaults to **Safe Mode** (auto-runs `GET` queries; prompts with endpoint + payload review before `POST`/`PATCH`/`DELETE`). Switch between **Safe Mode**, **Audit Only**, and **Zero Trust (Strict)** in **⚙️ Settings** or by clicking the status bar policy indicator.
- **Central API Network Console (`📡`):** Click `📡 API calls` in the bottom status bar to inspect requests, latency, response headers, and export CSV audit logs.

---

## Repository Contents

| Path | Purpose |
| :--- | :--- |
| [`dvot_host.html`](dvot_host.html) | Unified tabbed host workbench (`window.DV` SDK, shared CSS theme tokens, Security Gateway, Central Network Console). |
| [`tools/`](tools/) | Self-contained `dvot_*.html` tools, `dvot_template.html` starter, `manifest.json`, and `site-meta.json`. |
| [`dev-server/`](dev-server/) | Local dev servers & Dataverse OAuth auth proxies (PowerShell, C# .NET 8+, Node.js) with origin & read-only trust controls. |
| [`tests/verify.js`](tests/verify.js) | Automated syntax, manifest, CSS variable, `DV.*` SDK, handshake, host parity, and proxy enforcement checks. |
| [`DV-Open-Tools-Developer-Guide.md`](DV-Open-Tools-Developer-Guide.md) | Full specification & SDK reference for authors building new tools. |

---

## Contributing a Tool

1. Read [DV-Open-Tools-Developer-Guide.md](DV-Open-Tools-Developer-Guide.md) and start from [tools/dvot_template.html](tools/dvot_template.html).
2. Add your self-contained tool under `tools/dvot_<name>.html` (lowercase).
3. Regenerate `tools/manifest.json` & `tools/site-meta.json` and run verification:

```bash
node dev-server/dev-server.js --build-manifest
node tests/verify.js
```
