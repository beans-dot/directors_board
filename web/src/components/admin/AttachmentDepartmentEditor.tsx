import { useState, type DragEvent } from 'react';
import {
  createAttachmentDepartment,
  deleteAttachmentDepartment,
  loadAdminHome,
  renameAttachmentDepartment,
  reorderAttachmentDepartments,
} from '../../api/materials';
import type { AttachmentDepartment } from '../../api/types';
import { materialOrderAtInsertion } from '../../domain/materialOrder';
import { messageOf, refreshTree } from '../../services/runtime';
import { useAdmin } from '../../state/admin';
import { useApp } from '../../state/app';
import { Button } from '../common/Button';

type Props = {
  departments: AttachmentDepartment[];
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
};

function applyDepartments(departments: AttachmentDepartment[]) {
  const current = useAdmin.getState().settings;
  if (current)
    useAdmin.getState().patch({ settings: { ...current, attachmentDepartments: departments } });
}

export function AttachmentDepartmentEditor({ departments, disabled, onBusyChange }: Props) {
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editedName, setEditedName] = useState('');
  const [error, setError] = useState('');
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; side: 'before' | 'after' } | null>(
    null,
  );
  const orderDisabled = disabled || editingId !== null || departments.length < 2;
  const ids = departments.map(({ id }) => id);

  async function save(change: () => Promise<AttachmentDepartment[]>, onSaved?: () => void) {
    if (disabled) return;
    if (useApp.getState().profile?.role !== 'admin') {
      setError('관리자로 다시 전환해 주세요.');
      return;
    }
    setError('');
    onBusyChange(true);
    try {
      applyDepartments(await change());
      onSaved?.();
      await refreshTree('refresh');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      onBusyChange(false);
    }
  }

  function move(id: string, insertion: number) {
    if (orderDisabled) return;
    const next = materialOrderAtInsertion(ids, id, insertion);
    if (next.every((value, index) => value === ids[index])) return;
    void save(async () => {
      try {
        return await reorderAttachmentDepartments(next, ids);
      } catch (cause) {
        // Another administrator may have changed the catalog while this list was open.
        const latest = await loadAdminHome().catch(() => null);
        if (latest?.settings.attachmentDepartments)
          applyDepartments(latest.settings.attachmentDepartments);
        throw cause;
      }
    });
  }

  function dropPosition(event: DragEvent<HTMLLIElement>, index: number) {
    if (orderDisabled || !draggingId) return null;
    const { top, height } = event.currentTarget.getBoundingClientRect();
    const side = event.clientY < top + height / 2 ? 'before' : 'after';
    const insertion = side === 'before' ? index : index + 1;
    const from = ids.indexOf(draggingId);
    if (from < 0 || insertion === from || insertion === from + 1) return null;
    return { insertion, side } as const;
  }

  function endDrag() {
    setDraggingId(null);
    setDropTarget(null);
  }

  return (
    <details className="department-editor">
      <summary>별첨 부서 관리</summary>
      <p className="help">
        부서명을 끌거나 화살표를 누르면 모든 회의에 순서가 바로 적용됩니다. 자료가 있는 부서는
        파일을 옮긴 뒤 삭제할 수 있습니다.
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
        <ul className="department-editor-list" aria-label="별첨 부서 순서">
          {departments.map(({ id, name }, index) => (
            <li
              key={id}
              className={draggingId === id ? 'dragging' : undefined}
              data-drop-position={dropTarget?.id === id ? dropTarget.side : undefined}
              onDragOver={(event) => {
                if (!draggingId) return;
                event.preventDefault();
                const target = dropPosition(event, index);
                event.dataTransfer.dropEffect = target ? 'move' : 'none';
                setDropTarget(target ? { id, side: target.side } : null);
              }}
              onDragLeave={(event) => {
                if (
                  event.relatedTarget instanceof Node &&
                  event.currentTarget.contains(event.relatedTarget)
                )
                  return;
                setDropTarget((current) => (current?.id === id ? null : current));
              }}
              onDrop={(event) => {
                if (!draggingId) return;
                event.preventDefault();
                const target = dropPosition(event, index);
                endDrag();
                if (target) move(draggingId, target.insertion);
              }}
            >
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
                <div className="department-editor-row department-sort-row">
                  <span
                    className="department-drag-handle"
                    title={`${name} 드래그로 순서 변경`}
                    draggable={!orderDisabled}
                    onDragStart={(event) => {
                      if (orderDisabled) {
                        event.preventDefault();
                        return;
                      }
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', id);
                      setDraggingId(id);
                    }}
                    onDragEnd={endDrag}
                  >
                    <span aria-hidden="true">⋮⋮</span>
                    {name}
                  </span>
                  <div className="department-row-actions">
                    <Button
                      type="button"
                      className="department-step"
                      disabled={orderDisabled || index === 0}
                      aria-label={`${name} 위로 이동`}
                      title="위로 이동"
                      onClick={() => move(id, index - 1)}
                    >
                      ↑
                    </Button>
                    <Button
                      type="button"
                      className="department-step"
                      disabled={orderDisabled || index === ids.length - 1}
                      aria-label={`${name} 아래로 이동`}
                      title="아래로 이동"
                      onClick={() => move(id, index + 2)}
                    >
                      ↓
                    </Button>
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
