export const SHEET_MAX_ROWS = 20_000;
export const SHEET_MAX_COLUMNS = 256;
export const SHEET_PAGE_ROWS = 100;
export const SHEET_PAGE_COLUMNS = 20;
export const SHEET_SEARCH_CELLS = 250_000;
const MAX_CELL_TEXT = 1_000;

export interface SpreadsheetSheet {
  name: string;
  rows: number;
  columns: number;
  limited: boolean;
  hidden: boolean;
}

export interface SpreadsheetInfo { sheets: SpreadsheetSheet[] }
export interface SpreadsheetCellStyle {
  backgroundColor?: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
}
export interface SheetCell { text: string; rowSpan: number; colSpan: number; covered: boolean; style?: SpreadsheetCellStyle }
export interface SheetPage {
  sheet: number;
  row: number;
  column: number;
  cells: SheetCell[][];
}
export interface SheetSearchResult { row: number; column: number; limited: boolean; after: number; partial: boolean }
export interface CellAddress { r: number; c: number }
export interface CellRange { s: CellAddress; e: CellAddress }
export interface WorkbookCell { v?: unknown; w?: string; t?: string; previewStyle?: SpreadsheetCellStyle }
export interface WorkbookSheet {
  '!ref'?: string;
  '!fullref'?: string;
  '!merges'?: CellRange[];
  '!data'?: WorkbookCell[][];
  previewRowStyles?: Array<SpreadsheetCellStyle | undefined>;
  previewColumnStyles?: Array<SpreadsheetCellStyle | undefined>;
  previewStyleTable?: SpreadsheetCellStyle[];
  previewCellStyleRows?: Array<Uint32Array | undefined>;
  previewDefaultStyle?: SpreadsheetCellStyle;
  [key: string]: unknown;
}
export interface ParsedWorkbook {
  SheetNames: string[];
  Sheets: Record<string, WorkbookSheet>;
  Workbook?: { Sheets?: Array<{ Hidden?: number }> };
}

export function spreadsheetColumnName(column: number): string {
  let value = column + 1;
  let label = '';
  while (value > 0) {
    value -= 1;
    label = String.fromCharCode(65 + value % 26) + label;
    value = Math.floor(value / 26);
  }
  return label;
}

function decodeAddress(value: string): CellAddress {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(value);
  if (!match) throw new Error('시트의 셀 범위를 읽을 수 없습니다. 원본을 내려받아 확인해 주세요.');
  let column = 0;
  for (const letter of match[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return { r: Number(match[2]) - 1, c: column - 1 };
}

function cellText(cell: WorkbookCell | undefined): string {
  if (!cell) return '';
  const value = typeof cell.w === 'string' ? cell.w : ['string', 'number', 'boolean'].includes(typeof cell.v) ? String(cell.v) : '';
  if (value) return value.length > MAX_CELL_TEXT ? `${value.slice(0, MAX_CELL_TEXT)}…` : value;
  return '';
}

function cellAt(sheet: WorkbookSheet, row: number, column: number): WorkbookCell | undefined {
  const dense = sheet['!data'];
  return dense ? dense[row]?.[column] : sheet[`${spreadsheetColumnName(column)}${row + 1}`] as WorkbookCell | undefined;
}

function textAt(sheet: WorkbookSheet, row: number, column: number): string {
  return cellText(cellAt(sheet, row, column));
}

function styleAt(sheet: WorkbookSheet, row: number, column: number): SpreadsheetCellStyle | undefined {
  let source = cellAt(sheet, row, column)?.previewStyle;
  if (source === undefined && sheet.previewStyleTable) {
    const pairs = sheet.previewCellStyleRows?.[row];
    if (pairs) {
      let low = 0;
      let high = Math.min(Math.floor(pairs.length / 2), SHEET_MAX_COLUMNS) - 1;
      while (low <= high) {
        const middle = (low + high) >>> 1;
        const candidate = pairs[middle * 2];
        if (candidate === column) { source = sheet.previewStyleTable[pairs[middle * 2 + 1]]; break; }
        if (candidate < column) low = middle + 1;
        else high = middle - 1;
      }
    }
  }
  // An explicit empty style blocks inherited row/column/default formatting.
  if (source === undefined) source = sheet.previewRowStyles?.[row];
  if (source === undefined) source = sheet.previewColumnStyles?.[column];
  if (source === undefined) source = sheet.previewDefaultStyle ?? sheet.previewStyleTable?.[0];
  if (!source) return undefined;
  const style: SpreadsheetCellStyle = {};
  if (typeof source.backgroundColor === 'string') style.backgroundColor = source.backgroundColor;
  if (typeof source.color === 'string') style.color = source.color;
  if (typeof source.bold === 'boolean') style.bold = source.bold;
  if (typeof source.italic === 'boolean') style.italic = source.italic;
  return Object.keys(style).length ? style : undefined;
}

export function createSpreadsheetModel(workbook: ParsedWorkbook) {
  if (!Array.isArray(workbook.SheetNames) || workbook.SheetNames.length === 0) throw new Error('표시할 시트가 없습니다.');
  if (workbook.SheetNames.length > 200) throw new Error('시트가 너무 많아 미리보기를 열 수 없습니다. 원본을 내려받아 확인해 주세요.');
  const sheets = workbook.SheetNames.map((name, index): SpreadsheetSheet => {
    const sheet = workbook.Sheets[name];
    const range = sheet?.['!fullref'] || sheet?.['!ref'];
    const end = range ? decodeAddress(range.split(':').pop() || '') : { r: -1, c: -1 };
    return {
      name,
      rows: Math.max(0, Math.min(end.r + 1, SHEET_MAX_ROWS)),
      columns: Math.max(0, Math.min(end.c + 1, SHEET_MAX_COLUMNS)),
      limited: end.r >= SHEET_MAX_ROWS || end.c >= SHEET_MAX_COLUMNS,
      hidden: Boolean(workbook.Workbook?.Sheets?.[index]?.Hidden),
    };
  });
  const getSheet = (index: number) => {
    if (!Number.isSafeInteger(index) || !sheets[index]) throw new Error('시트를 찾을 수 없습니다.');
    return { info: sheets[index], data: workbook.Sheets[workbook.SheetNames[index]] || {} };
  };
  const page = (index: number, firstRow: number, firstColumn: number): SheetPage => {
    const { info, data } = getSheet(index);
    const row = Math.max(0, Math.min(Math.floor(firstRow) || 0, Math.max(0, info.rows - 1)));
    const column = Math.max(0, Math.min(Math.floor(firstColumn) || 0, Math.max(0, info.columns - 1)));
    const rows = Math.min(SHEET_PAGE_ROWS, info.rows - row);
    const columns = Math.min(SHEET_PAGE_COLUMNS, info.columns - column);
    const cells = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c): SheetCell => ({
      text: textAt(data, row + r, column + c), rowSpan: 1, colSpan: 1, covered: false,
      style: styleAt(data, row + r, column + c),
    })));
    // Merges crossing a page boundary are clipped to this preview page.
    for (const merge of (data['!merges'] || []).slice(0, 10_000)) {
      if (![merge?.s?.r, merge?.s?.c, merge?.e?.r, merge?.e?.c].every(Number.isSafeInteger)) continue;
      const top = Math.max(row, merge.s.r);
      const left = Math.max(column, merge.s.c);
      const bottom = Math.min(row + rows - 1, merge.e.r);
      const right = Math.min(column + columns - 1, merge.e.c);
      if (top > bottom || left > right) continue;
      const anchor = cells[top - row][left - column];
      anchor.text = textAt(data, merge.s.r, merge.s.c);
      anchor.style = styleAt(data, merge.s.r, merge.s.c);
      anchor.rowSpan = bottom - top + 1;
      anchor.colSpan = right - left + 1;
      for (let r = top; r <= bottom; r += 1) for (let c = left; c <= right; c += 1) {
        if (r !== top || c !== left) cells[r - row][c - column].covered = true;
      }
    }
    let remaining = 150_000;
    for (const line of cells) for (const cell of line) {
      if (cell.covered) cell.text = '';
      else { cell.text = cell.text.slice(0, remaining); remaining -= cell.text.length; }
    }
    return { sheet: index, row, column, cells };
  };
  const search = (index: number, value: string, after = -1): SheetSearchResult => {
    const { info, data } = getSheet(index);
    const query = value.trim().slice(0, 200).toLocaleLowerCase();
    if (!query) return { row: -1, column: -1, limited: false, after: -1, partial: false };
    const total = info.rows * info.columns;
    const start = Number.isSafeInteger(after) && after >= -1 && after < total ? after + 1 : 0;
    const count = Math.min(total, SHEET_SEARCH_CELLS);
    for (let step = 0; step < count; step += 1) {
      const offset = (start + step) % total;
      const row = Math.floor(offset / info.columns);
      const column = offset % info.columns;
      if (textAt(data, row, column).toLocaleLowerCase().includes(query)) return { row, column, limited: info.limited || total > count, after: offset, partial: total > count };
    }
    return { row: -1, column: -1, limited: info.limited || total > count, after: total ? (start + count - 1) % total : -1, partial: total > count };
  };
  return { info: { sheets }, page, search };
}

export type SpreadsheetModel = ReturnType<typeof createSpreadsheetModel>;
export type SpreadsheetRequest =
  | { id: number; type: 'open'; bytes: ArrayBuffer }
  | { id: number; type: 'page'; sheet: number; row: number; column: number }
  | { id: number; type: 'search'; sheet: number; query: string; after?: number };
export type SpreadsheetResponse = { id: number; data?: SpreadsheetInfo | SheetPage | SheetSearchResult; error?: string };
