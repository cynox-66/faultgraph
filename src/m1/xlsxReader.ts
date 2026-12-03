import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import type { RawSheetRow } from './validate.js';

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function getAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)(?:[\\w-]+:)?${name}\\s*=\\s*"([^"]*)"`, 'i');
  const match = re.exec(attrs);
  return match ? decodeXmlEntities(match[1]) : undefined;
}

function colRefToIndex(cellRef: string): number {
  const letters = /^([A-Za-z]+)/.exec(cellRef)?.[1]?.toUpperCase() ?? '';
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function normalizeHeader(cellValue: unknown): string {
  return String(cellValue ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  const siRegex = /<(?:[\w-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const inner = siMatch[1];
    const parts: string[] = [];
    const tRegex = /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRegex.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    strings.push(parts.join(''));
  }
  return strings;
}

function parseCellValue(cellType: string | undefined, cellInner: string, sharedStrings: string[]): unknown {
  if (cellType === 'inlineStr') {
    const parts: string[] = [];
    const tRegex = /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRegex.exec(cellInner)) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    return parts.join('');
  }

  const vMatch = /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/.exec(cellInner);
  if (!vMatch) return null;
  const raw = decodeXmlEntities(vMatch[1]);

  if (cellType === 's') {
    const idx = Number(raw);
    return Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
  }
  if (cellType === 'b') {
    return raw === '1' || raw.toLowerCase() === 'true';
  }
  if (cellType === 'str' || cellType === 'e') {
    return raw;
  }

  if (raw !== '' && !Number.isNaN(Number(raw))) {
    return Number(raw);
  }
  return raw;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): RawSheetRow[] {
  const rowCells = new Map<number, Map<number, unknown>>();
  const rowRegex = /<(?:[\w-]+:)?row\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?row>/g;
  let rowMatch: RegExpExecArray | null;
  let fallbackRowNum = 0;

  while ((rowMatch = rowRegex.exec(xml)) !== null) {
    fallbackRowNum += 1;
    const rowAttrs = rowMatch[1];
    const rowInner = rowMatch[2];
    const rAttr = getAttr(rowAttrs, 'r');
    const rowNumber = rAttr ? Number(rAttr) : fallbackRowNum;

    const cells = new Map<number, unknown>();
    const cellRegex = /<(?:[\w-]+:)?c\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?c>)/g;
    let cellMatch: RegExpExecArray | null;
    let fallbackCol = 0;

    while ((cellMatch = cellRegex.exec(rowInner)) !== null) {
      const cellAttrs = cellMatch[1];
      const cellInner = cellMatch[2] ?? '';
      const ref = getAttr(cellAttrs, 'r');
      const colIdx = ref ? colRefToIndex(ref) : fallbackCol;
      fallbackCol = colIdx + 1;

      const cellType = getAttr(cellAttrs, 't');
      const value = parseCellValue(cellType, cellInner, sharedStrings);
      cells.set(colIdx, value);
    }

    rowCells.set(rowNumber, cells);
  }

  const headerCells = rowCells.get(1);
  if (!headerCells) return [];

  const headers = new Map<number, string>();
  for (const [colIdx, val] of headerCells.entries()) {
    const key = normalizeHeader(val);
    if (key) headers.set(colIdx, key);
  }
  if (headers.size === 0) return [];

  const rows: RawSheetRow[] = [];
  const sortedRowNumbers = [...rowCells.keys()].filter((n) => n >= 2).sort((a, b) => a - b);

  for (const rowNumber of sortedRowNumbers) {
    const cells = rowCells.get(rowNumber)!;
    const values: Record<string, unknown> = {};
    let hasAnyValue = false;

    for (const [colIdx, key] of headers.entries()) {
      const val = cells.get(colIdx) ?? null;
      if (val !== null && val !== undefined && String(val).trim() !== '') {
        hasAnyValue = true;
      }
      values[key] = val;
    }

    if (hasAnyValue) {
      rows.push({ rowNumber, values });
    }
  }

  return rows;
}

export async function readWorkbookSheets(
  xlsxPath: string
): Promise<Map<string, RawSheetRow[]>> {
  const buffer = await readFile(xlsxPath);
  const zip = await JSZip.loadAsync(buffer);

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string');
  if (!workbookXml) {
    throw new Error('Invalid .xlsx file: missing xl/workbook.xml');
  }

  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
  if (!relsXml) {
    throw new Error('Invalid .xlsx file: missing xl/_rels/workbook.xml.rels');
  }

  const relTargets = new Map<string, string>();
  const relRegex = /<Relationship\b([^>]*?)\/?>/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relRegex.exec(relsXml)) !== null) {
    const id = getAttr(relMatch[1], 'Id');
    const target = getAttr(relMatch[1], 'Target');
    if (id && target) {
      const normalized = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
      relTargets.set(id, normalized);
    }
  }

  const sharedStringsXml = await zip.file('xl/sharedStrings.xml')?.async('string');
  const sharedStrings = parseSharedStrings(sharedStringsXml);

  const result = new Map<string, RawSheetRow[]>();
  const sheetRegex = /<(?:[\w-]+:)?sheet\b([^>]*?)\/?>/g;
  let sheetMatch: RegExpExecArray | null;
  while ((sheetMatch = sheetRegex.exec(workbookXml)) !== null) {
    const name = getAttr(sheetMatch[1], 'name');
    const rId = getAttr(sheetMatch[1], 'id');
    if (!name || !rId) continue;

    const targetPath = relTargets.get(rId);
    if (!targetPath) continue;

    const sheetXml = await zip.file(targetPath)?.async('string');
    if (!sheetXml) continue;

    result.set(name.trim().toLowerCase(), parseWorksheetXml(sheetXml, sharedStrings));
  }

  return result;
}
