import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAdminHome, moveMaterialToDepartment, reorderMaterialFiles, uploadMaterialFile } from '../api/materials';
import type { AdminSettings } from '../api/types';
import { MaterialsTab } from '../components/admin/MaterialsTab';
import { refreshTree } from '../services/runtime';
import { useAdmin } from '../state/admin';
import { useApp } from '../state/app';

vi.mock('../api/materials', async () => ({
  ...(await vi.importActual<typeof import('../api/materials')>('../api/materials')),
  loadAdminHome: vi.fn(),
  moveMaterialToDepartment: vi.fn(),
  reorderMaterialFiles: vi.fn(),
  uploadMaterialFile: vi.fn(),
}));
vi.mock('../services/runtime', () => ({
  messageOf: (error: unknown) => error instanceof Error ? error.message : '실패했습니다.',
  refreshTree: vi.fn(),
}));

const settings: AdminSettings = {
  rootFolderSet: true, rootFolderName: '자료', senderEmail: '', aliases: [], mailFromName: '', mailFromAlias: '',
  meetingDate: '2026-12-07', meetingTime: '10:00',
  meetings: [
    {
      id: 'meeting-1', dateKey: '2026-12-07', folderDate: '26.12.07.', time: '10:00', title: '첫 회의',
      files: [
        ...['f1', 'f2', 'f3', 'f4'].map((id, index) => ({ id, name: `${id}.pdf`, category: '본문', sortOrder: index + 1, size: 100 })),
        { id: 'attachment', name: '별첨.pdf', category: '별첨', sortOrder: 1, size: 100 },
      ],
    },
    {
      id: 'meeting-2', dateKey: '2026-12-07', folderDate: '26.12.07.', time: '14:00', title: '둘째 회의',
      files: [{ id: 'other', name: '다른회의.pdf', category: '본문', sortOrder: 1, size: 100 }],
    },
  ],
};

function transfer(files: File[] = []) {
  return {
    types: files.length ? ['Files'] : ['text/plain'],
    files,
    dropEffect: 'none',
    effectAllowed: 'all',
    setData: vi.fn(),
    getData: vi.fn(),
  };
}

function dragAt(kind: 'dragOver' | 'drop', target: Element, dataTransfer: ReturnType<typeof transfer>, clientY: number) {
  const event = createEvent[kind](target, { dataTransfer });
  // jsdom has no DragEvent constructor, so explicitly supply its pointer coordinate.
  Object.defineProperty(event, 'clientY', { value: clientY });
  fireEvent(target, event);
  return event;
}

function row(name: string): HTMLLIElement {
  return screen.getByText(name).closest('li')!;
}

function setRowBounds() {
  ['f1', 'f2', 'f3', 'f4'].forEach((id, index) => {
    row(`${id}.pdf`).getBoundingClientRect = () => new DOMRect(0, 100 + index * 40, 600, 40);
  });
}

async function settled() {
  await waitFor(() => expect((screen.getByLabelText('본문에 자료 올리기') as HTMLInputElement).disabled).toBe(false));
}

describe('material bucket drag and drop', () => {
  beforeEach(() => {
    vi.mocked(uploadMaterialFile).mockReset().mockResolvedValue();
    vi.mocked(moveMaterialToDepartment).mockReset().mockResolvedValue();
    vi.mocked(reorderMaterialFiles).mockReset().mockResolvedValue();
    vi.mocked(loadAdminHome).mockReset().mockResolvedValue({ settings, devices: [], access: [] });
    vi.mocked(refreshTree).mockReset().mockResolvedValue(true);
    useAdmin.setState({ settings });
    useApp.setState({ profile: { deviceId: 'admin', name: '관리자', position: '관리자', role: 'admin', createdAt: '' }, toasts: [] });
  });

  afterEach(() => {
    cleanup();
    useAdmin.setState(useAdmin.getInitialState());
    vi.restoreAllMocks();
  });

  it.each(['section', 'header', 'row', 'action'])('uploads an external file dropped on the bucket %s exactly once', async (targetKind) => {
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '본문' });
    const targets: Record<string, Element> = {
      section: bucket,
      header: bucket.querySelector('header strong')!,
      row: row('f2.pdf'),
      action: within(bucket).getByRole('button', { name: 'f2.pdf 삭제' }),
    };
    const file = new File(['excel'], '추가안건.xlsx');
    const data = transfer([file]);
    dragAt('dragOver', targets[targetKind], data, 150);
    expect(bucket.classList.contains('drop-on')).toBe(true);
    expect(data.dropEffect).toBe('copy');
    dragAt('drop', targets[targetKind], data, 150);
    await waitFor(() => expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(file, 'meeting-1', '본문'));
    await settled();
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(bucket.classList.contains('drop-on')).toBe(false);
    expect(refreshTree).toHaveBeenCalledExactlyOnceWith('refresh');
  });

  it('accepts files anywhere in an empty bucket and uses that bucket as the upload category', async () => {
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '규정' });
    const file = new File(['pdf'], '학칙.pdf');
    dragAt('drop', within(bucket).getByText('올린 자료가 없습니다.'), transfer([file]), 100);
    await waitFor(() => expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(file, 'meeting-1', '규정'));
    await settled();
  });

  it.each(['picker', 'drop'])('uploads into the chosen empty department in selection order via %s', async (method) => {
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '별첨' });
    const selector = within(bucket).getByRole('combobox', { name: '별첨 폴더' });
    expect(within(selector).getByRole('option', { name: '기타 (1개)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('자료를 넣을 회의'), { target: { value: 'meeting-2' } });
    fireEvent.change(selector, { target: { value: '학생' } });
    expect(within(bucket).queryByText('별첨.pdf')).toBeNull();
    const files = [new File(['pdf'], '[교무] 회의록.pdf'), new File(['excel'], '가.xlsx')];
    if (method === 'picker') {
      fireEvent.change(within(bucket).getByLabelText('별첨에 자료 올리기'), { target: { files } });
    } else {
      dragAt('drop', within(bucket).getByText('올린 자료가 없습니다.'), transfer(files), 100);
    }
    await settled();
    expect(vi.mocked(uploadMaterialFile).mock.calls).toEqual([
      [files[0], 'meeting-2', '별첨', '학생'],
      [files[1], 'meeting-2', '별첨', '학생'],
    ]);
  });

  it('reorders only the selected meeting and department and displays the updated folder numbers', async () => {
    const [morning, afternoon] = settings.meetings!;
    const first = { id: 'first', name: '후순위 이름.pdf', category: '별첨', department: '교무', size: 10, sortOrder: 1, attachmentNumber: 1 };
    const third = { ...first, id: 'third', name: '[학생] 세부안.pdf', sortOrder: 3, attachmentNumber: 3 };
    const otherOffice = { ...first, id: 'other-office', name: '학생안.pdf', department: '학생' };
    const otherMeeting = { ...first, id: 'second', name: '오후안.pdf', sortOrder: 2, attachmentNumber: 2 };
    const current = { ...settings, meetings: [
      { ...morning, files: [third, otherOffice, first] }, { ...afternoon, files: [otherMeeting] },
    ] };
    useAdmin.setState({ settings: current });
    const reordered = { ...current, meetings: [
      { ...morning, files: [{ ...first, attachmentNumber: 3 }, otherOffice, { ...third, attachmentNumber: 1 }] },
      current.meetings[1],
    ] };
    vi.mocked(loadAdminHome).mockResolvedValue({ settings: reordered, devices: [], access: [] });
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '별첨' });
    const selector = within(bucket).getByRole('combobox', { name: '별첨 폴더' });
    expect(within(selector).getByRole('option', { name: '교무 (2개)' })).toBeTruthy();
    expect(within(row(first.name)).getByText('1.')).toBeTruthy();
    expect(within(row(third.name)).getByText('3.')).toBeTruthy();
    expect(within(bucket).queryByText(otherMeeting.name)).toBeNull();
    expect(within(bucket).queryByText(otherOffice.name)).toBeNull();
    const data = transfer();
    fireEvent.dragStart(row(first.name), { dataTransfer: data });
    dragAt('dragOver', row(third.name), data, 200);
    expect(within(bucket).getByText('여기에 놓기').closest('li')?.getAttribute('data-insert-index')).toBe('2');
    dragAt('drop', row(third.name), data, 200);
    await settled();
    expect(reorderMaterialFiles).toHaveBeenCalledExactlyOnceWith(['third', 'first'], '교무');
    expect(within(bucket).getAllByRole('listitem')).toEqual([row(third.name), row(first.name)]);
    expect(within(row(third.name)).getByText('1.')).toBeTruthy();
    expect(within(row(first.name)).getByText('3.')).toBeTruthy();
    fireEvent.change(selector, { target: { value: '학생' } });
    expect(within(row(otherOffice.name)).getByText('1.')).toBeTruthy();
    expect(within(bucket).queryByText(third.name)).toBeNull();
  });

  it('moves an existing unclassified file and opens its destination folder with the saved number', async () => {
    const movedSettings = { ...settings, meetings: settings.meetings!.map((meeting) => ({
      ...meeting,
      files: meeting.files.map((file) => file.id === 'attachment' ? { ...file, department: '입학', attachmentNumber: 2 } : file),
    })) };
    vi.mocked(loadAdminHome).mockResolvedValue({ settings: movedSettings, devices: [], access: [] });
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '별첨' });
    const selector = within(bucket).getByRole('combobox', { name: '별첨 폴더' }) as HTMLSelectElement;
    expect(selector.value).toBe('기타');
    const move = within(bucket).getByRole('combobox', { name: '별첨.pdf 폴더 이동' });
    expect(within(move).queryByRole('option', { name: '기타' })).toBeNull();
    fireEvent.change(move, { target: { value: '입학' } });
    await settled();
    expect(moveMaterialToDepartment).toHaveBeenCalledExactlyOnceWith('attachment', '입학');
    expect(refreshTree).toHaveBeenCalledExactlyOnceWith('refresh');
    expect(selector.value).toBe('입학');
    expect(within(row('별첨.pdf')).getByText('2.')).toBeTruthy();
    expect(within(selector).getByRole('option', { name: '기타 (0개)' })).toBeTruthy();
  });

  it('keeps the current folder and shows the error when a move fails', async () => {
    vi.mocked(moveMaterialToDepartment).mockRejectedValue(new Error('같은 이름의 자료가 있습니다.'));
    render(<MaterialsTab />);
    const move = screen.getByRole('combobox', { name: '별첨.pdf 폴더 이동' });
    fireEvent.change(move, { target: { value: '입학' } });
    await settled();
    expect((screen.getByRole('combobox', { name: '별첨 폴더' }) as HTMLSelectElement).value).toBe('기타');
    expect(row('별첨.pdf')).toBeTruthy();
    expect(useApp.getState().toasts.some(({ text }) => text === '같은 이름의 자료가 있습니다.')).toBe(true);
    expect(loadAdminHome).not.toHaveBeenCalled();
  });

  it('prevents a second file drop while the first upload is still running', async () => {
    let finish!: () => void;
    vi.mocked(uploadMaterialFile).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '본문' });
    const first = new File(['pdf'], '먼저.pdf');
    dragAt('drop', bucket, transfer([first]), 100);
    const second = transfer([new File(['pdf'], '나중.pdf')]);
    const over = dragAt('dragOver', row('f2.pdf'), second, 150);
    expect(over.defaultPrevented).toBe(true);
    expect(second.dropEffect).toBe('none');
    const drop = dragAt('drop', row('f2.pdf'), second, 150);
    expect(drop.defaultPrevented).toBe(true);
    expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(first, 'meeting-1', '본문');
    expect(screen.queryByText('여기에 놓기')).toBeNull();
    await act(async () => finish());
    await settled();
  });

  it('uploads to the selected meeting even when the external file is dropped on another meeting row', async () => {
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('자료를 넣을 회의'), { target: { value: 'meeting-2' } });
    const file = new File(['pdf'], '새회의자료.pdf');
    dragAt('drop', row('f1.pdf'), transfer([file]), 110);
    await waitFor(() => expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(file, 'meeting-2', '본문'));
    await settled();
  });

  it('keeps the upload highlight while moving between children and clears it on a real exit', () => {
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '본문' });
    const data = transfer([new File(['pdf'], '안건.pdf')]);
    const title = row('f1.pdf').querySelector('.material-file-title')!;
    const action = within(bucket).getByRole('button', { name: 'f1.pdf 삭제' });
    dragAt('dragOver', title, data, 110);
    const childLeave = createEvent.dragLeave(title, { dataTransfer: data });
    Object.defineProperty(childLeave, 'relatedTarget', { value: action });
    fireEvent(title, childLeave);
    expect(bucket.classList.contains('drop-on')).toBe(true);
    const bucketLeave = createEvent.dragLeave(bucket, { dataTransfer: data });
    Object.defineProperty(bucketLeave, 'relatedTarget', { value: document.body });
    fireEvent(bucket, bucketLeave);
    expect(bucket.classList.contains('drop-on')).toBe(false);
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it.each([
    { from: 'f1', to: 'f3', y: 210, index: 3, expected: ['f2', 'f3', 'f1', 'f4'] },
    { from: 'f4', to: 'f2', y: 145, index: 1, expected: ['f1', 'f4', 'f2', 'f3'] },
    { from: 'f1', to: 'f4', y: 250, index: 4, expected: ['f2', 'f3', 'f4', 'f1'] },
    { from: 'f4', to: 'f1', y: 105, index: 0, expected: ['f4', 'f1', 'f2', 'f3'] },
  ])('shows insertion boundary $index and saves the matching order', async ({ from, to, y, index, expected }) => {
    render(<MaterialsTab />);
    setRowBounds();
    const data = transfer();
    fireEvent.dragStart(row(`${from}.pdf`), { dataTransfer: data });
    dragAt('dragOver', row(`${to}.pdf`), data, y);
    const marker = screen.getByText('여기에 놓기').closest('li')!;
    expect(marker.classList.contains('material-insert-marker')).toBe(true);
    expect(marker.getAttribute('role')).toBe('status');
    expect(marker.getAttribute('data-insert-index')).toBe(String(index));
    expect(marker.parentElement?.classList.contains('material-files')).toBe(true);
    const list = marker.parentElement!;
    const before = Array.from(list.children).slice(0, index);
    expect(before.every((element) => element.classList.contains('material-file'))).toBe(true);
    expect(list.children[index]).toBe(marker);
    dragAt('drop', row(`${to}.pdf`), data, y);
    await waitFor(() => expect(reorderMaterialFiles).toHaveBeenCalledExactlyOnceWith(expected));
    await settled();
    expect(screen.queryByText('여기에 놓기')).toBeNull();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it('removes the preview without saving when the order would stay the same', () => {
    render(<MaterialsTab />);
    setRowBounds();
    const data = transfer();
    fireEvent.dragStart(row('f1.pdf'), { dataTransfer: data });
    dragAt('dragOver', row('f2.pdf'), data, 145);
    dragAt('drop', row('f2.pdf'), data, 145);
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(screen.queryByText('여기에 놓기')).toBeNull();
  });

  it('appends to the same meeting when an internal file is dropped on bucket background', async () => {
    render(<MaterialsTab />);
    const data = transfer();
    const bucket = screen.getByRole('region', { name: '본문' });
    fireEvent.dragStart(row('f1.pdf'), { dataTransfer: data });
    dragAt('dragOver', bucket, data, 500);
    expect(screen.getByText('여기에 놓기').closest('li')?.getAttribute('data-insert-index')).toBe('4');
    dragAt('drop', bucket, data, 500);
    await waitFor(() => expect(reorderMaterialFiles).toHaveBeenCalledExactlyOnceWith(['f2', 'f3', 'f4', 'f1']));
    await settled();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it('treats a real file drop as an upload even when a prior internal drag was not ended', async () => {
    render(<MaterialsTab />);
    setRowBounds();
    const internal = transfer();
    fireEvent.dragStart(row('f1.pdf'), { dataTransfer: internal });
    dragAt('dragOver', row('f3.pdf'), internal, 210);
    const file = new File(['pdf'], '추가자료.pdf');
    const external = transfer([file]);
    dragAt('dragOver', row('f2.pdf'), external, 150);
    dragAt('drop', row('f2.pdf'), external, 150);
    await waitFor(() => expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(file, 'meeting-1', '본문'));
    await settled();
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(screen.queryByText('여기에 놓기')).toBeNull();
  });

  it('removes the insertion preview when dragging is cancelled', () => {
    render(<MaterialsTab />);
    setRowBounds();
    const data = transfer();
    const source = row('f1.pdf');
    fireEvent.dragStart(source, { dataTransfer: data });
    dragAt('dragOver', row('f3.pdf'), data, 210);
    expect(screen.getByText('여기에 놓기')).toBeTruthy();
    fireEvent.dragEnd(source, { dataTransfer: data });
    expect(screen.queryByText('여기에 놓기')).toBeNull();
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it.each(['folder', 'meeting'])('clears the insertion preview and source when the selected %s changes', (selection) => {
    useAdmin.setState({ settings: {
      ...settings,
      meetings: [
        ...settings.meetings!,
        { id: 'next-day', dateKey: '2026-12-08', folderDate: '26.12.08.', time: '10:00', title: '다음날', files: [] },
      ],
    } });
    render(<MaterialsTab />);
    setRowBounds();
    const data = transfer();
    fireEvent.dragStart(row('f1.pdf'), { dataTransfer: data });
    dragAt('dragOver', row('f3.pdf'), data, 210);
    expect(screen.getByText('여기에 놓기')).toBeTruthy();
    if (selection === 'folder') {
      fireEvent.change(screen.getByRole('combobox', { name: '자료 폴더' }), { target: { value: '2026-12-08' } });
      expect(screen.queryByText('여기에 놓기')).toBeNull();
      fireEvent.change(screen.getByRole('combobox', { name: '자료 폴더' }), { target: { value: '2026-12-07' } });
    } else {
      fireEvent.change(screen.getByLabelText('자료를 넣을 회의'), { target: { value: 'meeting-2' } });
    }
    expect(row('f1.pdf').classList.contains('dragging')).toBe(false);
    dragAt('dragOver', row('f3.pdf'), data, 210);
    expect(screen.queryByText('여기에 놓기')).toBeNull();
    dragAt('drop', row('f3.pdf'), data, 210);
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it.each(['별첨.pdf', '다른회의.pdf'])('rejects an internal move to another bucket or meeting (%s)', (targetName) => {
    render(<MaterialsTab />);
    const data = transfer();
    fireEvent.dragStart(row('f1.pdf'), { dataTransfer: data });
    dragAt('dragOver', row(targetName), data, 200);
    expect(screen.queryByText('여기에 놓기')).toBeNull();
    dragAt('drop', row(targetName), data, 200);
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });
});
