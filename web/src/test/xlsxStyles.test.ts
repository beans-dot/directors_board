import { describe, expect, it } from 'vitest';
import { strFromU8, strToU8 as encodeUtf8, unzipSync, zipSync } from 'fflate';
import * as XLSX from 'xlsx';
import type { ParsedWorkbook, WorkbookCell, WorkbookSheet } from '../domain/spreadsheet';
import { applyXlsxStyles, type XlsxPreviewStyle } from '../services/xlsxStyles';

// jsdom and Node's TextEncoder use different Uint8Array realms.
const strToU8 = (value: string) => Uint8Array.from(encodeUtf8(value));

type StyledSheet = WorkbookSheet & {
  previewStyleTable?: XlsxPreviewStyle[];
  previewCellStyleRows?: Array<Uint32Array | undefined>;
  previewRowStyles?: Array<XlsxPreviewStyle | undefined>;
  previewColumnStyles?: Array<XlsxPreviewStyle | undefined>;
};
const styles = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3"><font><name val="Calibri"/><sz val="11"/></font>
    <font><name val="A large decorative font"/><sz val="72"/><b/><i/><color rgb="FF112233"/></font>
    <font><b val="0"/><i val="false"/><color indexed="10"/></font></fonts>
  <fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFABCDEF"/><bgColor rgb="FF000000"/></patternFill></fill>
    <fill><patternFill patternType="darkGrid"><fgColor rgb="FFFF0000"/><bgColor rgb="FF00FF00"/></patternFill></fill></fills>
  <cellStyleXfs count="2"><xf fontId="0" fillId="0"/><xf fontId="1" fillId="2"/></cellStyleXfs>
  <cellXfs count="5"><xf fontId="0" fillId="0"/><xf fontId="1" fillId="2" xfId="0" applyFont="0"/>
    <xf fontId="2" fillId="0"/><xf xfId="1"/><xf fontId="0" fillId="3"/></cellXfs>
</styleSheet>`;
const sheetXml = (rows: string, columns = '', dimension = 'A1:C4') => `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="${dimension}"/>${columns}<sheetData>${rows}</sheetData></worksheet>`;
const valueCell = (address: string, style = '') => `<c r="${address}" ${style} t="inlineStr"><is><t>회의 안건</t></is></c>`;

function fixture(sheet: string, styleXml = styles, theme?: string) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['회의 안건']]), '교무 & 평가');
  const parts = unzipSync(new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })));
  parts['xl/styles.xml'] = strToU8(styleXml);
  parts['xl/worksheets/sheet1.xml'] = strToU8(sheet);
  if (theme) parts['xl/theme/theme1.xml'] = strToU8(theme);
  const bytes = zipSync(parts, { level: 6 });
  const parsed = XLSX.read(bytes, { type: 'array', dense: true, cellStyles: false, sheetRows: 20_001 }) as unknown as ParsedWorkbook;
  return { bytes, parsed, sheet: parsed.Sheets['교무 & 평가'] as StyledSheet, parts };
}

function cell(sheet: WorkbookSheet, row: number, column: number) {
  return sheet['!data']?.[row]?.[column] as (WorkbookCell & { previewStyle?: XlsxPreviewStyle }) | undefined;
}

describe('bounded XLSX preview styles', () => {
  it('restores fill, font color, bold and italic that a normal SheetJS CE read does not preserve', () => {
    const { bytes, parsed, sheet } = fixture(sheetXml(`<row r="1">${valueCell('A1', 's="1"')}${valueCell('B1', 's="2"')}${valueCell('C1', 's="3"')}</row><row r="2">${valueCell('A2', 's="4"')}</row>`));
    const original = Uint8Array.from(bytes);
    expect(cell(sheet, 0, 0)?.previewStyle).toBeUndefined();
    applyXlsxStyles(bytes, parsed);
    expect(cell(sheet, 0, 0)).toMatchObject({ v: '회의 안건', previewStyle: { backgroundColor: '#ABCDEF', color: '#112233', bold: true, italic: true } });
    expect(cell(sheet, 0, 1)?.previewStyle).toEqual({ bold: false, italic: false, color: '#FF0000' });
    expect(cell(sheet, 0, 2)?.previewStyle).toEqual(cell(sheet, 0, 0)?.previewStyle);
    expect(cell(sheet, 1, 0)?.previewStyle).toEqual({ bold: false, italic: false });
    expect(Object.keys(cell(sheet, 0, 0)!.previewStyle!).sort()).toEqual(['backgroundColor', 'bold', 'color', 'italic']);
    expect(Array.from(bytes)).toEqual(Array.from(original));
  });

  it('preserves style zero resets and blank colored cells as sorted compact pairs without creating dense blank objects', () => {
    const { bytes, parsed, sheet } = fixture(sheetXml(`<row r="1">${valueCell('A1')}<c r="C1" s="1"/><c r="B1" s="0"/></row><row r="4"><c r="C4" s="1"/></row>`, '', 'A1:A1'));
    applyXlsxStyles(bytes, parsed);
    expect(cell(sheet, 0, 1)).toBeUndefined();
    expect(cell(sheet, 0, 2)).toBeUndefined();
    expect(cell(sheet, 3, 2)).toBeUndefined();
    expect(Array.from(sheet.previewCellStyleRows![0]!)).toEqual([1, 0, 2, 1]);
    expect(Array.from(sheet.previewCellStyleRows![3]!)).toEqual([2, 1]);
    expect(sheet.previewStyleTable![0]).toEqual({ bold: false, italic: false });
    expect(sheet['!ref']).toBe('A1:C4');
  });

  it('inherits row before column styles while explicit cell and row style zero block inherited formatting', () => {
    const rows = `<row r="1" s="2" customFormat="1">${valueCell('A1')}${valueCell('B1', 's="0"')}${valueCell('C1', 's="1"')}</row>
      <row r="2">${valueCell('A2')}<c r="C2" s="0"/></row>
      <row r="3" s="0" customFormat="1">${valueCell('A3')}</row>
      <row r="4" s="2" customFormat="0">${valueCell('A4')}</row>`;
    const { bytes, parsed, sheet } = fixture(sheetXml(rows, '<cols><col min="1" max="3" style="1"/></cols>'));
    applyXlsxStyles(bytes, parsed);
    expect(cell(sheet, 0, 0)?.previewStyle).toEqual({ bold: false, italic: false, color: '#FF0000' });
    expect(cell(sheet, 0, 1)?.previewStyle).toEqual({ bold: false, italic: false });
    expect(cell(sheet, 0, 2)?.previewStyle?.backgroundColor).toBe('#ABCDEF');
    expect(cell(sheet, 1, 0)?.previewStyle?.backgroundColor).toBe('#ABCDEF');
    expect(cell(sheet, 2, 0)?.previewStyle).toEqual({ bold: false, italic: false });
    expect(cell(sheet, 3, 0)?.previewStyle?.backgroundColor).toBe('#ABCDEF');
    expect(sheet.previewRowStyles![0]?.color).toBe('#FF0000');
    expect(sheet.previewRowStyles![2]).toEqual({ bold: false, italic: false });
    expect(sheet.previewRowStyles![3]).toBeUndefined();
    expect(sheet.previewColumnStyles![2]?.backgroundColor).toBe('#ABCDEF');
    expect(Array.from(sheet.previewCellStyleRows![1]!)).toEqual([2, 0]);
  });

  it('resolves theme zero, system theme colors, custom indexed colors and luminance tint', () => {
    const theme = '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="Custom"><a:dk1><a:sysClr val="windowText" lastClr="112233"/></a:dk1><a:lt1><a:srgbClr val="FFFFEE"/></a:lt1><a:accent1><a:srgbClr val="0000FF"/></a:accent1></a:clrScheme></a:themeElements></a:theme>';
    const colors = `<styleSheet><fonts><font><color theme="0"/></font><font><color theme="1"/></font><font><color indexed="10"/></font>
      <font><color rgb="FF808080" tint="-0.5"/></font><font><color auto="1" rgb="FF123456"/></font><font><color theme="4" tint="1"/></font></fonts>
      <fills><fill><patternFill patternType="solid"><fgColor theme="4" tint="0.5"/></patternFill></fill></fills>
      <cellXfs>${Array.from({ length: 6 }, (_, index) => `<xf fontId="${index}" fillId="0"/>`).join('')}</cellXfs>
      <colors><indexedColors>${Array.from({ length: 11 }, (_, index) => `<rgbColor rgb="${index === 10 ? '00ABC123' : '00000000'}"/>`).join('')}</indexedColors></colors></styleSheet>`;
    const { bytes, parsed, sheet } = fixture(sheetXml(`<row r="1">${Array.from({ length: 6 }, (_, column) => valueCell(`${String.fromCharCode(65 + column)}1`, `s="${column}"`)).join('')}</row>`, '', 'A1:F1'), colors, theme);
    applyXlsxStyles(bytes, parsed);
    expect(Array.from({ length: 6 }, (_, column) => cell(sheet, 0, column)?.previewStyle?.color)).toEqual(['#FFFFEE', '#112233', '#ABC123', '#404040', undefined, '#FFFFFF']);
    expect(cell(sheet, 0, 0)?.previewStyle?.backgroundColor).toBe('#8080FF');
  });

  it('uses workbook relationships and XML namespaces rather than assuming sequential worksheet filenames', () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['교무']]), '교무 & 평가');
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['입학']]), '입학');
    const parts = unzipSync(new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })));
    parts['xl/styles.xml'] = strToU8(styles.replace(/<(\/?)([a-zA-Z][\w]*)/g, '<$1s:$2').replace('xmlns=', 'xmlns:s='));
    parts['xl/worksheets/custom27.xml'] = strToU8(sheetXml(`<row r="1">${valueCell('A1', 's="1"')}</row>`));
    parts['xl/worksheets/custom8.xml'] = strToU8(sheetXml(`<row r="1">${valueCell('A1', 's="2"')}</row>`));
    delete parts['xl/worksheets/sheet1.xml'];
    delete parts['xl/worksheets/sheet2.xml'];
    parts['xl/_rels/workbook.xml.rels'] = strToU8(strFromU8(parts['xl/_rels/workbook.xml.rels']).replace('worksheets/sheet1.xml', 'worksheets/custom27.xml').replace('worksheets/sheet2.xml', 'worksheets/custom8.xml'));
    const bytes = zipSync(parts, { level: 0 });
    const parsed = XLSX.read(bytes, { type: 'array', dense: true, cellStyles: false }) as unknown as ParsedWorkbook;
    applyXlsxStyles(bytes, parsed);
    expect(cell(parsed.Sheets['교무 & 평가'], 0, 0)?.previewStyle?.color).toBe('#112233');
    expect(cell(parsed.Sheets.입학, 0, 0)?.previewStyle?.color).toBe('#FF0000');
  });

  it('caps all cell, row and column metadata at 20,000 rows and 256 columns without expanding styled rows', () => {
    const xml = sheetXml('<row r="1" s="1"/><row r="20000"><c r="IV20000" s="1"/><c r="IW20000" s="1"/></row><row r="20001" s="1"><c r="A20001" s="1"/></row>', '<cols><col min="1" max="16384" style="1"/></cols>', 'A1:A1');
    const { bytes } = fixture(xml);
    const sheet: StyledSheet = { '!ref': 'A1:A1', '!data': [] };
    applyXlsxStyles(bytes, { SheetNames: ['교무 & 평가'], Sheets: { '교무 & 평가': sheet } });
    expect(sheet['!data']).toEqual([]);
    expect(sheet.previewColumnStyles).toHaveLength(256);
    expect(sheet.previewRowStyles).toHaveLength(1);
    expect(sheet.previewCellStyleRows).toHaveLength(20_000);
    expect(Array.from(sheet.previewCellStyleRows![19_999]!)).toEqual([255, 1]);
    expect(sheet['!ref']).toBe('A1:IV20000');
  });

  it('keeps comments, unsupported color text and conditional formatting out of the safe preview style', () => {
    const xml = `<styleSheet><!-- <fonts><font><b/><color rgb="FF0000FF"/></font></fonts> -->
      <fonts><font><color rgb="url(javascript:alert(1))"/><b val="false"/></font></fonts><fills><fill><patternFill patternType="solid"><fgColor rgb="red;position:fixed"/></patternFill></fill></fills>
      <cellXfs><xf fontId="0" fillId="0"/></cellXfs><dxfs><dxf><font><b/><color rgb="FF0000FF"/></font></dxf></dxfs></styleSheet>`;
    const { bytes, parsed, sheet } = fixture(sheetXml(`<row r="1">${valueCell('A1', 's="0"')}</row>`), xml);
    applyXlsxStyles(bytes, parsed);
    expect(cell(sheet, 0, 0)?.previewStyle).toEqual({ bold: false, italic: false });
  });

  it('does not inflate unrelated images or unreferenced worksheet XML parts', () => {
    const { parsed, sheet, parts } = fixture(sheetXml(`<row r="1">${valueCell('A1', 's="1"')}</row>`));
    const ignored = new Set(['xl/media/unused.bin', 'xl/worksheets/unrelated.xml']);
    for (const name of ignored) parts[name] = new Uint8Array(32);
    const bytes = zipSync(parts, { level: 0 });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Give only ignored entries deliberately invalid DEFLATE payloads. Any
    // attempt to inflate them fails, while all necessary XML remains valid.
    for (let offset = 0; offset + 30 <= bytes.length;) {
      const signature = view.getUint32(offset, true);
      if (signature === 0x04034b50) {
        const nameLength = view.getUint16(offset + 26, true);
        const extraLength = view.getUint16(offset + 28, true);
        const size = view.getUint32(offset + 18, true);
        const start = offset + 30 + nameLength + extraLength;
        const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
        if (ignored.has(name)) { view.setUint16(offset + 8, 8, true); bytes.fill(0xff, start, start + size); }
        offset = start + size;
      } else if (signature === 0x02014b50) {
        const nameLength = view.getUint16(offset + 28, true);
        const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
        if (ignored.has(name)) view.setUint16(offset + 10, 8, true);
        offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
      } else break;
    }
    expect(() => unzipSync(bytes)).toThrow();
    expect(() => applyXlsxStyles(bytes, parsed)).not.toThrow();
    expect(cell(sheet, 0, 0)?.previewStyle?.backgroundColor).toBe('#ABCDEF');
  });

  it('caches a large valid style table instead of rebuilding styles for individual cells', () => {
    const manyStyles = `<styleSheet><fonts><font/><font><b/><color rgb="FF123456"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills>
      <cellXfs count="50000">${'<xf fontId="0" fillId="0"/>'.repeat(49_999)}<xf fontId="1" fillId="0"/></cellXfs>
      <dxfs><dxf><font><i/><color rgb="FF0000FF"/></font></dxf></dxfs></styleSheet>`;
    const { bytes, parsed, sheet } = fixture(sheetXml(`<row r="1">${valueCell('A1', 's="49999"')}${valueCell('B1', 's="49999"')}${valueCell('C1', 's="0"')}</row>`), manyStyles);
    applyXlsxStyles(bytes, parsed);
    expect(sheet.previewStyleTable).toHaveLength(50_000);
    expect(cell(sheet, 0, 0)?.previewStyle).toEqual({ bold: true, italic: false, color: '#123456' });
    expect(cell(sheet, 0, 0)?.previewStyle).toBe(cell(sheet, 0, 1)?.previewStyle);
    expect(cell(sheet, 0, 2)?.previewStyle).toEqual({ bold: false, italic: false });
  });

  it('ignores non-XLSX bytes and workbooks with no styles part', () => {
    const workbook: ParsedWorkbook = { SheetNames: ['표'], Sheets: { 표: { '!data': [[{ v: 42 }]] } } };
    applyXlsxStyles(Uint8Array.of(0xd0, 0xcf), workbook);
    expect(workbook.Sheets.표).toEqual({ '!data': [[{ v: 42 }]] });
    applyXlsxStyles(zipSync({ 'xl/workbook.xml': strToU8('<workbook/>') }), workbook);
    expect(workbook.Sheets.표).toEqual({ '!data': [[{ v: 42 }]] });
  });
});
