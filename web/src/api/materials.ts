import type {
  Annotation,
  AttachmentDepartment,
  ChangeNotice,
  DateFolder,
  FilePayload,
  MeetingFolderRef,
  Officer,
  PublicConfig,
} from './types';
import { bytesToBase64 } from '../services/bytes';

const BASE = '/materials-api';

interface ApiOk<T> {
  ok: true;
  data: T;
}

interface ApiFail {
  ok: false;
  error?: { code?: string; message?: string };
  data?: { server?: Annotation };
}

export class MemoConflictError extends Error {
  server: Annotation;

  constructor(server: Annotation) {
    super('다른 화면에서 이 메모를 먼저 저장했습니다.');
    this.name = 'MemoConflictError';
    this.server = server;
  }
}

async function readJson<T>(response: Response): Promise<T> {
  let json: ApiOk<T> | ApiFail;
  try {
    json = (await response.json()) as ApiOk<T> | ApiFail;
  } catch {
    throw new Error('서버 응답이 올바르지 않습니다.');
  }
  if (!json.ok) {
    if (response.status === 409 && json.data?.server) throw new MemoConflictError(json.data.server);
    throw new Error(json.error?.message || '서버가 요청을 거절했습니다.');
  }
  return json.data;
}

function requestHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set('X-Depthm-Request', '1');
  return headers;
}

export async function loadMaterialTree(): Promise<{ fetchedAt: string; folders: DateFolder[] }> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/tree`, { credentials: 'include' });
  } catch {
    throw new Error('서버와 연결하지 못했습니다. 회의자료를 표시하지 않습니다.');
  }
  if (!response.ok && response.status !== 200) {
    const message = await response
      .json()
      .then((json: ApiFail) => json.error?.message)
      .catch(() => '');
    throw new Error(message || '서버와 연결하지 못했습니다. 회의자료를 표시하지 않습니다.');
  }
  return readJson(response);
}

export async function bootFromServer(): Promise<{
  config: PublicConfig;
  tree: { fetchedAt: string; folders: DateFolder[]; treeRefreshAt?: string };
}> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/boot`, { credentials: 'include' });
  } catch {
    throw new Error('서버와 연결하지 못했습니다. 회의자료를 표시하지 않습니다.');
  }
  if (!response.ok) {
    const message = await response
      .json()
      .then((json: ApiFail) => json.error?.message)
      .catch(() => '');
    throw new Error(message || '서버와 연결하지 못했습니다. 회의자료를 표시하지 않습니다.');
  }
  return readJson(response);
}

export async function fetchRoster(): Promise<Officer[]> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/roster`, { credentials: 'include' });
  } catch {
    throw new Error('서버와 연결하지 못했습니다. 보직 목록을 표시하지 않습니다.');
  }
  if (!response.ok) throw new Error('보직 목록을 불러오지 못했습니다.');
  const data = await readJson<{ officers: Officer[] }>(response);
  return data.officers;
}

export interface SessionUser {
  userId: string;
  name: string;
  position: string;
  role: 'user' | 'admin';
}

export async function fetchSession(): Promise<SessionUser | null> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/session`, { credentials: 'include' });
  } catch {
    throw new Error('서버와 연결하지 못했습니다. 회의자료를 표시하지 않습니다.');
  }
  if (response.status === 401) return null;
  if (!response.ok) throw new Error('서버와 연결하지 못했습니다. 회의자료를 표시하지 않습니다.');
  return readJson(response);
}

export async function loginOfficer(officerId: string): Promise<SessionUser> {
  const response = await fetch(`${BASE}/login`, {
    method: 'POST',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ officerId }),
  });
  return readJson(response);
}

export async function loginAdminAccount(): Promise<SessionUser> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/admin/login`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders({ 'Content-Type': 'application/json' }),
    });
  } catch {
    throw new Error('서버와 연결하지 못했습니다.');
  }
  return readJson(response);
}

export async function logoutSession(): Promise<void> {
  try {
    await fetch(`${BASE}/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders(),
    });
  } catch {
    /* 이 기기의 화면은 닫는다. */
  }
}

export async function listMaterialFolders(): Promise<MeetingFolderRef[] | null> {
  try {
    const tree = await loadMaterialTree();
    return tree.folders.map((folder) => ({
      folderDate: folder.folderDate,
      dateKey: folder.dateKey,
      folderId: folder.id,
      url: '',
    }));
  } catch {
    return null;
  }
}

export async function createMaterialFolder(
  dateKey: string,
  time = '09:00',
  title = '보직회의',
  options?: { folderOnly?: boolean },
): Promise<MeetingFolderRef & { existed?: boolean }> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/admin/meetings`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ dateKey, time, title, folderOnly: options?.folderOnly === true }),
    });
  } catch {
    throw new Error('자료 서버에 연결하지 못했습니다.');
  }
  return readJson(response);
}

export async function saveMaterialMeeting(payload: {
  meetingDate?: string;
  meetingTime?: string;
  meetingAuto?: boolean;
  meetingAutoWeekday?: number;
  meetingAutoTime?: string;
  clearMeeting?: boolean;
}): Promise<{
  meetingDate: string;
  meetingTime: string;
  meetingAuto: boolean;
  meetingAutoWeekday?: number;
  meetingAutoTime?: string;
}> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/admin/schedule`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error('자료 서버에 연결하지 못했습니다.');
  }
  return readJson(response);
}

export async function uploadMaterialFile(
  file: File,
  meetingId: string,
  category: string,
  department?: string,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/admin/meetings/${encodeURIComponent(meetingId)}/files`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders({
        'Content-Type': file.type || (/\.pdf$/i.test(file.name) ? 'application/pdf' : 'application/octet-stream'),
        'X-Category': encodeURIComponent(category),
        ...(category === '별첨' && department ? { 'X-Department': encodeURIComponent(department) } : {}),
        'X-File-Name': encodeURIComponent(file.name),
      }),
      body: file,
    });
  } catch {
    throw new Error('자료 서버에 연결하지 못했습니다.');
  }
  await readJson(response);
}

export async function replaceMaterialFile(file: File, fileId: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/admin/files/${encodeURIComponent(fileId)}/replace`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders({
        'Content-Type': file.type || (/\.pdf$/i.test(file.name) ? 'application/pdf' : 'application/octet-stream'),
        'X-File-Name': encodeURIComponent(file.name),
      }),
      body: file,
    });
  } catch {
    throw new Error('자료 서버에 연결하지 못했습니다.');
  }
  await readJson(response);
}

export const uploadMaterialPdf = uploadMaterialFile;
export const replaceMaterialPdf = replaceMaterialFile;

export async function deleteMaterialFolder(dateKey: string): Promise<{
  folderDate: string;
  dateKey: string;
  clearedSchedule: boolean;
  memosKept: boolean;
}> {
  const response = await fetch(`${BASE}/admin/folders/delete`, {
    method: 'POST',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ dateKey }),
  });
  return readJson(response);
}

export async function deleteMaterialFile(fileId: string): Promise<void> {
  const response = await fetch(`${BASE}/admin/files/${encodeURIComponent(fileId)}/delete`, {
    method: 'POST',
    credentials: 'include',
    headers: requestHeaders(),
  });
  await readJson(response);
}

export async function reorderMaterialFiles(fileIds: string[], department?: string): Promise<void> {
  const response = await fetch(`${BASE}/admin/files/order`, {
    method: 'POST',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ fileIds, department }),
  });
  await readJson(response);
}

export async function moveMaterialToDepartment(fileId: string, department: string): Promise<void> {
  const response = await fetch(`${BASE}/admin/files/${encodeURIComponent(fileId)}/department`, {
    method: 'POST',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ department }),
  });
  await readJson(response);
}

async function updateDepartmentList(
  method: 'POST' | 'PATCH' | 'DELETE' | 'PUT',
  id?: string,
  body?: { name: string } | { departmentIds: string[]; previousDepartmentIds: string[] },
): Promise<AttachmentDepartment[]> {
  const path = id === undefined ? '' : `/${encodeURIComponent(id)}`;
  const response = await fetch(`${BASE}/admin/departments${path}`, {
    method,
    credentials: 'include',
    headers: requestHeaders(body && { 'Content-Type': 'application/json' }),
    body: body && JSON.stringify(body),
  });
  const data = await readJson<{ attachmentDepartments: AttachmentDepartment[] }>(response);
  return data.attachmentDepartments;
}

export function createAttachmentDepartment(name: string) {
  return updateDepartmentList('POST', undefined, { name });
}

export function renameAttachmentDepartment(id: string, name: string) {
  return updateDepartmentList('PATCH', id, { name });
}

export function deleteAttachmentDepartment(id: string) {
  return updateDepartmentList('DELETE', id);
}

export function reorderAttachmentDepartments(departmentIds: string[], previousDepartmentIds: string[]) {
  return updateDepartmentList('PUT', 'order', { departmentIds, previousDepartmentIds });
}

export async function setMaterialChangeNotice(fileId: string, enabled: boolean): Promise<ChangeNotice[]> {
  const response = await fetch(`${BASE}/admin/files/${encodeURIComponent(fileId)}/change-notice`, {
    method: 'PUT',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ enabled }),
  });
  const data = await readJson<{ changeNotices: ChangeNotice[] }>(response);
  return data.changeNotices;
}

export async function updateMeetingInfo(
  meetingId: string,
  time: string,
  title: string,
): Promise<void> {
  const response = await fetch(`${BASE}/admin/meetings/${encodeURIComponent(meetingId)}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ time, title }),
  });
  await readJson(response);
}

export async function saveOfficers(officers: Officer[]): Promise<Officer[]> {
  const response = await fetch(`${BASE}/admin/officers`, {
    method: 'PUT',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ officers }),
  });
  const data = await readJson<{ officers: Officer[] }>(response);
  return data.officers;
}

export async function saveUsageTips(usageTips: string[]): Promise<string[]> {
  const response = await fetch(`${BASE}/admin/tips`, {
    method: 'PUT',
    credentials: 'include',
    headers: requestHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ usageTips }),
  });
  const data = await readJson<{ usageTips: string[] }>(response);
  return data.usageTips;
}

export async function loadAdminHome(): Promise<{
  settings: import('./types').AdminSettings;
  devices: import('./types').DeviceRow[];
  access: import('./types').AccessRow[];
}> {
  const response = await fetch(`${BASE}/admin/home`, { credentials: 'include' });
  return readJson(response);
}

export async function requestMaterialRefresh(): Promise<{ treeRefreshAt: string }> {
  const response = await fetch(`${BASE}/admin/refresh`, {
    method: 'POST',
    credentials: 'include',
    headers: requestHeaders(),
  });
  return readJson(response);
}

export async function pulseServer(): Promise<{
  treeRefreshAt?: string;
  changeNotices?: unknown;
  usageTips?: string[];
}> {
  const response = await fetch(`${BASE}/pulse`, { credentials: 'include' });
  return readJson(response);
}

export async function materialMeta(
  fileId: string,
): Promise<{ md5Checksum?: string; modifiedTime?: string }> {
  const response = await fetch(`${BASE}/meta?id=${encodeURIComponent(fileId)}`, {
    credentials: 'include',
  });
  return readJson(response);
}

export async function materialFile(fileId: string): Promise<FilePayload> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/file?id=${encodeURIComponent(fileId)}`, {
      credentials: 'include',
    });
  } catch {
    throw new Error('파일을 받지 못했습니다.');
  }
  if (!response.ok) {
    const message = await response
      .json()
      .then((json: ApiFail) => json.error?.message)
      .catch(() => '');
    throw new Error(message || '파일을 받지 못했습니다.');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  let name = response.headers.get('X-File-Name') || '';
  try {
    name = decodeURIComponent(name);
  } catch {
    /* keep the header text */
  }
  return {
    fileId,
    name,
    mimeType: 'application/pdf',
    modifiedTime: response.headers.get('X-Modified') || '',
    md5Checksum: response.headers.get('X-Md5') || '',
    size: Number(response.headers.get('X-Size') || bytes.byteLength),
    base64: bytesToBase64(bytes),
  };
}

/** Excel documents are original bytes, and never enter the PDF cache or parser. */
export async function fetchMaterialDocument(fileId: string, signal?: AbortSignal): Promise<Uint8Array> {
  const controller = new AbortController();
  const limit = 30 * 1024 * 1024;
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timedOut = false;
  let userMessage = '';
  const abort = () => {
    controller.abort(signal?.reason || new DOMException('자료 받기가 취소되었습니다.', 'AbortError'));
    void (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => undefined);
  };
  const timer = setTimeout(() => { timedOut = true; abort(); }, 45_000);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const fail = (message: string): never => { userMessage = message; throw new Error(message); };
  try {
    response = await fetch(`${BASE}/file?id=${encodeURIComponent(fileId)}`, { credentials: 'include', signal: controller.signal });
    if (controller.signal.aborted) throw controller.signal.reason;
    if (!response.ok) {
      const message = await response.json().then((json: ApiFail) => json.error?.message).catch(() => '');
      fail(message || '엑셀 자료를 받지 못했습니다.');
    }
    if (Number(response.headers.get('Content-Length')) > limit) {
      void response.body?.cancel().catch(() => undefined);
      fail('30MB를 초과하는 엑셀 자료는 미리볼 수 없습니다.');
    }
    if (!response.body) fail('엑셀 자료가 비어 있습니다. 원본을 확인해 주세요.');
    reader = response.body!.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (controller.signal.aborted) throw controller.signal.reason;
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => undefined);
        fail('30MB를 초과하는 엑셀 자료는 미리볼 수 없습니다.');
      }
      chunks.push(value);
    }
    if (total === 0) fail('엑셀 자료가 비어 있습니다. 원본을 확인해 주세요.');
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    if (timedOut) throw new Error('엑셀 자료를 받는 시간이 초과되었습니다. 다시 열기를 누르거나 원본을 내려받아 확인해 주세요.');
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('자료 받기가 취소되었습니다.', 'AbortError');
    if (userMessage) throw error;
    throw new Error('엑셀 자료를 받지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    reader?.releaseLock();
  }
}

export async function listServerMemos(fileId: string): Promise<Annotation[]> {
  const response = await fetch(`${BASE}/memos?fileId=${encodeURIComponent(fileId)}`, {
    credentials: 'include',
  });
  const data = await readJson<{ annotations: Annotation[] }>(response);
  return data.annotations;
}

export async function putServerMemo(annotation: Annotation, force = false): Promise<Annotation> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/memos`, {
      method: 'PUT',
      credentials: 'include',
      headers: requestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ annotation, force }),
    });
  } catch {
    throw new Error(
      '메모가 서버에 저장되지 않았습니다. 이 기기에 남아 있으며 연결되면 다시 저장합니다.',
    );
  }
  const data = await readJson<{ annotation: Annotation }>(response);
  return data.annotation;
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  const encoded = header?.match(/filename\*=UTF-8''([^;]+)/)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export async function downloadServerFile(fileId: string, fallbackName: string): Promise<void> {
  const response = await fetch(`${BASE}/download/file?id=${encodeURIComponent(fileId)}`, {
    credentials: 'include',
  });
  if (!response.ok) {
    const message = await response
      .json()
      .then((json: ApiFail) => json.error?.message)
      .catch(() => '');
    throw new Error(message || '자료를 내려받지 못했습니다.');
  }
  saveBlob(
    await response.blob(),
    filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName),
  );
}

export async function downloadOriginalFile(fileId: string, fallbackName: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/download/original?id=${encodeURIComponent(fileId)}`, {
      credentials: 'include',
    });
  } catch {
    throw new Error('원본을 내려받지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.');
  }
  if (!response.ok) {
    const message = await response
      .json()
      .then((json: ApiFail) => json.error?.message)
      .catch(() => '');
    throw new Error(message || '원본을 내려받지 못했습니다.');
  }
  saveBlob(
    await response.blob(),
    filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName),
  );
}

export async function downloadMeetingZip(meetingId: string, fallbackName: string): Promise<void> {
  const response = await fetch(`${BASE}/download/meeting?id=${encodeURIComponent(meetingId)}`, {
    credentials: 'include',
  });
  if (!response.ok) {
    const message = await response
      .json()
      .then((json: ApiFail) => json.error?.message)
      .catch(() => '');
    throw new Error(message || '회의자료를 내려받지 못했습니다.');
  }
  saveBlob(
    await response.blob(),
    filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName),
  );
}

export async function logAccess(action: string, target = ''): Promise<void> {
  try {
    await fetch(`${BASE}/log`, {
      method: 'POST',
      credentials: 'include',
      headers: requestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, target }),
    });
  } catch {
    /* 열람 기록 실패는 자료 열람을 막지 않는다. */
  }
}

export async function openMaterialSession(): Promise<void> {
  /* 로그인 세션이 관리자 권한을 대신합니다. */
}

export async function closeMaterialSession(): Promise<void> {
  await logoutSession();
}
