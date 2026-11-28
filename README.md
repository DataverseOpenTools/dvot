# Dataverse Open Tools (`dvot`)

Zero-trust, single-file HTML developer workbench and tool suite for **Microsoft Dataverse & Power Platform**.

- **Public Website & Tool Docs:** https://dataverseopentools.github.io/
- **Hosted Workbench:** https://dataverseopentools.github.io/dvot/

---

## Repository Contents

| Path | Purpose |
| :--- | :--- |
| `dvot_host.html` | Unified tabbed host workbench (`DV` SDK, shared CSS theme tokens, Security Gateway, Central Network Console). |
| `tools/` | Self-contained `dvot_*.html` tools, `dvot_template.html` starter, `manifest.json`, and `site-meta.json`. |
| `dev-server/` | Local dev servers & Dataverse OAuth auth proxies (PowerShell, C# .NET 8+, Node.js) with origin & read-only trust controls. |
| `tests/verify.js` | Automated syntax, manifest, CSS variable, `DV.*` SDK, handshake, and host parity checks. |
| `DV-Open-Tools-Developer-Guide.md` | Full specification & SDK reference for building new tools. |

---

## Quick Start (Local Development)

Run any of the three local proxy servers from the repo root:

```powershell
# Windows PowerShell (zero installs)
.\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com

# C# (.NET 8+)
dotnet run --project dev-server -- --env https://yourorg.crm.dynamics.com

# Node.js 18+
node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
```

Then open **http://127.0.0.1:8787/** (serves `dvot_host.html` and discovers all `tools/dvot_*.html` files live from disk).

---

## Contributing a Tool

1. Read [DV-Open-Tools-Developer-Guide.md](DV-Open-Tools-Developer-Guide.md) and start from [tools/dvot_template.html](tools/dvot_template.html).
2. Add your self-contained tool under `tools/dvot_<name>.html` (lowercase).
3. Regenerate `tools/manifest.json` and `tools/site-meta.json` and run verification:

```bash
node dev-server/dev-server.js --build-manifest
node tests/verify.js
```
