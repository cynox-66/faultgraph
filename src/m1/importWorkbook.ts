import { writeFile } from 'node:fs/promises';
import type { ValidationResult } from '../types.js';
import { validateWorkbookData, type RawWorkbookData } from './validate.js';
import { readWorkbookSheets } from './xlsxReader.js';

export async function importWorkbookFromFile(xlsxPath: string): Promise<ValidationResult> {
  const sheets = await readWorkbookSheets(xlsxPath);

  const raw: RawWorkbookData = {
    components: sheets.get('components'),
    dependencies: sheets.get('dependencies'),
    telemetry: sheets.get('telemetry'),
    changes: sheets.get('changes'),
  };

  return validateWorkbookData(raw);
}

export async function writeSnapshotFromWorkbook(
  xlsxPath: string,
  outPath: string
): Promise<ValidationResult> {
  const result = await importWorkbookFromFile(xlsxPath);
  if (result.ok) {
    await writeFile(outPath, `${JSON.stringify(result.snapshot, null, 2)}\n`, 'utf8');
  }
  return result;
}
