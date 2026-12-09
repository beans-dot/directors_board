import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { openStore } from './db.mjs';

it('keeps six Korean calendar months of logins and cleans legacy activity on startup', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-31T14:59:59Z') });
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-access-')), 'logs.sqlite');
  let store = openStore(dbPath);
  try {
    const insert = store.db.prepare('INSERT INTO access_log (user_id, name, action, at) VALUES (?, ?, ?, ?)');
    for (const [name, action, at] of [
      ['expired', '로그인', '2026-02-27T14:59:59.999Z'],
      ['boundary', 'admin로그인', '2026-02-27T15:00:00.000Z'],
      ['march', '로그인', '2026-02-28T15:00:00.000Z'],
      ['view', '열람', '2026-08-31T14:00:00.000Z'],
      ['failed', '로그인실패', '2026-08-31T14:00:00.000Z'],
    ]) insert.run(name, name, action, at);
    store.close();
    store = openStore(dbPath);
    const names = () => store.db.prepare('SELECT name FROM access_log ORDER BY id').all().map((row) => row.name);
    assert.deepEqual(names(), ['boundary', 'march']);
    t.mock.timers.tick(1000); // September 1 at 00:00 in Seoul, still August 31 in UTC.
    store.pruneExpiredAccess();
    assert.deepEqual(names(), ['march']);
  } finally { store.close(); }
});

it('counts distinct accounts since midnight in Seoul independently of paged login history', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T14:59:59Z') });
  const store = openStore(':memory:');
  try {
    store.recordLogin('old', '어제', '담당');
    t.mock.timers.tick(1000);
    store.recordLogin('admin', '관리자', '기획처');
    for (let i = 0; i < 101; i++) store.recordLogin('member', '보직자', '교무처');
    const first = store.loginHistory(Number.MAX_SAFE_INTEGER);
    assert.equal(first.todayCount, 2);
    assert.equal(first.entries.length, 100);
    store.recordLogin('new', '추가 접속', '입학처');
    const next = store.loginHistory(first.nextBeforeId);
    assert.deepEqual(next.entries.map((row) => row.name), ['보직자', '관리자', '어제']);
    assert.equal(next.nextBeforeId, null);
    assert.equal(next.todayCount, 3);
  } finally { store.close(); }
});
