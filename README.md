# Dataverse Open Tools (`dvot`)

Zero-trust, single-file HTML developer workbench and tool suite for **Microsoft Dataverse & Power Platform**.

- **Public Website & Bundle Builder:** https://dataverseopentools.github.io/
- **Setup & Usage Guide:** https://dataverseopentools.github.io/setup/
- **Tool User Guides:** https://dataverseopentools.github.io/guides/
- **Hosted Workbench:** https://dataverseopentools.github.io/dvot/dvot_host.html

---

## Which Setup Mode Should You Use?

| Mode | Best For | Requirements |
|---|---|---|
| **1. Inside Dynamics 365 (Web Resources)** | Teams & makers who want zero CLI / zero local server setup | Power Apps Maker access to upload & publish 2 HTML Web Resources |
| **2. Hosted Workbench + Local Proxy** | Switching across Dev / UAT / Prod without uploading to Dataverse | `pac` or `az` CLI login + any `dev-server` proxy |
| **3. Local Repo Clone** | Tool authors, offline preview, or browsers blocking `https://` → `127.0.0.1` | `git clone` + `pac`/`az` login + any `dev-server` proxy |

---

## Option 1: Deploy Inside Dynamics 365 / Power Platform (No Terminal)

1. **Download the Host & a Tool Bundle:**
   - Download [`dvot_host.html`](dvot_host.html) (or from the [website](https://dataverseopentools.github.io/#tools)).
   - Build a single bundle HTML file containing all (or selected) tools via the website **Bundle Builder**, or generate one locally:
     ```bash
     node dev-server/dev-server.js --build-bundle
     # Outputs dist/dvot_bundle_all.html (~339 KB gzip-compressed; pass --uncompressed for raw JSON)
     ```
2. **Upload as HTML Web Resources:**
   - In Power Apps (`make.powerapps.com`), open your unmanaged **Solution** → **+ New → More → Web resource** → **Type: Webpage (HTML)**.
   - Upload `dvot_host.html` and `dvot_bundle_all.html` (or individual `tools/dvot_*.html` files).
   - Include `.html` at the end of each Web Resource Name (e.g., `dvot_host.html` and `dvot_bundle_all.html`).
3. **Publish All Customizations.**
4. **Launch:** Open the `dvot_host.html` Web Resource URL (`https://<yourorg>.crm.dynamics.com/WebResources/<prefix>host.html`) or add it to a Model-Driven App SiteMap.

> **Important — Solution Publisher Prefix (e.g. `new_` or `contoso_`):**
> Power Apps automatically prepends your Solution Publisher's prefix when creating Web Resources (for example `new_dvot_host.html` and `new_dvot_bundle_all.html`).
> - If you use a Solution Publisher with prefix `dvot`, naming them `host.html` and `bundle_all.html` creates `dvot_host.html` and `dvot_bundle_all.html` with no extra setup.
> - If your publisher uses another prefix (e.g. `new_`), open the uploaded host Web Resource, click **⚙️ Settings** in the sidebar, change **Tool Web Resource Prefix** from `dvot_` to `new_dvot_`, and click **Save & Apply**.

---

## Option 2 & 3: Local Proxy Setup (Hosted UI or Cloned Repo)

Browsers block cross-origin requests from `github.io` or `file://` directly to `*.dynamics.com`, and Dataverse Open Tools never stores credentials or OAuth tokens in the browser. The local proxy acquires tokens via your CLI session and keeps them strictly in local process memory.

### Step 1: Sign in (built-in Entra OAuth, `az`, or `pac`)

* **Easiest (no extra CLIs required):** All three proxies include built-in **Microsoft Entra OAuth sign-in** (browser PKCE or `--auth device`, with in-memory token refresh). If you already ran `pac auth create`, the proxy auto-detects your org URL from `pac auth list` and prompts browser sign-in automatically whenever `pac auth token` issues an `api.powerplatform.com` token instead of a Dataverse org token.
* **Optional headless / CLI sign-in:**

```bash
# Option A: Azure CLI (silent non-interactive tokens per org)
az login

# Option B: Power Platform CLI (auto-detects active org URL for the proxy)
pac auth create --environment https://yourorg.crm.dynamics.com
```

### Step 2: Start a local proxy from the repo root

```powershell
# Windows PowerShell (zero installs)
.\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com

# C# (.NET 8+)
dotnet run --project dev-server -- --env https://yourorg.crm.dynamics.com

# Node.js 18+
node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
```

*(To preview tool layouts offline without a Dataverse org, pass `--local-only` or `-LocalOnly`.)*

### Step 3: Open the Workbench

- **Cloned repo:** Open **http://127.0.0.1:8787/dvot_host.html** (same-origin, zero CORS, live reload when editing `tools/`).
- **Standalone proxy downloaded without the repo:** Open **https://dataverseopentools.github.io/dvot/dvot_host.html**, keep `http://127.0.0.1:8787` in the **🔌 Local Proxy Server** dialog, and click **Test & Connect**.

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
