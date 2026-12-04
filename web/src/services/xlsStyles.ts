import * as XLSX from 'xlsx';
import { SHEET_MAX_COLUMNS, SHEET_MAX_ROWS, spreadsheetColumnName, type ParsedWorkbook, type SpreadsheetCellStyle, type WorkbookCell, type WorkbookSheet } from '../domain/spreadsheet';

// Indexed colors in the BIFF specifications. BIFF5 and BIFF8 differ after index 23.
const BASE_COLORS = '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF'.split(' ');
const SHARED_PALETTE = [...BASE_COLORS, ...'800000 008000 000080 808000 800080 008080 C0C0C0 808080'.split(' ')];
const BIFF8_PALETTE = [...SHARED_PALETTE, ...'9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333'.split(' ')];
const BIFF5_PALETTE = [...SHARED_PALETTE, ...'8080FF 802060 FFFFC0 A0E0F0 600080 FF8080 0080C0 C0C0FF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CFFF 69FFFF E0FFE0 FFFF80 A6CAF0 DD9CB3 B38FEE E3E3E3 2A6FF9 3FB8CD 488436 958C41 8E5E42 A0627A 624FAC 969696 1D2FBE 286676 004500 453E01 6A2813 85396A 4A3285 424242'.split(' ')];
const MAX_XFS = 4096;
const MAX_RECORDS = 2_000_000;
const SINGLE_CELL_RECORDS = new Set([0x0006, 0x0201, 0x0203, 0x0204, 0x0205, 0x027e, 0x00fd, 0x00d6]);

interface FontInfo { color: number; bold: boolean; italic: boolean }
interface XfInfo { font: number; pattern: number; foreground: number }
interface Frame { globals: boolean; sheet?: number }
interface StyleSheet extends WorkbookSheet {
  previewStyleTable?: SpreadsheetCellStyle[];
  previewCellStyleRows?: Array<Uint32Array | undefined>;
  previewRowStyles?: Array<SpreadsheetCellStyle | undefined>;
  previewColumnStyles?: Array<SpreadsheetCellStyle | undefined>;
  previewDefaultStyle?: SpreadsheetCellStyle;
}

function visitRecords(bytes: Uint8Array, visit: (record: number, offset: number, size: number, recordOffset: number) => void) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let count = 0;
  for (let at = 0; at + 4 <= bytes.length && count < MAX_RECORDS; count += 1) {
    const record = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    if (at + 4 + size > bytes.length) break; // Styling is optional; do not damage values on a truncated style record.
    visit(record, at + 4, size, at);
    at += size + 4;
  }
}

function sheetBounds(sheet: WorkbookSheet) {
  const range = sheet['!fullref'] || sheet['!ref'];
  const match = range && /([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(range);
  if (!match) return { rows: 0, columns: 0 };
  let column = 0;
  for (const letter of match[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  return { rows: Math.min(SHEET_MAX_ROWS, Number(match[2])), columns: Math.min(SHEET_MAX_COLUMNS, column) };
}

/**
 * Read basic BIFF5/8 formatting without modifying file bytes or the SheetJS value
 * parser. Unsupported records, rich-text runs, patterns and conditional styles
 * are ignored. Source files remain available for complete Excel rendering.
 */
export function applyXlsStyles(bytes: Uint8Array, workbook: ParsedWorkbook): void {
  const signature = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (bytes.length < 512 || !signature.every((value, index) => bytes[index] === value)) return;
  const container = XLSX.CFB.read(bytes, { type: 'array' });
  const entry = XLSX.CFB.find(container, 'Workbook') || XLSX.CFB.find(container, 'Book');
  if (!entry?.content) return;
  const stream = Uint8Array.from(entry.content);
  if (stream.length < 8) return;
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  if (view.getUint16(0, true) !== 0x0809) return;
  const version = view.getUint16(4, true);
  if (version !== 0x0500 && version !== 0x0600) return;
  const biff8 = version === 0x0600;
  const fonts: Array<FontInfo | undefined> = [];
  const xfs: Array<XfInfo | undefined> = [];
  const palette: string[] = [];
  const sheetOffsets: number[] = [];
  let frames: Frame[] = [];

  visitRecords(stream, (record, at, size) => {
    if (record === 0x0809) {
      frames.push({ globals: size >= 4 && view.getUint16(at + 2, true) === 0x0005 });
      return;
    }
    if (record === 0x000a) { frames.pop(); return; }
    if (frames.length !== 1 || !frames[0].globals) return;
    if (record === 0x0031 && fonts.length < 1024) {
      fonts.push(size >= 14 ? { color: view.getUint16(at + 4, true), bold: view.getUint16(at + 6, true) > 400, italic: Boolean(view.getUint16(at + 2, true) & 2) } : undefined);
    } else if (record === 0x00e0 && xfs.length < MAX_XFS) {
      if (size < (biff8 ? 20 : 16)) { xfs.push(undefined); return; }
      const area = view.getUint32(at + (biff8 ? 14 : 8), true);
      xfs.push({ font: view.getUint16(at, true), pattern: biff8 ? area >>> 26 : (area >>> 16) & 63, foreground: biff8 ? view.getUint16(at + 18, true) & 127 : area & 127 });
    } else if (record === 0x0092 && size >= 2) {
      const count = Math.min(56, view.getUint16(at, true), Math.floor((size - 2) / 4));
      for (let index = 0; index < count; index += 1) {
        const offset = at + 2 + index * 4;
        palette[index] = [stream[offset], stream[offset + 1], stream[offset + 2]].map((color) => color.toString(16).padStart(2, '0')).join('').toUpperCase();
      }
    } else if (record === 0x0085 && size >= 6 && sheetOffsets.length < 200) {
      sheetOffsets.push(view.getUint32(at, true));
    }
  });

  const defaultPalette = biff8 ? BIFF8_PALETTE : BIFF5_PALETTE;
  const colorOf = (index: number): string | undefined => {
    if (index === 0x40) return '#000000';
    if (index === 0x41) return '#FFFFFF';
    const color = index < 8 ? BASE_COLORS[index] : index < 64 ? palette[index - 8] || defaultPalette[index - 8] : undefined;
    return color ? `#${color}` : undefined;
  };
  const table = xfs.map((xf): SpreadsheetCellStyle => {
    if (!xf) return {};
    const style: SpreadsheetCellStyle = {};
    // FONT index 4 is reserved: the fifth FONT record is addressed as index 5.
    const font = xf.font === 4 ? undefined : fonts[xf.font > 4 ? xf.font - 1 : xf.font];
    if (font) {
      style.bold = font.bold;
      style.italic = font.italic;
      const color = colorOf(font.color);
      if (color) style.color = color;
    }
    if (xf.pattern === 1) {
      const color = colorOf(xf.foreground);
      if (color) style.backgroundColor = color;
    }
    return style;
  });
  const offsets = new Map(sheetOffsets.slice().sort((a, b) => a - b).map((offset, index) => [offset, index]));
  const bounds = workbook.SheetNames.map((name) => sheetBounds(workbook.Sheets[name] || {}));
  const blankRows = workbook.SheetNames.map(() => [] as number[][]);
  const getSheet = (index: number): StyleSheet | undefined => workbook.Sheets[workbook.SheetNames[index]];
  for (let index = 0; index < workbook.SheetNames.length; index += 1) {
    const sheet = getSheet(index);
    if (sheet) {
      sheet.previewStyleTable = table;
      sheet.previewCellStyleRows = [];
      sheet.previewRowStyles = [];
      sheet.previewColumnStyles = [];
      sheet.previewDefaultStyle = table[15];
    }
  }
  const setCell = (index: number, row: number, column: number, xf: number, blank: boolean) => {
    const sheet = getSheet(index);
    const style = table[xf];
    if (!sheet || !xfs[xf] || !style || row >= bounds[index].rows || column >= bounds[index].columns) return;
    // Only BLANK records need compact metadata; populated cells already exist.
    if (blank) { (blankRows[index][row] ??= []).push(column, xf); return; }
    const cell = sheet['!data'] ? sheet['!data'][row]?.[column] : sheet[`${spreadsheetColumnName(column)}${row + 1}`] as WorkbookCell | undefined;
    if (cell) cell.previewStyle = style;
  };

  frames = [];
  visitRecords(stream, (record, at, size, recordOffset) => {
    if (record === 0x0809) { frames.push({ globals: false, sheet: offsets.get(recordOffset) }); return; }
    if (record === 0x000a) { frames.pop(); return; }
    if (frames.length !== 1 || frames[0].sheet === undefined) return;
    const index = frames[0].sheet;
    const sheet = getSheet(index);
    if (!sheet) return;
    if (SINGLE_CELL_RECORDS.has(record) && size >= 6) {
      setCell(index, view.getUint16(at, true), view.getUint16(at + 2, true), view.getUint16(at + 4, true), record === 0x0201);
    } else if ((record === 0x00bd || record === 0x00be) && size >= 6) {
      const row = view.getUint16(at, true);
      const firstColumn = view.getUint16(at + 2, true);
      const lastColumn = view.getUint16(at + size - 2, true);
      const stride = record === 0x00bd ? 6 : 2;
      const count = Math.min(lastColumn - firstColumn + 1, Math.floor((size - 6) / stride), SHEET_MAX_COLUMNS - firstColumn);
      for (let column = 0; column < count; column += 1) setCell(index, row, firstColumn + column, view.getUint16(at + 4 + column * stride, true), record === 0x00be);
    } else if (record === 0x0208 && size >= 16) {
      const row = view.getUint16(at, true);
      const flags = view.getUint32(at + 12, true);
      const xf = (flags >>> 16) & 0x0fff;
      if (row < bounds[index].rows && (flags & 0x80) && table[xf]) sheet.previewRowStyles![row] = table[xf];
    } else if (record === 0x007d && size >= 8) {
      const first = view.getUint16(at, true);
      const last = Math.min(bounds[index].columns - 1, view.getUint16(at + 2, true));
      const style = table[view.getUint16(at + 6, true)];
      if (style) for (let column = first; column <= last; column += 1) sheet.previewColumnStyles![column] = style;
    }
  });
  for (let index = 0; index < blankRows.length; index += 1) {
    const sheet = getSheet(index);
    if (!sheet) continue;
    blankRows[index].forEach((pairs, row) => {
      const byColumn = new Map<number, number>();
      for (let at = 0; at < pairs.length; at += 2) byColumn.set(pairs[at], pairs[at + 1]);
      sheet.previewCellStyleRows![row] = Uint32Array.from([...byColumn.entries()].sort((a, b) => a[0] - b[0]).flat());
    });
  }
}
