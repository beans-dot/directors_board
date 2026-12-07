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
import { ATTACHMENT_DEPARTMENTS, attachmentDepartment } from '../../domain/attachmentDepartments';
import { dateKeyToFolderDate, formatMeetingLabel, parseDateInput } from '../../domain/folderDate';
import { materialOrderAtInsertion } from '../../domain/materialOrder';
import { messageOf, refreshTree } from '../../services/runtime';
import { useAdmin } from '../../state/admin';
import { useApp } from '../../state/app';
import { useTree } from '../../state/tree';
import { Button } from '../common/Button';

const BUCKETS = ['본문', '별첨', '규정'] as const;
const MATERIAL_ACCEPT = '.pdf,.xls,.xlsx';
type OrderTarget = { meetingId: string; bucket: string; index: number };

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

function filesInBucket(meeting: MeetingRecord, bucket: string, department: string) {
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
  const [pickedDepartment, setPickedDepartment] = useState('');
  const [uploadBucket, setUploadBucket] = useState<string | null>(null);
  const [dragBucket, setDragBucket] = useState('');
  const [draggingId, setDraggingId] = useState('');
  const orderDrag = useRef<{ id: string; meetingId: string; bucket: string } | null>(null);
  const [orderTarget, setOrderTarget] = useState<OrderTarget | null>(null);
  const orderTargetRef = useRef<OrderTarget | null>(null);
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
  const departmentCounts = new Map<string, number>();
  for (const file of attachmentFiles) {
    const department = attachmentDepartment(file);
    departmentCounts.set(department, (departmentCounts.get(department) ?? 0) + 1);
  }
  const department =
    pickedDepartment || ATTACHMENT_DEPARTMENTS.find((name) => departmentCounts.has(name)) || ATTACHMENT_DEPARTMENTS[0];
  const locked = uploadBucket !== null || fileBusy || creating || deleting;
  const confirming = confirmDate !== '' && confirmDate === selected?.dateKey;
  const scheduledHere = settings.meetingDate === selected?.dateKey;

  const showOrderTarget = (target: OrderTarget | null) => {
    orderTargetRef.current = target;
    setOrderTarget((current) =>
      current?.meetingId === target?.meetingId && current?.bucket === target?.bucket && current?.index === target?.index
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

  const previewOrder = (meeting: MeetingRecord, bucket: string, index: number) => {
    const from = orderDrag.current;
    if (locked || !from || from.meetingId !== meeting.id || from.bucket !== bucket) {
      showOrderTarget(null);
      return;
    }
    const ids = filesInBucket(meeting, bucket, department).map((file) => file.id);
    const next = materialOrderAtInsertion(ids, from.id, index);
    showOrderTarget(
      next.some((id, position) => id !== ids[position]) ? { meetingId: meeting.id, bucket, index } : null,
    );
  };

  const rowInsertion = (event: DragEvent<HTMLLIElement>, index: number) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return index + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0);
  };

  const insertMarker = (meetingId: string, bucket: string, index: number) =>
    orderTarget?.meetingId === meetingId && orderTarget.bucket === bucket && orderTarget.index === index ? (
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
      setPickedDepartment('');
      setPicked(dateKey);
      useApp.getState().toast(`${folderName} 폴더는 이미 있습니다.`);
      return;
    }
    setCreating(true);
    void createMaterialFolder(dateKey, '10:00', '보직회의', { folderOnly: true })
      .then(async (created) => {
        await reloadAdmin();
        setPickedDepartment('');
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
        setPickedDepartment('');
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

  const uploadFiles = (files: File[], bucket: string) => {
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
      const destination = bucket === '별첨' ? `별첨 ${department} 폴더` : bucket;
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

  const reorderFiles = (meeting: MeetingRecord, bucket: string, fromId: string, insertionIndex: number) => {
    if (locked || !fromId) return;
    const ids = filesInBucket(meeting, bucket, department).map((item) => item.id);
    const next = materialOrderAtInsertion(ids, fromId, insertionIndex);
    if (next.every((id, index) => id === ids[index])) return;
    setFileBusy(true);
    const saveOrder = bucket === '별첨' ? reorderMaterialFiles(next, department) : reorderMaterialFiles(next);
    void saveOrder
      .then(() => reloadAdmin())
      .then(() => refreshTree('refresh'))
      .catch((error: unknown) => useApp.getState().toast(messageOf(error)))
      .finally(() => setFileBusy(false));
  };

  const moveAttachment = (file: MeetingFileRecord, destination: string) => {
    if (locked || !destination || destination === department) return;
    setFileBusy(true);
    void moveMaterialToDepartment(file.id, destination)
      .then(() => reloadAdmin())
      .then(() => {
        setPickedDepartment(destination);
        return refreshTree('refresh');
      })
      .then(() => useApp.getState().toast(`${file.name} 자료를 ${destination} 폴더로 옮겼습니다.`))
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
                  setPickedDepartment('');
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
                  setPickedDepartment('');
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
              const groups = dayMeetings
                .filter((meeting) => bucket !== '별첨' || meeting.id === targetId)
                .map((meeting) => ({ meeting, files: filesInBucket(meeting, bucket, department) }))
                .filter((group) => group.files.length > 0);
              const count = bucket === '별첨' ? attachmentFiles.length : groups.reduce((sum, group) => sum + group.files.length, 0);
              return (
                <section
                  className={`material-bucket${dragBucket === bucket ? ' drop-on' : ''}`}
                  key={bucket}
                  aria-label={bucket}
                  onDragEnter={(event) => {
                    if (locked || !isFileDrag(event.dataTransfer)) return;
                    event.preventDefault();
                    if (orderDrag.current) clearDrag();
                    dragDepth.current[bucket] = (dragDepth.current[bucket] || 0) + 1;
                    setDragBucket(bucket);
                  }}
                  onDragOver={(event) => {
                    if (orderDrag.current && !isFileDrag(event.dataTransfer)) {
                      event.preventDefault();
                      const from = orderDrag.current;
                      const meeting = dayMeetings.find((item) => item.id === from.meetingId);
                      if (!locked && from.bucket === bucket && meeting) {
                        event.dataTransfer.dropEffect = 'move';
                        previewOrder(meeting, bucket, filesInBucket(meeting, bucket, department).length);
                      } else {
                        event.dataTransfer.dropEffect = 'none';
                        showOrderTarget(null);
                      }
                      return;
                    }
                    if (!isFileDrag(event.dataTransfer)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = locked ? 'none' : 'copy';
                    if (!locked) setDragBucket(bucket);
                  }}
                  onDragLeave={(event) => {
                    const related = event.relatedTarget;
                    const staysInside = related instanceof Node && event.currentTarget.contains(related);
                    if (orderDrag.current) {
                      if (!staysInside) showOrderTarget(null);
                      return;
                    }
                    dragDepth.current[bucket] = Math.max(0, (dragDepth.current[bucket] || 0) - 1);
                    if (!staysInside && dragDepth.current[bucket] === 0)
                      setDragBucket((current) => (current === bucket ? '' : current));
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const from = orderDrag.current;
                    const target = orderTargetRef.current;
                    const files = [...event.dataTransfer.files];
                    clearDrag();
                    if (from && !files.length) {
                      const meeting = dayMeetings.find((item) => item.id === from.meetingId);
                      if (
                        meeting &&
                        target?.meetingId === from.meetingId &&
                        from.bucket === bucket &&
                        target.bucket === bucket
                      ) {
                        reorderFiles(meeting, bucket, from.id, target.index);
                      }
                      return;
                    }
                    uploadFiles(files, bucket);
                  }}
                >
                  <header>
                    <strong>{bucket}</strong>
                    <span>{count}개</span>
                  </header>
                  {bucket === '별첨' && (
                    <label className="field material-department">
                      별첨 폴더
                      <select
                        value={department}
                        disabled={locked}
                        onChange={(event) => {
                          clearDrag();
                          setPickedDepartment(event.target.value);
                        }}
                      >
                        {ATTACHMENT_DEPARTMENTS.map((name) => (
                          <option key={name} value={name}>
                            {name} ({departmentCounts.get(name) ?? 0}개)
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className={dragBucket === bucket ? 'material-drop on' : 'material-drop'}>
                    <input
                      aria-label={`${bucket}에 자료 올리기`}
                      type="file"
                      accept={MATERIAL_ACCEPT}
                      multiple
                      disabled={locked}
                      onChange={(event) => {
                        const files = event.target.files ? [...event.target.files] : [];
                        event.target.value = '';
                        uploadFiles(files, bucket);
                      }}
                    />
                    <span>
                      {uploadBucket === bucket ? '파일 처리 중' : '파일 목록 어디에나 놓거나 여기를 눌러 선택'}
                    </span>
                  </label>
                  {groups.length === 0 ? (
                    <p className="help">올린 자료가 없습니다.</p>
                  ) : (
                    groups.map(({ meeting, files }) => (
                      <div key={meeting.id}>
                        {dayMeetings.length > 1 && (
                          <p className="material-meeting">
                            {meeting.time} {meeting.title || '이름 없음'}
                          </p>
                        )}
                        <ul className="material-files">
                          {files.map((file, index) => {
                            const noticed = (settings.changeNotices || []).some((notice) => notice.fileId === file.id);
                            return (
                              <Fragment key={file.id}>
                                {insertMarker(meeting.id, bucket, index)}
                                <li
                                  className={draggingId === file.id ? 'material-file dragging' : 'material-file'}
                                  key={file.id}
                                  draggable={!locked}
                                  onDragStart={(event) => {
                                    if (locked || (event.target as HTMLElement).closest('.material-file-actions')) {
                                      event.preventDefault();
                                      return;
                                    }
                                    orderDrag.current = { id: file.id, meetingId: meeting.id, bucket };
                                    showOrderTarget(null);
                                    setDragBucket('');
                                    setDraggingId(file.id);
                                    event.dataTransfer?.setData('text/plain', file.id);
                                    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
                                  }}
                                  onDragEnd={clearDrag}
                                  onDragOver={(event) => {
                                    if (!orderDrag.current || isFileDrag(event.dataTransfer)) return;
                                    event.preventDefault();
                                    event.stopPropagation();
                                    if (
                                      locked ||
                                      orderDrag.current.meetingId !== meeting.id ||
                                      orderDrag.current.bucket !== bucket
                                    ) {
                                      event.dataTransfer.dropEffect = 'none';
                                      showOrderTarget(null);
                                      return;
                                    }
                                    event.dataTransfer.dropEffect = 'move';
                                    previewOrder(meeting, bucket, rowInsertion(event, index));
                                  }}
                                  onDrop={(event) => {
                                    if (
                                      !orderDrag.current ||
                                      isFileDrag(event.dataTransfer) ||
                                      event.dataTransfer.files?.length
                                    )
                                      return;
                                    event.preventDefault();
                                    event.stopPropagation();
                                    const from = orderDrag.current;
                                    clearDrag();
                                    if (!from || from.meetingId !== meeting.id || from.bucket !== bucket) return;
                                    reorderFiles(meeting, bucket, from.id, rowInsertion(event, index));
                                  }}
                                >
                                  <span className="material-file-name">
                                    {bucket === '별첨' && (
                                      <span className="material-file-number">{file.attachmentNumber ?? index + 1}.</span>
                                    )}
                                    <span className="material-file-title">{file.name}</span>
                                    <small>{formatBytes(file.size)}</small>
                                  </span>
                                  <span className="material-file-actions">
                                    {bucket === '별첨' && (
                                      <select
                                        className="btn btn-line btn-sm"
                                        aria-label={`${file.name} 폴더 이동`}
                                        value=""
                                        disabled={locked}
                                        onChange={(event) => moveAttachment(file, event.target.value)}
                                      >
                                        <option value="" disabled>폴더 이동</option>
                                        {ATTACHMENT_DEPARTMENTS.filter((name) => name !== department).map((name) => (
                                          <option key={name} value={name}>{name}</option>
                                        ))}
                                      </select>
                                    )}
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
                          {insertMarker(meeting.id, bucket, files.length)}
                        </ul>
                      </div>
                    ))
                  )}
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
