import { Fragment, useRef, useState, type DragEvent } from 'react';
import {
  createMaterialFolder,
  deleteMaterialFile,
  deleteMaterialFolder,
  loadAdminHome,
  moveMaterialToDepartment,
  reorderMaterialFiles,
  replaceMaterialFile,
  setMaterialChangeNotice,
  uploadMaterialFile,
} from '../../api/materials';
import type { AdminSettings, MeetingFileRecord, MeetingRecord } from '../../api/types';
import { attachmentDepartment, meetingAttachmentDepartments } from '../../domain/attachmentDepartments';
import { dateKeyToFolderDate, formatMeetingLabel, parseDateInput } from '../../domain/folderDate';
import { materialOrderAtInsertion } from '../../domain/materialOrder';
import { messageOf, refreshTree } from '../../services/runtime';
import { useAdmin } from '../../state/admin';
import { useApp } from '../../state/app';
import { useTree } from '../../state/tree';
import { Button } from '../common/Button';
import { AttachmentDepartmentEditor } from './AttachmentDepartmentEditor';

const BUCKETS = ['본문', '별첨', '규정'] as const;
const MATERIAL_ACCEPT = '.pdf,.xls,.xlsx';
type OrderTarget = { meetingId: string; zone: string; index: number };
type FileDrag = { file: MeetingFileRecord; meetingId: string; department?: string };

function isFileDrag(transfer: DataTransfer) {
  return (
    Array.from(transfer.types || []).includes('Files') ||
    Array.from(transfer.items || []).some((item) => item.kind === 'file')
  );
}

function validateMaterial(file: File) {
  if (/\.(hwp|hwpx)$/i.test(file.name))
    throw new Error('한글 파일(HWP, HWPX)은 올릴 수 없습니다. PDF나 엑셀 파일을 선택해 주세요.');
  if (!/\.(pdf|xls|xlsx)$/i.test(file.name)) throw new Error('PDF, XLS, XLSX 파일만 올릴 수 있습니다.');
  if (file.size > 30 * 1024 * 1024) throw new Error('자료는 30MB 이하만 올릴 수 있습니다.');
}

function formatBytes(size: number) {
  if (!Number.isFinite(size) || size < 1024) return `${Math.max(0, Math.round(size || 0))}B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

function filesInBucket(meeting: MeetingRecord, bucket: string, department?: string) {
  return meeting.files
    .filter((file) => file.category === bucket && (bucket !== '별첨' || attachmentDepartment(file) === department))
    .sort((a, b) =>
      (a.attachmentNumber ?? a.sortOrder) - (b.attachmentNumber ?? b.sortOrder) ||
      a.name.localeCompare(b.name, 'ko'),
    );
}

function folderChoices(settings: AdminSettings) {
  const map = new Map<string, { folderDate: string; dateKey: string; folderId: string }>();
  for (const folder of settings.dateFolders || []) {
    if (!dateKeyToFolderDate(folder.dateKey)) continue;
    map.set(folder.dateKey, folder);
  }
  for (const meeting of settings.meetings || []) {
    if (map.has(meeting.dateKey) || !dateKeyToFolderDate(meeting.dateKey)) continue;
    map.set(meeting.dateKey, {
      folderDate: meeting.folderDate,
      dateKey: meeting.dateKey,
      folderId: meeting.id,
    });
  }
  return [...map.values()].sort((a, b) => b.dateKey.localeCompare(a.dateKey));
}

export function MaterialsTab() {
  const settings = useAdmin((state) => state.settings);
  const [picked, setPicked] = useState('');
  const [uploadBucket, setUploadBucket] = useState<string | null>(null);
  const [dragBucket, setDragBucket] = useState('');
  const [draggingId, setDraggingId] = useState('');
  const orderDrag = useRef<FileDrag | null>(null);
  const [orderTarget, setOrderTarget] = useState<OrderTarget | null>(null);
  const dragDepth = useRef<Record<string, number>>({});
  const [targetMeetingId, setTargetMeetingId] = useState('');
  const [fileBusy, setFileBusy] = useState(false);
  const [processingStatus, setProcessingStatus] = useState('');
  const [dateText, setDateText] = useState('');
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDate, setConfirmDate] = useState('');

  if (!settings) return <p className="help">설정을 불러오는 중</p>;

  const folders = folderChoices(settings);
  const selected =
    folders.find((folder) => folder.dateKey === picked) ||
    folders.find((folder) => folder.dateKey === settings.meetingDate) ||
    folders[0];
  const dayMeetings = (settings.meetings || []).filter((meeting) => meeting.dateKey === selected?.dateKey);
  const targetId =
    dayMeetings.find((meeting) => meeting.id === targetMeetingId)?.id ||
    dayMeetings.find((meeting) => settings.meetingDate === selected?.dateKey && meeting.time === settings.meetingTime)
      ?.id ||
    dayMeetings[0]?.id ||
    selected?.folderId ||
    '';
  const attachmentMeeting = dayMeetings.find((meeting) => meeting.id === targetId);
  const attachmentFiles = attachmentMeeting?.files.filter((file) => file.category === '별첨') ?? [];
  const departments = meetingAttachmentDepartments(settings);
  const departmentName = (id: string) => departments.find((department) => department.id === id)?.name ?? id;
  const locked = uploadBucket !== null || fileBusy || creating || deleting;
  const confirming = confirmDate !== '' && confirmDate === selected?.dateKey;
  const scheduledHere = settings.meetingDate === selected?.dateKey;

  const showOrderTarget = (target: OrderTarget | null) => {
    setOrderTarget((current) =>
      current?.meetingId === target?.meetingId && current?.zone === target?.zone && current?.index === target?.index
        ? current
        : target,
    );
  };

  const clearDrag = () => {
    orderDrag.current = null;
    setDraggingId('');
    showOrderTarget(null);
    dragDepth.current = {};
    setDragBucket('');
  };

  const insertMarker = (meetingId: string, zone: string, index: number) =>
    orderTarget?.meetingId === meetingId && orderTarget.zone === zone && orderTarget.index === index ? (
      <li className="material-insert-marker" role="status" data-insert-index={index}>
        <span>여기에 놓기</span>
      </li>
    ) : null;

  const createFolder = () => {
    const profile = useApp.getState().profile;
    const dateKey = parseDateInput(dateText);
    if (profile?.role !== 'admin' || creating) return;
    if (!dateKey) {
      useApp.getState().toast('날짜를 2026-11-12 또는 26.11.12. 형식으로 입력해 주세요.');
      return;
    }
    const folderName = dateKeyToFolderDate(dateKey);
    if (folders.some((folder) => folder.dateKey === dateKey)) {
      setPicked(dateKey);
      useApp.getState().toast(`${folderName} 폴더는 이미 있습니다.`);
      return;
    }
    setCreating(true);
    void createMaterialFolder(dateKey, '10:00', '보직회의', { folderOnly: true })
      .then(async (created) => {
        await reloadAdmin();
        setPicked(created.dateKey || dateKey);
        setDateText('');
        useApp
          .getState()
          .toast(
            created.existed
              ? `${created.folderDate} 폴더는 이미 있습니다.`
              : `${created.folderDate} 폴더를 만들었습니다. 본문, 별첨, 규정이 함께 있습니다.`,
          );
      })
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setCreating(false));
  };

  const removeFolder = () => {
    const profile = useApp.getState().profile;
    if (!selected || locked) return;
    if (profile?.role !== 'admin') {
      useApp.getState().toast('관리자로 다시 전환해 주세요.');
      return;
    }
    if (!confirming) {
      setConfirmDate(selected.dateKey);
      return;
    }
    const dateKey = selected.dateKey;
    const folderDate = selected.folderDate;
    setDeleting(true);
    void deleteMaterialFolder(dateKey)
      .then(async (result) => {
        await reloadAdmin();
        setPicked('');
        setTargetMeetingId('');
        setConfirmDate('');
        const config = useApp.getState().config;
        if (result.clearedSchedule && config) {
          useApp.getState().patch({ config: { ...config, meetingDate: '', meetingTime: '' } });
        }
        useApp
          .getState()
          .toast(
            result.clearedSchedule
              ? `${result.folderDate || folderDate} 폴더를 삭제하고, 그 날짜로 잡혀 있던 회의 일시도 해제했습니다. 개인 메모는 계정에 남아 있습니다.`
              : `${result.folderDate || folderDate} 폴더를 삭제했습니다. 개인 메모는 계정에 남아 있습니다.`,
          );
        void refreshTree('refresh').catch(() => undefined);
      })
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setDeleting(false));
  };
  const dateLabel = selected ? formatMeetingLabel(selected.dateKey).replace(/^회의 /, '') : '';

  const reloadAdmin = async () => {
    const home = await loadAdminHome();
    useAdmin.getState().patch({ settings: home.settings, devices: home.devices, access: home.access });
  };

  const uploadFiles = (files: File[], bucket: string, department?: string) => {
    const profile = useApp.getState().profile;
    if (!files.length || locked) return;
    if (profile?.role !== 'admin') {
      useApp.getState().toast('관리자로 다시 전환해 주세요.');
      return;
    }
    if (!targetId) {
      useApp.getState().toast('자료 폴더를 먼저 만들어 주세요.');
      return;
    }
    setUploadBucket(bucket);
    void (async () => {
      let completed = 0;
      let failure: Error | undefined;
      for (const file of files) {
        setProcessingStatus(`${file.name} — 파일 올리는 중 (${completed + 1}/${files.length})`);
        try {
          validateMaterial(file);
          if (bucket === '별첨') await uploadMaterialFile(file, targetId, bucket, department);
          else await uploadMaterialFile(file, targetId, bucket);
          completed += 1;
        } catch (error) {
          const saved = completed ? `${completed}개 자료는 올렸습니다. ` : '';
          failure = new Error(`${saved}${file.name}: ${messageOf(error)}`);
          break;
        }
      }
      if (completed > 0) {
        try {
          await reloadAdmin();
          await refreshTree('refresh');
        } catch (error) {
          if (!failure) throw error;
        }
      }
      if (failure) throw failure;
      const destination = department ? `별첨 ${departmentName(department)} 폴더` : bucket;
      useApp.getState().toast(`${completed}개 자료를 ${destination}에 올렸습니다.`);
    })()
      .catch((error: unknown) => {
        useApp.getState().toast(error instanceof Error ? error.message : '올리지 못했습니다.');
      })
      .finally(() => {
        setUploadBucket(null);
        setProcessingStatus('');
      });
  };

  const reorderFiles = (next: string[], department?: string) => {
    setFileBusy(true);
    const saveOrder = department ? reorderMaterialFiles(next, department) : reorderMaterialFiles(next);
    void saveOrder
      .then(() => reloadAdmin())
      .then(() => refreshTree('refresh'))
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setFileBusy(false));
  };

  const moveAttachment = (file: MeetingFileRecord, destination: string) => {
    setFileBusy(true);
    void moveMaterialToDepartment(file.id, destination)
      .then(() => reloadAdmin())
      .then(() => refreshTree('refresh'))
      .then(() => useApp.getState().toast(`${file.name} 자료를 ${departmentName(destination)} 폴더로 옮겼습니다.`))
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setFileBusy(false));
  };

  const toggleNotice = (file: MeetingFileRecord, enabled: boolean) => {
    if (locked) return;
    setFileBusy(true);
    void setMaterialChangeNotice(file.id, enabled)
      .then((changeNotices) => {
        const current = useAdmin.getState().settings;
        if (current) useAdmin.getState().patch({ settings: { ...current, changeNotices } });
        useTree.getState().patch({ changeNotices });
        const config = useApp.getState().config;
        if (config) useApp.getState().patch({ config: { ...config, changeNotices } });
        useApp.getState().toast(enabled ? '변경 알림을 켰습니다.' : '변경 알림을 껐습니다.');
      })
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setFileBusy(false));
  };

  const replaceFile = (file: MeetingFileRecord, next: File | undefined) => {
    if (!next || locked) return;
    try {
      validateMaterial(next);
    } catch (error) {
      useApp.getState().toast(messageOf(error));
      return;
    }
    setFileBusy(true);
    setProcessingStatus(`${next.name} — 파일 올리는 중`);
    void replaceMaterialFile(next, file.id)
      .then(() => reloadAdmin())
      .then(() => refreshTree('refresh'))
      .then(() => useApp.getState().toast('자료를 교체했습니다. 개인 메모는 같은 자료에 남습니다.'))
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => {
        setFileBusy(false);
        setProcessingStatus('');
      });
  };

  const removeFile = (file: MeetingFileRecord) => {
    if (locked) return;
    setFileBusy(true);
    void deleteMaterialFile(file.id)
      .then(() => reloadAdmin())
      .then(() => refreshTree('refresh'))
      .then(() => useApp.getState().toast('자료를 삭제했습니다. 개인 메모는 계정에 남아 있습니다.'))
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setFileBusy(false));
  };

  const dropAt = (event: DragEvent, bucket: string, department?: string) => {
    const from = orderDrag.current;
    if (!from || locked || from.file.category !== bucket) return null;
    const target = event.target instanceof Element ? event.target : null;
    const meetingId = target?.closest<HTMLElement>('[data-files-meeting]')?.dataset.filesMeeting;
    if ((meetingId && meetingId !== from.meetingId) || (department && targetId !== from.meetingId)) return null;
    if (department && department !== from.department) return { kind: 'move' as const, file: from.file, department };

    const meeting = dayMeetings.find((item) => item.id === from.meetingId);
    if (!meeting) return null;
    const ids = filesInBucket(meeting, bucket, department).map((file) => file.id);
    const row = target?.closest<HTMLElement>('[data-file-index]');
    let index = ids.length;
    if (row) {
      const rect = row.getBoundingClientRect();
      index = Number(row.dataset.fileIndex) + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0);
    }
    const next = materialOrderAtInsertion(ids, from.file.id, index);
    if (next.every((id, position) => id === ids[position])) return null;
    return { kind: 'order' as const, next, marker: { meetingId: meeting.id, zone: department ?? bucket, index } };
  };

  const dropEvents = (bucket: string, department?: string) => {
    const zone = department ?? bucket;
    return {
      onDragEnter(event: DragEvent) {
        if (!isFileDrag(event.dataTransfer) || locked) return;
        event.preventDefault();
        if (orderDrag.current) clearDrag();
        dragDepth.current[zone] = (dragDepth.current[zone] || 0) + 1;
        setDragBucket(zone);
      },
      onDragOver(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        if (isFileDrag(event.dataTransfer)) {
          if (orderDrag.current) clearDrag();
          event.dataTransfer.dropEffect = locked ? 'none' : 'copy';
          setDragBucket(locked ? '' : zone);
          return;
        }
        const target = dropAt(event, bucket, department);
        event.dataTransfer.dropEffect = target ? 'move' : 'none';
        setDragBucket(target?.kind === 'move' ? zone : '');
        showOrderTarget(target?.kind === 'order' ? target.marker : null);
      },
      onDragLeave(event: DragEvent) {
        const within = event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget);
        dragDepth.current[zone] = Math.max(0, (dragDepth.current[zone] || 0) - 1);
        if (!within && dragDepth.current[zone] === 0) {
          setDragBucket((active) => active === zone ? '' : active);
          setOrderTarget((active) => active?.zone === zone ? null : active);
        }
      },
      onDrop(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        const files = Array.from(event.dataTransfer.files || []);
        const target = files.length ? null : dropAt(event, bucket, department);
        clearDrag();
        if (files.length) uploadFiles(files, bucket, department);
        else if (target?.kind === 'move') moveAttachment(target.file, target.department);
        else if (target?.kind === 'order') reorderFiles(target.next, department);
      },
    };
  };

  const uploadPicker = (bucket: string, department?: string) => {
    const label = department ? departmentName(department) : bucket;
    return (
      <label
        className={department ? 'material-department-picker' : `material-drop${dragBucket === bucket ? ' on' : ''}`}
        title={department ? `${label}에 별첨 올리기` : undefined}
      >
        <input
          aria-label={department ? `${label}에 별첨 올리기` : `${bucket}에 자료 올리기`}
          type="file"
          accept={MATERIAL_ACCEPT}
          multiple
          disabled={locked}
          onChange={(event) => {
            const files = Array.from(event.target.files || []);
            event.target.value = '';
            uploadFiles(files, bucket, department);
          }}
        />
        <span>{department ? label : uploadBucket === bucket ? '파일 처리 중' : '파일 목록 어디에나 놓거나 여기를 눌러 선택'}</span>
      </label>
    );
  };

  const fileList = (meeting: MeetingRecord, files: MeetingFileRecord[], bucket: string, department?: string) => (
    <ul className="material-files" data-files-meeting={meeting.id}>
      {files.map((file, index) => {
        const noticed = (settings.changeNotices || []).some((notice) => notice.fileId === file.id);
        return (
          <Fragment key={file.id}>
            {insertMarker(meeting.id, department ?? bucket, index)}
            <li
              className={draggingId === file.id ? 'material-file dragging' : 'material-file'}
              data-file-index={index}
              draggable={!locked}
              onDragStart={(event) => {
                if (locked || (event.target as HTMLElement).closest('.material-file-actions')) {
                  event.preventDefault();
                  return;
                }
                orderDrag.current = { file, meetingId: meeting.id, department };
                showOrderTarget(null);
                setDragBucket('');
                setDraggingId(file.id);
                event.dataTransfer.setData('text/plain', file.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragEnd={clearDrag}
            >
              <span className="material-file-name">
                {department && <span className="material-file-number">{file.attachmentNumber ?? index + 1}.</span>}
                <span className="material-file-title">{file.name}</span>
                <small>{formatBytes(file.size)}</small>
              </span>
              <span className="material-file-actions">
                <button
                  className={`btn btn-sm material-notice${noticed ? ' on' : ''}`}
                  type="button"
                  aria-label={`${file.name} 변경 알림`}
                  aria-pressed={noticed}
                  disabled={locked}
                  onClick={() => toggleNotice(file, !noticed)}
                >
                  {noticed ? '변경 알림 켜짐' : '변경 알림'}
                </button>
                <label className="btn btn-line btn-sm">
                  변경
                  <input
                    aria-label={`${file.name} 변경`}
                    type="file"
                    accept={MATERIAL_ACCEPT}
                    hidden
                    disabled={locked}
                    onChange={(event) => {
                      const next = event.target.files?.[0];
                      event.target.value = '';
                      replaceFile(file, next);
                    }}
                  />
                </label>
                <button
                  className="btn btn-line btn-sm"
                  type="button"
                  aria-label={`${file.name} 삭제`}
                  disabled={locked}
                  onClick={() => removeFile(file)}
                >
                  삭제
                </button>
              </span>
            </li>
          </Fragment>
        );
      })}
      {insertMarker(meeting.id, department ?? bucket, files.length)}
    </ul>
  );

  return (
    <div className="materials-panel">
      <form
        className="materials-create"
        onSubmit={(event) => {
          event.preventDefault();
          createFolder();
        }}
      >
        <label className="field">
          새 자료 폴더
          <input
            value={dateText}
            placeholder="2026-11-12"
            aria-label="새 자료 폴더 날짜"
            disabled={locked}
            onChange={(event) => setDateText(event.target.value)}
          />
        </label>
        <Button variant="primary" type="submit" disabled={locked}>
          {creating ? '만드는 중' : '폴더 만들기'}
        </Button>
      </form>
      <p className="help">
        2026-11-12, 2026.11.12, 26.11.12.처럼 입력하면 26.11.12. 폴더와 본문, 별첨, 규정이 만들어집니다.
      </p>
      <AttachmentDepartmentEditor departments={departments} disabled={locked} onBusyChange={setFileBusy} />
      {!selected ? (
        <p className="help">만든 폴더가 없으면 위에서 날짜를 입력해 폴더를 만듭니다.</p>
      ) : (
        <>
          <div className="materials-folder-row">
            <label className="field materials-folder">
              자료 폴더
              <select
                value={selected.dateKey}
                disabled={locked}
                onChange={(event) => {
                  setPicked(event.target.value);
                  clearDrag();
                  setTargetMeetingId('');
                  setConfirmDate('');
                }}
              >
                {folders.map((folder) => (
                  <option key={folder.dateKey} value={folder.dateKey}>
                    {folder.folderDate}
                  </option>
                ))}
              </select>
            </label>
            {confirming ? (
              <div className="materials-delete">
                <p className="help">
                  {selected.folderDate} 폴더와 그 안의 자료를 지웁니다. 개인 메모는 계정에 남습니다.
                  {scheduledHere ? ' 이 날짜로 잡혀 있는 회의 일시도 해제됩니다.' : ''}
                </p>
                <Button variant="danger" type="button" disabled={locked} onClick={removeFolder}>
                  {deleting ? '삭제 중' : '삭제 확인'}
                </Button>
                <Button variant="line" type="button" disabled={locked} onClick={() => setConfirmDate('')}>
                  취소
                </Button>
              </div>
            ) : (
              <Button variant="danger" type="button" disabled={locked} onClick={removeFolder}>
                이 폴더 삭제
              </Button>
            )}
          </div>
          {dateLabel && <p>{dateLabel}</p>}
          {dayMeetings.length > 1 && (
            <label className="field materials-folder">
              자료를 넣을 회의
              <select
                value={targetId}
                onChange={(event) => {
                  clearDrag();
                  setTargetMeetingId(event.target.value);
                }}
                disabled={locked}
              >
                {dayMeetings.map((meeting) => (
                  <option key={meeting.id} value={meeting.id}>
                    {meeting.time} {meeting.title || '이름 없음'}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="material-buckets">
            {BUCKETS.map((bucket) => {
              if (bucket === '별첨') return (
                <section
                  className="material-bucket"
                  key={bucket}
                  aria-label={bucket}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'none';
                    setDragBucket('');
                    showOrderTarget(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    clearDrag();
                    if (!locked && event.dataTransfer.files?.length)
                      useApp.getState().toast('자료를 넣을 부서명이나 그 아래 파일 목록에 놓아 주세요.');
                  }}
                >
                  <header><strong>{bucket}</strong><span>{attachmentFiles.length}개</span></header>
                  {departments.length === 0 && <p className="help">별첨 부서 관리에서 부서를 추가해 주세요.</p>}
                  {departments.map(({ id: department, name }) => {
                    const files = attachmentMeeting ? filesInBucket(attachmentMeeting, bucket, department) : [];
                    return (
                      <div
                        key={department}
                        className={`material-department${dragBucket === department ? ' drop-on' : ''}`}
                        role="group"
                        aria-label={name}
                        {...dropEvents(bucket, department)}
                      >
                        {uploadPicker(bucket, department)}
                        {attachmentMeeting && files.length > 0 && fileList(attachmentMeeting, files, bucket, department)}
                      </div>
                    );
                  })}
                </section>
              );
              const groups = dayMeetings.map((meeting) => ({ meeting, files: filesInBucket(meeting, bucket) }))
                .filter(({ files }) => files.length > 0);
              const count = groups.reduce((sum, { files }) => sum + files.length, 0);
              return (
                <section
                  className={`material-bucket${dragBucket === bucket ? ' drop-on' : ''}`}
                  key={bucket}
                  aria-label={bucket}
                  {...dropEvents(bucket)}
                >
                  <header><strong>{bucket}</strong><span>{count}개</span></header>
                  {uploadPicker(bucket)}
                  {groups.length === 0 && <p className="help">올린 자료가 없습니다.</p>}
                  {groups.map(({ meeting, files }) => (
                    <div key={meeting.id} data-files-meeting={meeting.id}>
                      {dayMeetings.length > 1 && (
                        <p className="material-meeting">{meeting.time} {meeting.title || '이름 없음'}</p>
                      )}
                      {fileList(meeting, files, bucket)}
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
          {processingStatus && (
            <p className="help" role="status">
              {processingStatus}
            </p>
          )}
          <p className="help">
            PDF, XLS, XLSX 파일을 최대 30MB까지 올릴 수 있습니다. 엑셀은 읽기 전용 표로 보고 원본을 내려받을 수
            있습니다. 메모와 필기는 PDF에서 사용할 수 있습니다. 같은 이름의 자료는 교체로 바꿉니다. 자료를 지워도 개인
            메모는 계정에 남습니다.
          </p>
        </>
      )}
    </div>
  );
}
