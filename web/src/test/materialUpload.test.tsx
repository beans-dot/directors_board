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

describe('PDF conversion uploads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(uploadMaterialFile).mockReset();
    vi.mocked(replaceMaterialFile).mockReset();
    useApp.setState({ profile, toasts: [] });
    useAdmin.setState({ settings });
    vi.mocked(loadAdminHome).mockResolvedValue({ settings, devices: [], access: [] });
  });

  it('accepts all five formats for uploads and replacements', () => {
    render(<MaterialsTab />);
    expect(screen.getByLabelText('본문에 자료 올리기').getAttribute('accept')).toBe('.pdf,.xls,.xlsx,.hwp,.hwpx');
    expect(screen.getByLabelText('회의안건.pdf 변경').getAttribute('accept')).toBe('.pdf,.xls,.xlsx,.hwp,.hwpx');
  });

  it('explains when the server converter has not been configured', () => {
    useAdmin.setState({ settings: { ...settings, documentConversionConfigured: false } });
    render(<MaterialsTab />);
    expect(screen.getByText('자동 PDF 변환 프로그램이 아직 연결되지 않았습니다. 연결 전에는 PDF 파일을 올려 주세요.')).toBeTruthy();
  });

  it.each(['xls', 'xlsx', 'hwp', 'hwpx'])('waits for %s conversion before announcing completion', async (extension) => {
    let finish!: () => void;
    vi.mocked(uploadMaterialFile).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<MaterialsTab />);
    const file = new File(['source'], `안건.${extension}`);
    const input = screen.getByLabelText('본문에 자료 올리기') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });

    expect(uploadMaterialFile).toHaveBeenCalledWith(file, 'meeting-1', '본문');
    expect(screen.getByRole('status').textContent).toContain('업로드·PDF 변환');
    expect(input.disabled).toBe(true);
    expect(useApp.getState().toasts).toHaveLength(0);
    finish();
    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text === '1개 자료를 본문에 올렸습니다.')).toBe(true));
    expect(refreshTree).toHaveBeenCalledWith('refresh');
    expect(screen.queryByRole('status')).toBeNull();
    expect(input.disabled).toBe(false);
  });

  it('shows the server conversion error with the affected filename', async () => {
    vi.mocked(uploadMaterialFile).mockRejectedValue(new Error('암호화된 HWP 파일은 변환할 수 없습니다.'));
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('별첨에 자료 올리기'), { target: { files: [new File(['locked'], '잠긴자료.hwp')] } });

    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text.includes('잠긴자료.hwp: 암호화된 HWP 파일은 변환할 수 없습니다.'))).toBe(true));
    expect(refreshTree).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('refreshes files already saved when a later conversion fails', async () => {
    vi.mocked(uploadMaterialFile).mockResolvedValueOnce().mockRejectedValueOnce(new Error('PDF 변환에 실패했습니다.'));
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('별첨에 자료 올리기'), {
      target: { files: [new File(['pdf'], '1.pdf'), new File(['source'], '2.xlsx')] },
    });

    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text === '1개 자료는 올렸습니다. 2.xlsx: PDF 변환에 실패했습니다.')).toBe(true));
    expect(loadAdminHome).toHaveBeenCalledOnce();
    expect(refreshTree).toHaveBeenCalledOnce();
  });

  it('allows replacing a PDF with an office source and waits for conversion', async () => {
    let finish!: () => void;
    vi.mocked(replaceMaterialFile).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<MaterialsTab />);
    const source = new File(['source'], '새안건.hwpx');
    fireEvent.change(screen.getByLabelText('회의안건.pdf 변경'), { target: { files: [source] } });

    expect(replaceMaterialFile).toHaveBeenCalledWith(source, 'file-1');
    expect(screen.getByRole('status').textContent).toContain('PDF 변환');
    finish();
    await waitFor(() => expect(useApp.getState().toasts.some(({ text }) => text.includes('자료를 교체했습니다.'))).toBe(true));
    expect(refreshTree).toHaveBeenCalledWith('refresh');
  });
});
