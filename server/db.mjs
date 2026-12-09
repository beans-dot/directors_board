import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DEPARTMENTS, departmentFromName, validDepartmentName } from './fileOrder.mjs';
import { todayKey } from './holiday.mjs';

// Password/lock columns and table remain inert for compatibility with existing DBs
// and deployment rollback. Login only uses the selected account and session.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS officers (
  id TEXT PRIMARY KEY,
  position TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  employee_no TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0,
  session_version INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  session_version INTEGER NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0,
  admin_tag TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL,
  folder_date TEXT NOT NULL,
  time TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  category TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  rel_path TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  page INTEGER NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  w REAL NOT NULL,
  h REAL NOT NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  ink_json TEXT NOT NULL,
  color TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memos_user_file ON memos(user_id, file_id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  position TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS access_log_at ON access_log(at);
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  fails INTEGER NOT NULL,
  locked_until INTEGER NOT NULL
);
`;

export function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function ensureOfficerSort(db) {
  const columns = db.prepare('PRAGMA table_info(officers)').all();
  if (columns.some((column) => column.name === 'sort_order')) return;
  db.exec('ALTER TABLE officers ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  const rows = db.prepare('SELECT id FROM officers ORDER BY position, name').all();
  const update = db.prepare('UPDATE officers SET sort_order = ? WHERE id = ?');
  rows.forEach((row, index) => update.run(index + 1, row.id));
}

function ensureOriginalFiles(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(files)').all().map((column) => column.name));
  for (const name of ['content_path', 'original_path', 'original_name', 'original_sha256']) {
    if (!columns.has(name)) db.exec(`ALTER TABLE files ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
  }
}

function ensureAttachmentDepartments(store) {
  store.tx(() => {
    const db = store.db;
    const newCatalog = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachment_departments'").get();
    if (newCatalog) {
      db.exec(`CREATE TABLE attachment_departments (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, sort_order INTEGER NOT NULL
      )`);
      for (const { id, name } of DEFAULT_DEPARTMENTS) store.addDepartment(id, name);
    }
    if (!db.prepare('PRAGMA table_info(files)').all().some((column) => column.name === 'department')) {
      db.exec("ALTER TABLE files ADD COLUMN department TEXT NOT NULL DEFAULT ''");
    }
    db.exec(`CREATE INDEX IF NOT EXISTS files_content_path ON files(content_path);
      CREATE INDEX IF NOT EXISTS active_attachment_names ON files(department, name)
        WHERE category = '별첨' AND deleted = 0;`);
    // Keep the previous meeting and file order within each new department.
    // Leave physical paths and IDs intact so older downloads and memos still work.
    const rows = db.prepare(`SELECT f.id, f.name, f.meeting_id, m.date_key FROM files f JOIN meetings m ON m.id = f.meeting_id
      WHERE f.category = '별첨' AND f.department = ''
      ORDER BY m.date_key, m.hidden, m.time, m.created_at, m.rowid, f.sort_order, f.name, f.rowid`).all();
    const update = db.prepare('UPDATE files SET department = ?, sort_order = ? WHERE id = ?');
    const positions = new Map();
    const departments = store.departments();
    for (const row of rows) {
      const department = departmentFromName(row.name, departments) || '기타';
      const key = row.date_key + '/' + department;
      const position = positions.get(key) ?? store.nextSort(row.meeting_id, '별첨', department);
      update.run(department, position, row.id);
      positions.set(key, position + 1);
    }
    const missing = db.prepare(`SELECT DISTINCT f.department AS id FROM files f JOIN meetings m ON m.id = f.meeting_id
      LEFT JOIN attachment_departments d ON d.id = f.department
      WHERE f.category = '별첨' AND f.deleted = 0 AND m.hidden = 0 AND d.id IS NULL ORDER BY f.department`).all();
    for (const { id } of missing) {
      const base = validDepartmentName(id) ? id : '기존 부서';
      let name = base;
      for (let suffix = 2; store.departmentByName(name); suffix++) name = `${base} (${suffix})`;
      store.addDepartment(id, name);
    }
    if (newCatalog || rows.length || missing.length) store.putSetting('treeRefreshAt', new Date().toISOString());
  });
}

export function openStore(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  ensureOfficerSort(db);
  ensureOriginalFiles(db);
  const store = new Store(db);
  db.exec("DELETE FROM access_log WHERE action NOT IN ('로그인', 'admin로그인')");
  store.pruneExpiredAccess();
  ensureAttachmentDepartments(store);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {
    /* Windows does not use POSIX modes. */
  }
  return store;
}

export class Store {
  constructor(db) {
    this.db = db;
  }

  close() {
    this.db.close();
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already closed */
      }
      throw error;
    }
  }

  setting(key, fallback = '') {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  putSetting(key, value) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }

  recordLogin(userId, name, position) {
    this.db
      .prepare('INSERT INTO access_log (user_id, name, position, action, at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, name, position, userId === 'admin' ? 'admin로그인' : '로그인', new Date().toISOString());
  }

  pruneExpiredAccess(now = new Date()) {
    const today = todayKey(now);
    if (today === this.accessPrunedDay) return;
    // Keep the entire cutoff date in Korea. Clamp month ends (e.g. Aug 31 → Feb 28/29).
    this.db.prepare(`DELETE FROM access_log
      WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-6 months', 'floor', '-9 hours')`).run(today);
    this.accessPrunedDay = today;
  }

  loginHistory(beforeId) {
    this.pruneExpiredAccess();
    const limit = 100;
    const rows = this.db.prepare(`SELECT id, name, position, at FROM access_log
      WHERE id < ? ORDER BY id DESC LIMIT ?`).all(beforeId, limit + 1);
    const entries = rows.slice(0, limit);
    const { count } = this.db.prepare(`SELECT COUNT(DISTINCT user_id) AS count FROM access_log
      WHERE at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-9 hours')`).get(todayKey());
    return { entries, todayCount: count, nextBeforeId: rows.length > limit ? entries.at(-1).id : null };
  }

  recentLogs(limit = 200) {
    return this.db
      .prepare('SELECT user_id, name, position, action, target, at FROM access_log ORDER BY id DESC LIMIT ?')
      .all(limit);
  }

  deviceRows() {
    return this.db
      .prepare(
        `SELECT user_id AS deviceId, name, position,
                MIN(at) AS firstSeen, MAX(at) AS lastSeen,
                '' AS browser,
                CASE WHEN user_id = 'admin' THEN '예' ELSE '' END AS admin
         FROM access_log GROUP BY user_id ORDER BY lastSeen DESC LIMIT 100`,
      )
      .all();
  }

  officer(id) {
    return this.db.prepare('SELECT * FROM officers WHERE id = ?').get(id) || null;
  }

  roster() {
    return this.db
      .prepare("SELECT id, position, name FROM officers WHERE active = 1 AND name <> '' AND position <> '' ORDER BY sort_order, position, name")
      .all();
  }

  officersAdmin() {
    return this.db
      .prepare('SELECT id, position, name, email, employee_no, must_change, active FROM officers WHERE active = 1 ORDER BY sort_order, position, name')
      .all();
  }

  saveOfficer(row) {
    this.db
      .prepare(
        `INSERT INTO officers (id, position, name, email, employee_no, password_hash, must_change, session_version, active, sort_order, created_at, updated_at)
         VALUES (@id, @position, @name, @email, @employee_no, @password_hash, @must_change, @session_version, @active, @sort_order, @created_at, @updated_at)
         ON CONFLICT(id) DO UPDATE SET
           position = excluded.position,
           name = excluded.name,
           email = excluded.email,
           employee_no = excluded.employee_no,
           password_hash = excluded.password_hash,
           must_change = excluded.must_change,
           session_version = excluded.session_version,
           active = excluded.active,
           sort_order = excluded.sort_order,
           updated_at = excluded.updated_at`,
      )
      .run(row);
  }

  deactivateMissing(ids) {
    if (!ids.length) {
      this.db.prepare('UPDATE officers SET active = 0').run();
      return;
    }
    const marks = ids.map(() => '?').join(',');
    this.db.prepare(`UPDATE officers SET active = 0 WHERE id NOT IN (${marks})`).run(...ids);
  }

  dropSessions(userId) {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  putSession(row) {
    this.db
      .prepare(
        'INSERT INTO sessions (token_hash, user_id, role, session_version, must_change, admin_tag, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(row.tokenHash, row.userId, row.role, row.sessionVersion, 0, row.adminTag || '', row.expiresAt, row.createdAt);
  }

  session(tokenHash) {
    return this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash) || null;
  }

  deleteSession(tokenHash) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  touchSession(tokenHash, expiresAt) {
    this.db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(expiresAt, tokenHash);
  }

  dropAdminSessions() {
    this.db.prepare("DELETE FROM sessions WHERE role = 'admin'").run();
  }

  meetings() {
    return this.db.prepare('SELECT * FROM meetings WHERE hidden = 0 ORDER BY date_key, time, created_at').all();
  }

  meeting(id) {
    return this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) || null;
  }

  meetingByPath(relPath) {
    return this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(relPath) || null;
  }

  insertMeeting(row) {
    this.db
      .prepare(
        'INSERT INTO meetings (id, date_key, folder_date, time, title, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      )
      .run(row.id, row.dateKey, row.folderDate, row.time, row.title || '', row.createdAt, row.updatedAt);
  }

  updateMeeting(id, fields) {
    this.db
      .prepare('UPDATE meetings SET time = ?, title = ?, updated_at = ? WHERE id = ? AND hidden = 0')
      .run(fields.time, fields.title, fields.updatedAt, id);
  }

  hideMeeting(id, updatedAt) {
    this.db.prepare('UPDATE meetings SET hidden = 1, updated_at = ? WHERE id = ? AND hidden = 0').run(updatedAt, id);
  }

  filesFor(meetingId, includeDeleted = false) {
    const sql = includeDeleted
      ? 'SELECT * FROM files WHERE meeting_id = ? ORDER BY sort_order, name'
      : 'SELECT * FROM files WHERE meeting_id = ? AND deleted = 0 ORDER BY sort_order, name';
    return this.db.prepare(sql).all(meetingId);
  }

  file(id) {
    return this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) || null;
  }

  fileByPath(rel) {
    return this.db.prepare('SELECT * FROM files WHERE rel_path = ?').get(rel) || null;
  }

  hasLegacySource(rel) {
    return Boolean(this.db.prepare(`SELECT 1 FROM files WHERE content_path = ?
      OR (content_path = '' AND rel_path = ?) LIMIT 1`).get(rel, rel));
  }

  departments() {
    return this.db.prepare('SELECT id, name FROM attachment_departments ORDER BY sort_order, rowid').all();
  }

  department(id) {
    return this.db.prepare('SELECT id, name FROM attachment_departments WHERE id = ?').get(id);
  }

  departmentByName(name) {
    return this.db.prepare('SELECT id, name FROM attachment_departments WHERE name = ?').get(name);
  }

  addDepartment(id, name) {
    this.db.prepare(`INSERT INTO attachment_departments (id, name, sort_order)
      SELECT ?, ?, COALESCE(MAX(sort_order), 0) + 1 FROM attachment_departments`).run(id, name);
    return id;
  }

  renameDepartment(id, name) {
    this.db.prepare('UPDATE attachment_departments SET name = ? WHERE id = ?').run(name, id);
  }

  setDepartmentOrder(ids) {
    const update = this.db.prepare('UPDATE attachment_departments SET sort_order = ? WHERE id = ?');
    ids.forEach((id, index) => update.run(index + 1, id));
  }

  departmentHasFiles(id) {
    return !!this.db.prepare(`SELECT 1 FROM files f JOIN meetings m ON m.id = f.meeting_id
      WHERE f.category = '별첨' AND f.department = ? AND f.deleted = 0 AND m.hidden = 0 LIMIT 1`).get(id);
  }

  deleteDepartment(id) {
    this.db.prepare('DELETE FROM attachment_departments WHERE id = ?').run(id);
  }

  inferDepartment(filename) {
    return departmentFromName(filename, this.departments()) ||
      this.department('기타')?.id || this.departmentByName('기타')?.id || this.addDepartment('기타', '기타');
  }

  attachmentWithName(dateKey, department, name, exceptId) {
    return this.db.prepare(`SELECT f.id FROM files f JOIN meetings m ON m.id = f.meeting_id
      WHERE m.date_key = ? AND m.hidden = 0 AND f.category = '별첨' AND f.department = ?
      AND f.name = ? AND f.deleted = 0 AND f.id <> ? LIMIT 1`).get(dateKey, department, name, exceptId);
  }

  attachmentNumbers() {
    const rows = this.db.prepare(`SELECT f.id, ROW_NUMBER() OVER (
      PARTITION BY m.date_key, f.department ORDER BY f.sort_order, f.rowid
    ) AS number FROM files f JOIN meetings m ON m.id = f.meeting_id
      WHERE f.category = '별첨' AND f.deleted = 0 AND m.hidden = 0`).all();
    return new Map(rows.map((row) => [row.id, row.number]));
  }

  nextSort(meetingId, category, department = '') {
    if (category === '별첨') {
      const row = this.db.prepare(`SELECT COALESCE(MAX(f.sort_order), 0) AS n FROM files f
        JOIN meetings m ON m.id = f.meeting_id WHERE m.date_key = (SELECT date_key FROM meetings WHERE id = ?)
        AND m.hidden = 0 AND f.category = '별첨' AND f.department = ? AND f.deleted = 0`).get(meetingId, department);
      return row.n + 1;
    }
    const row = this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS n FROM files WHERE meeting_id = ? AND category = ? AND deleted = 0').get(meetingId, category);
    return Number(row?.n || 0) + 1;
  }

  insertFile(row) {
    this.db
      .prepare(
        `INSERT INTO files (id, meeting_id, category, department, name, sort_order, rel_path, size, sha256, deleted, created_at, updated_at, content_path, original_path, original_name, original_sha256)
         VALUES (@id, @meeting_id, @category, @department, @name, @sort_order, @rel_path, @size, @sha256, 0, @created_at, @updated_at, @content_path, @original_path, @original_name, @original_sha256)`,
      )
      .run({ content_path: '', original_path: '', original_name: '', original_sha256: '', ...row,
        department: row.category === '별첨' ? row.department || this.inferDepartment(row.name) : '' });
  }

  updateFileBytes(id, fields) {
    this.db
      .prepare('UPDATE files SET name = ?, rel_path = ?, size = ?, sha256 = ?, updated_at = ?, content_path = ?, original_path = ?, original_name = ?, original_sha256 = ?, deleted = 0 WHERE id = ?')
      .run(fields.name, fields.relPath, fields.size, fields.sha256, fields.updatedAt, fields.contentPath || '', fields.originalPath || '', fields.originalName || '', fields.originalSha256 || '', id);
  }

  moveAttachment(id, department, relPath, position) {
    // Legacy files still read bytes from their original date-folder alias.
    this.db.prepare(`UPDATE files SET department = ?, sort_order = ?,
      content_path = COALESCE(NULLIF(content_path, ''), rel_path), rel_path = ? WHERE id = ?`)
      .run(department, position, relPath, id);
  }

  retireDeletedPath(rel) {
    this.db.prepare(`UPDATE files SET content_path = COALESCE(NULLIF(content_path, ''), rel_path),
      rel_path = '.trash/' || id || '.pdf' WHERE rel_path = ? AND deleted = 1`).run(rel);
  }

  markFileDeleted(id, updatedAt) {
    this.db.prepare('UPDATE files SET deleted = 1, updated_at = ? WHERE id = ?').run(updatedAt, id);
  }

  setSort(id, sortOrder) {
    this.db.prepare('UPDATE files SET sort_order = ? WHERE id = ?').run(sortOrder, id);
  }

  memo(id, userId) {
    return this.db.prepare('SELECT * FROM memos WHERE id = ? AND user_id = ?').get(id, userId) || null;
  }

  memosFor(userId, fileId) {
    return this.db.prepare('SELECT * FROM memos WHERE user_id = ? AND file_id = ? ORDER BY created_at, id').all(userId, fileId);
  }

  insertMemo(row) {
    this.db
      .prepare(
        `INSERT INTO memos (id, user_id, meeting_id, file_id, page, x, y, w, h, type, content, ink_json, color, status, version, created_at, updated_at)
         VALUES (@id, @user_id, @meeting_id, @file_id, @page, @x, @y, @w, @h, @type, @content, @ink_json, @color, @status, @version, @created_at, @updated_at)`,
      )
      .run(row);
  }

  updateMemo(row) {
    this.db
      .prepare(
        `UPDATE memos SET page=@page, x=@x, y=@y, w=@w, h=@h, type=@type, content=@content, ink_json=@ink_json, color=@color, status=@status, version=@version, updated_at=@updated_at
         WHERE id=@id AND user_id=@user_id`,
      )
      .run({
        page: row.page,
        x: row.x,
        y: row.y,
        w: row.w,
        h: row.h,
        type: row.type,
        content: row.content,
        ink_json: row.ink_json,
        color: row.color,
        status: row.status,
        version: row.version,
        updated_at: row.updated_at,
        id: row.id,
        user_id: row.user_id,
      });
  }
}
