#!/usr/bin/env node
/**
 * Dataverse Open Tools — Local Development Server & Dataverse Auth Proxy
 *
 * Serves dvot_host.html and local dvot_*.html files on http://127.0.0.1:8787
 * and proxies /api/data/* requests server-side to Dataverse using a locally acquired
 * OAuth Bearer token:
 *   1) Bearer token (`--token` or `dev-server.config.json` `"token"`)
 *   2) Client credentials (`--client-id` + `--client-secret` / config fallback)
 *   3) Azure CLI (`az account get-access-token`)
 *
 * No credentials or tokens are ever passed to or stored in the browser.
 *
 * Usage:
 *   node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com
 *   node dev-server/dev-server.js --env https://yourorg.crm.dynamics.com --port 8787 --auth az
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT_DIR, 'tools');
const TOKEN_TTL_MS = 40 * 60 * 1000;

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

function parseArgs(argv) {
  const cli = {
    configPath: '',
    rawEnv: '',
    port: null,
    auth: '',
    token: '',
    clientId: '',
    clientSecret: '',
    tenant: '',
    logMode: '',
    readOnly: null,
    policy: '',
    allowOrigins: [],
    buildManifest: false,
    buildBundle: false,
    allInOne: false,
    bundleOut: '',
    uncompressed: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') cli.help = true;
    else if (arg === '--read-only') cli.readOnly = true;
    else if (arg === '--build-manifest') cli.buildManifest = true;
    else if (arg === '--build-bundle') {
      cli.buildBundle = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) cli.bundleOut = argv[++i];
    }
    else if (arg.startsWith('--build-bundle=')) { cli.buildBundle = true; cli.bundleOut = arg.slice(15); }
    else if (arg === '--build-all-in-one') {
      cli.buildBundle = true;
      cli.allInOne = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) cli.bundleOut = argv[++i];
    }
    else if (arg.startsWith('--build-all-in-one=')) { cli.buildBundle = true; cli.allInOne = true; cli.bundleOut = arg.slice(19); }
    else if (arg === '--all-in-one') cli.allInOne = true;
    else if (arg === '--uncompressed') cli.uncompressed = true;
    else if (arg === '--config' && argv[i + 1]) cli.configPath = argv[++i];
    else if (arg.startsWith('--config=')) cli.configPath = arg.slice(9);
    else if (arg === '--env' && argv[i + 1]) cli.rawEnv = argv[++i];
    else if (arg.startsWith('--env=')) cli.rawEnv = arg.slice(6);
    else if (arg === '--port' && argv[i + 1]) cli.port = parseInt(argv[++i], 10) || null;
    else if (arg.startsWith('--port=')) cli.port = parseInt(arg.slice(7), 10) || null;
    else if (arg === '--auth' && argv[i + 1]) cli.auth = argv[++i].toLowerCase();
    else if (arg.startsWith('--auth=')) cli.auth = arg.slice(7).toLowerCase();
    else if (arg === '--token' && argv[i + 1]) cli.token = argv[++i];
    else if (arg.startsWith('--token=')) cli.token = arg.slice(8);
    else if (arg === '--client-id' && argv[i + 1]) cli.clientId = argv[++i];
    else if (arg.startsWith('--client-id=')) cli.clientId = arg.slice(12);
    else if (arg === '--client-secret' && argv[i + 1]) cli.clientSecret = argv[++i];
    else if (arg.startsWith('--client-secret=')) cli.clientSecret = arg.slice(16);
    else if (arg === '--tenant' && argv[i + 1]) cli.tenant = argv[++i];
    else if (arg.startsWith('--tenant=')) cli.tenant = arg.slice(9);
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

  let activeEnvName = '';
  let profile = null;
  const requestedEnv = cli.rawEnv;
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
    ? (profile.url || '')
    : (requestedEnv || cfg.url || '');

  const rawCliToken = String(cli.token || '')
    .trim()
    .replace(/^Bearer\s+/i, '');

  const rawCfgToken = (profile?.token || cfg.token || '')
    .toString()
    .trim()
    .replace(/^Bearer\s+/i, '');

  const clientId = String(cli.clientId || profile?.clientId || cfg.clientId || '').trim();
  const clientSecret = String(cli.clientSecret || profile?.clientSecret || cfg.clientSecret || '').trim();
  const tenant = String(cli.tenant || profile?.tenantId || cfg.tenantId || '').trim();

  const port = cli.port || (profile && parseInt(profile.port, 10)) || parseInt(cfg.port, 10) || 8787;
  const rawPolicy = cli.policy || profile?.minSecurityPolicy || cfg.minSecurityPolicy || '';
  const policyIsReadOnly = /^(read-?only)$/i.test(String(rawPolicy).trim());
  let readOnly = cli.readOnly !== null
    ? cli.readOnly
    : Boolean(profile?.readOnly ?? cfg.readOnly ?? false);
  if (policyIsReadOnly) readOnly = true;

  let minSecurityPolicy = normalizeSecurityPolicy(rawPolicy);
  if (readOnly && (!minSecurityPolicy || minSecurityPolicy === 'AUDIT')) {
    minSecurityPolicy = 'SAFE';
  }

  const cfgOrigins = parseOriginsList(profile?.allowedOrigins ?? cfg.allowedOrigins);
  const defaultOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, 'https://dataverseopentools.github.io'];
  const allowedOrigins = cli.allowOrigins.length
    ? cli.allowOrigins
    : (cfgOrigins.length ? cfgOrigins : defaultOrigins);

  return {
    configFile: loadedCfg ? path.relative(ROOT_DIR, loadedCfg.path) : '',
    configFullPath: loadedCfg ? loadedCfg.path : '',
    activeEnvName,
    cliToken: rawCliToken,
    configToken: rawCfgToken,
    clientId,
    clientSecret,
    tenant,
    envUrl: rawResolvedEnv ? normalizeEnvUrl(rawResolvedEnv) : '',
    port,
    auth: cli.auth || (profile && String(profile.auth || '').toLowerCase()) || String(cfg.auth || 'auto').toLowerCase(),
    logMode: cli.logMode || (profile && String(profile.logMode || '').toLowerCase()) || String(cfg.logMode || 'api').toLowerCase(),
    readOnly,
    minSecurityPolicy,
    allowedOrigins,
    buildManifest: cli.buildManifest,
    buildBundle: cli.buildBundle,
    allInOne: cli.allInOne,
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
        throw new Error(formatErr(winErr));
      }
    }
    throw new Error(formatErr(err));
  }
}

/* ─── Server-Side Token Acquisition & JWT Validation ───────── */
let cachedToken = null; // { value, source, aud, fetchedAt }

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
      reason: `Token from ${sourceLabel} expired at ${new Date(claims.exp * 1000).toISOString()}. Re-authenticate (\`az login\`) or update your token in \`dev-server.config.json\`.`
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
      const fixHint = `Run \`az login\` and start with \`--auth az\`, or provide a Dataverse org token for '${envUrl}' in \`dev-server.config.json\`.`;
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
    return String(prof?.token || cfg.token || '')
      .trim()
      .replace(/^Bearer\s+/i, '');
  } catch {
    return opts.configToken || '';
  }
}

function normalizeAuthMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'auto';
  if (s === 'clientsecret' || s === 'client-secret' || s === 'client_secret') return 'clientSecret';
  return s;
}

function sendHttpRequest(urlStr, { method = 'GET', headers = {}, body = '' } = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const client = u.protocol === 'http:' ? http : https;
    const reqHeaders = { ...headers };
    if (body && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body, 'utf8');
    }
    const req = client.request(u, { method, headers: reqHeaders }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP request to ${u.hostname} timed out after ${timeoutMs}ms.`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function resolveClientSecretTokenUrl(envUrl, tenant) {
  const cleanTenant = String(tenant || '').trim().replace(/\/+$/, '');
  if (cleanTenant) {
    if (/^https?:\/\//i.test(cleanTenant)) {
      if (/\/oauth2\/v2\.0\/token$/i.test(cleanTenant)) return cleanTenant;
      if (/\/oauth2\/token$/i.test(cleanTenant)) return cleanTenant;
      return `${cleanTenant}/oauth2/v2.0/token`;
    }
    return `https://login.microsoftonline.com/${encodeURIComponent(cleanTenant)}/oauth2/v2.0/token`;
  }
  const probeUrl = new URL('/api/data/v9.2/', envUrl).toString();
  const probe = await sendHttpRequest(probeUrl, { method: 'GET', headers: { Accept: 'application/json' } }, 15000);
  const wwwAuth = String(probe.headers['www-authenticate'] || '');
  const m = wwwAuth.match(/authorization_uri\s*=\s*"?([^",\s]+)"?/i);
  if (m && m[1]) {
    const authUri = m[1].replace(/\/oauth2\/.*$/i, '').replace(/\/+$/, '');
    if (authUri && !/\/(?:common|organizations|consumers)$/i.test(authUri)) {
      return `${authUri}/oauth2/v2.0/token`;
    }
  }
  throw new Error('Could not auto-discover Entra tenant ID from Dataverse WWW-Authenticate header. Pass `--tenant <tenant-id>` or set `"tenantId"` in `dev-server.config.json`.');
}

async function acquireToken(opts, forceRefresh = false) {
  const { envUrl } = opts;
  const authMode = normalizeAuthMode(opts.auth);

  const tryStaticToken = () => {
    const cliTok = String(opts.cliToken || '').trim().replace(/^Bearer\s+/i, '');
    if (cliTok) {
      const chk = validateJwtForDataverse(cliTok, envUrl, 'CLI --token');
      if (!chk.ok) throw new Error(chk.reason);
      return { value: cliTok, source: 'CLI --token', aud: chk.aud };
    }
    const raw = forceRefresh ? reloadConfigTokenFromDisk(opts) : (opts.configToken || '');
    const t = String(raw || '').trim().replace(/^Bearer\s+/i, '');
    if (!t) return null;
    const src = `${opts.configFile || 'dev-server.config.json'} token`;
    const chk = validateJwtForDataverse(t, envUrl, src);
    if (!chk.ok) throw new Error(chk.reason);
    return { value: t, source: src, aud: chk.aud };
  };

  const tryClientSecret = async () => {
    const clientId = String(opts.clientId || '').trim();
    const clientSecret = String(opts.clientSecret || '').trim();
    if (!clientId || !clientSecret) {
      throw new Error('Both `clientId` and `clientSecret` are required for clientSecret auth (`--client-id` + `--client-secret`, or `dev-server.config.json`).');
    }
    if (!envUrl) throw new Error('Environment URL is required for `clientSecret` auth.');
    const tokenUrl = await resolveClientSecretTokenUrl(envUrl, opts.tenant);
    const scope = `${normalizeAudTarget(envUrl)}/.default`;
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope
    }).toString();
    const resp = await sendHttpRequest(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form
    }, 15000);
    let parsed = null;
    try { parsed = JSON.parse(resp.body); } catch {}
    if (resp.status < 200 || resp.status >= 300 || !parsed?.access_token) {
      const detail = parsed?.error_description || parsed?.error || `HTTP ${resp.status}`;
      throw new Error(`OAuth clientSecret token request failed: ${String(detail).trim()}`);
    }
    const jwt = String(parsed.access_token).trim();
    const chk = validateJwtForDataverse(jwt, envUrl, 'clientSecret (OAuth client_credentials)');
    if (!chk.ok) throw new Error(chk.reason);
    return { value: jwt, source: 'clientSecret (OAuth client_credentials)', aud: chk.aud };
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

  if (authMode === 'clientSecret') return tryClientSecret();
  if (authMode === 'az') return tryAz();
  if (authMode !== 'auto') {
    throw new Error(`Unsupported auth mode '${opts.auth}'. Supported modes: auto, clientSecret, az.`);
  }

  // Auto order: 1) Bearer token (--token / config) -> 2) clientSecret (clientId + clientSecret) -> 3) Azure CLI (az)
  const tok = tryStaticToken();
  if (tok) return tok;

  if (String(opts.clientId || '').trim() || String(opts.clientSecret || '').trim()) {
    return tryClientSecret();
  }

  return tryAz();
}

let inFlightTokenPromise = null;
async function getBearerToken(opts, forceRefresh = false) {
  if (!opts.envUrl) return null;
  const authNorm = normalizeAuthMode(opts.auth);
  if (!forceRefresh && cachedToken && cachedToken.envUrl === opts.envUrl && cachedToken.auth === authNorm && Date.now() - cachedToken.fetchedAt < TOKEN_TTL_MS) {
    return cachedToken.value;
  }
  if (!inFlightTokenPromise) {
    inFlightTokenPromise = Promise.resolve()
      .then(() => acquireToken(opts, forceRefresh))
      .then(acquired => {
        if (!acquired) return null;
        cachedToken = { ...acquired, envUrl: opts.envUrl, auth: authNorm, fetchedAt: Date.now() };
        return cachedToken.value;
      })
      .finally(() => {
        inFlightTokenPromise = null;
      });
  }
  return inFlightTokenPromise;
}

/* ─── Local File Helpers ───────────────────────────────────── */
function resolveSafeLocalFile(relName, baseDir = ROOT_DIR) {
  const clean = decodeURIComponent(relName.split('?')[0]).replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, clean);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
  return resolved;
}

// Only these project files may leave the server. Everything else (dev-server.config.json, .git, and the whole
// parent folder when this script is downloaded on its own) must stay unreachable.
const SERVABLE_FILES = new Set([
  'index.html',
  'dvot_host.html',
  'DV-Open-Tools-Developer-Guide.md',
  'tools/manifest.json',
  'tools/site-meta.json',
  'dev-server/dev-server.ps1',
  'dev-server/DvOpenTools.Proxy.csproj',
  'dev-server/Properties/launchSettings.json',
  'dev-server/Program.cs',
  'dev-server/dev-server.js',
  'dev-server/dev-server.config.example.json',
  'dev-server/README.md'
]);
const SERVABLE_TOOL_RE = /^(?:tools\/[A-Za-z0-9_-][A-Za-z0-9_.-]*|(?:dist\/)?[A-Za-z0-9_-]*dvot_[A-Za-z0-9_.-]+)\.html$/;

function resolveServableFile(urlPath) {
  let rel;
  try { rel = decodeURIComponent(String(urlPath || '').split('?')[0]).replace(/^\/+/, ''); } catch { return null; }
  if (!SERVABLE_FILES.has(rel) && !SERVABLE_TOOL_RE.test(rel)) return null;
  return resolveSafeLocalFile(rel);
}

// The server only listens on loopback, so any other Host means DNS rebinding (or a misrouted request).
function isLoopbackHost(hostHeader) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(hostHeader || '').trim());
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
  return items;
}

function canonicalTextBytes(filePath) {
  if (!fs.existsSync(filePath)) return 0;
  const buf = fs.readFileSync(filePath);
  // Ignore optional UTF-8 BOM and CRLF->LF line-ending differences so git/IDE encoding settings never break site-meta parity
  const noBom = (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) ? buf.subarray(3) : buf;
  let crCount = 0;
  for (let i = 0; i < noBom.length - 1; i++) {
    if (noBom[i] === 0x0D && noBom[i + 1] === 0x0A) crCount++;
  }
  return noBom.length - crCount;
}

function writeSiteMeta(manifestItems) {
  const hostPath = path.join(ROOT_DIR, 'dvot_host.html');
  let hostVersion = '2025.11.1';
  if (fs.existsSync(hostPath)) {
    const hostTxt = fs.readFileSync(hostPath, 'utf8');
    const hv = hostTxt.match(/const\s+HOST_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (hv) hostVersion = hv[1];
  }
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
    hostVersion,
    hostSizeBytes: fs.existsSync(hostPath) ? fs.statSync(hostPath).size : 0,
    toolCount: manifestItems.length,
    devServerFiles: devServerDefs.map(d => ({
      ...d,
      sizeBytes: canonicalTextBytes(path.join(ROOT_DIR, d.path))
    }))
  };
  fs.writeFileSync(path.join(TOOLS_DIR, 'site-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

function escapeHtmlText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function minifyCss(css) {
  let out = '';
  for (let i = 0, n = css.length; i < n;) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      i += 2;
      while (i < n && !(css[i] === '*' && css[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      let s = q;
      i++;
      while (i < n) {
        const c = css[i++];
        s += c;
        if (c === '\\' && i < n) s += css[i++];
        else if (c === q) break;
      }
      out += s;
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < n && /\s/.test(css[i])) i++;
      const prev = out[out.length - 1] || '';
      const next = css[i] || '';
      if (!out.length || !next || '{}:;,'.includes(prev) || '{}:;,'.includes(next)) continue;
      out += ' ';
      continue;
    }
    if (ch === '}' && out.endsWith(';')) out = out.slice(0, -1);
    out += ch;
    i++;
  }
  return out.trim();
}

const JS_REGEX_KW = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'of', 'instanceof', 'new', 'await', 'yield', 'else', 'do']);
const JS_CTRL_KW = new Set(['if', 'while', 'for', 'with']);
const JS_ASI_KW = new Set(['return', 'throw', 'break', 'continue', 'yield']);

function minifyJsSegment(code, start, out, stopOnBrace) {
  const n = code.length;
  let i = start;
  let prevKind = 'start';
  let lastPunct = '';
  let braceDepth = 0;
  const parenStack = [];
  const isIdCh = c => /[A-Za-z0-9_$\u0080-\uffff]/.test(c);

  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (stopOnBrace && ch === '}' && braceDepth === 0) return i;

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      out.push(q);
      i++;
      while (i < n) {
        const c = code[i++];
        out.push(c);
        if (c === '\\' && i < n) out.push(code[i++]);
        else if (c === q) break;
      }
      prevKind = 'str'; lastPunct = ch;
      continue;
    }
    if (ch === '`') {
      out.push('`');
      i++;
      while (i < n) {
        const c = code[i++];
        out.push(c);
        if (c === '\\' && i < n) { out.push(code[i++]); continue; }
        if (c === '$' && code[i] === '{') {
          out.push('{');
          i = minifyJsSegment(code, i + 1, out, true);
          if (code[i] === '}') { out.push('}'); i++; }
          continue;
        }
        if (c === '`') break;
      }
      prevKind = 'str'; lastPunct = '`';
      continue;
    }
    if (ch === '/') {
      const isRegex = prevKind === 'start' || prevKind === 'punct' || prevKind === 'regexKw' || prevKind === 'asiKw' ||
        (prevKind === 'close' && lastPunct === ')' && parenStack._lastCtrl === true);
      if (isRegex) {
        out.push('/');
        i++;
        let inClass = false;
        while (i < n) {
          const c = code[i++];
          out.push(c);
          if (c === '\\' && i < n) { out.push(code[i++]); continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
          if (c === '\n') break;
        }
        while (i < n && /[gimsuvy]/.test(code[i])) out.push(code[i++]);
        prevKind = 'str'; lastPunct = '/';
        continue;
      }
    }
    if (/\s/.test(ch)) {
      let hasNl = false;
      while (i < n && /\s/.test(code[i])) { if (code[i++] === '\n') hasNl = true; }
      if (!out.length || i >= n) continue;
      const lastCh = out[out.length - 1];
      const nextCh = code[i];
      if (hasNl) {
        const safeJoin = prevKind !== 'asiKw' && (';,{([?:='.includes(lastCh) || '}),;]'.includes(nextCh));
        if (!safeJoin) { out.push('\n'); continue; }
      }
      if ((isIdCh(lastCh) && isIdCh(nextCh)) || (lastCh === '+' && nextCh === '+') || (lastCh === '-' && nextCh === '-')) {
        out.push(' ');
      }
      continue;
    }
    if (isIdCh(ch) && !/[0-9]/.test(ch)) {
      let w = '';
      while (i < n && isIdCh(code[i])) w += code[i++];
      out.push(w);
      lastPunct = '';
      prevKind = JS_ASI_KW.has(w) ? 'asiKw' : (JS_REGEX_KW.has(w) ? 'regexKw' : (JS_CTRL_KW.has(w) ? 'ctrlKw' : 'id'));
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(next))) {
      let num = '';
      while (i < n && /[0-9a-fA-FxXoObBn._eE]/.test(code[i])) {
        num += ((code[i] === 'e' || code[i] === 'E') && (code[i + 1] === '+' || code[i + 1] === '-'))
          ? code[i++] + code[i++]
          : code[i++];
      }
      out.push(num);
      lastPunct = ''; prevKind = 'num';
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out.push(ch, next); i += 2;
      prevKind = (prevKind === 'id' || prevKind === 'close' || prevKind === 'postfix') ? 'postfix' : 'punct';
      lastPunct = ch + next;
      continue;
    }
    if (stopOnBrace) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
    }
    if (ch === '(') parenStack.push(prevKind === 'ctrlKw');
    if (ch === ')') parenStack._lastCtrl = parenStack.length ? parenStack.pop() : false;
    out.push(ch); i++;
    lastPunct = ch;
    prevKind = (ch === ')' || ch === ']') ? 'close' : 'punct';
  }
  return i;
}

function minifyJs(code) {
  const out = [];
  minifyJsSegment(String(code || ''), 0, out, false);
  return out.join('');
}

function minifyHtml(html) {
  const src = String(html || '');
  const parts = [];
  let last = 0;
  const tagRx = /<(style|script|pre|textarea)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  const compactMarkup = s => s
    .replace(/<!--(?!\s*DVOT_)[\s\S]*?-->/g, '')
    .replace(/^[ \t]+/gm, '')
    .replace(/>\s*\n+\s*</g, '><')
    .replace(/\n{2,}/g, '\n');

  let m;
  while ((m = tagRx.exec(src))) {
    if (m.index > last) parts.push(compactMarkup(src.slice(last, m.index)));
    const tag = m[1].toLowerCase();
    const attrs = m[2] || '';
    const inner = m[3] || '';
    if (tag === 'style') {
      parts.push(`<style${attrs}>${minifyCss(inner)}</style>`);
    } else if (tag === 'script') {
      let body = inner;
      if (/application\/json/i.test(attrs)) {
        try { body = JSON.stringify(JSON.parse(inner)); } catch { body = inner.trim(); }
      } else {
        body = minifyJs(inner).replace(/(const\s+SHARED_TOOL_CSS\s*=\s*`)([\s\S]*?)(`;)/, (_, p1, cssText, p3) => `${p1}${minifyCss(cssText)}${p3}`);
      }
      parts.push(`<script${attrs}>${body}</script>`);
    } else {
      parts.push(m[0]);
    }
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push(compactMarkup(src.slice(last)));
  return parts.join('').trim();
}

const B91_ALPHA = (() => {
  let s = '';
  for (let c = 33; c <= 126; c++) if (c !== 38 && c !== 60 && c !== 62) s += String.fromCharCode(c);
  return s;
})();
const B91_DEC = (() => {
  const t = new Int8Array(128).fill(-1);
  for (let i = 0; i < B91_ALPHA.length; i++) t[B91_ALPHA.charCodeAt(i)] = i;
  return t;
})();

function encodeBase91(bytes) {
  const out = [];
  let b = 0, n = 0;
  for (let i = 0; i < bytes.length; i++) {
    b |= bytes[i] << n;
    n += 8;
    if (n > 13) {
      let v = b & 8191;
      if (v > 88) { b >>= 13; n -= 13; }
      else { v = b & 16383; b >>= 14; n -= 14; }
      out.push(B91_ALPHA[v % 91], B91_ALPHA[(v / 91) | 0]);
    }
  }
  if (n) {
    out.push(B91_ALPHA[b % 91]);
    if (n > 7 || b > 90) out.push(B91_ALPHA[(b / 91) | 0]);
  }
  return out.join('');
}

function decodeBase91(str) {
  const s = String(str || ''), out = [];
  let v = -1, b = 0, n = 0;
  for (let i = 0; i < s.length; i++) {
    const k = s.charCodeAt(i), c = k < 128 ? B91_DEC[k] : -1;
    if (c < 0) continue;
    if (v < 0) v = c;
    else {
      v += c * 91; b |= v << n; n += (v & 8191) > 88 ? 13 : 14;
      do { out.push(b & 255); b >>= 8; n -= 8; } while (n > 7);
      v = -1;
    }
  }
  if (v >= 0) out.push((b | (v << n)) & 255);
  return Buffer.from(out);
}

function buildSelfExtractingAioHtml(encodedBody) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Dataverse Open Tools</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0%25' stop-color='%23066fcb'/%3E%3Cstop offset='100%25' stop-color='%230e7679'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' rx='14' fill='url(%23g)'/%3E%3Cg fill='%23f59f0c'%3E%3Cpath d='M19 18L5 32l14 14v-4l-10-10 10-10z'/%3E%3Cpath d='M45 18l14 14-14 14v-4l10-10-10-10z'/%3E%3Cpath d='M41 8L18 35.5h12.8L22.5 56 46 28.5H33.2z'/%3E%3C/g%3E%3C/svg%3E"><style>body{margin:0;font-family:Segoe UI,system-ui,sans-serif;background:#1e1e1e;color:#d4d4d4;display:grid;place-items:center;height:100vh;font-size:13px}</style></head><body><div>Loading Dataverse Open Tools...</div><script type="text/plain" id="dvopentools-bundle">DVOTAIO1\n${encodedBody}</` + `script><script>(async()=>{let B='';for(let c=33;c<=126;c++)if(c!==38&&c!==60&&c!==62)B+=String.fromCharCode(c);const D=new Int8Array(128).fill(-1);for(let i=0;i<91;i++)D[B.charCodeAt(i)]=i;const s=document.getElementById('dvopentools-bundle').textContent,r=s.slice(s.indexOf('\\n')+1),o=[];let v=-1,b=0,n=0;for(let i=0;i<r.length;i++){const k=r.charCodeAt(i),c=k<128?D[k]:-1;if(c<0)continue;if(v<0)v=c;else{v+=c*91;b|=v<<n;n+=(v&8191)>88?13:14;do{o.push(b&255);b>>=8;n-=8}while(n>7);v=-1}}if(v>=0)o.push((b|(v<<n))&255);const j=JSON.parse(await new Response(new Blob([new Uint8Array(o)]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()),t='<script type="application/json" id="dvopentools-bundle">'+JSON.stringify({bundleVersion:1,tools:j.t}).replace(/</g,'\\\\u003c')+'</'+'script>',x=j.h.includes('<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->')?j.h.replace('<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->',()=>t):j.h.replace(/<\\/body>/i,()=>t+'</body>');document.open();document.write(x);document.close()})().catch(e=>{document.body.textContent='Failed to load Dataverse Open Tools: '+(e?.message||e)})</` + `script></body></html>\n`;
}

function buildToolsBundle(outPath = '', prefix = 'dvot_', options = {}) {
  const compress = options.compress !== false;
  const includeHost = Boolean(options.includeHost);
  const minify = options.minify !== false;
  const legacyV2 = Boolean(options.legacyV2);
  const manifest = buildToolsManifest(prefix);
  const tableRowsMeta = [];
  const bundledTools = [];
  for (const item of manifest) {
    const fullPath = resolveSafeLocalFile(item.wrName, TOOLS_DIR) || resolveSafeLocalFile(item.wrName, ROOT_DIR);
    if (!fullPath) continue;
    const rawHtml = fs.readFileSync(fullPath, 'utf8');
    bundledTools.push({
      id: item.id,
      wrName: item.wrName,
      html: minify ? minifyHtml(rawHtml) : rawHtml
    });
    tableRowsMeta.push(item);
  }
  const createdAt = new Date().toISOString();
  const bundleTitle = includeHost ? 'Dataverse Open Tools All-in-One' : 'Dataverse Open Tools Complete Bundle';
  let html;

  if (compress && !legacyV2) {
    if (includeHost) {
      const hostSource = fs.readFileSync(path.join(ROOT_DIR, 'dvot_host.html'), 'utf8');
      const hostRaw = minify ? minifyHtml(hostSource) : hostSource;
      const solidDeflate = zlib.deflateRawSync(Buffer.from(JSON.stringify({ h: hostRaw, t: bundledTools }), 'utf8'), { level: 9 });
      html = buildSelfExtractingAioHtml(encodeBase91(solidDeflate));
    } else {
      const def = zlib.deflateRawSync(Buffer.from(JSON.stringify({ tools: bundledTools }), 'utf8'), { level: 9 });
      const scriptTag = `<script type="text/plain" id="dvopentools-bundle">DVOT3\t${bundleTitle}\t${createdAt}\t${bundledTools.length}\n${encodeBase91(def)}</script>`;
      const rowsHtml = tableRowsMeta.map(t =>
        `<tr><td>${escapeHtmlText(t.icon)} ${escapeHtmlText(t.name)}</td><td><code>${escapeHtmlText(t.wrName)}</code></td><td>${escapeHtmlText(t.category)}</td><td>v${escapeHtmlText(t.version)}</td><td>${(t.sizeBytes / 1024).toFixed(1)} KB</td></tr>`
      ).join('\n      ');
      html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Dataverse Open Tools — Bundled Tool Pack (${bundledTools.length} tools)</title>
  <style>body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#1e293b}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style>
</head>
<body>
  <h1>📦 Dataverse Open Tools — Bundled Tool Pack (${bundledTools.length} tools)</h1>
  <p>Upload this single HTML Web Resource alongside <code>dvot_host.html</code> (name starting with <code>dvot_</code>), or import it in the Host via <strong>Load Tool from File</strong>. <strong>Deflate+Base91 compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code>).</p>
  <table>
    <thead><tr><th>Tool</th><th>Source File</th><th>Category</th><th>Version</th><th>Size</th></tr></thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
  ${scriptTag}
</body>
</html>\n`;
    }
  } else {
    let payload;
    if (compress) {
      const innerJson = JSON.stringify({ tools: bundledTools });
      const gzB64 = zlib.gzipSync(Buffer.from(innerJson, 'utf8'), { level: 9 }).toString('base64');
      payload = {
        bundleVersion: 2,
        compression: 'gzip',
        encoding: 'base64',
        name: bundleTitle,
        createdAt,
        toolCount: bundledTools.length,
        data: gzB64
      };
    } else {
      payload = {
        bundleVersion: 1,
        name: bundleTitle,
        createdAt,
        tools: bundledTools
      };
    }
    const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
    const scriptTag = `<script type="application/json" id="dvopentools-bundle">${safeJson}</script>`;
    if (includeHost) {
      const hostSource = fs.readFileSync(path.join(ROOT_DIR, 'dvot_host.html'), 'utf8');
      const hostRaw = minify ? minifyHtml(hostSource) : hostSource;
      if (hostRaw.includes('<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->')) {
        html = hostRaw.replace('<!-- DVOT_ALL_IN_ONE_BUNDLE_SLOT -->', () => scriptTag);
      } else {
        const idx = hostRaw.lastIndexOf('</body>');
        html = idx >= 0 ? `${hostRaw.slice(0, idx)}  ${scriptTag}\n${hostRaw.slice(idx)}` : `${hostRaw}\n${scriptTag}\n`;
      }
    } else {
      const rowsHtml = tableRowsMeta.map(t =>
        `<tr><td>${escapeHtmlText(t.icon)} ${escapeHtmlText(t.name)}</td><td><code>${escapeHtmlText(t.wrName)}</code></td><td>${escapeHtmlText(t.category)}</td><td>v${escapeHtmlText(t.version)}</td><td>${(t.sizeBytes / 1024).toFixed(1)} KB</td></tr>`
      ).join('\n      ');
      const compNote = compress
        ? ' <strong>Gzip-compressed payload</strong> (unpacked automatically by <code>dvot_host.html</code> v2025.11.1+).'
        : '';
      html = `<!DOCTYPE html>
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
  ${scriptTag}
</body>
</html>\n`;
    }
  }

  const defaultName = includeHost ? 'dvot_all_in_one.html' : 'dvot_bundle_all.html';
  const resolvedOut = outPath ? path.resolve(ROOT_DIR, outPath) : path.join(ROOT_DIR, 'dist', defaultName);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, html, 'utf8');
  return { outPath: resolvedOut, count: bundledTools.length, bytes: Buffer.byteLength(html, 'utf8'), compressed: compress, includeHost, minified: minify };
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
async function proxyToDataverse(req, res, opts, reqBodyBuffer, retried = false, onLogDone = null) {
  let token;
  try {
    token = await getBearerToken(opts, retried);
  } catch (err) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Local dev-server token error: ${err.message}` } }));
    if (onLogDone) onLogDone(401, 'api', 'token error');
    return;
  }

  const target = new URL(req.url, opts.envUrl);
  const proxyClient = target.protocol === 'http:' ? http : https;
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

  const proxyReq = proxyClient.request(target, { method: req.method, headers }, proxyRes => {
    // Retry once with refreshed CLI token on 401
    if (proxyRes.statusCode === 401 && !retried) {
      proxyRes.resume();
      void proxyToDataverse(req, res, opts, reqBodyBuffer, true, onLogDone);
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
          const audInfo = cachedToken?.aud ? `, aud: ${cachedToken.aud}` : '';
          const msg = `Dataverse returned HTTP 401 Unauthorized (token source: ${cachedToken?.source || opts.auth}${audInfo}, target: ${opts.envUrl}${wwwAuth}). Run \`az login\` with \`--auth az\` (or set a token in \`dev-server.config.json\`) and click Test & Retry Connection.`;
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
    const detail = err?.message || err?.code || (Array.isArray(err?.errors) && err.errors[0]?.message) || String(err);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Dataverse proxy error: ${detail}` } }));
    } else if (!res.writableEnded) {
      res.destroy();
    }
    if (onLogDone) onLogDone(502, 'error', detail);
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
function createDevServer(opts) {
  return http.createServer((req, res) => {
    const startMs = Date.now();
    const logDone = (status, category = 'static', note = '') =>
      logHttpRequest(opts, req.method, req.url || '/', status, Date.now() - startMs, category, note);

    if (!isLoopbackHost(req.headers['host'])) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'Blocked by local dev-server: Host header must be 127.0.0.1 or localhost.' } }));
      logDone(403, 'error', 'blocked host');
      return;
    }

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

    // 0. Proxy metadata status (non-secret; never exposes tokens)
    if (reqUrl === '/_proxy/status') {
      let targetHost = '';
      try { if (opts.envUrl) targetHost = new URL(opts.envUrl).hostname; } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        readOnly: !!opts.readOnly,
        minSecurityPolicy: opts.minSecurityPolicy || '',
        activeProfile: opts.activeEnvName || '',
        allowedOrigins: opts.allowedOrigins || [],
        targetUrl: opts.envUrl || '',
        targetHost,
        localToolsCount: listLocalToolWebResources().length
      }));
      logDone(200, 'static');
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
      const localFile = resolveServableFile(`tools/${wrName}`) || resolveServableFile(wrName);
      if (localFile) {
        serveFile(res, localFile);
        logDone(200, 'static', 'local');
        return;
      }
      if (opts.envUrl) {
        if (opts.readOnly && req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { message: 'Blocked by local dev-server read-only policy (only GET/HEAD requests are allowed).' } }));
          logDone(403, 'api', 'read-only');
          return;
        }
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => proxyToDataverse(req, res, opts, Buffer.concat(chunks), false, logDone));
        return;
      }
    }

    // 3. /api/data/* -> Proxy to Dataverse with server-side Bearer token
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
        if (!opts.envUrl) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'No target Dataverse environment URL configured (pass --env https://yourorg.crm.dynamics.com).' } }));
          logDone(503, 'api', 'no-env');
          return;
        }
        void proxyToDataverse(req, res, opts, Buffer.concat(chunks), false, logDone);
      });
      return;
    }

    // 4. Other allowlisted project files
    const localFile = resolveServableFile(reqUrl);
    if (localFile) { serveFile(res, localFile); logDone(200, 'static'); return; }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    logDone(404, 'static');
  });
}

/* ─── Entry Point ──────────────────────────────────────────── */
if (require.main === module) {
  (async () => {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`
Dataverse Open Tools — Local Dev Server & Auth Proxy

Usage:
  node dev-server/dev-server.js --env <url|profile> [--config dev-server.config.json] [--port 8787] [--auth auto|clientSecret|az] [--token <jwt>] [--client-id <id> --client-secret <secret>]

Options:
  --env <val>            Target Dataverse org URL or named environment in dev-server.config.json (or set in config JSON)
  --config <path>        Path to JSON environment config (default: ./dev-server.config.json or dev-server/dev-server.config.json)
  --port <num>           Local HTTP port (default: 8787)
  --auth <mode>          Token mode: auto (default: token -> clientSecret -> az), clientSecret, or az (\`az account get-access-token\`)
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
      const res = buildToolsBundle(opts.bundleOut, 'dvot_', { compress: !opts.uncompressed, includeHost: opts.allInOne });
      console.log(`[dev-server] Wrote ${path.relative(ROOT_DIR, res.outPath)} (${res.count} tools, ${(res.bytes / 1024).toFixed(1)} KB, ${res.compressed ? 'gzip' : 'raw'}${res.includeHost ? ', all-in-one' : ''}).`);
      process.exit(0);
    }

    if (!opts.envUrl) {
      console.error('[dev-server] Error: No target Dataverse environment URL configured. Pass --env <url|profile> or set "url" / "defaultEnvironment" in dev-server.config.json.');
      process.exit(1);
    }

    try {
      await getBearerToken(opts);
      console.log(`[dev-server] Server-side Bearer token acquired via ${cachedToken.source} (kept in Node memory only).`);
    } catch (err) {
      console.warn(`[dev-server] Warning: Initial token fetch failed (${err.message}). API calls will retry when requested.`);
    }

    const server = createDevServer(opts);
    server.listen(opts.port, '127.0.0.1', () => {
      const trustSummary = [
        opts.readOnly ? 'READ-ONLY (writes blocked)' : 'Read/Write',
        opts.minSecurityPolicy ? `Floor: ${opts.minSecurityPolicy}` : 'Floor: UI-controlled',
        `Origins: ${opts.allowedOrigins.join(', ')}`
      ].join(' · ');
      console.log(`\n⚡ Dataverse Open Tools Local Server running at: http://127.0.0.1:${opts.port}/dvot_host.html`);
      console.log(`   Mode: Proxying /api/data/* -> ${opts.envUrl}`);
      console.log(`   Trust: ${trustSummary}`);
      console.log(`   Request log: ${opts.logMode} · Local tools auto-discovered: ${listLocalToolWebResources().length}\n`);
    });
  })().catch(err => {
    console.error('[dev-server] Fatal error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  createDevServer,
  listLocalToolWebResources,
  resolveSafeLocalFile,
  resolveServableFile,
  buildToolsManifest,
  buildToolsBundle,
  minifyHtml,
  encodeBase91,
  decodeBase91,
  extractJwtFromOutput,
  decodeJwtPayload,
  validateJwtForDataverse,
  acquireToken
};
