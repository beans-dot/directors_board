import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DateFolder, DriveNode } from '../api/types';
import { downloadMeetingZip } from '../api/materials';
import { SendDialog } from '../components/send/SendDialog';
import { syncMemosBeforeDownload } from '../services/runtime';
import { useApp } from '../state/app';
import { useTree } from '../state/tree';
import { useViewer } from '../state/viewer';

vi.mock('../api/materials', () => ({ downloadMeetingZip: vi.fn() }));
vi.mock('../services/runtime', () => ({
  messageOf: (cause: unknown) => cause instanceof Error ? cause.message : '내려받지 못했습니다.',
  syncMemosBeforeDownload: vi.fn(),
}));

function material(name: string): DriveNode {
  return { id: name, name, kind: 'file', isPdf: name.endsWith('.pdf'), mimeType: 'application/octet-stream', path: `26.12.04./별첨/${name}` };
}
function folder(id: string, children: DriveNode[]): DateFolder {
  return { id, name: '26.12.04.', kind: 'folder', isPdf: false, mimeType: 'application/vnd.google-apps.folder', path: '26.12.04.', dateKey: '2026-12-04', folderDate: '26.12.04.', children };
}

describe('meeting material ZIP download', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(downloadMeetingZip).mockResolvedValue();
    vi.mocked(syncMemosBeforeDownload).mockResolvedValue();
    useApp.setState({ showSend: true, config: null, toasts: [] });
    useViewer.setState({ file: null });
    useTree.setState({ folders: [] });
  });

  it('downloads an Excel-only folder without requiring memo synchronization', async () => {
    useTree.setState({ folders: [folder('excel-only', [material('예산.xlsx')])] });
    vi.mocked(syncMemosBeforeDownload).mockRejectedValue(new Error('PDF memo sync unavailable'));
    render(<SendDialog />);
    const button = screen.getByRole('button', { name: '내려받기' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(downloadMeetingZip).toHaveBeenCalledWith('excel-only', '2026.12.04 보직회의자료.zip'));
    expect(syncMemosBeforeDownload).not.toHaveBeenCalled();
    await waitFor(() => expect(useApp.getState().showSend).toBe(false));
  });

  it('saves PDF memos before downloading a folder containing both PDF and Excel', async () => {
    let finish!: () => void;
    vi.mocked(syncMemosBeforeDownload).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValueOnce();
    useTree.setState({ folders: [folder('mixed', [material('안건.pdf'), material('참고.pdf'), material('예산.xls')])] });
    render(<SendDialog />);
    fireEvent.click(screen.getByRole('button', { name: '내려받기' }));
    expect(syncMemosBeforeDownload).toHaveBeenCalledOnce();
    expect(syncMemosBeforeDownload).toHaveBeenCalledWith('안건.pdf');
    expect(downloadMeetingZip).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(downloadMeetingZip).toHaveBeenCalledOnce());
    expect(vi.mocked(syncMemosBeforeDownload).mock.calls).toEqual([['안건.pdf'], ['참고.pdf']]);
  });

  it('prevents downloads from a folder containing only unsupported HWP files', () => {
    useTree.setState({ folders: [folder('unsupported', [material('안건.hwp'), material('안건.hwpx')])] });
    render(<SendDialog />);
    expect((screen.getByRole('button', { name: '내려받기' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/PDF나 엑셀 자료가 없습니다/)).toBeTruthy();
  });

  it('keeps the dialog open with an error when an Excel ZIP cannot be downloaded', async () => {
    useTree.setState({ folders: [folder('excel', [material('예산.xlsx')])] });
    vi.mocked(downloadMeetingZip).mockRejectedValue(new Error('연결을 확인해 주세요.'));
    render(<SendDialog />);
    fireEvent.click(screen.getByRole('button', { name: '내려받기' }));
    await waitFor(() => expect(screen.getByText('연결을 확인해 주세요.')).toBeTruthy());
    expect(useApp.getState().showSend).toBe(true);
    expect((screen.getByRole('button', { name: '내려받기' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
