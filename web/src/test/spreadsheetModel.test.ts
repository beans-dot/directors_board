import { describe, expect, it } from 'vitest';
import { unzipSync, zipSync } from 'fflate';
import * as XLSX from 'xlsx';
import { createSpreadsheetModel, SHEET_MAX_COLUMNS, SHEET_MAX_ROWS, SHEET_PAGE_COLUMNS, SHEET_PAGE_ROWS, spreadsheetColumnName } from '../domain/spreadsheet';
import { parseSpreadsheet } from '../services/spreadsheetParser';

describe('bounded spreadsheet model', () => {
  it('keeps formatted and cached values as plain text, without interpreting links or markup', () => {
    const model = createSpreadsheetModel({ SheetNames: ['안건'], Sheets: { 안건: {
      '!ref': 'A1:C2',
      A1: { v: '<script>alert(1)</script>' },
      B1: { v: 1234, w: '1,234원' },
      C1: { v: 'https://example.com' },
      A2: { v: true },
    } } });
    expect(model.page(0, 0, 0).cells.map((row) => row.map((cell) => cell.text))).toEqual([
      ['<script>alert(1)</script>', '1,234원', 'https://example.com'], ['true', '', ''],
    ]);
    expect(spreadsheetColumnName(255)).toBe('IV');
  });

  it('bounds huge declared dimensions and every rendered page', () => {
    const model = createSpreadsheetModel({ SheetNames: ['큰 표'], Sheets: { '큰 표': { '!ref': 'A1:XFD1048576' } } });
    expect(model.info.sheets[0]).toMatchObject({ rows: SHEET_MAX_ROWS, columns: SHEET_MAX_COLUMNS, limited: true });
    const page = model.page(0, 0, 0);
    expect(page.cells).toHaveLength(SHEET_PAGE_ROWS);
    expect(page.cells[0]).toHaveLength(SHEET_PAGE_COLUMNS);
  });

  it('clips merged cells at page boundaries and does not expand the merge into an unbounded grid', () => {
    const model = createSpreadsheetModel({ SheetNames: ['병합'], Sheets: { 병합: {
      '!ref': 'A1:Z1000', A1: { v: '병합 제목' },
      '!merges': [{ s: { r: 0, c: 0 }, e: { r: 999, c: 25 } }],
    } } });
    const page = model.page(0, 100, 20);
    expect(page.cells[0][0]).toMatchObject({ text: '병합 제목', rowSpan: 100, colSpan: 6, covered: false });
    expect(page.cells[99][5].covered).toBe(true);
  });

  it('searches the next bounded range without losing the remaining cells', () => {
    const model = createSpreadsheetModel({ SheetNames: ['검색'], Sheets: { 검색: { '!ref': 'A1:IV20000', A1000: { v: '다음 범위의 예산' } } } });
    const first = model.search(0, '예산');
    expect(first).toMatchObject({ row: -1, partial: true, after: 249_999 });
    expect(model.search(0, '예산', first.after)).toMatchObject({ row: 999, column: 0 });
  });

  it('handles empty sheets and rejects an unreasonable sheet count', () => {
    const empty = createSpreadsheetModel({ SheetNames: ['빈 시트'], Sheets: { '빈 시트': {} } });
    expect(empty.page(0, 0, 0).cells).toEqual([]);
    expect(empty.search(0, '안건').row).toBe(-1);
    expect(() => createSpreadsheetModel({ SheetNames: Array.from({ length: 201 }, (_, n) => String(n)), Sheets: {} })).toThrow('시트가 너무 많아');
  });
});

describe('actual SheetJS read-only parser', () => {
  function workbookWithZipEntries(total: number) {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['한글 회의 안건']]), '기획');
    const parts = unzipSync(new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })));
    const initialCount = Object.keys(parts).length;
    for (let index = initialCount; index < total; index += 1) parts[`custom/preview-part-${index}.bin`] = new Uint8Array();
    const bytes = zipSync(parts, { level: 0 });
    expect(Object.keys(unzipSync(bytes))).toHaveLength(total);
    return bytes;
  }

  it('reads a valid Korean workbook containing exactly 20,000 ZIP entries', async () => {
    const model = await parseSpreadsheet(workbookWithZipEntries(20_000));
    expect(model.info.sheets[0].name).toBe('기획');
    expect(model.page(0, 0, 0).cells[0][0].text).toBe('한글 회의 안건');
  });

  it('reports the ZIP entry-count limit clearly when a valid workbook contains 20,001 entries', async () => {
    await expect(parseSpreadsheet(workbookWithZipEntries(20_001))).rejects.toThrow(
      '문서 내부 파일 항목이 20,000개를 초과해 미리보기를 열 수 없습니다. 원본을 내려받아 확인해 주세요.',
    );
  });

  it.each(['xlsx', 'biff8'] as const)('reads Korean %s bytes and cached formula values', async (bookType) => {
    XLSX.set_cptable(await import('xlsx/dist/cpexcel.full.mjs'));
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([['한글 회의 안건', '합계'], [3, 6]]);
    sheet.B2 = { t: 'n', v: 6, f: 'A2*2' };
    XLSX.utils.book_append_sheet(workbook, sheet, '기획');
    const bytes = new Uint8Array(XLSX.write(workbook, { type: 'array', bookType, codepage: 949 }));
    const model = await parseSpreadsheet(bytes);
    expect(model.info.sheets[0].name).toBe('기획');
    expect(model.page(0, 0, 0).cells[0][0].text).toBe('한글 회의 안건');
    expect(model.page(0, 0, 0).cells[1][1].text).toBe('6');
  });

  it('decodes an actual BIFF5 CP949 text record using the Korean codepage table', async () => {
    const cpexcel = await import('xlsx/dist/cpexcel.full.mjs');
    const korean = '한글 회의 안건';
    const encoded = Uint8Array.from(cpexcel.utils.encode(949, korean));
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['X'.repeat(encoded.length)]]), 'Sheet1');
    const binary = XLSX.write(workbook, { type: 'array', bookType: 'biff5' });
    const container = XLSX.CFB.read(new Uint8Array(binary), { type: 'array' });
    const entry = XLSX.CFB.find(container, 'Book') || XLSX.CFB.find(container, 'Workbook');
    if (!entry) throw new Error('fixture workbook stream missing');
    const stream = Uint8Array.from(entry.content);
    const view = new DataView(stream.buffer);
    let patched = false;
    for (let offset = 0; offset + 4 <= stream.length;) {
      const record = view.getUint16(offset, true);
      const length = view.getUint16(offset + 2, true);
      if (record === 0x0042 && length === 2) view.setUint16(offset + 4, 949, true);
      if (record === 0x0204 && length >= 8 + encoded.length) { stream.set(encoded, offset + 12); patched = true; }
      offset += 4 + length;
    }
    expect(patched).toBe(true);
    entry.content = stream;
    const model = await parseSpreadsheet(new Uint8Array(XLSX.CFB.write(container, { type: 'array' })));
    expect(model.page(0, 0, 0).cells[0][0].text).toBe(korean);
  });

  it('rejects an excessive declared decompressed size before passing bytes to SheetJS', async () => {
    const bytes = zipSync({ 'xl/worksheets/sheet1.xml': Uint8Array.of(1) });
    const view = new DataView(bytes.buffer);
    for (let index = 0; index + 28 < bytes.length; index += 1) {
      if (view.getUint32(index, true) === 0x02014b50) view.setUint32(index + 24, 121 * 1024 * 1024, true);
    }
    await expect(parseSpreadsheet(bytes)).rejects.toThrow('압축을 푼 문서가 너무 커');
  });
});
