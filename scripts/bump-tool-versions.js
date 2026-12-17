#!/usr/bin/env node
/**
 * Dataverse Open Tools — automatic & verifiable SemVer tool version bumper.
 *
 * Usage:
 *   node scripts/bump-tool-versions.js                    # Bump patch on modified tools vs HEAD + rebuild manifest
 *   node scripts/bump-tool-versions.js --minor            # Bump minor instead of patch
 *   node scripts/bump-tool-versions.js --major            # Bump major instead of patch
 *   node scripts/bump-tool-versions.js --check            # Fail (exit 1) if any modified tool wasn't bumped vs HEAD
 *   node scripts/bump-tool-versions.js --base <ref>       # Diff against <ref> instead of HEAD
 *   node scripts/bump-tool-versions.js --staged --stage   # Pre-commit mode: auto-bump staged tools & re-stage manifest/site-meta
 *   node scripts/bump-tool-versions.js --no-manifest      # Skip rebuilding tools/manifest.json and tools/site-meta.json
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const MANIFEST_BLOCK_RE = /(<script\b[^>]*\bid="dvopentools-manifest"[^>]*>)([\s\S]*?)(<\/script>)/i;
const VERSION_FIELD_RE = /("version"\s*:\s*")([^"]+)(")/;

function bumpSemver(ver, level = 'patch') {
  const m = String(ver || '1.0.0').trim().match(/^(\d+)\.(\d+)\.(\d+)(.*)?$/);
  if (!m) throw new Error(`Invalid SemVer version "${ver}" (expected MAJOR.MINOR.PATCH)`);
  let major = Number(m[1]);
  let minor = Number(m[2]);
  let patch = Number(m[3]);
  if (level === 'major') { major += 1; minor = 0; patch = 0; }
  else if (level === 'minor') { minor += 1; patch = 0; }
  else { patch += 1; }
  return `${major}.${minor}.${patch}`;
}

function extractManifestVersion(html) {
  const block = String(html || '').match(MANIFEST_BLOCK_RE);
  if (!block) return null;
  try {
    const parsed = JSON.parse(block[2]);
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    const vm = block[2].match(VERSION_FIELD_RE);
    return vm ? vm[2] : null;
  }
}

function updateManifestVersion(html, nextVersion) {
  const block = String(html || '').match(MANIFEST_BLOCK_RE);
  if (!block) throw new Error('Missing <script type="application/json" id="dvopentools-manifest"> block');
  if (!VERSION_FIELD_RE.test(block[2])) {
    throw new Error('Missing "version" field inside dvopentools-manifest block');
  }
  const updatedJson = block[2].replace(VERSION_FIELD_RE, `$1${nextVersion}$3`);
  return html.replace(MANIFEST_BLOCK_RE, () => `${block[1]}${updatedJson}${block[3]}`);
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function gitOptional(args) {
  try { return git(args); } catch { return null; }
}

function isToolHtml(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return /^tools\/dvot_[^/]+\.html$/i.test(norm);
}

function listChangedTools({ staged, baseRef }) {
  const raw = staged
    ? git(['diff', '--cached', '--name-only', '--diff-filter=M', '--', 'tools/'])
    : git(['diff', '--name-only', '--diff-filter=M', baseRef, '--', 'tools/']);
  return [...new Set(raw.split(/\r?\n/).map(s => s.trim()).filter(isToolHtml))];
}

function main(argv = process.argv.slice(2)) {
  const checkOnly = argv.includes('--check');
  const staged = argv.includes('--staged');
  const stageChanges = argv.includes('--stage');
  const noManifest = argv.includes('--no-manifest');
  const level = argv.includes('--major') ? 'major' : argv.includes('--minor') ? 'minor' : 'patch';
  const baseIdx = argv.indexOf('--base');
  const baseRef = baseIdx !== -1 && argv[baseIdx + 1] ? argv[baseIdx + 1] : 'HEAD';

  const changed = listChangedTools({ staged, baseRef });
  if (!changed.length) return 0;

  const needsBump = [];
  const partialStaged = [];

  for (const rel of changed) {
    const baseHtml = gitOptional(['show', `${baseRef}:${rel}`]);
    if (!baseHtml) continue; // Newly added file (not yet on baseRef)
    const targetHtml = staged
      ? gitOptional(['show', `:${rel}`])
      : fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    if (!targetHtml) continue;

    const baseVer = extractManifestVersion(baseHtml);
    const curVer = extractManifestVersion(targetHtml);
    if (!baseVer || !curVer) continue;
    if (curVer !== baseVer) continue; // Already bumped vs baseRef

    if (staged && stageChanges) {
      const cleanWt = gitOptional(['diff', '--quiet', '--', rel]) !== null;
      if (!cleanWt) {
        partialStaged.push({ rel, curVer });
        continue;
      }
    }
    needsBump.push({ rel, curVer, nextVer: bumpSemver(curVer, level) });
  }

  if (partialStaged.length) {
    console.error('[version] Partially staged tool file(s) need a manual version bump before committing:');
    for (const f of partialStaged) {
      console.error(`  - ${f.rel} (still v${f.curVer}; bump version and re-stage)`);
    }
    return 1;
  }

  if (!needsBump.length) return 0;

  if (checkOnly) {
    console.error(`[version] Modified tool(s) must bump "version" vs ${baseRef}:`);
    for (const f of needsBump) {
      console.error(`  - ${f.rel}: still v${f.curVer} (suggested: v${f.nextVer})`);
    }
    console.error('[version] Run: node scripts/bump-tool-versions.js  (or pass --minor / --major)');
    return 1;
  }

  const touched = [];
  for (const f of needsBump) {
    const abs = path.join(REPO_ROOT, f.rel);
    const html = fs.readFileSync(abs, 'utf8');
    const updated = updateManifestVersion(html, f.nextVer);
    fs.writeFileSync(abs, updated, 'utf8');
    touched.push(f.rel);
    console.log(`[version] Bumped ${f.rel}: v${f.curVer} -> v${f.nextVer}`);
  }

  if (!noManifest) {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'dev-server', 'dev-server.js'), '--build-manifest'], {
      cwd: REPO_ROOT,
      stdio: 'inherit'
    });
    if (stageChanges) touched.push('tools/manifest.json', 'tools/site-meta.json');
  }

  if (stageChanges && touched.length) {
    git(['add', '--', ...touched]);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`[version] Error: ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { bumpSemver, extractManifestVersion, updateManifestVersion, main };
