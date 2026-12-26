'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT, 'tools');

const hostHtml = fs.readFileSync(path.join(ROOT, 'dvot_host.html'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, 'manifest.json'), 'utf8'));
const siteMetaPath = path.join(TOOLS_DIR, 'site-meta.json');
const siteMeta = fs.existsSync(siteMetaPath) ? JSON.parse(fs.readFileSync(siteMetaPath, 'utf8')) : null;

// 1. Extract authoritative SHARED_TOOL_CSS variables & dvApi methods from dvot_host.html
const sharedCss = hostHtml.match(/const SHARED_TOOL_CSS = `([\s\S]*?)`;/)[1];
const sharedCssVars = new Set([...sharedCss.matchAll(/--([a-z0-9-]+)\s*:/gi)].map(m => '--' + m[1]));
const dvApiBlock = hostHtml.match(/const dvApi = \{([\s\S]*?)\n\s{8}\};/)[1];
const dvMethods = new Set(['version', 'esc', 'ui']);
for (const m of dvApiBlock.matchAll(/^\s{10}(?:async\s+)?([a-zA-Z0-9_]+)\s*\(/gm)) dvMethods.add(m[1]);

const toolFiles = fs.readdirSync(TOOLS_DIR).filter(f => f.endsWith('.html')).sort();

// 2. Validate JS syntax across host and dev-server.js
{
  const scripts = [...hostHtml.matchAll(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert(scripts.length >= 1, 'dvot_host.html should contain inline <script>');
  for (const s of scripts) new vm.Script(s, { filename: 'dvot_host.html' });
}
new vm.Script(fs.readFileSync(path.join(ROOT, 'dev-server', 'dev-server.js'), 'utf8'), { filename: 'dev-server.js' });
console.log('PASS: Host and dev-server.js JS syntax valid');

// 3. Validate every tool: script syntax, manifest JSON, zero undefined CSS vars, zero unknown DV.*, no top-level sync DV.onReady
for (const f of toolFiles) {
  const rel = path.join('tools', f);
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');

  const scripts = [...txt.matchAll(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert(scripts.length >= 1, `${rel} missing <script>`);
  for (const s of scripts) new vm.Script(s, { filename: rel });

  if (f !== 'dvot_template.html') {
    const mm = txt.match(/<script[^>]+id=["']dvopentools-manifest["'][^>]*>([\s\S]*?)<\/script>/i);
    assert(mm, `${rel} missing dvopentools-manifest`);
    const meta = JSON.parse(mm[1]);
    assert(meta.id && meta.name && meta.category, `${rel} incomplete manifest metadata`);
  }

  const localVars = new Set([...txt.matchAll(/--([a-z0-9-]+)\s*:/gi)].map(m => '--' + m[1]));
  const usedVars = [...txt.matchAll(/var\((--[a-z0-9-]+)/gi)].map(m => m[1]);
  const missingVars = usedVars.filter(v => !sharedCssVars.has(v) && !localVars.has(v));
  assert.strictEqual(missingVars.length, 0, `${rel} uses undefined CSS vars: ${missingVars.join(', ')}`);

  const usedDv = [...new Set([...txt.matchAll(/\bDV\.([a-zA-Z0-9_]+)/g)].map(m => m[1]))];
  const unknownDv = usedDv.filter(m => !dvMethods.has(m));
  assert.strictEqual(unknownDv.length, 0, `${rel} calls unknown DV methods: ${unknownDv.join(', ')}`);

  assert(!/^\s*DV\.onReady\(/m.test(txt), `${rel} uses top-level sync DV.onReady() instead of TOOL_READY / CONTEXT_INIT`);
}
console.log(`PASS: All ${toolFiles.length} tools pass syntax, manifest, CSS token, DV SDK, and bootstrap checks`);

// 4. Exact manifest, site-meta, and optional index.html parity
function canonicalTextBytes(buf) {
  const noBom = (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) ? buf.subarray(3) : buf;
  let crCount = 0;
  for (let i = 0; i < noBom.length - 1; i++) {
    if (noBom[i] === 0x0D && noBom[i + 1] === 0x0A) crCount++;
  }
  return noBom.length - crCount;
}

const hostActualSize = fs.statSync(path.join(ROOT, 'dvot_host.html')).size;
for (const mItem of manifest) {
  const actual = fs.statSync(path.join(TOOLS_DIR, mItem.wrName)).size;
  assert.strictEqual(mItem.sizeBytes, actual, `manifest.json size mismatch for ${mItem.id}: ${mItem.sizeBytes} !== ${actual}`);
}
assert(siteMeta, 'tools/site-meta.json missing (run node dev-server/dev-server.js --build-manifest)');
assert.strictEqual(siteMeta.hostSizeBytes, hostActualSize, `site-meta hostSizeBytes mismatch: ${siteMeta.hostSizeBytes} !== ${hostActualSize}`);
const hostVerMatch = hostHtml.match(/const HOST_VERSION\s*=\s*'([^']+)'/);
assert(hostVerMatch, 'HOST_VERSION missing from dvot_host.html');
assert.strictEqual(siteMeta.hostVersion, hostVerMatch[1], `site-meta hostVersion mismatch: ${siteMeta.hostVersion} !== ${hostVerMatch[1]}`);
assert.strictEqual(siteMeta.toolCount, manifest.length, `site-meta toolCount mismatch: ${siteMeta.toolCount} !== ${manifest.length}`);
for (const d of siteMeta.devServerFiles || []) {
  const actual = canonicalTextBytes(fs.readFileSync(path.join(ROOT, d.path)));
  assert.strictEqual(d.sizeBytes, actual, `site-meta devServerFiles mismatch for ${d.path}: ${d.sizeBytes} !== ${actual}`);
}
console.log(`PASS: ${manifest.length}/${manifest.length} manifest and site-meta exact byte parity`);

// 5. Dev-server header forwarding, bundle gzip compression, JWT validation, & trust/origin enforcement presence
for (const f of ['dev-server/dev-server.js', 'dev-server/Program.cs', 'dev-server/dev-server.ps1']) {
  const txt = fs.readFileSync(path.join(ROOT, f), 'utf8');
  assert(txt.includes('MSCRMCallerID') && txt.includes('CallerObjectId'), `${f} missing impersonation header forwarding`);
  assert(txt.includes('minSecurityPolicy') && txt.includes('allowedOrigins') && /readOnly|ReadOnly/i.test(txt), `${f} missing server-side trust/origin controls`);
  assert(/gzip|GZipStream/i.test(txt) && /uncompressed|Uncompressed/.test(txt), `${f} missing gzip / --uncompressed bundle support`);
  assert(/ValidateJwtForDataverse|Validate-JwtForDataverse|validateJwtForDataverse/.test(txt), `${f} missing JWT audience/expiry validation`);
  assert(txt.includes('az account get-access-token') && /--token|-Token/.test(txt) && txt.includes('client_credentials') && /--client-id|-ClientId/.test(txt), `${f} missing token / clientSecret / az auth support`);
  assert(!/TryPac|tryPac|Resolve-PacExecutable|Detect-PacOrgUrl|DetectPacOrgUrl|detectPacOrgUrl|tryEnv|TryEnv|DV_CONFIG|DV_ENV_URL|DV_AUTH_MODE|DV_TOKEN|DV_LOG_MODE|DV_READ_ONLY|DV_SECURITY_POLICY|DV_ALLOW_ORIGINS|localOnly|local-only|LocalOnly|syncIndexHtml|--with-host|--no-compress|--tenant-id|bearerToken|ParseBoolEnv|parseBoolEnv/.test(txt) && !txt.includes('microsoft-isvexptools.powerplatform-vscode'), `${f} still contains removed PAC, DV_*, localOnly, or legacy alias bloat`);
  assert(txt.includes('dvot_all_in_one.html') && /--build-all-in-one|-BuildAllInOne/.test(txt), `${f} missing All-in-One bundle option`);
}
const psTxt = fs.readFileSync(path.join(ROOT, 'dev-server', 'dev-server.ps1'), 'utf8');
assert(!/[^\x00-\x7F]/.test(psTxt.replace(/^\uFEFF/, '')), 'dev-server/dev-server.ps1 contains non-ASCII characters (unsafe on Windows PowerShell 5.1 without BOM)');
const sampleBytes = Buffer.from('abc\ndef\n', 'utf8');
const sampleBomCrlf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('abc\r\ndef\r\n', 'utf8')]);
assert.strictEqual(canonicalTextBytes(sampleBomCrlf), canonicalTextBytes(sampleBytes), 'canonicalTextBytes must ignore UTF-8 BOM and CRLF');
console.log('PASS: All 3 dev-servers include MSCRMCallerID, CallerObjectId, gzip bundle compression, All-in-One build, JWT validation, and trust/origin controls');

// 6. Boot & CONTEXT_INIT smoke test across newest 9 tools
class FakeEl {
  constructor(id = '') {
    this.id = id; this.value = ''; this.checked = false; this.disabled = false;
    this.textContent = ''; this.innerHTML = ''; this.style = {}; this.dataset = {}; this.listeners = {}; this.options = [];
    this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  }
  addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  appendChild() {}
}

const recentTools = [
  'tools/dvot_personalviews.html',
  'tools/dvot_sql.html',
  'tools/dvot_advancedfind.html',
  'tools/dvot_recordinspector.html',
  'tools/dvot_accesschecker.html',
  'tools/dvot_customapi.html',
  'tools/dvot_solutioninspector.html',
  'tools/dvot_appsitemap.html',
  'tools/dvot_dataimporter.html',
  'tools/dvot_flowstatediff.html',
  'tools/dvot_teamchanges.html',
  'tools/dvot_powerplatformapi.html',
  'tools/dvot_rowcounter.html',
  'tools/dvot_schemabrowser.html',
  'tools/dvot_plugins.html',
  'tools/dvot_wrmanager.html',
  'tools/dvot_processchain.html',
  'tools/dvot_flowschedules.html'
];

(async () => {
  for (const rel of recentTools) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const script = html.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const els = new Map();
    const handlers = [];
    const posted = [];
    const fetches = [];
    const mem = new Map();
    const ctx = {
      console, Math, Date, Map, Set, Promise, Uint8Array,
      Blob: function() {},
      URL: { createObjectURL() { return ''; }, revokeObjectURL() {} },
      encodeURIComponent, decodeURIComponent,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      location: { origin: 'https://org.crm.dynamics.com' },
      DOMParser: class { parseFromString() { return { querySelector: () => null, querySelectorAll: () => [] }; } },
      XMLSerializer: class { serializeToString() { return '<fetch/>'; } },
      document: {
        body: new FakeEl('body'),
        getElementById: id => (els.has(id) ? els.get(id) : (els.set(id, new FakeEl(id)), els.get(id))),
        createElement: () => { const el = new FakeEl(); el.querySelector = () => new FakeEl(); return el; },
        querySelectorAll: () => [],
        addEventListener() {}
      },
      DV: {
        esc: s => String(s ?? ''),
        notify() {}, copyText: async () => {}, exportCsv() {}, exportJson() {}, openTool() {}, setTitle() {},
        ui: { empty: s => s, error: s => s },
        store: () => ({ type: 'memory', get: (k, d = null) => (mem.has(k) ? mem.get(k) : d), set: (k, v) => mem.set(k, v) }),
        getEntityMap: async () => new Map([['account', { logicalName: 'account', entitySetName: 'accounts', displayName: 'Account', primaryId: 'accountid', primaryName: 'name' }]]),
        resolveEntitySet: async n => `${n}s`,
        fetchAll: async p => { fetches.push(p); return []; },
        fetchBatch: async p => { fetches.push(p); return { value: [] }; },
        async fetch(p) { fetches.push(p); return { value: [] }; }
      }
    };
    ctx.window = ctx;
    ctx.parent = { postMessage: msg => posted.push(msg) };
    ctx.addEventListener = (ev, fn) => { if (ev === 'message') handlers.push(fn); };

    vm.runInNewContext(script, ctx);
    assert(posted.some(m => m.type === 'TOOL_READY'), `${rel} must post TOOL_READY`);
    for (const fn of handlers) {
      await fn({ origin: 'https://org.crm.dynamics.com', data: { source: 'dvopentools-host', type: 'CONTEXT_INIT', payload: { environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2' } } });
    }
  }
  console.log(`PASS: All ${recentTools.length} recent tools complete TOOL_READY -> CONTEXT_INIT handshake`);

  // 7. Host multi-tab & browser document.title sync checks
  const hostScript = hostHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1].replace(/\n\s*init\(\);\s*$/, '\n');
  const hostEls = new Map();
  const hostFrames = [];
  class HostEl extends FakeEl {
    constructor(id = '') { super(id); this.children = []; }
    appendChild(c) { this.children.push(c); hostFrames.push(c); }
    insertBefore(c) { this.children.push(c); }
    remove() { const i = hostFrames.indexOf(this); if (i >= 0) hostFrames.splice(i, 1); }
  }
  const hostDoc = {
    title: 'Dataverse Open Tools',
    documentElement: { dataset: {} },
    getElementById: id => (hostEls.has(id) ? hostEls.get(id) : (hostEls.set(id, new HostEl(id)), hostEls.get(id))),
    createElement: () => new HostEl(),
    querySelectorAll: sel => (sel === '.tool-frame' ? hostFrames : []),
    querySelector: sel => {
      const m = sel.match(/data-tab-id="([^"]+)"/);
      return m ? hostFrames.find(f => f.dataset.tabId === m[1]) || null : null;
    },
    addEventListener() {}
  };
  const hostCtx = vm.createContext({
    console, Math, Date, Map, Set, Promise, URLSearchParams, Blob, Response,
    DecompressionStream, CompressionStream, TextEncoder, Uint8Array,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    DOMParser: class {
      parseFromString(htmlStr) {
        const m = String(htmlStr || '').match(/<script[^>]+id=["']dvopentools-bundle["'][^>]*>([\s\S]*?)<\/script>/i);
        return {
          getElementById: id => (id === 'dvopentools-bundle' && m ? { textContent: m[1] } : null)
        };
      }
    },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimeout: () => 1, clearTimeout() {},
    location: { origin: 'https://org.crm.dynamics.com', protocol: 'https:', hostname: 'org.crm.dynamics.com', search: '' },
    document: hostDoc,
    navigator: { clipboard: { writeText: async () => {} } },
    addEventListener() {},
    assert
  });
  hostCtx.window = hostCtx;
  vm.runInContext(hostScript, hostCtx);
  await vm.runInContext(`(async () => {
    S.tools = [{ id: 'sql-query', name: 'SQL Query', icon: '🗄️', category: 'Query', wrName: 'dvot_sql.html' }];
    const t1 = await openTool('sql-query');
    assert.strictEqual(S.tabs.length, 1);
    assert.strictEqual(document.title, 'SQL Query — Dataverse Open Tools');

    const t1Again = await openTool('sql-query');
    assert.strictEqual(t1Again, t1);
    assert.strictEqual(S.tabs.length, 1);

    const t2 = await openTool('sql-query', { table: 'account' }, { newTab: true });
    assert.notStrictEqual(t2, t1);
    assert.strictEqual(S.tabs.length, 2);
    assert.strictEqual(S.tabs[1].name, 'SQL Query #2');
    assert.strictEqual(document.title, 'SQL Query #2 — Dataverse Open Tools');
    assert.deepStrictEqual(S.launchPayloads[t2], { table: 'account' });

    const t3 = await duplicateTab(t1);
    assert.strictEqual(S.tabs.length, 3);
    assert.strictEqual(S.tabs[2].name, 'SQL Query #3');
    assert.strictEqual(document.title, 'SQL Query #3 — Dataverse Open Tools');

    updateTabTitle(t3, 'SQL — 5 rows');
    assert.strictEqual(document.title, 'SQL — 5 rows — Dataverse Open Tools');
    updateTabTitle(t1, 'SQL — 99 rows');
    assert.strictEqual(document.title, 'SQL — 5 rows — Dataverse Open Tools');

    activate(t1);
    assert.strictEqual(document.title, 'SQL — 99 rows — Dataverse Open Tools');

    reloadTab(t1);
    assert.strictEqual(S.tabs.find(t => t.tabId === t1).name, 'SQL Query');
    assert.strictEqual(document.title, 'SQL Query — Dataverse Open Tools');

    const f1 = openFileTool('<html></html>', { id: 'custom-local', name: 'Local Tool', icon: '📂' });
    const f2 = await duplicateTab(f1);
    assert.strictEqual(S.tabs.find(t => t.tabId === f2).name, 'Local Tool #2');
    assert.strictEqual(document.title, 'Local Tool #2 — Dataverse Open Tools');

    for (const id of [t1, t2, t3, f1, f2]) closeTab(id);
    assert.strictEqual(S.tabs.length, 0);
    assert.strictEqual(document.title, 'Dataverse Open Tools');

    // Policy floor clamping & Read-Only client guard
    assert.strictEqual(clampPolicyToFloor('AUDIT', 'SAFE'), 'SAFE');
    assert.strictEqual(clampPolicyToFloor('SAFE', 'STRICT'), 'STRICT');
    assert.strictEqual(clampPolicyToFloor('STRICT', 'SAFE'), 'STRICT');
    S.proxyReadOnly = true;
    const roBlocked = await evaluateSecurityGateway({ tabId: 'ro1', reqId: 'r1', method: 'POST', displayPath: '/accounts', url: 'https://org/accounts' });
    assert.strictEqual(roBlocked, false);
    S.proxyReadOnly = false;

    // Batch approval covers only the exact calls shown in the dialog, and only until released
    const id1 = '11111111-1111-1111-1111-111111111111', id2 = '22222222-2222-2222-2222-222222222222', id3 = '33333333-3333-3333-3333-333333333333';
    const p1 = '/accounts(' + id1 + ')', p2 = '/accounts(' + id2 + ')';
    const inp = document.getElementById('batch-input');
    S.cfg.securityPolicy = 'SAFE';
    let run = requestBatchApproval('b1', { method: 'PATCH', paths: [p1, p2], body: '{"a": 1}' });
    assert.strictEqual(document.getElementById('batch-phrase').textContent, 'UPDATE 2 accounts');
    inp.value = 'UPDATE 1 accounts'; finishBatchApproval(true);
    assert(S.pendingBatch && !S.batchGrants.has('b1'), 'Wrong phrase must not approve');
    inp.value = 'UPDATE 2 accounts'; finishBatchApproval(true);
    const grant = await run;
    assert.strictEqual(isBatchApproved('b1', 'PATCH', p1, {}, { a: 1 }), true);
    assert.strictEqual(await evaluateSecurityGateway({ tabId: 'b1', reqId: 'g1', method: 'PATCH', displayPath: p2, url: p2, body: { a: 1 } }), true);
    assert.strictEqual(isBatchApproved('b2', 'PATCH', p1, {}, { a: 1 }), false, 'Other tab');
    assert.strictEqual(isBatchApproved('b1', 'DELETE', p1, {}, { a: 1 }), false, 'Other method');
    assert.strictEqual(isBatchApproved('b1', 'PATCH', '/accounts(' + id3 + ')', {}, { a: 1 }), false, 'Other record');
    assert.strictEqual(isBatchApproved('b1', 'PATCH', p1, {}, { a: 2 }), false, 'Other payload');
    assert.strictEqual(isBatchApproved('b1', 'PATCH', p1, { MSCRMCallerID: id3 }, { a: 1 }), false, 'Impersonation');
    S.cfg.securityPolicy = 'STRICT';
    const strictCall = evaluateSecurityGateway({ tabId: 'b1', reqId: 'g2', method: 'PATCH', displayPath: p1, url: p1, body: { a: 1 } });
    assert.strictEqual(S.pendingApprovals.length, 1, 'Zero Trust still prompts for each call');
    S.pendingApprovals.shift().resolve(false);
    assert.strictEqual(await strictCall, false);
    S.cfg.securityPolicy = 'SAFE';
    grant.release();
    assert.strictEqual(isBatchApproved('b1', 'PATCH', p1, {}, { a: 1 }), false, 'Released');
    run = requestBatchApproval('b1', { method: 'DELETE', paths: [p1] });
    finishBatchApproval(false);
    assert.strictEqual(await run, null);
    assert.throws(() => requestBatchApproval('b1', { method: 'POST', paths: [p1] }));
    assert.throws(() => requestBatchApproval('b1', { method: 'DELETE', paths: [p1, '/contacts(' + id2 + ')'] }));
    assert.throws(() => requestBatchApproval('b1', { method: 'DELETE', paths: ['/accounts'] }));
    // Non-JSON body must render raw instead of throwing, and Retry-After supports numeric caps + HTTP-date
    run = requestBatchApproval('b1', { method: 'PATCH', paths: [p1], body: 'not-json' });
    assert.strictEqual(document.getElementById('batch-body').textContent, 'not-json');
    finishBatchApproval(false);
    await run;
    assert.strictEqual(parseRetryAfterMs('3'), 3000);
    assert.strictEqual(parseRetryAfterMs('9999'), 120000);
    assert(parseRetryAfterMs(new Date(Date.now() + 5000).toUTCString()) > 0);
    assert.strictEqual(parseRetryAfterMs('invalid'), 0);
  })()`, hostCtx);
  console.log('PASS: Host multi-tab, browser document.title sync, and policy floor checks');
  console.log('PASS: Batch approval needs the typed phrase and covers only the exact calls shown');

  // 8. Dev-server.js CLI/JSON trust parsing & HTTP enforcement checks
  const ds = require(path.join(ROOT, 'dev-server', 'dev-server.js'));
  const parsedRo = ds.parseArgs(['--config', path.join(ROOT, 'dev-server', 'dev-server.config.example.json'), '--env', 'prod']);
  assert.strictEqual(parsedRo.readOnly, true);
  assert.strictEqual(parsedRo.minSecurityPolicy, 'STRICT');
  assert(parsedRo.allowedOrigins.includes('https://dataverseopentools.github.io'));

  const parsedCli = ds.parseArgs(['--config', path.join(ROOT, 'dev-server', 'dev-server.config.example.json'), '--env', 'dev', '--read-only', '--policy', 'strict', '--allow-origin', 'https://custom.example']);
  assert.strictEqual(parsedCli.readOnly, true);
  assert.strictEqual(parsedCli.minSecurityPolicy, 'STRICT');
  assert.deepStrictEqual(parsedCli.allowedOrigins, ['https://custom.example']);

  const http = require('http');
  const testSrv = ds.createDevServer({
    envUrl: 'https://org.crm.dynamics.com',
    port: 0,
    auth: 'auto',
    logMode: 'quiet',
    readOnly: true,
    minSecurityPolicy: 'STRICT',
    activeEnvName: 'prod',
    allowedOrigins: ['https://dataverseopentools.github.io']
  });
  await new Promise((resolve, reject) => testSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
  const addr = testSrv.address();
  const reqHttp = (method, p, hdrs = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path: p, headers: hdrs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });
  try {
    const stRes = await reqHttp('GET', '/_proxy/status', { Origin: 'https://dataverseopentools.github.io' });
    assert.strictEqual(stRes.status, 200);
    assert.strictEqual(stRes.headers['access-control-allow-origin'], 'https://dataverseopentools.github.io');
    const stJson = JSON.parse(stRes.body);
    assert.strictEqual(stJson.readOnly, true);
    assert.strictEqual(stJson.minSecurityPolicy, 'STRICT');

    const badOrigin = await reqHttp('GET', '/_proxy/status', { Origin: 'https://evil.example' });
    assert.strictEqual(badOrigin.status, 403);
    assert.strictEqual(badOrigin.headers['access-control-allow-origin'], undefined);

    const blockedWrite = await reqHttp('POST', '/api/data/v9.2/accounts', { Origin: 'https://dataverseopentools.github.io' });
    assert.strictEqual(blockedWrite.status, 403);
    assert(JSON.parse(blockedWrite.body).error.message.includes('read-only'));

    // Runs against the real repo: a tracked file outside the allowlist, and a foreign Host, are refused
    assert.strictEqual((await reqHttp('GET', '/README.md')).status, 404);
    assert.strictEqual((await reqHttp('GET', '/tools/dvot_sql.html')).status, 200);
    assert.strictEqual(ds.resolveServableFile('/dev-server/dev-server.config.json'), null);
    assert.strictEqual((await reqHttp('GET', '/_proxy/status', { Host: 'evil.example' })).status, 403);
  } finally {
    await new Promise(resolve => testSrv.close(resolve));
  }
  console.log('PASS: dev-server.js JSON/CLI trust config, origin allowlist (403), and readOnly (403) HTTP checks');

  // 9. Flow State Diff 3-pass matcher unit test
  const diffToolHtml = fs.readFileSync(path.join(ROOT, 'tools/dvot_flowstatediff.html'), 'utf8');
  const diffScript = diffToolHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
  const diffEls = new Map();
  const diffCtx = {
    console, Math, Date, Map, Set, Promise, FileReader: function() {},
    Blob: function() {}, URL: { createObjectURL() { return ''; }, revokeObjectURL() {} },
    location: { origin: 'https://org.crm.dynamics.com' },
    document: {
      getElementById: id => (diffEls.has(id) ? diffEls.get(id) : (diffEls.set(id, new FakeEl(id)), diffEls.get(id))),
      createElement: () => new FakeEl(),
      querySelectorAll: () => [],
      addEventListener() {}
    },
    DV: {
      esc: s => String(s ?? ''),
      notify() {}, copyText: async () => {}, exportCsv() {}, exportJson() {}, setTitle() {},
      store: () => ({ get: (_, d = null) => d, set() {} }),
      fetchAll: async () => [], async fetch() { return { value: [] }; }
    }
  };
  diffCtx.window = diffCtx;
  diffCtx.parent = { postMessage() {} };
  diffCtx.addEventListener = () => {};
  vm.createContext(diffCtx);
  vm.runInContext(diffScript, diffCtx);
  diffCtx.loadSampleDiff();
  const res = vm.runInContext('diffRows', diffCtx);
  assert.strictEqual(res.filter(r => r.isRegression).length, 2, 'Expected 2 Turned Off regressions (direct + replaced same-name)');
  assert(res.some(r => r.replaced && r.isRegression && r.before.name === 'Case Escalation Notifier'), 'Replaced same-name regression detected');
  assert(res.some(r => r.renamed && r.after.name === 'Notify Account Manager (v2)'), 'Renamed flow matched by workflowid');
  assert(res.some(r => r.primary === 'TURNED_ON' && r.after.name === 'Nightly Invoice Cleanup'), 'Activation detected');
  assert(res.some(r => r.primary === 'ADDED' && r.after.name === 'Quote PDF Generator'), 'Added flow detected');
  assert(res.some(r => r.primary === 'REMOVED' && r.before.name === 'Legacy Lead Assignment'), 'Removed flow detected');
  assert(res.some(r => r.primary === 'UNCHANGED' && r.after.name === 'Opportunity Approval Flow'), 'Unchanged flow matched');
  const norm = diffCtx.normalizeImportedSnapshot({ value: [{ workflowid: '{AAA}', name: 'Test', statecode: 1 }] }, 'odata.json');
  assert.strictEqual(norm.flows[0].workflowid, 'aaa');
  assert.strictEqual(norm.flows[0].statecode, 1);
  console.log('PASS: Flow State Diff 3-pass semantic diff (On->Off, Renamed, Replaced Same-Name, Added, Removed)');

  // 10. Base91 roundtrip, Deflate+Base91 bundle (v3), gzip (v2) compat, & raw (v1) roundtrip via host parseBundlePayload()
  const tmpGz = path.join(os.tmpdir(), `dvot_test_gz_${process.pid}.html`);
  const tmpV2 = path.join(os.tmpdir(), `dvot_test_v2_${process.pid}.html`);
  const tmpRaw = path.join(os.tmpdir(), `dvot_test_raw_${process.pid}.html`);
  try {
    // Base91 arbitrary byte length roundtrip (including 0..16 edge boundaries)
    for (const len of [0, 1, 2, 3, 7, 13, 14, 15, 255, 2048]) {
      const buf = Buffer.alloc(len);
      for (let i = 0; i < len; i++) buf[i] = (i * 73 + 19) & 255;
      const enc = ds.encodeBase91(buf);
      assert(!/[<>&\s]/.test(enc), `Base91 must exclude < > & whitespace (len=${len})`);
      assert.deepStrictEqual(ds.decodeBase91(enc), buf, `Base91 roundtrip failed at len=${len}`);
    }

    const gzMeta = ds.buildToolsBundle(tmpGz, 'dvot_', { compress: true });
    const v2Meta = ds.buildToolsBundle(tmpV2, 'dvot_', { compress: true, legacyV2: true });
    const rawMeta = ds.buildToolsBundle(tmpRaw, 'dvot_', { compress: false, minify: false });
    assert.strictEqual(gzMeta.count, manifest.length);
    assert.strictEqual(rawMeta.count, manifest.length);
    assert(gzMeta.bytes < rawMeta.bytes * 0.30, `Expected v3 Deflate+Base91 bundle < 30% of raw (${gzMeta.bytes} vs ${rawMeta.bytes})`);
    assert(gzMeta.bytes < v2Meta.bytes, `Expected v3 Deflate+Base91 (${gzMeta.bytes}) < v2 gzip+Base64 (${v2Meta.bytes})`);

    const gzHtml = fs.readFileSync(tmpGz, 'utf8');
    const v2Html = fs.readFileSync(tmpV2, 'utf8');
    const rawHtml = fs.readFileSync(tmpRaw, 'utf8');
    const v3TagMatch = gzHtml.match(/<script\s+type="text\/plain"\s+id="dvopentools-bundle">([\s\S]*?)<\/script>/);
    assert(v3TagMatch && v3TagMatch[1].startsWith('DVOT3\t'), 'Missing DVOT3 Deflate+Base91 payload');
    const v2JsonMatch = v2Html.match(/<script[^>]+id="dvopentools-bundle"[^>]*>([\s\S]*?)<\/script>/);
    assert(v2JsonMatch && JSON.parse(v2JsonMatch[1]).bundleVersion === 2, 'Expected legacy v2 gzip envelope');

    hostCtx.__testV3Html = gzHtml;
    hostCtx.__testV2Html = v2Html;
    hostCtx.__testRawHtml = rawHtml;
    hostCtx.__testV3Inner = v3TagMatch[1];
    hostCtx.__testV2Json = v2JsonMatch[1];
    hostCtx.__expectedRcRawHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_rowcounter.html'), 'utf8');
    hostCtx.__expectedRcHtml = ds.minifyHtml(hostCtx.__expectedRcRawHtml);
    hostCtx.__expectedEtHtml = ds.minifyHtml(fs.readFileSync(path.join(TOOLS_DIR, 'dvot_envtimeline.html'), 'utf8'));

    const gzItems = await vm.runInContext(`(async () => {
      const gzItems = await parseBundlePayload(__testV3Html);
      const v2Items = await parseBundlePayload(__testV2Html);
      const rawItems = await parseBundlePayload(__testRawHtml);
      const innerItems = await parseBundlePayload(__testV3Inner);
      const jsonItems = await parseBundlePayload(__testV2Json);
      assert(Array.isArray(gzItems) && gzItems.length === ${manifest.length}, 'v3 items count mismatch');
      assert(Array.isArray(v2Items) && v2Items.length === ${manifest.length}, 'v2 items count mismatch');
      assert(Array.isArray(rawItems) && rawItems.length === ${manifest.length}, 'v1 raw items count mismatch');
      assert(Array.isArray(innerItems) && innerItems.length === ${manifest.length}, 'v3 raw header count mismatch');
      assert(Array.isArray(jsonItems) && jsonItems.length === ${manifest.length}, 'v2 JSON count mismatch');

      const gzRc = gzItems.find(t => t.id === 'row-counter');
      const v2Rc = v2Items.find(t => t.id === 'row-counter');
      const rawRc = rawItems.find(t => t.id === 'row-counter');
      const gzEt = gzItems.find(t => t.id === 'env-timeline');
      assert(!('description' in gzRc) && !('name' in gzRc), 'Minified bundle payload should omit duplicated manifest fields');
      const rcDesc = bundleEntryToToolDesc(gzRc);
      assert.strictEqual(rcDesc.name, 'Table Stats & Storage', 'Host must hydrate name from embedded manifest');
      assert.strictEqual(rcDesc.category, 'Data', 'Host must hydrate category from embedded manifest');
      assert.strictEqual(gzRc.html, __expectedRcHtml, 'row-counter minified HTML v3 roundtrip mismatch');
      assert.strictEqual(v2Rc.html, __expectedRcHtml, 'row-counter minified HTML v2 compat mismatch');
      assert.strictEqual(rawRc.html, __expectedRcRawHtml, 'row-counter raw HTML roundtrip mismatch');
      assert.strictEqual(gzEt.html, __expectedEtHtml, 'env-timeline minified HTML v3 roundtrip mismatch');

      // Browser CompressionStream('deflate-raw') & ('gzip') -> Host parseBundlePayload interop
      const cs = new CompressionStream('deflate-raw');
      const stream = new Blob([new TextEncoder().encode(JSON.stringify({ tools: [rawRc] }))]).stream().pipeThrough(cs);
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      const v3Env = JSON.stringify({ bundleVersion: 3, compression: 'deflate-raw', encoding: 'base64', data: (() => { let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return btoa(s); })() });
      const csItems = await parseBundlePayload(v3Env);
      assert.strictEqual(csItems.length, 1);
      assert.strictEqual(csItems[0].html, __expectedRcRawHtml, 'CompressionStream deflate-raw -> DecompressionStream mismatch');
      return gzItems;
    })()`, hostCtx);

    for (const gt of gzItems) {
      for (const sm of gt.html.matchAll(/<script\b(?![^>]*application\/json)[^>]*>([\s\S]*?)<\/script>/gi)) {
        new vm.Script(sm[1], { filename: `min:${gt.wrName}` });
      }
    }

    console.log(`PASS: Deflate+Base91 bundle (v3: ${(gzMeta.bytes / 1024).toFixed(1)} KB vs v2: ${(v2Meta.bytes / 1024).toFixed(1)} KB, raw: ${(rawMeta.bytes / 1024).toFixed(1)} KB) exact roundtrip verified`);
  } finally {
    try { fs.unlinkSync(tmpGz); } catch {}
    try { fs.unlinkSync(tmpV2); } catch {}
    try { fs.unlinkSync(tmpRaw); } catch {}
  }

  // 11. JWT audience/expiry validation & clear 401 diagnostics
  const makeFakeJwt = claims => {
    const enc = obj => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}.sig`;
  };
  const futExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 120;

  assert.strictEqual(
    ds.extractJwtFromOutput(`\x1b[32mAccess token:\x1b[0m ${makeFakeJwt({ aud: 'https://org.crm.dynamics.com', exp: futExp })}\n`),
    makeFakeJwt({ aud: 'https://org.crm.dynamics.com', exp: futExp })
  );
  assert.strictEqual(ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://org.crm.dynamics.com/', exp: futExp }), 'https://org.crm.dynamics.com', 'az account get-access-token').ok, true);
  assert.strictEqual(ds.validateJwtForDataverse(makeFakeJwt({ aud: ['00000007-0000-0000-c000-000000000000'], exp: futExp }), 'https://org.crm.dynamics.com', 'az account get-access-token').ok, true);

  const ppMismatch = ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: futExp }), 'https://org.crm.dynamics.com', 'config token');
  assert.strictEqual(ppMismatch.ok, false);
  assert(ppMismatch.reason.includes('--auth az') && ppMismatch.reason.includes('api.powerplatform.com'), `Unexpected mismatch reason: ${ppMismatch.reason}`);

  const orgMismatch = ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://other.crm.dynamics.com', exp: futExp }), 'https://org.crm.dynamics.com', 'config token');
  assert.strictEqual(orgMismatch.ok, false);

  const expFail = ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://org.crm.dynamics.com', exp: pastExp }), 'https://org.crm.dynamics.com', 'az account get-access-token');
  assert.strictEqual(expFail.ok, false);
  assert(expFail.reason.includes('expired'));

  // Unsupported --auth modes (e.g. pac, env, config, bogus) should fail cleanly with 401; missing --env must fail fast at CLI startup
  const { execFileSync } = require('child_process');
  const tmpEmptyCfg = path.join(os.tmpdir(), `dvot_empty_${process.pid}.json`);
  fs.writeFileSync(tmpEmptyCfg, '{}', 'utf8');
  try {
    let exitedNonZero = false;
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'dev-server', 'dev-server.js'), '--config', tmpEmptyCfg], { stdio: 'pipe' });
    } catch (e) {
      exitedNonZero = e.status === 1 && /No target Dataverse environment URL configured/i.test(String(e.stderr || ''));
    }
    assert(exitedNonZero, 'Expected dev-server.js without --env or config URL to exit 1 cleanly');
  } finally {
    try { fs.unlinkSync(tmpEmptyCfg); } catch {}
  }

  for (const invalidAuth of ['pac', 'env', 'config', 'bogus']) {
    const invalidSrv = ds.createDevServer({
      envUrl: 'https://org.crm.dynamics.com',
      port: 0,
      auth: invalidAuth,
      logMode: 'quiet',
      readOnly: false,
      allowedOrigins: ['http://127.0.0.1']
    });
    await new Promise((resolve, reject) => invalidSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
    try {
      const rInvalid = await reqHttpOn(invalidSrv.address().port, 'GET', '/api/data/v9.2/WhoAmI');
      assert.strictEqual(rInvalid.status, 401);
      const invalidMsg = JSON.parse(rInvalid.body).error.message;
      assert(invalidMsg.includes('Unsupported auth mode') && invalidMsg.includes('auto, clientSecret, az'), `Unexpected ${invalidAuth} error msg: ${invalidMsg}`);
    } finally {
      await new Promise(resolve => invalidSrv.close(resolve));
    }
  }

  // HTTP 401 diagnostic check when token audience mismatches target Dataverse URL (configToken fallback & cliToken override)
  const badAudSrv = ds.createDevServer({
    envUrl: 'https://org.crm.dynamics.com',
    port: 0,
    auth: 'auto',
    configToken: makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: futExp }),
    logMode: 'quiet',
    readOnly: false,
    allowedOrigins: ['http://127.0.0.1']
  });
  await new Promise((resolve, reject) => badAudSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
  const badAddr = badAudSrv.address();
  try {
    const r401 = await reqHttpOn(badAddr.port, 'GET', '/api/data/v9.2/WhoAmI');
    assert.strictEqual(r401.status, 401);
    const bodyMsg = JSON.parse(r401.body).error.message;
    assert(bodyMsg.includes('audience') && bodyMsg.includes('--auth az'), `Expected actionable 401 message, got: ${bodyMsg}`);
  } finally {
    await new Promise(resolve => badAudSrv.close(resolve));
  }

  // CLI --token must override config.json token fallback
  const cliTokSrv = ds.createDevServer({
    envUrl: 'https://org.crm.dynamics.com',
    port: 0,
    auth: 'auto',
    cliToken: makeFakeJwt({ aud: 'https://other.crm.dynamics.com', exp: futExp }),
    configToken: makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: futExp }),
    logMode: 'quiet',
    readOnly: false,
    allowedOrigins: ['http://127.0.0.1']
  });
  await new Promise((resolve, reject) => cliTokSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
  try {
    const rCli = await reqHttpOn(cliTokSrv.address().port, 'GET', '/api/data/v9.2/WhoAmI');
    assert.strictEqual(rCli.status, 401);
    const cliMsg = JSON.parse(rCli.body).error.message;
    assert(cliMsg.includes('CLI --token') && cliMsg.includes('other.crm.dynamics.com'), `Expected CLI --token precedence, got: ${cliMsg}`);
  } finally {
    await new Promise(resolve => cliTokSrv.close(resolve));
  }

  // clientSecret validation & OAuth client_credentials flow with auto tenant discovery + Bearer priority
  await assert.rejects(
    () => ds.acquireToken({ envUrl: 'https://org.crm.dynamics.com', auth: 'auto', clientId: 'only-id', clientSecret: '' }),
    /Both `clientId` and `clientSecret` are required/
  );
  await assert.rejects(
    () => ds.acquireToken({ envUrl: 'https://org.crm.dynamics.com', auth: 'clientSecret', clientId: '', clientSecret: 'only-sec' }),
    /Both `clientId` and `clientSecret` are required/
  );

  let tokenPostBody = '';
  const mockDv = http.createServer((req, res) => {
    const u = (req.url || '').split('?')[0];
    if (req.method === 'GET' && u === '/api/data/v9.2/') {
      res.writeHead(401, {
        'WWW-Authenticate': `Bearer authorization_uri=http://127.0.0.1:${mockDv.address().port}/tenant-123/oauth2/authorize`
      });
      res.end('');
      return;
    }
    if (req.method === 'POST' && u === '/tenant-123/oauth2/v2.0/token') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        tokenPostBody = Buffer.concat(chunks).toString('utf8');
        const mockBase = `http://127.0.0.1:${mockDv.address().port}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: makeFakeJwt({ aud: mockBase, exp: futExp }) }));
      });
      return;
    }
    if (req.method === 'GET' && u === '/api/data/v9.2/WhoAmI') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ UserId: '00000000-0000-0000-0000-000000000001' }));
      return;
    }
    res.writeHead(404);
    res.end('');
  });
  await new Promise((resolve, reject) => mockDv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
  try {
    const mockBase = `http://127.0.0.1:${mockDv.address().port}`;
    // Bearer token must take priority over clientSecret in auto mode
    const tokFirst = await ds.acquireToken({
      envUrl: mockBase,
      auth: 'auto',
      cliToken: makeFakeJwt({ aud: mockBase, exp: futExp }),
      clientId: 'app-id-1',
      clientSecret: 'app-secret-1'
    });
    assert.strictEqual(tokFirst.source, 'CLI --token');
    assert.strictEqual(tokenPostBody, '', 'Bearer token priority should skip clientSecret exchange');

    // clientSecret flow should auto-discover tenant from WWW-Authenticate and proxy Dataverse API
    const csSrv = ds.createDevServer({
      envUrl: mockBase,
      port: 0,
      auth: 'auto',
      clientId: 'app-id-1',
      clientSecret: 'app-secret-1',
      logMode: 'quiet',
      readOnly: false,
      allowedOrigins: ['http://127.0.0.1']
    });
    await new Promise((resolve, reject) => csSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
    try {
      const rCs = await reqHttpOn(csSrv.address().port, 'GET', '/api/data/v9.2/WhoAmI');
      assert.strictEqual(rCs.status, 200);
      assert(tokenPostBody.includes('grant_type=client_credentials') && tokenPostBody.includes('client_id=app-id-1') && tokenPostBody.includes('client_secret=app-secret-1'), `Unexpected token form body: ${tokenPostBody}`);
    } finally {
      await new Promise(resolve => csSrv.close(resolve));
    }
  } finally {
    await new Promise(resolve => mockDv.close(resolve));
  }
  console.log('PASS: JWT audience/expiry, clientSecret OAuth discovery/precedence, and actionable 401 diagnostics verified');

  // 12. All-in-One single Web Resource build + zero startup /webresourceset discovery checks
  const tmpAio = path.join(os.tmpdir(), `dvot_test_aio_${process.pid}.html`);
  try {
    const aioMeta = ds.buildToolsBundle(tmpAio, 'dvot_', { compress: true, includeHost: true });
    assert.strictEqual(aioMeta.count, manifest.length);
    assert.strictEqual(aioMeta.includeHost, true);
    assert(aioMeta.bytes < 500 * 1024, `Expected self-extracting All-in-One HTML < 500 KB, got ${aioMeta.bytes}`);

    const aioHtml = fs.readFileSync(tmpAio, 'utf8');
    const aioTagMatch = aioHtml.match(/<script\s+type="text\/plain"\s+id="dvopentools-bundle">([\s\S]*?)<\/script>/);
    assert(aioTagMatch && aioTagMatch[1].startsWith('DVOTAIO1\n'), 'All-in-One output missing DVOTAIO1 payload');
    const aioBootMatch = aioHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
    assert(aioBootMatch, 'All-in-One output missing self-extract boot script');

    // Execute self-extracting boot loader inside VM and capture reconstructed Host HTML
    let unpackedHostHtml = '';
    const bootCtx = vm.createContext({
      Uint8Array, Int8Array, Blob, Response, DecompressionStream, JSON, String, RegExp, console,
      document: {
        body: { textContent: '' },
        getElementById: id => (id === 'dvopentools-bundle' ? { textContent: aioTagMatch[1] } : null),
        open() { unpackedHostHtml = ''; },
        write(s) { unpackedHostHtml += s; },
        close() {}
      }
    });
    await vm.runInContext(aioBootMatch[1], bootCtx);
    const aioUnpackedTagMatch = unpackedHostHtml.match(/<script\s+type="application\/json"\s+id="dvopentools-bundle">([\s\S]*?)<\/script>/);
    assert(aioUnpackedTagMatch, 'Unpacked All-in-One missing reconstructed bundle JSON');
    const aioScriptMatch = unpackedHostHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
    assert(aioScriptMatch, 'Unpacked All-in-One missing host main <script>');

    // Verify self-extracting All-in-One file can also be imported directly via Load Tool from File
    hostCtx.__testAioDropFile = aioHtml;
    await vm.runInContext(`(async () => {
      const items = await parseBundlePayload(__testAioDropFile);
      assert(Array.isArray(items) && items.length === ${manifest.length}, 'DVOTAIO1 direct bundle import failed');
    })()`, hostCtx);

    const mkHostVm = (mode, fetchImpl) => {
      const els = new Map();
      const doc = {
        title: 'Dataverse Open Tools',
        documentElement: { dataset: {} },
        getElementById: id => (els.has(id) ? els.get(id) : (els.set(id, new HostEl(id)), els.get(id))),
        createElement: () => new HostEl(),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener() {}
      };
      const loc = mode === 'powerplatform'
        ? { origin: 'https://org.crm.dynamics.com', protocol: 'https:', hostname: 'org.crm.dynamics.com', pathname: '/WebResources/new_dvot_all.html', search: '' }
        : { origin: 'https://dataverseopentools.github.io', protocol: 'https:', hostname: 'dataverseopentools.github.io', pathname: '/dvot/dvot_host.html', search: '' };
      const ctx = vm.createContext({
        console, Math, Date, Map, Set, Promise, URLSearchParams, Blob, Response, URL: globalThis.URL,
        DecompressionStream, CompressionStream, TextEncoder, Uint8Array,
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        btoa: s => Buffer.from(s, 'binary').toString('base64'),
        DOMParser: class {
          parseFromString(htmlStr) {
            const mB = String(htmlStr || '').match(/<script[^>]+id=["']dvopentools-bundle["'][^>]*>([\s\S]*?)<\/script>/i);
            const mM = String(htmlStr || '').match(/<script[^>]+id=["']dvopentools-manifest["'][^>]*>([\s\S]*?)<\/script>/i);
            return {
              getElementById: id => {
                if (id === 'dvopentools-bundle' && mB) return { textContent: mB[1] };
                if (id === 'dvopentools-manifest' && mM) return { textContent: mM[1] };
                return null;
              }
            };
          }
        },
        setTimeout: () => 1, clearTimeout() {},
        fetch: fetchImpl,
        location: loc,
        document: doc,
        navigator: { clipboard: { writeText: async () => {} } },
        addEventListener() {},
        assert
      });
      ctx.window = ctx;
      return { ctx, els };
    };

    // Case A: All-in-One inside Dynamics 365 skips /webresourceset on startup completely
    let wrCallsAio = 0;
    const { ctx: aioVm, els: aioEls } = mkHostVm('powerplatform', async url => {
      if (String(url).includes('/webresourceset')) wrCallsAio++;
      throw new Error(`Unexpected fetch during embedded All-in-One boot: ${url}`);
    });
    aioEls.set('dvopentools-bundle', new HostEl('dvopentools-bundle'));
    aioEls.get('dvopentools-bundle').textContent = aioUnpackedTagMatch[1];
    vm.runInContext(aioScriptMatch[1].replace(/\binit\(\);\s*$/, ''), aioVm);
    aioVm.__expectedRc = ds.minifyHtml(fs.readFileSync(path.join(TOOLS_DIR, 'dvot_rowcounter.html'), 'utf8'));
    await vm.runInContext(`(async () => {
      await discoverTools(false);
      assert.strictEqual(S.tools.length, ${manifest.length});
      const rc = S.tools.find(t => t.id === 'row-counter');
      assert(rc && rc.source === 'embedded_bundle' && rc.name === 'Table Stats & Storage');
      const resolved = await resolveToolHtml(rc);
      assert.strictEqual(resolved, __expectedRc);
    })()`, aioVm);
    assert.strictEqual(wrCallsAio, 0, 'All-in-One boot must not query /webresourceset');

    // Case A2: Uncompressed All-in-One preserves tools containing '$' replacement tokens (e.g., dvot_wrmanager.html)
    const tmpAioRaw = path.join(os.tmpdir(), `dvot_test_aio_raw_${process.pid}.html`);
    try {
      ds.buildToolsBundle(tmpAioRaw, 'dvot_', { compress: false, includeHost: true });
      const aioRawHtml = fs.readFileSync(tmpAioRaw, 'utf8');
      const aioRawMatch = aioRawHtml.match(/<script\s+type="application\/json"\s+id="dvopentools-bundle">([\s\S]*?)<\/script>/);
      assert(aioRawMatch, 'Uncompressed All-in-One missing embedded payload');
      const { ctx: aioRawVm, els: aioRawEls } = mkHostVm('powerplatform', async url => {
        throw new Error(`Unexpected fetch during uncompressed All-in-One boot: ${url}`);
      });
      aioRawEls.set('dvopentools-bundle', new HostEl('dvopentools-bundle'));
      aioRawEls.get('dvopentools-bundle').textContent = aioRawMatch[1];
      vm.runInContext(aioScriptMatch[1].replace(/\binit\(\);\s*$/, ''), aioRawVm);
      aioRawVm.__expectedWrm = ds.minifyHtml(fs.readFileSync(path.join(TOOLS_DIR, 'dvot_wrmanager.html'), 'utf8'));
      await vm.runInContext(`(async () => {
        await discoverTools(false);
        assert.strictEqual(S.tools.length, ${manifest.length});
        const wrm = S.tools.find(t => t.id === 'wr-manager');
        assert.strictEqual(await resolveToolHtml(wrm), __expectedWrm, 'Uncompressed All-in-One must not corrupt $&/$ patterns');
      })()`, aioRawVm);
    } finally {
      try { fs.unlinkSync(tmpAioRaw); } catch {}
    }

    // Case B: External / Hosted Workbench with proxy URL skips Dataverse /webresourceset on start when ./tools/manifest.json exists
    let wrCallsExt = 0;
    const { ctx: extVm } = mkHostVm('external', async url => {
      const s = String(url);
      if (s === 'tools/manifest.json') {
        return { ok: true, json: async () => manifest };
      }
      if (s.includes('/webresourceset')) {
        wrCallsExt++;
        return {
          ok: true,
          json: async () => ({
            value: [
              { name: 'dvot_all_in_one.html', displayname: 'All In One' },
              { name: 'dvot_custom_extra.html', displayname: 'Custom Extra' }
            ]
          })
        };
      }
      if (s.endsWith('/WebResources/dvot_custom_extra.html')) {
        return {
          ok: true,
          text: async () => '<!DOCTYPE html><html><body><script type="application/json" id="dvopentools-manifest">{"id":"custom-extra","name":"Custom Extra","icon":"🧪","category":"General","version":"1.0.0"}</script></body></html>'
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vm.runInContext(hostScript, extVm);
    await vm.runInContext(`(async () => {
      S.cfg.proxyUrl = 'http://127.0.0.1:8787';
      await discoverTools(false);
      assert.strictEqual(S.tools.length, ${manifest.length});
      await discoverTools(true);
      assert(S.tools.some(t => t.id === 'custom-extra'), 'Manual Refresh should discover standalone WR');
      assert(!S.tools.some(t => String(t.wrName || '').toLowerCase() === 'dvot_all_in_one.html'), 'Self/All-in-One WR should stay excluded');
    })()`, extVm);
    assert.strictEqual(wrCallsExt, 1, 'External startup must not query /webresourceset; only explicit refresh should');

    console.log(`PASS: All-in-One bundle (${(aioMeta.bytes / 1024).toFixed(1)} KB) & zero startup /webresourceset query checks verified`);
  } finally {
    try { fs.unlinkSync(tmpAio); } catch {}
  }

  // 13. Team Change Radar collision, orphan, override, bot-filtering, and drawer audit checks
  {
    const tcHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_teamchanges.html'), 'utf8');
    const tcScript = tcHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const tcEls = new Map();
    const tcHandlers = [];
    const tcFetches = [];
    const nowIso = new Date().toISOString();
    const mkTcEl = id => {
      const el = new FakeEl(id);
      if (id === 'chk-hide-bots' || id === 'chk-custom-only') el.checked = true;
      if (id === 'sel-window') el.value = '7';
      if (id === 'sel-solution' || id === 'sel-dev') el.value = 'ALL';
      return el;
    };
    const tcCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise,
      encodeURIComponent, decodeURIComponent,
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        getElementById: id => (tcEls.has(id) ? tcEls.get(id) : (tcEls.set(id, mkTcEl(id)), tcEls.get(id))),
        createElement: () => mkTcEl(),
        querySelectorAll: () => []
      },
      DV: {
        esc: s => String(s ?? ''),
        ui: {
          empty: s => s,
          error: s => s,
          renderGrid(box, rows, opts = {}) {
            if (!rows?.length) { box.innerHTML = opts.emptyMessage || ''; return; }
            const cols = [...new Set(rows.flatMap(r => Object.keys(r)))];
            box.innerHTML = `<table class="dv-table"><thead><tr><th>#</th>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>` +
              rows.map((r, i) => `<tr><td>${i + 1}</td>${cols.map(c => `<td>${r[c] ?? ''}</td>`).join('')}</tr>`).join('') +
              '</tbody></table>';
          }
        },
        notify() {}, copyText: async () => {}, exportCsv() {}, openTool() {}, setTitle() {}, getLastResponse: () => null,
        appUrl: () => 'https://org.crm.dynamics.com',
        recordUrl: (e, id) => `https://org.crm.dynamics.com/main.aspx?etn=${e}&pagetype=entityrecord&id=${id}`,
        async fetch(p) {
          tcFetches.push(p);
          if (p.startsWith('/solutions?')) {
            return {
              value: [
                { solutionid: '00000000-0000-0000-0000-000000000001', uniquename: 'Default', friendlyname: 'Default', ismanaged: false },
                { solutionid: '11111111-1111-1111-1111-111111111111', uniquename: 'Sprint_A', friendlyname: 'Sprint A', version: '1.0', ismanaged: false },
                { solutionid: '22222222-2222-2222-2222-222222222222', uniquename: 'Sprint_B', friendlyname: 'Sprint B', version: '1.0', ismanaged: false }
              ]
            };
          }
          if (p.startsWith('/systemusers?')) {
            return {
              value: [
                { systemuserid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', fullname: 'Alex Dev', applicationid: null, isintegrationuser: false },
                { systemuserid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', fullname: 'Deploy App', applicationid: 'cccccccc-cccc-cccc-cccc-cccccccccccc', isintegrationuser: true }
              ]
            };
          }
          if (p.startsWith('/solutioncomponents?')) {
            return {
              value: [
                { objectid: '10000000-0000-0000-0000-000000000001', componenttype: 61, _solutionid_value: '11111111-1111-1111-1111-111111111111' },
                { objectid: '10000000-0000-0000-0000-000000000001', componenttype: 61, _solutionid_value: '22222222-2222-2222-2222-222222222222' },
                { objectid: '10000000-0000-0000-0000-000000000003', componenttype: 60, _solutionid_value: '11111111-1111-1111-1111-111111111111' }
              ]
            };
          }
          if (p.startsWith('/webresourceset?')) {
            return {
              value: [
                { webresourceid: '10000000-0000-0000-0000-000000000001', name: 'new_shared.js', modifiedon: nowIso, _modifiedby_value: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '_modifiedby_value@OData.Community.Display.V1.FormattedValue': 'Alex Dev', ismanaged: false },
                { webresourceid: '10000000-0000-0000-0000-000000000002', name: 'new_orphan.js', modifiedon: nowIso, _modifiedby_value: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '_modifiedby_value@OData.Community.Display.V1.FormattedValue': 'Alex Dev', ismanaged: false },
                { webresourceid: '10000000-0000-0000-0000-000000000004', name: 'new_bot.js', modifiedon: nowIso, _modifiedby_value: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '_modifiedby_value@OData.Community.Display.V1.FormattedValue': 'Deploy App', ismanaged: false }
              ]
            };
          }
          if (p.startsWith('/systemforms?')) {
            return {
              value: [
                { formid: '10000000-0000-0000-0000-000000000003', name: 'Account Main', objecttypecode: 'account', modifiedon: nowIso, _modifiedby_value: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '_modifiedby_value@OData.Community.Display.V1.FormattedValue': 'Alex Dev', ismanaged: true },
                { formid: '10000000-0000-0000-0000-000000000005', name: 'Managed Unedited', objecttypecode: 'contact', modifiedon: nowIso, _modifiedby_value: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '_modifiedby_value@OData.Community.Display.V1.FormattedValue': 'Alex Dev', ismanaged: true }
              ]
            };
          }
          if (p.startsWith('/roles?') && p.includes('ismanaged')) {
            throw new Error('HTTP 400: Could not find a property named ismanaged on type role');
          }
          if (p.startsWith('/msdyn_componentlayers?')) {
            return { value: [{ msdyn_solutionname: 'Active', msdyn_order: 2, msdyn_publishername: 'Default' }] };
          }
          if (p.startsWith('/RetrieveRecordChangeHistory')) {
            return { AuditDetailCollection: { AuditDetails: [{ AuditRecord: { createdon: nowIso, '_userid_value@OData.Community.Display.V1.FormattedValue': 'Alex Dev', 'operation@OData.Community.Display.V1.FormattedValue': 'Update' }, OldValue: { content: 'a' }, NewValue: { content: 'b' } }] } };
          }
          return { value: [] };
        }
      }
    });
    tcCtx.window = tcCtx;
    tcCtx.parent = { postMessage() {} };
    tcCtx.addEventListener = (ev, fn) => { if (ev === 'message') tcHandlers.push(fn); };
    vm.runInContext(tcScript, tcCtx);
    for (const fn of tcHandlers) {
      await fn({ origin: 'https://org.crm.dynamics.com', data: { source: 'dvopentools-host', type: 'CONTEXT_INIT', payload: { environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2' } } });
    }
    const vis = tcCtx.getFilteredItems({ ignoreTab: true });
    assert.strictEqual(vis.length, 3, `Expected 3 visible custom items (excluding bot & unmodified managed base), got ${vis.length}`);
    const shared = vis.find(x => x.name === 'new_shared.js');
    const orphan = vis.find(x => x.name === 'new_orphan.js');
    const override = vis.find(x => x.name === 'Account Main');
    assert(shared?.isCollision && !shared.isOrphan, 'Expected new_shared.js to be flagged as Multi-Solution Collision');
    assert(orphan?.isOrphan && !orphan.isCollision, 'Expected new_orphan.js to be flagged as Default-Only Orphan');
    assert(override?.isOverride && !override.isOrphan, 'Expected Account Main to be flagged as Managed Override');
    assert(tcFetches.some(u => u.startsWith('/roles?') && !u.includes('ismanaged')), 'Expected roles query fallback without ismanaged');
    assert(!tcEls.get('main-body').innerHTML.includes('<th>Feature Solution(s)</th>'), 'Expected Change Feed to omit Feature Solution(s) column');
    vm.runInContext("S.activeTab = 'risks'; renderAll();", tcCtx);
    assert(tcEls.get('main-body').innerHTML.includes('<th>Feature Solution(s)</th>'), 'Expected Collisions & Orphans tab to include Feature Solution(s) column');
    await tcCtx.openDrawer(shared);
    assert(tcFetches.some(u => u.includes('webresourceset(10000000-0000-0000-0000-000000000001)')), 'Expected drawer audit query to use webresourceset');
    assert(tcEls.get('drawer-audits').innerHTML.includes('Alex Dev'), 'Expected drawer audit history to render modifier');
    console.log('PASS: Team Change Radar classification, noise filtering, role fallback, and drawer history verified');
  }

  // 14. Power Platform API playground token inspector, placeholders, fetch, properties flattening, and no-token-storage checks
  {
    const ppHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_powerplatformapi.html'), 'utf8');
    const ppScript = ppHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const ppEls = new Map();
    const ppHandlers = [];
    const ppStoreMem = new Map();
    const ppFetchCalls = [];
    const futExpPp = Math.floor(Date.now() / 1000) + 1800;
    const mkPpEl = id => {
      const el = new FakeEl(id);
      if (id === 'chk-flatten') el.checked = true;
      return el;
    };
    const ppCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, URL,
      encodeURIComponent, decodeURIComponent,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        getElementById: id => (ppEls.has(id) ? ppEls.get(id) : (ppEls.set(id, mkPpEl(id)), ppEls.get(id))),
        createElement: () => mkPpEl(),
        querySelectorAll: () => [],
        addEventListener() {}
      },
      fetch: async (url, opts) => {
        ppFetchCalls.push({ url, opts });
        if (String(url).includes('/environmentmanagement/environments?')) {
          return {
            ok: true, status: 200, statusText: 'OK',
            headers: new Map([['content-type', 'application/json']]),
            text: async () => JSON.stringify({
              value: [
                { name: 'env-guid-999', properties: { displayName: 'Dev Env', linkedEnvironmentMetadata: { instanceUrl: 'https://org.crm.dynamics.com/' } } }
              ]
            })
          };
        }
        if (String(url).includes('/flowRuns?')) {
          return {
            ok: false, status: 403, statusText: 'Forbidden',
            headers: new Map([['x-ms-correlation-id', 'corr-1']]),
            text: async () => JSON.stringify({ error: { code: 'MissingPermission', message: 'Denied by API' } })
          };
        }
        return {
          ok: true, status: 200, statusText: 'OK',
          headers: new Map([['content-type', 'application/json'], ['x-ms-ppapigateway', 'gw1']]),
          text: async () => JSON.stringify({
            value: [{ id: '/flows/f1', name: 'f1', properties: { displayName: 'Sample Flow', state: 'Started', workflowId: 'wf-123' } }],
            nextLink: 'https://api.powerplatform.com/powerautomate/environments/env-guid-999/cloudFlows?api-version=2024-10-01&$skiptoken=abc'
          })
        };
      },
      DV: {
        esc: s => String(s ?? ''),
        ui: {
          empty: s => s,
          error: s => s,
          renderGrid(box, rows, opts = {}) {
            if (!rows?.length) { box.innerHTML = opts.emptyMessage || ''; return; }
            const cols = [...new Set(rows.flatMap(r => Object.keys(r)))];
            box.innerHTML = `<table class="dv-table"><thead><tr><th>#</th>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>` +
              rows.map((r, i) => `<tr><td>${i + 1}</td>${cols.map(c => `<td>${r[c] ?? ''}</td>`).join('')}</tr>`).join('') +
              '</tbody></table>';
          }
        },
        notify() {}, copyText: async () => {}, exportCsv() {}, showHeaders() {}, setTitle() {},
        store: () => ({ type: 'memory', get: (k, d = null) => (ppStoreMem.has(k) ? ppStoreMem.get(k) : d), set: (k, v) => ppStoreMem.set(k, v) })
      }
    });
    ppCtx.window = ppCtx;
    ppCtx.parent = { postMessage() {} };
    ppCtx.addEventListener = (ev, fn) => { if (ev === 'message') ppHandlers.push(fn); };
    vm.runInContext(ppScript, ppCtx);
    for (const fn of ppHandlers) {
      await fn({ origin: 'https://org.crm.dynamics.com', data: { source: 'dvopentools-host', type: 'CONTEXT_INIT', payload: { environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2' } } });
    }
    const ppJwt = makeFakeJwt({ aud: 'https://api.powerplatform.com', upn: 'dev@contoso.com', exp: futExpPp });
    ppEls.get('inp-token').value = `Bearer ${ppJwt}`;
    ppCtx.updateTokenInspector();
    assert.strictEqual(ppEls.get('inp-token').value, ppJwt, 'Bearer prefix should be stripped automatically');
    assert(ppEls.get('badge-aud').textContent.includes('api.powerplatform.com'), 'Audience badge should show api.powerplatform.com');
    assert(ppEls.get('badge-aud').className.includes('dv-b-ok'), 'Expected matching api.powerplatform.com audience badge to be ok');

    await ppCtx.loadPickerList('envs');
    assert.strictEqual(ppEls.get('var-env').value, 'env-guid-999', 'Load Envs should auto-match environmentId to connected Dataverse org');

    ppEls.get('req-method').value = 'GET';
    ppEls.get('req-path').value = '/powerautomate/environments/{environmentId}/cloudFlows?api-version=2024-10-01';
    await ppCtx.executeRequest(false);
    const lastCall = ppFetchCalls[ppFetchCalls.length - 1];
    assert.strictEqual(lastCall.url, 'https://api.powerplatform.com/powerautomate/environments/env-guid-999/cloudFlows?api-version=2024-10-01');
    assert.strictEqual(lastCall.opts.headers.Authorization, `Bearer ${ppJwt}`);
    assert(ppEls.get('results-body').innerHTML.includes('properties.displayName') && ppEls.get('results-body').innerHTML.includes('Sample Flow'), 'Expected flattened properties.* columns in Table view');
    assert.strictEqual(ppEls.get('btn-next-page').style.display, 'inline-flex', 'Expected nextLink to expose Next Page button');
    assert(!JSON.stringify(Array.from(ppStoreMem.entries())).includes(ppJwt), 'Bearer token must never be persisted into DV.store');

    ppEls.get('var-wf').value = 'wf-123';
    ppEls.get('req-path').value = '/powerautomate/environments/{environmentId}/flowRuns?workflowId={workflowId}&api-version=2024-10-01';
    await ppCtx.executeRequest(false);
    assert(ppEls.get('results-body').innerHTML.includes('MissingPermission'), 'Non-2xx responses should display raw error payload in JSON view');

    await ppCtx.probeAllFlowRuns();
    const probeJson = vm.runInContext('S.rawJson', ppCtx);
    assert.strictEqual(probeJson.probeSummary.probedFlows, 1, 'Expected probeAllFlowRuns to fan out across loaded cloudFlows');
    assert.strictEqual(probeJson.errors.length, 1, 'Expected probeAllFlowRuns to capture 403 flow error');
    console.log('PASS: Power Platform API playground token inspector, URL placeholders, properties flattening, pagination, probe runs, and token privacy verified');
  }

  // 15. Environment Timeline selective Live Flow correlation (workflows, callbackregistrations, audits/plugins, PP API probe & dedup)
  {
    const etHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_envtimeline.html'), 'utf8');
    const etScript = etHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const etEls = new Map();
    const etHandlers = [];
    const etStoreLs = new Map();
    const etFetchCalls = [];
    const futExpEt = Math.floor(Date.now() / 1000) + 1800;
    const mkEtEl = id => {
      const el = new FakeEl(id);
      if (id.startsWith('chk-')) el.checked = true;
      if (id === 'time-range-select') el.value = '24h';
      if (id === 'pp-max-candidates') el.value = '15';
      return el;
    };

    const wf1 = '11111111-1111-1111-1111-111111111111';
    const wf2 = '22222222-2222-2222-2222-222222222222';
    const wf3 = '33333333-3333-3333-3333-333333333333';
    const wfDisabled = '44444444-4444-4444-4444-444444444444';
    const nowIso = new Date().toISOString();
    const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    let exportedCsv = null;
    const etFetchFn = async (url, opts) => {
        etFetchCalls.push({ url: String(url), opts });
        const u = String(url);
        if (u.includes('/workflows?') && u.includes('category eq 5')) {
          return {
            ok: true, status: 200, statusText: 'OK', headers: new Map(),
            json: async () => ({
              value: [
                { workflowid: wf1, name: 'Flow One Seen In Logs', category: 5, statecode: 1, modifiedon: nowIso, primaryentity: 'none' },
                { workflowid: wf2, name: 'Flow Two Stuck On Account', category: 5, statecode: 1, modifiedon: nowIso, primaryentity: 'account' },
                { workflowid: wf3, name: 'Flow Three Recent Active', category: 5, statecode: 1, modifiedon: nowIso, primaryentity: 'none' },
                { workflowid: wfDisabled, name: 'Flow Four Disabled', category: 5, statecode: 0, modifiedon: nowIso, primaryentity: 'account' }
              ]
            })
          };
        }
        if (u.includes('/callbackregistrations?')) {
          return {
            ok: true, status: 200, statusText: 'OK', headers: new Map(),
            json: async () => ({
              value: [
                { callbackregistrationid: 'cr-2', name: `${wf2}:MTA`, entityname: 'account', message: 3, sdkmessagename: 'Update', softdeletestatus: 0 },
                { callbackregistrationid: 'cr-dis', name: wfDisabled, entityname: 'account', message: 1, sdkmessagename: 'Create', softdeletestatus: 0 }
              ]
            })
          };
        }
        if (u.includes('/RetrieveCurrentOrganization')) {
          return { ok: true, status: 200, statusText: 'OK', headers: new Map(), json: async () => ({ Detail: { EnvironmentId: 'env-timeline-guid' } }) };
        }
        if (u.includes('/audits?')) {
          return { ok: true, status: 200, statusText: 'OK', headers: new Map(), json: async () => ({ value: [{ auditid: 'aud-1', createdon: recentIso, action: 2, operation: 2, objecttypecode: 'account', _userid_value: 'user-1', _objectid_value: 'acc-1' }] }) };
        }
        if (u.includes('/flowruns?')) {
          return { ok: true, status: 200, statusText: 'OK', headers: new Map(), json: async () => ({ value: [{ flowrunid: 'fr-dv-1', name: 'run-shared-1', starttime: recentIso, endtime: nowIso, status: 'Succeeded', workflowid: wf1 }] }) };
        }
        if (u.includes('api.powerplatform.com/powerautomate/environments/env-timeline-guid/flowRuns?workflowId=' + wf1)) {
          return {
            ok: true, status: 200, statusText: 'OK', headers: new Map(),
            json: async () => ({
              value: [
                { id: `/runs/run-shared-1`, name: 'run-shared-1', properties: { status: 'Succeeded', startTime: recentIso, endTime: nowIso, trigger: { name: 'manual' } } }
              ]
            })
          };
        }
        if (u.includes('api.powerplatform.com/powerautomate/environments/env-timeline-guid/flowRuns?workflowId=' + wf2)) {
          return {
            ok: true, status: 200, statusText: 'OK', headers: new Map(),
            json: async () => ({
              value: [
                { id: `/runs/run-live-2`, name: 'run-live-2', properties: { status: 'Running', startTime: recentIso, trigger: { name: 'When_a_row_is_added_modified_or_deleted' } } }
              ]
            })
          };
        }
        if (u.includes('api.powerplatform.com/powerautomate/environments/env-timeline-guid/flowRuns?')) {
          return { ok: true, status: 200, statusText: 'OK', headers: new Map(), json: async () => ({ value: [] }) };
        }
        return { ok: true, status: 200, statusText: 'OK', headers: new Map(), json: async () => ({ value: [] }) };
    };
    const etCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, URL, performance: { now: () => Date.now() },
      encodeURIComponent, decodeURIComponent,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      navigator: { clipboard: { writeText: async () => {} } },
      localStorage: {
        getItem: k => (etStoreLs.has(k) ? etStoreLs.get(k) : null),
        setItem: (k, v) => etStoreLs.set(k, String(v)),
        removeItem: k => etStoreLs.delete(k)
      },
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        body: new FakeEl('body'),
        getElementById: id => (etEls.has(id) ? etEls.get(id) : (etEls.set(id, mkEtEl(id)), etEls.get(id))),
        createElement: () => { const el = new FakeEl(); el.querySelector = () => new FakeEl(); return el; },
        querySelectorAll: () => [],
        addEventListener() {}
      },
      DV: {
        esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        notify() {},
        setTitle() {},
        showHeaders() {},
        openTool() {},
        copyText: async () => {},
        getLastResponse: () => null,
        appUrl: () => 'https://org.crm.dynamics.com',
        recordUrl: (e, id) => `https://org.crm.dynamics.com/main.aspx?etn=${e}&pagetype=entityrecord&id=${id}`,
        exportCsv(file, headers, rows) { exportedCsv = { file, headers, rows }; },
        store: ns => ({
          get: k => (etStoreLs.has(`${ns}::${k}`) ? JSON.parse(etStoreLs.get(`${ns}::${k}`)) : null),
          set: (k, v) => etStoreLs.set(`${ns}::${k}`, JSON.stringify(v)),
          del: k => etStoreLs.delete(`${ns}::${k}`)
        }),
        async fetch(p, opts = {}) {
          const res = await etFetchFn(`https://org.crm.dynamics.com/api/data/v9.2${p.startsWith('/') ? p : '/' + p}`, opts);
          return res.json();
        }
      },
      fetch: etFetchFn
    });
    etCtx.window = etCtx;
    etCtx.parent = { postMessage() {} };
    etCtx.addEventListener = (ev, fn) => { if (ev === 'message') etHandlers.push(fn); };

    vm.runInContext(etScript, etCtx);
    for (const fn of etHandlers) {
      await fn({ origin: 'https://org.crm.dynamics.com', data: { source: 'dvopentools-host', type: 'CONTEXT_INIT', payload: { environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2', environmentId: 'env-timeline-guid' } } });
    }
    await etCtx.loadEnvironmentEvents(true);

    assert.strictEqual(etCtx.parseCallbackWorkflowId(`${wf2}:MTA`), wf2, 'Expected UUID extraction to strip :MTA suffix');

    // Verify ranked candidate correlation across Tier 1 (flowruns), Tier 2 (audits x callbackregistrations), Tier 3 (active workflows)
    const callbacks = await etCtx.loadCallbackRegistrations();
    assert.strictEqual(callbacks.length, 2, 'Expected callback registrations to load');
    const candRes = etCtx.selectCandidateFlowIds(vm.runInContext('allEvents', etCtx), { maxCandidates: 15 });
    const candById = new Map(candRes.candidates.map(c => [c.workflowId, c]));
    assert.strictEqual(candById.get(wf1)?.tier, 1, 'Tier 1 must rank flow seen in Dataverse /flowruns');
    assert.strictEqual(candById.get(wf2)?.tier, 2, 'Tier 2 must match mutated audit entity (account) in callbackregistrations');
    assert.strictEqual(candById.get(wf3)?.tier, 3, 'Tier 3 must include active recently modified cloud flow');
    assert(!candById.has(wfDisabled), 'Disabled flow must be skipped by Tier 2/3');

    // Verify PP API token validation stays in memory and probe merges live Running flow while deduplicating run-shared-1
    const ppEtJwt = makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: futExpEt });
    etEls.get('pp-token-input').value = `Bearer ${ppEtJwt}`;
    etCtx.updatePpTokenUi();
    assert.strictEqual(etEls.get('pp-token-input').value, ppEtJwt);
    assert(etEls.get('pp-aud-badge').className.includes('ok'), 'Expected api.powerplatform.com JWT badge to be ok');

    const stats = await etCtx.probeCandidateFlowRuns();
    assert(stats && stats.probedFlows === 3, `Expected 3 selective candidate flows probed (got ${stats?.probedFlows})`);
    assert.strictEqual(stats.runningCount, 1, 'Expected 1 Running flow run discovered via PP API');

    const mergedEvents = vm.runInContext('allEvents', etCtx);
    const run1Matches = mergedEvents.filter(e => e.runId === 'run-shared-1');
    assert.strictEqual(run1Matches.length, 1, 'Dataverse /flowruns and PP API run-shared-1 must deduplicate into one row');
    assert.strictEqual(run1Matches[0].ppEnriched, true, 'Merged run-shared-1 should retain ppEnriched flag');
    const liveRun2 = mergedEvents.find(e => e.runId === 'run-live-2');
    assert(liveRun2 && liveRun2.severityLabel === 'Running' && liveRun2.endTime === null, 'Live Running PP API flow run should merge with endTime: null');
    assert(!JSON.stringify(Array.from(etStoreLs.entries())).includes(ppEtJwt), 'PP API token must never be stored in localStorage');
    etCtx.useSampleData();
    const sampleEvents = vm.runInContext('allEvents', etCtx);
    assert(sampleEvents.length >= 10 && sampleEvents.some(e => e.auditDetail), 'Sample data should populate events with audit diffs');
    etCtx.exportTimelineCsv();
    assert(exportedCsv && exportedCsv.rows.length === sampleEvents.length, 'exportTimelineCsv should export via DV.exportCsv');
    console.log('PASS: Environment Timeline selective PP API correlation (Tiers 1-3, callbackregistrations, Running runs & dedup) verified');
  }

  // 16. Advanced Find v3 (OOTB UX, unified tree, Group AND/OR, Does-Not-Have-Related, Columns, Save/Update/Delete View, paging, snippets, Recent & Bulk Ops launch)
  {
    const afHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_advancedfind.html'), 'utf8');
    const afScript = afHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const afEls = new Map();
    const afCalls = [];
    const afStoreMem = new Map();
    const mkAfEl = id => {
      const el = new FakeEl(id);
      if (id === 'inp-top') el.value = '50';
      if (id === 'chk-total-count') el.checked = true;
      if (id === 'sel-csv-mode') el.value = 'labels';
      return el;
    };

    function makeNode(tag, attrs = {}) {
      return {
        tagName: tag, attrs, children: [], textContent: '',
        getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
        hasAttribute: k => Object.prototype.hasOwnProperty.call(attrs, k),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: k => { delete attrs[k]; },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        querySelectorAll(sel) {
          const want = sel.trim().toLowerCase();
          const out = [];
          const walk = n => { for (const ch of n.children) { if (ch.tagName.toLowerCase() === want) out.push(ch); walk(ch); } };
          walk(this);
          return out;
        }
      };
    }
    function parseXmlNode(xml) {
      const s = String(xml || '').trim();
      const root = makeNode('#doc', {});
      const stack = [root];
      const tagRe = /<!--[\s\S]*?-->|<\/([A-Za-z0-9_:-]+)>|<([A-Za-z0-9_:-]+)([^>]*?)(\/?)>/g;
      let lastIdx = 0, m;
      while ((m = tagRe.exec(s))) {
        if (m.index > lastIdx) {
          const txt = s.slice(lastIdx, m.index).trim();
          if (txt) stack[stack.length - 1].textContent += txt.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
        }
        lastIdx = tagRe.lastIndex;
        if (m[0].startsWith('<!--')) continue;
        if (m[1]) { if (stack.length > 1) stack.pop(); }
        else {
          const attrs = {};
          (m[3] || '').replace(/([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g, (_, k, v) => {
            attrs[k] = v.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
          });
          const node = makeNode(m[2], attrs);
          stack[stack.length - 1].children.push(node);
          if (m[4] !== '/') stack.push(node);
        }
      }
      return root;
    }
    function serializeXmlNode(node) {
      if (node.tagName === '#doc') return node.children.map(serializeXmlNode).join('');
      const escA = v => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const attrs = Object.entries(node.attrs || {}).map(([k, v]) => ` ${k}="${escA(v)}"`).join('');
      if (!node.children.length && !node.textContent) return `<${node.tagName}${attrs} />`;
      return `<${node.tagName}${attrs}>${node.textContent || ''}${node.children.map(serializeXmlNode).join('')}</${node.tagName}>`;
    }

    let enableResizeCalls = 0;
    const afCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, URL, Blob: function() {},
      DOMParser: class { parseFromString(x) { return parseXmlNode(x); } },
      XMLSerializer: class { serializeToString(d) { return serializeXmlNode(d); } },
      encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        getElementById: id => (afEls.has(id) ? afEls.get(id) : (afEls.set(id, mkAfEl(id)), afEls.get(id))),
        createElement: () => mkAfEl(),
        querySelectorAll: () => []
      },
      DV: {
        esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        ui: { empty: s => s, error: s => s, enableColumnResize: () => { enableResizeCalls++; } },
        notify() {}, copyText: async () => {}, exportCsv() {}, openTool() {}, setTitle() {}, getLastResponse: () => null,
        appUrl: () => 'https://org.crm.dynamics.com',
        recordUrl: (e, id) => `https://org.crm.dynamics.com/main.aspx?etn=${e}&pagetype=entityrecord&id=${id}`,
        store: () => ({ type: 'memory', get: (k, d = null) => (afStoreMem.has(k) ? afStoreMem.get(k) : d), set: (k, v) => afStoreMem.set(k, v) }),
        async getEntityMap() {
          return new Map([
            ['account', { logicalName: 'account', entitySetName: 'accounts', displayName: 'Account', primaryId: 'accountid', primaryName: 'name' }],
            ['opportunity', { logicalName: 'opportunity', entitySetName: 'opportunities', displayName: 'Opportunity', primaryId: 'opportunityid', primaryName: 'name' }],
            ['contact', { logicalName: 'contact', entitySetName: 'contacts', displayName: 'Contact', primaryId: 'contactid', primaryName: 'fullname' }]
          ]);
        },
        async fetch(p, opts = {}) {
          afCalls.push({ path: p, opts });
          if (p.includes("EntityDefinitions(LogicalName='account')/Attributes?")) {
            return { value: [
              { LogicalName: 'accountid', DisplayName: { UserLocalizedLabel: { Label: 'Account' } }, AttributeType: 'Uniqueidentifier', IsValidForRead: true },
              { LogicalName: 'name', DisplayName: { UserLocalizedLabel: { Label: 'Account Name' } }, AttributeType: 'String', IsValidForRead: true },
              { LogicalName: 'statecode', DisplayName: { UserLocalizedLabel: { Label: 'Status' } }, AttributeType: 'State', IsValidForRead: true },
              { LogicalName: 'primarycontactid', DisplayName: { UserLocalizedLabel: { Label: 'Primary Contact' } }, AttributeType: 'Lookup', IsValidForRead: true },
              { LogicalName: 'createdon', DisplayName: { UserLocalizedLabel: { Label: 'Created On' } }, AttributeType: 'DateTime', IsValidForRead: true }
            ] };
          }
          if (p.includes("EntityDefinitions(LogicalName='account')?$select=")) {
            return {
              ManyToOneRelationships: [{ SchemaName: 'account_primary_contact', ReferencingAttribute: 'primarycontactid', ReferencedEntity: 'contact', ReferencedAttribute: 'contactid' }],
              OneToManyRelationships: [{ SchemaName: 'opportunity_parent_account', ReferencedAttribute: 'accountid', ReferencingEntity: 'opportunity', ReferencingAttribute: 'parentaccountid' }]
            };
          }
          if (p.includes('StateAttributeMetadata')) {
            return { value: [{ LogicalName: 'statecode', OptionSet: { Options: [{ Value: 0, Label: { UserLocalizedLabel: { Label: 'Active' } } }, { Value: 1, Label: { UserLocalizedLabel: { Label: 'Inactive' } } }] } }] };
          }
          if (p.includes('LookupAttributeMetadata')) {
            return { value: [{ LogicalName: 'primarycontactid', Targets: ['contact'] }] };
          }
          if (p.includes("EntityDefinitions(LogicalName='opportunity')/Attributes?")) {
            return { value: [
              { LogicalName: 'opportunityid', DisplayName: { UserLocalizedLabel: { Label: 'Opportunity' } }, AttributeType: 'Uniqueidentifier', IsValidForRead: true },
              { LogicalName: 'name', DisplayName: { UserLocalizedLabel: { Label: 'Topic' } }, AttributeType: 'String', IsValidForRead: true }
            ] };
          }
          if (p.includes("EntityDefinitions(LogicalName='contact')/Attributes?")) {
            return { value: [
              { LogicalName: 'contactid', DisplayName: { UserLocalizedLabel: { Label: 'Contact' } }, AttributeType: 'Uniqueidentifier', IsValidForRead: true },
              { LogicalName: 'fullname', DisplayName: { UserLocalizedLabel: { Label: 'Full Name' } }, AttributeType: 'String', IsValidForRead: true }
            ] };
          }
          if (p === '/userqueries' && opts.method === 'POST') return { userqueryid: 'uq-100' };
          if (p === '/userqueries(uq-100)' && (opts.method === 'PATCH' || opts.method === 'DELETE')) return {};
          return { value: [] };
        }
      }
    });
    afCtx.window = afCtx;
    afCtx.parent = { postMessage() {} };
    afCtx.addEventListener = () => {};

    vm.runInContext(afScript, afCtx);
    await afCtx.onContextReady({ environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2' });

    // Metadata pickers: OptionSet dropdown shows label (value), Multi-Select button shows label (value), Lookup shows primary text + GUID, Date input
    const accMap = vm.runInContext("S.attrMapByEntity.get('account')", afCtx);
    const stateHtml = afCtx.makeValueControlHtml({ id: 'c1', op: 'eq', val: '0' }, accMap.get('statecode'));
    assert(stateHtml.includes('<select') && stateHtml.includes('Active (0)'), 'Expected OptionSet dropdown to show Label (numerical value)');
    const multiHtml = afCtx.makeValueControlHtml({ id: 'c2', op: 'in', val: '0,1' }, accMap.get('statecode'));
    assert(multiHtml.includes('af-multi-btn') && multiHtml.includes('Active (0), Inactive (1)'), 'Expected multi-select Choice button to show Label (numerical value)');
    const luHtml = afCtx.makeValueControlHtml({ id: 'c3', op: 'in', val: '' }, accMap.get('primarycontactid'));
    assert(luHtml.includes('data-multi="1"') && luHtml.includes('data-target="contact"'), 'Expected multi-Lookup picker trigger');
    const luGuid = 'c0000001-0000-0000-0000-000000000001';
    vm.runInContext(`S.lookupLabels.set('${luGuid}', 'Elena Rostova');`, afCtx);
    const luChipHtml = afCtx.makeValueControlHtml({ id: 'c3b', op: 'eq', val: luGuid }, accMap.get('primarycontactid'));
    assert(luChipHtml.includes('Elena Rostova') && luChipHtml.includes(luGuid), 'Expected Lookup condition to display primary field text alongside full GUID');
    const luField = afCtx.readRowField({ _primarycontactid_value: luGuid, '_primarycontactid_value@OData.Community.Display.V1.FormattedValue': 'Elena Rostova' }, { key: 'primarycontactid', attr: 'primarycontactid', alias: '' });
    assert(luField.raw === luGuid && luField.fmt === 'Elena Rostova', 'readRowField should handle FetchXML _attr_value lookup shape');
    const luCell = afCtx.formatResultCellHtml(luField.raw, luField.fmt, accMap.get('primarycontactid'));
    assert(luCell.includes('Elena Rostova') && luCell.includes(luGuid), 'Results lookup cell should render primary text and GUID');
    const optCell = afCtx.formatResultCellHtml(0, 'Active', accMap.get('statecode'));
    assert(optCell.includes('Active') && optCell.includes('(0)'), 'Results optionset cell should render label and numerical value');
    const optFallbackCell = afCtx.formatResultCellHtml(1, undefined, accMap.get('statecode'));
    assert(optFallbackCell.includes('Inactive') && optFallbackCell.includes('(1)'), 'Results optionset cell should fall back to metadata label when annotation missing');
    const dtHtml = afCtx.makeValueControlHtml({ id: 'c4', op: 'on-or-after', val: '2026-12-01' }, accMap.get('createdon'));
    assert(dtHtml.includes('type="date"'), 'Expected date input for DateTime attribute');

    // Unified tree: Group OR via selectedIds + Ungroup + Does-Not-Have-Related outer+null idiom
    vm.runInContext(`
      S.criteria = {
        id: 'root', kind: 'group', type: 'and', items: [
          { id: 'r1', kind: 'cond', attr: 'statecode', op: 'eq', val: '0' },
          { id: 'r2', kind: 'cond', attr: 'name', op: 'like', val: '%Contoso%' },
          { id: 'r3', kind: 'related', name: 'opportunity', from: 'parentaccountid', to: 'accountid', dir: '1:N', relLabel: 'Opportunity', alias: 'rel1', linkType: 'outer', notExists: true, filterTree: { id: 'rf3', kind: 'group', type: 'and', items: [] } }
        ]
      };
      S.selectedIds = new Set(['r1', 'r2']);
      groupSelected('or');
    `, afCtx);
    const xml1 = vm.runInContext('buildFetchXml()', afCtx);
    assert(xml1.includes('top="50"') && !xml1.includes('returntotalrecordcount='), 'Built FetchXML must keep top clean without mutually exclusive returntotalrecordcount');
    assert(xml1.includes('<filter type="or">'), 'Expected Group OR to wrap selected siblings');
    assert(xml1.includes('<link-entity name="opportunity" from="parentaccountid" to="accountid" link-type="outer" alias="rel1">'), 'Expected outer link-entity');
    assert(xml1.includes('<condition entityname="rel1" attribute="opportunityid" operator="null" />'), 'Expected parent-level entityname null check for Does Not Have Related');

    // Round-trip parse restores OR group AND notExists: true
    await afCtx.parseXmlToBuilder(xml1, null);
    const rtCrit = vm.runInContext('S.criteria', afCtx);
    assert(rtCrit.items.some(i => i.kind === 'group' && i.type === 'or'), 'Round-trip parse should restore OR group');
    const rtRel = rtCrit.items.find(i => i.kind === 'related');
    assert(rtRel && rtRel.notExists === true, 'Round-trip parse should fold outer+null back into notExists: true');

    // Column ordering & layoutxml + Save As (POST) -> Update (PATCH) -> Delete (DELETE)
    vm.runInContext("S.columns = [{ entity: 'account', alias: '', attr: 'revenue', width: 150 }, { entity: 'account', alias: '', attr: 'name', width: 180 }]; buildFetchXml();", afCtx);
    const layout = afCtx.buildLayoutXml('account', vm.runInContext('S.columns', afCtx));
    assert(layout.indexOf('name="revenue"') < layout.indexOf('name="name"') && !layout.includes('object="1"'), 'layoutxml must preserve column order and omit hardcoded object="1"');

    afCtx.document.getElementById('inp-save-name').value = 'No-Opp Active Accounts';
    afCtx.document.getElementById('inp-save-desc').value = 'Saved via test';
    await afCtx.saveAsPersonalView();
    const postCall = afCalls.find(c => c.path === '/userqueries' && c.opts.method === 'POST');
    assert(postCall, 'Save As should POST /userqueries');
    const postBody = JSON.parse(postCall.opts.body);
    assert(!postBody.fetchxml.includes('top="50"') && !postBody.fetchxml.includes('returntotalrecordcount='), 'Saved view XML must strip top & returntotalrecordcount');

    await afCtx.savePersonalViewUpdate();
    assert(afCalls.some(c => c.path === '/userqueries(uq-100)' && c.opts.method === 'PATCH'), 'Save should PATCH loaded Personal View');
    await afCtx.deletePersonalView();
    assert(afCalls.some(c => c.path === '/userqueries(uq-100)' && c.opts.method === 'DELETE'), 'Delete should DELETE loaded Personal View');

    // Paging cookie double-decode, snippets, Recent history
    const rawCookie = `<cookie page="1" pagingcookie="${encodeURIComponent(encodeURIComponent('<cookie page="1"><accountid last="{abc}" /></cookie>'))}" />`;
    assert(afCtx.extractPagingCookie(rawCookie).includes('last="{abc}"'), 'Expected double-decoded paging cookie');
    const pagedXml = afCtx.preparePagedXml('<fetch top="25"><entity name="account"><attribute name="name" /></entity></fetch>', 2, 'ck');
    assert(!pagedXml.includes('top="25"') && pagedXml.includes('count="25"') && pagedXml.includes('page="2"'), 'Expected preparePagedXml top->count swap');
    const totalWireXml = afCtx.preparePagedXml('<fetch top="50"><entity name="account"><attribute name="name" /></entity></fetch>', 1, '', true);
    assert(!totalWireXml.includes('top=') && totalWireXml.includes('count="50"') && totalWireXml.includes('page="1"') && totalWireXml.includes('returntotalrecordcount="true"'), 'Expected wire copy for Total Count to replace top with count+page+returntotalrecordcount');
    assert(afCtx.buildJsSnippet().includes('Xrm.WebApi.retrieveMultipleRecords'), 'Expected JS snippet with Xrm.WebApi');
    assert(afCtx.buildODataUrl().includes('/accounts?fetchXml='), 'Expected OData URL builder');
    afCtx.recordRecent('Test Query');
    assert.strictEqual(afStoreMem.get('recent')?.length, 1, 'Expected Recent query saved in DV.store');

    // Bulk Ops TOOL_LAUNCH handler exists
    const boHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_bulkops.html'), 'utf8');
    assert(boHtml.includes("type === 'TOOL_LAUNCH'") && boHtml.includes('ctx?.launchData?.fetchXml'), 'Bulk Operations should accept fetchXml launch payload');

    // Searchable table & field combobox filtering (matches Display Name & logical name + 150-item cap)
    const sampleGroups = [
      { label: 'Fields', items: [
        { value: 'attr:statecode', label: 'Status', sub: 'statecode' },
        { value: 'attr:name', label: 'Account Name', sub: 'name' }
      ]},
      { label: 'Related Tables', items: [
        { value: 'rel:1n:opp', label: '[1:N] Opportunity (parentaccountid)', sub: 'opportunity.parentaccountid' }
      ]}
    ];
    const byLogical = afCtx.filterSelectItems(sampleGroups, 'statecode');
    assert.strictEqual(byLogical.flat.length, 1, 'Search should match logical name statecode -> Status');
    assert.strictEqual(byLogical.flat[0].label, 'Status');
    const byRel = afCtx.filterSelectItems(sampleGroups, 'opport');
    assert.strictEqual(byRel.groups.length, 1 && byRel.groups[0].label === 'Related Tables' ? 1 : 0, 'Search should preserve Related Tables optgroup');
    const bigGroup = [{ label: 'Tables', items: Array.from({ length: 220 }, (_, i) => ({ value: `t${i}`, label: `Table ${i}`, sub: `new_t${i}` })) }];
    const capped = afCtx.filterSelectItems(bigGroup, '');
    assert(capped.flat.length === 150 && capped.truncated === true && capped.totalMatched === 220, 'Search list should cap rendered items at 150');

    // @me shortcut on systemuser lookup fields (inline @me button, dynamic eq-userid/ne-userid emission, lookup modal row)
    const ownerMeta = { name: 'ownerid', label: 'Owner', type: 'Owner', targets: ['systemuser', 'team'] };
    assert(afCtx.isUserLookup(ownerMeta) === true, 'ownerid targeting systemuser must be detected as user lookup');
    assert(afCtx.isUserLookup(accMap.get('primarycontactid')) === false, 'contact lookup must not be treated as user lookup');
    const ownerHtml = afCtx.makeValueControlHtml({ id: 'u1', op: 'eq', val: '' }, ownerMeta);
    assert(ownerHtml.includes('af-me-btn') && ownerHtml.includes('>@me<'), 'User lookup should render inline @me button');
    assert(!luHtml.includes('af-me-btn'), 'Non-user lookup should not render @me button');
    vm.runInContext("S.criteria = { id: 'root', kind: 'group', type: 'and', items: [{ id: 'u1', kind: 'cond', attr: 'ownerid', op: 'eq', val: '@me' }, { id: 'u2', kind: 'cond', attr: 'createdby', op: 'ne', val: '@me' }] };", afCtx);
    const meXml = vm.runInContext('buildFetchXml()', afCtx);
    assert(meXml.includes('attribute="ownerid" operator="eq-userid"') && meXml.includes('attribute="createdby" operator="ne-userid"'), 'Typing @me with eq/ne must emit dynamic eq-userid/ne-userid');
    vm.runInContext("S.lookupTarget = { targetEntity: 'systemuser', condNode: { id: 'u1', op: 'eq', val: '' }, isMulti: false };", afCtx);
    afCtx.document.getElementById('inp-lu-search').value = '';
    await afCtx.runLookupSearch();
    assert(afCtx.document.getElementById('lu-results').innerHTML.includes('@me (Current User)'), 'User lookup modal should pin @me (Current User) at top');

    // FetchXMLToSQL runtime detection: hidden on 404, shown on GET 200 or 405 POST-only, auto-hides on failure
    assert(!afHtml.includes('function toBasicSql'), 'Hand-rolled toBasicSql should be removed in favor of FetchXMLToSQL');
    let sqlFetchMode = '404';
    const openedTools = [];
    afCtx.DV.openTool = (id, payload) => openedTools.push({ id, payload });
    const origAfFetch = afCtx.DV.fetch;
    afCtx.DV.fetch = async (p, opts) => {
      if (p.startsWith('/FetchXMLToSQL')) {
        if (sqlFetchMode === '404') throw new Error('HTTP 404: Resource not found');
        if (sqlFetchMode === '405' && !opts?.method) throw new Error('HTTP 405: Method Not Allowed');
        return { Response: 'select "account0".name from Account as "account0"' };
      }
      return origAfFetch(p, opts);
    };
    sqlFetchMode = '404';
    await afCtx.probeFetchXmlToSql();
    assert.strictEqual(afCtx.document.getElementById('btn-to-sql').style.display, 'none', 'SQL button must stay hidden when FetchXMLToSQL returns 404');
    sqlFetchMode = 'get';
    await afCtx.probeFetchXmlToSql();
    assert.strictEqual(afCtx.document.getElementById('btn-to-sql').style.display, 'inline-flex', 'SQL button should appear when FetchXMLToSQL GET returns 200');
    await afCtx.openInSqlPlayground();
    assert(openedTools.some(t => t.id === 'sql-playground' && t.payload.sql.includes('from Account')), 'SQL click should pass FetchXMLToSQL Response to sql-playground');
    sqlFetchMode = '405';
    await afCtx.probeFetchXmlToSql();
    assert.strictEqual(vm.runInContext('S.sqlApiMode', afCtx), 'post', 'HTTP 405 on GET probe should switch to POST mode');
    sqlFetchMode = '404';
    await afCtx.openInSqlPlayground();
    assert.strictEqual(afCtx.document.getElementById('btn-to-sql').style.display, 'none', 'SQL button must hide if FetchXMLToSQL fails at click time');

    // Type-filtered FetchXML operators, date 'on' default, fiscal/next-X/hierarchy/multi-select ops, between dual inputs & like auto-wildcards
    assert.strictEqual(afCtx.defaultOpForAttr({ type: 'DateTime' }), 'on', 'DateTime default operator must be on, not eq');
    const dateOps = afCtx.getOperatorsForAttr({ type: 'DateTime' }).map(o => o.v);
    assert(dateOps[0] === 'on' && !dateOps.includes('eq') && dateOps.includes('next-seven-days') && dateOps.includes('last-seven-days') && dateOps.includes('this-fiscal-year') && dateOps.includes('olderthan-x-minutes') && dateOps.includes('between'), 'DateTime ops should lead with on, omit eq by default, and include next-X/fiscal/olderthan/between');
    assert(afCtx.getOperatorsForAttr({ type: 'DateTime' }, 'eq').some(o => o.v === 'eq'), 'Loaded DateTime eq operator should remain preserved for XML round-trip');
    const textOps = afCtx.getOperatorsForAttr({ type: 'String' }).map(o => o.v);
    assert(textOps.includes('like') && textOps.includes('not-begin-with') && textOps.includes('not-end-with') && !textOps.includes('today'), 'String ops should include negation text ops and exclude date ops');
    const msOps = afCtx.getOperatorsForAttr({ type: 'MultiSelectPicklist', isMultiSelect: true }).map(o => o.v);
    assert(msOps.includes('contain-values') && msOps.includes('not-contain-values'), 'MultiSelectPicklist ops should include contain-values/not-contain-values');
    const buOps = afCtx.getOperatorsForAttr({ type: 'Lookup', targets: ['businessunit'] }).map(o => o.v);
    assert(buOps.includes('eq-businessid') && buOps.includes('above') && buOps.includes('not-under'), 'Business Unit lookup ops should include eq-businessid and hierarchy ops');
    const usrOps = afCtx.getOperatorsForAttr(ownerMeta).map(o => o.v);
    assert(usrOps.includes('eq-useroruserteams') && usrOps.includes('eq-useroruserhierarchyandteams'), 'Owner lookup ops should include extended user/hierarchy ops');
    assert.strictEqual(afCtx.formatLikeValue('contoso'), '%contoso%');
    assert.strictEqual(afCtx.formatLikeValue('contoso%'), 'contoso%');
    assert.strictEqual(afCtx.formatLikeValue('%contoso%'), '%contoso%');
    const btwHtml = afCtx.makeValueControlHtml({ id: 'b1', op: 'between', val: '2026-01-01, 2026-12-31' }, accMap.get('createdon'));
    assert(btwHtml.includes('af-val-lo') && btwHtml.includes('af-val-hi') && btwHtml.includes('type="date"'), 'DateTime between should render dual date inputs');
    vm.runInContext("S.criteria = { id: 'root', kind: 'group', type: 'and', items: [{ id: 'l1', kind: 'cond', attr: 'name', op: 'like', val: 'contoso' }, { id: 'b1', kind: 'cond', attr: 'createdon', op: 'between', val: '2026-01-01, 2026-12-31' }] };", afCtx);
    const opXml = vm.runInContext('buildFetchXml()', afCtx);
    assert(opXml.includes('operator="like" value="%contoso%"'), 'like without wildcards should auto-wrap %...%');
    assert(opXml.includes('operator="between"') && opXml.includes('<value>2026-01-01</value>') && opXml.includes('<value>2026-12-31</value>'), 'between should emit two <value> elements');

    // Classic Advanced Find UX: aligned tabular grid, inline Select ghost row, vertical AND/OR brackets, horizontal Edit Columns strip + Configure Sorting, clickable primary Results link
    const uxRes = await vm.runInContext(`(async () => {
      S.criteria = { id: 'root', kind: 'group', type: 'and', items: [] };
      await addNodeFromSelection('root', 'attr:createdon');
      await addNodeFromSelection('root', 'attr:name');
      const count = S.criteria.items.length;
      const firstAttr = S.criteria.items[0].attr;
      const firstOp = S.criteria.items[0].op;
      S.selectedIds = new Set([S.criteria.items[0].id, S.criteria.items[1].id]);
      groupSelected('or');
      const gridHtml = renderGroupItemsHtml(S.criteria, 'account', true);

      await openEditColumnsModal('', 'sort');
      const modalPane = S.colModalPane;
      const colsHtml = document.getElementById('cols-selected').innerHTML;
      S.draftOrders = [{ attr: 'name', desc: false }];
      renderSortConfigPane();
      const sortHtml = document.getElementById('sort-config-rows').innerHTML;

      S.columns = [{ entity: 'account', alias: '', attr: 'name', width: 170 }];
      S.lastRows = [{ accountid: 'a0000001-0000-0000-0000-000000000001', name: 'Tailspin Toys' }];
      renderResultsTable();
      const tblHtml = document.getElementById('results-body').innerHTML;
      return { count, firstAttr, firstOp, gridHtml, modalPane, colsHtml, sortHtml, tblHtml };
    })()`, afCtx);
    assert.strictEqual(uxRes.count, 2);
    assert.strictEqual(uxRes.firstAttr, 'createdon');
    assert.strictEqual(uxRes.firstOp, 'on');
    assert(uxRes.gridHtml.includes('af-grid-hdr') && uxRes.gridHtml.includes('af-ghost-add') && uxRes.gridHtml.includes('>Select<'), 'Root query must render Classic tabular grid header + Select ghost row');
    assert(uxRes.gridHtml.includes('af-bracket or') && uxRes.gridHtml.includes('af-bracket-rail'), 'Grouped OR rules must render left vertical bracket rail');
    assert(!uxRes.gridHtml.includes('Match All (AND)'), 'Default root AND should stay visually clean without Match All banner');
    assert.strictEqual(uxRes.modalPane, 'sort');
    assert(uxRes.colsHtml.includes('af-col-hdr-card') && uxRes.colsHtml.includes('af-col-resizer'), 'Edit Columns must render horizontal column preview cards with drag resize handle');
    assert(uxRes.sortHtml.includes('Sort By:'), 'Configure Sorting must render Classic Sort By row');
    assert(uxRes.tblHtml.includes('af-rec-link') && uxRes.tblHtml.includes('Tailspin Toys') && uxRes.tblHtml.includes('<colgroup>') && uxRes.tblHtml.includes('dv-res-table') && enableResizeCalls >= 1, 'Results primary column must render clickable link + colgroup widths + call DV.ui.enableColumnResize');

    console.log('PASS: Advanced Find (Classic ribbon/grid/brackets/Edit Columns+Sort/Results links, FetchXML/SQL, ops, @me, CRUD, paging, snippets, Recent & Bulk Ops) verified');
  }

  // 17. Tool SemVer bumper helper checks
  {
    const { bumpSemver, extractManifestVersion, updateManifestVersion } = require(path.join(ROOT, 'scripts', 'bump-tool-versions.js'));
    assert.strictEqual(bumpSemver('3.0.0', 'patch'), '3.0.1');
    assert.strictEqual(bumpSemver('3.0.4', 'minor'), '3.1.0');
    assert.strictEqual(bumpSemver('3.2.5', 'major'), '4.0.0');
    const sample = '<!DOCTYPE html><head><script type="application/json" id="dvopentools-manifest">\n{\n  "id": "demo",\n  "version":        "3.0.0"\n}\n</script></head>';
    assert.strictEqual(extractManifestVersion(sample), '3.0.0');
    const bumped = updateManifestVersion(sample, '3.1.0');
    assert(bumped.includes('"version":        "3.1.0"'), 'updateManifestVersion should preserve spacing around version field');
    assert.strictEqual(extractManifestVersion(bumped), '3.1.0');
    console.log('PASS: Tool SemVer bumper helpers verified');
  }

  // 18. Host Check for Updates URL builder & deploy mode checks (zero background telemetry)
  await vm.runInContext(`(async () => {
    S.tabs = [{ tabId: 'tab_sql', toolId: 'sql-query' }];
    S.sessionUsedTools = new Set(['advanced-find']);
    S.tools = [{ id: 'advanced-find', name: 'Advanced Find', version: '3.0.0', source: 'embedded_bundle' }];
    assert.strictEqual(detectDeployMode(), 'aio');
    S.tools[0].source = 'dataverse_bundle';
    assert.strictEqual(detectDeployMode(), 'bundle');
    S.tools[0].source = 'local_bundle';
    assert.strictEqual(detectDeployMode(), 'bundle');
    S.tools[0].source = 'dataverse';
    assert.strictEqual(detectDeployMode(), 'wr');
    S.tools[0].source = 'static_folder';
    assert.strictEqual(detectDeployMode(), 'hosted');

    S.tools = [
      { id: 'advanced-find', name: 'Advanced Find', version: '3.0.0', source: 'dataverse_bundle' },
      { id: 'sql-query', name: 'SQL Query', version: '2.1.0', source: 'dataverse_bundle' },
      { id: 'custom-missing', name: 'Custom', version: '—', source: 'dataverse_bundle' },
      { id: 'file_drop_99', name: 'Local File', version: '1.0.0', source: 'local_file' }
    ];
    S.tabs.push({ tabId: 'tab_file', toolId: 'file_drop_99' });
    const updatesUrl = buildUpdatesUrl();
    assert(updatesUrl.startsWith(DOCS_BASE_URL + '/updates/#'), 'Updates URL should target /updates/#');
    assert(!updatesUrl.includes('crm.dynamics.com'), 'Updates URL must never include Dataverse org URL');
    const qs = new URLSearchParams(updatesUrl.split('#')[1] || '');
    assert.strictEqual(qs.get('h'), HOST_VERSION);
    assert.strictEqual(qs.get('m'), 'bundle');
    assert.strictEqual(qs.get('t'), 'advanced-find@3.0.0,sql-query@2.1.0,custom-missing@0.0.0');
    const used = (qs.get('u') || '').split(',').filter(Boolean);
    assert(used.includes('advanced-find') && used.includes('sql-query'), 'Updates URL should include session-used & open tab tools');
    assert(!used.includes('file_drop_99'), 'Updates URL should exclude local dropped files');

    let opened = null;
    window.open = (u, target, feat) => { opened = { u, target, feat }; };
    openCheckForUpdates();
    assert(opened && opened.u === updatesUrl && opened.target === '_blank' && opened.feat === 'noopener,noreferrer', 'openCheckForUpdates should open generated URL safely in new tab');
  })()`, hostCtx);
  console.log('PASS: Host Check for Updates URL builder and deploy mode detection verified');

  // 19. Migrated Row Counter & Flow Calendar DV SDK parity checks
  {
    // Row Counter
    const rcHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_rowcounter.html'), 'utf8');
    const rcScript = rcHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const rcEls = new Map(), rcHandlers = [];
    let rcExport = null, rcRateCalls = 0;
    const rcCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, encodeURIComponent,
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        body: new FakeEl('body'),
        getElementById: id => (rcEls.has(id) ? rcEls.get(id) : (rcEls.set(id, new FakeEl(id)), rcEls.get(id))),
        createElement: () => { const el = new FakeEl(); el.querySelector = () => new FakeEl(); return el; },
        querySelectorAll: () => [],
        addEventListener() {}
      },
      DV: {
        esc: s => String(s ?? ''),
        notify() {},
        showHeaders() {},
        exportCsv(f, h, r) { rcExport = { f, h, r }; },
        store: () => ({ get: () => null, set() {} }),
        getLastResponse: () => ({ headers: { 'x-ms-ratelimit-time-remaining-xrm-requests': '4999' } }),
        async fetch(p) {
          rcCtx.document.getElementById('stat-rate-val');
      rcRateCalls++;
          if (p.includes('/EntityDefinitions?')) return { value: [{ LogicalName: 'account', DisplayName: { UserLocalizedLabel: { Label: 'Account' } }, EntitySetName: 'accounts', PrimaryIdAttribute: 'accountid', IsCustomEntity: false }] };
          if (p.includes('RetrieveTotalRecordCount')) return { EntityRecordCountCollection: { Keys: ['account'], Values: [42] } };
          if (p.includes('/$count')) return { raw: '\uFEFF17' };
          return { value: [] };
        }
      }
    });
    rcCtx.window = rcCtx;
    rcCtx.parent = { postMessage() {} };
    rcCtx.addEventListener = (ev, fn) => { if (ev === 'message') rcHandlers.push(fn); };
    vm.runInContext(rcScript, rcCtx);
    for (const fn of rcHandlers) await fn({ origin: 'https://org.crm.dynamics.com', data: { source: 'dvopentools-host', type: 'CONTEXT_INIT', payload: { environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2' } } });
    await new Promise(r => setImmediate(r));
    assert.strictEqual(String(rcEls.get('counts_stat-total-tables').textContent), '1', 'Row Counter merged counts tab should load 1 entity on CONTEXT_INIT');
    assert.strictEqual(rcEls.get('counts_stat-rate-val').textContent, '4999');
    assert(rcScript.includes("replace(/^\\uFEFF/, '')"), '$count BOM integer fallback must remain intact');
    rcEls.get('counts_btn-sample-toggle').listeners.click?.[0]?.();
    rcEls.get('counts_btn-export-csv').listeners.click?.[0]?.();
    assert(rcExport && rcExport.r.length === 10 && rcRateCalls >= 1, 'Row Counter sample + CSV export via DV must succeed');

    // Flow Calendar
    const fcHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_flowcalendar.html'), 'utf8');
    const fcScript = fcHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const fcEls = new Map(), fcHandlers = [];
    let fcCopied = '';
    const fcCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, encodeURIComponent,
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        body: new FakeEl('body'),
        getElementById: id => (fcEls.has(id) ? fcEls.get(id) : (fcEls.set(id, new FakeEl(id)), fcEls.get(id))),
        createElement: () => { const el = new FakeEl(); el.querySelector = () => new FakeEl(); return el; },
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener() {}
      },
      DV: {
        esc: s => String(s ?? ''),
        notify() {},
        setTitle() {},
        showHeaders() {},
        copyText: async txt => { fcCopied = txt; },
        store: () => ({ get: () => null, set() {} }),
        async fetch(p) {
          if (p.includes('/workflows?')) return { value: [{ workflowid: 'wf-1', name: 'Test Flow', category: 5 }] };
          if (p.includes('/flowruns?')) return { value: [{ flowrunid: 'r-1', name: 'run-1', workflowid: 'wf-1', starttime: new Date().toISOString(), status: 'Succeeded' }] };
          return { value: [] };
        }
      }
    });
    fcCtx.window = fcCtx;
    fcCtx.parent = { postMessage() {} };
    fcCtx.addEventListener = (ev, fn) => { if (ev === 'message') fcHandlers.push(fn); };
    vm.runInContext(fcScript, fcCtx);
    for (const fn of fcHandlers) await fn({ origin: 'https://org.crm.dynamics.com', data: { source: 'dvopentools-host', type: 'CONTEXT_INIT', payload: { environmentUrl: 'https://org.crm.dynamics.com', apiVersion: '9.2', environmentId: 'env-fc-1' } } });
    await fcCtx.loadFlowsAndRuns();
    assert.strictEqual(vm.runInContext('flowRuns.length', fcCtx), 1);
    fcCtx.document.getElementById('modal-run-id').textContent = 'run-1';
    fcCtx.document.getElementById('modal-copy-id').listeners.click?.[0]?.();
    assert.strictEqual(fcCopied, 'run-1');
    fcCtx.useSampleData();
    assert(vm.runInContext('flowRuns.length', fcCtx) > 10, 'Flow Calendar sample runs should populate');
    console.log('PASS: Migrated Row Counter & Flow Calendar DV SDK, $count BOM handling, headers, and sample modes verified');
  }

  // 20. Hosted Direct Bearer Token (CORS) mode: JWT validation, zero token storage, frame fetch auth injection, and 401/expired recovery
  {
    const hostHtml = fs.readFileSync(path.join(ROOT, 'dvot_host.html'), 'utf8');
    const hostScript = hostHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1];
    const manifest = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, 'manifest.json'), 'utf8'));

    const mockApiCalls = [];
    let activeToken = '';
    const corsMockSrv = http.createServer((req, res) => {
      const u = (req.url || '').split('?')[0];
      if (u.startsWith('/_proxy/') || u.includes('/WebResources/') || u.includes('/webresourceset')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unexpected non-direct endpoint hit in Direct CORS mode: ${u}` } }));
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Authorization, Accept, Content-Type, OData-MaxVersion, OData-Version, Prefer'
        });
        res.end();
        return;
      }
      const auth = String(req.headers.authorization || '');
      mockApiCalls.push({ method: req.method, url: req.url, auth });
      if (auth !== `Bearer ${activeToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid or expired Bearer token' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      if (u.endsWith('/WhoAmI')) {
        res.end(JSON.stringify({ UserId: '00000000-0000-0000-0000-0000000000d1', OrganizationId: 'org-cors-1' }));
      } else if (u.includes('/systemusers(')) {
        res.end(JSON.stringify({ fullname: 'Direct CORS User', internalemailaddress: 'direct@contoso.com' }));
      } else if (u.includes('RetrieveCurrentOrganization')) {
        res.end(JSON.stringify({ Detail: { EnvironmentId: 'env-direct-cors-1' } }));
      } else if (u.endsWith('/accounts')) {
        res.end(JSON.stringify({ value: [{ accountid: 'acc-1', name: 'Contoso Direct' }] }));
      } else {
        res.end(JSON.stringify({ value: [] }));
      }
    });
    await new Promise((resolve, reject) => corsMockSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
    const mockOrigin = `http://127.0.0.1:${corsMockSrv.address().port}`;

    try {
      const storageMap = new Map();
      const fakeLocalStorage = {
        getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: k => storageMap.delete(k)
      };
      class DirectEl extends FakeEl {
        constructor(id) {
          super(id);
          this.classList = {
            _set: new Set(),
            add: c => this.classList._set.add(c),
            remove: c => this.classList._set.delete(c),
            toggle: (c, force) => (force === undefined ? (this.classList._set.has(c) ? this.classList._set.delete(c) : this.classList._set.add(c)) : (force ? this.classList._set.add(c) : this.classList._set.delete(c))),
            contains: c => this.classList._set.has(c)
          };
          this.style = {};
          this.dataset = {};
          this.options = [];
        }
        focus() {}
        scrollBy() {}
        appendChild() {}
        querySelector() { return new DirectEl(); }
        querySelectorAll() { return []; }
        remove() {}
      }
      const els = new Map();
      const doc = {
        title: 'Dataverse Open Tools',
        documentElement: { dataset: {} },
        getElementById: id => (els.has(id) ? els.get(id) : (els.set(id, new DirectEl(id)), els.get(id))),
        createElement: () => new DirectEl(),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener() {}
      };
      const directCtx = vm.createContext({
        console, Math, Date, Map, Set, Promise, URLSearchParams, Blob, Response, Headers, Request, performance, URL: globalThis.URL,
        DecompressionStream, CompressionStream, TextEncoder, Uint8Array, TypeError,
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        btoa: s => Buffer.from(s, 'binary').toString('base64'),
        localStorage: fakeLocalStorage,
        DOMParser: class { parseFromString() { return { getElementById: () => null }; } },
        setTimeout: () => 1, clearTimeout() {},
        location: { origin: 'https://dataverseopentools.github.io', protocol: 'https:', hostname: 'dataverseopentools.github.io', host: 'dataverseopentools.github.io', pathname: '/dvot/dvot_host.html', search: '' },
        document: doc,
        navigator: { clipboard: { writeText: async () => {} } },
        addEventListener() {},
        fetch: async (input, init) => {
          const urlStr = typeof input === 'string' ? input : String(input?.url || '');
          if (urlStr === 'tools/manifest.json') return { ok: true, json: async () => manifest };
          return fetch(input, init);
        },
        assert
      });
      directCtx.window = directCtx;
      directCtx.parent = directCtx;
      vm.runInContext(hostScript.replace(/\binit\(\);\s*$/, ''), directCtx);

      const expFuture = Math.floor(Date.now() / 1000) + 3600;
      const expPast = Math.floor(Date.now() / 1000) - 300;
      const validJwt = makeFakeJwt({ aud: mockOrigin, exp: expFuture, upn: 'dev@contoso.com' });
      const freshJwt = makeFakeJwt({ aud: mockOrigin, exp: expFuture + 3600, upn: 'dev@contoso.com' });
      const expiredJwt = makeFakeJwt({ aud: mockOrigin, exp: expPast });
      const wrongAudJwt = makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: expFuture });
      activeToken = validJwt;

      directCtx.__testInputs = { mockOrigin, validJwt, freshJwt, expiredJwt, wrongAudJwt };
      await vm.runInContext(`(async () => {
        const { mockOrigin, validJwt, expiredJwt, wrongAudJwt } = __testInputs;

        assert.strictEqual(normalizeEnvUrl('myorg.crm.dynamics.com/main.aspx'), 'https://myorg.crm.dynamics.com');
        assert.strictEqual(normalizeEnvUrl('http://remote.example.com'), '');
        assert.strictEqual(normalizeEnvUrl(mockOrigin), mockOrigin);

        assert.strictEqual(normalizeBearerTokenInput('  Bearer ' + validJwt + '  '), validJwt);
        assert.strictEqual(normalizeBearerTokenInput(JSON.stringify({ accessToken: validJwt })), validJwt);

        assert.strictEqual(inspectJwtToken(expiredJwt, mockOrigin).expired, true);
        assert.strictEqual(inspectJwtToken(wrongAudJwt, '').nonDataverseAud, true);
        assert.strictEqual(inspectJwtToken(wrongAudJwt, mockOrigin).audMismatch, true);
        const goodInfo = inspectJwtToken(validJwt, '');
        assert.strictEqual(goodInfo.validFormat, true);
        assert.strictEqual(goodInfo.expired, false);
        assert.strictEqual(goodInfo.audMismatch, false);
        assert.strictEqual(goodInfo.audEnvUrl, mockOrigin);

        // Reject wrong-audience token even with empty Environment URL
        setConnTab('direct');
        document.getElementById('direct-env-input').value = '';
        document.getElementById('direct-token-input').value = JSON.stringify({ accessToken: wrongAudJwt });
        updateDirectModalState(true);
        assert.strictEqual(document.getElementById('direct-env-input').value, '', 'Non-Dataverse aud must never populate Environment URL');
        await saveProxyUrl();
        assert.strictEqual(S.directToken, '', 'Wrong-audience token must be rejected before connecting');

        // Auto-populate Environment URL from pasted token aud and connect cleanly with empty initial env input
        document.getElementById('direct-token-input').value = 'Bearer ' + validJwt;
        updateDirectModalState(true);
        assert.strictEqual(document.getElementById('direct-env-input').value, mockOrigin, 'Environment URL should auto-fill from JWT aud');
        document.getElementById('direct-env-input').value = '';
        await saveProxyUrl();
        assert.strictEqual(document.getElementById('direct-env-input').value, mockOrigin, 'saveProxyUrl should fallback-populate Environment URL from JWT aud');
        assert.strictEqual(S.cfg.authMode, 'direct');
        assert.strictEqual(S.cfg.directEnvUrl, mockOrigin);
        assert.strictEqual(S.directToken, validJwt);
        assert.strictEqual(S.ctx.userName, 'Direct CORS User');
        assert.strictEqual(S.ctx.environmentId, 'env-direct-cors-1');
        assert.strictEqual(S.ctx.environmentUrl, mockOrigin);
        assert.strictEqual(S.ctx.dataverseUrl, mockOrigin);
        assert(document.getElementById('proxy-btn').textContent.startsWith('🟢 Direct:'), 'Header pill must show Direct connection');
        assert.strictEqual(document.getElementById('st-conn').textContent, '🟢 Direct CORS');

        // Explicit refresh must keep using static manifest in Direct mode (no /WebResources calls)
        await discoverTools(true);
        assert.strictEqual(S.tools.length, ${manifest.length});
      })()`, directCtx);

      // Security check: JWT never touched localStorage or S.cfg
      for (const [k, v] of storageMap.entries()) {
        assert(!v.includes(validJwt), `Bearer token leaked into localStorage key ${k}!`);
      }
      assert(!('directToken' in JSON.parse(storageMap.get('dvot_cfg') || '{}')), 'directToken key must never exist in saved config');

      // Frame fetch interception injects Authorization + credentials:'omit' for BOTH relative /api/data/ and full org URLs
      const capturedFrameFetch = [];
      await vm.runInContext(`(async () => {
        const fakeFrame = {
          contentWindow: {
            Response, Headers, Request,
            fetch: async (url, init) => {
              __captureFetch(typeof url === 'string' ? url : url.url, init);
              return new Response(JSON.stringify({ value: [{ name: 'Acc1' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
          }
        };
        interceptFrameFetch(fakeFrame, 'tab-direct-1');
        await fakeFrame.contentWindow.fetch('/api/data/v9.2/accounts?$top=1');
        await fakeFrame.contentWindow.fetch(__testInputs.mockOrigin + '/api/data/v9.2/accounts?$top=2', {
          headers: { Prefer: 'odata.include-annotations="*"' }
        });
      })()`, Object.assign(directCtx, { __captureFetch: (u, init) => capturedFrameFetch.push({ u, init }) }));

      assert.strictEqual(capturedFrameFetch.length, 2);
      assert.strictEqual(capturedFrameFetch[0].u, `${mockOrigin}/api/data/v9.2/accounts?$top=1`);
      assert.strictEqual(capturedFrameFetch[0].init.credentials, 'omit');
      assert.strictEqual(capturedFrameFetch[0].init.headers.Authorization, `Bearer ${validJwt}`);
      assert.strictEqual(capturedFrameFetch[1].u, `${mockOrigin}/api/data/v9.2/accounts?$top=2`);
      assert.strictEqual(capturedFrameFetch[1].init.credentials, 'omit');
      assert.strictEqual(capturedFrameFetch[1].init.headers.Authorization, `Bearer ${validJwt}`);
      assert.strictEqual(capturedFrameFetch[1].init.headers.Prefer, 'odata.include-annotations="*"');

      // CORS-masked expired JWT recovery flow (#auth-direct-box)
      activeToken = freshJwt;
      await vm.runInContext(`(async () => {
        const corsFrame = {
          contentWindow: {
            Response, Headers, Request,
            fetch: async (url, init) => {
              // Simulate Dataverse omitting CORS header on expired token -> browser throws TypeError, succeeds once token refreshed
              if (init?.headers?.Authorization !== 'Bearer ' + __testInputs.freshJwt) {
                throw new TypeError('Failed to fetch');
              }
              return new Response(JSON.stringify({ value: [{ ok: true }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
          }
        };
        S.directToken = __testInputs.expiredJwt;
        interceptFrameFetch(corsFrame, 'tab-direct-2');
        const reqPromise = corsFrame.contentWindow.fetch('/api/data/v9.2/accounts?$top=1');
        // Wait a tick for auth modal to open cleanly with #auth-direct-box
        for (let i = 0; i < 5 && !S.authPromptPromise; i++) await Promise.resolve();
        assert(S.authPromptPromise, 'Expired Direct JWT on CORS TypeError should open #auth-modal');
        assert.strictEqual(document.getElementById('auth-direct-box').style.display, 'block');
        document.getElementById('auth-direct-token').value = __testInputs.freshJwt;
        await retryAuthConnection();
        const recoveredRes = await reqPromise;
        assert.strictEqual(recoveredRes.status, 200);
        const body = await recoveredRes.json();
        assert.strictEqual(body.value[0].ok, true);
      })()`, directCtx);

      for (const [k, v] of storageMap.entries()) {
        assert(!v.includes(freshJwt), `Refreshed Bearer token leaked into localStorage key ${k}!`);
      }
      assert(mockApiCalls.length >= 6, 'Expected mock Dataverse API calls across context & reconnect tests');
      console.log('PASS: Hosted Direct Bearer Token (CORS) validation, zero-storage, frame fetch injection, and expired token reconnect verified');
    } finally {
      await new Promise(resolve => corsMockSrv.close(resolve));
    }
  }

  // 21. Shared Host Grid & Universal Column Resize SDK checks (DV.ui.bindDragResize, enableColumnResize, renderGrid) + FetchXML/SQL adoption
  {
    const hostHtml = fs.readFileSync(path.join(ROOT, 'dvot_host.html'), 'utf8');
    const hostScript = hostHtml.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1];

    class MiniNode {
      constructor(tag = 'div', ownerDoc = null) {
        this.tagName = String(tag).toUpperCase();
        this.ownerDocument = ownerDoc;
        this.className = '';
        this.children = [];
        this.attributes = {};
        this.dataset = {};
        this.style = {};
        this.listeners = {};
        this._innerHTML = '';
        this.title = '';
        this.colSpan = 1;
        this.classList = {
          _s: new Set(),
          add: (...cs) => cs.forEach(c => this.classList._s.add(c)),
          remove: (...cs) => cs.forEach(c => this.classList._s.delete(c)),
          contains: c => this.classList._s.has(c),
          toggle: (c, f) => (f === undefined ? (this.classList._s.has(c) ? this.classList._s.delete(c) : this.classList._s.add(c)) : (f ? this.classList._s.add(c) : this.classList._s.delete(c)))
        };
      }
      get innerHTML() { return this._innerHTML; }
      set innerHTML(v) { this._innerHTML = String(v || ''); }
      get cells() { return this.children; }
      setAttribute(k, v) { this.attributes[k] = String(v); }
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); }
      appendChild(ch) { ch.ownerDocument = this.ownerDocument; this.children.push(ch); return ch; }
      prepend(ch) { ch.ownerDocument = this.ownerDocument; this.children.unshift(ch); return ch; }
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
      removeEventListener() {}
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const ch of (n.children || [])) {
            if ((sel === '.dv-th-resizer, .af-th-resizer' && ch.className === 'dv-th-resizer') ||
                (sel === 'th.dv-th-sort' && ch.tagName === 'TH' && String(ch.className).includes('dv-th-sort'))) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) {
        if (sel === 'colgroup' || sel === ':scope > colgroup') return this.children.find(c => c.tagName === 'COLGROUP') || null;
        return this.querySelectorAll(sel)[0] || null;
      }
    }

    const hostDoc = new MiniNode('document');
    const hostEls = new Map();
    const vmDoc = {
      documentElement: new MiniNode('html'),
      getElementById: id => (hostEls.has(id) ? hostEls.get(id) : (hostEls.set(id, new MiniNode('div', hostDoc)), hostEls.get(id))),
      createElement: t => new MiniNode(t, hostDoc),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {}
    };
    const hostVm = vm.createContext({
      console, Math, Date, Map, Set, Promise, URLSearchParams, Blob, Response, URL: globalThis.URL,
      DecompressionStream, CompressionStream, TextEncoder, Uint8Array,
      setTimeout: () => 1, clearTimeout() {},
      fetch: async () => ({ ok: false, json: async () => ({}) }),
      location: { origin: 'https://org.crm.dynamics.com', protocol: 'https:', hostname: 'org.crm.dynamics.com', pathname: '/WebResources/dvot_host.html', search: '' },
      document: vmDoc,
      navigator: { clipboard: { writeText: async () => {} } },
      addEventListener() {}
    });
    hostVm.window = hostVm;
    hostVm.parent = hostVm;
    vm.runInContext(hostScript.replace(/\binit\(\);\s*$/, ''), hostVm);

    const fDocListeners = {};
    const fHead = new MiniNode('head');
    const fBody = new MiniNode('body');
    const fDoc = {
      documentElement: new MiniNode('html'),
      head: fHead,
      body: fBody,
      createElement: t => new MiniNode(t, fDoc),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => { (fDocListeners[ev] ||= []).push(fn); },
      removeEventListener: (ev, fn) => { fDocListeners[ev] = (fDocListeners[ev] || []).filter(x => x !== fn); }
    };
    fDoc.documentElement.ownerDocument = fDoc;
    fBody.ownerDocument = fDoc;
    const fWin = { document: fDoc, getComputedStyle: () => ({ position: 'sticky' }) };
    fDoc.defaultView = fWin;
    hostVm.__testFrame = { dataset: {}, contentWindow: fWin, contentDocument: fDoc };

    const gridCheck = vm.runInContext(`(() => {
      S.tabs = [{ tabId: 't-grid', toolId: 'fetchxml-playground', name: 'FetchXML', icon: '🔍', type: 'wr' }];
      injectToolRuntime(__testFrame, 't-grid');
      const dv = __testFrame.contentWindow.DV;

      const fCreate = t => __testFrame.contentDocument.createElement(t);
      const mkTbl = (thsSpec, noRz = false) => {
        const tbl = fCreate('table');
        if (noRz) tbl.setAttribute('data-no-col-resize', '1');
        const thead = fCreate('thead');
        const tr = fCreate('tr');
        thsSpec.forEach(s => {
          const th = fCreate('th');
          if (s.span) th.colSpan = s.span;
          tr.appendChild(th);
        });
        thead.appendChild(tr);
        tbl.tHead = { rows: [tr] };
        tbl.appendChild(thead);
        return tbl;
      };

      const goodTbl = mkTbl([{}, {}, {}]);
      dv.ui.enableColumnResize(goodTbl);
      const handlesGood = goodTbl.querySelectorAll('.dv-th-resizer, .af-th-resizer').length;

      const spanTbl = mkTbl([{ span: 2 }, {}]);
      dv.ui.enableColumnResize(spanTbl);
      const handlesSpan = spanTbl.querySelectorAll('.dv-th-resizer, .af-th-resizer').length;

      const skipTbl = mkTbl([{}, {}], true);
      dv.ui.enableColumnResize(skipTbl);
      const handlesSkip = skipTbl.querySelectorAll('.dv-th-resizer, .af-th-resizer').length;

      const ctn = fCreate('div');
      const sampleRows = [
        { '@odata.etag': 'W/"1"', name: 'Beta Corp', statecode: 0, 'statecode@OData.Community.Display.V1.FormattedValue': 'Active', revenue: null, note: 'A'.repeat(200) },
        { name: 'Alpha Inc', statecode: 1, 'statecode@OData.Community.Display.V1.FormattedValue': 'Inactive', revenue: 500, note: 'Short' }
      ];
      dv.ui.renderGrid(ctn, sampleRows, { maxCellChars: 50 });
      const html1 = ctn.innerHTML;
      ctn._dvGridState.sortCol = 'name';
      ctn._dvGridState.sortDesc = false;
      ctn._dvGridState.colWidths.name = 260;
      dv.ui.renderGrid(ctn, sampleRows);
      const htmlSorted = ctn.innerHTML;
      dv.ui.renderGrid(ctn, sampleRows, { resetState: true });
      const htmlReset = ctn.innerHTML;

      return {
        hasSharedCss: __testFrame.contentDocument.head.children.some(c => c.id === 'dvopentools-shared-css' && c.textContent.includes('.dv-th-resizer')),
        hasHelpers: typeof dv.ui.bindDragResize === 'function' && typeof dv.ui.enableColumnResize === 'function' && typeof dv.ui.renderGrid === 'function',
        handlesGood, handlesSpan, handlesSkip,
        html1, htmlSorted, htmlReset
      };
    })()`, hostVm);

    assert(gridCheck.hasSharedCss && gridCheck.hasHelpers, 'Host must inject .dv-th-resizer CSS and expose DV.ui grid/resize helpers');
    assert.strictEqual(gridCheck.handlesGood, 3, 'Expected resize handles on all 3 table headers');
    assert.strictEqual(gridCheck.handlesSpan, 0, 'Merged colspan header tables must be skipped safely');
    assert.strictEqual(gridCheck.handlesSkip, 0, 'data-no-col-resize tables must be skipped safely');
    assert(gridCheck.html1.includes('dv-raw-sub') && !gridCheck.html1.includes('@odata.etag'), 'renderGrid must strip @odata annotations and render .dv-raw-sub');
    assert(gridCheck.html1.includes('A'.repeat(49) + '…') && gridCheck.html1.includes('title="' + 'A'.repeat(200) + '"'), 'maxCellChars must truncate displayed cell text while preserving full title tooltip');
    assert(gridCheck.htmlSorted.indexOf('Alpha Inc') < gridCheck.htmlSorted.indexOf('Beta Corp'), 'renderGrid sorting should place Alpha Inc before Beta Corp');
    assert(gridCheck.htmlSorted.includes('<col style="width:260px;">'), 'renderGrid must preserve saved colWidths across re-renders');
    assert(gridCheck.htmlReset.indexOf('Beta Corp') < gridCheck.htmlReset.indexOf('Alpha Inc') && !gridCheck.htmlReset.includes('<col style="width:260px;">'), 'resetState: true must reset sort and widths on new queries');

    const fxHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_fetchxml.html'), 'utf8');
    const sqlHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_sql.html'), 'utf8');
    const waHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_webapi.html'), 'utf8');
    const ppHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_powerplatformapi.html'), 'utf8');
    const pvHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_personalviews.html'), 'utf8');
    assert(fxHtml.includes('DV.ui.renderGrid(') && !fxHtml.includes('.fx-raw-sub'), 'FetchXML Runner should delegate grid rendering to DV.ui.renderGrid');
    assert(sqlHtml.includes('DV.ui.renderGrid(') && !sqlHtml.includes('.sql-raw-sub'), 'SQL Query should delegate grid rendering to DV.ui.renderGrid');
    assert(waHtml.includes('DV.ui.renderGrid(') && !waHtml.includes('.oa-raw-sub'), 'Web API Explorer should delegate grid rendering to DV.ui.renderGrid');
    assert(ppHtml.includes('DV.ui.renderGrid(') && ppHtml.includes('maxCellChars: 160'), 'Power Platform API should delegate grid rendering with maxCellChars to DV.ui.renderGrid');
    assert(pvHtml.includes('DV.ui?.enableColumnResize?.($(\'tbl-results\')'), 'Personal Views Runner should persist resized widths via DV.ui.enableColumnResize');

    console.log('PASS: Shared Host grid & universal column resize SDK + FetchXML/SQL/WebAPI/PP/PV adoption verified');
  }

  // 22. Merged tools (29 real HTML tools, 10 native multi-tab), collapsible sidebar, Recents & Task Launchpad checks
  {
    const suiteHostScript = hostHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/gi).slice(-1)[0]
      .replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    const suiteEls = new Map();
    const makeEl = (tag = 'div') => {
      const el = new FakeEl();
      el.tagName = tag.toUpperCase();
      el.children = [];
      el.appendChild = c => { el.children.push(c); return c; };
      el.insertBefore = c => { el.children.push(c); return c; };
      el.remove = () => {};
      el.querySelectorAll = () => [];
      el.querySelector = () => null;
      return el;
    };
    const framesEl = makeEl('div');
    const createdFrames = [];
    const postedMsgs = [];
    const suiteDoc = {
      title: 'Dataverse Open Tools',
      documentElement: makeEl('html'),
      body: makeEl('body'),
      getElementById: id => {
        if (id === 'frames') return framesEl;
        if (!suiteEls.has(id)) suiteEls.set(id, makeEl('div'));
        return suiteEls.get(id);
      },
      createElement: tag => {
        const el = makeEl(tag);
        el.contentWindow = { postMessage: (msg) => postedMsgs.push({ tabId: el.dataset.tabId, msg }) };
        if (tag === 'iframe') createdFrames.push(el);
        return el;
      },
      querySelectorAll: sel => {
        if (sel === '.tool-frame') return createdFrames;
        return [];
      },
      querySelector: sel => {
        const m = sel.match(/\.tool-frame\[data-tab-id="([^"]+)"\]/);
        if (m) return createdFrames.find(f => f.dataset.tabId === m[1]) || null;
        return null;
      },
      addEventListener() {}
    };
    const sCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, URLSearchParams, Blob, Response,
      DecompressionStream, CompressionStream, TextEncoder, Uint8Array,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      URL: { createObjectURL: () => 'blob:s', revokeObjectURL() {} },
      setTimeout: () => 1, clearTimeout() {},
      location: { origin: 'https://org.crm.dynamics.com', protocol: 'https:', hostname: 'org.crm.dynamics.com', search: '' },
      document: suiteDoc,
      navigator: { clipboard: { writeText: async () => {} } },
      addEventListener() {},
      assert
    });
    sCtx.window = sCtx;
    vm.runInContext(suiteHostScript.replace(/\binit\(\);\s*$/, ''), sCtx);
    sCtx.manifestData = manifest;
    sCtx.postedMsgs = postedMsgs;
    await vm.runInContext(`(async () => {
      S.tools = manifestData.map(m => ({ id: m.id, name: m.name, icon: m.icon, category: m.category, description: m.description, version: m.version, wrName: m.wrName }));
      assert.strictEqual(S.tools.length, 33, 'Expected 33 real tools in manifest');

      const tId = await openTool('wr-manager', { q: 'Xrm.Page', _tab: 'search' });
      assert.strictEqual(S.tabs.length, 1);
      assert.strictEqual(S.tabs[0].toolId, 'wr-manager');
      assert.deepStrictEqual(S.launchPayloads[tId], { q: 'Xrm.Page', _tab: 'search' });

      const tId2 = await openTool('wr-manager', { _tab: 'manager' });
      assert.strictEqual(tId2, tId, 'Re-opening merged tool should reuse existing tab and post TOOL_LAUNCH');
      assert(postedMsgs.some(p => p.tabId === tId && p.msg.type === 'TOOL_LAUNCH' && p.msg.payload._tab === 'manager'));
      assert.strictEqual(S.recentTools[0], 'wr-manager');

      toggleCategoryCollapse('Query');
      assert(S.collapsedCats.has('Query'));
      renderSidebar();
      assert(!document.getElementById('sidebar-list').innerHTML.includes('data-id="advanced-find"'), 'Collapsed Query category must hide items');
      toggleCategoryCollapse('Query');
      renderSidebar();
      assert(document.getElementById('sidebar-list').innerHTML.includes('data-id="advanced-find"'), 'Expanded Query category must show items');

      showHomeLaunchpad();
      const lpHtml = document.getElementById('lp-body').innerHTML;
      assert(lpHtml.includes('Recently Used') && lpHtml.includes('Web Resources') && lpHtml.includes('What are you trying to do?'), 'Launchpad must show Recents and task cards');
      assert(lpHtml.includes('data-lp-tab='), 'Task Launchpad pills must include data-lp-tab targets for merged sub-tabs');

      closeTab(tId);
      assert.strictEqual(S.tabs.length, 0);
    })()`, sCtx);
    // Also verify all 10 merged HTML files contain native router hooks and zero old suite wrappers
    const mergedFiles = [
      ['dvot_solutioninspector.html', ['inspector', 'layers']],
      ['dvot_rowcounter.html', ['counts', 'storage']],
      ['dvot_recordinspector.html', ['fields', 'audit']],
      ['dvot_schemabrowser.html', ['schema', 'labels', 'erd']],
      ['dvot_plugins.html', ['steps', 'traces', 'webhooks']],
      ['dvot_accesschecker.html', ['access', 'roles', 'field-security']],
      ['dvot_wrmanager.html', ['manager', 'search']],
      ['dvot_processchain.html', ['inventory', 'cascade']],
      ['dvot_flowschedules.html', ['schedules', 'connections']],
      ['dvot_personalviews.html', ['views', 'settings']]
    ];
    for (const [fn, keys] of mergedFiles) {
      const h = fs.readFileSync(path.join(TOOLS_DIR, fn), 'utf8');
      assert(h.includes('__dvRegisterSub') && h.includes('__dvBootSuite'), `${fn} missing merged suite router`);
      for (const k of keys) {
        assert(h.includes(`id="dv-panel-${k}"`), `${fn} missing panel dv-panel-${k}`);
      }
    }
    console.log('PASS: 33 real tools (10 native multi-tab), _tab routing, collapsible sidebar, Recents, and Task Launchpad verified');
  }

  // 23. Shared code highlighter, prettifier & overlay editor SDK checks
  {
    const hlHostScript = hostHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/gi).slice(-1)[0]
      .replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    const hCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, URLSearchParams, Blob, Response,
      DecompressionStream, CompressionStream, TextEncoder, Uint8Array,
      atob: s => Buffer.from(s, 'base64').toString('binary'),
      btoa: s => Buffer.from(s, 'binary').toString('base64'),
      URL: { createObjectURL: () => 'blob:h', revokeObjectURL() {} },
      setTimeout: () => 1, clearTimeout() {},
      location: { origin: 'https://org.crm.dynamics.com', protocol: 'https:', hostname: 'org.crm.dynamics.com', search: '' },
      DOMParser: class {
        parseFromString(str) {
          if (String(str).includes('INVALID')) return { querySelector: () => ({}) };
          return { querySelector: () => null, _raw: str };
        }
      },
      XMLSerializer: class { serializeToString(d) { return d._raw || '<fetch/>'; } },
      document: {
        title: 'DVOT',
        documentElement: new FakeEl('html'),
        body: new FakeEl('body'),
        getElementById: () => new FakeEl(),
        createElement: () => new FakeEl(),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener() {}
      },
      navigator: { clipboard: { writeText: async () => {} } },
      addEventListener() {},
      assert
    });
    hCtx.window = hCtx;
    vm.runInContext(hlHostScript.replace(/\binit\(\);\s*$/, ''), hCtx);
    const hlRes = vm.runInContext(`(() => {
      const jsonHl = highlightCode('{"name":"<img src=x onerror=1>","count":42,"ok":true}', 'json');
      const xmlHl = highlightCode('<fetch top="5"><!-- note --><entity name="account"/></fetch>', 'xml');
      const sqlHl = highlightCode("SELECT TOP 10 [name] FROM account WHERE name = 'SELECT'", 'sql');
      const jsHl = highlightCode('const x = await fetch("/api"); // comment', 'js');
      const cssHl = highlightCode('@media screen { .a { color: #ff0000; --v: 10px; } }', 'css');
      const shHl = highlightCode('# test\\n$token = (pac auth token)\\ncurl -X GET "$URL"', 'shell');
      const autoJson = highlightCode('{"a":1}', 'auto');
      const huge = highlightCode('{"a":"' + 'x'.repeat(150010) + '"}', 'json');
      const fmtJson = formatCode('{"a":1,"b":[2,3]}', 'json');
      const fmtSql = formatCode("SELECT a, b FROM account WHERE a = 'x, y' AND b = 1", 'sql');
      const fmtJs = formatCode('function f(){const a="x;y";return a;}', 'js');
      return { jsonHl, xmlHl, sqlHl, jsHl, cssHl, shHl, autoJson, huge, fmtJson, fmtSql, fmtJs };
    })()`, hCtx);
    assert(hlRes.jsonHl.includes('class="hl-key"') && hlRes.jsonHl.includes('class="hl-num"') && hlRes.jsonHl.includes('class="hl-bool"'), 'JSON highlight missing token classes');
    assert(!hlRes.jsonHl.includes('<img') && hlRes.jsonHl.includes('&lt;img'), 'Highlighter must HTML-escape untrusted content');
    assert(hlRes.xmlHl.includes('class="hl-tag"') && hlRes.xmlHl.includes('class="hl-attr"') && hlRes.xmlHl.includes('class="hl-cmt"'), 'XML highlight missing token classes');
    assert(hlRes.sqlHl.includes('class="hl-kw"') && hlRes.sqlHl.includes('class="hl-str"') && hlRes.sqlHl.includes('class="hl-attr"'), 'SQL highlight missing token classes');
    assert(hlRes.jsHl.includes('class="hl-kw"') && hlRes.jsHl.includes('class="hl-fn"') && hlRes.jsHl.includes('class="hl-cmt"'), 'JS highlight missing token classes');
    assert(hlRes.cssHl.includes('class="hl-kw"') && hlRes.cssHl.includes('class="hl-num"') && hlRes.cssHl.includes('class="hl-var"'), 'CSS highlight missing token classes');
    assert(hlRes.shHl.includes('class="hl-cmt"') && hlRes.shHl.includes('class="hl-kw"') && hlRes.shHl.includes('class="hl-var"'), 'Shell highlight missing token classes');
    assert(hlRes.autoJson.includes('class="hl-key"'), 'auto language detection should detect JSON');
    assert(!hlRes.huge.includes('<span class="hl-'), 'Payloads > 150KB must skip span wrapping for perf');
    assert(hlRes.fmtJson.includes('\n  "a": 1'), 'formatCode JSON should indent cleanly');
    assert(hlRes.fmtSql.includes("'x, y'") && hlRes.fmtSql.includes('\nFROM account'), 'formatCode SQL must preserve string literals');
    assert(hlRes.fmtJs.includes('"x;y"') && hlRes.fmtJs.includes('{\n  const'), 'formatCode JS must preserve string literals while indenting');
    assert(hostHtml.includes('--hl-kw:') && hostHtml.includes('.dv-ce-backdrop') && hostHtml.includes('attachCodeEditor('), 'Host missing shared highlighter CSS or SDK hooks');
    assert(hostHtml.includes('.dv-split-handle') && hostHtml.includes('initSplitPane('), 'Host missing shared split-pane CSS or SDK hook');
    for (const fn of ['dvot_sql.html', 'dvot_fetchxml.html', 'dvot_webapi.html', 'dvot_powerplatformapi.html', 'dvot_bulkops.html']) {
      const th = fs.readFileSync(path.join(TOOLS_DIR, fn), 'utf8');
      assert(th.includes('btn-expand-query') && th.includes('btn-expand-results') && th.includes('initSplitPane'), `${fn} missing expandable pane controls`);
    }
    assert(fs.readFileSync(path.join(TOOLS_DIR, 'dvot_wrmanager.html'), 'utf8').includes('btn-toggle-tree'), 'dvot_wrmanager.html missing tree collapse toggle');
    assert(fs.readFileSync(path.join(TOOLS_DIR, 'dvot_flowcodeview.html'), 'utf8').includes('btn-toggle-input'), 'dvot_flowcodeview.html missing JSON pane collapse toggle');
    assert(fs.readFileSync(path.join(TOOLS_DIR, 'dvot_personalviews.html'), 'utf8').includes('btn-toggle-list'), 'dvot_personalviews.html missing list pane collapse toggle');
    console.log('PASS: Shared code highlighter (JSON/XML/SQL/JS/CSS/Shell/auto), XSS safety, >150KB guard, prettifier, and split-pane controls verified');
  }

  // 24. OData Web API Option A builder, Prefer merge, @odata.bind helper, PUT/curl snippets & saved requests checks
  {
    const waHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_webapi.html'), 'utf8');
    const waScript = waHtml.match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    assert(waHtml.includes('req-pane-builder') && waHtml.includes('req-pane-headers') && waHtml.includes('req-pane-body') && waHtml.includes('saved-modal'), 'OData Web API missing Option A builder/tabs/saved modal');
    assert(waHtml.includes("PUT: 'HttpMethod.Put'") && waHtml.includes('curl -X ') && waHtml.includes('@odata.bind'), 'OData Web API missing PUT fix, curl snippet, or @odata.bind helper');

    const waEls = new Map();
    const waMem = new Map();
    const waCtx = vm.createContext({
      console, Math, Date, Map, Set, Promise, URLSearchParams, encodeURIComponent,
      location: { origin: 'https://org.crm.dynamics.com' },
      document: {
        body: new FakeEl('body'),
        getElementById: id => (waEls.has(id) ? waEls.get(id) : (waEls.set(id, new FakeEl(id)), waEls.get(id))),
        createElement: () => new FakeEl(),
        querySelectorAll: () => [],
        addEventListener() {}
      },
      DV: {
        esc: s => String(s ?? ''),
        notify() {}, setTitle() {}, copyText: async () => {}, exportCsv() {},
        ui: { empty: s => s, error: s => s, renderGrid() {} },
        store: () => ({ type: 'memory', get: (k, d = null) => (waMem.has(k) ? waMem.get(k) : d), set: (k, v) => waMem.set(k, v) }),
        getEntityMap: async () => new Map([['account', { logicalName: 'account', entitySetName: 'accounts', displayName: 'Account' }]]),
        fetch: async () => ({ value: [] })
      }
    });
    waCtx.window = waCtx;
    waCtx.parent = { postMessage() {} };
    waCtx.addEventListener = () => {};
    vm.runInContext(waScript, waCtx);
    assert.strictEqual(waCtx.stripApiPrefix('https://org.crm.dynamics.com/api/data/v9.2/accounts?$top=5'), '/accounts?$top=5');
    assert.strictEqual(waCtx.formatFilterVal("O'Brien", 'String'), "'O''Brien'");
    assert.strictEqual(waCtx.formatFilterVal('42', 'Integer'), '42');
    assert.strictEqual(waCtx.formatFilterVal('true', 'Boolean'), 'true');
    assert.strictEqual(waCtx.formatFilterVal('11111111-1111-1111-1111-111111111111', 'Uniqueidentifier'), '11111111-1111-1111-1111-111111111111');
    waEls.get('odata-headers').value = '{"Prefer":"odata.include-annotations=\\"*\\""}';
    waCtx.toggleHeaderPreset('return');
    const mergedHdrs = JSON.parse(waEls.get('odata-headers').value);
    assert(mergedHdrs.Prefer.includes('odata.include-annotations="*"') && mergedHdrs.Prefer.includes('return=representation'), 'toggleHeaderPreset must merge Prefer tokens');
    waCtx.toggleHeaderPreset('return');
    assert(!JSON.parse(waEls.get('odata-headers').value).Prefer.includes('return=representation'), 'toggleHeaderPreset must remove Prefer token cleanly');
    console.log('PASS: OData Web API Option A helpers (stripApiPrefix, filter quoting, Prefer merge, PUT/curl/@odata.bind) verified');
  }

  // 25. Bulk Operations: one approval per run, update-only PATCH, 429 retry, de-duplication, truncation warning, stale rows
  {
    const boScript = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_bulkops.html'), 'utf8').match(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/i)[1];
    const els = new Map();
    const el = id => (els.has(id) ? els.get(id) : (els.set(id, new FakeEl(id)), els.get(id)));
    const calls = [], approvals = [], notes = [];
    let approve = true, released = 0, handler = async () => ({});
    const ctx = vm.createContext({
      console, Math, Date, Map, Set, Promise, JSON, Number, String, encodeURIComponent, decodeURIComponent,
      setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
      location: { origin: 'https://org.crm.dynamics.com' },
      document: { getElementById: el, querySelectorAll: () => [] },
      DOMParser: function () { this.parseFromString = () => ({ querySelector: q => (q === 'parsererror' ? {} : null) }); },
      DV: {
        esc: s => String(s ?? ''), notify: m => notes.push(m),
        ui: { empty: s => s, error: s => s, badge: s => s },
        fetch: async (p, o = {}) => { calls.push({ p, o }); return handler(p, o); },
        approveBatch: async r => { approvals.push(r); return approve ? { release() { released++; } } : null; }
      }
    });
    ctx.window = ctx; ctx.parent = { postMessage() {} }; ctx.addEventListener = () => {};
    vm.runInContext(boScript, ctx);
    const load = async (xml, value, extra = {}) => {
      handler = async () => ({ value, ...extra });
      vm.runInContext("rows = []; nextPage = null; targetEntity = { EntitySetName: 'accounts', PrimaryIdAttribute: 'accountid', PrimaryNameAttribute: 'name' };", ctx);
      await ctx.loadPage(xml);
      calls.length = 0; approvals.length = 0;
    };
    const recs = [{ accountid: 'a', name: 'A' }, { accountid: 'b', name: 'B' }, { accountid: 'a', name: 'A' }];
    const more = { '@Microsoft.Dynamics.CRM.morerecords': true };
    const rowState = () => JSON.parse(vm.runInContext('JSON.stringify(rows)', ctx));

    await load('<fetch>', recs, more);
    assert.strictEqual(rowState().length, 2, 'Joined duplicates must be processed once');
    assert.strictEqual(vm.runInContext('nextPage.page', ctx), 2);
    assert.strictEqual(el('more-wrap').style.display, 'inline-flex', 'Must warn when more records match');
    await load('<fetch top="2">', recs, more);
    assert.strictEqual(el('more-wrap').style.display, 'none', 'top= is an intended limit');

    el('op-type').value = 'PATCH';
    el('patch-body').value = '{ "x": 1 }';
    let throttled = 2;
    handler = async p => {
      if (p.includes('(a)') && throttled-- > 0) throw Object.assign(new Error('slow down'), { status: 429, retryAfterMs: 3 });
      if (p.includes('(b)')) throw Object.assign(new Error('gone'), { status: 404 });
      return {};
    };
    await ctx.executeBulk();
    assert.strictEqual(approvals.length, 1, 'One approval for the whole run');
    assert.deepStrictEqual([...approvals[0].paths], ['/accounts(a)', '/accounts(b)']);
    assert.strictEqual(calls.filter(c => c.p === '/accounts(a)').length, 3, '429 must be retried');
    assert.strictEqual(calls.filter(c => c.p === '/accounts(b)').length, 1, 'Other errors must not be retried');
    assert(calls.every(c => c.o.headers['If-Match'] === '*' && c.o.body === approvals[0].body), 'PATCH must be update-only and match the approved payload');
    assert.deepStrictEqual(rowState().map(r => [r.status, r.checked]), [['Success', false], ['Err: gone', true]]);
    assert.strictEqual(released, 1, 'Approval must be released after the run');

    calls.length = 0; approve = false;
    await ctx.executeBulk();
    assert.strictEqual(calls.length, 0, 'Cancelling must send nothing');

    await ctx.previewQuery(); // fake DOMParser reports invalid XML
    assert.strictEqual(rowState().length, 0, 'A failed preview must clear the old rows');
    console.log('PASS: Bulk Operations single approval, If-Match, 429 retry, de-duplication, truncation warning, and stale-row checks');
  }

  // 26. Live-tested OData, FetchXML, proxy @odata.nextLink, and telemetry pill regression guards
  {
    assert(hostHtml.includes('proxyOrigin') && hostHtml.includes('shouldRewriteUrl'), 'dvot_host.html must rewrite proxyOrigin @odata.nextLink URLs back to local proxy base');
    assert(hostHtml.includes("querySelector('.dv-sub-panel.active')") && hostHtml.includes('findTelEl'), 'dvot_host.html dvApi.fetch must resolve prefixed <sub_>tel-pill elements for merged tools');
    for (const f of toolFiles) {
      if (f === 'dvot_template.html') continue;
      const txt = fs.readFileSync(path.join(TOOLS_DIR, f), 'utf8');
      assert(!/\/Attributes\?\$select=[^'"`]*\bTargets\b/.test(txt), `${f} must not request Targets on base AttributeMetadata`);
      assert(!/\/EntityDefinitions\b[^'"`]*\$expand=Privileges\b/.test(txt), `${f} must select Privileges on EntityDefinitions instead of $expand=Privileges`);
      assert(!/\/EntityDefinitions\b[^'"`]*\$orderby=/.test(txt), `${f} must not pass unsupported $orderby to /EntityDefinitions`);
      assert(!/\/RetrieveTotalRecordCount['"`],\s*\{\s*method:\s*['"]POST['"]/s.test(txt), `${f} must call RetrieveTotalRecordCount via GET function, not POST`);
      assert(!/\/customapis\?\$select=[^'"`]*\bisenabled\b/.test(txt), `${f} must not select non-existent customapi.isenabled`);
      assert(!/contextentitylogicalname/.test(txt), `${f} must not reference non-existent appaction.contextentitylogicalname`);
      assert(!/odata\.include-annotations=""/.test(txt), `${f} must not send invalid empty odata.include-annotations="" Prefer header`);
    }
    for (const pf of ['dvot_fetchxml.html', 'dvot_bulkops.html', 'dvot_personalviews.html']) {
      const txt = fs.readFileSync(path.join(TOOLS_DIR, pf), 'utf8');
      assert(txt.includes("removeAttribute('top')"), `${pf} must remove top when paging FetchXML`);
    }
    const devJs = fs.readFileSync(path.join(ROOT, 'dev-server', 'dev-server.js'), 'utf8');
    assert(devJs.includes('!res.headersSent'), 'dev-server.js must guard proxyReq error handler with !res.headersSent');
    assert(devJs.includes('err?.code'), 'dev-server.js must fall back to err.code when err.message is empty');
    console.log('PASS: Live-tested OData, FetchXML top/paging, proxy nextLink rewrite, and sub-tab telemetry regression guards');
  }

  function reqHttpOn(port, method, p, hdrs = {}) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: hdrs }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      r.end();
    });
  }
})();
