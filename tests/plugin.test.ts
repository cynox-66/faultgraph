import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const plug = path.join(repoRoot, 'plugins', 'faultgraph');
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

describe('prebuilt plugin bundle (plugins/faultgraph)', () => {
  it('has valid manifests and matching versions', () => {
    const ag = readJson(path.join(plug, 'plugin.json'));
    const cl = readJson(path.join(plug, '.claude-plugin', 'plugin.json'));
    const mk = readJson(path.join(repoRoot, '.claude-plugin', 'marketplace.json'));
    assert.equal(ag.name, 'faultgraph');
    assert.equal(cl.name, 'faultgraph');
    assert.equal(ag.version, cl.version);
    assert.equal(mk.plugins[0].source, './plugins/faultgraph');
    assert.ok(fs.existsSync(path.join(plug, ag.logo)));
    for (const f of ['mcp_config.json', 'claude-mcp.json']) {
      const cfg = readJson(path.join(plug, f));
      assert.equal(cfg.mcpServers.faultgraph.command, 'node');
      assert.match(cfg.mcpServers.faultgraph.args[0], /\/dist\/src\/m4\/cli\.mjs$/);
    }
  });

  it('ships the skill with the same text for Antigravity/Claude and Codex', () => {
    const a = fs.readFileSync(path.join(plug, 'skills', 'faultgraph', 'SKILL.md'), 'utf8');
    const b = fs.readFileSync(path.join(repoRoot, '.agents', 'skills', 'faultgraph', 'SKILL.md'), 'utf8');
    assert.equal(a, b);
    assert.match(a, /^---\nname: faultgraph\ndescription: /);
    assert.match(a, /Never say a change is safe/);
  });

  it('bundle is fresh: recorded source hash matches the current source files', () => {
    const info = readJson(path.join(plug, 'BUILD_INFO.json')) as { sources: string[]; sha256: string };
    assert.ok(info.sources.includes('src/m4/cli.ts') && info.sources.includes('src/m4/codeTools.ts'));
    const h = crypto.createHash('sha256');
    for (const f of info.sources) h.update(f + '\n' + fs.readFileSync(path.join(repoRoot, f), 'utf8').replace(/\r\n/g, '\n') + '\n');
    assert.equal(h.digest('hex'), info.sha256, 'plugin bundle is stale: run npm run build:plugin and commit the result');
  });

  it('ships every file the build emits, with matching contents', () => {
    const info = readJson(path.join(plug, 'BUILD_INFO.json')) as { outputs?: { path: string; sha256: string }[] };
    assert.ok(Array.isArray(info.outputs) && info.outputs.length > 0, 'BUILD_INFO.json records the emitted files: run npm run build:plugin');
    const onDisk = new Set<string>();
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (!e.name.startsWith('.')) onDisk.add(path.relative(plug, p).split(path.sep).join('/'));
      }
    };
    walk(path.join(plug, 'dist'));
    onDisk.add('THIRD_PARTY_LICENSES.md');
    const recorded = new Map(info.outputs.map((o) => [o.path, o.sha256]));
    const missing = [...recorded.keys()].filter((f) => !onDisk.has(f));
    const extra = [...onDisk].filter((f) => !recorded.has(f));
    assert.deepEqual(missing, [], 'files the build emits are missing from the repo: check .gitignore, then rebuild and commit them');
    assert.deepEqual(extra, [], 'files present that the build did not emit: rebuild and commit, or remove them');
    for (const [f, sha] of recorded) {
      const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(plug, f))).digest('hex');
      assert.equal(actual, sha, `${f} does not match the build output: run npm run build:plugin and commit the result`);
    }
  });

  it('ships third-party notices for every bundled package and a pointer in the bundle', () => {
    const doc = fs.readFileSync(path.join(plug, 'THIRD_PARTY_LICENSES.md'), 'utf8');
    for (const pkg of ['@modelcontextprotocol/sdk', 'typescript', 'zod', 'ajv']) assert.ok(doc.includes(`## ${pkg} `), `${pkg} notice present`);
    assert.match(doc, /Apache License/);
    const head = fs.readFileSync(path.join(plug, 'dist', 'src', 'm4', 'cli.mjs'), 'utf8').slice(0, 400);
    assert.match(head, /THIRD_PARTY_LICENSES\.md/);
  });

  it('runs from a folder with no node_modules and lists the codebase tools', async (t) => {
    const cli = path.join(plug, 'dist', 'src', 'm4', 'cli.mjs');
    if (!fs.existsSync(cli)) return t.skip('run npm run build:plugin first');
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'fl-plugin-'));
    fs.cpSync(plug, path.join(tmp, 'faultgraph'), { recursive: true });
    const child = spawn(process.execPath, [path.join(tmp, 'faultgraph', 'dist', 'src', 'm4', 'cli.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: tmp,
      env: { PATH: process.env.PATH ?? '' },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const send = (o: unknown) => child.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const deadline = Date.now() + 20000;
    while (!out.includes('"id":2') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const n of ['scan_codebase', 'code_reach', 'code_overview']) {
      assert.ok(out.includes(`"${n}"`), `tool ${n} listed`);
    }
    assert.ok(!out.includes('analyse_change'), 'service-map tools are gone');
  });
});
