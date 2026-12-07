import { useState } from 'react';
import {
  createAttachmentDepartment,
  deleteAttachmentDepartment,
  renameAttachmentDepartment,
} from '../../api/materials';
import type { AttachmentDepartment } from '../../api/types';
import { messageOf, refreshTree } from '../../services/runtime';
import { useAdmin } from '../../state/admin';
import { useApp } from '../../state/app';
import { Button } from '../common/Button';

type Props = {
  departments: AttachmentDepartment[];
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
};

export function AttachmentDepartmentEditor({ departments, disabled, onBusyChange }: Props) {
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editedName, setEditedName] = useState('');
  const [error, setError] = useState('');

  async function save(change: () => Promise<AttachmentDepartment[]>, onSaved?: () => void) {
    if (disabled) return;
    if (useApp.getState().profile?.role !== 'admin') {
      setError('관리자로 다시 전환해 주세요.');
      return;
    }
    setError('');
    onBusyChange(true);
    try {
      const updated = await change();
      const current = useAdmin.getState().settings;
      if (current)
        useAdmin.getState().patch({ settings: { ...current, attachmentDepartments: updated } });
      onSaved?.();
      await refreshTree('refresh');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <details className="department-editor">
      <summary>별첨 부서 관리</summary>
      <p className="help">
        모든 회의에 적용됩니다. 자료가 있는 부서는 파일을 옮긴 뒤 삭제할 수 있습니다.
      </p>
      <form
        className="department-editor-row"
        onSubmit={(event) => {
          event.preventDefault();
          const name = newName.trim();
          if (name)
            void save(
              () => createAttachmentDepartment(name),
              () => setNewName(''),
            );
        }}
      >
        <label className="field">
          새 부서명
          <input
            value={newName}
            disabled={disabled}
            onChange={(event) => setNewName(event.target.value)}
          />
        </label>
        <Button type="submit" variant="primary" disabled={disabled || !newName.trim()}>
          부서 추가
        </Button>
      </form>
      {departments.length > 0 && (
        <ul className="department-editor-list">
          {departments.map(({ id, name }) => (
            <li key={id}>
              {editingId === id ? (
                <form
                  className="department-editor-row"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const next = editedName.trim();
                    if (next && next !== name)
                      void save(
                        () => renameAttachmentDepartment(id, next),
                        () => setEditingId(null),
                      );
                  }}
                >
                  <label className="field">
                    <input
                      aria-label={`${name} 새 이름`}
                      autoFocus
                      value={editedName}
                      disabled={disabled}
                      onChange={(event) => setEditedName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setEditingId(null);
                      }}
                    />
                  </label>
                  <Button
                    type="submit"
                    disabled={disabled || !editedName.trim() || editedName.trim() === name}
                  >
                    저장
                  </Button>
                  <Button type="button" disabled={disabled} onClick={() => setEditingId(null)}>
                    취소
                  </Button>
                </form>
              ) : (
                <div className="department-editor-row">
                  <span>{name}</span>
                  <Button
                    type="button"
                    disabled={disabled}
                    aria-label={`${name} 이름 변경`}
                    onClick={() => {
                      setError('');
                      setEditingId(id);
                      setEditedName(name);
                    }}
                  >
                    이름 변경
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    disabled={disabled}
                    aria-label={`${name} 삭제`}
                    onClick={() => void save(() => deleteAttachmentDepartment(id))}
                  >
                    삭제
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
