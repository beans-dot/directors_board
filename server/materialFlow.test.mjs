import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from './api.mjs';
import { DatabaseSync } from 'node:sqlite';

async function start(root) {
  const server = createApiServer(root, { dbPath: path.join(root, '.depthm.sqlite') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'X-Depthm-Request': '1' } });
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const request = async (method, url, body, auth = cookie) => {
    const response = await fetch(`${base}${url}`, { method, headers: {
      'Content-Type': 'application/json', 'X-Depthm-Request': '1', Cookie: auth,
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  const upload = async (meetingId, name, category = '별첨', replaceId, department) => {
    const response = await fetch(`${base}/admin/${replaceId ? `files/${replaceId}/replace` : `meetings/${meetingId}/files`}`, {
      method: 'POST', headers: { 'X-Depthm-Request': '1', Cookie: cookie,
        'X-Category': encodeURIComponent(category), 'X-File-Name': encodeURIComponent(name),
        ...(department ? { 'X-Department': encodeURIComponent(department) } : {}) },
      body: Buffer.from('%PDF-1.4\nfixture'),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.data.id;
  };
  return { server, request, upload, cookie };
}

async function attachmentFolders(app, meetingId) {
  const tree = await app.request('GET', '/tree');
  assert.equal(tree.status, 200);
  const meeting = tree.data.folders.find((folder) => folder.id === meetingId);
  return meeting.children.find((node) => node.name === '별첨')?.children || [];
}

function assertNumberedFiles(folder, expectedIds) {
  assert.equal(folder.kind, 'folder');
  assert.deepEqual(folder.children.map((file) => file.id), expectedIds);
  assert.deepEqual(folder.children.map((file) => file.attachmentNumber), expectedIds.map((_, index) => index + 1));
}

const defaultDepartments = [
  { id: '기획', name: '기획처' }, { id: '교무', name: '교무처' },
  { id: '입학', name: '입학홍보처' }, { id: '산학', name: '산학협력처' },
  { id: '학생', name: '학생취업처' }, { id: '행정', name: '행정지원처' },
];

it('seeds the department catalog once and restricts department changes to administrators', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-departments-'));
  let app = await start(root);
  const catalog = async () => (await app.request('GET', '/admin/home')).data.settings.attachmentDepartments;
  const collection = '/admin/departments';
  const planning = collection + '/' + encodeURIComponent('기획');
  try {
    assert.deepEqual(await catalog(), defaultDepartments);
    await app.request('PUT', '/admin/officers', { officers: [{ id: 'user_dept111', name: '담당자', position: '처장' }] });
    const login = await fetch(`http://127.0.0.1:${app.server.address().port}/login`, { method: 'POST',
      headers: { 'X-Depthm-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ officerId: 'user_dept111' }) });
    assert.equal(login.status, 200);
    const userCookie = login.headers.get('set-cookie').split(';')[0];
    for (const [method, url, body] of [
      ['POST', collection, { name: '연구지원처' }], ['PATCH', planning, { name: '전략기획처' }], ['DELETE', planning],
      ['PUT', collection + '/order', { departmentIds: [], previousDepartmentIds: [] }],
    ]) {
      assert.equal((await app.request(method, url, body, '')).status, 401);
      assert.equal((await app.request(method, url, body, userCookie)).status, 403);
    }
    assert.equal((await app.request('POST', collection, { name: '   ' })).status, 400);
    assert.equal((await app.request('POST', collection, { name: '기획처' })).status, 409);
    assert.equal((await app.request('PATCH', planning, { name: '교무처' })).status, 409);
    assert.deepEqual(await catalog(), defaultDepartments);
    const deleted = await app.request('DELETE', planning);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.data.attachmentDepartments, defaultDepartments.slice(1));
    await new Promise((resolve) => app.server.close(resolve));
    app = await start(root);
    assert.deepEqual(await catalog(), defaultDepartments.slice(1));
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('saves attachment department order across meetings and restarts without changing numbered files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-department-order-'));
  let app = await start(root);
  const saveOrder = (previousDepartmentIds, departmentIds) =>
    app.request('PUT', '/admin/departments/order', { previousDepartmentIds, departmentIds });
  const catalog = async () => (await app.request('GET', '/admin/home')).data.settings.attachmentDepartments;
  try {
    const original = defaultDepartments.map(({ id }) => id);
    const department = await app.request('POST', '/admin/departments', { name: '국제협력실' });
    const custom = department.data.attachmentDepartments.at(-1).id;
    const previous = [...original, custom];
    const next = [custom, ...original.slice(1), original[0]];
    assert.equal((await saveOrder(original, original.toReversed())).status, 409);
    for (const invalid of [previous.slice(1), [...original, '없는 부서'], [...original, original[0]], [123], null]) {
      assert.equal((await saveOrder(previous, invalid)).status, 400);
    }
    assert.deepEqual((await catalog()).map(({ id }) => id), previous);

    const dates = ['2026-11-23', '2026-11-30'];
    const meetings = [];
    for (const dateKey of dates) {
      const meeting = (await app.request('POST', '/admin/meetings', { dateKey, time: '10:00' })).data.folderId;
      const first = await app.upload(meeting, '[기획] 첫 자료.pdf');
      const second = await app.upload(meeting, '[기획] 둘째 자료.pdf');
      const international = await app.upload(meeting, '자료.pdf', '별첨', undefined, custom);
      meetings.push({ meeting, first, second, international });
    }
    const formerTreeVersion = (await app.request('GET', '/pulse')).data.treeRefreshAt;
    const saved = await saveOrder(previous, next);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.attachmentDepartments.map(({ id }) => id), next);
    assert.notEqual((await app.request('GET', '/pulse')).data.treeRefreshAt, formerTreeVersion);
    assert.equal((await saveOrder(previous, previous.toReversed())).status, 409);
    const added = await app.request('POST', '/admin/departments', { name: '시설관리팀' });
    const appended = added.data.attachmentDepartments.at(-1);
    assert.equal(appended.name, '시설관리팀');
    assert.equal((await app.request('DELETE', '/admin/departments/' + appended.id)).status, 200);
    assert.equal((await saveOrder([...next, appended.id], [appended.id, ...next])).status, 409);

    await new Promise((resolve) => app.server.close(resolve));
    app = await start(root);
    assert.deepEqual(await catalog(), saved.data.attachmentDepartments);
    for (const { meeting, first, second, international } of meetings) {
      const folders = await attachmentFolders(app, meeting);
      assert.deepEqual(folders.map(({ departmentId }) => departmentId), [custom, original[0]]);
      assertNumberedFiles(folders[0], [international]);
      assertNumberedFiles(folders[1], [first, second]);
    }
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('numbers uploads within their department and persists the new order after a drag, append, delete and restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-order-flow-'));
  let app = await start(root);
  try {
    const meeting = await app.request('POST', '/admin/meetings', { dateKey: '2026-11-23', time: '10:00' });
    const id = meeting.data.folderId;
    assert.deepEqual(await attachmentFolders(app, id), []);
    const student = await app.upload(id, '[학생처] 명단.pdf');
    const first = await app.upload(id, '[교무처 별첨10] 평가.pdf');
    const second = await app.upload(id, '[교무처 별첨2] 평가.pdf');
    const third = await app.upload(id, '[입학] 공동자료.pdf', '별첨', undefined, '교무');
    const other = await app.upload(id, '회의록.pdf');
    const folders = await attachmentFolders(app, id);
    assert.deepEqual(folders.map((folder) => folder.name).sort(), ['교무처', '학생취업처', '기타'].sort());
    const education = folders.find((folder) => folder.departmentId === '교무');
    assertNumberedFiles(education, [first, second, third]);
    assert.deepEqual(education.children.map((file) => file.name), ['[교무처 별첨10] 평가.pdf', '[교무처 별첨2] 평가.pdf', '[입학] 공동자료.pdf']);
    assertNumberedFiles(folders.find((folder) => folder.departmentId === '학생'), [student]);
    assertNumberedFiles(folders.find((folder) => folder.departmentId === '기타'), [other]);
    const home = await app.request('GET', '/admin/home');
    assert.equal(home.data.settings.meetings.find((item) => item.id === id).files.find((file) => file.id === third).department, '교무');
    const reorder = (fileIds) => app.request('POST', '/admin/files/order', { fileIds, department: '교무' });
    for (const invalid of [[third, third, first], [third, first], [student, second, first]]) {
      assert.equal((await reorder(invalid)).status, 400);
    }
    assert.equal((await reorder([third, second, first])).status, 200);
    const added = await app.upload(id, '[교무처 별첨1] 추가.pdf');
    assertNumberedFiles((await attachmentFolders(app, id)).find((folder) => folder.departmentId === '교무'), [third, second, first, added]);
    await app.upload(id, '[행정] 교체한 제목.pdf', '별첨', third);
    assert.equal((await app.request('POST', `/admin/files/${second}/delete`)).status, 200);
    assert.equal((await app.request('POST', `/admin/files/${other}/delete`)).status, 200);
    await new Promise((resolve) => app.server.close(resolve));
    app = await start(root);
    const after = await attachmentFolders(app, id);
    assert.deepEqual(after.map((folder) => folder.name).sort(), ['교무처', '학생취업처'].sort());
    assertNumberedFiles(after.find((folder) => folder.departmentId === '교무'), [third, first, added]);
    assertNumberedFiles(after.find((folder) => folder.departmentId === '학생'), [student]);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('numbers a shared date folder across meetings but restricts reordering to the selected meeting and department', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-shared-date-'));
  const app = await start(root);
  try {
    const dateKey = '2026-11-23';
    const firstMeeting = (await app.request('POST', '/admin/meetings', { dateKey, time: '09:00' })).data.folderId;
    const secondMeeting = (await app.request('POST', '/admin/meetings', { dateKey, time: '13:00' })).data.folderId;
    const one = await app.upload(firstMeeting, '[행정] 첫째.pdf');
    const two = await app.upload(secondMeeting, '[행정] 둘째.pdf');
    const three = await app.upload(firstMeeting, '[행정] 셋째.pdf');
    const fourth = await app.upload(secondMeeting, '[행정] 넷째.pdf');
    const tree = await app.request('GET', '/tree');
    const sharedId = tree.data.folders.find((folder) => folder.dateKey === dateKey).id;
    assertNumberedFiles((await attachmentFolders(app, sharedId))[0], [one, two, three, fourth]);
    assert.equal((await app.request('POST', '/admin/files/order', { fileIds: [three, two, one] })).status, 400);
    assert.equal((await app.request('POST', '/admin/files/order', { fileIds: [three, one] })).status, 200);
    assertNumberedFiles((await attachmentFolders(app, sharedId))[0], [three, two, one, fourth]);
    const home = await app.request('GET', '/admin/home');
    const adminNumbers = home.data.settings.meetings.flatMap((meeting) => meeting.files)
      .map((file) => [file.id, file.attachmentNumber]).sort();
    assert.deepEqual(adminNumbers, [[three, 1], [two, 2], [one, 3], [fourth, 4]].sort());
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('saves change notices for all sessions, survives restart and follows replacements and deletions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-notice-flow-'));
  let app = await start(root);
  try {
    const meeting = await app.request('POST', '/admin/meetings', { dateKey: '2026-11-23', time: '10:00' });
    const meetingId = meeting.data.folderId;
    const fileId = await app.upload(meetingId, '[교무] 평가.pdf');
    const url = `/admin/files/${fileId}/change-notice`;
    assert.equal((await app.request('PUT', url, { enabled: true }, '')).status, 401);
    await app.request('PUT', '/admin/officers', { officers: [{ id: 'user_notice111', name: '테스트', position: '교무처장' }] });
    const loginResponse = await fetch(`http://127.0.0.1:${app.server.address().port}/login`, { method: 'POST',
      headers: { 'X-Depthm-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ officerId: 'user_notice111' }) });
    const userCookie = loginResponse.headers.get('set-cookie').split(';')[0];
    assert.equal((await app.request('PUT', url, { enabled: true }, userCookie)).status, 403);
    assert.equal((await app.request('PUT', url, { enabled: 'true' })).status, 400);
    assert.equal((await app.request('PUT', url, { enabled: true })).status, 200);
    await app.request('PUT', url, { enabled: true });
    const notices = [{ fileId, path: '26.11.23./별첨/교무/[교무] 평가.pdf' }];
    assert.deepEqual((await app.request('GET', '/pulse', undefined, userCookie)).data.changeNotices, notices);
    assert.deepEqual((await app.request('GET', '/admin/home')).data.settings.changeNotices, notices);
    await new Promise((resolve) => app.server.close(resolve));
    app = await start(root);
    assert.deepEqual((await app.request('GET', '/boot')).data.config.changeNotices, notices);
    await app.upload(meetingId, '[교무] 평가 수정.pdf', '별첨', fileId);
    assert.deepEqual((await app.request('GET', '/pulse')).data.changeNotices, [{ fileId, path: '26.11.23./별첨/교무/[교무] 평가 수정.pdf' }]);
    await app.request('PUT', url, { enabled: false });
    assert.deepEqual((await app.request('GET', '/pulse')).data.changeNotices, []);
    await app.request('PUT', url, { enabled: true });
    await app.request('POST', `/admin/files/${fileId}/delete`);
    assert.deepEqual((await app.request('GET', '/pulse')).data.changeNotices, []);
    assert.equal((await app.request('PUT', url, { enabled: true })).status, 404);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('migrates a fixed-department installation without reclassifying manually assigned files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-fixed-departments-'));
  let app = await start(root);
  try {
    const meeting = await app.request('POST', '/admin/meetings', { dateKey: '2026-11-23', time: '10:00' });
    const id = meeting.data.folderId;
    const reassigned = await app.upload(id, '[교무] 이관 자료.pdf', '별첨', undefined, '학생');
    const formerTreeVersion = (await app.request('GET', '/pulse')).data.treeRefreshAt;
    await new Promise((resolve) => app.server.close(resolve));
    const db = new DatabaseSync(path.join(root, '.depthm.sqlite'));
    db.exec('DROP TABLE attachment_departments');
    db.close();
    app = await start(root);
    const catalog = (await app.request('GET', '/admin/home')).data.settings.attachmentDepartments;
    assert.deepEqual(catalog, defaultDepartments);
    assert.notEqual((await app.request('GET', '/pulse')).data.treeRefreshAt, formerTreeVersion);
    const folders = await attachmentFolders(app, id);
    assert.deepEqual(folders.map((folder) => folder.name), ['학생취업처']);
    assertNumberedFiles(folders.find((folder) => folder.departmentId === '학생'), [reassigned]);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('groups a pre-department database by bracketed names, retaining IDs, bytes and the relative manual order', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-legacy-order-'));
  const database = path.join(root, '.depthm.sqlite');
  const db = new DatabaseSync(database);
  db.exec(`
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY, date_key TEXT NOT NULL, folder_date TEXT NOT NULL, time TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', hidden INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE files (
      id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, category TEXT NOT NULL, name TEXT NOT NULL, sort_order INTEGER NOT NULL,
      rel_path TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, sha256 TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const previousTreeToken = '2026-11-22T00:00:00.000Z';
  db.prepare("INSERT INTO settings (key, value) VALUES ('treeRefreshAt', ?)").run(previousTreeToken);
  const stamp = new Date().toISOString();
  const meetingId = 'm_legacy1';
  db.prepare('INSERT INTO meetings (id, date_key, folder_date, time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(meetingId, '2026-11-23', '26.11.23.', '10:00', stamp, stamp);
  const insertFile = db.prepare(`INSERT INTO files (id, meeting_id, category, name, sort_order, rel_path, size, sha256, created_at, updated_at)
    VALUES (?, ?, '별첨', ?, ?, ?, ?, '', ?, ?)`);
  const directory = path.join(root, '26.11.23.', '별첨');
  fs.mkdirSync(directory, { recursive: true });
  const names = ['[교무처 별첨10] 기존.pdf', '자료 [입학] 기존.pdf', '[교무처 별첨2] 기존.pdf', '미지정.pdf'];
  for (const [index, name] of names.entries()) {
    const bytes = Buffer.from(`%PDF-1.4\nlegacy ${index}`);
    fs.writeFileSync(path.join(directory, name), bytes);
    insertFile.run(`f_legacy${index}`, meetingId, name, index + 1, `26.11.23./별첨/${name}`, bytes.length, stamp, stamp);
  }
  db.close();
  let app = await start(root);
  try {
    const migratedToken = (await app.request('GET', '/pulse')).data.treeRefreshAt;
    assert.ok(migratedToken);
    assert.notEqual(migratedToken, previousTreeToken);
    assert.equal((await app.request('GET', '/tree')).data.treeRefreshAt, migratedToken);
    assert.deepEqual((await app.request('GET', '/admin/home')).data.settings.attachmentDepartments,
      [...defaultDepartments, { id: '기타', name: '기타' }]);
    const added = await app.upload(meetingId, '[교무] 새 자료.pdf');
    const folders = await attachmentFolders(app, meetingId);
    assertNumberedFiles(folders.find((folder) => folder.departmentId === '교무'), ['f_legacy0', 'f_legacy2', added]);
    assertNumberedFiles(folders.find((folder) => folder.departmentId === '입학'), ['f_legacy1']);
    assertNumberedFiles(folders.find((folder) => folder.departmentId === '기타'), ['f_legacy3']);
    assert.equal((await app.request('POST', '/admin/files/f_legacy0/department', { department: '입학' })).status, 200);
    await new Promise((resolve) => app.server.close(resolve));
    app = await start(root);
    const replacementName = await app.upload(meetingId, names[0]);
    const restored = await attachmentFolders(app, meetingId);
    assertNumberedFiles(restored.find((folder) => folder.departmentId === '입학'), ['f_legacy1', 'f_legacy0']);
    assertNumberedFiles(restored.find((folder) => folder.departmentId === '교무'), ['f_legacy2', added, replacementName]);
    assertNumberedFiles(restored.find((folder) => folder.departmentId === '기타'), ['f_legacy3']);
    const legacyFile = await fetch(`http://127.0.0.1:${app.server.address().port}/file?id=f_legacy0`, { headers: { Cookie: app.cookie } });
    assert.equal(legacyFile.status, 200);
    assert.equal(await legacyFile.text(), '%PDF-1.4\nlegacy 0');
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

it('stores 160-character usage tips without cutting Unicode characters or saved text at 80 characters', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-tips-'));
  const app = await start(root);
  try {
    const long = `${'가'.repeat(159)}😀`;
    const tips = [long, `${long}끝`, '줄\n바꿈\r\n제거'];
    const saved = await app.request('PUT', '/admin/tips', { usageTips: tips });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.usageTips, [long, long, '줄바꿈제거']);
    assert.deepEqual((await app.request('GET', '/admin/home')).data.settings.usageTips, saved.data.usageTips);
    assert.deepEqual((await app.request('GET', '/boot')).data.config.usageTips, saved.data.usageTips);
    const many = await app.request('PUT', '/admin/tips', { usageTips: Array.from({ length: 21 }, (_, index) => `팁 ${index + 1}`) });
    assert.equal(many.data.usageTips.length, 20);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});
