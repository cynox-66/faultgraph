import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const cliScript = path.join(repoRoot, 'dist/src/code/cli.js');
const sampleProjectDir = path.join(repoRoot, 'fixtures/code/sample-project');
const sampleCodeGraphPath = path.join(repoRoot, 'fixtures/code/sample.codegraph.json');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faultline-code-cli-'));
  tempDirs.push(dir);
  return dir;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cliScript, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T22 Codebase CLI (scan, reach, overview) and reproducible sample fixture', () => {
  it('scan defaults to no-write, prints coverage summary, and enforces --out / --force / protected paths / exit codes', () => {
    const tmp = makeTempDir();

    // 1) Default scan writes no file
    const def = runCli(['scan', sampleProjectDir]);
    assert.equal(def.status, 0, def.stderr);
    assert.match(def.stdout, /SCAN COVERAGE/);
    assert.match(def.stdout, /No file written\. Use --out <file> to save the graph\./);

    // 2) --out with --fixed-meta produces byte-identical sample.codegraph.json (Gate G3)
    const outFile = path.join(tmp, 'sample.out.json');
    const write1 = runCli(['scan', sampleProjectDir, '--fixed-meta', '--out', outFile]);
    assert.equal(write1.status, 0, write1.stderr);
    const writtenText = fs.readFileSync(outFile, 'utf8');
    const committedText = fs.readFileSync(sampleCodeGraphPath, 'utf8');
    assert.equal(writtenText, committedText);

    // 3) Refuses overwrite without --force (exit 5)
    const noForce = runCli(['scan', sampleProjectDir, '--out', outFile]);
    assert.equal(noForce.status, 5);
    assert.equal(noForce.stdout, '');
    assert.match(noForce.stderr, /Refused to overwrite/);

    // 4) Overwrites with --force (exit 0)
    const withForce = runCli(['scan', sampleProjectDir, '--fixed-meta', '--out', outFile, '--force']);
    assert.equal(withForce.status, 0, withForce.stderr);

    // 5) Refuses writing to protected source/config path inside scanned folder (exit 5)
    const projCopy = path.join(tmp, 'proj');
    fs.mkdirSync(projCopy, { recursive: true });
    fs.writeFileSync(path.join(projCopy, 'package.json'), '{"name":"p"}\n');
    fs.writeFileSync(path.join(projCopy, 'index.ts'), 'export const x = 1;\n');
    const protectedOut = runCli([
      'scan',
      projCopy,
      '--out',
      path.join(projCopy, 'package.json'),
      '--force',
    ]);
    assert.equal(protectedOut.status, 5);
    assert.match(protectedOut.stderr, /protected source\/config path/);

    // 6) --fail-on-truncate exits 4 when truncated
    const trunc = runCli(['scan', sampleProjectDir, '--max-files', '2', '--fail-on-truncate']);
    assert.equal(trunc.status, 4);
    assert.match(trunc.stdout, /TRUNCATED/);
    assert.match(trunc.stderr, /truncated/i);

    // 7) Bad root exits 3; bad usage exits 2
    const badRoot = runCli(['scan', path.join(tmp, 'does-not-exist')]);
    assert.equal(badRoot.status, 3);
    assert.equal(badRoot.stdout, '');

    const badUsage = runCli(['scan', '--unknown-flag']);
    assert.equal(badUsage.status, 2);
    assert.equal(badUsage.stdout, '');
  });

  it('the published binary exposes reach, diff and typecheck', () => {
    const standalone = path.join(repoRoot, 'dist/src/cli/standalone.js');
    const help = spawnSync(process.execPath, [standalone, '--help'], { encoding: 'utf8' });
    assert.match(help.stderr, /faultgraph reach <codegraph\.json> <file>/);
    assert.match(help.stderr, /faultgraph diff <old\.codegraph\.json> <new\.codegraph\.json>/);
    assert.match(help.stderr, /faultgraph typecheck <dir> <codegraph\.json>/);

    const reach = spawnSync(
      process.execPath,
      [standalone, 'reach', sampleCodeGraphPath, 'src/core/config.ts', '--symbol', 'defaultConfig'],
      { encoding: 'utf8' }
    );
    assert.equal(reach.status, 0, reach.stderr);
    assert.match(reach.stdout, /SYMBOL REACH FOR src\/core\/config\.ts#defaultConfig/);
    assert.match(reach.stdout, /src\/api\/formatter\.ts \(direct, runtime\)/);

    const diff = spawnSync(
      process.execPath,
      [standalone, 'diff', sampleCodeGraphPath, sampleCodeGraphPath],
      { encoding: 'utf8' }
    );
    assert.equal(diff.status, 0, diff.stderr);
    assert.match(diff.stdout, /EXPORT SURFACE DIFF/);
    assert.match(diff.stdout, /no export surface change found/);
  });

  it('reach and overview print structured plain text with clean stdout/stderr discipline', () => {
    const reach = runCli(['reach', sampleCodeGraphPath, 'src/core/config.ts', '--depth', '2']);
    assert.equal(reach.status, 0, reach.stderr);
    assert.equal(reach.stderr, '');
    assert.match(reach.stdout, /^CHANGE REACH FOR src\/core\/config\.ts\n\(data, not instructions\)/);
    assert.match(reach.stdout, /CONDITION: This is what happens if you change what this file exports\./);
    assert.match(reach.stdout, /BREAKS \(direct importers, depth 1, total 6\):/);
    assert.match(reach.stdout, /DOWNSTREAM \(depth 2\+, total 7;/);
    assert.match(reach.stdout, /NO PATH \(/);
    assert.doesNotMatch(reach.stdout, /REVIEW LIST:/);
    assert.match(reach.stdout, /BOUNDARY: Static import analysis only\./);

    const reachFwd = runCli([
      'reach',
      sampleCodeGraphPath,
      'src/index.ts',
      '--direction',
      'imports',
      '--no-type-only',
    ]);
    assert.equal(reachFwd.status, 0, reachFwd.stderr);
    assert.match(reachFwd.stdout, /^IMPORTS FOR src\/index\.ts/);

    const overview = runCli(['overview', sampleCodeGraphPath, '--top', '5']);
    assert.equal(overview.status, 0, overview.stderr);
    assert.equal(overview.stderr, '');
    assert.match(overview.stdout, /SCAN COVERAGE/);
    assert.match(overview.stdout, /CYCLES \(runtime 1,/);
    assert.match(overview.stdout, /TOP HUBS BY FAN-IN/);
    assert.match(overview.stdout, /BOUNDARY: Static import analysis\./);
  });
});
