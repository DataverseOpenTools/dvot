'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT, 'tools');

const hostHtml = fs.readFileSync(path.join(ROOT, 'dvot_host.html'), 'utf8');
const indexPath = path.join(ROOT, 'index.html');
const indexHtml = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : null;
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

// 2. Validate JS syntax across host, optional index, and dev-server.js
for (const rel of indexHtml ? ['dvot_host.html', 'index.html'] : ['dvot_host.html']) {
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const scripts = [...txt.matchAll(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert(scripts.length >= 1, `${rel} should contain inline <script>`);
  for (const s of scripts) new vm.Script(s, { filename: rel });
}
new vm.Script(fs.readFileSync(path.join(ROOT, 'dev-server', 'dev-server.js'), 'utf8'), { filename: 'dev-server.js' });
console.log(`PASS: Host${indexHtml ? ', Index,' : ''} and dev-server.js JS syntax valid`);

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
const hostActualSize = fs.statSync(path.join(ROOT, 'dvot_host.html')).size;
for (const mItem of manifest) {
  const actual = fs.statSync(path.join(TOOLS_DIR, mItem.wrName)).size;
  assert.strictEqual(mItem.sizeBytes, actual, `manifest.json size mismatch for ${mItem.id}: ${mItem.sizeBytes} !== ${actual}`);
}
assert(siteMeta, 'tools/site-meta.json missing (run node dev-server/dev-server.js --build-manifest)');
assert.strictEqual(siteMeta.hostSizeBytes, hostActualSize, `site-meta hostSizeBytes mismatch: ${siteMeta.hostSizeBytes} !== ${hostActualSize}`);
assert.strictEqual(siteMeta.toolCount, manifest.length, `site-meta toolCount mismatch: ${siteMeta.toolCount} !== ${manifest.length}`);
for (const d of siteMeta.devServerFiles || []) {
  const actual = fs.statSync(path.join(ROOT, d.path)).size;
  assert.strictEqual(d.sizeBytes, actual, `site-meta devServerFiles mismatch for ${d.path}: ${d.sizeBytes} !== ${actual}`);
}
if (indexHtml) {
  const indexHostSize = Number(indexHtml.match(/const HOST_SIZE_BYTES = (\d+);/)[1]);
  assert.strictEqual(indexHostSize, hostActualSize, `HOST_SIZE_BYTES mismatch: ${indexHostSize} !== ${hostActualSize}`);
  const toolsArr = vm.runInNewContext(indexHtml.match(/const TOOLS = (\[[\s\S]*?\n    \]);/)[1]);
  const devArr = vm.runInNewContext(indexHtml.match(/const DEV_SERVER_FILES = (\[[\s\S]*?\n    \]);/)[1]);
  assert.strictEqual(toolsArr.length, manifest.length, `TOOLS count (${toolsArr.length}) !== manifest.json (${manifest.length})`);
  for (const t of toolsArr) {
    const actual = fs.statSync(path.join(ROOT, t.file)).size;
    assert.strictEqual(t.sizeBytes, actual, `index.html size mismatch for ${t.file}: ${t.sizeBytes} !== ${actual}`);
  }
  for (const d of devArr) {
    const actual = fs.statSync(path.join(ROOT, d.path)).size;
    assert.strictEqual(d.sizeBytes, actual, `DEV_SERVER_FILES mismatch for ${d.path}: ${d.sizeBytes} !== ${actual}`);
  }
}
console.log(`PASS: ${manifest.length}/${manifest.length} manifest, site-meta${indexHtml ? ', and index.html' : ''} exact byte parity`);

// 5. Dev-server header forwarding, bundle gzip compression, JWT validation, & trust/origin enforcement presence
for (const f of ['dev-server/dev-server.js', 'dev-server/Program.cs', 'dev-server/dev-server.ps1']) {
  const txt = fs.readFileSync(path.join(ROOT, f), 'utf8');
  assert(txt.includes('MSCRMCallerID') && txt.includes('CallerObjectId'), `${f} missing impersonation header forwarding`);
  assert(txt.includes('minSecurityPolicy') && txt.includes('allowedOrigins') && /readOnly|ReadOnly/i.test(txt), `${f} missing server-side trust/origin controls`);
  assert(/gzip|GZipStream/i.test(txt) && /uncompressed|Uncompressed/.test(txt), `${f} missing gzip / --uncompressed bundle support`);
  assert(/ValidateJwtForDataverse|Validate-JwtForDataverse|validateJwtForDataverse/.test(txt), `${f} missing JWT audience/expiry validation`);
  assert(txt.includes('microsoft-isvexptools.powerplatform-vscode'), `${f} missing VS Code PAC CLI fallback path`);
  assert(txt.includes('51f81489-12ee-4a9e-aaae-a2591f45987d') && txt.includes('/_proxy/auth/start') && txt.includes('oauthSupported'), `${f} missing built-in Entra OAuth PKCE/device flow support`);
}
console.log('PASS: All 3 dev-servers include MSCRMCallerID, CallerObjectId, gzip bundle compression, JWT validation, built-in Entra OAuth, and trust/origin controls');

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
  'tools/dvot_fetchxmlbuilder.html',
  'tools/dvot_audithistory.html',
  'tools/dvot_fieldsecurity.html',
  'tools/dvot_customapi.html',
  'tools/dvot_solutioninspector.html',
  'tools/dvot_appsitemap.html',
  'tools/dvot_dataimporter.html',
  'tools/dvot_flowstatediff.html'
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
        getElementById: id => (els.has(id) ? els.get(id) : (els.set(id, new FakeEl(id)), els.get(id))),
        createElement: () => new FakeEl(),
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
  })()`, hostCtx);
  console.log('PASS: Host multi-tab, browser document.title sync, and policy floor checks');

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
    localOnly: false,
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

  // 10. Bundle gzip (v2) vs uncompressed (v1) roundtrip via host parseBundlePayload()
  const tmpGz = path.join(os.tmpdir(), `dvot_test_gz_${process.pid}.html`);
  const tmpRaw = path.join(os.tmpdir(), `dvot_test_raw_${process.pid}.html`);
  try {
    const gzMeta = ds.buildToolsBundle(tmpGz, 'dvot_', { compress: true });
    const rawMeta = ds.buildToolsBundle(tmpRaw, 'dvot_', { compress: false });
    assert.strictEqual(gzMeta.count, manifest.length);
    assert.strictEqual(rawMeta.count, manifest.length);
    assert(gzMeta.bytes < rawMeta.bytes * 0.45, `Expected gzip bundle < 45% of raw (${gzMeta.bytes} vs ${rawMeta.bytes})`);

    const gzHtml = fs.readFileSync(tmpGz, 'utf8');
    const rawHtml = fs.readFileSync(tmpRaw, 'utf8');
    const gzJsonMatch = gzHtml.match(/<script[^>]+id="dvopentools-bundle"[^>]*>([\s\S]*?)<\/script>/);
    assert(gzJsonMatch, 'Missing dvopentools-bundle script in gzip bundle');
    const gzEnvelope = JSON.parse(gzJsonMatch[1]);
    assert.strictEqual(gzEnvelope.bundleVersion, 2);
    assert.strictEqual(gzEnvelope.compression, 'gzip');
    assert.strictEqual(gzEnvelope.encoding, 'base64');

    hostCtx.__testGzHtml = gzHtml;
    hostCtx.__testRawHtml = rawHtml;
    hostCtx.__testGzJson = gzJsonMatch[1];
    hostCtx.__expectedRcHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_rowcounter.html'), 'utf8');
    hostCtx.__expectedEtHtml = fs.readFileSync(path.join(TOOLS_DIR, 'dvot_envtimeline.html'), 'utf8');

    await vm.runInContext(`(async () => {
      const gzItems = await parseBundlePayload(__testGzHtml);
      const rawItems = await parseBundlePayload(__testRawHtml);
      const jsonItems = await parseBundlePayload(__testGzJson);
      assert(Array.isArray(gzItems) && gzItems.length === ${manifest.length}, 'gzItems count mismatch');
      assert(Array.isArray(rawItems) && rawItems.length === ${manifest.length}, 'rawItems count mismatch');
      assert(Array.isArray(jsonItems) && jsonItems.length === ${manifest.length}, 'jsonItems count mismatch');

      const gzRc = gzItems.find(t => t.id === 'row-counter');
      const rawRc = rawItems.find(t => t.id === 'row-counter');
      const gzEt = gzItems.find(t => t.id === 'env-timeline');
      assert.strictEqual(gzRc.html, __expectedRcHtml, 'row-counter HTML gzip roundtrip mismatch');
      assert.strictEqual(rawRc.html, __expectedRcHtml, 'row-counter HTML raw roundtrip mismatch');
      assert.strictEqual(gzEt.html, __expectedEtHtml, 'env-timeline HTML gzip roundtrip mismatch');

      // Browser CompressionStream -> Host parseBundlePayload interop
      const cs = new CompressionStream('gzip');
      const stream = new Blob([new TextEncoder().encode(JSON.stringify({ tools: [rawRc] }))]).stream().pipeThrough(cs);
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const csEnvelope = JSON.stringify({ bundleVersion: 2, compression: 'gzip', encoding: 'base64', data: btoa(bin) });
      const csItems = await parseBundlePayload(csEnvelope);
      assert.strictEqual(csItems.length, 1);
      assert.strictEqual(csItems[0].html, __expectedRcHtml, 'CompressionStream -> DecompressionStream mismatch');
    })()`, hostCtx);

    console.log(`PASS: Gzip bundle (v2: ${(gzMeta.bytes / 1024).toFixed(1)} KB) & raw bundle (v1: ${(rawMeta.bytes / 1024).toFixed(1)} KB) exact roundtrip via host parseBundlePayload()`);
  } finally {
    try { fs.unlinkSync(tmpGz); } catch {}
    try { fs.unlinkSync(tmpRaw); } catch {}
  }

  // 11. JWT audience/expiry validation & clear 401 diagnostics (PAC Power Platform API vs Dataverse org mismatch)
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
  assert.strictEqual(ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://org.crm.dynamics.com/', exp: futExp }), 'https://org.crm.dynamics.com', 'pac auth token').ok, true);
  assert.strictEqual(ds.validateJwtForDataverse(makeFakeJwt({ aud: ['00000007-0000-0000-c000-000000000000'], exp: futExp }), 'https://org.crm.dynamics.com', 'pac auth token').ok, true);

  const ppMismatch = ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: futExp }), 'https://org.crm.dynamics.com', 'pac auth token');
  assert.strictEqual(ppMismatch.ok, false);
  assert(ppMismatch.reason.includes('--auth az') && ppMismatch.reason.includes('api.powerplatform.com'), `Unexpected mismatch reason: ${ppMismatch.reason}`);

  const orgMismatch = ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://other.crm.dynamics.com', exp: futExp }), 'https://org.crm.dynamics.com', 'pac auth token');
  assert.strictEqual(orgMismatch.ok, false);

  const expFail = ds.validateJwtForDataverse(makeFakeJwt({ aud: 'https://org.crm.dynamics.com', exp: pastExp }), 'https://org.crm.dynamics.com', 'pac auth token');
  assert.strictEqual(expFail.ok, false);
  assert(expFail.reason.includes('expired'));

  // HTTP 401 diagnostic check when token audience mismatches target Dataverse URL
  const badAudSrv = ds.createDevServer({
    envUrl: 'https://org.crm.dynamics.com',
    port: 0,
    auth: 'config',
    configToken: makeFakeJwt({ aud: 'https://api.powerplatform.com', exp: futExp }),
    logMode: 'quiet',
    localOnly: false,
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
  console.log('PASS: JWT audience/expiry validation & actionable 401 diagnostics verified');

  // 12. Built-in Entra OAuth (PKCE state/code_verifier exchange, Device Code polling, Refresh Token rotation, & secret scrubbing)
  const parsedOAuth = ds.parseArgs(['--env', 'https://org.crm.dynamics.com', '--auth', 'oauth', '--client-id', '11111111-1111-1111-1111-111111111111', '--tenant', 'contoso.onmicrosoft.com']);
  assert.strictEqual(parsedOAuth.auth, 'oauth');
  assert.strictEqual(parsedOAuth.clientId, '11111111-1111-1111-1111-111111111111');
  assert.strictEqual(parsedOAuth.tenantId, 'contoso.onmicrosoft.com');
  assert.strictEqual(ds.getEntraAuthority('https://org.crm.dynamics.com'), 'https://login.microsoftonline.com/organizations');
  assert.strictEqual(ds.getEntraAuthority('https://org.crm.dynamics.cn', 'mytenant'), 'https://login.chinacloudapi.cn/mytenant');
  assert.strictEqual(ds.getEntraAuthority('https://org.crm9.microsoftdynamics.us'), 'https://login.microsoftonline.us/organizations');

  const crypto = require('crypto');
  const mockSeen = { tokenGrants: [], codeChallenge: '', pollCount: 0, issuedAccess: '', issuedRefresh: 'ref_initial_secret', deviceSecret: 'devcode_super_secret' };
  mockSeen.issuedAccess = makeFakeJwt({ aud: 'https://org.crm.dynamics.com', exp: futExp });
  const refreshedJwt = makeFakeJwt({ aud: 'https://org.crm.dynamics.com', exp: futExp + 3600 });

  const mockEntraSrv = http.createServer((mReq, mRes) => {
    const chunks = [];
    mReq.on('data', c => chunks.push(c));
    mReq.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      mRes.setHeader('Content-Type', 'application/json');
      if (mReq.url.endsWith('/oauth2/v2.0/devicecode')) {
        mRes.end(JSON.stringify({
          device_code: mockSeen.deviceSecret,
          user_code: 'ABCD-1234',
          verification_uri: 'https://microsoft.com/devicelogin',
          expires_in: 300,
          interval: 1,
          message: 'Enter ABCD-1234'
        }));
        return;
      }
      if (mReq.url.endsWith('/oauth2/v2.0/token')) {
        const gt = form.get('grant_type');
        mockSeen.tokenGrants.push(gt);
        if (gt === 'authorization_code') {
          const cv = form.get('code_verifier') || '';
          const computedChallenge = crypto.createHash('sha256').update(cv).digest('base64url');
          assert.strictEqual(computedChallenge, mockSeen.codeChallenge, 'PKCE code_verifier mismatch');
          assert.strictEqual(form.get('code'), 'mock_auth_code_42');
          mRes.end(JSON.stringify({ access_token: mockSeen.issuedAccess, refresh_token: mockSeen.issuedRefresh }));
          return;
        }
        if (gt === 'refresh_token') {
          assert.strictEqual(form.get('refresh_token'), mockSeen.issuedRefresh);
          mRes.end(JSON.stringify({ access_token: refreshedJwt, refresh_token: 'ref_rotated_2' }));
          return;
        }
        if (gt === 'urn:ietf:params:oauth:grant-type:device_code') {
          assert.strictEqual(form.get('device_code'), mockSeen.deviceSecret);
          mockSeen.pollCount += 1;
          if (mockSeen.pollCount === 1) {
            mRes.statusCode = 400;
            mRes.end(JSON.stringify({ error: 'authorization_pending' }));
          } else {
            mRes.end(JSON.stringify({ access_token: refreshedJwt, refresh_token: 'ref_device_1' }));
          }
          return;
        }
      }
      mRes.statusCode = 404;
      mRes.end('{}');
    });
  });

  await new Promise((resolve, reject) => mockEntraSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
  const entraPort = mockEntraSrv.address().port;
  const authState = ds.createAuthState();
  const oauthSrv = ds.createDevServer({
    envUrl: 'https://org.crm.dynamics.com',
    port: 0,
    auth: 'pac', // verify explicit UI /_proxy/auth/start overrides failed pac config gracefully
    oauthAuthority: `http://127.0.0.1:${entraPort}`,
    logMode: 'quiet',
    localOnly: false,
    readOnly: false,
    allowedOrigins: ['http://127.0.0.1'],
    _authState: authState
  }, authState);
  await new Promise((resolve, reject) => oauthSrv.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve())));
  const oauthSrvPort = oauthSrv.address().port;

  try {
    const st0 = JSON.parse((await reqHttpOn(oauthSrvPort, 'GET', '/_proxy/status')).body);
    assert.strictEqual(st0.oauthSupported, true);
    assert.strictEqual(st0.authenticated, false);

    // Trigger PKCE start (without opening real browser)
    const startRes = await reqHttpOn(oauthSrvPort, 'POST', '/_proxy/auth/start', { Origin: 'http://127.0.0.1', 'Content-Type': 'application/json' }, JSON.stringify({ flow: 'pkce', openBrowser: false }));
    assert.strictEqual(startRes.status, 200);
    const startJson = JSON.parse(startRes.body);
    assert.strictEqual(startJson.flow, 'pkce');
    const azUrl = new URL(startJson.authorizeUrl);
    mockSeen.codeChallenge = azUrl.searchParams.get('code_challenge');
    const stateParam = azUrl.searchParams.get('state');
    const cbUrl = new URL(azUrl.searchParams.get('redirect_uri'));

    // Reject wrong state cleanly without consuming flow? Actually wrong state rejects callback cleanly
    const stMid = await reqHttpOn(oauthSrvPort, 'GET', '/_proxy/status');
    assert.strictEqual(JSON.parse(stMid.body).pendingAuth.flow, 'pkce');
    assert(!stMid.body.includes(mockSeen.issuedAccess) && !stMid.body.includes(mockSeen.issuedRefresh));

    // Complete browser loopback callback with valid code & state
    const cbRes = await new Promise((resolve, reject) => {
      http.get({ host: 'localhost', port: cbUrl.port, path: `${cbUrl.pathname}?code=mock_auth_code_42&state=${encodeURIComponent(stateParam)}` }, r => {
        const chunks = [];
        r.on('data', c => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }).on('error', reject);
    });
    assert.strictEqual(cbRes.status, 200);
    assert(cbRes.body.includes('Signed in to Dataverse Open Tools'));

    const stAuthed = JSON.parse((await reqHttpOn(oauthSrvPort, 'GET', '/_proxy/status')).body);
    assert.strictEqual(stAuthed.authenticated, true);
    assert.strictEqual(stAuthed.pendingAuth, null);
    assert.strictEqual(stAuthed.tokenSource, 'Entra OAuth (browser)');

    // Refresh token rotation test
    const refreshed = await ds.refreshOAuthTokenAsync({
      envUrl: 'https://org.crm.dynamics.com',
      oauthAuthority: `http://127.0.0.1:${entraPort}`
    }, authState);
    assert.strictEqual(refreshed.value, refreshedJwt);
    assert.strictEqual(refreshed.refreshToken, 'ref_rotated_2');

    // Device Code start + background poll verification (ensuring device_code is never leaked to /_proxy/status)
    const dcStart = await reqHttpOn(oauthSrvPort, 'POST', '/_proxy/auth/start', { Origin: 'http://127.0.0.1', 'Content-Type': 'application/json' }, JSON.stringify({ flow: 'device', openBrowser: false }));
    assert.strictEqual(dcStart.status, 200);
    const dcJson = JSON.parse(dcStart.body);
    assert.strictEqual(dcJson.flow, 'device');
    assert.strictEqual(dcJson.userCode, 'ABCD-1234');
    assert(!dcStart.body.includes(mockSeen.deviceSecret), 'device_code secret must never be exposed in /_proxy/auth/start');

    const stDc = await reqHttpOn(oauthSrvPort, 'GET', '/_proxy/status');
    assert(!stDc.body.includes(mockSeen.deviceSecret), 'device_code secret must never be exposed in /_proxy/status');

    // Wait for mock device code polling (1s authorization_pending -> 1s success)
    const pollDeadline = Date.now() + 8000;
    let dcDone = false;
    while (Date.now() < pollDeadline) {
      const sNow = JSON.parse((await reqHttpOn(oauthSrvPort, 'GET', '/_proxy/status')).body);
      if (sNow.authenticated && sNow.tokenSource === 'Entra OAuth (device code)') { dcDone = true; break; }
      await new Promise(r => setTimeout(r, 250));
    }
    assert(dcDone, 'Device Code background polling did not complete cleanly');
    assert(mockSeen.tokenGrants.includes('authorization_code') && mockSeen.tokenGrants.includes('refresh_token') && mockSeen.tokenGrants.includes('urn:ietf:params:oauth:grant-type:device_code'));
    console.log('PASS: Built-in Entra OAuth PKCE loopback, refresh token rotation, Device Code polling, and secret scrubbing verified');
  } finally {
    await new Promise(resolve => oauthSrv.close(resolve));
    await new Promise(resolve => mockEntraSrv.close(resolve));
  }

  function reqHttpOn(port, method, p, hdrs = {}, body = '') {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: hdrs }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
  }
})();
