import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DateFolder, DriveNode } from '../api/types';
import { TreeNode } from '../components/tree/TreeNode';
import { useTree } from '../state/tree';
import { openMaterial } from '../services/runtime';
import { countActiveByFile } from '../db/annotations';

vi.mock('../services/runtime', () => ({ openMaterial: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../db/annotations', () => ({ countActiveByFile: vi.fn().mockResolvedValue(0) }));

const child: DriveNode = {
  id: 'sub-folder',
  name: '별첨',
  kind: 'folder',
  mimeType: 'application/vnd.google-apps.folder',
  isPdf: false,
  path: '26.11.02./별첨',
  children: [],
};

const dateFolder: DateFolder = {
  id: 'folder abc',
  name: '26.11.02.',
  kind: 'folder',
  mimeType: 'application/vnd.google-apps.folder',
  isPdf: false,
  path: '26.11.02.',
  folderDate: '26.11.02.',
  dateKey: '2026-11-02',
  children: [child],
};

describe('date folder drive shortcut', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTree.setState({ newFileIds: [], newFolderIds: [], replacedIds: [], seenFileIds: [], seenFolderIds: [] });
  });
  it('does not link a date folder to Google Drive', () => {
    useTree.setState({ expanded: { 'folder abc': true } });
    render(<TreeNode node={dateFolder} depth={0} />);
    expect(screen.queryByRole('link', { name: /구글 드라이브에서 열기/ })).toBeNull();
    expect(screen.getByRole('button', { name: /26\.11\.02\./ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('opens an Excel file with its extension visible and excludes PDF drag and memo behavior', () => {
    const node: DriveNode = { id: 'excel', name: '회의예산.XLSX', kind: 'file', isPdf: false, mimeType: 'application/octet-stream', path: '26.11.02./별첨/회의예산.XLSX' };
    render(<TreeNode node={node} depth={2} />);
    const button = screen.getByRole('button', { name: '회의예산.XLSX' });
    expect(button.draggable).toBe(false);
    expect(button.classList.contains('dim')).toBe(false);
    expect(countActiveByFile).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(openMaterial).toHaveBeenCalledWith(node);
  });

  it('expands a department to open a numbered attachment with its original filename', () => {
    const file: DriveNode = { id: 'budget', name: '예산.xlsx', attachmentNumber: 1, kind: 'file', isPdf: false, mimeType: 'application/octet-stream', path: '26.11.02./별첨/기획/예산.xlsx' };
    const department = { ...child, id: 'planning', name: '기획', path: '26.11.02./별첨/기획', children: [file] };
    useTree.setState({ expanded: {} });
    render(<TreeNode node={{ ...child, children: [department] }} depth={1} />);
    fireEvent.click(screen.getByRole('button', { name: '별첨' }));
    expect(screen.queryByRole('button', { name: '1. 예산.xlsx' })).toBeNull();
    const planning = screen.getByRole('button', { name: '기획처' });
    expect(planning.textContent).toBe('기획');
    expect(planning.classList.contains('tree-department')).toBe(true);
    expect(screen.getByRole('button', { name: '별첨' }).classList.contains('tree-department')).toBe(false);
    fireEvent.click(planning);
    fireEvent.click(screen.getByRole('button', { name: '1. 예산.xlsx' }));
    expect(openMaterial).toHaveBeenCalledWith(file);
  });

  it('shows two characters while keeping custom departments with the same prefix independently accessible', () => {
    const offices = ['국제교육센터', '국제교류처', '총'].map((name, index) => ({
      ...child, name, departmentId: `d${index}`, id: `office-${index}`, path: `${child.path}/d${index}`,
    }));
    useTree.setState({ expanded: { [child.id]: true } });
    render(<TreeNode node={{ ...child, children: offices }} depth={1} />);
    for (const office of offices) {
      const button = screen.getByRole('button', { name: office.name });
      expect(button.textContent).toBe(office.name.slice(0, 2));
      expect(button.title).toBe(office.name);
    }
    fireEvent.click(screen.getByRole('button', { name: '국제교류처' }));
    expect(screen.getByRole('button', { name: '국제교류처' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: '국제교육센터' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('hides unsupported HWP files even when passed directly to a tree row', () => {
    render(<TreeNode node={{ id: 'hwp', name: '한글.hwpx', kind: 'file', isPdf: false, mimeType: 'application/octet-stream', path: '26.11.02./별첨/한글.hwpx' }} depth={2} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(countActiveByFile).not.toHaveBeenCalled();
  });
});
