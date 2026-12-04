import { describe, expect, it } from 'vitest';
import type { DateFolder, DriveNode } from '../api/types';
import { isSpreadsheet, isSupportedMaterial } from '../domain/materialFormats';
import { collectMaterials, collectPdfs, pickSendFolder, preloadPdfNodes } from '../domain/paths';
import { sortDriveTree } from '../domain/sort';

function file(id: string, name: string, order?: number): DriveNode {
  return { id, name, kind: 'file', mimeType: 'application/octet-stream', isPdf: /\.pdf$/i.test(name), path: `26.12.04./별첨/${name}`, sortOrder: order };
}

function folder(id: string, children: DriveNode[] = []): DateFolder {
  return { id, name: '26.12.04.', kind: 'folder', mimeType: 'application/vnd.google-apps.folder', isPdf: false, path: '26.12.04.', folderDate: '26.12.04.', dateKey: '2026-12-04', children };
}

describe('supported material formats', () => {
  it('recognizes Excel filenames without treating PDF nodes or folders as spreadsheets', () => {
    expect(isSpreadsheet(file('xls', '예산.XLS'))).toBe(true);
    expect(isSpreadsheet(file('xlsx', '회의.XLSX'))).toBe(true);
    expect(isSpreadsheet({ ...file('pdf', '회의.xlsx'), isPdf: true })).toBe(false);
    expect(isSpreadsheet({ name: '파일.xlsx', kind: 'folder', isPdf: false })).toBe(false);
    for (const name of ['안건.hwp', '안건.hwpx', '문서.docx', '표.xlsx.exe']) expect(isSupportedMaterial(file(name, name))).toBe(false);
    expect(isSupportedMaterial(file('pdf', '안건.pdf'))).toBe(true);
  });

  it('includes Excel in folder selection and ZIP material lists while keeping preload and memos PDF-only', () => {
    const excel = file('excel', '예산.xlsx');
    const pdf = file('pdf', '안건.pdf');
    const date = folder('filled', [excel, pdf, file('hwp', '지원안함.hwp')]);
    expect(collectMaterials(date).map((node) => node.id)).toEqual(['excel', 'pdf']);
    expect(collectPdfs(date).map((node) => node.id)).toEqual(['pdf']);
    expect(preloadPdfNodes([date], 'all').map((node) => node.id)).toEqual(['pdf']);
    const excelOnly = folder('excel-only', [excel]);
    expect(pickSendFolder([folder('empty'), excelOnly], '', '26.12.04.')?.id).toBe('excel-only');
    expect(preloadPdfNodes([excelOnly], 'meeting', '2026-12-04')).toEqual([]);
  });

  it('keeps an Excel-only material folder and preserves its saved order', () => {
    const date = folder('date', [{ id: 'attachments', name: '별첨', kind: 'folder', isPdf: false, mimeType: 'application/vnd.google-apps.folder', path: '26.12.04./별첨', children: [file('admin', '[행정] 예산.xlsx', 1), file('plan', '[기획] 계획.xls', 2)] }]);
    const [sorted] = sortDriveTree([date]);
    expect(sorted.children?.map((node) => node.name)).toEqual(['별첨']);
    expect(sorted.children?.[0].children?.map((node) => node.id)).toEqual(['admin', 'plan']);
  });
});
