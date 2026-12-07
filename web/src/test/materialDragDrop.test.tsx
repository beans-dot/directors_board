import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAttachmentDepartment, deleteAttachmentDepartment, loadAdminHome, moveMaterialToDepartment,
  renameAttachmentDepartment, reorderAttachmentDepartments, reorderMaterialFiles, uploadMaterialFile,
} from '../api/materials';
import type { AdminSettings } from '../api/types';
import { MaterialsTab } from '../components/admin/MaterialsTab';
import { refreshTree } from '../services/runtime';
import { useAdmin } from '../state/admin';
import { useApp } from '../state/app';

vi.mock('../api/materials', async () => ({
  ...(await vi.importActual<typeof import('../api/materials')>('../api/materials')),
  createAttachmentDepartment: vi.fn(),
  deleteAttachmentDepartment: vi.fn(),
  loadAdminHome: vi.fn(),
  moveMaterialToDepartment: vi.fn(),
  renameAttachmentDepartment: vi.fn(),
  reorderAttachmentDepartments: vi.fn(),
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

function departmentGroup(name: string) {
  return within(screen.getByRole('region', { name: '별첨' })).getByRole('group', { name });
}

const offices = [
  { id: 'office-A', name: '국제교류처' },
  { id: 'office-B', name: '국제협력처' },
  { id: 'office-C', name: '대학혁신처' },
];

function renderDepartmentOrder() {
  const meeting = settings.meetings![0];
  const files = ['나.pdf', '가.pdf'].map((name, index) => ({
    id: name, name, category: '별첨', department: offices[0].id, sortOrder: index + 1, size: 100,
  }));
  useAdmin.setState({ settings: { ...settings, meetings: [{ ...meeting, files }], attachmentDepartments: offices } });
  render(<MaterialsTab />);
  const summary = screen.getByText('별첨 부서 관리');
  fireEvent.click(summary);
  return within(summary.closest('details')!);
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
    vi.mocked(createAttachmentDepartment).mockReset();
    vi.mocked(deleteAttachmentDepartment).mockReset();
    vi.mocked(renameAttachmentDepartment).mockReset();
    vi.mocked(reorderAttachmentDepartments).mockReset();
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

  it('shows all departments in order, with only the name visible for empty drop targets', () => {
    render(<MaterialsTab />);
    const bucket = screen.getByRole('region', { name: '별첨' });
    const names = ['기획처', '교무처', '입학홍보처', '산학협력처', '학생취업처', '행정지원처', '기타'];
    expect(within(bucket).getAllByRole('group')).toEqual(names.map(departmentGroup));
    expect(within(bucket).queryByRole('combobox')).toBeNull();
    expect(within(departmentGroup('기타')).getByText('별첨.pdf')).toBeTruthy();
    for (const name of names.slice(0, -1)) {
      const group = departmentGroup(name);
      expect(group.textContent?.trim()).toBe(name);
      expect(within(group).queryByRole('listitem')).toBeNull();
    }
  });

  it('can add and remove an empty department before the first meeting is created', async () => {
    const added = { id: 'custom-office', name: '국제교류처' };
    useAdmin.setState({ settings: { ...settings, meetings: [], attachmentDepartments: [] } });
    vi.mocked(createAttachmentDepartment).mockResolvedValue([added]);
    vi.mocked(deleteAttachmentDepartment).mockResolvedValue([]);
    render(<MaterialsTab />);
    fireEvent.click(screen.getByText('별첨 부서 관리'));
    const input = screen.getByRole('textbox', { name: '새 부서명' });
    fireEvent.change(input, { target: { value: '  국제교류처  ' } });
    fireEvent.click(screen.getByRole('button', { name: '부서 추가' }));
    const remove = await screen.findByRole('button', { name: '국제교류처 삭제' });
    expect(createAttachmentDepartment).toHaveBeenCalledExactlyOnceWith('국제교류처');
    expect((input as HTMLInputElement).value).toBe('');
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByRole('button', { name: '국제교류처 삭제' })).toBeNull());
    expect(deleteAttachmentDepartment).toHaveBeenCalledExactlyOnceWith(added.id);
    expect(useAdmin.getState().settings?.attachmentDepartments).toEqual([]);
    expect(refreshTree).toHaveBeenCalledTimes(2);
  });

  it('saves arrow moves immediately and updates the upload folders while keeping each file number', async () => {
    const [first, second, last] = offices;
    const reordered = [second, first, last];
    const originalIds = offices.map(({ id }) => id);
    const reorderedIds = reordered.map(({ id }) => id);
    vi.mocked(reorderAttachmentDepartments).mockResolvedValueOnce(reordered).mockResolvedValueOnce(offices);
    const editor = renderDepartmentOrder();
    const upload = within(screen.getByRole('region', { name: '별첨' }));
    const list = editor.getByRole('list', { name: '별첨 부서 순서' });
    const rows = offices.map(({ name }) => editor.getByText(name).closest('li')!);
    const move = (name: string) => editor.getByRole<HTMLButtonElement>('button', { name });
    expect(move(first.name + ' 위로 이동').disabled).toBe(true);
    expect(move(last.name + ' 아래로 이동').disabled).toBe(true);
    fireEvent.click(move(first.name + ' 아래로 이동'));
    await settled();
    expect(reorderAttachmentDepartments).toHaveBeenCalledExactlyOnceWith(reorderedIds, originalIds);
    expect(within(list).getAllByRole('listitem')).toEqual([rows[1], rows[0], rows[2]]);
    expect(upload.getAllByRole('group')).toEqual(reordered.map(({ name }) => departmentGroup(name)));
    expect(within(row('나.pdf')).getByText('1.')).toBeTruthy();
    expect(within(row('가.pdf')).getByText('2.')).toBeTruthy();
    fireEvent.click(move(first.name + ' 위로 이동'));
    await settled();
    expect(reorderAttachmentDepartments).toHaveBeenNthCalledWith(2, originalIds, reorderedIds);
    expect(upload.getAllByRole('group')).toEqual(offices.map(({ name }) => departmentGroup(name)));
    expect(refreshTree).toHaveBeenCalledTimes(2);
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(moveMaterialToDepartment).not.toHaveBeenCalled();
  });

  it.each([
    { source: 2, target: 1, y: 103, edge: 'before', order: [0, 2, 1] },
    { source: 0, target: 2, y: 139, edge: 'after', order: [1, 2, 0] },
  ])('previews the $edge edge and saves the matching department order on drop', async ({ source, target, y, edge, order }) => {
    const result = order.map((index) => offices[index]);
    vi.mocked(reorderAttachmentDepartments).mockResolvedValue(result);
    const editor = renderDepartmentOrder();
    const handle = editor.getByTitle(offices[source].name + ' 드래그로 순서 변경');
    const targetRow = editor.getByText(offices[target].name).closest('li')!;
    targetRow.getBoundingClientRect = () => new DOMRect(0, 100, 600, 40);
    const data = transfer();
    fireEvent.dragStart(handle, { dataTransfer: data });
    dragAt('dragOver', targetRow, data, y);
    expect(targetRow.getAttribute('data-drop-position')).toBe(edge);
    expect(reorderAttachmentDepartments).not.toHaveBeenCalled();
    dragAt('drop', targetRow, data, y);
    await settled();
    expect(reorderAttachmentDepartments).toHaveBeenCalledExactlyOnceWith(
      result.map(({ id }) => id), offices.map(({ id }) => id),
    );
    expect(targetRow.hasAttribute('data-drop-position')).toBe(false);
    expect(useAdmin.getState().settings?.attachmentDepartments).toEqual(result);
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it('displays the conflict and uses the latest server order for the next move', async () => {
    const [a, b, c] = offices;
    const concurrent = [c, a, b];
    const result = [a, c, b];
    const editor = renderDepartmentOrder();
    const latest = { ...useAdmin.getState().settings!, attachmentDepartments: concurrent };
    vi.mocked(loadAdminHome).mockResolvedValue({ settings: latest, access: [], devices: [] });
    vi.mocked(reorderAttachmentDepartments)
      .mockRejectedValueOnce(new Error('다른 화면에서 부서 순서를 바꿨습니다.'))
      .mockResolvedValueOnce(result);
    fireEvent.click(editor.getByRole('button', { name: a.name + ' 아래로 이동' }));
    await settled();
    expect(editor.getByRole('alert').textContent).toContain('다른 화면에서 부서 순서를 바꿨습니다.');
    expect(reorderAttachmentDepartments).toHaveBeenCalledTimes(1);
    expect(useAdmin.getState().settings?.attachmentDepartments).toEqual(concurrent);
    fireEvent.click(editor.getByRole('button', { name: a.name + ' 위로 이동' }));
    await settled();
    expect(reorderAttachmentDepartments).toHaveBeenNthCalledWith(2, [a.id, c.id, b.id], [c.id, a.id, b.id]);
    expect(editor.queryByRole('alert')).toBeNull();
  });

  it('uses the saved full names and stable IDs for existing files, uploads and moves after a rename', async () => {
    const source = { id: 'office-4', name: '국제교류처' };
    const renamed = { ...source, name: '국제협력본부' };
    const destination = { id: 'office-7', name: '대외협력단' };
    const meeting = settings.meetings![0];
    const current = {
      ...settings,
      meetings: [{ ...meeting, files: meeting.files.map((file) => ({ ...file, department: source.id })) }],
      attachmentDepartments: [destination, source],
    };
    const updated = { ...current, attachmentDepartments: [destination, renamed] };
    useAdmin.setState({ settings: current });
    vi.mocked(renameAttachmentDepartment).mockResolvedValue(updated.attachmentDepartments);
    vi.mocked(loadAdminHome).mockResolvedValue({ settings: updated, devices: [], access: [] });
    vi.mocked(deleteAttachmentDepartment).mockRejectedValue(new Error('자료가 있어 삭제할 수 없습니다.'));
    render(<MaterialsTab />);
    fireEvent.click(screen.getByText('별첨 부서 관리'));
    fireEvent.click(screen.getByRole('button', { name: '국제교류처 이름 변경' }));
    fireEvent.change(screen.getByRole('textbox', { name: '국제교류처 새 이름' }), { target: { value: renamed.name } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await settled();
    expect(renameAttachmentDepartment).toHaveBeenCalledExactlyOnceWith(source.id, renamed.name);
    const bucket = within(screen.getByRole('region', { name: '별첨' }));
    expect(bucket.getAllByRole('group')).toEqual([departmentGroup(destination.name), departmentGroup(renamed.name)]);
    const fileRow = within(departmentGroup(renamed.name)).getByText('별첨.pdf').closest('li')!;
    fireEvent.click(screen.getByRole('button', { name: '국제협력본부 삭제' }));
    expect((await screen.findByRole('alert')).textContent).toBe('자료가 있어 삭제할 수 없습니다.');
    expect(within(departmentGroup(renamed.name)).getByText('별첨.pdf').closest('li')).toBe(fileRow);
    const added = new File(['pdf'], '보고.pdf');
    fireEvent.change(bucket.getByLabelText('국제협력본부에 별첨 올리기'), { target: { files: [added] } });
    await settled();
    expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(added, meeting.id, '별첨', source.id);
    const data = transfer();
    fireEvent.dragStart(fileRow, { dataTransfer: data });
    dragAt('drop', departmentGroup(destination.name), data, 100);
    await settled();
    expect(moveMaterialToDepartment).toHaveBeenCalledExactlyOnceWith('attachment', destination.id);
  });

  it.each(['picker', 'drop'])('uploads into the visible empty department in selection order via %s', async (method) => {
    render(<MaterialsTab />);
    fireEvent.change(screen.getByLabelText('자료를 넣을 회의'), { target: { value: 'meeting-2' } });
    const students = departmentGroup('학생취업처');
    expect(screen.queryByText('별첨.pdf')).toBeNull();
    const files = [new File(['pdf'], '[교무] 회의록.pdf'), new File(['excel'], '가.xlsx')];
    if (method === 'picker') {
      const input = within(students).getByLabelText('학생취업처에 별첨 올리기');
      const openPicker = vi.fn();
      input.addEventListener('click', openPicker);
      fireEvent.click(within(students).getByText('학생취업처'));
      expect(openPicker).toHaveBeenCalledOnce();
      fireEvent.change(input, { target: { files } });
    } else {
      const data = transfer(files);
      dragAt('dragOver', students, data, 100);
      expect(data.dropEffect).toBe('copy');
      dragAt('drop', students, data, 100);
    }
    await settled();
    expect(vi.mocked(uploadMaterialFile).mock.calls).toEqual([
      [files[0], 'meeting-2', '별첨', '학생'],
      [files[1], 'meeting-2', '별첨', '학생'],
    ]);
  });

  it('uploads an external file dropped on an occupied department file without moving or replacing the existing file', async () => {
    render(<MaterialsTab />);
    const data = transfer([new File(['excel'], '[기획] 새 자료.xlsx')]);
    const target = within(departmentGroup('기타')).getByText('별첨.pdf');
    dragAt('dragOver', target, data, 120);
    expect(data.dropEffect).toBe('copy');
    dragAt('drop', target, data, 120);
    await settled();
    expect(uploadMaterialFile).toHaveBeenCalledExactlyOnceWith(data.files[0], 'meeting-1', '별첨', '기타');
    expect(moveMaterialToDepartment).not.toHaveBeenCalled();
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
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
    const academics = departmentGroup('교무처');
    const students = departmentGroup('학생취업처');
    expect(within(academics).getAllByRole('listitem')).toEqual([row(first.name), row(third.name)]);
    expect(within(students).getAllByRole('listitem')).toEqual([row(otherOffice.name)]);
    expect(within(row(first.name)).getByText('1.')).toBeTruthy();
    expect(within(row(third.name)).getByText('3.')).toBeTruthy();
    expect(within(bucket).queryByText(otherMeeting.name)).toBeNull();
    const data = transfer();
    fireEvent.dragStart(row(first.name), { dataTransfer: data });
    dragAt('dragOver', row(third.name), data, 200);
    expect(within(academics).getByText('여기에 놓기').closest('li')?.getAttribute('data-insert-index')).toBe('2');
    expect(within(students).queryByText('여기에 놓기')).toBeNull();
    dragAt('drop', row(third.name), data, 200);
    await settled();
    expect(reorderMaterialFiles).toHaveBeenCalledExactlyOnceWith(['third', 'first'], '교무');
    expect(within(academics).getAllByRole('listitem')).toEqual([row(third.name), row(first.name)]);
    expect(within(row(third.name)).getByText('1.')).toBeTruthy();
    expect(within(row(first.name)).getByText('3.')).toBeTruthy();
    expect(within(row(otherOffice.name)).getByText('1.')).toBeTruthy();
    expect(moveMaterialToDepartment).not.toHaveBeenCalled();
  });

  it('moves an attachment dropped on another department file to the end of that department', async () => {
    const [first, ...rest] = settings.meetings!;
    const existing = { id: 'guide', name: '입학 안내.pdf', category: '별첨', department: '입학', sortOrder: 1, attachmentNumber: 1, size: 100 };
    const initial = { ...settings, meetings: [{ ...first, files: [...first.files, existing] }, ...rest] };
    useAdmin.setState({ settings: initial });
    const movedSettings = { ...initial, meetings: initial.meetings.map((meeting) => ({
      ...meeting,
      files: meeting.files.map((file) => file.id === 'attachment' ? { ...file, department: '입학', attachmentNumber: 2 } : file),
    })) };
    vi.mocked(loadAdminHome).mockResolvedValue({ settings: movedSettings, devices: [], access: [] });
    render(<MaterialsTab />);
    const data = transfer();
    const target = row(existing.name);
    target.getBoundingClientRect = () => new DOMRect(0, 100, 600, 40);
    fireEvent.dragStart(row('별첨.pdf'), { dataTransfer: data });
    dragAt('dragOver', target, data, 101);
    expect(data.dropEffect).toBe('move');
    expect(departmentGroup('입학홍보처').classList.contains('drop-on')).toBe(true);
    expect(departmentGroup('기타').classList.contains('drop-on')).toBe(false);
    expect(screen.queryByText('여기에 놓기')).toBeNull();
    dragAt('drop', target, data, 101);
    await settled();
    expect(moveMaterialToDepartment).toHaveBeenCalledExactlyOnceWith('attachment', '입학');
    expect(refreshTree).toHaveBeenCalledExactlyOnceWith('refresh');
    expect(within(departmentGroup('입학홍보처')).getAllByRole('listitem')).toEqual([row(existing.name), row('별첨.pdf')]);
    expect(within(row('별첨.pdf')).getByText('2.')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: '별첨' })).queryByRole('group', { name: '기타' })).toBeNull();
    expect(departmentGroup('입학홍보처').classList.contains('drop-on')).toBe(false);
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
  });

  it('keeps the source file and reports the error when moving to another department fails', async () => {
    vi.mocked(moveMaterialToDepartment).mockRejectedValue(new Error('같은 이름의 자료가 있습니다.'));
    render(<MaterialsTab />);
    const data = transfer();
    const destination = departmentGroup('입학홍보처');
    fireEvent.dragStart(row('별첨.pdf'), { dataTransfer: data });
    dragAt('dragOver', destination, data, 70);
    dragAt('drop', destination, data, 70);
    await settled();
    expect(moveMaterialToDepartment).toHaveBeenCalledExactlyOnceWith('attachment', '입학');
    expect(within(departmentGroup('기타')).getByText('별첨.pdf')).toBeTruthy();
    expect(within(destination).queryByRole('listitem')).toBeNull();
    expect(destination.classList.contains('drop-on')).toBe(false);
    expect(useApp.getState().toasts.some(({ text }) => text === '같은 이름의 자료가 있습니다.')).toBe(true);
    expect(loadAdminHome).not.toHaveBeenCalled();
  });

  it('clears the department highlight on cancellation without moving a file, and ignores drops outside a department', () => {
    render(<MaterialsTab />);
    const source = row('별첨.pdf');
    const destination = departmentGroup('행정지원처');
    const internal = transfer();
    fireEvent.dragStart(source, { dataTransfer: internal });
    dragAt('dragOver', destination, internal, 100);
    expect(destination.classList.contains('drop-on')).toBe(true);
    fireEvent.dragEnd(source, { dataTransfer: internal });
    expect(destination.classList.contains('drop-on')).toBe(false);
    const bucket = screen.getByRole('region', { name: '별첨' });
    dragAt('drop', bucket, transfer([new File(['pdf'], '목적지 없음.pdf')]), 90);
    expect(moveMaterialToDepartment).not.toHaveBeenCalled();
    expect(uploadMaterialFile).not.toHaveBeenCalled();
    expect(reorderMaterialFiles).not.toHaveBeenCalled();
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
    expect(moveMaterialToDepartment).not.toHaveBeenCalled();
  });
});
