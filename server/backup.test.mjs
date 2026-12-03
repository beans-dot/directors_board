import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { backupMaterials } from './backup.mjs';
import { openStore } from './db.mjs';

const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-backup-'));
  const root = path.join(temp, 'materials');
  const dbPath = path.join(temp, 'depthm.sqlite');
  const dest = path.join(temp, 'backups', '한글 백업');
  fs.mkdirSync(root);
  const store = openStore(dbPath);
  const pdf = Buffer.from('%PDF-1.7\ncurrent converted PDF\n%%EOF');
  const original = Buffer.from('original workbook bytes retained exactly');
  const contentPath = '.converted/f_backup/current.pdf';
  const originalPath = '.originals/f_backup/current.xlsx';
  for (const [rel, bytes] of [[contentPath, pdf], [originalPath, original]]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), bytes);
  }
  const stamp = new Date().toISOString();
  store.insertMeeting({ id: 'm_backup', dateKey: '2026-12-03', folderDate: '26.12.03.', time: '10:00', title: '', createdAt: stamp, updatedAt: stamp });
  store.insertFile({ id: 'f_backup', meeting_id: 'm_backup', category: '별첨', name: '자료.pdf', sort_order: 1, rel_path: '26.12.03./별첨/자료.pdf', content_path: contentPath,
    original_path: originalPath, original_name: '자료.xlsx', original_sha256: hash(original), size: pdf.length, sha256: hash(pdf), created_at: stamp, updated_at: stamp });
  t.after(() => {
    store.close();
    const resolved = fs.realpathSync(temp);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^depthm-backup-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return { temp, root, dbPath, dest, store, pdf, original, contentPath, originalPath };
}

test('copies one committed WAL snapshot with the exact PDF and original generations', (t) => {
  const data = fixture(t);
  assert.equal(data.store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.ok(fs.statSync(`${data.dbPath}-wal`).size > 0);
  let copiedAfterSnapshot = false;
  const saved = backupMaterials(data, { copyMaterials(source, target) {
    assert.ok(fs.existsSync(path.join(data.dest, 'depthm.sqlite')));
    assert.ok(fs.existsSync(path.join(data.dest, '.incomplete')));
    copiedAfterSnapshot = true;
    fs.cpSync(source, target, { recursive: true });
  } });
  assert.equal(copiedAfterSnapshot, true);
  assert.equal(saved.dest, fs.realpathSync(data.dest));
  assert.equal(fs.existsSync(path.join(saved.dest, '.incomplete')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(saved.dest, 'backup.json'))).version, 1);
  const snapshot = new DatabaseSync(saved.dbPath, { readOnly: true });
  try {
    const file = snapshot.prepare('SELECT * FROM files WHERE id = ?').get('f_backup');
    assert.equal(file.name, '자료.pdf');
    assert.equal(hash(fs.readFileSync(path.join(saved.root, file.content_path))), file.sha256);
    assert.equal(hash(fs.readFileSync(path.join(saved.root, file.original_path))), file.original_sha256);
    assert.deepEqual(fs.readFileSync(path.join(saved.root, file.original_path)), data.original);
    assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { snapshot.close(); }
});

test('blocks a separate writer process for the whole copy while allowing committed WAL reads', (t) => {
  const data = fixture(t);
  let probe;
  backupMaterials(data, { copyMaterials(source, target) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 100');
      const row = db.prepare('SELECT sha256 FROM files WHERE id = ?').get('f_backup');
      const started = Date.now();
      let acquired = false;
      let message = '';
      try {
        db.exec('BEGIN IMMEDIATE');
        acquired = true;
        db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run('writer_probe','changed');
        db.exec('COMMIT');
      } catch (error) { message = error.message; }
      const elapsed = Date.now() - started;
      db.close();
      process.stdout.write(JSON.stringify({ acquired, message, elapsed, sha256: row.sha256 }));
    `, data.dbPath], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(child.status, 0, child.stderr);
    probe = JSON.parse(child.stdout);
    assert.equal(probe.acquired, false);
    assert.match(probe.message, /locked|busy/i);
    assert.ok(probe.elapsed >= 75, JSON.stringify(probe));
    assert.equal(probe.sha256, hash(data.pdf));
    assert.equal(data.store.setting('writer_probe', ''), '');
    fs.cpSync(source, target, { recursive: true });
  } });
  assert.ok(probe);
  data.store.tx(() => data.store.putSetting('after_backup', 'writable'));
  assert.equal(data.store.setting('after_backup'), 'writable');
  assert.equal(data.store.setting('writer_probe', ''), '');
});

test('removes a failed partial backup, preserves source bytes and metadata, and releases its writer lock', (t) => {
  const data = fixture(t);
  const before = { ...data.store.file('f_backup') };
  assert.throws(() => backupMaterials(data, { copyMaterials(source, target) {
    fs.mkdirSync(target);
    fs.copyFileSync(path.join(source, data.contentPath), path.join(target, 'partial.pdf'));
    throw new Error('injected copy failure');
  } }), /injected copy failure/);
  assert.equal(fs.existsSync(data.dest), false);
  assert.deepEqual({ ...data.store.file('f_backup') }, before);
  assert.deepEqual(fs.readFileSync(path.join(data.root, data.contentPath)), data.pdf);
  assert.deepEqual(fs.readFileSync(path.join(data.root, data.originalPath)), data.original);
  data.store.tx(() => data.store.putSetting('after_failure', 'writable'));
  assert.equal(data.store.setting('after_failure'), 'writable');
  assert.ok(fs.existsSync(backupMaterials(data).dbPath), 'the same destination can be retried after cleanup');
});

test('never replaces an existing backup destination', (t) => {
  const data = fixture(t);
  fs.mkdirSync(data.dest, { recursive: true });
  fs.writeFileSync(path.join(data.dest, 'keep.txt'), 'existing backup');
  assert.throws(() => backupMaterials(data), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(data.dest), ['keep.txt']);
  assert.equal(fs.readFileSync(path.join(data.dest, 'keep.txt'), 'utf8'), 'existing backup');
});

test('rejects destinations inside the materials tree or containing the source', (t) => {
  const data = fixture(t);
  assert.throws(() => backupMaterials({ ...data, dest: path.join(data.root, 'backup') }), /자료 폴더 밖/);
  assert.equal(fs.existsSync(path.join(data.root, 'backup')), false);
  assert.throws(() => backupMaterials({ ...data, dest: data.temp }), /분리/);
  assert.deepEqual(fs.readFileSync(path.join(data.root, data.originalPath)), data.original);
});
