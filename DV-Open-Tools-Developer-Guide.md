# Dataverse Open Tools — Tool Developer Guide

> **Audience:** Human developers and coding agents building new tools for the Dataverse Open Tools host.  
> **Looking to set up and use the existing tools?** See [README.md](README.md) or the [Setup & Usage Guide](https://dataverseopentools.github.io/setup/).  
> **Host file:** `dvot_host.html` (Power Platform web resource)  
> **Host version:** `2025.11.1`

---

## Table of Contents

1. [What is a Tool?](#1-what-is-a-tool)
2. [Three-Step Quick Start](#2-three-step-quick-start)
3. [File Naming & Upload](#3-file-naming--upload)
4. [Manifest Reference](#4-manifest-reference)
5. [Tool Lifecycle](#5-tool-lifecycle)
6. [postMessage Protocol](#6-postmessage-protocol)
7. [Context Object Reference](#7-context-object-reference)
8. [Calling the Dataverse API & Security Gateway](#8-calling-the-dataverse-api--security-gateway)
9. [LocalStorage Contract](#9-localstorage-contract)
10. [Theme Support](#10-theme-support)
11. [Recommended Starter Template (`tools/dvot_template.html`)](#11-recommended-starter-template-toolsdvot_templatehtml)
12. [Rules — Do and Don't](#12-rules--do-and-dont)
13. [Pre-Upload Checklist](#13-pre-upload-checklist)
14. [Instructions for Coding Agents](#14-instructions-for-coding-agents)
15. [Host Shared UI/UX Kit & `window.DV` SDK (`v2025.11.1+`)](#15-host-shared-uiux-kit--windowdv-sdk-v2025111)
16. [Local Development Servers (`dev-server/`)](#16-local-development-servers-dev-server)

---

## 1. What is a Tool?

A **tool** is a single, self-contained `.html` file that:

- Is uploaded to Power Platform as a **web resource** (HTML type)
- Is automatically discovered and shown in the Dataverse Open Tools sidebar
- Runs inside an **iframe** managed by the host
- Receives environment context (URL, user info, API version) from the host via `postMessage`
- Makes **Dataverse API calls directly** using same-origin `fetch` — no authentication setup required

> [!IMPORTANT]
> A tool **never** hardcodes the environment URL. It always waits for `CONTEXT_INIT` from the host before making any API calls.

---

## 2. Three-Step Quick Start

```
1. Copy tools/dvot_template.html
2. Fill in the manifest block (name, id, icon, category)
3. Build your UI with <body class="dv-app"> + window.DV SDK (DV.fetch, DV.store, DV.notify)
```

Upload the file as a web resource named `dvot_{your-tool-name}.html` (or test it immediately from `tools/` with the local `dev-server`).  
The host discovers it automatically on the next sidebar refresh.

---

## 3. File Naming & Upload

### Naming Rule

```
dvot_{tool-name}.html
```

| Part | Rule | Example |
|---|---|---|
| Prefix | Must match the host's configured prefix (default: `dvot_`) | `dvot_` |
| Tool name | Lowercase letters, digits, hyphens, or short lowercase slug. No spaces. | `fetchxml-tester` |
| Extension | Always `.html` | `.html` |

**Valid names:** `dvot_fetchxml-tester.html`, `dvot_rowcounter.html`, `dvot_flowcalendar.html`  
**Invalid names:** `dvot_FetchXML.html` *(uppercase)*, `dvot_host.html` *(reserved)*, `dvot_template.html` *(reserved)*

### Uploading in Power Platform

1. Open **Power Apps** → **Solutions** → open your solution
2. **New** → **More** → **Web resource**
3. Set **Type** to `Webpage (HTML)`
4. **Name:** `dvot_{your-tool-name}.html` (include `.html`; if your solution publisher forces a prefix like `new_`, update **Tool Web Resource Prefix** in host **⚙️ Settings** to `new_dvot_`)
5. Upload the file → **Save** → **Publish**

> [!NOTE]
> The host refreshes its tool list from the Dataverse Web Resource API. After publishing, click the **↻** refresh button in the sidebar or wait for the 5-minute cache to expire.

---

## 4. Manifest Reference

Every tool must embed a JSON manifest block in its `<head>`. The host fetches the tool HTML and reads this block to build the sidebar — before the tool is even rendered.

```html
<script type="application/json" id="dvopentools-manifest">
{
  "id":             "fetchxml-tester",
  "name":           "FetchXML Tester",
  "version":        "1.2.0",
  "description":    "Build and test FetchXML queries with live results and column formatting.",
  "icon":           "🔍",
  "category":       "Query",
  "author":         "Ashish Vishwakarma",
  "minHostVersion": "2025.11.1"
}
</script>
```

### Field Reference

| Field | Type | Required | Rules & Notes |
|---|---|---|---|
| `id` | string | ✅ | Unique across all tools. Use kebab-case. Never change once published — this is how the host tracks open tabs and persisted state. |
| `name` | string | ✅ | Shown in sidebar and tab. Max ~24 chars before truncation. |
| `version` | string | ✅ | Semver: `MAJOR.MINOR.PATCH`. Increment on every commit that modifies a tool (see **Automatic Version Bumping** below). |
| `description` | string | ✅ | Shown as a tooltip on the sidebar item. 1–2 sentences. |
| `icon` | string | ✅ | A single emoji. Used in sidebar and tab. |
| `category` | string | ✅ | Sidebar grouping. Use one of the 9 standard category names below. |
| `author` | string | ⬜ | Your name. |
| `minHostVersion` | string | ⬜ | Minimum host version needed. Host shows a warning badge if it is older. Use `2025.11.1` for the current host. |

### Automatic Version Bumping

Enable the shared pre-commit hook once per clone so modified tools automatically bump their patch version (plus rebuild and stage `tools/manifest.json` and `tools/site-meta.json`):

```bash
git config core.hooksPath .githooks
```

For feature or breaking releases, bump manually beforehand (the hook leaves already-bumped versions alone):

```bash
node scripts/bump-tool-versions.js --minor   # or --major / --patch / --check
```

### Standard Category Values

| Category | For tools that… |
|---|---|
| `Configuration` | Inspect Apps, SiteMaps, Environment Variables, User Settings, Personal Views |
| `Data` | Count rows, inspect records, detect duplicates, import CSV/JSON, bulk updates, storage |
| `Diagnostics` | Audit history, plugin traces, timelines, automation maps, process cascades |
| `Extensibility` | Manage plugins, Custom APIs, Webhooks, Web Resources, Command Bar / Ribbon |
| `Flow` | Inspect Power Automate Cloud Flow calendars, schedules, CodeView, state diffs, connections |
| `Metadata` | Explore EntityDefinitions, OptionSets, ERDs, FormXML/ViewXML, localized labels |
| `Query` | Build and execute FetchXML, SQL (`?sql=`), and OData Web API queries |
| `Security` | Check record access, Security Role matrices, Field Security Profiles, BUs & Queues |
| `Solutions` | Inspect Solutions, missing dependencies, Solution Layers, delete blockers |

---

## 5. Tool Lifecycle

```mermaid
sequenceDiagram
    participant H as Host
    participant T as Tool iframe

    H->>T: Creates iframe (src = /WebResources/dvot_x.html)
    Note over T: Page loads, script runs
    T->>H: TOOL_READY
    Note over H: Clears 2-second fallback timer
    H->>T: CONTEXT_INIT  {environmentUrl, userId, userName, …}
    Note over T: onContextReady() — unlock UI, make API calls
    T->>H: NOTIFY  "Loaded 42 records"
    T->>H: SET_TITLE  "FetchXML — 42 rows"
    Note over H: User switches to another tab
    H->>T: TOOL_FOCUS
    Note over H: User toggles dark mode
    H->>T: THEME_CHANGE  {theme: "dark"}
    Note over H: User closes the tab
    Note over T: iframe is removed from DOM
```

> [!NOTE]
> If `TOOL_READY` is never received (e.g. the tool doesn't implement the protocol), the host waits **2 seconds** then sends `CONTEXT_INIT` anyway. Simple tools work fine without the handshake.

---

## 6. postMessage Protocol

All messages use this envelope structure:

```json
{
  "source":  "dvopentools-host",
  "type":    "MESSAGE_TYPE",
  "payload": { }
}
```

**Always verify the sender before processing:**
```javascript
window.addEventListener('message', e => {
  if (e.origin !== window.location.origin) return;      // reject foreign origins
  if (e.data?.source !== 'dvopentools-host') return;    // reject non-host messages
  // safe to process e.data.type and e.data.payload
});
```

---

### 6.1 Messages FROM the Host TO the Tool

#### `CONTEXT_INIT`
Sent once after `TOOL_READY` (or after the 2-second timeout). Contains everything the tool needs.

```json
{
  "source": "dvopentools-host",
  "type": "CONTEXT_INIT",
  "payload": {
    "environmentUrl": "https://orgname.crm.dynamics.com",
    "dataverseUrl":   "https://orgname.crm.dynamics.com",
    "apiVersion":     "9.2",
    "userId":         "00000000-0000-0000-0000-000000000000",
    "userName":       "Ashish Vishwakarma",
    "userEmail":      "ashish@contoso.com",
    "organizationId": "00000000-0000-0000-0000-000000000001",
    "environmentId":  "00000000-0000-0000-0000-000000000002",
    "hostVersion":    "2025.11.1",
    "theme":          "light",
    "runtimeMode":    "powerplatform",
    "sharedCss":      "...",
    "launchData":     null
  }
}
```

#### `TOOL_LAUNCH`
Sent after `CONTEXT_INIT` when another tool opens this tool via `DV.openTool(toolId, launchData)` or `OPEN_TOOL` with a payload. `payload` contains the `launchData` object.

#### `THEME_CHANGE`
Sent when the user toggles the theme in the host.

```json
{
  "source": "dvopentools-host",
  "type": "THEME_CHANGE",
  "payload": { "theme": "dark" }
}
```
`theme` is `"light"` or `"dark"`.

#### `TOOL_FOCUS`
Sent when the user switches to this tool's tab.  
Use it to re-focus an input, refresh time-sensitive data, resume an animation, etc.  
Payload is empty `{}`.

#### `API_RESPONSE`
Sent back to the tool when a requested `API_REQUEST` has been executed (or rejected) by the host Security Gateway.

```json
{
  "source": "dvopentools-host",
  "type": "API_RESPONSE",
  "payload": {
    "reqId":      "R_x7k92a",
    "ok":         true,
    "status":     200,
    "statusText": "OK",
    "headers":    { "odata-version": "4.0", "preference-applied": "..." },
    "data":       { "value": [...] },
    "error":      null
  }
}
```

---

### 6.2 Messages FROM the Tool TO the Host

Send all messages using:
```javascript
window.parent.postMessage(
  { source: 'dvopentools-tool', type: 'TYPE', payload: { } },
  window.location.origin    // ← always, never '*'
);
```

#### `TOOL_READY`
Signal that the tool has loaded and is ready to receive context.  
**Send this as early as possible** — ideally the first line in your script.

```json
{ "source": "dvopentools-tool", "type": "TOOL_READY", "payload": {} }
```

#### `TOOL_METADATA`
Re-send manifest data to the host. Required for file-loaded tools (the host can't pre-parse their manifest). Optional for WR tools.

```json
{
  "source": "dvopentools-tool",
  "type": "TOOL_METADATA",
  "payload": {
    "id":       "fetchxml-tester",
    "name":     "FetchXML Tester",
    "icon":     "🔍",
    "category": "Query"
  }
}
```

#### `NOTIFY`
Show a toast notification in the host UI.

```json
{
  "source": "dvopentools-tool",
  "type": "NOTIFY",
  "payload": {
    "message":  "Query returned 42 records",
    "level":    "success",
    "duration": 3500
  }
}
```

| Field | Type | Values | Default |
|---|---|---|---|
| `message` | string | Any text | — |
| `level` | string | `"info"` `"success"` `"warning"` `"error"` | `"info"` |
| `duration` | number | Milliseconds | `3500` |

#### `SET_TITLE`
Dynamically update this tool's tab title (e.g. to show a record count or current query name).

```json
{
  "source": "dvopentools-tool",
  "type": "SET_TITLE",
  "payload": { "title": "FetchXML Tester — 42 rows" }
}
```

#### `OPEN_TOOL`
Ask the host to open another tool by its manifest `id`. Useful for cross-tool deep-links.

```json
{
  "source": "dvopentools-tool",
  "type": "OPEN_TOOL",
  "payload": { "toolId": "row-counter" }
}
```

#### `API_REQUEST` (Security Gateway Execution)
Delegate a Dataverse API call to the host. In **Safe Mode** or **Zero Trust**, the host pauses and prompts the user for manual approval with a payload preview before executing the call.

```json
{
  "source": "dvopentools-tool",
  "type": "API_REQUEST",
  "payload": {
    "reqId":   "R_x7k92a",
    "method":  "POST",
    "path":    "/RetrieveTotalRecordCount",
    "headers": { "Prefer": "odata.include-annotations=\"*\"" },
    "body":    { "EntityNames": ["account", "contact"] }
  }
}
```

#### `API_LOG` (Direct Audit Log)
Report an API call to the host Central Network Console and Audit Log. Used when a tool performs fetch directly but wants full audit visibility in the host console.

```json
{
  "source": "dvopentools-tool",
  "type": "API_LOG",
  "payload": {
    "method":     "GET",
    "path":       "/accounts?$top=10",
    "status":     200,
    "statusText": "OK",
    "latency":    45,
    "headers":    { "x-ms-request-id": "..." }
  }
}
```

---

## 7. Context Object Reference

The `context` object (from `CONTEXT_INIT`) contains:

| Property | Type | Example | Notes |
|---|---|---|---|
| `environmentUrl` | string | `"https://orgname.crm.dynamics.com"` | Base URL for API calls (or local proxy URL in external mode). No trailing slash. |
| `dataverseUrl` | string | `"https://orgname.crm.dynamics.com"` | Actual target Dataverse org URL (even when running behind local `dev-server`). |
| `apiVersion` | string | `"9.2"` | Use this in every API URL — don't hardcode a version. |
| `userId` | string (GUID) | `"a1b2c3d4-…"` | Logged-in user's system user ID. |
| `userName` | string | `"Ashish Vishwakarma"` | Display name. May be empty if lookup failed. |
| `userEmail` | string | `"ashish@contoso.com"` | May be empty if lookup failed. |
| `organizationId` | string (GUID) | `"b1c2d3e4-…"` | Dataverse organization ID (`WhoAmI.OrganizationId`). |
| `environmentId` | string (GUID) | `"c1d2e3f4-…"` | Power Platform / BAP Environment ID (for Power Automate / Power Apps deep links). |
| `hostVersion` | string | `"2025.11.1"` | Host CalVer. Check against `minHostVersion` if needed. |
| `theme` | string | `"light"` or `"dark"` | Current theme at the time of `CONTEXT_INIT`. Listen for `THEME_CHANGE` for subsequent changes. |
| `runtimeMode` | string | `"powerplatform"` \| `"external_domain"` \| `"local_file"` | Detected runtime host mode. |
| `sharedCss` | string | `":root { ... }"` | Host's injected shared CSS token/component stylesheet. |
| `launchData` | any \| null | `{ table: "account" }` | Deep-link payload when opened via `DV.openTool(toolId, launchData)`. |

> [!IMPORTANT]
> Store this object immediately in `let context = null` and check it before every API call. Never hardcode `environmentUrl` or `apiVersion`.

---

## 8. Calling the Dataverse API & Security Gateway

### Enterprise Security Gateway & Approval Policies

To protect sensitive environments (Production, UAT, regulated orgs), the host provides an **API Security Gateway** with three configurable policies:

| Policy Mode | Behavior | Recommended Environment |
|---|---|---|
| 🟢 **Audit Only (Permissive)** | All API calls execute immediately. Every call is logged with endpoint, status, latency, and headers in the Central Network Console. | Dev / Sandbox |
| 🟡 **Safe Mode (Prompt on Mutations)** *(Default)* | Read queries (`GET`) execute automatically. Any mutating call (`POST`, `PATCH`, `DELETE`) pauses and prompts the user for manual approval with a payload preview. | UAT / Staging |
| 🔴 **Zero Trust (Strict)** | **Every single API call** (even `GET`) pauses and requires explicit manual approval before execution. | Production |

### Recommended: Use `window.DV` (`DV.fetch`, `DV.fetchAll`, `DV.fetchBatch`)

Inside the `v2025.11.1+` host, `window.DV` is injected automatically into every tool iframe before `CONTEXT_INIT`. It handles OData headers, base URL construction, Host Security Gateway approval prompts, Central Network Console logging, and `#tel-pill` status updates in one call:

```javascript
const data = await DV.fetch('/accounts?$select=name,createdon&$filter=statecode eq 0&$top=50');
const allRows = await DV.fetchAll('/contacts?$select=fullname&$top=500');
```

See [Section 15](#15-host-shared-uiux-kit--windowdv-sdk-v2025111) for the full `DV.*` API.

---

### Low-Level Headers & Manual `API_REQUEST` Pattern *(Optional / Legacy)*

If you build a standalone tool without `window.DV`, Dataverse Web API requests use these headers (browser auth cookies or local proxy handle auth automatically):

```javascript
const REQUIRED_HEADERS = {
  'OData-MaxVersion': '4.0',
  'OData-Version':    '4.0',
  'Accept':           'application/json',
  'Content-Type':     'application/json',
};
```

### Recommended Gateway-Aware `dvFetch` Helper

This helper automatically routes requests through the host's Security Gateway via `postMessage: API_REQUEST`, supporting audit logging and manual approval, with graceful fallback to direct `window.fetch` if running standalone:

```javascript
// Pending gateway requests map
const _pendingApiRequests = new Map();

function uid() {
  return 'R' + Math.random().toString(36).slice(2, 9);
}

// In your message event listener:
window.addEventListener('message', e => {
  if (e.origin !== HOST_ORIGIN) return;
  if (e.data?.source !== 'dvopentools-host') return;

  const { type, payload } = e.data;
  if (type === 'API_RESPONSE' && payload?.reqId) {
    const handler = _pendingApiRequests.get(payload.reqId);
    if (handler) {
      _pendingApiRequests.delete(payload.reqId);
      if (payload.ok) {
        handler.resolve(payload.data);
      } else {
        handler.reject(new Error(payload.error || `HTTP ${payload.status} ${payload.statusText}`));
      }
    }
  }
});

/**
 * Execute Dataverse API call through the Host Security Gateway
 */
async function dvFetch(path, opts = {}) {
  // If running inside host with gateway support
  if (window.parent && window.parent !== window) {
    const reqId = uid();
    return new Promise((resolve, reject) => {
      _pendingApiRequests.set(reqId, { resolve, reject });
      toHost('API_REQUEST', {
        reqId,
        method: opts.method || 'GET',
        path,
        headers: opts.headers || {},
        body: opts.body || null
      });

      // 90s safety timeout to give developer time to review & approve
      setTimeout(() => {
        if (_pendingApiRequests.has(reqId)) {
          _pendingApiRequests.delete(reqId);
          reject(new Error('Dataverse API request timed out waiting for gateway approval'));
        }
      }, 90000);
    });
  }

  // Standalone direct fetch fallback
  const url = `${context.environmentUrl}/api/data/v${context.apiVersion}${path}`;
  const res = await fetch(url, {
    ...opts,
    headers: {
      'OData-MaxVersion': '4.0',
      'OData-Version':    '4.0',
      'Accept':           'application/json',
      'Content-Type':     'application/json',
      ...opts.headers,
    },
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `${res.status} ${res.statusText}`);
  }
  return res.json();
}
```

### Common API Patterns

**GET — query records**
```javascript
const data = await DV.fetch(
  '/accounts?$select=name,createdon&$filter=statecode eq 0&$top=50&$orderby=createdon desc'
);
// data.value → array of records
```

**GET — single record**
```javascript
const record = await DV.fetch(`/accounts(${recordId})?$select=name,revenue`);
```

**GET — with annotations (formatted values, lookup labels)**
```javascript
// DV.fetch sends Prefer: odata.include-annotations="*" automatically; pass custom headers if needed
const data = await DV.fetch('/accounts?$select=name,statecode', {
  headers: { 'Prefer': 'odata.include-annotations="*"' }
});
// record['statecode@OData.Community.Display.V1.FormattedValue'] → "Active"
```

**GET — count**
```javascript
const result = await DV.fetch('/accounts/$count');
// result → number
```

**POST — create record**
```javascript
const created = await DV.fetch('/accounts', {
  method: 'POST',
  body: JSON.stringify({ name: 'Contoso Ltd' }),
});
```

**PATCH — update record**
```javascript
await DV.fetch(`/accounts(${recordId})`, {
  method: 'PATCH',
  body: JSON.stringify({ name: 'Updated Name' }),
});
```

**DELETE — delete record**
```javascript
await DV.fetch(`/accounts(${recordId})`, { method: 'DELETE' });
```

**Bulk PATCH / DELETE - one approval for the whole run**
```javascript
const paths = ids.map(id => `/accounts(${id})`);
const body = JSON.stringify({ name: 'Updated Name' });
const approval = await DV.approveBatch({ method: 'PATCH', paths, body }); // host dialog, user types "UPDATE 12 accounts"
if (!approval) return; // cancelled
try {
  for (const p of paths) await DV.fetch(p, { method: 'PATCH', body, headers: { 'If-Match': '*' } });
} finally {
  approval.release();
}
```
Only the listed records, method and payload are covered. In Zero Trust mode each call still prompts. Errors from `DV.fetch` carry `status` and `retryAfterMs`, so tools can retry on `429`.

**POST — FetchXML query**
```javascript
const result = await DV.fetch('/accounts/Microsoft.Dynamics.CRM.FetchXMLToQueryExpression', {
  method: 'POST',
  body: JSON.stringify({ FetchXml: '<fetch>…</fetch>' }),
});
```

**GET — WhoAmI**
```javascript
const me = await DV.fetch('/WhoAmI');
// me.UserId, me.BusinessUnitId, me.OrganizationId
```

> [!TIP]
> Always `await` inside a `try / catch` and call `DV.notify(err.message, 'error')` in the catch block so the user sees a toast instead of a silent failure.

---

## 9. LocalStorage Contract

> [!IMPORTANT]
> `localStorage` can be **blocked** in secure Power Platform environments, InPrivate/incognito browsing, or under strict enterprise browser policies. **Never call `localStorage` directly.** Always use the tiered `toolStore` / `_store` helper from the template, which falls back automatically.

### Why localStorage can be unavailable

| Scenario | Behaviour |
|---|---|
| InPrivate / Incognito browsing | `localStorage.setItem` throws `SecurityError` |
| Power Platform iframe with strict CSP | `localStorage` access throws or is silently ignored |
| Enterprise browser policy (e.g. `DefaultCookiesSetting`) | `localStorage` and `sessionStorage` both blocked |
| Normal browser session | `localStorage` works as expected |

### Recommended: Use `DV.store('{your-id}')`

```javascript
const store = DV.store('{your-id}');
store.set('lastTable', 'account');
const lastTable = store.get('lastTable', 'account');
store.del('lastTable');
```

`DV.store()` automatically namespaces keys under `dvopentools::tool::{your-id}::` and falls back through `localStorage → sessionStorage → memory` cleanly.

### Standalone Tiered Storage Fallback *(if running outside the host)*

If a tool must run standalone without `window.DV`, copy this block so storage falls back cleanly:

```javascript
const TOOL_STORE = 'dvopentools::tool::{your-id}::';   // ← set to your manifest id

const _store = (() => {
  function canUse(s) {
    try { const k = '__dvot__'; s.setItem(k,'1'); s.removeItem(k); return true; }
    catch { return false; }
  }
  const _ls  = typeof localStorage  !== 'undefined' && canUse(localStorage)  ? localStorage  : null;
  const _ss  = typeof sessionStorage !== 'undefined' && canUse(sessionStorage) ? sessionStorage : null;
  const _mem = Object.create(null);
  const _b   = _ls || _ss;
  return {
    /** 'localStorage' | 'sessionStorage' | 'memory' */
    type: _ls ? 'localStorage' : _ss ? 'sessionStorage' : 'memory',
    get(k)   { if (_b) try { return JSON.parse(_b.getItem(k)); } catch {} return _mem[k] ?? null; },
    set(k,v) { if (_b) try { _b.setItem(k, JSON.stringify(v)); return; } catch {} _mem[k] = v; },
    del(k)   { if (_b) try { _b.removeItem(k); } catch {} delete _mem[k]; },
  };
})();

function toolStore(key, value) {
  const k = TOOL_STORE + key;
  if (value === undefined) return _store.get(k);
  _store.set(k, value);
}
function toolStoreDel(key) { _store.del(TOOL_STORE + key); }
```

### Fallback behaviour by tier

| Tier | Data survives tab refresh? | Data survives browser close? | Available when? |
|---|---|---|---|
| `localStorage` ✅ preferred | Yes | Yes | Normal sessions |
| `sessionStorage` ⚠️ fallback | Yes | No | InPrivate / some policies |
| `memory` 🔴 last resort | No | No | All other cases |

### Key namespacing rules

Always prefix your keys. Never access host-owned keys.

```
dvopentools::tool::{your-id}::         ← your prefix (OK to read/write)
dvopentools::settings                  ← host-owned (never touch)
dvopentools::tabs                      ← host-owned (never touch)
dvopentools::activeTab                 ← host-owned (never touch)
dvopentools::cache::*                  ← host-owned (never touch)
```

### Usage examples

```javascript
toolStore('lastQuery', '<fetch>…</fetch>');   // write any JSON-serialisable value
const q = toolStore('lastQuery');              // read  (returns null if not found)
toolStoreDel('lastQuery');                     // delete
```

> [!NOTE]
> The host exposes `ls.type` in the status bar (`💾 Persistent`, `💾 Session`, `⚠️ No Storage`). If you see **No Storage**, the tool will work but nothing will be remembered between page loads.

---

## 10. Theme Support

The host broadcasts the current theme on `CONTEXT_INIT` (`context.theme`) and again on `THEME_CHANGE` whenever the user toggles it.

### Minimal theme implementation

```javascript
function applyTheme(theme) {
  document.body.classList.toggle('dark', theme === 'dark');
}

// In CONTEXT_INIT handler:
applyTheme(context.theme);

// In THEME_CHANGE handler:
applyTheme(payload.theme);
```

### CSS approach using a class on `<body>`

```css
body          { background: #fff;     color: #1a1a1a; }
body.dark     { background: #1e1e1e; color: #d4d4d4; }

.card         { background: #f4f4f4; border: 1px solid #ddd; }
body.dark .card { background: #2d2d2d; border-color: #444; }
```

### CSS variables approach (more scalable)

```css
:root {
  --bg:   #ffffff;
  --text: #1a1a1a;
  --card: #f4f4f4;
  --border: #dddddd;
}
.dark {
  --bg:   #1e1e1e;
  --text: #d4d4d4;
  --card: #2d2d2d;
  --border: #444444;
}
body { background: var(--bg); color: var(--text); }
```

Then toggle `.dark` on `<html>` or `<body>`:
```javascript
document.documentElement.classList.toggle('dark', theme === 'dark');
```

> [!NOTE]
> Theme support is **optional** but strongly recommended — the host's dark mode will look inconsistent if the tool iframe stays white.

---

## 11. Recommended Starter Template (`tools/dvot_template.html`)

For `v2025.11.1+`, new tools should use the lightweight starter in [`tools/dvot_template.html`](tools/dvot_template.html), which opts into the host's injected shared design system (`<body class="dv-app">`) and `window.DV` SDK (Section 15) — keeping tools tiny and consistent with light/dark themes and `tests/verify.js` checks:

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>My Tool</title>

  <script type="application/json" id="dvopentools-manifest">
  {
    "id":             "my-tool",
    "name":           "My Tool",
    "version":        "1.0.0",
    "description":    "One or two sentences describing what this tool does.",
    "icon":           "🛠️",
    "category":       "Configuration",
    "author":         "Your Name",
    "minHostVersion": "2025.11.1"
  }
  </script>
</head>
<body class="dv-app">

  <div class="dv-toolbar">
    <strong>🛠️ My Tool</strong>
    <div class="dv-spacer"></div>
    <button class="dv-btn dv-btn-primary" id="run-btn" disabled>Waiting for host…</button>
  </div>

  <div class="dv-scroll dv-pad">
    <pre class="dv-code" id="output">Output will appear here.</pre>
  </div>

  <footer class="dv-footer">
    <span class="dv-pill" id="tel-pill">Ready</span>
    <span id="tel-msg">Click status pill after query to inspect HTTP headers</span>
  </footer>

  <script>
    'use strict';

    const HOST_ORIGIN = window.location.origin;
    let context = null;
    let store = null;

    function toHost(type, payload = {}) {
      window.parent?.postMessage({ source: 'dvopentools-tool', type, payload }, HOST_ORIGIN);
    }

    toHost('TOOL_READY');

    window.addEventListener('message', e => {
      if (e.origin !== HOST_ORIGIN || e.data?.source !== 'dvopentools-host') return;
      const { type, payload } = e.data;
      if (type === 'CONTEXT_INIT') {
        context = payload;
        store = window.DV?.store('my-tool');
        document.getElementById('run-btn').textContent = 'Run Query';
        document.getElementById('run-btn').disabled = false;
      }
      if (type === 'TOOL_LAUNCH' && payload) {
        // Handle deep-link launch payload when opened via DV.openTool('my-tool', payload)
      }
    });

    document.getElementById('run-btn').addEventListener('click', async () => {
      if (!context || !window.DV) return;
      const btn = document.getElementById('run-btn');
      const out = document.getElementById('output');
      btn.disabled = true; btn.textContent = 'Loading…';

      try {
        // Host Security Gateway intercepts all fetch() calls transparently under Safe Mode / Zero Trust
        const data = await DV.fetch('/accounts?$select=name,createdon&$top=10');
        out.textContent = JSON.stringify(data.value, null, 2);
        DV.notify(`Loaded ${data.value?.length ?? 0} records`, 'success');
        DV.setTitle(`My Tool (${data.value?.length ?? 0})`);
        store?.set('lastRun', new Date().toISOString());
      } catch (err) {
        out.textContent = `Error: ${err.message}`;
        DV.notify(err.message, 'error');
      } finally {
        btn.disabled = false; btn.textContent = 'Run Query';
      }
    });
  </script>
</body>
</html>
```

---

## 12. Rules — Do and Don't

### ✅ Always Do

| Rule | Why |
|---|---|
| Send `TOOL_READY` as the **first line** of your script | Keeps startup fast; minimises the chance the host timeout fires first |
| Check `if (!context) return` before any API call | Context may not have arrived yet if the tool button is clicked immediately |
| Use `DV.fetch(...)` (or `context.environmentUrl` + `context.apiVersion`) | Same file works in dev, UAT, prod, and local proxy without editing |
| Use `DV.store('{id}')` (never raw `localStorage`) | Automatically handles tiered fallback and namespaces under `dvopentools::tool::{id}::` |
| Catch all `DV.fetch` errors and call `DV.notify(err.message, 'error')` | Silent failures are confusing for users |
| Call `DV.setTitle(...)` after a significant data load | Gives the tab a meaningful label |
| Self-contain everything (inline all CSS and JS) | No external CDN dependency; works fully offline in the Power Platform iframe sandbox |

### ⛔ Never Do

| Rule | Why |
|---|---|
| Hardcode `https://orgname.crm.dynamics.com` | The file must be environment-agnostic |
| Use `*` as the `postMessage` target origin | Security — always use `window.location.origin` |
| Read or write `dvopentools::settings`, `dvopentools::tabs`, or other host keys | Those are host-owned; writing to them breaks the host |
| Load external scripts or stylesheets (CDN, `unpkg`, etc.) | Power Platform CSP may block external origins; keep tools self-contained |
| Use `alert()`, `confirm()`, or `prompt()` | They block the host iframe; use inline UI or `notify()` instead |
| Use `window.top` or `window.location` for navigation | Breaks the iframe model and may throw security errors |
| Use `eval()` or `innerHTML` with unsanitized user data | XSS risk; use `textContent` or `innerText` for user-supplied strings |
| Make bulk write/delete operations without explicit user confirmation | Could cause irreversible data loss |

---

## 13. Pre-Upload Checklist

Run through this before publishing your tool as a web resource or opening a PR:

```
MANIFEST
  [ ] id is unique, kebab-case
  [ ] name is short and clear (fits in a ~180px tab)
  [ ] icon is a single emoji
  [ ] category matches one of the 9 standard categories
  [ ] minHostVersion is set to 2025.11.1

PROTOCOL & SDK
  [ ] window.parent?.postMessage({ source: 'dvopentools-tool', type: 'TOOL_READY', payload: {} }, HOST_ORIGIN) is sent early
  [ ] message listener checks e.origin === HOST_ORIGIN and e.data?.source === 'dvopentools-host'
  [ ] Interactive controls start disabled and unlock on CONTEXT_INIT
  [ ] Uses window.DV SDK (DV.fetch, DV.store, DV.notify, DV.esc) and <body class="dv-app"> shared CSS tokens
  [ ] Does NOT call top-level sync DV.onReady() before TOOL_READY / CONTEXT_INIT

GENERAL
  [ ] All CSS custom properties used in var(--...) are defined in host SHARED_TOOL_CSS or locally
  [ ] No external stylesheets or scripts
  [ ] No alert() / confirm() / prompt()
  [ ] No innerHTML with unsanitized user input (escape with DV.esc)
  [ ] File named dvot_{name}.html (lowercase)
  [ ] Passes: node dev-server/dev-server.js --build-manifest && node tests/verify.js
```

---

## 14. Instructions for Coding Agents

> This section is specifically for AI coding assistants generating tool files. Follow these rules precisely so generated tools pass `node tests/verify.js`.

### Input you will receive

The user will describe a tool they want. Extract:
- **What it does** → manifest `description`
- **Which entities/APIs it touches** → determines the query pattern
- **What UI they want** → form fields, results table, etc.
- **What to call it** → manifest `name`, `id` (kebab-case), and filename

### Output you must produce

A **single self-contained `.html` file** under `tools/` named `dvot_{slug}.html` (lowercase).

### Non-negotiable structural rules

1. `<script type="application/json" id="dvopentools-manifest">` block must be in `<head>` with `id`, `name`, `version`, `description`, `icon`, `category`, and `minHostVersion: "2025.11.1"`.
2. Use `<body class="dv-app">` and shared `.dv-*` CSS classes / CSS tokens injected by `#dvopentools-shared-css`. Never reference undefined `var(--...)` variables (`tests/verify.js` validates every CSS var!).
3. Post `TOOL_READY` via `window.parent?.postMessage({ source: 'dvopentools-tool', type: 'TOOL_READY', payload: {} }, HOST_ORIGIN)` at script start, then listen for `CONTEXT_INIT` (`e.origin === HOST_ORIGIN && e.data?.source === 'dvopentools-host'`). Never call top-level synchronous `DV.onReady(...)`.
4. All interactive elements (`<button>`, `<input>`, `<select>`) should start **`disabled`** and enable inside the `CONTEXT_INIT` handler.
5. Use `DV.fetch(...)` / `DV.fetchAll(...)` / `DV.fetchBatch(...)` (never hardcode org URLs or API versions) wrapped in `try/catch` with `DV.notify(err.message, 'error')`. Only call documented `DV.*` methods (`tests/verify.js` validates every `DV.*` call!).
6. **Never call `localStorage` directly.** Use `DV.store(id)` (`.get`, `.set`, `.del`).
7. No external `<script src>` or `<link rel="stylesheet">` tags.
8. No `alert()`, `confirm()`, `prompt()`.
9. Escape dynamic HTML output with `DV.esc(...)` and use `DV.exportCsv(...)` for CSV downloads.
10. After adding or updating a tool, regenerate `tools/manifest.json` & `tools/site-meta.json` (`node dev-server/dev-server.js --build-manifest`) and run `node tests/verify.js`.

### Minimal valid skeleton (reference)

See [`tools/dvot_template.html`](tools/dvot_template.html) — keep new tools aligned with that `<body class="dv-app">` + `window.DV` skeleton.

---

## 15. Host Shared UI/UX Kit & `window.DV` SDK (`v2025.11.1+`)

To keep tools ultra-lightweight without duplicating CSS resets, dark-mode tokens, table/card styling, or Dataverse fetch/CSV boilerplate, `dvot_host.html` automatically injects:

1. **`#dvopentools-shared-css`** into `<head>` (prepended so tool-specific CSS overrides cleanly).
2. **`window.DV`** into the iframe before `CONTEXT_INIT`.

### Opting In (`<body class="dv-app">`)

Add `class="dv-app"` on `<body>` to activate the host's full design system:

- **Layout:** `.dv-toolbar`, `.dv-topbar` / `.dv-row` / `.dv-brand`, `.dv-strip`, `.dv-split` (`.dv-pane-left`, `.dv-pane-right`), `.dv-scroll`, `.dv-pad`, `.dv-spacer`, `.dv-footer`
- **Controls:** `.dv-btn`, `.dv-btn-primary`, `.dv-btn-sm`, `.dv-btn-icon`, `.dv-btn-danger`, `.dv-seg-group` / `.dv-seg-btn.active`, `.dv-tabs` / `.dv-tab-btn.active`, `.dv-filter-group` / `.dv-chip` (`.muted`), `.dv-field`, `.dv-input`, `.dv-select`, `.dv-textarea`, `.dv-code-editor`
- **Data Display:** `.dv-card` (`.dv-card-hdr`, `.dv-card-body`), `.dv-table`, `.dv-list-item`, `.dv-badge` (`.dv-b-ok`, `.dv-b-warn`, `.dv-b-err`, `.dv-b-info`, `.dv-b-muted`), `.dv-badge-pill`, `.dv-spin`, `.dv-kv-grid` / `.dv-kv-card`, `.dv-detail-grid` (`.dv-detail-lbl`, `.dv-detail-val`), `.dv-code` (`.err`), `.dv-empty`, `.dv-err-banner`, `.dv-pill`
- **Modals & Telemetry Inspector:** `.dv-overlay` / `.dv-modal-backdrop` (`.open`), `.dv-modal`, `.dv-modal-card`, `.dv-modal-head` / `.dv-modal-hdr`, `.dv-modal-body`, `.dv-modal-foot`, `.dv-inspector` (`.open`, `.dv-inspector-hdr`, `.dv-inspector-body`, `.dv-inspector-col`, `.dv-inspector-col-title`), `.dv-headers-table` (`td.hk`, `tr.hi`)

### `window.DV` Runtime API

| Method / Property | Purpose |
|---|---|
| `DV.version` | Host version string (`"2025.11.1"`). |
| `DV.getContext()` | Returns the active host context object (`environmentUrl`, `dataverseUrl`, `apiVersion`, `userId`, `environmentId`, etc.). |
| `DV.onReady(cb)` | Registers a callback invoked once `CONTEXT_INIT` has completed (call only inside event/init handlers or use the `CONTEXT_INIT` listener). |
| `DV.fetch(path, opts, telOpts)` | Web API call (transparently enforced by Host Security Gateway Safe Mode / Zero Trust), updates `#tel-pill` / `#tel-msg`, and binds `#tel-pill` click to `DV.showHeaders()`. |
| `DV.fetchAll(path, opts, maxPages)` | Follows `@odata.nextLink` pagination automatically (up to `maxPages`, default 20) and returns a flat record array. |
| `DV.fetchBatch(relPath, callerHeaders)` | Executes a GET request wrapped in OData `/$batch` (ideal for long FetchXML queries or impersonated `MSCRMCallerID` calls). |
| `DV.getEntityMap(ttlMs)` | Returns cached `Map` of lowercase `logicalName` → `{ logicalName, entitySetName, displayName, primaryId, primaryName }`. |
| `DV.resolveEntitySet(logicalName)` | Resolves an EntitySet name (e.g. `account` → `accounts`) via `getEntityMap` / `EntityDefinitions`. |
| `DV.formatXml(xmlStr)` | Pretty-prints and validates XML strings. |
| `DV.showHeaders(url?, headers?)` | Opens the host's built-in HTTP Response Headers inspector modal for the current tab's last request. |
| `DV.store(toolId)` | Tiered storage (`localStorage` → `sessionStorage` → memory) with `.type`, `.get(k, d)`, `.set(k, v)`, `.del(k)`. |
| `DV.openTool(toolId, data, opts)` | Opens/focuses another tool and delivers `data` via `CONTEXT_INIT.launchData` and `TOOL_LAUNCH`. |
| `DV.csvSafe(value)` | Neutralizes spreadsheet formula injection and CSV-escapes a single cell value. |
| `DV.exportCsv(file, cols, rows)` | Exports UTF-8 BOM CSV with formula-injection protection. |
| `DV.exportJson(file, data)` | Downloads formatted JSON. |
| `DV.copyText(text, msg)` | Copies to clipboard and displays a host toast. |
| `DV.notify(msg, level, ms)` | Shows a host toast notification. |
| `DV.setTitle(title)` | Updates the active tab title. |
| `DV.esc(str)` | HTML-escapes strings safely. |
| `DV.ui.empty / error / badge` | Ready-to-render HTML fragments for empty states, error banners, and badges. |

*(See `tools/dvot_template.html` for the minimal `<body class="dv-app">` starter.)*

---

## 16. Local Development Servers (`dev-server/`)

To develop and test tools locally (or run `dvot_host.html` directly from `file://` or an external domain) against a live Dataverse environment **without** putting Environment URLs or Bearer tokens into the browser, run any of the three equivalent local proxies in [`dev-server/`](dev-server/README.md):

```powershell
# PowerShell (Windows zero-install)
.\dev-server\dev-server.ps1 -Env https://yourorg.crm.dynamics.com

# C# / .NET 8+
dotnet run --project dev-server -- --env https://yourorg.crm.dynamics.com

# Node.js
node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
```

Then either:
- **Recommended:** Open **http://127.0.0.1:8787/dvot_host.html** directly (same-origin, zero CORS, zero Mixed Content — Proxy URL auto-defaults to `http://127.0.0.1:8787`), **OR**
- **External / `file://` Host Mode:** Open `dvot_host.html` directly from disk (`file:///.../dvot_host.html`) or an external static domain. The host automatically detects that it is running outside Power Platform (`*.dynamics.com`) and asks **only for your local Proxy URL** (e.g. `http://127.0.0.1:8787`).

How it works:
- Serves `dvot_host.html` at `/` and `/dvot_host.html` (or `index.html` if present) plus all `tools/dvot_*.html` files straight from disk (`/WebResources/*`) with no upload step and no browser caching.
- Static hosts like GitHub Pages use `tools/manifest.json` so `dvot_host.html` discovers tools inside `./tools/` even before connecting a local proxy (regenerate after adding a new tool with `node dev-server/dev-server.js --build-manifest`, `dotnet run --project dev-server -- --build-manifest`, or `.\dev-server\dev-server.ps1 -BuildManifest`).
- **Multi-tool Web Resource Bundles**: Keeps `dvot_host.html` independent while packing any subset or all tools into a single `dvot_bundle_*.html` file via the Bundle Builder on the public website (`https://dataverseopentools.github.io/`) or `--build-bundle` (`node dev-server/dev-server.js --build-bundle`, gzip-compressed by default at `bundleVersion: 2` — pass `--uncompressed` for raw `bundleVersion: 1` JSON). `dvot_host.html` unpacks `#dvopentools-bundle` automatically (including native `DecompressionStream('gzip')` decoding) from both Dataverse Web Resources and local file/drag-drop import (`Load Tool from File`).
- Merges un-uploaded local tools into `/api/data/*/webresourceset` discovery automatically.
- Acquires and caches OAuth Bearer tokens **strictly server-side** in priority order: Bearer `--token` (or JSON `"token"` fallback) -> App Registration `clientSecret` (`--client-id` + `--client-secret`) -> Azure CLI (`az account get-access-token`) — Environment URL, secrets, and tokens never touch browser JS or storage.
- Enforces server-side trust & origin security (`--read-only` / `readOnly: true` blocks `POST`/`PATCH`/`PUT`/`DELETE` with HTTP `403`, `--policy` / `minSecurityPolicy` sets a minimum policy floor synced via `/_proxy/status` that locks `dvot_host.html` Settings, and `--allow-origin` / `allowedOrigins` restricts CORS/API access to trusted origins—pass `--allow-origin null` for `file://` hosts).
- Supports JSON environment profiles via `dev-server.config.json` (copy `dev-server/dev-server.config.example.json`) or `--config <path>`, allowing named profiles like `--env dev` / `--env prod`, a `defaultEnvironment`, optional `"token"` / `"clientId"` + `"clientSecret"` fallback when CLI flags are omitted (`--auth auto`), per-profile `readOnly`/`minSecurityPolicy`/`allowedOrigins`, and compact API request logging (`--log api|all|quiet`, `--verbose`, `--quiet`).
