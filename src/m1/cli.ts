import { resolve } from 'node:path';
import { writeSnapshotFromWorkbook } from './importWorkbook.js';

async function main(): Promise<void> {
  const [, , inputArg, outputArg] = process.argv;
  if (!inputArg) {
    console.error('Usage: node dist/src/m1/cli.js <workbook.xlsx> [snapshot.json]');
    process.exit(2);
  }

  const xlsxPath = resolve(inputArg);
  const outPath = resolve(outputArg ?? 'snapshot.json');

  const result = await writeSnapshotFromWorkbook(xlsxPath, outPath);
  if (!result.ok) {
    console.error(`Validation failed with ${result.errors.length} error(s). Snapshot not created.`);
    for (const err of result.errors) {
      console.error(`- [${err.sheet} row ${err.row}] ${err.message}`);
    }
    process.exit(1);
  }

  console.log(
    `Snapshot written to ${outPath} (${result.snapshot.snapshot_id}): ` +
      `${result.snapshot.components.length} components, ` +
      `${result.snapshot.dependencies.length} dependencies, ` +
      `${result.snapshot.telemetry.length} telemetry rows, ` +
      `${result.snapshot.changes.length} changes.`
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
