import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadOriginalFile } from '../api/materials';
import type { DateFolder, DriveNode } from '../api/types';
import { OriginalDownloadButton } from '../components/viewer/OriginalDownloadButton';
import { useApp } from '../state/app';
import { useTree } from '../state/tree';

vi.mock('../api/materials', async () => ({
  ...(await vi.importActual<typeof import('../api/materials')>('../api/materials')),
  downloadOriginalFile: vi.fn(),
}));
vi.mock('../services/runtime', () => ({ messageOf: (error: unknown) => error instanceof Error ? error.message : '실패했습니다.' }));

const pdf: DriveNode = {
  id: 'file-1', name: '안건.pdf', kind: 'file', mimeType: 'application/pdf', isPdf: true, path: '26.12.03./본문/안건.pdf',
};

describe('converted source download', () => {
  beforeEach(() => {
    vi.mocked(downloadOriginalFile).mockReset();
    useTree.setState({ folders: [] });
    useApp.setState({ toasts: [] });
  });

  it('does not add an original-format button for a normal PDF', () => {
    render(<OriginalDownloadButton file={pdf} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each(['xls', 'xlsx', 'hwp', 'hwpx'])('offers the actual %s source filename without adding PDF marks', async (extension) => {
    vi.mocked(downloadOriginalFile).mockResolvedValue();
    render(<OriginalDownloadButton file={{ ...pdf, originalName: `안건.${extension}`, originalExtension: extension }} />);
    const button = screen.getByRole('button', { name: `${extension.toUpperCase()} 형태로 다운받기` });
    expect(button.getAttribute('title')).toContain('메모와 필기는 포함되지 않습니다.');
    fireEvent.click(button);
    await waitFor(() => expect(downloadOriginalFile).toHaveBeenCalledWith('file-1', `안건.${extension}`));
  });

  it('uses fresh metadata when an office source was replaced by a PDF', () => {
    const converted = { ...pdf, originalName: '안건.xlsx', originalExtension: 'xlsx' };
    const { rerender } = render(<OriginalDownloadButton file={converted} />);
    expect(screen.getByRole('button', { name: 'XLSX 형태로 다운받기' })).toBeTruthy();
    act(() => useTree.setState({ folders: [{
      id: 'day', name: '26.12.03.', kind: 'folder', mimeType: '', isPdf: false, path: '26.12.03.',
      dateKey: '2026-12-03', folderDate: '26.12.03.', children: [pdf],
    } satisfies DateFolder] }));
    rerender(<OriginalDownloadButton file={converted} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('displays a download failure and allows retrying', async () => {
    vi.mocked(downloadOriginalFile).mockRejectedValue(new Error('원본 파일이 없습니다.'));
    render(<OriginalDownloadButton file={{ ...pdf, originalName: '안건.hwp', originalExtension: 'hwp' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'HWP 형태로 다운받기' }));
    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text === '원본 파일이 없습니다.')).toBe(true));
    expect((screen.getByRole('button', { name: 'HWP 형태로 다운받기' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
