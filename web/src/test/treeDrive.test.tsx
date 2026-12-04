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

  it('hides unsupported HWP files even when passed directly to a tree row', () => {
    render(<TreeNode node={{ id: 'hwp', name: '한글.hwpx', kind: 'file', isPdf: false, mimeType: 'application/octet-stream', path: '26.11.02./별첨/한글.hwpx' }} depth={2} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(countActiveByFile).not.toHaveBeenCalled();
  });
});
