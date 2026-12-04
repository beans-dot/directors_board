import { useState } from 'react';
import { downloadOriginalFile } from '../../api/materials';
import type { DriveNode } from '../../api/types';
import { collectMaterials } from '../../domain/paths';
import { isSpreadsheet } from '../../domain/materialFormats';
import { messageOf } from '../../services/runtime';
import { useApp } from '../../state/app';
import { useTree } from '../../state/tree';

const SOURCE_EXTENSIONS = new Set(['xls', 'xlsx', 'hwp', 'hwpx']);

export function OriginalDownloadButton({ file }: { file: DriveNode }) {
  const folders = useTree((state) => state.folders);
  const [busyId, setBusyId] = useState<string | null>(null);
  // A replacement can remove the source even while its PDF is still open.
  const current = folders.flatMap(collectMaterials).find((node) => node.id === file.id) || file;
  const spreadsheet = isSpreadsheet(current);
  const extension = spreadsheet ? current.name.split('.').pop()?.toLowerCase() : current.originalExtension?.toLowerCase();
  const originalName = spreadsheet ? current.name : current.originalName;
  if (!originalName || !extension || !SOURCE_EXTENSIONS.has(extension)) return null;
  const busy = busyId === current.id;

  return (
    <button
      className="btn btn-line btn-sm"
      type="button"
      title={`${originalName} 원본을 내려받습니다. 메모와 필기는 포함되지 않습니다.`}
      disabled={busy}
      onClick={() => {
        setBusyId(current.id);
        void downloadOriginalFile(current.id, originalName)
          .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
          .finally(() => setBusyId((id) => (id === current.id ? null : id)));
      }}
    >
      <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
        <path d="M5 2.5h6l4 4v4M11 2.5v4h4M5 2.5v15h4M13 11v6m-2.5-2.5L13 17l2.5-2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {busy ? '원본 내려받는 중' : `${extension.toUpperCase()} 형태로 다운받기`}
    </button>
  );
}
