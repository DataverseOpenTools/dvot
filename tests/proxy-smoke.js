#!/usr/bin/env node
/**
 * Launches the Node, C# and PowerShell proxies for real, in a temp workspace holding fake secrets and a stub Dataverse.
 * Checks that project files are served, that nothing else is, and that API calls get through.
 * A missing runtime is skipped locally and fails in CI. Set PWSH to use a specific PowerShell binary.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SECRET = 'FAKE-SECRET-VALUE';
const PWSH = process.env.PWSH || 'pwsh';
const env = { ...process.env, DOTNET_ROLL_FORWARD: 'Major', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise(r => s.close(r));
  return port;
}
function request(port, p, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 10000, agent: false }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    r.on('timeout', () => r.destroy(new Error(`timeout: ${p}`)));
    r.on('error', reject);
    r.end(body);
  });
}
const has = (cmd, args) => spawnSync(cmd, args, { env, stdio: 'ignore' }).status === 0;

function makeWorkspace(upstream) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dvot_smoke_'));
  for (const f of ['dvot_host.html', 'tools/manifest.json', 'tools/dvot_sql.html', 'dev-server/Program.cs', 'dev-server/DvOpenTools.Proxy.csproj',
    'dev-server/dev-server.js', 'dev-server/dev-server.ps1', 'dev-server/dev-server.config.example.json']) {
    fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), path.join(ws, f));
  }
  const cfg = JSON.stringify({ url: upstream, token: SECRET });
  fs.mkdirSync(path.join(ws, '.git'));
  for (const f of ['dev-server.config.json', 'dev-server/dev-server.config.json', '.git/config', 'tools/.env', 'notes.html']) fs.writeFileSync(path.join(ws, f), cfg);
  return ws;
}

async function check(name, cmd, args, ws) {
  const port = await freePort();
  const child = spawn(cmd, args(port), { cwd: ws, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  child.on('error', e => { log += e.message; });
  try {
    let up = false;
    for (let i = 0; i < 80 && !up && child.exitCode === null; i++) {
      up = await request(port, '/_proxy/status').then(r => r.status === 200, () => false);
      if (!up) await new Promise(r => setTimeout(r, 250));
    }
    assert(up, `${name} proxy did not start`);

    for (const p of ['/', '/dvot_host.html', '/tools/manifest.json', '/tools/dvot_sql.html', '/WebResources/dvot_sql.html', '/dev-server/dev-server.config.example.json']) {
      assert.strictEqual((await request(port, p)).status, 200, `${name} should serve ${p}`);
    }
    for (const p of ['/dev-server.config.json', '/dev-server/dev-server.config.json', '/Dev-Server/Dev-Server.Config.json', '/dev-server/dev-server%2econfig.json',
      '/tools/../dev-server.config.json', '/tools/..%2fdev-server.config.json', '/.git/config', '/tools/.env', '/notes.html', '/%zz']) {
      const res = await request(port, p);
      assert(res.status === 404 && !res.body.includes(SECRET), `${name} must not serve ${p} (got ${res.status})`);
    }
    // Unknown web resources belong to Dataverse, so the stub must answer these, never the local disk
    for (const p of ['/WebResources/dev-server.config.json', '/WebResources/dev-server/dev-server.config.json', '/WebResources/..%2fdev-server.config.json', '/WebResources/.git/config']) {
      const res = await request(port, p);
      assert(!res.body.includes(SECRET), `${name} leaked ${p}`);
      assert.strictEqual(JSON.parse(res.body).stub, true, `${name} should forward ${p}`);
    }
    for (const host of ['evil.example', '127.0.0.1.evil.example']) {
      const st = (await request(port, '/_proxy/status', { headers: { Host: host } })).status;
      assert(st >= 400 && st < 500, `${name} must reject Host ${host} (got ${st})`);
    }

    const get = await request(port, '/api/data/v9.2/accounts');
    assert(get.status === 200 && JSON.parse(get.body).authorized, `${name} GET should reach Dataverse with the token`);
    const patch = JSON.parse((await request(port, '/api/data/v9.2/accounts(1)', {
      method: 'PATCH', headers: { 'If-Match': '*', 'Content-Type': 'application/json', 'Content-Length': 7 }, body: '{"a":1}'
    })).body);
    assert(patch.method === 'PATCH' && patch.ifMatch === '*' && patch.body === '{"a":1}', `${name} PATCH must keep body and If-Match`);
    assert.strictEqual((await request(port, '/api/data/v9.2/unauthorized')).status, 401, `${name} should pass on 401`);
    assert.strictEqual((await request(port, '/_proxy/status')).status, 200, `${name} should still be running`);
    console.log(`PASS: ${name} proxy serves project files only, rejects foreign hosts, and forwards API calls`);
  } catch (e) {
    e.message += `\n--- ${name} log ---\n${log.slice(-1500)}`;
    throw e;
  } finally {
    // Launchers such as the pwsh global tool start a child of their own, so stop the whole group and wait briefly for exit
    const exited = child.exitCode !== null ? Promise.resolve() : new Promise(resolve => {
      const t = setTimeout(resolve, 2000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    try { process.platform === 'win32' ? child.kill() : process.kill(-child.pid); } catch {}
    await exited;
  }
}

(async () => {
  const stub = http.createServer((q, r) => {
    let body = '';
    q.on('data', c => { body += c; });
    q.on('end', () => {
      if (q.url.includes('unauthorized')) { r.writeHead(401); r.end(); return; }
      r.writeHead(200, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify({ stub: true, method: q.method, authorized: q.headers.authorization === `Bearer ${SECRET}`, ifMatch: q.headers['if-match'] || '', body }));
    });
  });
  const ws = makeWorkspace(`http://127.0.0.1:${await listen(stub)}`);
  try {
    const jobs = [check('Node', process.execPath, p => ['dev-server/dev-server.js', '--port', String(p)], ws)];
    const optional = (name, found, job) => {
      if (found) jobs.push(job());
      else if (process.env.CI) jobs.push(Promise.reject(new Error(`${name} runtime is required in CI`)));
      else console.log(`SKIP: ${name} runtime not found`);
    };
    optional('C#', has('dotnet', ['--version']), async () => {
      const b = await new Promise(resolve => {
        const c = spawn('dotnet', ['build', 'dev-server', '-v', 'q', '-o', path.join(ws, 'out')], { cwd: ws, env });
        let out = '';
        c.stdout.on('data', d => { out += d; });
        c.on('close', code => resolve({ code, out }));
      });
      assert.strictEqual(b.code, 0, `C# proxy does not compile:\n${b.out}`);
      await check('C#', 'dotnet', p => [path.join(ws, 'out', 'DvOpenTools.Proxy.dll'), '--port', String(p)], ws);
    });
    optional('PowerShell', has(PWSH, ['-v']), () => check('PowerShell', PWSH, p => ['-NoProfile', '-File', 'dev-server/dev-server.ps1', '-Port', String(p)], ws));
    const failed = (await Promise.allSettled(jobs)).filter(r => r.status === 'rejected');
    for (const f of failed) console.error(`FAIL: ${f.reason.message}`);
    if (failed.length) process.exitCode = 1;
  } finally {
    stub.close();
    fs.rmSync(ws, { recursive: true, force: true });
  }
})();
