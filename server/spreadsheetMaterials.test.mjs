import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { createApiServer } from './api.mjs';

const MIME = {
  pdf: 'application/pdf',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const cookieOf = (response) => response.headers.get('set-cookie').split(';')[0];

const xlsxBytes = Buffer.from(zipSync({
  '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
  '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
  'xl/workbook.xml': strToU8('<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
  'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>'),
}));

function biffRecord(id, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(id, 0);
  header.writeUInt16LE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function xlsFixture(streamName = 'Workbook') {
  // CFB v3 with one regular 4096-byte BIFF8 workbook stream and one worksheet.
  const bytes = Buffer.alloc(5632);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(bytes);
  bytes.writeUInt16LE(0x3e, 24);
  bytes.writeUInt16LE(3, 26);
  bytes.writeUInt16LE(0xfffe, 28);
  bytes.writeUInt16LE(9, 30);
  bytes.writeUInt16LE(6, 32);
  bytes.writeUInt32LE(1, 44);
  bytes.writeUInt32LE(0, 48);
  bytes.writeUInt32LE(4096, 56);
  bytes.writeUInt32LE(0xfffffffe, 60);
  bytes.writeUInt32LE(0xfffffffe, 68);
  for (let offset = 76; offset < 512; offset += 4) bytes.writeUInt32LE(0xffffffff, offset);
  bytes.writeUInt32LE(9, 76);
  function directory(offset, name, type, child, sector = 0xfffffffe, size = 0) {
    Buffer.from(`${name}\0`, 'utf16le').copy(bytes, offset);
    bytes.writeUInt16LE((name.length + 1) * 2, offset + 64);
    bytes[offset + 66] = type;
    bytes[offset + 67] = 1;
    bytes.writeUInt32LE(0xffffffff, offset + 68);
    bytes.writeUInt32LE(0xffffffff, offset + 72);
    bytes.writeUInt32LE(child, offset + 76);
    bytes.writeUInt32LE(sector, offset + 116);
    bytes.writeUInt32LE(size, offset + 120);
  }
  directory(512, 'Root Entry', 5, 1);
  directory(640, streamName, 2, 0xffffffff, 1, 4096);
  const bof = (type) => {
    const payload = Buffer.alloc(16);
    payload.writeUInt16LE(0x0600, 0);
    payload.writeUInt16LE(type, 2);
    payload.writeUInt16LE(0x0dbb, 4);
    payload.writeUInt16LE(0x07cc, 6);
    payload.writeUInt32LE(0x41, 8);
    payload.writeUInt32LE(0x06, 12);
    return biffRecord(0x0809, payload);
  };
  const codepage = Buffer.alloc(2);
  codepage.writeUInt16LE(1200);
  const boundSheet = Buffer.alloc(14);
  boundSheet.writeUInt32LE(48, 0);
  boundSheet[6] = 6;
  Buffer.from('Sheet1').copy(boundSheet, 8);
  const dimensions = Buffer.alloc(14);
  dimensions.writeUInt32LE(1, 4);
  dimensions.writeUInt16LE(1, 10);
  const number = Buffer.alloc(14);
  number.writeDoubleLE(42, 6);
  Buffer.concat([bof(5), biffRecord(0x0042, codepage), biffRecord(0x0085, boundSheet), biffRecord(0x000a),
    bof(0x10), biffRecord(0x0200, dimensions), biffRecord(0x0203, number), biffRecord(0x000a)]).copy(bytes, 1024);
  for (let offset = 5120; offset < 5632; offset += 4) bytes.writeUInt32LE(0xffffffff, offset);
  bytes.writeUInt32LE(0xfffffffe, 5120);
  for (let sector = 1; sector < 8; sector += 1) bytes.writeUInt32LE(sector + 1, 5120 + sector * 4);
  bytes.writeUInt32LE(0xfffffffe, 5120 + 8 * 4);
  bytes.writeUInt32LE(0xfffffffd, 5120 + 9 * 4);
  return bytes;
}

const fixtures = { xls: xlsFixture(), xlsx: xlsxBytes };
const excelFixture = (extension) => Buffer.from(fixtures[extension]);

async function pdfFixture(pages = 1, width = 400) {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < pages; index += 1) pdf.addPage([width, 500]);
  return Buffer.from(await pdf.save());
}

async function start(root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-spreadsheet-'))) {
  const server = createApiServer(root, { dbPath: path.join(root, '.depthm.sqlite') });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'X-Depthm-Request': '1' } });
  assert.equal(login.status, 200);
  const cookie = cookieOf(login);
  await login.arrayBuffer();
  const request = async (method, route, body, auth = cookie) => {
    const response = await fetch(`${base}${route}`, { method,
      headers: { 'Content-Type': 'application/json', 'X-Depthm-Request': '1', ...(auth ? { Cookie: auth } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  const raw = (route, auth = cookie) => fetch(`${base}${route}`, { headers: auth ? { Cookie: auth } : {} });
  const upload = async (meetingId, name, bytes, replaceId, department) => {
    const route = replaceId ? `files/${replaceId}/replace` : `meetings/${meetingId}/files`;
    const response = await fetch(`${base}/admin/${route}`, { method: 'POST',
      headers: { 'X-Depthm-Request': '1', Cookie: cookie, 'X-Category': encodeURIComponent('별첨'), 'X-File-Name': encodeURIComponent(name),
        ...(department ? { 'X-Department': encodeURIComponent(department) } : {}) }, body: bytes });
    return { status: response.status, ...await response.json() };
  };
  const meeting = async (dateKey = '2026-12-03') => {
    const result = await request('POST', '/admin/meetings', { dateKey, time: '10:00' });
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.data.folderId;
  };
  const close = async () => { if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); };
  return { server, root, base, cookie, request, raw, upload, meeting, close };
}

async function filesInTree(app, meetingId) {
  const result = await app.request('GET', '/tree');
  assert.equal(result.status, 200);
  const meeting = result.data.folders.find((folder) => folder.id === meetingId);
  return meeting.children.find((folder) => folder.name === '별첨')?.children.flatMap((department) => department.children) || [];
}

function diskSnapshot(root) {
  const files = [];
  const walk = (directory, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!relative && entry.name.startsWith('.depthm.sqlite')) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else files.push([rel, hash(fs.readFileSync(full))]);
    }
  };
  walk(root);
  return files.sort(([left], [right]) => left.localeCompare(right));
}

function assertError(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code, JSON.stringify(result));
}

function memo(fileId) {
  return { id: '11111111-1111-4111-8111-111111111111', driveFileId: fileId, page: 1,
    x: 0.2, y: 0.3, w: 0.02, h: 0.02, type: 'pin', content: 'PDF 검토 메모', color: '#2f6fed', status: 'active', version: 1,
    createdAt: '2026-12-03T01:00:00.000Z', updatedAt: '2026-12-03T01:00:00.000Z' };
}

async function assertRaw(app, fileId, expected, mime, route = '/file') {
  const response = await app.raw(`${route}?id=${fileId}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type').split(';')[0], mime);
  assert.equal(hash(Buffer.from(await response.arrayBuffer())), hash(expected));
}

it('stores PDF, XLS and XLSX bytes unchanged and restores names, MIME types and source downloads after restart', async () => {
  const pdf = await pdfFixture();
  let app = await start();
  try {
    const meetingId = await app.meeting();
    const materials = [
      { name: '[기획] 회의.pdf', extension: 'pdf', bytes: pdf },
      { name: '[교무] 현황.xls', extension: 'xls', bytes: excelFixture('xls') },
      { name: '[입학] 예산.XLSX', extension: 'xlsx', bytes: excelFixture('xlsx') },
    ];
    for (const item of materials) {
      const result = await app.upload(meetingId, item.name, item.bytes);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal(result.data.name, item.name);
      item.id = result.data.id;
    }
    await app.close();
    app = await start(app.root);
    const tree = await filesInTree(app, meetingId);
    assert.equal(tree.length, 3);
    for (const item of materials) {
      const file = tree.find((node) => node.id === item.id);
      assert.equal(file.name, item.name);
      assert.equal(file.isPdf, item.extension === 'pdf');
      assert.equal(file.mimeType, MIME[item.extension]);
      assert.equal(file.size, item.bytes.length);
      assert.equal(file.md5Checksum, hash(item.bytes));
      await assertRaw(app, item.id, item.bytes, MIME[item.extension]);
      await assertRaw(app, item.id, item.bytes, MIME[item.extension], '/download/file');
      const meta = await app.request('GET', `/meta?id=${item.id}`);
      assert.equal(meta.status, 200);
      assert.equal(meta.data.name, item.name);
      if (item.extension === 'pdf') {
        const original = await app.raw(`/download/original?id=${item.id}`);
        assert.equal(original.status, 404);
        assert.equal((await original.json()).error.code, 'ORIGINAL_NOT_FOUND');
      } else {
        assert.equal(file.originalName, item.name);
        assert.equal(file.originalExtension, item.extension);
        const original = await app.raw(`/download/original?id=${item.id}`);
        assert.equal(original.status, 200);
        assert.match(original.headers.get('content-disposition'), /^attachment;/);
        assert.ok(original.headers.get('content-disposition').includes(encodeURIComponent(item.name)));
        assert.equal(original.headers.get('content-type').split(';')[0], MIME[item.extension]);
        assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(item.bytes));
      }
    }
    assert.equal((await app.raw(`/download/original?id=${materials[1].id}`, '')).status, 401);
    assert.equal((await app.raw(`/file?id=${materials[1].id}`, '')).status, 401);
    assert.equal((await app.raw('/download/original?id=f_missing')).status, 404);
  } finally { await app.close(); }
});

it('imports valid legacy Excel files as downloadable originals and skips unrelated or damaged documents', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-spreadsheet-legacy-'));
  const directory = path.join(root, '26.12.04.', '별첨');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, '[교무] 기존.xls'), excelFixture('xls'));
  fs.writeFileSync(path.join(directory, '[입학] 기존.xlsx'), excelFixture('xlsx'));
  fs.writeFileSync(path.join(directory, '손상.xls'), Buffer.alloc(512));
  fs.writeFileSync(path.join(directory, '지원안함.hwp'), xlsFixture('FileHeader'));
  let app = await start(root);
  try {
    const tree = await app.request('GET', '/tree');
    assert.equal(tree.status, 200);
    const meetingId = tree.data.folders.find((folder) => folder.dateKey === '2026-12-04').id;
    let files = await filesInTree(app, meetingId);
    assert.deepEqual(files.map((file) => file.name).sort(), ['[교무] 기존.xls', '[입학] 기존.xlsx'].sort());
    const ids = files.map((file) => file.id).sort();
    await app.close();
    app = await start(root);
    files = await filesInTree(app, meetingId);
    assert.deepEqual(files.map((file) => file.id).sort(), ids);
    for (const file of files) {
      const extension = path.extname(file.name).slice(1);
      assert.equal(file.isPdf, false);
      assert.equal(file.mimeType, MIME[extension]);
      assert.equal(file.originalName, file.name);
      assert.equal(file.originalExtension, extension);
      await assertRaw(app, file.id, excelFixture(extension), MIME[extension]);
      await assertRaw(app, file.id, excelFixture(extension), MIME[extension], '/download/original');
    }
  } finally { await app.close(); }
});

it('restores distinct originals when flat and nested attachment backups contain the same name in the same department', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-legacy-duplicates-'));
  const directory = path.join(root, '26.12.04.', '별첨');
  const departmentDirectory = path.join(directory, '교무');
  const name = '[교무] A.pdf';
  const originals = [await pdfFixture(1), await pdfFixture(2)];
  fs.mkdirSync(departmentDirectory, { recursive: true });
  fs.writeFileSync(path.join(directory, name), originals[0]);
  fs.writeFileSync(path.join(departmentDirectory, name), originals[1]);
  let app = await start(root);
  try {
    const tree = await app.request('GET', '/tree');
    const meetingId = tree.data.folders.find((folder) => folder.dateKey === '2026-12-04').id;
    const files = await filesInTree(app, meetingId);
    assert.equal(files.length, 2);
    assert.deepEqual(files.map((file) => file.attachmentNumber), [1, 2]);
    assert.ok(files.some((file) => file.name === name));
    assert.equal(new Set(files.map((file) => file.name)).size, 2);
    assert.equal(new Set(files.map((file) => file.path)).size, 2);
    for (const file of files) {
      assert.equal(file.department, '교무');
      assert.equal(file.path, `26.12.04./별첨/교무/${file.name}`);
    }
    await app.close();
    app = await start(root);
    assert.deepEqual(await filesInTree(app, meetingId), files);
    const zip = await app.raw(`/download/meeting?id=${meetingId}`);
    assert.equal(zip.status, 200);
    const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    assert.equal(Object.keys(entries).length, 2);
    for (const original of originals) {
      const file = files.find((item) => item.md5Checksum === hash(original));
      assert.ok(file);
      await assertRaw(app, file.id, original, MIME.pdf);
      assert.equal(hash(entries[`별첨/교무/${file.name}`]), hash(original));
    }
    const renamed = files.find((file) => file.name !== name);
    const replacement = await pdfFixture(3);
    const replaced = await app.upload(meetingId, renamed.name, replacement, renamed.id);
    assert.equal(replaced.status, 200, JSON.stringify(replaced));
    await app.close();
    app = await start(root);
    const restored = await filesInTree(app, meetingId);
    assert.deepEqual(restored.map((file) => [file.id, file.name]), files.map((file) => [file.id, file.name]));
    await assertRaw(app, renamed.id, replacement, MIME.pdf);
  } finally { await app.close(); }
});

it('keeps PDF annotations in mixed ZIP downloads while rejecting Excel memo access for ordinary users', async () => {
  const pdf = await pdfFixture();
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const pdfFile = await app.upload(meetingId, '[기획] 필기.pdf', pdf);
    const xls = await app.upload(meetingId, '[교무] 표.xls', excelFixture('xls'));
    const xlsx = await app.upload(meetingId, '[입학] 통계.xlsx', excelFixture('xlsx'));
    for (const result of [pdfFile, xls, xlsx]) assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal((await app.request('PUT', '/admin/officers', { officers: [{ id: 'user_sheet11', position: '교무처장', name: '검증 사용자' }] })).status, 200);
    const response = await fetch(`${app.base}/login`, { method: 'POST', headers: { 'X-Depthm-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ officerId: 'user_sheet11' }) });
    assert.equal(response.status, 200);
    const userCookie = cookieOf(response);
    await response.arrayBuffer();
    for (const file of [xls, xlsx]) {
      assertError(await app.request('GET', `/memos?fileId=${file.data.id}`, undefined, userCookie), 400, 'UNSUPPORTED_FILE_TYPE');
      assertError(await app.request('PUT', '/memos', { annotation: memo(file.data.id) }, userCookie), 400, 'UNSUPPORTED_FILE_TYPE');
    }
    assert.equal((await app.request('PUT', '/memos', { annotation: memo(pdfFile.data.id) }, userCookie)).status, 200);
    const memos = await app.request('GET', `/memos?fileId=${pdfFile.data.id}`, undefined, userCookie);
    assert.equal(memos.status, 200);
    assert.equal(memos.data.annotations[0].content, 'PDF 검토 메모');
    const annotated = await app.raw(`/download/file?id=${pdfFile.data.id}`, userCookie);
    const annotatedBytes = Buffer.from(await annotated.arrayBuffer());
    assert.equal(annotated.status, 200);
    assert.notEqual(hash(annotatedBytes), hash(pdf));
    assert.equal((await PDFDocument.load(annotatedBytes)).getPageCount(), 1);
    await assertRaw(app, pdfFile.data.id, pdf, MIME.pdf);
    const zipResponse = await app.raw(`/download/meeting?id=${meetingId}`, userCookie);
    assert.equal(zipResponse.status, 200);
    const entries = unzipSync(new Uint8Array(await zipResponse.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), ['별첨/기획/[기획] 필기.pdf', '별첨/교무/[교무] 표.xls', '별첨/입학/[입학] 통계.xlsx'].sort());
    assert.notEqual(hash(entries['별첨/기획/[기획] 필기.pdf']), hash(pdf));
    assert.equal(hash(entries['별첨/교무/[교무] 표.xls']), hash(excelFixture('xls')));
    assert.equal(hash(entries['별첨/입학/[입학] 통계.xlsx']), hash(excelFixture('xlsx')));
    assert.equal(app.server.store.memosFor('user_sheet11', xlsx.data.id).length, 0);
  } finally { await app.close(); }
});

it('downloads an Excel-only meeting and preserves separate files with the same basename', async () => {
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const first = await app.upload(meetingId, '같은이름.xls', excelFixture('xls'));
    const second = await app.upload(meetingId, '같은이름.xlsx', excelFixture('xlsx'));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.notEqual(first.data.id, second.data.id);
    const response = await app.raw(`/download/meeting?id=${meetingId}`);
    assert.equal(response.status, 200);
    const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), ['별첨/기타/같은이름.xls', '별첨/기타/같은이름.xlsx'].sort());
    assert.equal(hash(entries['별첨/기타/같은이름.xls']), hash(excelFixture('xls')));
    assert.equal(hash(entries['별첨/기타/같은이름.xlsx']), hash(excelFixture('xlsx')));
  } finally { await app.close(); }
});

it('preserves file identity, numbering and downloads when administrators rename and move custom departments', async () => {
  let app = await start();
  const collection = '/admin/departments';
  const urlFor = (id) => collection + '/' + encodeURIComponent(id);
  const createDepartment = async (name) => {
    const result = await app.request('POST', collection, { name });
    assert.ok([200, 201].includes(result.status), JSON.stringify(result));
    return result.data.attachmentDepartments.find((item) => item.name === name).id;
  };
  const foldersFor = async (meetingId) => {
    const tree = await app.request('GET', '/tree');
    const meeting = tree.data.folders.find((item) => item.id === meetingId);
    return meeting.children.find((item) => item.name === '별첨').children;
  };
  try {
    const source = await createDepartment('교육기획팀');
    const target = await createDepartment('교육연구팀');
    assert.notEqual(source, target);
    const meeting = await app.meeting();
    const laterMeeting = await app.meeting('2026-12-04');
    const bytes = excelFixture('xlsx');
    const add = async (meetingId, name, department) => {
      const file = await app.upload(meetingId, name, bytes, undefined, department);
      assert.equal(file.status, 200, JSON.stringify(file));
      return file.data.id;
    };
    const first = await add(meeting, '보고.xlsx', source);
    const second = await add(meeting, '요약.xlsx', source);
    await add(meeting, '보고.xlsx', target);
    const later = await add(laterMeeting, '차기자료.xlsx', source);
    assert.equal((await app.request('POST', '/admin/files/order', { department: source, fileIds: [second, first] })).status, 200);
    const before = (await foldersFor(meeting)).find((folder) => folder.departmentId === source);
    const renamed = await app.request('PATCH', urlFor(source), { name: '교육지원팀' });
    assert.equal(renamed.status, 200);
    assert.ok(renamed.data.attachmentDepartments.some((item) => item.id === source && item.name === '교육지원팀'));
    await app.close();
    app = await start(app.root);
    const folders = await foldersFor(meeting);
    assert.deepEqual(folders.map((folder) => [folder.departmentId, folder.name]), [[source, '교육지원팀'], [target, '교육연구팀']]);
    const after = folders[0];
    assert.equal(after.id, before.id);
    assert.equal(after.path, before.path);
    assert.deepEqual(after.children.map((file) => [file.id, file.path, file.attachmentNumber, file.department]), [
      [second, before.children[0].path, 1, source], [first, before.children[1].path, 2, source],
    ]);
    await assertRaw(app, first, bytes, MIME.xlsx, '/download/original');
    const zip = await app.raw(`/download/meeting?id=${meeting}`);
    assert.equal(zip.status, 200);
    const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), ['별첨/교육지원팀/보고.xlsx', '별첨/교육지원팀/요약.xlsx', '별첨/교육연구팀/보고.xlsx'].sort());
    assert.equal(hash(entries['별첨/교육지원팀/보고.xlsx']), hash(bytes));
    assert.equal((await app.request('POST', `/admin/files/${first}/department`, { department: target })).status, 409);
    assert.equal((await app.request('POST', `/admin/files/${second}/department`, { department: target })).status, 200);
    assert.equal((await app.request('POST', `/admin/files/${first}/delete`)).status, 200);
    const remaining = await foldersFor(meeting);
    assert.deepEqual(remaining.map((folder) => folder.departmentId), [target]);
    assert.deepEqual(remaining[0].children.map((file) => [file.name, file.attachmentNumber]), [['보고.xlsx', 1], ['요약.xlsx', 2]]);
    assert.equal((await app.request('DELETE', urlFor(source))).status, 409);
    assert.equal((await app.request('POST', `/admin/files/${later}/department`, { department: target })).status, 200);
    const deleted = await app.request('DELETE', urlFor(source));
    assert.equal(deleted.status, 200);
    assert.ok(!deleted.data.attachmentDepartments.some((item) => item.id === source));
    assert.equal((await app.upload(meeting, '삭제된부서.xlsx', bytes, undefined, source)).status, 400);
    await assertRaw(app, later, bytes, MIME.xlsx, '/download/file');
  } finally { await app.close(); }
});

it('keeps same-named documents from different departments distinct in the viewer, downloads and archive', async () => {
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const name = '현황.pdf';
    const teams = [
      { department: '기획', bytes: await pdfFixture(1) },
      { department: '교무', bytes: await pdfFixture(2) },
    ];
    for (const team of teams) {
      const result = await app.upload(meetingId, name, team.bytes, undefined, team.department);
      assert.equal(result.status, 200, JSON.stringify(result));
      team.id = result.data.id;
    }
    assert.notEqual(teams[0].id, teams[1].id);
    assert.equal((await app.upload(meetingId, name, teams[1].bytes, undefined, '기획')).status, 409);
    assert.equal((await app.upload(meetingId, name, teams[1].bytes, undefined, '없는처')).status, 400);
    const files = await filesInTree(app, meetingId);
    const archive = await app.raw(`/download/meeting?id=${meetingId}`);
    assert.equal(archive.status, 200);
    const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()));
    assert.equal(Object.keys(entries).length, 2);
    for (const team of teams) {
      const file = files.find((item) => item.id === team.id);
      assert.equal(file.name, name);
      assert.equal(file.attachmentNumber, 1);
      assert.equal(file.path, `26.12.03./별첨/${team.department}/${name}`);
      assert.equal(hash(entries[`별첨/${team.department}/${name}`]), hash(team.bytes));
      await assertRaw(app, team.id, team.bytes, MIME.pdf, '/download/file');
    }
    const moved = teams[0];
    const route = `/admin/files/${moved.id}/department`;
    assert.equal((await app.request('POST', route, { department: '교무' })).status, 409);
    assert.equal((await app.request('POST', route, { department: '없는처' })).status, 400);
    const sibling = await app.upload(meetingId, '후속.pdf', moved.bytes, undefined, '기획');
    const destination = await app.upload(meetingId, '첫 자료.xlsx', excelFixture('xlsx'), undefined, '행정');
    assert.equal(sibling.status, 200);
    assert.equal(destination.status, 200);
    assert.equal((await app.request('PUT', `/admin/files/${moved.id}/change-notice`, { enabled: true })).status, 200);
    assert.equal((await app.request('PUT', '/memos', { annotation: memo(moved.id) })).status, 200);
    assert.equal((await app.request('POST', route, { department: '행정' })).status, 200);
    assert.equal((await app.request('POST', route, { department: '행정' })).status, 200);
    const after = await filesInTree(app, meetingId);
    const movedPath = `26.12.03./별첨/행정/${name}`;
    assert.equal(after.find((file) => file.id === moved.id).path, movedPath);
    assert.deepEqual(after.filter((file) => file.department === '행정').map((file) => [file.id, file.attachmentNumber]),
      [[destination.data.id, 1], [moved.id, 2]]);
    assert.deepEqual(after.filter((file) => file.department === '기획').map((file) => [file.id, file.attachmentNumber]), [[sibling.data.id, 1]]);
    assert.deepEqual((await app.request('GET', '/pulse')).data.changeNotices, [{ fileId: moved.id, path: movedPath }]);
    const annotations = (await app.request('GET', `/memos?fileId=${moved.id}`)).data.annotations;
    assert.equal(annotations[0].content, 'PDF 검토 메모');
    assert.equal(annotations[0].path, movedPath);
    await assertRaw(app, moved.id, moved.bytes, MIME.pdf);
    const updatedArchive = await app.raw(`/download/meeting?id=${meetingId}`);
    assert.equal(updatedArchive.status, 200);
    const updatedEntries = unzipSync(new Uint8Array(await updatedArchive.arrayBuffer()));
    assert.ok(updatedEntries[`별첨/행정/${name}`]);
    assert.equal(updatedEntries[`별첨/기획/${name}`], undefined);
  } finally { await app.close(); }
});

it('downloads every meeting in the same date folder while excluding materials from other dates', async () => {
  const pdf = await pdfFixture();
  const app = await start();
  try {
    const firstMeeting = await app.meeting('2026-12-03');
    const secondMeeting = await app.meeting('2026-12-03');
    const otherMeeting = await app.meeting('2026-12-04');
    const first = await app.upload(firstMeeting, '[기획] 첫회의.pdf', pdf);
    const second = await app.upload(secondMeeting, '[교무] 두번째회의.xls', excelFixture('xls'));
    const other = await app.upload(otherMeeting, '다른날자료.xlsx', excelFixture('xlsx'));
    for (const result of [first, second, other]) assert.equal(result.status, 200, JSON.stringify(result));
    const tree = await app.request('GET', '/tree');
    const folder = tree.data.folders.find((item) => item.dateKey === '2026-12-03');
    const visibleFiles = await filesInTree(app, folder.id);
    assert.deepEqual(visibleFiles.map((file) => file.id).sort(), [first.data.id, second.data.id].sort());
    const response = await app.raw(`/download/meeting?id=${folder.id}`);
    assert.equal(response.status, 200);
    const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), ['별첨/기획/[기획] 첫회의.pdf', '별첨/교무/[교무] 두번째회의.xls'].sort());
    assert.equal(hash(entries['별첨/기획/[기획] 첫회의.pdf']), hash(pdf));
    assert.equal(hash(entries['별첨/교무/[교무] 두번째회의.xls']), hash(excelFixture('xls')));
  } finally { await app.close(); }
});

it('rejects HWP, HWPX, spoofed Excel packages, oversized bodies and duplicate names without partial writes', async () => {
  const pdf = await pdfFixture();
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '기존.xlsx', excelFixture('xlsx'));
    assert.equal(uploaded.status, 200);
    const beforeDisk = diskSnapshot(app.root);
    const beforeRows = app.server.store.filesFor(meetingId).map((file) => ({ ...file }));
    const emptyZip = Buffer.from(zipSync({ 'unrelated.txt': strToU8('no workbook') }));
    for (const [name, bytes, code] of [
      ['문서.hwp', xlsFixture('FileHeader'), 'UNSUPPORTED_FILE_TYPE'],
      ['문서.hwpx', emptyZip, 'UNSUPPORTED_FILE_TYPE'], ['문서.docx', excelFixture('xlsx'), 'UNSUPPORTED_FILE_TYPE'],
      ['거짓.xlsx', pdf], ['거짓.xls', Buffer.alloc(512)], ['한글위장.xls', xlsFixture('FileHeader')],
      ['짧음.xls', excelFixture('xls').subarray(0, 8)], ['빈패키지.xlsx', emptyZip], ['빈.xlsx', Buffer.alloc(0)],
    ]) {
      const invalid = await app.upload(meetingId, name, bytes);
      assert.equal(invalid.status, 400, `${name}: ${JSON.stringify(invalid)}`);
      assert.equal(invalid.ok, false);
      if (code) assert.equal(invalid.error.code, code);
    }
    const tooLarge = Buffer.alloc(30 * 1024 * 1024 + 1);
    excelFixture('xls').copy(tooLarge);
    assertError(await app.upload(meetingId, '30MB초과.xls', tooLarge), 400, 'TOO_LARGE');
    assertError(await app.upload(meetingId, '기존.xlsx', excelFixture('xlsx')), 409, 'CONFLICT');
    assert.deepEqual(diskSnapshot(app.root), beforeDisk);
    assert.deepEqual(app.server.store.filesFor(meetingId).map((file) => ({ ...file })), beforeRows);
  } finally { await app.close(); }
});

it('preserves IDs and ordering across PDF and Excel replacements and clears obsolete original metadata', async () => {
  const pdf = await pdfFixture();
  let app = await start();
  try {
    const meetingId = await app.meeting();
    const first = await app.upload(meetingId, '[교무] 시작.pdf', pdf);
    const second = await app.upload(meetingId, '[학생] 유지.xlsx', excelFixture('xlsx'), undefined, '교무');
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const order = (await filesInTree(app, meetingId)).map((file) => file.id);
    for (const [name, extension, bytes] of [
      ['[행정] 표.xlsx', 'xlsx', excelFixture('xlsx')], ['[기획] 구형.xls', 'xls', excelFixture('xls')], ['[입학] 최종.pdf', 'pdf', pdf],
    ]) {
      const replaced = await app.upload(meetingId, name, bytes, first.data.id);
      assert.equal(replaced.status, 200, JSON.stringify(replaced));
      assert.equal(replaced.data.id, first.data.id);
      const tree = await filesInTree(app, meetingId);
      assert.deepEqual(tree.map((file) => file.id), order);
      const file = tree.find((item) => item.id === first.data.id);
      assert.equal(file.name, name);
      assert.equal(file.isPdf, extension === 'pdf');
      assert.equal(file.mimeType, MIME[extension]);
      await assertRaw(app, first.data.id, bytes, MIME[extension]);
      if (extension === 'pdf') {
        assert.ok(!file.originalName);
        assert.ok(!file.originalExtension);
        const original = await app.raw(`/download/original?id=${first.data.id}`);
        assert.equal(original.status, 404);
        assert.equal((await original.json()).error.code, 'ORIGINAL_NOT_FOUND');
      } else {
        assert.equal(file.originalName, name);
        assert.equal(file.originalExtension, extension);
        await assertRaw(app, first.data.id, bytes, MIME[extension], '/download/original');
      }
    }
    assertError(await app.upload(meetingId, '[학생] 유지.xlsx', excelFixture('xlsx'), first.data.id), 409, 'CONFLICT');
    assertError(await app.upload(meetingId, '거부.hwpx', xlsxBytes, first.data.id), 400, 'UNSUPPORTED_FILE_TYPE');
    // A retired visible PDF alias from a restored backup must not reappear.
    const retiredAlias = path.join(app.root, first.data.path);
    fs.mkdirSync(path.dirname(retiredAlias), { recursive: true });
    fs.writeFileSync(retiredAlias, pdf);
    await app.close();
    app = await start(app.root);
    assert.deepEqual((await filesInTree(app, meetingId)).map((file) => file.id), order);
    assert.deepEqual((await filesInTree(app, meetingId)).map((file) => file.name), ['[입학] 최종.pdf', '[학생] 유지.xlsx']);
  } finally { await app.close(); }
});

it('preserves existing PDF source metadata and detects changed original files', async () => {
  const pdf = await pdfFixture();
  const source = excelFixture('xlsx');
  let app = await start();
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '이전자료.pdf', pdf);
    assert.equal(uploaded.status, 200);
    const file = app.server.store.file(uploaded.data.id);
    const originalPath = '.previous-source.xlsx';
    fs.writeFileSync(path.join(app.root, originalPath), source);
    app.server.store.updateFileBytes(file.id, { name: file.name, relPath: file.rel_path, contentPath: file.content_path,
      originalPath, originalName: '이전자료.xlsx', originalSha256: hash(source), size: file.size, sha256: file.sha256, updatedAt: file.updated_at });
    await app.close();
    app = await start(app.root);
    const node = (await filesInTree(app, meetingId))[0];
    assert.equal(node.name, '이전자료.pdf');
    assert.equal(node.isPdf, true);
    assert.equal(node.originalName, '이전자료.xlsx');
    assert.equal(node.originalExtension, 'xlsx');
    await assertRaw(app, file.id, pdf, MIME.pdf);
    await assertRaw(app, file.id, source, MIME.xlsx, '/download/original');
    fs.appendFileSync(path.join(app.root, originalPath), 'tampered');
    const changed = await app.raw(`/download/original?id=${file.id}`);
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).error.code, 'ORIGINAL_CHANGED');
    await assertRaw(app, file.id, pdf, MIME.pdf);
    const fresh = await app.upload(meetingId, '새원본.xls', excelFixture('xls'));
    assert.equal(fresh.status, 200);
    const freshRow = app.server.store.file(fresh.data.id);
    fs.appendFileSync(path.join(app.root, freshRow.content_path || freshRow.rel_path), 'tampered');
    const changedExcel = await app.raw(`/download/original?id=${fresh.data.id}`);
    assert.equal(changedExcel.status, 409);
    assert.equal((await changedExcel.json()).error.code, 'ORIGINAL_CHANGED');
  } finally { await app.close(); }
});

it('rolls back published bytes and metadata when inserting or replacing a material fails after SQL', async () => {
  const pdf = await pdfFixture();
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '저장된자료.xlsx', excelFixture('xlsx'));
    assert.equal(uploaded.status, 200);
    const beforeDisk = diskSnapshot(app.root);
    const beforeRows = app.server.store.filesFor(meetingId).map((file) => ({ ...file }));
    const beforeTree = await filesInTree(app, meetingId);
    for (const method of ['insertFile', 'updateFileBytes']) {
      const original = app.server.store[method];
      app.server.store[method] = function (...args) { original.apply(this, args); throw new Error(`injected ${method} failure after SQL`); };
      try {
        for (const [name, bytes] of [['저장실패.xls', excelFixture('xls')], ['저장실패.xlsx', excelFixture('xlsx')], ['저장실패.pdf', pdf]]) {
          const result = await app.upload(meetingId, name, bytes, method === 'updateFileBytes' ? uploaded.data.id : undefined);
          assert.equal(result.status, 500, JSON.stringify(result));
          assert.deepEqual(diskSnapshot(app.root), beforeDisk);
          assert.deepEqual(app.server.store.filesFor(meetingId).map((file) => ({ ...file })), beforeRows);
          assert.deepEqual(await filesInTree(app, meetingId), beforeTree);
          await assertRaw(app, uploaded.data.id, excelFixture('xlsx'), MIME.xlsx);
          await assertRaw(app, uploaded.data.id, excelFixture('xlsx'), MIME.xlsx, '/download/original');
        }
      } finally { app.server.store[method] = original; }
    }
  } finally { await app.close(); }
});

it('keeps active Excel bytes accessible when a single-file deletion fails after SQL', async () => {
  const source = excelFixture('xlsx');
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '삭제실패.xlsx', source);
    assert.equal(uploaded.status, 200);
    const beforeRow = { ...app.server.store.file(uploaded.data.id) };
    const beforeTree = await filesInTree(app, meetingId);
    const publishedFiles = diskSnapshot(app.root);
    const markDeleted = app.server.store.markFileDeleted;
    app.server.store.markFileDeleted = function (...args) { markDeleted.apply(this, args); throw new Error('injected delete failure after SQL'); };
    try {
      const failed = await app.request('POST', `/admin/files/${uploaded.data.id}/delete`);
      assert.equal(failed.status, 500);
      assert.deepEqual({ ...app.server.store.file(uploaded.data.id) }, beforeRow);
      assert.deepEqual(await filesInTree(app, meetingId), beforeTree);
      const after = new Map(diskSnapshot(app.root));
      for (const [name, sha256] of publishedFiles) assert.equal(after.get(name), sha256, `active content disappeared: ${name}`);
      await assertRaw(app, uploaded.data.id, source, MIME.xlsx);
      await assertRaw(app, uploaded.data.id, source, MIME.xlsx, '/download/original');
    } finally { app.server.store.markFileDeleted = markDeleted; }
  } finally { await app.close(); }
});

it('rolls back every meeting and material when deleting a mixed date folder fails midway', async () => {
  const pdf = await pdfFixture();
  const app = await start();
  try {
    const firstMeeting = await app.meeting();
    const secondMeeting = await app.meeting();
    const first = await app.upload(firstMeeting, '첫회의.pdf', pdf);
    const second = await app.upload(secondMeeting, '두번째회의.xls', excelFixture('xls'));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const ids = [first.data.id, second.data.id];
    const beforeRows = ids.map((id) => ({ ...app.server.store.file(id) }));
    const beforeMeetings = [firstMeeting, secondMeeting].map((id) => ({ ...app.server.store.meeting(id) }));
    const beforeTree = (await app.request('GET', '/tree')).data.folders;
    const markDeleted = app.server.store.markFileDeleted;
    let marks = 0;
    app.server.store.markFileDeleted = function (...args) {
      markDeleted.apply(this, args);
      marks += 1;
      if (marks === 2) throw new Error('injected failure after the second material deletion');
    };
    try {
      assert.equal((await app.request('POST', '/admin/folders/delete', { dateKey: '2026-12-03' })).status, 500);
      assert.equal(marks, 2);
      assert.deepEqual(ids.map((id) => ({ ...app.server.store.file(id) })), beforeRows);
      assert.deepEqual([firstMeeting, secondMeeting].map((id) => ({ ...app.server.store.meeting(id) })), beforeMeetings);
      assert.deepEqual((await app.request('GET', '/tree')).data.folders, beforeTree);
      await assertRaw(app, first.data.id, pdf, MIME.pdf);
      await assertRaw(app, second.data.id, excelFixture('xls'), MIME.xls);
      await assertRaw(app, second.data.id, excelFixture('xls'), MIME.xls, '/download/original');
    } finally { app.server.store.markFileDeleted = markDeleted; }
  } finally { await app.close(); }
});

it('allows deleted Excel names to be reused without importing retired PDF aliases after restart', async () => {
  const pdf = await pdfFixture();
  let app = await start();
  try {
    const meetingId = await app.meeting();
    const old = await app.upload(meetingId, '재사용.xlsx', excelFixture('xlsx'));
    assert.equal(old.status, 200);
    assert.equal((await app.request('POST', `/admin/files/${old.data.id}/delete`)).status, 200);
    const reused = await app.upload(meetingId, '재사용.xlsx', excelFixture('xlsx'));
    assert.equal(reused.status, 200, JSON.stringify(reused));
    assert.notEqual(reused.data.id, old.data.id);
    const direct = await app.upload(meetingId, '이전PDF.pdf', pdf);
    assert.equal(direct.status, 200);
    const replaced = await app.upload(meetingId, '최신표.xls', excelFixture('xls'), direct.data.id);
    assert.equal(replaced.status, 200);
    const retiredAlias = path.join(app.root, direct.data.path);
    fs.mkdirSync(path.dirname(retiredAlias), { recursive: true });
    fs.writeFileSync(retiredAlias, pdf);
    await app.close();
    app = await start(app.root);
    const tree = await filesInTree(app, meetingId);
    assert.deepEqual(tree.map((file) => file.id).sort(), [reused.data.id, direct.data.id].sort());
    assert.deepEqual(tree.map((file) => file.name).sort(), ['재사용.xlsx', '최신표.xls'].sort());
    assert.equal(app.server.store.file(old.data.id).deleted, 1);
    await assertRaw(app, reused.data.id, excelFixture('xlsx'), MIME.xlsx, '/download/original');
    await assertRaw(app, direct.data.id, excelFixture('xls'), MIME.xls, '/download/original');
  } finally { await app.close(); }
});

it('downloads a consistent mixed meeting snapshot when an Excel generation changes during ZIP composition', async () => {
  const pdf = await pdfFixture();
  const app = await start();
  try {
    const meetingId = await app.meeting();
    const first = await app.upload(meetingId, '[기획] 첫째.pdf', pdf);
    const second = await app.upload(meetingId, '[교무] 둘째.xls', excelFixture('xls'));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const row = { ...app.server.store.file(second.data.id) };
    const oldPath = row.content_path || row.rel_path;
    const newGeneration = '.test-zip-replacement.xlsx';
    fs.writeFileSync(path.join(app.root, newGeneration), excelFixture('xlsx'));
    const memosFor = app.server.store.memosFor;
    let replaced = false;
    app.server.store.memosFor = function (...args) {
      if (!replaced && args[1] === first.data.id) {
        replaced = true;
        this.tx(() => this.updateFileBytes(second.data.id, { name: '[교무] 최신.xlsx', relPath: row.rel_path.replace(/[^/]+$/, '[교무] 최신.xlsx'),
          contentPath: newGeneration, originalPath: '', originalName: '', originalSha256: '',
          size: xlsxBytes.length, sha256: hash(xlsxBytes), updatedAt: new Date().toISOString() }));
      }
      return memosFor.apply(this, args);
    };
    try {
      const response = await app.raw(`/download/meeting?id=${meetingId}`);
      assert.equal(response.status, 200);
      const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
      assert.equal(replaced, true);
      assert.deepEqual(Object.keys(entries).sort(), ['별첨/기획/[기획] 첫째.pdf', '별첨/교무/[교무] 둘째.xls'].sort());
      assert.equal(hash(entries['별첨/기획/[기획] 첫째.pdf']), hash(pdf));
      assert.equal(hash(entries['별첨/교무/[교무] 둘째.xls']), hash(excelFixture('xls')));
      assert.equal(hash(fs.readFileSync(path.join(app.root, oldPath))), hash(excelFixture('xls')));
      assert.equal((await filesInTree(app, meetingId)).find((file) => file.id === second.data.id).name, '[교무] 최신.xlsx');
      await assertRaw(app, second.data.id, excelFixture('xlsx'), MIME.xlsx);
    } finally { app.server.store.memosFor = memosFor; }
  } finally { await app.close(); }
});
