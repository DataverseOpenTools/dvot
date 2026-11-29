#!/usr/bin/env node
/**
 * Dataverse Open Tools — Local Development Server & Dataverse Auth Proxy
 *
 * Serves dvot_host.html and local dvot_*.html files on http://127.0.0.1:8787
 * and proxies /api/data/* requests server-side to Dataverse using a locally acquired
 * OAuth Bearer token (via `pac auth token`, `az account get-access-token`, or DV_TOKEN).
 *
 * No credentials or tokens are ever passed to or stored in the browser.
 *
 * Usage:
 *   node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
 *   node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com --port 8787 --auth pac
 *   node dev-server/dev-server.js --local-only
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT_DIR, 'tools');
const TOKEN_TTL_MS = 40 * 60 * 1000;
const DEFAULT_ENTRA_CLIENT_ID = '51f81489-12ee-4a9e-aaae-a2591f45987d';
const DEFAULT_ENTRA_TENANT = 'organizations';

/* ─── CLI Argument & JSON Config Parsing ──────────────────── */
function loadDevServerConfig(explicitPath = '') {
  const candidates = [];
  if (explicitPath) {
    candidates.push(path.isAbsolute(explicitPath) ? explicitPath : path.resolve(process.cwd(), explicitPath));
  } else {
    candidates.push(
      path.join(ROOT_DIR, 'dev-server.config.json'),
      path.join(__dirname, 'dev-server.config.json')
    );
  }
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      const raw = fs.readFileSync(p, 'utf8');
      return { path: p, data: JSON.parse(raw) };
    }
  }
  if (explicitPath) {
    throw new Error(`Config file not found: ${explicitPath}`);
  }
  return null;
}

function findNamedEnvironment(envsObj, rawName) {
  if (!envsObj || typeof envsObj !== 'object' || !rawName) return null;
  const target = String(rawName).trim().toLowerCase();
  for (const [key, val] of Object.entries(envsObj)) {
    if (key.toLowerCase() === target && val && typeof val === 'object') {
      return { name: key, profile: val };
    }
  }
  return null;
}

function normalizeSecurityPolicy(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'AUDIT' || s === 'SAFE' || s === 'STRICT') return s;
  return '';
}

function parseOriginsList(val) {
  if (!val) return [];
  const items = Array.isArray(val) ? val : String(val).split(',');
  return items.map(x => String(x || '').trim()).filter(Boolean);
}

function parseBoolEnv(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes') return true;
  if (s === '0' || s === 'false' || s === 'no') return false;
  return null;
}

function parseArgs(argv) {
  const cli = {
    configPath: (process.env.DV_CONFIG || '').trim(),
    rawEnv: '',
    port: null,
    auth: '',
    clientId: '',
    tenantId: '',
    logMode: '',
    localOnly: null,
    readOnly: null,
    policy: '',
    allowOrigins: [],
    buildManifest: false,
    buildBundle: false,
    bundleOut: '',
    uncompressed: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') cli.help = true;
    else if (arg === '--local-only') cli.localOnly = true;
    else if (arg === '--read-only') cli.readOnly = true;
    else if (arg === '--build-manifest') cli.buildManifest = true;
    else if (arg === '--build-bundle') {
      cli.buildBundle = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) cli.bundleOut = argv[++i];
    }
    else if (arg.startsWith('--build-bundle=')) { cli.buildBundle = true; cli.bundleOut = arg.slice(15); }
    else if (arg === '--uncompressed' || arg === '--no-compress') cli.uncompressed = true;
    else if (arg === '--config' && argv[i + 1]) cli.configPath = argv[++i];
    else if (arg.startsWith('--config=')) cli.configPath = arg.slice(9);
    else if (arg === '--env' && argv[i + 1]) cli.rawEnv = argv[++i];
    else if (arg.startsWith('--env=')) cli.rawEnv = arg.slice(6);
    else if (arg === '--port' && argv[i + 1]) cli.port = parseInt(argv[++i], 10) || null;
    else if (arg.startsWith('--port=')) cli.port = parseInt(arg.slice(7), 10) || null;
    else if (arg === '--auth' && argv[i + 1]) cli.auth = argv[++i].toLowerCase();
    else if (arg.startsWith('--auth=')) cli.auth = arg.slice(7).toLowerCase();
    else if (arg === '--client-id' && argv[i + 1]) cli.clientId = argv[++i].trim();
    else if (arg.startsWith('--client-id=')) cli.clientId = arg.slice(12).trim();
    else if ((arg === '--tenant' || arg === '--tenant-id') && argv[i + 1]) cli.tenantId = argv[++i].trim();
    else if (arg.startsWith('--tenant=')) cli.tenantId = arg.slice(9).trim();
    else if (arg.startsWith('--tenant-id=')) cli.tenantId = arg.slice(12).trim();
    else if (arg === '--policy' && argv[i + 1]) cli.policy = argv[++i].trim().toLowerCase();
    else if (arg.startsWith('--policy=')) cli.policy = arg.slice(9).trim().toLowerCase();
    else if (arg === '--allow-origin' && argv[i + 1]) cli.allowOrigins.push(...parseOriginsList(argv[++i]));
    else if (arg.startsWith('--allow-origin=')) cli.allowOrigins.push(...parseOriginsList(arg.slice(15)));
    else if (arg === '--verbose' || arg === '-v') cli.logMode = 'all';
    else if (arg === '--quiet' || arg === '-q') cli.logMode = 'quiet';
    else if (arg === '--log' && argv[i + 1]) cli.logMode = argv[++i].toLowerCase();
    else if (arg.startsWith('--log=')) cli.logMode = arg.slice(6).toLowerCase();
  }

  const loadedCfg = cli.help || cli.buildManifest || cli.buildBundle ? null : loadDevServerConfig(cli.configPath);
  const cfg = loadedCfg ? loadedCfg.data : {};

  const envVarUrl = (process.env.DV_ENV_URL || '').trim();
  const envVarPort = parseInt(process.env.PORT || '', 10) || null;
  const envVarAuth = (process.env.DV_AUTH_MODE || '').trim().toLowerCase();
  const envVarClientId = (process.env.DV_CLIENT_ID || '').trim();
  const envVarTenantId = (process.env.DV_TENANT_ID || '').trim();
  const envVarLog = (process.env.DV_LOG_MODE || '').trim().toLowerCase();
  const envVarReadOnly = parseBoolEnv(process.env.DV_READ_ONLY);
  const envVarPolicy = (process.env.DV_SECURITY_POLICY || '').trim().toLowerCase();
  const envVarOrigins = parseOriginsList(process.env.DV_ALLOW_ORIGINS);

  let activeEnvName = '';
  let profile = null;
  const requestedEnv = cli.rawEnv || envVarUrl;
  if (requestedEnv) {
    const named = findNamedEnvironment(cfg.environments, requestedEnv);
    if (named) {
      activeEnvName = named.name;
      profile = named.profile;
    }
  } else if (cfg.defaultEnvironment) {
    const named = findNamedEnvironment(cfg.environments, cfg.defaultEnvironment);
    if (named) {
      activeEnvName = named.name;
      profile = named.profile;
    }
  }

  const rawResolvedEnv = profile
    ? (profile.url || profile.envUrl || profile.env || '')
    : (requestedEnv || cfg.envUrl || cfg.env || '');

  const rawCfgToken = (profile?.token || profile?.bearerToken || cfg.token || cfg.bearerToken || '')
    .toString()
    .trim()
    .replace(/^Bearer\s+/i, '');

  const port = cli.port || envVarPort || (profile && parseInt(profile.port, 10)) || parseInt(cfg.port, 10) || 8787;
  const rawPolicy = cli.policy || envVarPolicy || (profile && (profile.minSecurityPolicy || profile.policy)) || (cfg.minSecurityPolicy || cfg.policy || '');
  const policyIsReadOnly = /^(read-?only)$/i.test(String(rawPolicy).trim());
  let readOnly = cli.readOnly !== null
    ? cli.readOnly
    : (envVarReadOnly !== null ? envVarReadOnly : Boolean(profile?.readOnly ?? cfg.readOnly ?? false));
  if (policyIsReadOnly) readOnly = true;

  let minSecurityPolicy = normalizeSecurityPolicy(rawPolicy);
  if (readOnly && (!minSecurityPolicy || minSecurityPolicy === 'AUDIT')) {
    minSecurityPolicy = 'SAFE';
  }

  const cfgOrigins = parseOriginsList(profile?.allowedOrigins ?? cfg.allowedOrigins);
  const defaultOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, 'https://dataverseopentools.github.io'];
  const allowedOrigins = cli.allowOrigins.length
    ? cli.allowOrigins
    : (envVarOrigins.length ? envVarOrigins : (cfgOrigins.length ? cfgOrigins : defaultOrigins));

  return {
    configFile: loadedCfg ? path.relative(ROOT_DIR, loadedCfg.path) : '',
    configFullPath: loadedCfg ? loadedCfg.path : '',
    activeEnvName,
    configToken: rawCfgToken,
    envUrl: rawResolvedEnv ? normalizeEnvUrl(rawResolvedEnv) : '',
    port,
    auth: cli.auth || envVarAuth || (profile && String(profile.auth || '').toLowerCase()) || String(cfg.auth || 'auto').toLowerCase(),
    clientId: cli.clientId || envVarClientId || String(profile?.clientId ?? cfg.clientId ?? '').trim() || DEFAULT_ENTRA_CLIENT_ID,
    tenantId: cli.tenantId || envVarTenantId || String(profile?.tenantId ?? cfg.tenantId ?? '').trim() || DEFAULT_ENTRA_TENANT,
    logMode: cli.logMode || envVarLog || (profile && String(profile.logMode || '').toLowerCase()) || String(cfg.logMode || 'api').toLowerCase(),
    localOnly: cli.localOnly !== null ? cli.localOnly : Boolean(profile?.localOnly ?? cfg.localOnly ?? false),
    readOnly,
    minSecurityPolicy,
    allowedOrigins,
    buildManifest: cli.buildManifest,
    buildBundle: cli.buildBundle,
    bundleOut: cli.bundleOut,
    uncompressed: cli.uncompressed,
    help: cli.help
  };
}

function normalizeEnvUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try { return new URL(s).origin; } catch { return s.replace(/\/+$/, ''); }
}

function resolveVsCodePacPath() {
  const candidates = [];
  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', 'microsoft-isvexptools.powerplatform-vscode', 'pac', 'tools', 'pac.exe'));
    candidates.push(path.join(process.env.APPDATA, 'Code - Insiders', 'User', 'globalStorage', 'microsoft-isvexptools.powerplatform-vscode', 'pac', 'tools', 'pac.exe'));
  } else {
    const home = process.env.HOME || '';
    if (home) {
      if (process.platform === 'darwin') {
        candidates.push(path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'microsoft-isvexptools.powerplatform-vscode', 'pac', 'tools', 'pac'));
      } else {
        candidates.push(path.join(home, '.config', 'Code', 'User', 'globalStorage', 'microsoft-isvexptools.powerplatform-vscode', 'pac', 'tools', 'pac'));
      }
      candidates.push(path.join(home, '.dotnet', 'tools', process.platform === 'win32' ? 'pac.exe' : 'pac'));
    }
  }
  return candidates.find(p => fs.existsSync(p)) || '';
}

function runCli(file, args, timeoutMs = 15000) {
  const execOpts = { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] };
  const formatErr = err => {
    const detail = String(err?.stderr || err?.stdout || '').trim();
    return detail ? `\`${file}\` failed: ${detail}` : (err?.message || String(err));
  };
  try {
    return execFileSync(file, args, execOpts);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EINVAL' || err.code === 'ENOENT')) {
      const cmdStr = [file, ...args.map(a => (/[\s"]/g.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : String(a)))].join(' ');
      try {
        return execFileSync('cmd.exe', ['/d', '/s', '/c', cmdStr], execOpts);
      } catch (winErr) {
        if (file === 'pac') {
          const vsPac = resolveVsCodePacPath();
          if (vsPac) {
            try { return execFileSync(vsPac, args, execOpts); } catch (e2) { throw new Error(formatErr(e2)); }
          }
        }
        throw new Error(formatErr(winErr));
      }
    }
    if (err.code === 'ENOENT' && file === 'pac') {
      const vsPac = resolveVsCodePacPath();
      if (vsPac) {
        try { return execFileSync(vsPac, args, execOpts); } catch (e2) { throw new Error(formatErr(e2)); }
      }
    }
    throw new Error(formatErr(err));
  }
}

function detectPacOrgUrl() {
  const urlRe = /https:\/\/[a-zA-Z0-9.-]+\.(?:dynamics\.com|dynamics\.cn|microsoftdynamics\.us|appsplatform\.us)/i;
  const stripAnsi = s => String(s || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  try {
    const listOut = stripAnsi(runCli('pac', ['auth', 'list'], 15000));
    for (const line of listOut.split(/\r?\n/)) {
      if (/^\s*\[\d+\]\s+\*/.test(line)) {
        const m = line.match(urlRe);
        if (m) return m[0].replace(/\/+$/, '');
      }
    }
  } catch {}
  try {
    const out = stripAnsi(runCli('pac', ['org', 'who'], 45000));
    const match = out.match(urlRe);
    return match ? match[0].replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

/* ─── Server-Side Token Acquisition, OAuth & JWT Validation ── */
function createAuthState() {
  return {
    cachedToken: null, // { value, refreshToken?, source, aud, fetchedAt, authority?, clientId?, tenantId? }
    pendingAuth: null, // scrubbed public metadata: { flow, status, authorizeUrl?, verificationUri?, userCode?, message?, error?, expiresAt? }
    authPromise: null,
    userOAuthActive: false,
    cleanupFn: null
  };
}

const defaultAuthState = createAuthState();

function isPkceAuthMode(mode) {
  return mode === 'oauth' || mode === 'login' || mode === 'interactive';
}

function isDeviceAuthMode(mode) {
  return mode === 'device' || mode === 'devicecode';
}

function cleanupPendingAuth(state = defaultAuthState) {
  if (!state) return;
  try { state.cleanupFn?.(); } catch {}
  state.cleanupFn = null;
}

function getEntraAuthority(envUrl, tenantId = DEFAULT_ENTRA_TENANT, overrideBase = '') {
  const tenant = encodeURIComponent(String(tenantId || DEFAULT_ENTRA_TENANT).trim() || DEFAULT_ENTRA_TENANT);
  if (overrideBase) return `${String(overrideBase).replace(/\/+$/, '')}/${tenant}`;
  let host = 'https://login.microsoftonline.com';
  try {
    const h = new URL(envUrl).hostname.toLowerCase();
    if (h.endsWith('.dynamics.cn')) host = 'https://login.chinacloudapi.cn';
    else if (h.endsWith('.microsoftdynamics.us') || h.endsWith('.appsplatform.us')) host = 'https://login.microsoftonline.us';
  } catch {}
  return `${host}/${tenant}`;
}

function openSystemBrowser(targetUrl) {
  if (process.env.DV_NO_BROWSER === '1') return false;
  try {
    let child;
    if (process.platform === 'darwin') {
      child = spawn('open', [targetUrl], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    } else {
      child = spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function formPostJson(targetUrl, formParams) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const body = Buffer.from(new URLSearchParams(formParams).toString(), 'utf8');
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'Content-Length': body.length
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode || 0, json, raw: text });
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('OAuth HTTP request timed out')));
    req.write(body);
    req.end();
  });
}

function escapeOAuthHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderOAuthCallbackHtml(ok, title, detail) {
  const accent = ok ? '#107c10' : '#d13438';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeOAuthHtml(title)}</title>
<style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#1e293b}
.card{border:1px solid #e2e8f0;border-top:4px solid ${accent};border-radius:10px;padding:24px;box-shadow:0 4px 16px rgba(0,0,0,.06)}
h1{font-size:19px;margin:0 0 10px}p{font-size:14px;line-height:1.55;color:#475569;margin:0}</style></head>
<body><div class="card"><h1>${escapeOAuthHtml(title)}</h1><p>${escapeOAuthHtml(detail)}</p></div></body></html>`;
}

function extractJwtFromOutput(out) {
  const clean = String(out || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const eyMatches = clean.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g);
  if (eyMatches && eyMatches.length) return eyMatches[eyMatches.length - 1];
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  return [...lines].reverse().find(l => !/\s/.test(l) && l.split('.').length === 3 && l.length > 40) || '';
}

function decodeJwtPayload(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return null;
  try {
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function normalizeAudTarget(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!s) return '';
  if (/^https?:\/\//.test(s)) {
    try { return new URL(s).origin.toLowerCase(); } catch { return s; }
  }
  return s;
}

function validateJwtForDataverse(token, envUrl, sourceLabel = 'token') {
  const claims = decodeJwtPayload(token);
  if (!claims || typeof claims !== 'object') return { ok: true, aud: '', claims: null };

  if (typeof claims.exp === 'number' && claims.exp * 1000 <= Date.now() + 15000) {
    return {
      ok: false,
      aud: String(claims.aud || ''),
      claims,
      reason: `Token from ${sourceLabel} expired at ${new Date(claims.exp * 1000).toISOString()}. Re-authenticate (\`--auth oauth\`, \`--auth az\`, or \`pac auth create --environment ${envUrl || 'https://yourorg.crm.dynamics.com'}\`).`
    };
  }

  const rawAuds = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter(Boolean).map(String);
  if (envUrl && rawAuds.length > 0) {
    const targetOrigin = normalizeAudTarget(envUrl);
    const matchesTarget = rawAuds.some(a => {
      const norm = normalizeAudTarget(a);
      return norm === targetOrigin || norm === '00000007-0000-0000-c000-000000000000';
    });
    if (!matchesTarget) {
      const isPowerPlatformApi = rawAuds.some(a => /powerplatform\.com|powerapps\.com|bap\.microsoft\.com|graph\.microsoft\.com/i.test(a));
      const fixHint = isPowerPlatformApi
        ? `Newer PAC CLI profiles (UNIVERSAL) return a Power Platform API token (${rawAuds.join(', ')}) from \`pac auth token\` instead of a Dataverse org token. Fix: sign in via built-in Entra OAuth (\`--auth oauth\` or \`--auth device\`), run \`az login\` with \`--auth az\`, or set a Dataverse token in \`dev-server.config.json\` / \`DV_TOKEN\`.`
        : `Switch your active PAC profile (\`pac auth list\` / \`pac auth select\` / \`pac auth create --environment ${envUrl}\`), use \`--auth oauth\`, or start with \`--auth az\`.`;
      return {
        ok: false,
        aud: rawAuds.join(', '),
        claims,
        reason: `Token from ${sourceLabel} has audience '${rawAuds.join(', ')}' which does not match target Dataverse URL '${envUrl}'. ${fixHint}`
      };
    }
  }
  return { ok: true, aud: rawAuds.join(', '), claims };
}

function reloadConfigTokenFromDisk(opts) {
  if (!opts.configFullPath || !fs.existsSync(opts.configFullPath)) return opts.configToken || '';
  try {
    const cfg = JSON.parse(fs.readFileSync(opts.configFullPath, 'utf8'));
    const prof = opts.activeEnvName ? findNamedEnvironment(cfg.environments, opts.activeEnvName)?.profile : null;
    return String(prof?.token || prof?.bearerToken || cfg.token || cfg.bearerToken || '')
      .trim()
      .replace(/^Bearer\s+/i, '');
  } catch {
    return opts.configToken || '';
  }
}

function cacheOAuthTokenResponse(opts, state, json, sourceLabel, authority, clientId, tenantId, userInitiated) {
  if (!json || !json.access_token) {
    const desc = json?.error_description || json?.error || 'OAuth token endpoint returned no access_token.';
    throw new Error(String(desc).split(/\r?\n/)[0]);
  }
  const chk = validateJwtForDataverse(json.access_token, opts.envUrl, sourceLabel);
  if (!chk.ok) throw new Error(chk.reason);
  const existingRefresh = state.cachedToken?.refreshToken || '';
  state.cachedToken = {
    value: json.access_token,
    refreshToken: json.refresh_token || existingRefresh,
    source: sourceLabel,
    aud: chk.aud,
    fetchedAt: Date.now(),
    authority,
    clientId,
    tenantId
  };
  if (userInitiated) state.userOAuthActive = true;
  state.pendingAuth = null;
  cleanupPendingAuth(state);
  return state.cachedToken;
}

async function refreshOAuthTokenAsync(opts, state = defaultAuthState) {
  const prev = state.cachedToken;
  if (!prev?.refreshToken || !opts.envUrl) return null;
  const clientId = prev.clientId || opts.clientId || DEFAULT_ENTRA_CLIENT_ID;
  const tenantId = prev.tenantId || opts.tenantId || DEFAULT_ENTRA_TENANT;
  const authority = prev.authority || getEntraAuthority(opts.envUrl, tenantId, opts.oauthAuthority);
  const scope = `${normalizeEnvUrl(opts.envUrl)}/.default offline_access`;
  const resp = await formPostJson(`${authority}/oauth2/v2.0/token`, {
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: prev.refreshToken,
    scope
  });
  if (!resp.json?.access_token) {
    state.cachedToken = null;
    const msg = resp.json?.error_description || resp.json?.error || `HTTP ${resp.status}`;
    throw new Error(`Entra OAuth refresh failed: ${String(msg).split(/\r?\n/)[0]}`);
  }
  return cacheOAuthTokenResponse(opts, state, resp.json, prev.source || 'Entra OAuth (refresh)', authority, clientId, tenantId, state.userOAuthActive);
}

function getPublicAuthStatus(opts, state = defaultAuthState) {
  const cached = state?.cachedToken;
  const hasValidToken = Boolean(cached && cached.value && (Date.now() - cached.fetchedAt < TOKEN_TTL_MS));
  const p = state?.pendingAuth;
  const pendingAuth = p ? {
    flow: p.flow,
    status: p.status,
    authorizeUrl: p.authorizeUrl || '',
    verificationUri: p.verificationUri || '',
    userCode: p.userCode || '',
    message: p.message || '',
    error: p.error || ''
  } : null;
  return {
    authMode: opts.auth || 'auto',
    oauthSupported: !opts.localOnly && Boolean(opts.envUrl),
    authenticated: hasValidToken,
    tokenSource: hasValidToken ? (cached.source || '') : '',
    pendingAuth
  };
}

function startPkceAuthFlow(opts, state = defaultAuthState, { openBrowser = true, userInitiated = false } = {}) {
  if (!opts.envUrl) throw new Error('Target Dataverse Environment URL is required for Entra OAuth sign-in.');
  if (state.authPromise && state.pendingAuth?.flow === 'pkce' && state.pendingAuth?.status === 'pending') {
    if (openBrowser && state.pendingAuth.authorizeUrl) openSystemBrowser(state.pendingAuth.authorizeUrl);
    return Promise.resolve({
      flow: 'pkce',
      authorizeUrl: state.pendingAuth.authorizeUrl,
      completionPromise: state.authPromise
    });
  }

  cleanupPendingAuth(state);

  const clientId = opts.clientId || DEFAULT_ENTRA_CLIENT_ID;
  const tenantId = opts.tenantId || DEFAULT_ENTRA_TENANT;
  const authority = getEntraAuthority(opts.envUrl, tenantId, opts.oauthAuthority);
  const scope = `${normalizeEnvUrl(opts.envUrl)}/.default offline_access`;
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const expectedState = crypto.randomBytes(16).toString('base64url');

  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let timeoutId = null;
    let cbServer = null;

    let resolveDone, rejectDone;
    const completionPromise = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
    completionPromise.catch(() => {});

    const teardown = () => {
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      if (cbServer) {
        try { cbServer.close(); } catch {}
        cbServer = null;
      }
      if (state.cleanupFn === teardown) state.cleanupFn = null;
    };

    cbServer = http.createServer(async (cbReq, cbRes) => {
      const reqUrl = new URL(cbReq.url || '/', 'http://localhost');
      if (reqUrl.pathname !== '/callback') {
        cbRes.writeHead(404, { 'Content-Type': 'text/plain', 'Connection': 'close' });
        cbRes.end('Not Found');
        return;
      }
      if (settled) {
        cbRes.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        cbRes.end(renderOAuthCallbackHtml(true, 'Sign-in already handled', 'You can close this browser tab and return to Dataverse Open Tools.'));
        return;
      }
      settled = true;

      const errCode = reqUrl.searchParams.get('error');
      const errDesc = reqUrl.searchParams.get('error_description') || errCode || '';
      const code = reqUrl.searchParams.get('code') || '';
      const returnedState = reqUrl.searchParams.get('state') || '';
      const a = Buffer.from(returnedState, 'utf8');
      const b = Buffer.from(expectedState, 'utf8');
      const stateOk = a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);

      if (errCode || !code || !stateOk) {
        const msg = errDesc || (!stateOk ? 'OAuth state validation failed.' : 'Missing authorization code.');
        cbRes.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        cbRes.end(renderOAuthCallbackHtml(false, 'Dataverse sign-in failed', msg));
        state.pendingAuth = { flow: 'pkce', status: 'error', authorizeUrl: state.pendingAuth?.authorizeUrl || '', error: msg };
        state.authPromise = null;
        teardown();
        rejectDone(new Error(msg));
        return;
      }

      try {
        const redirectUri = `http://localhost:${cbServer.address().port}/callback`;
        const tokResp = await formPostJson(`${authority}/oauth2/v2.0/token`, {
          client_id: clientId,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
          scope
        });
        const cached = cacheOAuthTokenResponse(opts, state, tokResp.json, 'Entra OAuth (browser)', authority, clientId, tenantId, userInitiated);
        cbRes.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        cbRes.end(renderOAuthCallbackHtml(true, 'Signed in to Dataverse Open Tools', 'Authentication succeeded. You can close this tab and return to the workbench.'));
        state.authPromise = null;
        teardown();
        console.log(`[dev-server] Entra OAuth browser sign-in succeeded (${cached.aud || opts.envUrl}, kept in Node memory only).`);
        resolveDone(cached);
      } catch (ex) {
        cbRes.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        cbRes.end(renderOAuthCallbackHtml(false, 'Dataverse sign-in failed', ex.message));
        state.pendingAuth = { flow: 'pkce', status: 'error', authorizeUrl: state.pendingAuth?.authorizeUrl || '', error: ex.message };
        state.authPromise = null;
        teardown();
        rejectDone(ex);
      }
    });

    cbServer.on('error', err => {
      teardown();
      if (!settled) {
        settled = true;
        state.authPromise = null;
        rejectStart(err);
        rejectDone(err);
      }
    });

    cbServer.listen(0, 'localhost', () => {
      const addr = cbServer.address();
      const redirectUri = `http://localhost:${addr.port}/callback`;
      const authParams = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope,
        state: expectedState,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        prompt: 'select_account'
      });
      const authorizeUrl = `${authority}/oauth2/v2.0/authorize?${authParams.toString()}`;
      state.cleanupFn = teardown;
      state.authPromise = completionPromise;
      state.pendingAuth = {
        flow: 'pkce',
        status: 'pending',
        authorizeUrl,
        message: 'Complete Microsoft Entra sign-in in your browser, then return here.',
        error: ''
      };

      timeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          const msg = 'Timed out waiting for browser sign-in callback (5 min).';
          state.pendingAuth = { flow: 'pkce', status: 'error', authorizeUrl, error: msg };
          state.authPromise = null;
          teardown();
          rejectDone(new Error(msg));
        }
      }, 5 * 60 * 1000);
      timeoutId.unref();

      const opened = openBrowser ? openSystemBrowser(authorizeUrl) : false;
      console.log(`\n[dev-server] Microsoft Entra Browser Sign-In (${opts.envUrl}):`);
      console.log(`  ${opened ? 'Opened browser tab. If needed, open' : 'Open'} URL: ${authorizeUrl}\n`);
      resolveStart({ flow: 'pkce', authorizeUrl, opened, completionPromise });
    });
  });
}

async function startDeviceCodeAuthFlow(opts, state = defaultAuthState, { userInitiated = false } = {}) {
  if (!opts.envUrl) throw new Error('Target Dataverse Environment URL is required for Entra Device Code sign-in.');
  if (state.authPromise && state.pendingAuth?.flow === 'device' && state.pendingAuth?.status === 'pending') {
    return {
      flow: 'device',
      verificationUri: state.pendingAuth.verificationUri,
      userCode: state.pendingAuth.userCode,
      message: state.pendingAuth.message,
      completionPromise: state.authPromise
    };
  }

  cleanupPendingAuth(state);

  const clientId = opts.clientId || DEFAULT_ENTRA_CLIENT_ID;
  const tenantId = opts.tenantId || DEFAULT_ENTRA_TENANT;
  const authority = getEntraAuthority(opts.envUrl, tenantId, opts.oauthAuthority);
  const scope = `${normalizeEnvUrl(opts.envUrl)}/.default offline_access`;

  const dcResp = await formPostJson(`${authority}/oauth2/v2.0/devicecode`, {
    client_id: clientId,
    scope
  });
  const dc = dcResp.json;
  if (!dc || !dc.device_code || !dc.user_code) {
    const msg = dc?.error_description || dc?.error || `HTTP ${dcResp.status}`;
    throw new Error(`Device code request failed: ${String(msg).split(/\r?\n/)[0]}`);
  }

  const verificationUri = dc.verification_uri || dc.verification_url || 'https://microsoft.com/devicelogin';
  const userCode = dc.user_code;
  const expiresMs = (Number(dc.expires_in) || 900) * 1000;
  let intervalMs = Math.max(1000, (Number(dc.interval) || 5) * 1000);
  const deadline = Date.now() + expiresMs;
  let stopped = false;
  let timer = null;

  let resolveDone, rejectDone;
  const completionPromise = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  completionPromise.catch(() => {});

  const teardown = () => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (state.cleanupFn === teardown) state.cleanupFn = null;
  };
  state.cleanupFn = teardown;
  state.authPromise = completionPromise;
  state.pendingAuth = {
    flow: 'device',
    status: 'pending',
    verificationUri,
    userCode,
    message: dc.message || `Open ${verificationUri} and enter code ${userCode}.`,
    error: ''
  };

  console.log(`\n[dev-server] Microsoft Entra Device Code Sign-In (${opts.envUrl}):`);
  console.log(`  1. Open: ${verificationUri}`);
  console.log(`  2. Enter code: ${userCode}\n`);

  const poll = async () => {
    if (stopped) return;
    if (Date.now() >= deadline) {
      const msg = 'Device code expired before sign-in completed.';
      state.pendingAuth = { flow: 'device', status: 'error', verificationUri, userCode, error: msg };
      state.authPromise = null;
      teardown();
      rejectDone(new Error(msg));
      return;
    }
    try {
      const tokResp = await formPostJson(`${authority}/oauth2/v2.0/token`, {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: dc.device_code
      });
      const body = tokResp.json || {};
      if (body.access_token) {
        const cached = cacheOAuthTokenResponse(opts, state, body, 'Entra OAuth (device code)', authority, clientId, tenantId, userInitiated);
        state.authPromise = null;
        teardown();
        console.log(`[dev-server] Entra Device Code sign-in succeeded (${cached.aud || opts.envUrl}, kept in Node memory only).`);
        resolveDone(cached);
        return;
      }
      if (body.error === 'authorization_pending') {
        timer = setTimeout(poll, intervalMs);
        timer.unref();
        return;
      }
      if (body.error === 'slow_down') {
        intervalMs += 5000;
        timer = setTimeout(poll, intervalMs);
        timer.unref();
        return;
      }
      const errMsg = body.error_description || body.error || `HTTP ${tokResp.status}`;
      state.pendingAuth = { flow: 'device', status: 'error', verificationUri, userCode, error: String(errMsg).split(/\r?\n/)[0] };
      state.authPromise = null;
      teardown();
      rejectDone(new Error(state.pendingAuth.error));
    } catch (ex) {
      timer = setTimeout(poll, intervalMs);
      timer.unref();
    }
  };

  timer = setTimeout(poll, intervalMs);
  timer.unref();

  return { flow: 'device', verificationUri, userCode, message: state.pendingAuth.message, completionPromise };
}

function shouldPreferDeviceCode(opts) {
  if (isDeviceAuthMode(opts.auth)) return true;
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return true;
  if (process.env.SSH_CONNECTION && process.platform !== 'darwin' && process.platform !== 'win32') return true;
  return false;
}

async function startInteractiveAuth(opts, state = defaultAuthState, { flow = '', openBrowser = true, userInitiated = false } = {}) {
  const chosen = flow || (shouldPreferDeviceCode(opts) ? 'device' : 'pkce');
  if (chosen === 'device') return startDeviceCodeAuthFlow(opts, state, { userInitiated });
  return startPkceAuthFlow(opts, state, { openBrowser, userInitiated });
}

function acquireToken(opts, forceRefresh = false, state = defaultAuthState) {
  const { envUrl, auth: authMode } = opts;

  const tryEnv = () => {
    const t = (process.env.DV_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
    if (!t) return null;
    const chk = validateJwtForDataverse(t, envUrl, 'DV_TOKEN env');
    if (!chk.ok) throw new Error(chk.reason);
    return { value: t, source: 'DV_TOKEN env', aud: chk.aud };
  };

  const tryConfig = () => {
    const raw = forceRefresh ? reloadConfigTokenFromDisk(opts) : (opts.configToken || '');
    const t = String(raw || '').trim().replace(/^Bearer\s+/i, '');
    if (!t) return null;
    const src = `${opts.configFile || 'dev-server.config.json'} token`;
    const chk = validateJwtForDataverse(t, envUrl, src);
    if (!chk.ok) throw new Error(chk.reason);
    return { value: t, source: src, aud: chk.aud };
  };

  const tryPac = () => {
    const out = runCli('pac', ['auth', 'token'], 15000);
    const jwt = extractJwtFromOutput(out);
    if (!jwt) throw new Error('Could not find JWT in `pac auth token` output. Run `pac auth create --environment ' + (envUrl || 'https://yourorg.crm.dynamics.com') + '` or try `--auth oauth` / `--auth az`.');
    const chk = validateJwtForDataverse(jwt, envUrl, 'pac auth token');
    if (!chk.ok) throw new Error(chk.reason);
    return { value: jwt, source: 'pac auth token', aud: chk.aud };
  };

  const tryAz = () => {
    if (!envUrl) throw new Error('Environment URL is required for `az account get-access-token`.');
    const out = runCli('az', ['account', 'get-access-token', '--resource', envUrl, '--query', 'accessToken', '-o', 'tsv'], 15000).trim();
    const jwt = extractJwtFromOutput(out);
    if (!jwt) throw new Error('Invalid token returned by `az account get-access-token`. Run `az login` first.');
    const chk = validateJwtForDataverse(jwt, envUrl, 'az account get-access-token');
    if (!chk.ok) throw new Error(chk.reason);
    return { value: jwt, source: 'az account get-access-token', aud: chk.aud };
  };

  if (authMode === 'env') {
    const t = tryEnv();
    if (!t) throw new Error('DV_TOKEN env var is not set.');
    return t;
  }
  if (authMode === 'config') {
    const t = tryConfig();
    if (!t) throw new Error('No token/bearerToken found in JSON config.');
    return t;
  }
  if (authMode === 'pac') return tryPac();
  if (authMode === 'az') return tryAz();
  if (isPkceAuthMode(authMode) || isDeviceAuthMode(authMode)) {
    throw new Error('Entra OAuth sign-in is required (click "Sign in with Microsoft Entra" in the UI or restart with --auth oauth / --auth device).');
  }

  // Auto order: DV_TOKEN -> config JSON token -> pac -> az
  const envTok = tryEnv();
  if (envTok) return envTok;
  const cfgTok = tryConfig();
  if (cfgTok) return cfgTok;

  const errs = [];
  for (const fn of [tryPac, tryAz]) {
    try { return fn(); } catch (e) { errs.push(e.message); }
  }
  throw new Error(`No non-interactive token source succeeded:\n  - ${errs.join('\n  - ')}\n  - Built-in Entra OAuth: start with --auth oauth / --auth device, or click "Sign in with Microsoft Entra" in the workbench.`);
}

async function getBearerTokenAsync(opts, forceRefresh = false, state = defaultAuthState) {
  if (opts.localOnly || !opts.envUrl) return null;

  const existing = state.cachedToken;
  if (!forceRefresh && existing && Date.now() - existing.fetchedAt < TOKEN_TTL_MS) {
    return existing.value;
  }

  if (existing?.refreshToken && (opts.auth === 'auto' || isPkceAuthMode(opts.auth) || isDeviceAuthMode(opts.auth) || state.userOAuthActive)) {
    try {
      const refreshed = await refreshOAuthTokenAsync(opts, state);
      if (refreshed?.value) return refreshed.value;
    } catch (err) {
      if (isPkceAuthMode(opts.auth) || isDeviceAuthMode(opts.auth) || state.userOAuthActive) {
        throw err;
      }
    }
  }

  if (state.userOAuthActive && !forceRefresh && state.cachedToken?.value) {
    return state.cachedToken.value;
  }

  if ((isPkceAuthMode(opts.auth) || isDeviceAuthMode(opts.auth)) && state.pendingAuth?.status === 'pending') {
    const hint = state.pendingAuth.flow === 'device'
      ? `Open ${state.pendingAuth.verificationUri} and enter code ${state.pendingAuth.userCode}`
      : `Complete browser login at ${state.pendingAuth.authorizeUrl}`;
    throw new Error(`Microsoft Entra sign-in in progress (${hint}).`);
  }

  const acquired = acquireToken(opts, forceRefresh, state);
  if (!acquired) return null;
  state.cachedToken = { ...acquired, fetchedAt: Date.now() };
  return state.cachedToken.value;
}

function getBearerToken(opts, forceRefresh = false, state = defaultAuthState) {
  if (opts.localOnly || !opts.envUrl) return null;
  if (!forceRefresh && state.cachedToken && Date.now() - state.cachedToken.fetchedAt < TOKEN_TTL_MS) {
    return state.cachedToken.value;
  }
  const acquired = acquireToken(opts, forceRefresh, state);
  if (!acquired) return null;
  state.cachedToken = { ...acquired, fetchedAt: Date.now() };
  return state.cachedToken.value;
}

/* ─── Local File Helpers ───────────────────────────────────── */
function resolveSafeLocalFile(relName, baseDir = ROOT_DIR) {
  const clean = decodeURIComponent(relName.split('?')[0]).replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, clean);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
  return resolved;
}

function listLocalToolWebResources(prefix = 'dvot_') {
  const dirs = [TOOLS_DIR, ROOT_DIR].filter(d => fs.existsSync(d) && fs.statSync(d).isDirectory());
  const seen = new Set();
  for (const dir of dirs) {
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(prefix) && f.endsWith('.html') && f !== `${prefix}host.html` && f !== `${prefix}template.html`) {
        seen.add(f);
      }
    }
  }
  return [...seen].sort().map(name => ({
    name,
    displayname: name.replace(prefix, '').replace(/\.html$/i, '')
  }));
}

function buildToolsManifest(prefix = 'dvot_') {
  const dir = fs.existsSync(TOOLS_DIR) && fs.statSync(TOOLS_DIR).isDirectory() ? TOOLS_DIR : ROOT_DIR;
  const items = [];
  for (const wrName of listLocalToolWebResources(prefix).map(x => x.name)) {
    const fullPath = resolveSafeLocalFile(wrName, TOOLS_DIR) || resolveSafeLocalFile(wrName, ROOT_DIR);
    if (!fullPath) continue;
    const raw = fs.readFileSync(fullPath, 'utf8');
    const m = raw.match(/<script[^>]+id=["']dvopentools-manifest["'][^>]*>([\s\S]*?)<\/script>/i);
    let meta = {};
    if (m) {
      try { meta = JSON.parse(m[1]); } catch {}
    }
    items.push({
      wrName,
      id: meta.id || wrName.replace(prefix, '').replace(/\.html$/i, '').toLowerCase(),
      name: meta.name || wrName.replace(prefix, '').replace(/\.html$/i, ''),
      icon: meta.icon || '🔧',
      category: meta.category || 'General',
      version: meta.version || '1.0.0',
      minHostVersion: meta.minHostVersion || null,
      description: meta.description || '',
      sizeBytes: fs.statSync(fullPath).size
    });
  }
  items.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  if (fs.existsSync(TOOLS_DIR)) {
    fs.writeFileSync(path.join(TOOLS_DIR, 'manifest.json'), JSON.stringify(items, null, 2) + '\n', 'utf8');
    writeSiteMeta(items);
  }
  syncIndexHtml(items);
  return items;
}

function writeSiteMeta(manifestItems) {
  const hostPath = path.join(ROOT_DIR, 'dvot_host.html');
  const devServerDefs = [
    { path: 'dev-server/dev-server.ps1', archivePath: 'dev-server/dev-server.ps1', group: 'ps' },
    { path: 'dev-server/DvOpenTools.Proxy.csproj', archivePath: 'dev-server/DvOpenTools.Proxy.csproj', group: 'dotnet' },
    { path: 'dev-server/Properties/launchSettings.json', archivePath: 'dev-server/Properties/launchSettings.json', group: 'dotnet' },
    { path: 'dev-server/Program.cs', archivePath: 'dev-server/Program.cs', group: 'dotnet' },
    { path: 'dev-server/dev-server.js', archivePath: 'dev-server/dev-server.js', group: 'node' },
    { path: 'dev-server/dev-server.config.example.json', archivePath: 'dev-server/dev-server.config.example.json', group: 'cfg' },
    { path: 'dev-server/README.md', archivePath: 'dev-server/README.md', group: 'doc' }
  ];
  const meta = {
    hostSizeBytes: fs.existsSync(hostPath) ? fs.statSync(hostPath).size : 0,
    toolCount: manifestItems.length,
    devServerFiles: devServerDefs.map(d => {
      const fp = path.join(ROOT_DIR, d.path);
      return { ...d, sizeBytes: fs.existsSync(fp) ? fs.statSync(fp).size : 0 };
    })
  };
  fs.writeFileSync(path.join(TOOLS_DIR, 'site-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

function syncIndexHtml(manifestItems) {
  const indexPath = path.join(ROOT_DIR, 'index.html');
  if (!fs.existsSync(indexPath)) return;
  let html = fs.readFileSync(indexPath, 'utf8');
  const count = manifestItems.length;

  const hostPath = path.join(ROOT_DIR, 'dvot_host.html');
  if (fs.existsSync(hostPath)) {
    const hostBytes = fs.statSync(hostPath).size;
    html = html.replace(/const HOST_SIZE_BYTES = \d+;/, `const HOST_SIZE_BYTES = ${hostBytes};`);
  }

  html = html
    .replace(/\b\d+ self-contained HTML developer tools/g, `${count} self-contained HTML developer tools`)
    .replace(/Explore \d+ Tools/g, `Explore ${count} Tools`)
    .replace(/<span><strong>\d+<\/strong> Built-in Tools<\/span>/g, `<span><strong>${count}</strong> Built-in Tools</span>`)
    .replace(/Included Tools \(<span id="tools-count">\d+<\/span>\)/g, `Included Tools (<span id="tools-count">${count}</span>)`)
    .replace(/download all \d+ tools together/g, `download all ${count} tools together`)
    .replace(/Select All \(<span id="all-count">\d+<\/span>\)/g, `Select All (<span id="all-count">${count}</span>)`);

  // Sync byte sizes inside TOOLS array for every known tool file
  for (const item of manifestItems) {
    const fileRel = `tools/${item.wrName}`;
    const escapedFile = fileRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(\\{\\s*id:\\s*'[^']+',\\s*file:\\s*'${escapedFile}'[^}]*?sizeBytes:\\s*)\\d+`, 'g');
    html = html.replace(re, `$1${item.sizeBytes}`);
  }

  // Sync byte sizes inside DEV_SERVER_FILES array
  html = html.replace(/(\{\s*path:\s*'([^']+)'[^}]*?sizeBytes:\s*)\d+/g, (full, prefixPart, relPath) => {
    const fp = path.join(ROOT_DIR, relPath);
    return fs.existsSync(fp) ? `${prefixPart}${fs.statSync(fp).size}` : full;
  });

  fs.writeFileSync(indexPath, html, 'utf8');
}

function escapeHtmlText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildToolsBundle(outPath = '', prefix = 'dvot_', options = {}) {
  const compress = options.compress !== false;
  const manifest = buildToolsManifest(prefix);
  const bundledTools = [];
  for (const item of manifest) {
    const fullPath = resolveSafeLocalFile(item.wrName, TOOLS_DIR) || resolveSafeLocalFile(item.wrName, ROOT_DIR);
    if (!fullPath) continue;
    bundledTools.push({
      id: item.id,
      wrName: item.wrName,
      name: item.name,
      icon: item.icon,
      category: item.category,
      version: item.version,
      minHostVersion: item.minHostVersion,
      description: item.description,
      sizeBytes: item.sizeBytes,
      html: fs.readFileSync(fullPath, 'utf8')
    });
  }
  const createdAt = new Date().toISOString();
  let payload;
  if (compress) {
    const innerJson = JSON.stringify({ tools: bundledTools });
    const gzB64 = zlib.gzipSync(Buffer.from(innerJson, 'utf8'), { level: 9 }).toString('base64');
    payload = {
      bundleVersion: 2,
      compression: 'gzip',
      encoding: 'base64',
      name: 'Dataverse Open Tools Complete Bundle',
      createdAt,
      toolCount: bundledTools.length,
      data: gzB64
    };
  } else {
    payload = {
      bundleVersion: 1,
      name: 'Dataverse Open Tools Complete Bundle',
      createdAt,
      tools: bundledTools
    };
  }
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const rowsHtml = bundledTools.map(t =>
    `<tr><td>${escapeHtmlText(t.icon)} ${escapeHtmlText(t.name)}</td><td><code>${escapeHtmlText(t.wrName)}</code></td><td>${escapeHtmlText(t.category)}</td><td>v${escapeHtmlText(t.version)}</td><td>${(t.sizeBytes / 1024).toFixed(1)} KB</td></tr>`
  ).join('\n      ');
  const compNote = compress
    ? ' <strong>Gzip-compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code> v2025.11.1+).'
    : '';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools — Bundled Tool Pack (${bundledTools.length} tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>📦 Dataverse Open Tools — Bundled Tool Pack (${bundledTools.length} tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>.${compNote}</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
  <script type="application/json" id="dvopentools-bundle">${safeJson}</script>
</body>
</html>\n`;

  const resolvedOut = outPath ? path.resolve(ROOT_DIR, outPath) : path.join(ROOT_DIR, 'dist', 'dvot_bundle_all.html');
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, html, 'utf8');
  return { outPath: resolvedOut, count: bundledTools.length, bytes: Buffer.byteLength(html, 'utf8'), compressed: compress };
}

function mimeTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  if (ext === '.js') return 'application/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.md') return 'text/markdown; charset=utf-8';
  return 'application/octet-stream';
}

function isOriginAllowed(origin, allowedOrigins = []) {
  if (!origin) return true;
  if (allowedOrigins.includes('*')) return true;
  const norm = String(origin).trim().toLowerCase();
  return allowedOrigins.some(a => String(a || '').trim().toLowerCase() === norm);
}

function applyCorsHeaders(req, res, opts) {
  const origin = req.headers['origin'];
  const allowed = opts?.allowedOrigins || [];
  if (allowed.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && isOriginAllowed(origin, allowed)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Content-Type, Accept, OData-MaxVersion, OData-Version, Prefer, If-Match, If-None-Match, MSCRMCallerID, CallerObjectId');
  res.setHeader('Access-Control-Expose-Headers', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function serveFile(res, filePath) {
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': mimeTypeFor(filePath),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function formatLogTime() {
  return new Date().toTimeString().slice(0, 8);
}

function truncateLogUrl(rawUrl, maxLen = 140) {
  const s = String(rawUrl || '/');
  return s.length > maxLen ? s.slice(0, maxLen - 3) + '...' : s;
}

function logHttpRequest(opts, method, rawUrl, status, durationMs, category = 'static', note = '') {
  const mode = (opts?.logMode || 'api').toLowerCase();
  const isError = Number(status) >= 500 || category === 'error';
  if (mode === 'quiet' && !isError) return;
  if (mode === 'api' && category !== 'api' && !isError) return;
  const suffix = note ? ` [${note}]` : '';
  console.log(`[${formatLogTime()}] ${String(method || 'GET').padEnd(4)} ${truncateLogUrl(rawUrl)} -> ${status} (${Math.round(durationMs)}ms)${suffix}`);
}

/* ─── Dataverse HTTPS Proxy ────────────────────────────────── */
async function proxyToDataverse(req, res, opts, authState, reqBodyBuffer, retried = false, onLogDone = null) {
  let token;
  try {
    token = await getBearerTokenAsync(opts, retried, authState);
  } catch (err) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Local dev-server token error: ${err.message}` } }));
    if (onLogDone) onLogDone(401, 'api', 'token error');
    return;
  }

  const target = new URL(req.url, opts.envUrl);
  const isWebResourceDiscovery = req.method === 'GET' && /\/api\/data\/v[^/]+\/webresourceset/i.test(req.url);
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': req.headers['accept'] || 'application/json',
    'OData-MaxVersion': req.headers['odata-maxversion'] || '4.0',
    'OData-Version': req.headers['odata-version'] || '4.0'
  };
  if (isWebResourceDiscovery) headers['Accept-Encoding'] = 'identity';
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (req.headers['prefer']) headers['Prefer'] = req.headers['prefer'];
  if (req.headers['if-match']) headers['If-Match'] = req.headers['if-match'];
  if (req.headers['if-none-match']) headers['If-None-Match'] = req.headers['if-none-match'];
  if (req.headers['mscrmcallerid']) headers['MSCRMCallerID'] = req.headers['mscrmcallerid'];
  if (req.headers['callerobjectid']) headers['CallerObjectId'] = req.headers['callerobjectid'];
  if (reqBodyBuffer.length > 0) headers['Content-Length'] = reqBodyBuffer.length;

  const proxyReq = https.request(target, { method: req.method, headers }, proxyRes => {
    // Retry once with refreshed CLI / OAuth token on 401
    if (proxyRes.statusCode === 401 && !retried) {
      proxyRes.resume();
      proxyToDataverse(req, res, opts, authState, reqBodyBuffer, true, onLogDone);
      return;
    }

    const note = retried ? 'token refreshed' : '';
    if (isWebResourceDiscovery && proxyRes.statusCode === 200) {
      const chunks = [];
      proxyRes.on('data', c => chunks.push(c));
      proxyRes.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const prefixMatch = decodeURIComponent(req.url).match(/startswith\(name,'([^']+)'\)/i);
          const prefix = prefixMatch ? prefixMatch[1] : 'dvot_';
          const localWrs = listLocalToolWebResources(prefix);
          const seen = new Set((parsed.value || []).map(x => x.name.toLowerCase()));
          for (const wr of localWrs) {
            if (!seen.has(wr.name.toLowerCase())) parsed.value.push(wr);
          }
          const out = Buffer.from(JSON.stringify(parsed), 'utf8');
          const respHdrs = sanitizeResponseHeaders(proxyRes.headers);
          respHdrs['content-type'] = 'application/json; charset=utf-8';
          respHdrs['content-length'] = out.length;
          res.writeHead(200, respHdrs);
          res.end(out);
        } catch {
          res.writeHead(200, sanitizeResponseHeaders(proxyRes.headers));
          res.end(Buffer.concat(chunks));
        }
        if (onLogDone) onLogDone(200, 'api', note);
      });
      return;
    }

    const code = proxyRes.statusCode || 502;
    if (code === 401) {
      const chunks = [];
      proxyRes.on('data', c => chunks.push(c));
      proxyRes.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        const respHdrs = sanitizeResponseHeaders(proxyRes.headers);
        if (rawBody.length > 0) {
          res.writeHead(401, respHdrs);
          res.end(rawBody);
        } else {
          const wwwAuth = proxyRes.headers['www-authenticate'] ? `, www-authenticate: ${proxyRes.headers['www-authenticate']}` : '';
          const cached = authState?.cachedToken;
          const audInfo = cached?.aud ? `, aud: ${cached.aud}` : '';
          const msg = `Dataverse returned HTTP 401 Unauthorized (token source: ${cached?.source || opts.auth}${audInfo}, target: ${opts.envUrl}${wwwAuth}). Sign in via built-in Entra OAuth (\`--auth oauth\` or click "Sign in with Microsoft Entra"), run \`az login\` with \`--auth az\`, or update \`dev-server.config.json\` / \`DV_TOKEN\`, then click Test & Retry Connection.`;
          const out = Buffer.from(JSON.stringify({ error: { message: msg } }), 'utf8');
          respHdrs['content-type'] = 'application/json; charset=utf-8';
          respHdrs['content-length'] = out.length;
          res.writeHead(401, respHdrs);
          res.end(out);
        }
        if (onLogDone) onLogDone(401, 'api', note || '401 unauthorized');
      });
      return;
    }

    res.writeHead(code, sanitizeResponseHeaders(proxyRes.headers));
    proxyRes.pipe(res);
    if (onLogDone) onLogDone(code, 'api', note);
  });

  proxyReq.on('error', err => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Dataverse proxy error: ${err.message}` } }));
    if (onLogDone) onLogDone(502, 'error', err.message);
  });

  if (reqBodyBuffer.length > 0) proxyReq.write(reqBodyBuffer);
  proxyReq.end();
}

function sanitizeResponseHeaders(hdrs) {
  const out = {};
  for (const [k, v] of Object.entries(hdrs)) {
    const lk = k.toLowerCase();
    if (['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'set-cookie'].includes(lk)) continue;
    if (lk.startsWith('access-control-')) continue;
    out[k] = v;
  }
  return out;
}

/* ─── HTTP Server Factory ──────────────────────────────────── */
function createDevServer(opts, authState = opts?._authState || createAuthState()) {
  const srv = http.createServer((req, res) => {
    const startMs = Date.now();
    const logDone = (status, category = 'static', note = '') =>
      logHttpRequest(opts, req.method, req.url || '/', status, Date.now() - startMs, category, note);

    applyCorsHeaders(req, res, opts);

    const origin = req.headers['origin'];
    if (origin && !isOriginAllowed(origin, opts.allowedOrigins)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `Origin '${origin}' is not in local dev-server allowedOrigins.` } }));
      logDone(403, 'error', 'blocked origin');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      logDone(204, 'static');
      return;
    }

    const reqUrl = (req.url || '/').split('?')[0];

    // 0. Proxy metadata & interactive OAuth control endpoints (strictly non-secret; never exposes tokens)
    if (reqUrl === '/_proxy/status') {
      let targetHost = '';
      try { if (opts.envUrl) targetHost = new URL(opts.envUrl).hostname; } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        localOnly: !!opts.localOnly,
        readOnly: !!opts.readOnly,
        minSecurityPolicy: opts.minSecurityPolicy || '',
        activeProfile: opts.activeEnvName || '',
        allowedOrigins: opts.allowedOrigins || [],
        targetUrl: opts.envUrl || '',
        targetHost,
        localToolsCount: listLocalToolWebResources().length,
        ...getPublicAuthStatus(opts, authState)
      }));
      logDone(200, 'static');
      return;
    }

    if (reqUrl === '/_proxy/auth/start' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        if (opts.localOnly || !opts.envUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: 'Interactive Entra sign-in requires a target Dataverse --env (disabled in --local-only mode).' } }));
          logDone(400, 'api', 'oauth local-only');
          return;
        }
        let body = {};
        try {
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          if (raw) body = JSON.parse(raw);
        } catch {}
        const flow = body.flow === 'device' ? 'device' : (body.flow === 'pkce' ? 'pkce' : '');
        const openBrowser = body.openBrowser !== false;
        try {
          const started = await startInteractiveAuth(opts, authState, { flow, openBrowser, userInitiated: true });
          const payload = {
            ok: true,
            flow: started.flow,
            authorizeUrl: started.authorizeUrl || '',
            verificationUri: started.verificationUri || '',
            userCode: started.userCode || '',
            message: started.message || ''
          };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
          logDone(200, 'api', `oauth start (${started.flow})`);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: err.message } }));
          logDone(500, 'error', err.message);
        }
      });
      return;
    }

    // 1. Home page & Host HTML
    if (reqUrl === '/' || reqUrl === '/index.html') {
      const homeFile = resolveSafeLocalFile('index.html') || resolveSafeLocalFile('dvot_host.html');
      if (homeFile) { serveFile(res, homeFile); logDone(200, 'static'); return; }
    }
    if (reqUrl === '/dvot_host.html') {
      const hostFile = resolveSafeLocalFile('dvot_host.html');
      if (hostFile) { serveFile(res, hostFile); logDone(200, 'static'); return; }
    }

    // 2. /WebResources/* -> Local tools/ (or root) file first (instant reload), else Dataverse proxy
    if (reqUrl.startsWith('/WebResources/')) {
      const wrName = reqUrl.slice('/WebResources/'.length);
      const localFile = resolveSafeLocalFile(wrName, TOOLS_DIR) || resolveSafeLocalFile(wrName, ROOT_DIR);
      if (localFile) {
        serveFile(res, localFile);
        logDone(200, 'static', 'local');
        return;
      }
      if (!opts.localOnly && opts.envUrl) {
        if (opts.readOnly && req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: 'Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed).' } }));
          logDone(403, 'api', 'read-only');
          return;
        }
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => { proxyToDataverse(req, res, opts, authState, Buffer.concat(chunks), false, logDone); });
        return;
      }
    }

    // 3. /api/data/* -> Proxy to Dataverse with server-side Bearer token (or local-only discovery fallback)
    if (reqUrl.startsWith('/api/data/')) {
      if (opts.readOnly && req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: 'Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed).' } }));
        logDone(403, 'api', 'read-only');
        return;
      }
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (opts.localOnly || !opts.envUrl) {
          if (/\/webresourceset/i.test(reqUrl)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ value: listLocalToolWebResources() }));
            logDone(200, 'api', 'local-only');
            return;
          }
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Running in local-only mode (pass --env https://yourorg.crm.dynamics.com to proxy live Dataverse calls).' } }));
          logDone(503, 'api', 'local-only');
          return;
        }
        proxyToDataverse(req, res, opts, authState, Buffer.concat(chunks), false, logDone);
      });
      return;
    }

    // 4. Other local files inside workspace
    const localFile = resolveSafeLocalFile(reqUrl);
    if (localFile) { serveFile(res, localFile); logDone(200, 'static'); return; }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    logDone(404, 'static');
  });

  srv.on('close', () => cleanupPendingAuth(authState));
  return srv;
}

/* ─── Entry Point ──────────────────────────────────────────── */
if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`
Dataverse Open Tools — Local Dev Server & Auth Proxy

Usage:
  node dev-server/dev-server.js [--env <url|profile>] [--config dev-server.config.json] [--port 8787] [--auth auto|oauth|device|pac|az|env|config] [--local-only]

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
`);
    process.exit(0);
  }

  if (opts.configFile) {
    const profMsg = opts.activeEnvName ? ` (profile: ${opts.activeEnvName})` : '';
    console.log(`[dev-server] Loaded config: ${opts.configFile}${profMsg}`);
  }

  if (opts.buildManifest) {
    const items = buildToolsManifest();
    console.log(`[dev-server] Wrote tools/manifest.json (${items.length} tools).`);
    process.exit(0);
  }

  if (opts.buildBundle) {
    const res = buildToolsBundle(opts.bundleOut, 'dvot_', { compress: !opts.uncompressed });
    console.log(`[dev-server] Wrote ${path.relative(ROOT_DIR, res.outPath)} (${res.count} tools, ${(res.bytes / 1024).toFixed(1)} KB, ${res.compressed ? 'gzip' : 'raw'}).`);
    process.exit(0);
  }

  if (!opts.localOnly && !opts.envUrl) {
    const detected = detectPacOrgUrl();
    if (detected) {
      opts.envUrl = detected;
      console.log(`[dev-server] Auto-detected Dataverse org from active PAC profile: ${detected}`);
    } else {
      console.log('[dev-server] No --env provided and no active PAC org found; starting in --local-only UI mode.');
      opts.localOnly = true;
    }
  }

  const authState = createAuthState();
  let initialErr = null;
  if (!opts.localOnly && !isPkceAuthMode(opts.auth) && !isDeviceAuthMode(opts.auth)) {
    try {
      getBearerToken(opts, false, authState);
      console.log(`[dev-server] Server-side Bearer token acquired via ${authState.cachedToken.source} (kept in Node memory only).`);
    } catch (err) {
      initialErr = err;
      console.warn(`[dev-server] Warning: Initial non-interactive token fetch failed (${err.message}).`);
    }
  }

  const server = createDevServer(opts, authState);
  server.listen(opts.port, '127.0.0.1', () => {
    const trustSummary = [
      opts.readOnly ? 'READ-ONLY (writes blocked)' : 'Read/Write',
      opts.minSecurityPolicy ? `Floor: ${opts.minSecurityPolicy}` : 'Floor: UI-controlled',
      `Origins: ${opts.allowedOrigins.join(', ')}`
    ].join(' · ');
    console.log(`\n⚡ Dataverse Open Tools Local Server running at: http://127.0.0.1:${opts.port}/dvot_host.html`);
    console.log(`   Mode: ${opts.localOnly ? 'Local UI only (no Dataverse proxy)' : `Proxying /api/data/* -> ${opts.envUrl}`}`);
    console.log(`   Trust: ${trustSummary}`);
    console.log(`   Request log: ${opts.logMode} · Local tools auto-discovered: ${listLocalToolWebResources().length}\n`);

    if (!opts.localOnly && !authState.cachedToken) {
      const shouldStartOAuth = isPkceAuthMode(opts.auth)
        || isDeviceAuthMode(opts.auth)
        || (opts.auth === 'auto' && initialErr && process.stdout.isTTY && process.env.DV_NO_INTERACTIVE !== '1');
      if (shouldStartOAuth) {
        startInteractiveAuth(opts, authState, { userInitiated: isPkceAuthMode(opts.auth) || isDeviceAuthMode(opts.auth) })
          .catch(ex => console.warn(`[dev-server] Could not start Entra sign-in: ${ex.message}`));
      }
    }
  });
}

module.exports = {
  parseArgs,
  createDevServer,
  createAuthState,
  getEntraAuthority,
  getPublicAuthStatus,
  startInteractiveAuth,
  refreshOAuthTokenAsync,
  listLocalToolWebResources,
  resolveSafeLocalFile,
  buildToolsManifest,
  buildToolsBundle,
  extractJwtFromOutput,
  decodeJwtPayload,
  validateJwtForDataverse
};
