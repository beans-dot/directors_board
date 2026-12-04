import { waitFor } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadServerFile, listServerMemos, materialFile, putServerMemo } from '../api/materials';
import type { Annotation, DateFolder, DriveNode, FilePayload } from '../api/types';
import { writeAnnotation, listAllAnnotations } from '../db/annotations';
import { downloadOpenFile, ensurePdf, openMaterial, openPdf, setOpenMemoDraft, syncMemosBeforeDownload } from '../services/runtime';
import { openPdfDocument } from '../services/pdf';
import { useApp } from '../state/app';
import { useMemoStore } from '../state/memo';
import { useSplit } from '../state/splitView';
import { useTree } from '../state/tree';
import { useViewer } from '../state/viewer';

vi.mock('../api/materials', async () => ({
  ...(await vi.importActual<typeof import('../api/materials')>('../api/materials')),
  downloadServerFile: vi.fn(), listServerMemos: vi.fn(), materialFile: vi.fn(), putServerMemo: vi.fn(), logAccess: vi.fn(),
}));
vi.mock('../services/pdf', () => ({ openPdfDocument: vi.fn() }));

const excel: DriveNode = { id: 'excel-1', name: '예산.xlsx', isPdf: false, kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', path: '26.12.04./예산.xlsx' };
const pdf: DriveNode = { id: 'pdf-1', name: '안건.pdf', isPdf: true, kind: 'file', mimeType: 'application/pdf', path: '26.12.04./안건.pdf', modifiedTime: '2026-12-04T00:00:00Z' };
const folder: DateFolder = { id: 'day', name: '26.12.04.', path: '26.12.04.', isPdf: false, kind: 'folder', mimeType: '', dateKey: '2026-12-04', folderDate: '26.12.04.', children: [excel, pdf] };
const payload: FilePayload = { fileId: pdf.id, name: pdf.name, mimeType: 'application/pdf', base64: btoa('%PDF-1.4'), modifiedTime: pdf.modifiedTime };
const fakePdf = () => ({ destroy: vi.fn(async () => undefined), numPages: 1 }) as unknown as PDFDocumentProxy;

describe('material format dispatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(materialFile).mockReset();
    vi.mocked(openPdfDocument).mockReset();
    useApp.setState({ profile: null, memoOpen: true });
    useViewer.setState({ file: null, doc: null, local: null, loading: false, tool: 'select' });
    useSplit.setState({ open: false, file: null, doc: null, loading: false });
    useTree.setState({ folders: [folder], selectedId: null, seenFileIds: [] });
    useMemoStore.setState({ items: [], activeId: null, editorId: null });
    setOpenMemoDraft(null);
  });

  it('releases both PDF panes and opens Excel without fetching PDF bytes or memos', async () => {
    const main = fakePdf();
    const side = fakePdf();
    useViewer.setState({ file: pdf, doc: main, tool: 'ink' });
    useSplit.setState({ file: pdf, doc: side, open: true });
    await openMaterial(excel);

    expect(useViewer.getState()).toMatchObject({ file: excel, doc: null, local: null, readOnly: true, tool: 'select' });
    expect(useSplit.getState()).toMatchObject({ open: false, doc: null, file: null });
    expect(useApp.getState().memoOpen).toBe(false);
    expect(useTree.getState().selectedId).toBe(excel.id);
    expect(main.destroy).toHaveBeenCalledOnce();
    expect(side.destroy).toHaveBeenCalledOnce();
    expect(materialFile).not.toHaveBeenCalled();
    expect(listServerMemos).not.toHaveBeenCalled();
  });

  it('does not allow an Excel file into the PDF cache or parser', async () => {
    await expect(ensurePdf(excel)).rejects.toThrow('PDF 자료만');
    await openPdf(excel);
    expect(materialFile).not.toHaveBeenCalled();
    expect(openPdfDocument).not.toHaveBeenCalled();
  });

  it('ignores a late PDF result after the user switches to Excel', async () => {
    let finish!: (data: FilePayload) => void;
    vi.mocked(materialFile).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const lateDoc = fakePdf();
    vi.mocked(openPdfDocument).mockResolvedValue(lateDoc);
    const openingPdf = openPdf(pdf);
    await waitFor(() => expect(materialFile).toHaveBeenCalledOnce());
    await openMaterial(excel);
    finish(payload);
    await openingPdf;
    expect(useViewer.getState()).toMatchObject({ file: excel, doc: null });
    expect(lateDoc.destroy).toHaveBeenCalledOnce();
    expect(listServerMemos).not.toHaveBeenCalled();
  });

  it('preserves old PDF annotations while an Excel replacement skips memo sync and downloads raw bytes', async () => {
    const annotation: Annotation = {
      id: 'saved-note', driveFileId: excel.id, path: excel.path, folderDate: folder.folderDate, topFolder: '자료',
      page: 1, x: 0.1, y: 0.1, w: 0.1, h: 0.1, type: 'pin', content: '기존 PDF 메모', status: 'active', version: 1, createdAt: '', updatedAt: '',
    };
    await writeAnnotation(annotation, 'create');
    await syncMemosBeforeDownload(excel.id);
    await downloadOpenFile(excel.id, excel.name);
    expect(putServerMemo).not.toHaveBeenCalled();
    expect(downloadServerFile).toHaveBeenCalledWith(excel.id, excel.name);
    expect((await listAllAnnotations()).find((item) => item.id === annotation.id)?.content).toBe('기존 PDF 메모');
  });
});
