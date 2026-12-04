import { describe, expect, it } from 'vitest';
import { createSpreadsheetModel, type SpreadsheetCellStyle, type WorkbookSheet } from '../domain/spreadsheet';

describe('spreadsheet preview cell styles', () => {
  it('copies dense cell styling even for empty cells and preserves explicit normal text', () => {
    const model = createSpreadsheetModel({ SheetNames: ['서식'], Sheets: { 서식: {
      '!ref': 'A1:B1',
      '!data': [[
        { v: '안건', previewStyle: { color: '#123456', bold: true, italic: true } },
        { previewStyle: { backgroundColor: '#DDEEFF', bold: false, italic: false } },
      ]],
    } } });
    const cells = model.page(0, 0, 0).cells[0];
    expect(cells[0].style).toEqual({ color: '#123456', bold: true, italic: true });
    expect(cells[1]).toMatchObject({ text: '', style: { backgroundColor: '#DDEEFF', bold: false, italic: false } });
  });

  it('copies only supported style fields without exposing a font family or unrelated CSS', () => {
    const source = { backgroundColor: '#ABCDEF', color: '#654321', bold: true, fontFamily: 'UnexpectedFont', position: 'fixed' };
    const model = createSpreadsheetModel({ SheetNames: ['안건'], Sheets: { 안건: { '!ref': 'A1:A1', A1: { v: '제목', previewStyle: source } } } });
    const cell = model.page(0, 0, 0).cells[0][0];
    expect(cell.style).toEqual({ backgroundColor: '#ABCDEF', color: '#654321', bold: true });
    expect(cell.style).not.toBe(source);
    cell.style!.bold = false;
    expect(source.bold).toBe(true);
    expect(model.page(0, 0, 0).cells[0][0].style?.bold).toBe(true);
  });

  it('uses the original merged anchor style when the merge continues onto another page', () => {
    const anchorStyle = { backgroundColor: '#102030', color: '#FFFFFF', bold: true, italic: false };
    const model = createSpreadsheetModel({ SheetNames: ['병합'], Sheets: { 병합: {
      '!ref': 'A1:Z200',
      A1: { v: '병합 제목', previewStyle: anchorStyle },
      U101: { previewStyle: { backgroundColor: '#FFFFFF' } },
      '!merges': [{ s: { r: 0, c: 0 }, e: { r: 199, c: 25 } }],
    } } });
    const cell = model.page(0, 100, 20).cells[0][0];
    expect(cell).toMatchObject({ text: '병합 제목', rowSpan: 100, colSpan: 6, style: anchorStyle });
    expect(cell.style).not.toBe(anchorStyle);
  });

  it('leaves cells without supported styles unstyled', () => {
    const model = createSpreadsheetModel({ SheetNames: ['기본'], Sheets: { 기본: { '!ref': 'A1:B1', A1: { v: '기본 글씨' }, B1: { previewStyle: {} } } } });
    expect(model.page(0, 0, 0).cells[0].map((cell) => cell.style)).toEqual([undefined, undefined]);
  });

  it('uses compact, row, column and default styles in order while explicit empty styles stop inheritance', () => {
    const model = createSpreadsheetModel({ SheetNames: ['우선순위'], Sheets: { 우선순위: {
      '!ref': 'A1:D2',
      A1: { previewStyle: {} },
      previewStyleTable: [{}, { backgroundColor: '#FF0000' }],
      previewCellStyleRows: [Uint32Array.of(0, 1, 1, 0, 2, 1)],
      previewRowStyles: [{ color: '#123456' }],
      previewColumnStyles: [{ italic: true }],
      previewDefaultStyle: { bold: false },
    } } });
    const cells = model.page(0, 0, 0).cells;
    expect(cells[0].map((cell) => cell.style)).toEqual([
      undefined, undefined, { backgroundColor: '#FF0000' }, { color: '#123456' },
    ]);
    expect(cells[1][0].style).toEqual({ italic: true });
    expect(cells[1][1].style).toEqual({ bold: false });
  });

  it('falls back to style-table zero when no explicit default is provided', () => {
    const model = createSpreadsheetModel({ SheetNames: ['기본 서식'], Sheets: { '기본 서식': {
      '!ref': 'A1:A1', previewStyleTable: [{ color: '#000000', bold: false, italic: false }],
    } } });
    expect(model.page(0, 0, 0).cells[0][0].style).toEqual({ color: '#000000', bold: false, italic: false });
  });

  it('renders inherited styles within page bounds without materializing the empty worksheet', () => {
    const rows: Array<SpreadsheetCellStyle | undefined> = [];
    const columns: Array<SpreadsheetCellStyle | undefined> = [];
    rows[100] = { bold: true };
    columns[20] = { backgroundColor: '#EEEEEE' };
    const sheet: WorkbookSheet = { '!ref': 'A1:IV20000', previewRowStyles: rows, previewColumnStyles: columns };
    const model = createSpreadsheetModel({ SheetNames: ['큰 빈 표'], Sheets: { '큰 빈 표': sheet } });
    const page = model.page(0, 100, 20);
    expect(page.cells).toHaveLength(100);
    expect(page.cells[0]).toHaveLength(20);
    expect(page.cells[0][0].style).toEqual({ bold: true });
    expect(page.cells[1][0].style).toEqual({ backgroundColor: '#EEEEEE' });
    expect(Object.keys(sheet)).toEqual(['!ref', 'previewRowStyles', 'previewColumnStyles']);
  });
});
