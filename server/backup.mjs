import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defaultDbPath, defaultMaterialsDir } from './materials.mjs';

function inside(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * All application filesystem mutations must occur inside the same database's
 * BEGIN IMMEDIATE transaction. Holding its writer lock keeps this snapshot and
 * the subsequent material copy at one version while ordinary WAL readers work.
 */
export function backupMaterials({ root, dbPath, dest }, options = {}) {
  const sourceRoot = fs.realpathSync(path.resolve(root));
  const sourceDb = fs.realpathSync(path.resolve(dbPath));
  if (!fs.statSync(sourceRoot).isDirectory() || !fs.statSync(sourceDb).isFile()) throw new Error('자료 폴더와 데이터베이스 파일을 확인해 주세요.');
  const requestedDest = path.resolve(dest);
  if (inside(sourceRoot, requestedDest)) throw new Error('백업 위치는 자료 폴더 밖으로 지정해 주세요.');
  fs.mkdirSync(path.dirname(requestedDest), { recursive: true });
  const destination = path.join(fs.realpathSync(path.dirname(requestedDest)), path.basename(requestedDest));
  if (inside(sourceRoot, destination) || inside(destination, sourceRoot) || inside(destination, sourceDb)) {
    throw new Error('백업 위치는 원본 자료와 데이터베이스가 있는 위치와 분리해 주세요.');
  }

  const marker = path.join(destination, '.incomplete');
  const snapshotPath = path.join(destination, 'depthm.sqlite');
  const materialsPath = path.join(destination, 'materials');
  const copyMaterials = options.copyMaterials || ((source, target) => fs.cpSync(source, target, { recursive: true }));
  const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  let lockDb;
  let snapshotDb;
  let locked = false;
  let created = false;
  try {
    // Exclusive creation prevents two backups from replacing the same destination.
    fs.mkdirSync(destination, { mode: 0o700 });
    created = true;
    fs.writeFileSync(marker, '백업 진행 중입니다. 이 표시가 남아 있으면 완성된 백업이 아닙니다.\n', { mode: 0o600, flag: 'wx' });
    lockDb = new DatabaseSync(sourceDb);
    lockDb.exec(`PRAGMA busy_timeout = ${Number.isSafeInteger(lockTimeoutMs) && lockTimeoutMs >= 0 ? lockTimeoutMs : 5000}`);
    lockDb.exec('BEGIN IMMEDIATE');
    locked = true;

    // VACUUM cannot run on the connection that holds a transaction. A separate
    // read-only connection can read the committed WAL snapshot under this lock.
    snapshotDb = new DatabaseSync(sourceDb, { readOnly: true });
    snapshotDb.prepare('VACUUM INTO ?').run(snapshotPath);
    snapshotDb.close();
    snapshotDb = undefined;
    fs.chmodSync(snapshotPath, 0o600);
    copyMaterials(sourceRoot, materialsPath);
    fs.writeFileSync(path.join(destination, 'backup.json'), JSON.stringify({ version: 1, completedAt: new Date().toISOString(), database: 'depthm.sqlite', materials: 'materials' }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    lockDb.exec('COMMIT');
    locked = false;
    fs.unlinkSync(marker);
    return { dest: destination, dbPath: snapshotPath, root: materialsPath };
  } catch (error) {
    // Only remove the absolute, explicitly reserved destination from this call.
    // Refuse cleanup if its filesystem identity has changed to a symlink/junction.
    if (created) {
      try {
        const resolved = fs.realpathSync(destination);
        if (resolved !== destination || inside(sourceRoot, resolved) || inside(resolved, sourceRoot) || inside(resolved, sourceDb)) {
          throw new Error('백업 정리 경로를 확인할 수 없습니다.');
        }
        fs.rmSync(destination, { recursive: true, force: true });
      } catch {
        error.incompletePath = destination;
      }
    }
    throw error;
  } finally {
    try { snapshotDb?.close(); } catch { /* retain the original backup error */ }
    if (locked) {
      try { lockDb.exec('ROLLBACK'); } catch { /* closing also releases the lock */ }
    }
    lockDb?.close();
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const root = defaultMaterialsDir();
    const dbPath = defaultDbPath(root);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.resolve(process.argv[2] || path.join(path.dirname(dbPath), 'backups', stamp));
    const saved = backupMaterials({ root, dbPath, dest });
    process.stdout.write(`backup ${saved.dest}\n`);
  } catch (error) {
    process.stderr.write(`백업 실패: ${error.message}${error.incompletePath ? ` (미완성 백업: ${error.incompletePath})` : ''}\n`);
    process.exitCode = 1;
  }
}
