// Protocol-level smoke test: spawns an MCP server over stdio and calls tools. Usage:
//   node scripts/smoke-mcp.mjs <cli.mjs> [--scan <dir>]  (env passes through)
import { spawn } from 'node:child_process';
const [, , cli, ...rest] = process.argv;
const scanDir = rest[0] === '--scan' ? rest[1] : null;
const child = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'inherit'], cwd: '/' });
let buf = ''; const waiting = new Map(); let id = 0;
child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue; const m = JSON.parse(l); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } } });
const rpc = (method, params) => new Promise((res, rej) => { const i = ++id; waiting.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); setTimeout(() => rej(new Error('timeout ' + method)), 30000); });
const text = (r) => (r.result?.content ?? []).map((c) => c.text).join('\n');
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const tools = await rpc('tools/list', {});
const names = tools.result.tools.map((t) => t.name);
console.log('server', init.result.serverInfo.name, 'tools', names.join(','));
const a = await rpc('tools/call', { name: 'analyse_change', arguments: { change_id: 'CH009' } });
const t = text(a);
console.log('analyse_change error?', !!a.result.isError, 'has TEST NEXT', t.includes('TEST NEXT'), 'has BOUNDARY', t.includes('BOUNDARY'));
if (scanDir) {
  const o = await rpc('tools/call', { name: 'scan_codebase', arguments: { path: scanDir } });
  console.log('scan_codebase error?', !!o.result.isError, text(o).split('\n').slice(0, 3).join(' | ').slice(0, 300));
}
child.kill();
