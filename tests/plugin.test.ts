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
    assert.ok(info.sources.includes('src/m4/cli.ts') && info.sources.includes('src/m3b/brief.ts'));
    const h = crypto.createHash('sha256');
    for (const f of info.sources) h.update(f + '\n' + fs.readFileSync(path.join(repoRoot, f), 'utf8').replace(/\r\n/g, '\n') + '\n');
    assert.equal(h.digest('hex'), info.sha256, 'plugin bundle is stale: run npm run build:plugin and commit the result');
  });

  it('ships third-party notices for every bundled package and a pointer in the bundle', () => {
    const doc = fs.readFileSync(path.join(plug, 'THIRD_PARTY_LICENSES.md'), 'utf8');
    for (const pkg of ['@modelcontextprotocol/sdk', 'typescript', 'zod', 'ajv']) assert.ok(doc.includes(`## ${pkg} `), `${pkg} notice present`);
    assert.match(doc, /Apache License/);
    const head = fs.readFileSync(path.join(plug, 'dist', 'src', 'm4', 'cli.mjs'), 'utf8').slice(0, 400);
    assert.match(head, /THIRD_PARTY_LICENSES\.md/);
  });

  it('runs from a folder with no node_modules and lists the six tools', async (t) => {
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
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'analyse_change', arguments: { change_id: 'CH009' } } });
    const deadline = Date.now() + 20000;
    while (!out.includes('"id":3') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const n of ['analyse_change', 'get_service_path', 'what_if_edge', 'scan_codebase', 'code_reach', 'code_overview']) {
      assert.ok(out.includes(`"${n}"`), `tool ${n} listed`);
    }
    assert.ok(out.includes('TEST NEXT'), 'bundle includes the current brief generator');
  });
});
