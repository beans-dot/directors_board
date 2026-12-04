import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadOriginalFile, fetchMaterialDocument } from '../api/materials';
import type { DriveNode } from '../api/types';
import { MainArea } from '../components/layout/MainArea';
import { SpreadsheetViewer } from '../components/viewer/SpreadsheetViewer';
import { createSpreadsheetModel } from '../domain/spreadsheet';
import { createSpreadsheetSession, type SpreadsheetSession } from '../services/spreadsheetSession';
import { useTree } from '../state/tree';
import { useViewer } from '../state/viewer';

vi.mock('../api/materials', async () => ({
  ...(await vi.importActual<typeof import('../api/materials')>('../api/materials')),
  fetchMaterialDocument: vi.fn(), downloadOriginalFile: vi.fn(),
}));
vi.mock('../services/spreadsheetSession', () => ({ createSpreadsheetSession: vi.fn() }));

const file: DriveNode = { id: 'excel-1', name: '회의자료.xlsx', kind: 'file', isPdf: false, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', path: '26.12.04./본문/회의자료.xlsx' };
function session(): SpreadsheetSession {
  const model = createSpreadsheetModel({ SheetNames: ['첫째', '둘째'], Sheets: {
    첫째: { '!ref': 'A1:B201', A1: { v: '<img src=x onerror=alert(1)>' }, A101: { v: '다음 페이지' }, B151: { v: '찾을 예산' } },
    둘째: { '!ref': 'A1:A1', A1: { v: '다른 시트' } },
  } });
  return {
    info: model.info,
    page: vi.fn(async (sheet: number, row: number, column: number) => model.page(sheet, row, column)),
    search: vi.fn(async (sheet: number, query: string, after?: number) => model.search(sheet, query, after)),
    dispose: vi.fn(),
  };
}

describe('browser spreadsheet viewer', () => {
  beforeEach(() => {
    vi.mocked(fetchMaterialDocument).mockReset().mockResolvedValue(Uint8Array.of(1));
    vi.mocked(createSpreadsheetSession).mockReset().mockResolvedValue(session());
    vi.mocked(downloadOriginalFile).mockReset().mockResolvedValue();
    useTree.setState({ folders: [] });
    useViewer.setState({ file, doc: null, local: null, loading: false });
  });

  it('shows only the read-only Excel grid, with no PDF memo or annotation controls', async () => {
    render(<MainArea />);
    const grid = await screen.findByRole('grid', { name: '첫째 표' });
    expect(grid.getAttribute('aria-readonly')).toBe('true');
    expect(screen.queryByRole('button', { name: '메모' })).toBeNull();
    expect(screen.queryByRole('button', { name: '손글씨' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'PDF 2개 보기' })).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(grid.querySelector('img')).toBeNull();
    expect(grid.querySelector('a')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'XLSX 형태로 다운받기' }));
    await waitFor(() => expect(downloadOriginalFile).toHaveBeenCalledWith(file.id, file.name));
  });

  it('pages rows, switches sheets, and finds a cached value on another page', async () => {
    render(<SpreadsheetViewer file={file} />);
    await screen.findByRole('grid');
    fireEvent.click(screen.getByRole('button', { name: '다음 행' }));
    await screen.findByText('다음 페이지');
    fireEvent.change(screen.getByLabelText('현재 시트에서 찾기'), { target: { value: '예산' } });
    fireEvent.click(screen.getByRole('button', { name: '찾기' }));
    await screen.findByText('B151 셀을 찾았습니다.');
    expect(screen.getByText('찾을 예산').closest('td')?.className).toBe('spreadsheet-hit');
    fireEvent.click(screen.getByRole('tab', { name: '둘째' }));
    await screen.findByText('다른 시트');
    expect(screen.getByRole('tab', { name: '둘째' }).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps original download available after a fetch failure and retries the preview', async () => {
    vi.mocked(fetchMaterialDocument).mockRejectedValueOnce(new Error('자료 연결을 확인해 주세요.'));
    render(<SpreadsheetViewer file={file} />);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('자료 연결을 확인해 주세요.'));
    expect(screen.getByRole('button', { name: 'XLSX 형태로 다운받기' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '다시 열기' }));
    await screen.findByRole('grid');
    expect(fetchMaterialDocument).toHaveBeenCalledTimes(2);
  });

  it('aborts the old request when switching files and does not display its late result', async () => {
    let resolveFirst!: (bytes: Uint8Array) => void;
    vi.mocked(fetchMaterialDocument).mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    const { rerender, unmount } = render(<SpreadsheetViewer file={file} />);
    const signal = vi.mocked(fetchMaterialDocument).mock.calls[0][1];
    const next = { ...file, id: 'excel-2', name: '다른자료.xls' };
    rerender(<SpreadsheetViewer file={next} />);
    await screen.findByRole('grid');
    expect(signal?.aborted).toBe(true);
    await act(async () => resolveFirst(Uint8Array.of(2)));
    expect(screen.getByText('다른자료.xls')).toBeTruthy();
    expect(screen.queryByText('회의자료.xlsx')).toBeNull();
    unmount();
  });
});
