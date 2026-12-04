import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { createSpreadsheetModel, type ParsedWorkbook, type SpreadsheetCellStyle } from '../domain/spreadsheet';
import { applyXlsStyles } from '../services/xlsStyles';

interface Record { type: number; data: Uint8Array; offset?: number }
const getView = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
function record(type: number, words: number[]): Record {
  const data = new Uint8Array(words.length * 2);
  words.forEach((value, index) => getView(data).setUint16(index * 2, value, true));
  return { type, data };
}

// SheetJS CE does not write visual styles. Patch real BIFF records in its valid
// CFB output, recalculating BoundSheet offsets whenever records change length.
function fixture(bookType: 'biff8' | 'biff5', transform: (records: Record[]) => void = () => {}, sheets = 1): Uint8Array {
  const workbook = XLSX.utils.book_new();
  for (let index = 0; index < sheets; index += 1) {
    const sheet = XLSX.utils.aoa_to_sheet([[`안건 ${index}`, 42, false], ['둘째 줄', 0, true]]);
    sheet['!ref'] = 'A1:F4';
    XLSX.utils.book_append_sheet(workbook, sheet, `Sheet${index + 1}`);
  }
  const container = XLSX.CFB.read(new Uint8Array(XLSX.write(workbook, { type: 'array', bookType })), { type: 'array' });
  const entry = XLSX.CFB.find(container, 'Workbook') || XLSX.CFB.find(container, 'Book');
  if (!entry) throw new Error('Workbook fixture stream missing');
  const stream = Uint8Array.from(entry.content);
  const records: Record[] = [];
  for (let at = 0; at + 4 <= stream.length;) {
    const type = getView(stream).getUint16(at, true);
    const length = getView(stream).getUint16(at + 2, true);
    if (at + length + 4 > stream.length || (!type && !length)) break;
    records.push({ type, data: stream.slice(at + 4, at + 4 + length), offset: at });
    at += length + 4;
  }
  transform(records);
  const positions = new Map<number, number>();
  let total = 0;
  for (const item of records) { if (item.offset !== undefined) positions.set(item.offset, total); total += item.data.length + 4; }
  const output = new Uint8Array(total);
  let at = 0;
  for (const item of records) {
    if (item.type === 0x0085) {
      const oldOffset = getView(item.data).getUint32(0, true);
      getView(item.data).setUint32(0, positions.get(oldOffset) ?? oldOffset, true);
    }
    getView(output).setUint16(at, item.type, true);
    getView(output).setUint16(at + 2, item.data.length, true);
    output.set(item.data, at + 4);
    at += item.data.length + 4;
  }
  entry.content = output;
  entry.size = output.length;
  return new Uint8Array(XLSX.CFB.write(container, { type: 'array' }));
}

function styleFont(item: Record, color = 10, bold = true, italic = true) {
  const view = getView(item.data);
  view.setUint16(2, italic ? 2 : 0, true);
  view.setUint16(4, color, true);
  view.setUint16(6, bold ? 700 : 400, true);
}
function styleXf(item: Record, biff8: boolean, font = 0, foreground = 13, pattern = 1) {
  const view = getView(item.data);
  view.setUint16(0, font, true);
  item.data[biff8 ? 9 : 7] |= 0x48;
  if (biff8) {
    view.setUint32(14, (view.getUint32(14, true) & 0x03ffffff) | (pattern << 26), true);
    view.setUint16(18, foreground | (9 << 7), true);
  } else view.setUint32(8, foreground | (9 << 7) | (pattern << 16), true);
}
function parsed(bytes: Uint8Array, dense = true): ParsedWorkbook {
  return XLSX.read(bytes, { type: 'array', dense, cellStyles: false, cellHTML: false }) as unknown as ParsedWorkbook;
}
function styleAt(workbook: ParsedWorkbook, row = 0, column = 0): SpreadsheetCellStyle | undefined {
  return createSpreadsheetModel(workbook).page(0, 0, 0).cells[row][column].style;
}

describe('BIFF5/8 visual style extraction', () => {
  it.each(['biff8', 'biff5'] as const)('reads %s font color, bold, italic and solid fill without changing source values or bytes', (bookType) => {
    const bytes = fixture(bookType, (records) => records.forEach((item) => {
      if (item.type === 0x31) styleFont(item);
      if (item.type === 0xe0) styleXf(item, bookType === 'biff8');
    }));
    const before = bytes.slice();
    const workbook = parsed(bytes);
    const values = createSpreadsheetModel(workbook).page(0, 0, 0).cells.map((line) => line.map((cell) => cell.text));
    applyXlsStyles(bytes, workbook);
    expect(styleAt(workbook)).toMatchObject({ color: '#FF0000', backgroundColor: '#FFFF00', bold: true, italic: true });
    expect(styleAt(workbook, 0, 1)).toMatchObject({ color: '#FF0000', bold: true });
    expect(styleAt(workbook, 0, 2)).toMatchObject({ italic: true });
    expect(createSpreadsheetModel(workbook).page(0, 0, 0).cells.map((line) => line.map((cell) => cell.text))).toEqual(values);
    expect(bytes).toEqual(before);
  });

  it('resolves custom palette entries and skips reserved FONT index 4', () => {
    const bytes = fixture('biff8', (records) => {
      const firstFont = records.findIndex((item) => item.type === 0x31);
      const original = records[firstFont];
      const fonts = Array.from({ length: 6 }, () => ({ type: 0x31, data: original.data.slice() }));
      fonts.forEach((font) => styleFont(font, 12, false, false));
      styleFont(fonts[4], 8, true, true);
      records.splice(firstFont, 1, ...fonts);
      for (const item of records) if (item.type === 0xe0) styleXf(item, true, 5, 9);
      const palette = new Uint8Array(2 + 56 * 4);
      getView(palette).setUint16(0, 56, true);
      palette.set([0x12, 0x34, 0x56, 0, 0xab, 0xcd, 0xef, 0], 2);
      records.splice(records.findIndex((item) => item.type === 0x0a), 0, { type: 0x92, data: palette });
    });
    const workbook = parsed(bytes);
    applyXlsStyles(bytes, workbook);
    expect(styleAt(workbook)).toEqual({ color: '#123456', backgroundColor: '#ABCDEF', bold: true, italic: true });
  });

  it('keeps explicit BLANK and MULBLANK styles compact and applies row/column defaults', () => {
    const bytes = fixture('biff8', (records) => {
      for (const item of records) {
        if (item.type === 0x31) styleFont(item);
        if (item.type === 0xe0) styleXf(item, true);
      }
      const end = records.map((item) => item.type).lastIndexOf(0x0a);
      const row = new Uint8Array(16);
      getView(row).setUint16(0, 3, true);
      getView(row).setUint32(12, 0x80 | (16 << 16), true);
      records.splice(end, 0,
        record(0x0201, [2, 1, 16]),
        record(0x00be, [2, 3, 16, 16, 4]),
        record(0x0201, [20_000, 0, 16]),
        record(0x0201, [1, 256, 16]),
        record(0x007d, [5, 5, 2000, 16, 0, 0]),
        { type: 0x0208, data: row },
      );
    });
    const workbook = parsed(bytes);
    const sheet = workbook.Sheets.Sheet1;
    expect(sheet['!data']?.[2]?.[1]).toBeUndefined();
    applyXlsStyles(bytes, workbook);
    expect(sheet['!data']?.[2]?.[1]).toBeUndefined();
    expect(sheet.previewCellStyleRows).toBeInstanceOf(Array);
    const rows = sheet.previewCellStyleRows as Uint32Array[];
    expect(Array.from(rows[2])).toEqual([1, 16, 3, 16, 4, 16]);
    expect(rows[20_000]).toBeUndefined();
    expect(rows[1]).toBeUndefined();
    expect((sheet.previewRowStyles as SpreadsheetCellStyle[])[3].backgroundColor).toBe('#FFFF00');
    expect((sheet.previewColumnStyles as SpreadsheetCellStyle[])[5].color).toBe('#FF0000');
  });

  it('uses the correct version-specific default palette and ignores non-solid patterns', () => {
    for (const bookType of ['biff8', 'biff5'] as const) {
      const bytes = fixture(bookType, (records) => records.forEach((item) => {
        if (item.type === 0x31) styleFont(item, 0x18, false, false);
        if (item.type === 0xe0) styleXf(item, bookType === 'biff8', 0, 13, 2);
      }));
      const workbook = parsed(bytes, false);
      applyXlsStyles(bytes, workbook);
      expect(styleAt(workbook)).toEqual({ color: bookType === 'biff8' ? '#9999FF' : '#8080FF', bold: false, italic: false });
    }
  });

  it('lets an explicitly normal blank cell override a colored row without creating a cell object', () => {
    const bytes = fixture('biff8', (records) => {
      const firstFont = records.findIndex((item) => item.type === 0x31);
      styleFont(records[firstFont], 0x7fff, false, false);
      const emphasized = { type: 0x31, data: records[firstFont].data.slice() };
      styleFont(emphasized, 10, true, true);
      records.splice(firstFont + 1, 0, emphasized);
      const xfs = records.filter((item) => item.type === 0xe0);
      styleXf(xfs[0], true, 0, 13, 0);
      styleXf(xfs[16], true, 1, 13, 1);
      const row = new Uint8Array(16);
      getView(row).setUint16(0, 2, true);
      getView(row).setUint32(12, 0x80 | (16 << 16), true);
      records.splice(records.map((item) => item.type).lastIndexOf(0x0a), 0, { type: 0x208, data: row }, record(0x201, [2, 1, 0]));
    });
    const workbook = parsed(bytes);
    applyXlsStyles(bytes, workbook);
    expect(styleAt(workbook, 2, 0)).toMatchObject({ backgroundColor: '#FFFF00', bold: true });
    expect(styleAt(workbook, 2, 1)).toEqual({ bold: false, italic: false });
    expect(workbook.Sheets.Sheet1['!data']?.[2]?.[1]).toBeUndefined();
  });

  it('maps styles to physical streams correctly when BoundSheet records are reordered', () => {
    const bytes = fixture('biff8', (records) => {
      const bounds = records.flatMap((item, index) => item.type === 0x85 ? [index] : []);
      [records[bounds[0]], records[bounds[1]]] = [records[bounds[1]], records[bounds[0]]];
      const fontIndex = records.findIndex((item) => item.type === 0x31);
      const red = records[fontIndex];
      styleFont(red, 10, true, false);
      const blue = { type: 0x31, data: red.data.slice() };
      styleFont(blue, 12, false, true);
      records.splice(fontIndex + 1, 0, blue);
      const xfs = records.filter((item) => item.type === 0xe0);
      styleXf(xfs[16], true, 0, 13);
      styleXf(xfs[15], true, 1, 14);
      let sheet = -1;
      for (const item of records) {
        if (item.type === 0x809 && getView(item.data).getUint16(2, true) === 0x10) sheet += 1;
        if (sheet === 1 && [0xfd, 0x203, 0x204, 0x205].includes(item.type)) getView(item.data).setUint16(4, 15, true);
      }
    }, 2);
    const workbook = parsed(bytes);
    expect(workbook.SheetNames).toEqual(['Sheet1', 'Sheet2']);
    applyXlsStyles(bytes, workbook);
    expect((workbook.Sheets.Sheet2.previewStyleTable as SpreadsheetCellStyle[])[15].color).toBe('#0000FF');
    expect(workbook.Sheets.Sheet1['!data']?.[0]?.[0].previewStyle?.color).toBe('#FF0000');
    expect(workbook.Sheets.Sheet2['!data']?.[0]?.[0].previewStyle?.color).toBe('#0000FF');
  });

  it('retains DIMENSIONS for a sheet containing styled blanks but no values', () => {
    const bytes = fixture('biff8', (records) => {
      for (const item of records) if (item.type === 0xe0) styleXf(item, true);
      for (let index = records.length - 1; index >= 0; index -= 1) if ([0xfd, 0x203, 0x204, 0x205].includes(records[index].type)) records.splice(index, 1);
      records.splice(records.map((item) => item.type).lastIndexOf(0x0a), 0, record(0x201, [2, 1, 16]));
    });
    const workbook = parsed(bytes);
    expect(workbook.Sheets.Sheet1['!ref']).toBeTruthy();
    applyXlsStyles(bytes, workbook);
    expect(Array.from((workbook.Sheets.Sheet1.previewCellStyleRows as Uint32Array[])[2])).toEqual([1, 16]);
  });

  it('safely ignores non-CFB inputs and unsupported style record lengths', () => {
    const workbook = { SheetNames: ['Sheet1'], Sheets: { Sheet1: { '!ref': 'A1', A1: { v: 42 } } } };
    const before = JSON.stringify(workbook);
    applyXlsStyles(Uint8Array.from([0x50, 0x4b]), workbook);
    expect(JSON.stringify(workbook)).toBe(before);
    const bytes = fixture('biff8', (records) => { for (const item of records) if (item.type === 0xe0) item.data = new Uint8Array(2); });
    const damaged = parsed(fixture('biff8'));
    expect(() => applyXlsStyles(bytes, damaged)).not.toThrow();
    expect(damaged.Sheets.Sheet1['!data']?.[0]?.[0].v).toBe('안건 0');
  });
});
