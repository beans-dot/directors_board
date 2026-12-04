import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAdminHome, replaceMaterialFile, uploadMaterialFile } from '../api/materials';
import type { AdminSettings, Profile } from '../api/types';
import { MaterialsTab } from '../components/admin/MaterialsTab';
import { refreshTree } from '../services/runtime';
import { useAdmin } from '../state/admin';
import { useApp } from '../state/app';

vi.mock('../api/materials', async () => ({
  ...(await vi.importActual<typeof import('../api/materials')>('../api/materials')),
  loadAdminHome: vi.fn(),
  uploadMaterialFile: vi.fn(),
  replaceMaterialFile: vi.fn(),
}));

vi.mock('../services/runtime', () => ({
  messageOf: (error: unknown) => error instanceof Error ? error.message : '실패했습니다.',
  refreshTree: vi.fn().mockResolvedValue(true),
}));

const settings: AdminSettings = {
  rootFolderSet: true,
  rootFolderName: '자료',
  senderEmail: '',
  aliases: [],
  mailFromName: '',
  mailFromAlias: '',
  meetingDate: '2026-12-03',
  meetingTime: '10:00',
  meetings: [{
    id: 'meeting-1',
    dateKey: '2026-12-03',
    folderDate: '26.12.03.',
    time: '10:00',
    title: '보직회의',
    files: [{ id: 'file-1', name: '회의안건.pdf', category: '본문', sortOrder: 1, size: 100 }],
  }],
};

const profile: Profile = {
  deviceId: 'admin-1', name: '관리자', position: '관리자', role: 'admin', createdAt: '',
};

describe('PDF and original spreadsheet uploads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(uploadMaterialFile).mockReset();
    vi.mocked(replaceMaterialFile).mockReset();
    useApp.setState({ profile, toasts: [] });
    useAdmin.setState({ settings });
    vi.mocked(loadAdminHome).mockResolvedValue({ settings, devices: [], access: [] });
  });

  it('accepts PDF and Excel for uploads and replacements', () => {
    render(<MaterialsTab />);
    expect(screen.getByLabelText('본문에 자료 올리기').getAttribute('accept')).toBe('.pdf,.xls,.xlsx');
    expect(screen.getByLabelText('회의안건.pdf 변경').getAttribute('accept')).toBe('.pdf,.xls,.xlsx');
  });

  it('describes read-only spreadsheets and has no conversion requirement', () => {
    render(<MaterialsTab />);
    expect(screen.getByText(/엑셀은 읽기 전용 표로 보고 원본을 내려받을 수 있습니다/)).toBeTruthy();
    expect(screen.queryByText(/자동 PDF 변환/)).toBeNull();
  });

  it.each(['xls', 'xlsx'])('uploads the original %s before announcing completion', async (extension) => {
    let finish!: () => void;
    vi.mocked(uploadMaterialFile).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<MaterialsTab />);
    const file = new File(['source'], `안건.${extension}`);
    const input = screen.getByLabelText('본문에 자료 올리기') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    expect(uploadMaterialFile).toHaveBeenCalledWith(file, 'meeting-1', '본문');
    expect(screen.getByRole('status').textContent).toContain('파일 올리는 중');
    expect(screen.getByRole('status').textContent).not.toContain('변환');
    expect(input.disabled).toBe(true);
    expect(useApp.getState().toasts).toHaveLength(0);
    finish();
    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text === '1개 자료를 본문에 올렸습니다.')).toBe(true));
    expect(refreshTree).toHaveBeenCalledWith('refresh');
    expect(screen.queryByRole('status')).toBeNull();
    expect(input.disabled).toBe(false);
  });

  it.each(['hwp', 'hwpx'])('rejects a dropped %s before making an upload request', async (extension) => {
    render(<MaterialsTab />);
    fireEvent.drop(screen.getByLabelText('별첨에 자료 올리기').closest('label')!, { dataTransfer: { files: [new File(['source'], `안건.${extension}`)] } });

    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text.includes('한글 파일(HWP, HWPX)은 올릴 수 없습니다.'))).toBe(true));
    expect(uploadMaterialFile).not.toHaveBeenCalled();
    expect(refreshTree).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('refreshes files already saved when a later upload fails', async () => {
    vi.mocked(uploadMaterialFile).mockResolvedValueOnce().mockRejectedValueOnce(new Error('업로드에 실패했습니다.'));
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('별첨에 자료 올리기'), {
      target: { files: [new File(['pdf'], '1.pdf'), new File(['source'], '2.xlsx')] },
    });

    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text === '1개 자료는 올렸습니다. 2.xlsx: 업로드에 실패했습니다.')).toBe(true));
    expect(loadAdminHome).toHaveBeenCalledOnce();
    expect(refreshTree).toHaveBeenCalledOnce();
  });

  it('allows replacing a PDF with an original spreadsheet', async () => {
    let finish!: () => void;
    vi.mocked(replaceMaterialFile).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<MaterialsTab />);
    const source = new File(['source'], '새안건.xlsx');
    fireEvent.change(screen.getByLabelText('회의안건.pdf 변경'), { target: { files: [source] } });

    expect(replaceMaterialFile).toHaveBeenCalledWith(source, 'file-1');
    expect(screen.getByRole('status').textContent).toContain('파일 올리는 중');
    finish();
    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text.includes('자료를 교체했습니다.'))).toBe(true));
    expect(refreshTree).toHaveBeenCalledWith('refresh');
  });

  it('rejects HWP replacements while keeping the current material', () => {
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('회의안건.pdf 변경'), { target: { files: [new File(['source'], '새안건.HWPX')] } });
    expect(replaceMaterialFile).not.toHaveBeenCalled();
    expect(useApp.getState().toasts.some(({ text }) => text.includes('한글 파일(HWP, HWPX)은 올릴 수 없습니다.'))).toBe(true);
    expect(screen.getByText('회의안건.pdf')).toBeTruthy();
  });

  it('refreshes an earlier upload when a later selected file is unsupported', async () => {
    vi.mocked(uploadMaterialFile).mockResolvedValueOnce();
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('별첨에 자료 올리기'), { target: { files: [new File(['source'], '1.xlsx'), new File(['source'], '2.hwp')] } });
    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text.startsWith('1개 자료는 올렸습니다. 2.hwp:'))).toBe(true));
    expect(uploadMaterialFile).toHaveBeenCalledOnce();
    expect(loadAdminHome).toHaveBeenCalledOnce();
    expect(refreshTree).toHaveBeenCalledOnce();
  });
});
