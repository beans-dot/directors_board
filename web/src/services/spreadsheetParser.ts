import { unzipSync } from 'fflate';
import { createSpreadsheetModel, SHEET_MAX_ROWS, type ParsedWorkbook } from '../domain/spreadsheet';

const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 120 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20_000;

export async function parseSpreadsheet(bytes: Uint8Array) {
  if (!bytes.byteLength || bytes.byteLength > MAX_FILE_BYTES) throw new Error('엑셀 파일은 최대 30MB까지 미리볼 수 있습니다.');
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    let entries = 0;
    let expanded = 0;
    unzipSync(bytes, { filter: (entry) => {
      entries += 1;
      if (entries > MAX_ZIP_ENTRIES) {
        throw new Error('문서 내부 파일 항목이 20,000개를 초과해 미리보기를 열 수 없습니다. 원본을 내려받아 확인해 주세요.');
      }
      expanded += entry.originalSize;
      if (!Number.isSafeInteger(expanded) || expanded > MAX_UNPACKED_BYTES) {
        throw new Error('압축을 푼 문서가 너무 커 미리보기를 열 수 없습니다. 원본을 내려받아 확인해 주세요.');
      }
      return false;
    } });
  }
  const [XLSX, cpexcel] = await Promise.all([import('xlsx'), import('xlsx/dist/cpexcel.full.mjs')]);
  XLSX.set_cptable(cpexcel);
  const workbook = XLSX.read(bytes, {
    type: 'array', dense: true, sheetRows: SHEET_MAX_ROWS + 1,
    cellFormula: false, cellHTML: false, cellStyles: false, cellNF: false,
    cellDates: false, cellText: true, bookVBA: false, bookDeps: false,
  });
  const parsed = workbook as unknown as ParsedWorkbook;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const { applyXlsxStyles } = await import('./xlsxStyles');
    applyXlsxStyles(bytes, parsed);
  } else {
    const { applyXlsStyles } = await import('./xlsStyles');
    applyXlsStyles(bytes, parsed);
  }
  return createSpreadsheetModel(parsed);
}
