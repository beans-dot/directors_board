import path from 'node:path';
import { unzipSync } from 'fflate';

export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const TYPES = {
  pdf: 'application/pdf',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  hwp: 'application/x-hwp',
  hwpx: 'application/hwp+zip',
};
const UPLOAD_TYPES = new Set(['pdf', 'xls', 'xlsx']);

export function isPdfName(name) {
  return /\.pdf$/i.test(name);
}

export function isSpreadsheetName(name) {
  return /\.xlsx?$/i.test(name);
}

function invalid(message, code = 'INVALID_DOCUMENT') {
  throw Object.assign(new Error(message), { status: 400, code });
}

export function documentMime(name) {
  return TYPES[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';
}

export function uploadName(raw) {
  let name = String(raw || '');
  try { name = decodeURIComponent(name); } catch { /* use original header */ }
  name = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const extension = path.extname(name).slice(1).toLowerCase();
  if (!name || name.startsWith('.') || name.length > 180 || !UPLOAD_TYPES.has(extension)) {
    invalid('PDF, XLS, XLSX 파일만 올릴 수 있습니다. HWP·HWPX는 지원하지 않습니다.', 'UNSUPPORTED_FILE_TYPE');
  }
  return { name, extension };
}

export function validateUpload(bytes, extension) {
  if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES) invalid('자료는 30MB 이하만 올릴 수 있습니다.', 'TOO_LARGE');
  if (extension === 'pdf') {
    if (!bytes.subarray(0, 1024).toString('latin1').includes('%PDF')) invalid('올바른 PDF 파일이 아닙니다.', 'NOT_PDF');
    return;
  }
  if (extension === 'xls') {
    if (bytes.length < 512 || !bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex')) ||
      (!bytes.includes(Buffer.from('Workbook\0', 'utf16le')) && !bytes.includes(Buffer.from('Book\0', 'utf16le')))) {
      invalid('파일 형식이 확장자와 다르거나 손상되었습니다. 원본 파일을 확인해 주세요.');
    }
    return;
  }
  const names = new Set();
  let expanded = 0;
  try {
    unzipSync(bytes, { filter(entry) {
      names.add(entry.name);
      expanded += entry.originalSize;
      if (names.size > 20_000 || expanded > 512 * 1024 * 1024) throw new Error('ZIP limits');
      return false;
    } });
  } catch {
    invalid('문서의 압축 구조가 손상되었거나 너무 큽니다. 원본 파일을 확인해 주세요.');
  }
  const valid = extension === 'xlsx' && names.has('[Content_Types].xml') && names.has('xl/workbook.xml');
  if (!valid) invalid('파일 형식이 확장자와 다르거나 손상되었습니다. 원본 파일을 확인해 주세요.');
}
