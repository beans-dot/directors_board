import path from 'node:path';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';

export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
export const MAX_CONVERTED_BYTES = 60 * 1024 * 1024;
const TYPES = {
  pdf: 'application/pdf',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  hwp: 'application/x-hwp',
  hwpx: 'application/hwp+zip',
};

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
  if (!name || name.startsWith('.') || name.length > 180 || !TYPES[extension]) {
    invalid('PDF, XLS, XLSX, HWP, HWPX 파일만 올릴 수 있습니다.', 'UNSUPPORTED_FILE_TYPE');
  }
  return { name, extension, pdfName: name.slice(0, -(extension.length + 1)) + '.pdf' };
}

export function validateUpload(bytes, extension) {
  if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES) invalid('자료는 30MB 이하만 올릴 수 있습니다.', 'TOO_LARGE');
  if (extension === 'pdf') {
    if (!bytes.subarray(0, 1024).toString('latin1').includes('%PDF')) invalid('올바른 PDF 파일이 아닙니다.', 'NOT_PDF');
    return;
  }
  if (extension === 'xls' || extension === 'hwp') {
    if (bytes.length < 512 || !bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) {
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
  const valid = extension === 'xlsx'
    ? names.has('[Content_Types].xml') && names.has('xl/workbook.xml')
    : extension === 'hwpx' && names.has('version.xml') && names.has('Contents/content.hpf') && [...names].some((name) => /^Contents\/section\d+\.xml$/.test(name));
  if (!valid) invalid('파일 형식이 확장자와 다르거나 손상되었습니다. 원본 파일을 확인해 주세요.');
}

export async function validateConvertedPdf(raw) {
  try {
    if (!(raw instanceof Uint8Array) || !raw.length || raw.length > MAX_CONVERTED_BYTES) throw new Error('size');
    const bytes = Buffer.from(raw);
    if (!bytes.subarray(0, 1024).toString('latin1').includes('%PDF')) throw new Error('header');
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    if (pdf.getPageCount() < 1) throw new Error('empty');
    return bytes;
  } catch {
    throw Object.assign(new Error('변환 결과가 올바른 PDF가 아닙니다. 자료는 등록하지 않았습니다. 원본을 확인한 뒤 다시 시도해 주세요.'), { status: 422, code: 'CONVERSION_FAILED' });
  }
}
