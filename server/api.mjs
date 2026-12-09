import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore, tokenHash } from './db.mjs';
import { composePdf, contentDisposition, zipPdfs } from './composePdf.mjs';
import { autoMeetingPlan, nextFixedMeetingDate, todayKey, weekdayKey } from './holiday.mjs';
import { BUCKETS, defaultDbPath, defaultMaterialsDir, ensureRoot, parseDateKey, parseFolderName, resolveInside } from './materials.mjs';
import { archiveDepartmentNames, validDepartmentName } from './fileOrder.mjs';
import { documentMime, isPdfName, isSpreadsheetName, MAX_UPLOAD_BYTES, uploadName, validateUpload } from './documentFormats.mjs';

const SESSION_MS = 8 * 60 * 60 * 1000;
const MEMO_TYPES = new Set(['pin', 'highlight', 'underline', 'ink']);
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/;

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  throw error;
}

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}${crypto.randomBytes(16).toString('hex')}`;
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  });
  res.end(JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    req.on('data', (chunk) => {
      if (oversized) return;
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('요청이 너무 큽니다.'), { status: 400, code: 'TOO_LARGE' }));
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!oversized) resolve(Buffer.concat(chunks)); });
    req.on('aborted', () => reject(Object.assign(new Error('업로드 연결이 종료되었습니다.'), { status: 400, code: 'UPLOAD_CANCELLED' })));
    req.on('error', reject);
  });
}

function cookieValue(header) {
  for (const part of String(header || '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'depthm_session') return decodeURIComponent(rest.join('='));
  }
  return '';
}

function sessionCookie(token, req, clear = false) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const value = clear ? '' : encodeURIComponent(token);
  const age = clear ? 0 : Math.floor(SESSION_MS / 1000);
  return `depthm_session=${value}; HttpOnly; Path=/materials-api; SameSite=Lax; Max-Age=${age}${secure}`;
}

function requireMutation(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  if (req.headers['x-depthm-request'] !== '1') fail(403, 'FORBIDDEN', '요청을 확인할 수 없습니다.');
}

function issueSession(store, req, res, fields) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_MS;
  store.putSession({
    tokenHash: tokenHash(token),
    userId: fields.userId,
    role: fields.role,
    sessionVersion: fields.sessionVersion,
    adminTag: '',
    expiresAt,
    createdAt: nowIso(),
  });
  return token;
}

function currentSession(store, req) {
  const token = cookieValue(req.headers.cookie);
  if (!token) return null;
  const row = store.session(tokenHash(token));
  if (!row || Number(row.expires_at) < Date.now()) return null;
  if (row.role === 'admin') {
    const version = adminVersion(store);
    if (Number(row.session_version) !== version) return null;
    return {
      role: 'admin',
      userId: 'admin',
      name: '관리자',
      position: '기획처',
      tokenHash: row.token_hash,
      sessionVersion: version,
    };
  }
  const officer = store.officer(row.user_id);
  if (!officer || officer.active !== 1 || officer.session_version !== row.session_version) return null;
  return {
    role: 'user',
    userId: officer.id,
    name: officer.name,
    position: officer.position,
    tokenHash: row.token_hash,
    sessionVersion: officer.session_version,
    officer,
  };
}

function requireUser(store, req) {
  const session = currentSession(store, req);
  if (!session) fail(401, 'UNAUTHORIZED', '로그인이 필요합니다.');
  if (Number(store.session(session.tokenHash)?.expires_at) - Date.now() < SESSION_MS / 2) {
    store.touchSession(session.tokenHash, Date.now() + SESSION_MS);
  }
  return session;
}

function requireAdmin(store, req) {
  const session = requireUser(store, req);
  if (session.role !== 'admin') fail(403, 'FORBIDDEN', '관리자만 이 작업을 할 수 있습니다.');
  return session;
}

function fileChangeNotices(store) {
  let raw;
  try {
    raw = JSON.parse(store.setting('changeNotices', '[]'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw.flatMap((notice) => {
    const file = store.file(String(notice?.fileId || ''));
    const meeting = file && store.meeting(file.meeting_id);
    if (!file || file.deleted || !meeting || meeting.hidden || seen.has(file.id)) return [];
    seen.add(file.id);
    return [{ fileId: file.id, path: materialPath(meeting, file) }];
  });
}

function publicConfig(store) {
  let tips = [];
  try {
    tips = JSON.parse(store.setting('usageTips', '[]'));
  } catch {
    tips = [];
  }
  return {
    today: folderToday(),
    maxAttachBytes: 26_214_400,
    allowedRecipientDomain: 'yeonsung.ac.kr',
    officers: store.roster(),
    meetingDate: store.setting('meetingDate', ''),
    meetingTime: store.setting('meetingTime', ''),
    usageTips: Array.isArray(tips) ? tips : [],
    changeNotices: fileChangeNotices(store),
  };
}

function meetingZipName(meeting) {
  const parsed = parseDateKey(meeting.date_key) || parseFolderName(meeting.folder_date);
  const dotted = parsed ? parsed.dateKey.replace(/-/g, '.') : String(meeting.folder_date || '자료').replace(/\.$/, '');
  return `${dotted} 보직회의자료.zip`;
}

function folderToday() {
  const key = todayKey();
  const parsed = parseDateKey(key);
  return parsed ? parsed.folderDate : '';
}

function storedPath(folderDate, bucket, name) {
  return name ? `${folderDate}/${bucket}/${name}` : `${folderDate}/${bucket}`;
}

function materialBucket(category, department) {
  return category === '별첨' ? `${category}/${department}` : category;
}

function materialPath(meeting, file) {
  return storedPath(meeting.folder_date, materialBucket(file.category, file.department), file.name);
}

function fileNode(meeting, file) {
  return {
    id: file.id,
    name: file.name,
    kind: 'file',
    mimeType: documentMime(file.name),
    isPdf: isPdfName(file.name),
    modifiedTime: file.updated_at,
    md5Checksum: file.sha256,
    size: file.size,
    path: materialPath(meeting, file),
    ...originalMetadata(file),
  };
}

function originalMetadata(file) {
  if (isSpreadsheetName(file.name)) return {
    originalName: file.name,
    originalExtension: path.extname(file.name).slice(1).toLowerCase(),
  };
  return file.original_name && file.original_path ? {
    originalName: file.original_name,
    originalExtension: path.extname(file.original_name).slice(1).toLowerCase(),
  } : {};
}

function treeOf(store) {
  const attachmentNumbers = store.attachmentNumbers();
  const departments = store.departments();
  const byDate = new Map();
  for (const meeting of store.meetings()) {
    const list = byDate.get(meeting.folder_date) || [];
    list.push(meeting);
    byDate.set(meeting.folder_date, list);
  }
  const folders = [...byDate.values()].map((meetings) => {
    const meeting = meetings[0];
    const files = meetings.flatMap((item) => store.filesFor(item.id));
    function childrenFor(bucket) {
      const members = files.filter((file) => file.category === bucket);
      if (bucket !== '별첨') {
        return members.map((file, index) => ({ ...fileNode(meeting, file), sortOrder: index + 1 }));
      }
      return departments.flatMap(({ id: department, name }, index) => {
        const matches = members.filter((file) => file.department === department);
        if (!matches.length) return [];
        matches.sort((a, b) => attachmentNumbers.get(a.id) - attachmentNumbers.get(b.id));
        return [{
          id: `${meeting.folder_date}:${bucket}:${department}`,
          name, departmentId: department, kind: 'folder', mimeType: 'application/vnd.google-apps.folder', isPdf: false,
          path: storedPath(meeting.folder_date, bucket, department), sortOrder: index + 1,
          children: matches.map((file) => {
            const number = attachmentNumbers.get(file.id);
            return { ...fileNode(meeting, file), department, sortOrder: number, attachmentNumber: number };
          }),
        }];
      });
    }
    return {
      id: meeting.id,
      name: meeting.folder_date,
      kind: 'folder',
      mimeType: 'application/vnd.google-apps.folder',
      isPdf: false,
      modifiedTime: meeting.updated_at,
      md5Checksum: '',
      size: 0,
      path: meeting.folder_date,
      folderDate: meeting.folder_date,
      dateKey: meeting.date_key,
      children: BUCKETS.map((bucket) => ({
        id: `${meeting.folder_date}:${bucket}`,
        name: bucket,
        kind: 'folder',
        mimeType: 'application/vnd.google-apps.folder',
        isPdf: false,
        path: storedPath(meeting.folder_date, bucket),
        children: childrenFor(bucket),
      })),
    };
  });
  return { fetchedAt: nowIso(), folders, treeRefreshAt: store.setting('treeRefreshAt', '') };
}

function meetingFolders(store) {
  return store.meetings().map((meeting) => ({
    folderDate: meeting.folder_date,
    dateKey: meeting.date_key,
    folderId: meeting.id,
    url: '',
    time: meeting.time,
    title: meeting.title,
  }));
}

function meetingAdmin(store) {
  const attachmentNumbers = store.attachmentNumbers();
  return store.meetings().map((meeting) => ({
    id: meeting.id,
    dateKey: meeting.date_key,
    folderDate: meeting.folder_date,
    time: meeting.time,
    title: meeting.title,
    files: store.filesFor(meeting.id).map((file) => ({
      id: file.id,
      name: file.name,
      category: file.category,
      ...(file.category === '별첨' && { department: file.department, attachmentNumber: attachmentNumbers.get(file.id) }),
      sortOrder: file.sort_order,
      size: file.size,
      ...originalMetadata(file),
    })),
  }));
}

function createMeeting(store, root, input) {
  const meta = parseDateKey(input.dateKey);
  if (!meta) fail(400, 'INVALID_INPUT', '회의 날짜를 선택해 주세요.');
  const time = String(input.time || '09:00');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400, 'INVALID_INPUT', '회의 시간은 HH:mm 형식이어야 합니다.');
  const title = String(input.title || '').trim().slice(0, 80) || '보직회의';
  const id = newId('m_');
  const stamp = nowIso();
  for (const bucket of BUCKETS) {
    const dir = resolveInside(root, storedPath(meta.folderDate, bucket));
    if (!dir) fail(400, 'INVALID_INPUT', '회의 폴더를 만들 수 없습니다.');
    fs.mkdirSync(dir, { recursive: true });
  }
  store.insertMeeting({ id, dateKey: meta.dateKey, folderDate: meta.folderDate, time, title, createdAt: stamp, updatedAt: stamp });
  return store.meeting(id);
}

function writeOriginal(root, rel, bytes) {
  const full = resolveInside(root, rel);
  if (!full) fail(400, 'INVALID_INPUT', '파일 경로가 올바르지 않습니다.');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const temp = `${full}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, bytes, { mode: 0o600 });
    fs.renameSync(temp, full);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return full;
}

function readOriginal(root, rel) {
  const full = resolveInside(root, rel);
  if (!full) return null;
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  return { full, stat, bytes: fs.readFileSync(full) };
}

function fileVersion(file) {
  return JSON.stringify([file.updated_at, file.sha256, file.rel_path, file.content_path, file.original_path, file.deleted]);
}

async function prepareMaterial(req, fallbackName) {
  const bytes = await readBody(req, MAX_UPLOAD_BYTES);
  const info = uploadName(req.headers['x-file-name'] || fallbackName);
  validateUpload(bytes, info.extension);
  return { ...info, bytes };
}

function reserveMaterialPath(store, meeting, category, department, name, id) {
  const rel = storedPath(meeting.folder_date, materialBucket(category, department), name);
  const collision = store.fileByPath(rel);
  // A migrated record may still have a flat legacy rel_path for the same displayed name.
  const sameName = category === '별첨' && store.attachmentWithName(meeting.date_key, department, name, id);
  if ((collision && !collision.deleted && collision.id !== id) || sameName) {
    fail(409, 'CONFLICT', '같은 이름의 자료가 있습니다. 파일 이름이나 대상 폴더를 확인해 주세요.');
  }
  store.retireDeletedPath(rel);
  return rel;
}

function retireFileAliases(store, file) {
  store.putSetting(`retiredPath:${file.rel_path}`, '1');
  if (file.content_path && !file.content_path.startsWith('.') && file.content_path !== file.rel_path) {
    store.putSetting(`retiredPath:${file.content_path}`, '1');
  }
}

// Keep immutable source files. Publish each new generation in one SQLite commit.
function saveMaterial(root, store, meeting, bucket, department, prepared, expectedFile = null) {
  const id = expectedFile?.id || newId('f_');
  const generation = crypto.randomBytes(16).toString('hex');
  const contentPath = `.materials/${id}/${generation}.${prepared.extension}`;
  const originalPath = isSpreadsheetName(prepared.name) ? contentPath : '';
  const written = [];
  try {
    store.tx(() => {
      const currentMeeting = store.meeting(meeting.id);
      if (!currentMeeting || currentMeeting.hidden) fail(409, 'CONFLICT', '업로드 중 자료 폴더가 삭제되었습니다. 목록을 새로고침해 주세요.');
      if (expectedFile) {
        const current = store.file(id);
        if (!current || fileVersion(current) !== fileVersion(expectedFile)) fail(409, 'CONFLICT', '업로드 중 다른 화면에서 자료를 변경했습니다. 목록을 새로고침한 뒤 다시 시도해 주세요.');
      }
      if (bucket === '별첨') {
        if (!department) department = store.inferDepartment(prepared.name);
        else if (!store.department(department)) fail(400, 'INVALID_INPUT', '별첨 자료를 넣을 부서가 없습니다. 목록을 새로고침해 주세요.');
      }
      const rel = reserveMaterialPath(store, meeting, bucket, department, prepared.name, id);
      writeOriginal(root, contentPath, prepared.bytes);
      written.push(contentPath);
      const stamp = nowIso();
      const fields = {
        name: prepared.name, relPath: rel, contentPath, originalPath,
        originalName: originalPath ? prepared.name : '',
        originalSha256: originalPath ? sha256(prepared.bytes) : '',
        size: prepared.bytes.length, sha256: sha256(prepared.bytes), updatedAt: stamp,
      };
      if (expectedFile) {
        // Prevent a leftover legacy alias from being imported after a crash.
        retireFileAliases(store, expectedFile);
        store.updateFileBytes(id, fields);
      } else {
        store.insertFile({
          id, meeting_id: meeting.id, category: bucket, department, name: fields.name,
          sort_order: store.nextSort(meeting.id, bucket, department), rel_path: rel,
          size: fields.size, sha256: fields.sha256, created_at: stamp, updated_at: stamp,
          content_path: contentPath, original_path: originalPath,
          original_name: fields.originalName, original_sha256: fields.originalSha256,
        });
      }
      store.putSetting('treeRefreshAt', stamp);
    });
  } catch (error) {
    for (const target of written) {
      try { fs.rmSync(resolveInside(root, target), { force: true }); } catch { /* hidden orphan is never served */ }
    }
    throw error;
  }
  // Retain published generations for in-flight downloads and coherent backups.
  // Legacy date-folder aliases are excluded from re-import by retiredPath above.
  const saved = store.file(id);
  return { id, name: saved.name, path: materialPath(meeting, saved), ...(department && { department }), ...originalMetadata(saved) };
}

function annotationOf(row, meeting, file) {
  let inkPaths = [];
  try {
    inkPaths = JSON.parse(row.ink_json || '[]');
  } catch {
    inkPaths = [];
  }
  return {
    id: row.id,
    driveFileId: row.file_id,
    path: materialPath(meeting, file),
    folderDate: meeting.folder_date,
    topFolder: file.category,
    page: row.page,
    x: row.x,
    y: row.y,
    w: row.w,
    h: row.h,
    type: row.type,
    content: row.content,
    inkPaths,
    color: row.color,
    status: row.status,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function memoRow(session, file, ann, version, createdAt) {
  return {
    id: ann.id,
    user_id: session.userId,
    meeting_id: file.meeting_id,
    file_id: file.id,
    page: ann.page,
    x: ann.x,
    y: ann.y,
    w: ann.w,
    h: ann.h,
    type: ann.type,
    content: ann.content,
    ink_json: JSON.stringify(ann.inkPaths || []),
    color: ann.color || '',
    status: ann.status,
    version,
    created_at: createdAt,
    updated_at: ann.updatedAt,
  };
}

function normalizeMemo(raw, fileId) {
  if (!raw || typeof raw !== 'object') fail(400, 'INVALID_INPUT', '메모 형식이 올바르지 않습니다.');
  const id = String(raw.id || '');
  if (!ID_RE.test(id)) fail(400, 'INVALID_INPUT', '메모 번호가 올바르지 않습니다.');
  if (String(raw.driveFileId || fileId) !== fileId && raw.driveFileId) {
    /* the file id in the body must match the saved file */
  }
  const type = String(raw.type || '');
  if (!MEMO_TYPES.has(type)) fail(400, 'INVALID_INPUT', '메모 종류가 올바르지 않습니다.');
  const status = raw.status === 'deleted' ? 'deleted' : 'active';
  const page = Number(raw.page);
  const nums = ['x', 'y', 'w', 'h'].map((key) => Number(raw[key]));
  if (!Number.isInteger(page) || page < 1 || page > 5000 || nums.some((value) => !Number.isFinite(value) || value < -0.05 || value > 5)) {
    fail(400, 'INVALID_INPUT', '메모 위치가 올바르지 않습니다.');
  }
  const content = String(raw.content || '').slice(0, 4000);
  const inkPaths = Array.isArray(raw.inkPaths) ? raw.inkPaths : [];
  const inkJson = JSON.stringify(inkPaths);
  if (inkJson.length > 400_000) fail(400, 'TOO_LARGE', '필기가 너무 깁니다.');
  return {
    id,
    driveFileId: fileId,
    page,
    x: nums[0],
    y: nums[1],
    w: nums[2],
    h: nums[3],
    type,
    content,
    inkPaths,
    color: String(raw.color || '').slice(0, 20),
    status,
    version: Number(raw.version) || 1,
    createdAt: String(raw.createdAt || nowIso()),
    updatedAt: String(raw.updatedAt || nowIso()),
  };
}

function sameMemo(row, ann) {
  return (
    row.page === ann.page &&
    row.x === ann.x &&
    row.y === ann.y &&
    row.w === ann.w &&
    row.h === ann.h &&
    row.type === ann.type &&
    row.content === ann.content &&
    row.ink_json === JSON.stringify(ann.inkPaths || []) &&
    row.color === (ann.color || '') &&
    row.status === ann.status
  );
}

function saveMemo(store, session, ann, force) {
  const file = store.file(ann.driveFileId);
  if (!file || file.deleted) fail(404, 'NOT_FOUND', '자료를 찾을 수 없습니다.');
  if (!isPdfName(file.name)) fail(400, 'UNSUPPORTED_FILE_TYPE', '엑셀 자료는 메모·필기를 지원하지 않습니다. 원본을 내려받아 작성해 주세요.');
  const meeting = store.meeting(file.meeting_id);
  if (!meeting || meeting.hidden) fail(404, 'NOT_FOUND', '회의를 찾을 수 없습니다.');
  return store.tx(() => {
    const existing = store.memo(ann.id, session.userId);
    if (!existing) {
      const version = force ? 1 : ann.version;
      store.insertMemo(memoRow(session, file, ann, version, ann.createdAt));
      return { saved: annotationOf({ ...memoRow(session, file, ann, version, ann.createdAt), created_at: ann.createdAt, updated_at: ann.updatedAt, ink_json: JSON.stringify(ann.inkPaths || []) }, meeting, file) };
    }
    if (!force && ann.version === existing.version && sameMemo(existing, ann)) {
      return { saved: annotationOf(existing, meeting, file) };
    }
    if (!force && ann.version !== existing.version + 1) {
      return { conflict: annotationOf(existing, meeting, file) };
    }
    const version = force ? existing.version + 1 : ann.version;
    const row = memoRow(session, file, { ...ann, updatedAt: nowIso() }, version, existing.created_at);
    store.updateMemo(row);
    return { saved: annotationOf({ ...row, created_at: existing.created_at }, meeting, file) };
  });
}

function adminVersion(store) {
  const value = Number(store.setting('adminSessionVersion', '1'));
  return Number.isFinite(value) && value > 0 ? value : 1;
}

function employeeNoOk(value) {
  return /^[A-Za-z0-9]{4,20}$/.test(String(value || ''));
}

function saveOfficers(store, rows) {
  if (!Array.isArray(rows) || rows.length > 30) fail(400, 'INVALID_INPUT', '보직자는 30명까지 등록할 수 있습니다.');
  const seenMail = new Set();
  const seenNo = new Set();
  const stamp = nowIso();
  const ids = [];
  store.tx(() => {
    for (const raw of rows) {
      const id = String(raw.id || '');
      const position = String(raw.position || '').trim();
      const name = String(raw.name || '').trim();
      const email = String(raw.email || '').trim().toLowerCase();
      const employeeNo = String(raw.employeeNo || '').trim();
      if (!ID_RE.test(id)) fail(400, 'INVALID_INPUT', '보직자 번호가 올바르지 않습니다.');
      if (!position || position.length > 40 || name.length > 40) fail(400, 'INVALID_INPUT', '직위와 이름을 확인해 주세요.');
      if (employeeNo && !employeeNoOk(employeeNo)) fail(400, 'INVALID_INPUT', '사번은 4자 이상 20자 이하의 영문과 숫자입니다.');
      if (email && !/^[^\s@]+@yeonsung\.ac\.kr$/.test(email)) fail(400, 'INVALID_INPUT', '연성대학교 메일(@yeonsung.ac.kr)만 등록할 수 있습니다.');
      if (email && seenMail.has(email)) fail(400, 'INVALID_INPUT', '같은 메일 주소가 두 번 있습니다.');
      if (employeeNo && seenNo.has(employeeNo)) fail(400, 'INVALID_INPUT', '같은 사번이 두 번 있습니다.');
      if (email) seenMail.add(email);
      if (employeeNo) seenNo.add(employeeNo);
      const existing = store.officer(id);
      store.saveOfficer({
        id,
        position,
        name,
        email,
        employee_no: employeeNo,
        // Retain legacy columns for existing databases and deployment rollback only.
        password_hash: existing?.password_hash || '',
        must_change: 0,
        session_version: existing?.session_version || 1,
        active: 1,
        sort_order: ids.length + 1,
        created_at: existing?.created_at || stamp,
        updated_at: stamp,
      });
      ids.push(id);
    }
    store.deactivateMissing(ids);
  });
}

function* legacyEntries(dir, bucket, department = '') {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  // Give flat legacy files priority over any newly imported department folders.
  for (const entry of entries) {
    if (entry.isFile() && /\.(pdf|xls|xlsx)$/i.test(entry.name)) {
      yield {
        name: entry.name, full: path.join(dir, entry.name),
        department,
      };
    }
  }
  if (bucket === '별첨' && !department) {
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        yield* legacyEntries(path.join(dir, entry.name), bucket, entry.name);
      }
    }
  }
}

function legacyAttachmentLocation(store, parsed, file, sourcePath) {
  const ext = path.extname(file.name);
  const base = file.name.slice(0, -ext.length);
  let name = file.name;
  let rel = sourcePath;
  for (let suffix = 2; ; suffix++) {
    const occupied = store.fileByPath(rel);
    if ((!occupied || occupied.deleted) && !store.attachmentWithName(parsed.dateKey, file.department, name, '')) {
      store.retireDeletedPath(rel);
      return { name, rel };
    }
    name = `${base} (${suffix})${ext}`;
    rel = storedPath(parsed.folderDate, materialBucket('별첨', file.department), name);
  }
}

function importLegacy(store, root) {
  let imported = false;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const parsed = parseFolderName(entry.name);
    if (!parsed) continue;
    for (const bucket of BUCKETS) {
      const dir = path.join(root, entry.name, bucket);
      for (const file of legacyEntries(dir, bucket)) {
        const sourcePath = path.relative(root, file.full).split(path.sep).join('/');
        if (store.hasLegacySource(sourcePath) || store.setting(`retiredPath:${sourcePath}`) === '1') continue;
        if (bucket !== '별첨' && store.fileByPath(sourcePath)) continue;
        const bytes = fs.readFileSync(file.full);
        if (!isPdfName(file.name)) {
          try { validateUpload(bytes, path.extname(file.name).slice(1).toLowerCase()); }
          catch { continue; }
        }
        const id = `legacy_${parsed.dateKey}`;
        if (!store.meeting(id)) {
          const stamp = nowIso();
          store.insertMeeting({ id, dateKey: parsed.dateKey, folderDate: parsed.folderDate, time: '09:00', title: '', createdAt: stamp, updatedAt: stamp });
        }
        const stat = fs.statSync(file.full);
        if (bucket === '별첨') {
          const folder = file.department.normalize('NFC');
          if (validDepartmentName(folder)) {
            const existing = store.department(folder) || store.departmentByName(folder);
            file.department = existing?.id || store.addDepartment(folder === '기타' ? folder : newId('dept_'), folder);
          } else {
            file.department = store.inferDepartment(file.name);
          }
        }
        const location = bucket === '별첨'
          ? legacyAttachmentLocation(store, parsed, file, sourcePath)
          : { name: file.name, rel: sourcePath };
        store.insertFile({
          id: newId('f_'),
          meeting_id: id,
          category: bucket,
          department: file.department,
          name: location.name,
          sort_order: store.nextSort(id, bucket, file.department),
          rel_path: location.rel,
          content_path: location.rel === sourcePath ? '' : sourcePath,
          size: stat.size,
          sha256: sha256(bytes),
          created_at: stat.mtime.toISOString(),
          updated_at: stat.mtime.toISOString(),
        });
        imported = true;
      }
    }
  }
  if (imported) store.putSetting('treeRefreshAt', nowIso());
}

function autoWeekdayOf(store) {
  const value = Number(store.setting('meetingAutoWeekday', '1'));
  return Number.isInteger(value) && value >= 0 && value <= 6 ? value : 1;
}

function autoTimeOf(store) {
  const time = store.setting('meetingAutoTime', '10:00');
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : '10:00';
}

function runAuto(store, root) {
  const today = todayKey();
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hourCycle: 'h23' }).format(new Date()),
  ) % 24;
  if (store.setting('meetingAuto') === '1' && weekdayKey(today) === 1 && hour >= 13 && hour <= 20 && store.setting('autoDone') !== today) {
    store.putSetting('autoDone', today);
    const plan = autoMeetingPlan(today, autoWeekdayOf(store), autoTimeOf(store));
    if (plan && !store.meetings().some((meeting) => meeting.date_key === plan.dateKey && meeting.time === plan.time)) {
      createMeeting(store, root, plan);
      store.putSetting('meetingDate', plan.dateKey);
      store.putSetting('meetingTime', plan.time);
    }
  }
  const fixed = nextFixedMeetingDate(store.setting('meetingDate'), today);
  if (fixed) {
    createMeeting(store, root, { dateKey: fixed, time: store.setting('meetingTime', '10:00') || '10:00' });
    store.putSetting('meetingDate', fixed);
  }
}

async function composedFile(root, store, session, file, snapshot = null) {
  const stored = snapshot || readOriginal(root, file.content_path || file.rel_path);
  if (!stored) fail(404, 'NOT_FOUND', '원본 파일을 찾을 수 없습니다.');
  if (!isPdfName(file.name)) return { bytes: stored.bytes, name: file.name };
  const meeting = store.meeting(file.meeting_id);
  const memos = store
    .memosFor(session.userId, file.id)
    .filter((row) => row.status === 'active')
    .map((row) => annotationOf(row, meeting, file));
  if (!memos.length) return { bytes: stored.bytes, name: file.name };
  const composed = await composePdf(stored.bytes, memos);
  return { bytes: Buffer.from(composed.bytes), name: file.name };
}

function ensureDateFolders(store, root) {
  for (const meeting of store.meetings()) {
    for (const bucket of BUCKETS) {
      const dir = resolveInside(root, storedPath(meeting.folder_date, bucket));
      if (dir) fs.mkdirSync(dir, { recursive: true });
    }
  }
}

export function createApiServer(root, options = {}) {
  const base = ensureRoot(root);
  const store = openStore(options.dbPath || defaultDbPath(base));
  store.tx(() => importLegacy(store, base));
  ensureDateFolders(store, base);
  const server = http.createServer((req, res) => {
    void handle(req, res, base, store);
  });
  server.store = store;
  server.on('close', () => {
    try {
      store.close();
    } catch {
      /* already closed */
    }
  });
  return server;
}

async function handle(req, res, root, store) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  try {
    requireMutation(req);
    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, data: { service: 'depthm', root: 'materials' } });
      return;
    }
    if (req.method === 'GET' && pathname === '/roster') {
      sendJson(res, 200, { ok: true, data: { officers: store.roster() } });
      return;
    }
    if (req.method === 'POST' && pathname === '/login') {
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      const officerId = String(body.officerId || '');
      const officer = ID_RE.test(officerId) ? store.officer(officerId) : null;
      if (!officer || officer.active !== 1 || !officer.name.trim() || !officer.position.trim()) {
        fail(404, 'NOT_FOUND', '등록된 보직자를 선택해 주세요.');
      }
      const token = issueSession(store, req, res, {
        userId: officer.id,
        role: 'user',
        sessionVersion: officer.session_version,
      });
      store.recordLogin(officer.id, officer.name, officer.position);
      sendJson(res, 200, {
        ok: true,
        data: { userId: officer.id, name: officer.name, position: officer.position, role: 'user' },
      }, { 'Set-Cookie': sessionCookie(token, req) });
      return;
    }
    if (req.method === 'POST' && pathname === '/admin/login') {
      await readBody(req, 8192);
      const token = issueSession(store, req, res, {
        userId: 'admin',
        role: 'admin',
        sessionVersion: adminVersion(store),
      });
      store.recordLogin('admin', '관리자', '기획처');
      sendJson(res, 200, {
        ok: true,
        data: { userId: 'admin', name: '관리자', position: '기획처', role: 'admin' },
      }, { 'Set-Cookie': sessionCookie(token, req) });
      return;
    }
    if (req.method === 'POST' && pathname === '/logout') {
      const session = currentSession(store, req);
      if (session) store.deleteSession(session.tokenHash);
      sendJson(res, 200, { ok: true, data: { ok: true } }, { 'Set-Cookie': sessionCookie('', req, true) });
      return;
    }
    if (req.method === 'GET' && pathname === '/session') {
      const session = currentSession(store, req);
      if (!session) fail(401, 'UNAUTHORIZED', '로그인이 필요합니다.');
      sendJson(res, 200, {
        ok: true,
        data: {
          userId: session.userId,
          name: session.name,
          position: session.position,
          role: session.role,
        },
      });
      return;
    }
    const sessionReady = () => requireUser(store, req);
    if (req.method === 'GET' && pathname === '/boot') {
      sessionReady();
      sendJson(res, 200, { ok: true, data: { config: publicConfig(store), tree: treeOf(store) } });
      return;
    }
    if (req.method === 'GET' && pathname === '/tree') {
      sessionReady();
      sendJson(res, 200, { ok: true, data: treeOf(store) });
      return;
    }
    if (req.method === 'GET' && pathname === '/pulse') {
      sessionReady();
      const config = publicConfig(store);
      sendJson(res, 200, { ok: true, data: { treeRefreshAt: store.setting('treeRefreshAt', ''), changeNotices: config.changeNotices, usageTips: config.usageTips } });
      return;
    }
    if (req.method === 'GET' && (pathname === '/file' || pathname === '/meta')) {
      sessionReady();
      const file = store.file(url.searchParams.get('id'));
      if (!file || file.deleted) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
      const stored = readOriginal(root, file.content_path || file.rel_path);
      if (!stored) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
      if (pathname === '/meta') {
        sendJson(res, 200, { ok: true, data: { fileId: file.id, name: file.name, modifiedTime: file.updated_at, md5Checksum: file.sha256, size: file.size, ...originalMetadata(file) } });
        return;
      }
      res.writeHead(200, {
        'Content-Type': documentMime(file.name),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-File-Name': encodeURIComponent(file.name),
        'X-Modified': file.updated_at,
        'X-Md5': file.sha256,
        'X-Size': String(file.size),
      });
      res.end(stored.bytes);
      return;
    }
    if (req.method === 'GET' && pathname === '/memos') {
      const session = sessionReady();
      const file = store.file(url.searchParams.get('fileId'));
      if (!file || file.deleted) fail(404, 'NOT_FOUND', '자료를 찾을 수 없습니다.');
      if (!isPdfName(file.name)) fail(400, 'UNSUPPORTED_FILE_TYPE', '엑셀 자료는 메모·필기를 지원하지 않습니다. 원본을 내려받아 작성해 주세요.');
      const meeting = store.meeting(file.meeting_id);
      const rows = store.memosFor(session.userId, file.id).map((row) => annotationOf(row, meeting, file));
      sendJson(res, 200, { ok: true, data: { annotations: rows } });
      return;
    }
    if (req.method === 'PUT' && pathname === '/memos') {
      const session = sessionReady();
      const body = JSON.parse((await readBody(req, 500_000)).toString('utf8') || '{}');
      const ann = normalizeMemo(body.annotation, String(body.annotation?.driveFileId || ''));
      const result = saveMemo(store, session, ann, body.force === true);
      if (result.conflict) {
        sendJson(res, 409, { ok: false, error: { code: 'CONFLICT', message: '다른 화면에서 이 메모를 먼저 저장했습니다.' }, data: { server: result.conflict } });
        return;
      }
      sendJson(res, 200, { ok: true, data: { annotation: result.saved } });
      return;
    }
    if (req.method === 'GET' && pathname === '/download/file') {
      const session = sessionReady();
      const file = store.file(url.searchParams.get('id'));
      if (!file || file.deleted) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
      const composed = await composedFile(root, store, session, file);
      res.writeHead(200, {
        'Content-Type': documentMime(composed.name),
        'Cache-Control': 'no-store',
        'Content-Disposition': contentDisposition(composed.name),
      });
      res.end(composed.bytes);
      return;
    }
    if (req.method === 'GET' && pathname === '/download/original') {
      sessionReady();
      const file = store.file(url.searchParams.get('id'));
      const meeting = file && store.meeting(file.meeting_id);
      if (!file || file.deleted || !meeting || meeting.hidden) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
      const spreadsheet = isSpreadsheetName(file.name);
      const sourcePath = spreadsheet ? file.content_path || file.rel_path : file.original_path;
      const sourceName = spreadsheet ? file.name : file.original_name;
      const sourceHash = spreadsheet ? file.sha256 : file.original_sha256;
      if (!sourcePath || !sourceName) fail(404, 'ORIGINAL_NOT_FOUND', '별도로 보관된 원본 문서가 없습니다.');
      const stored = readOriginal(root, sourcePath);
      if (!stored) fail(404, 'ORIGINAL_NOT_FOUND', '보관된 원본 문서를 찾을 수 없습니다. 관리자에게 문의해 주세요.');
      if (sha256(stored.bytes) !== sourceHash) fail(409, 'ORIGINAL_CHANGED', '보관된 원본 문서의 상태가 변경되었습니다. 관리자에게 문의해 주세요.');
      res.writeHead(200, {
        'Content-Type': documentMime(sourceName),
        'Content-Length': String(stored.bytes.length),
        'Content-Disposition': contentDisposition(sourceName),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(stored.bytes);
      return;
    }
    if (req.method === 'GET' && pathname === '/download/meeting') {
      const session = sessionReady();
      const meeting = store.meeting(url.searchParams.get('id'));
      if (!meeting || meeting.hidden) fail(404, 'NOT_FOUND', '회의를 찾을 수 없습니다.');
      // The UI groups meetings into one date folder. Download that whole folder.
      const files = store.meetings()
        .filter((item) => item.folder_date === meeting.folder_date)
        .flatMap((item) => store.filesFor(item.id));
      // Read every source before awaiting PDF composition; admin changes must
      // not mix material generations in one download.
      const snapshots = files.map((file) => {
        const stored = readOriginal(root, file.content_path || file.rel_path);
        if (!stored) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
        return stored;
      });
      const entries = [];
      const used = new Set();
      const departmentNames = archiveDepartmentNames(store.departments());
      for (const [index, file] of files.entries()) {
        const composed = await composedFile(root, store, session, file, snapshots[index]);
        const bucket = materialBucket(file.category, departmentNames.get(file.department) || '기타');
        let name = `${bucket}/${file.name}`;
        for (let suffix = 2; used.has(name); suffix++) name = `${bucket}/${suffix}_${file.name}`;
        used.add(name);
        entries.push({ name, bytes: new Uint8Array(composed.bytes) });
      }
      const zip = zipPdfs(entries);
      const zipName = meetingZipName(meeting);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Cache-Control': 'no-store',
        'Content-Disposition': contentDisposition(zipName),
      });
      res.end(zip);
      return;
    }
    if (req.method === 'POST' && pathname === '/log') {
      // Older clients still send view events. Accept them without storing document activity.
      sessionReady();
      await readBody(req, 8192);
      sendJson(res, 200, { ok: true, data: { ok: true } });
      return;
    }

    if (req.method === 'GET' && pathname === '/admin/access') {
      requireAdmin(store, req);
      const beforeId = Number(url.searchParams.get('beforeId') ?? Number.MAX_SAFE_INTEGER);
      if (!Number.isSafeInteger(beforeId) || beforeId <= 0) fail(400, 'INVALID_INPUT', '접속 기록 위치를 확인해 주세요.');
      sendJson(res, 200, { ok: true, data: store.loginHistory(beforeId) });
      return;
    }

    if (req.method === 'GET' && pathname === '/admin/home') {
      requireAdmin(store, req);
      // Current clients load login history only when the administrator opens that tab.
      const includeAccess = url.searchParams.get('includeAccess') !== '0';
      if (includeAccess) store.pruneExpiredAccess();
      const officers = store.officersAdmin().map((row) => ({
        id: row.id,
        position: row.position,
        name: row.name,
        email: row.email,
        employeeNo: row.employee_no,
        active: row.active === 1,
      }));
      sendJson(res, 200, {
        ok: true,
        data: {
          settings: {
            rootFolderSet: true,
            rootFolderName: 'materials',
            senderEmail: '',
            aliases: [],
            mailFromName: '',
            mailFromAlias: '',
            officers,
            attachmentDepartments: store.departments(),
            meetingDate: store.setting('meetingDate', ''),
            meetingTime: store.setting('meetingTime', ''),
            meetingAuto: store.setting('meetingAuto') === '1',
            meetingAutoWeekday: autoWeekdayOf(store),
            meetingAutoTime: autoTimeOf(store),
            dateFolders: meetingFolders(store),
            meetings: meetingAdmin(store),
            changeNotices: fileChangeNotices(store),
            usageTips: publicConfig(store).usageTips,
          },
          devices: includeAccess ? store.deviceRows().map((row) => ({
            deviceId: row.deviceId,
            name: row.name,
            position: row.position,
            firstSeen: row.firstSeen,
            lastSeen: row.lastSeen,
            browser: row.browser,
            admin: row.admin,
          })) : [],
          access: includeAccess ? store.recentLogs().map((row) => ({
            deviceId: row.user_id,
            name: row.name,
            folderDate: '',
            action: row.action,
            target: row.target,
            at: row.at,
          })) : [],
        },
      });
      return;
    }
    if (req.method === 'PUT' && pathname === '/admin/departments/order') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      const ids = body?.departmentIds;
      const previous = body?.previousDepartmentIds;
      if (!Array.isArray(ids) || !Array.isArray(previous) ||
          ids.some((id) => typeof id !== 'string') || previous.some((id) => typeof id !== 'string')) {
        fail(400, 'INVALID_INPUT', '정렬할 부서 목록을 확인해 주세요.');
      }
      const members = new Set(ids);
      if (members.size !== ids.length || previous.length !== ids.length ||
          new Set(previous).size !== previous.length || previous.some((id) => !members.has(id))) {
        fail(400, 'INVALID_INPUT', '모든 부서를 한 번씩 포함해 주세요.');
      }
      const attachmentDepartments = store.tx(() => {
        const current = store.departments();
        if (current.length !== previous.length || current.some(({ id }, index) => id !== previous[index])) {
          fail(409, 'CONFLICT', '다른 화면에서 부서 목록이 변경되었습니다. 최신 목록에서 순서를 다시 변경해 주세요.');
        }
        if (ids.every((id, index) => id === previous[index])) return current;
        store.setDepartmentOrder(ids);
        store.putSetting('treeRefreshAt', nowIso());
        return store.departments();
      });
      sendJson(res, 200, { ok: true, data: { attachmentDepartments } });
      return;
    }
    const departmentRoute = pathname.match(/^\/admin\/departments(?:\/([^/]+))?$/);
    if (departmentRoute && (departmentRoute[1] ? ['PATCH', 'DELETE'].includes(req.method) : req.method === 'POST')) {
      requireAdmin(store, req);
      let id;
      if (departmentRoute[1]) {
        try { id = decodeURIComponent(departmentRoute[1]); }
        catch { fail(400, 'INVALID_INPUT', '부서를 확인해 주세요.'); }
      }
      let name;
      if (req.method !== 'DELETE') {
        const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
        name = typeof body?.name === 'string' ? body.name.trim().normalize('NFC') : '';
        if (!validDepartmentName(name)) fail(400, 'INVALID_INPUT', '부서명은 폴더에 사용할 수 있는 이름으로 1~60자까지 입력해 주세요.');
      }
      const attachmentDepartments = store.tx(() => {
        if (id && !store.department(id)) fail(404, 'NOT_FOUND', '부서를 찾을 수 없습니다. 목록을 새로고침해 주세요.');
        if (req.method === 'DELETE') {
          if (store.departmentHasFiles(id)) fail(409, 'CONFLICT', '별첨 자료가 있는 부서는 삭제할 수 없습니다. 자료를 다른 부서로 옮긴 뒤 다시 시도해 주세요.');
          store.deleteDepartment(id);
        } else {
          const duplicate = store.departmentByName(name);
          if (duplicate && duplicate.id !== id) fail(409, 'CONFLICT', '이미 사용 중인 부서명입니다.');
          if (id) store.renameDepartment(id, name);
          else store.addDepartment(newId('dept_'), name);
        }
        store.putSetting('treeRefreshAt', nowIso());
        return store.departments();
      });
      sendJson(res, 200, { ok: true, data: { attachmentDepartments } });
      return;
    }
    if (req.method === 'PUT' && pathname === '/admin/officers') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 200_000)).toString('utf8') || '{}');
      saveOfficers(store, body.officers);
      sendJson(res, 200, { ok: true, data: { officers: store.officersAdmin().filter((row) => row.active === 1).map(publicOfficer) } });
      return;
    }
    if (req.method === 'POST' && pathname === '/admin/meetings') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      if (body.folderOnly) {
        const meta = parseDateKey(body.dateKey);
        if (!meta) fail(400, 'INVALID_INPUT', '회의 날짜를 선택해 주세요.');
        const existing = store.meetings().find((meeting) => meeting.date_key === meta.dateKey);
        if (existing) {
          sendJson(res, 200, {
            ok: true,
            data: { folderDate: existing.folder_date, dateKey: existing.date_key, folderId: existing.id, url: '', time: existing.time, title: existing.title, existed: true },
          });
          return;
        }
      }
      const meeting = createMeeting(store, root, body);
      if (!body.folderOnly) {
        store.putSetting('meetingDate', meeting.date_key);
        store.putSetting('meetingTime', meeting.time);
      }
      store.putSetting('treeRefreshAt', nowIso());
      sendJson(res, 200, { ok: true, data: { folderDate: meeting.folder_date, dateKey: meeting.date_key, folderId: meeting.id, url: '', time: meeting.time, title: meeting.title } });
      return;
    }
    const meetingPatch = pathname.match(/^\/admin\/meetings\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'PATCH' && meetingPatch) {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      const time = String(body.time || '');
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400, 'INVALID_INPUT', '회의 시간은 HH:mm 형식이어야 합니다.');
      if (!store.meeting(meetingPatch[1]) || store.meeting(meetingPatch[1]).hidden) fail(404, 'NOT_FOUND', '회의를 찾을 수 없습니다.');
      store.updateMeeting(meetingPatch[1], { time, title: String(body.title || '').trim().slice(0, 80), updatedAt: nowIso() });
      sendJson(res, 200, { ok: true, data: { id: meetingPatch[1] } });
      return;
    }
    if (req.method === 'POST' && pathname === '/admin/schedule') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      if (body.clearMeeting) {
        store.putSetting('meetingDate', '');
        store.putSetting('meetingTime', '');
      }
      if (body.meetingDate) {
        const meta = parseDateKey(body.meetingDate);
        if (!meta) fail(400, 'INVALID_INPUT', '회의 날짜를 선택해 주세요.');
        const time = String(body.meetingTime || '09:00');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400, 'INVALID_INPUT', '회의 시간은 HH:mm 형식이어야 합니다.');
        store.putSetting('meetingDate', meta.dateKey);
        store.putSetting('meetingTime', time);
      }
      if (body.meetingAuto != null) store.putSetting('meetingAuto', body.meetingAuto === true ? '1' : '0');
      if (body.meetingAutoWeekday != null) {
        const day = Number(body.meetingAutoWeekday);
        if (!Number.isInteger(day) || day < 0 || day > 6) fail(400, 'INVALID_INPUT', '요일을 선택해 주세요.');
        store.putSetting('meetingAutoWeekday', String(day));
      }
      if (body.meetingAutoTime != null) {
        const time = String(body.meetingAutoTime || '');
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail(400, 'INVALID_INPUT', '회의 시간은 HH:mm 형식이어야 합니다.');
        store.putSetting('meetingAutoTime', time);
      }
      sendJson(res, 200, {
        ok: true,
        data: {
          meetingDate: store.setting('meetingDate', ''),
          meetingTime: store.setting('meetingTime', ''),
          meetingAuto: store.setting('meetingAuto') === '1',
          meetingAutoWeekday: autoWeekdayOf(store),
          meetingAutoTime: autoTimeOf(store),
        },
      });
      return;
    }
    const uploadMatch = pathname.match(/^\/admin\/meetings\/([A-Za-z0-9_-]+)\/files$/);
    if (req.method === 'POST' && uploadMatch) {
      requireAdmin(store, req);
      const meeting = store.meeting(uploadMatch[1]);
      if (!meeting || meeting.hidden) fail(404, 'NOT_FOUND', '회의를 찾을 수 없습니다.');
      let bucket = String(req.headers['x-category'] || '');
      try {
        bucket = decodeURIComponent(bucket);
      } catch {
        /* keep raw */
      }
      if (!BUCKETS.includes(bucket)) fail(400, 'INVALID_INPUT', '구분은 본문, 별첨, 규정 중 하나여야 합니다.');
      let department = '';
      if (req.headers['x-department'] !== undefined) {
        try { department = decodeURIComponent(req.headers['x-department']); }
        catch { fail(400, 'INVALID_INPUT', '별첨 자료를 넣을 처를 확인해 주세요.'); }
        if (bucket !== '별첨' || !store.department(department)) fail(400, 'INVALID_INPUT', '별첨 자료를 넣을 부서를 확인해 주세요.');
      }
      const prepared = await prepareMaterial(req);
      const saved = saveMaterial(root, store, meeting, bucket, department, prepared);
      sendJson(res, 200, { ok: true, data: saved });
      return;
    }
    const replaceMatch = pathname.match(/^\/admin\/files\/([A-Za-z0-9_-]+)\/replace$/);
    if (req.method === 'POST' && replaceMatch) {
      requireAdmin(store, req);
      const file = store.file(replaceMatch[1]);
      if (!file || file.deleted) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
      const meeting = store.meeting(file.meeting_id);
      if (!meeting || meeting.hidden) fail(404, 'NOT_FOUND', '회의를 찾을 수 없습니다.');
      const prepared = await prepareMaterial(req, file.name);
      const saved = saveMaterial(root, store, meeting, file.category, file.department, prepared, file);
      sendJson(res, 200, { ok: true, data: saved });
      return;
    }
    const departmentMatch = pathname.match(/^\/admin\/files\/([A-Za-z0-9_-]+)\/department$/);
    if (req.method === 'POST' && departmentMatch) {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      store.tx(() => {
        if (typeof body?.department !== 'string' || !store.department(body.department)) fail(400, 'INVALID_INPUT', '이동할 부서를 확인해 주세요.');
        const file = store.file(departmentMatch[1]);
        const meeting = file && store.meeting(file.meeting_id);
        if (!file || file.deleted || !meeting || meeting.hidden) fail(404, 'NOT_FOUND', '자료를 찾을 수 없습니다.');
        if (file.category !== '별첨') fail(400, 'INVALID_INPUT', '별첨 자료만 처를 이동할 수 있습니다.');
        if (file.department === body.department) return;
        const rel = reserveMaterialPath(store, meeting, file.category, body.department, file.name, file.id);
        const position = store.nextSort(meeting.id, file.category, body.department);
        retireFileAliases(store, file);
        store.moveAttachment(file.id, body.department, rel, position);
        store.putSetting('treeRefreshAt', nowIso());
      });
      sendJson(res, 200, { ok: true, data: { ok: true } });
      return;
    }
    if (req.method === 'POST' && pathname === '/admin/folders/delete') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      const meta = parseDateKey(body.dateKey);
      if (!meta) fail(400, 'INVALID_INPUT', '지울 자료 폴더의 날짜를 선택해 주세요.');
      const targets = store.meetings().filter((meeting) => meeting.date_key === meta.dateKey);
      if (!targets.length) fail(404, 'NOT_FOUND', '자료 폴더를 찾을 수 없습니다.');
      const stamp = nowIso();
      const clearedSchedule = store.setting('meetingDate', '') === meta.dateKey;
      store.tx(() => {
        for (const meeting of targets) {
          for (const file of store.filesFor(meeting.id)) {
            retireFileAliases(store, file);
            const stored = readOriginal(root, file.content_path || file.rel_path);
            if (stored) {
              const trashPath = `.trash/${file.id}${path.extname(file.name).toLowerCase()}`;
              writeOriginal(root, trashPath, stored.bytes);
              // A legacy alias may be removed with its date folder below.
              if (!file.content_path.startsWith('.')) store.db.prepare('UPDATE files SET content_path = ? WHERE id = ?').run(trashPath, file.id);
            }
            store.markFileDeleted(file.id, stamp);
          }
          store.hideMeeting(meeting.id, stamp);
        }
        if (clearedSchedule) {
          store.putSetting('meetingDate', '');
          store.putSetting('meetingTime', '');
        }
        store.putSetting('treeRefreshAt', stamp);
      });
      // This cleanup also holds the writer lock used by server/backup.mjs.
      try {
        store.tx(() => {
          const dir = resolveInside(root, meta.folderDate);
          if (dir) fs.rmSync(dir, { recursive: true, force: true });
        });
      } catch { /* hidden folder stays excluded; retrying cleanup is safe */ }
      sendJson(res, 200, {
        ok: true,
        data: { folderDate: meta.folderDate, dateKey: meta.dateKey, clearedSchedule, memosKept: true },
      });
      return;
    }
    const deleteMatch = pathname.match(/^\/admin\/files\/([A-Za-z0-9_-]+)\/delete$/);
    if (req.method === 'POST' && deleteMatch) {
      requireAdmin(store, req);
      const file = store.file(deleteMatch[1]);
      if (!file || file.deleted) fail(404, 'NOT_FOUND', '파일을 찾을 수 없습니다.');
      const stamp = nowIso();
      store.tx(() => {
        const stored = readOriginal(root, file.content_path || file.rel_path);
        if (stored) {
          const trashPath = `.trash/${file.id}${path.extname(file.name).toLowerCase()}`;
          writeOriginal(root, trashPath, stored.bytes);
          if (!file.content_path.startsWith('.')) store.db.prepare('UPDATE files SET content_path = ? WHERE id = ?').run(trashPath, file.id);
        }
        retireFileAliases(store, file);
        store.markFileDeleted(file.id, stamp);
        store.putSetting('treeRefreshAt', stamp);
      });
      sendJson(res, 200, { ok: true, data: { id: file.id, memosKept: true } });
      return;
    }
    if (req.method === 'POST' && pathname === '/admin/files/order') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8') || '{}');
      const ids = Array.isArray(body.fileIds) ? body.fileIds.map(String) : [];
      const members = new Set(ids);
      store.tx(() => {
        const first = store.file(ids[0] || '');
        if (!first || first.deleted || members.size !== ids.length || store.meeting(first.meeting_id)?.hidden !== 0) {
          fail(400, 'INVALID_INPUT', '정렬할 자료를 확인해 주세요.');
        }
        if (body.department !== undefined && body.department !== first.department) fail(400, 'INVALID_INPUT', '정렬할 처를 확인해 주세요.');
        const files = store.filesFor(first.meeting_id).filter((file) => file.category === first.category && file.department === first.department);
        if (files.length !== ids.length || files.some((file) => !members.has(file.id))) {
          fail(400, 'INVALID_INPUT', '같은 회의와 자료 폴더의 파일 전체를 정렬해 주세요.');
        }
        // Other meetings can share the same dated folder. Only exchange this
        // meeting's positions in that folder, including any gaps between them.
        ids.forEach((id, index) => store.setSort(id, files[index].sort_order));
        store.putSetting('treeRefreshAt', nowIso());
      });
      sendJson(res, 200, { ok: true, data: { ok: true } });
      return;
    }
    const noticeMatch = pathname.match(/^\/admin\/files\/([A-Za-z0-9_-]+)\/change-notice$/);
    if (req.method === 'PUT' && noticeMatch) {
      requireAdmin(store, req);
      const file = store.file(noticeMatch[1]);
      const meeting = file && store.meeting(file.meeting_id);
      if (!file || file.deleted || !meeting || meeting.hidden) fail(404, 'NOT_FOUND', '자료를 찾을 수 없습니다.');
      const body = JSON.parse((await readBody(req, 8192)).toString('utf8') || '{}');
      if (typeof body.enabled !== 'boolean') fail(400, 'INVALID_INPUT', '변경 알림 설정을 확인해 주세요.');
      const notices = fileChangeNotices(store).filter((notice) => notice.fileId !== file.id);
      if (body.enabled) notices.push({ fileId: file.id, path: materialPath(meeting, file) });
      store.putSetting('changeNotices', JSON.stringify(notices));
      sendJson(res, 200, { ok: true, data: { changeNotices: notices } });
      return;
    }
    if (req.method === 'POST' && pathname === '/admin/refresh') {
      requireAdmin(store, req);
      const treeRefreshAt = nowIso();
      store.putSetting('treeRefreshAt', treeRefreshAt);
      sendJson(res, 200, { ok: true, data: { treeRefreshAt } });
      return;
    }
    if (req.method === 'PUT' && pathname === '/admin/tips') {
      requireAdmin(store, req);
      const body = JSON.parse((await readBody(req, 20_000)).toString('utf8') || '{}');
      const tips = Array.isArray(body.usageTips)
        ? body.usageTips.slice(0, 20).map((tip) => [...String(tip).replace(/[\r\n]+/g, '').trim()].slice(0, 160).join('')).filter(Boolean)
        : [];
      store.putSetting('usageTips', JSON.stringify(tips));
      sendJson(res, 200, { ok: true, data: { usageTips: tips } });
      return;
    }
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '요청을 찾을 수 없습니다.' } });
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (error.errcode === 5 || error.errcode === 6) {
      sendJson(res, 503, { ok: false, error: { code: 'SERVER_BUSY', message: '서버에서 자료를 정리하거나 백업하고 있습니다. 잠시 후 다시 시도해 주세요.' } });
      return;
    }
    const status = error.status || 500;
    sendJson(res, status, { ok: false, error: { code: error.code || 'INTERNAL', message: status === 500 ? '서버 오류' : error.message || '서버 오류' } });
  }
}

function publicOfficer(row) {
  return {
    id: row.id,
    position: row.position,
    name: row.name,
    email: row.email,
    employeeNo: row.employee_no,
  };
}

export function startServer() {
  const root = defaultMaterialsDir();
  if (process.env.NODE_ENV === 'production') {
    try {
      fs.mkdirSync(root, { recursive: true });
      fs.accessSync(root, fs.constants.W_OK);
    } catch {
      process.stderr.write(`자료 폴더를 쓸 수 없습니다: ${root}\n운영 환경에서는 임시 폴더로 바꾸지 않습니다.\n`);
      process.exit(1);
    }
  } else {
    ensureRoot(root);
  }
  const server = createApiServer(root);
  try {
    runAuto(server.store, root);
  } catch {
    /* 시작 직후 한 번 실패해도 서버는 연다. */
  }
  const port = Number(process.env.PORT || 8787);
  const timer = setInterval(() => {
    try {
      server.store.pruneExpiredAccess();
      runAuto(server.store, root);
    } catch {
      /* 다음 분에 다시 시도한다. */
    }
  }, 60_000);
  timer.unref?.();
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`depthm ${root}\n`);
  });
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) startServer();
