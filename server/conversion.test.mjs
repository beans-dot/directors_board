import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { createApiServer } from './api.mjs';

// These containers exercise upload validation. Actual conversion is injected so
// this suite does not depend on an installed office suite or a remote service.
function buildOfficeFixture(extension) {
  if (extension === 'xlsx') return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>'),
  }));
  if (extension === 'hwpx') return Buffer.from(zipSync({
    mimetype: strToU8('application/hwp+zip'),
    'version.xml': strToU8('<version major="5" minor="1" micro="1" buildNumber="0"/>'),
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="Contents/content.hpf"/></rootfiles></container>'),
    'Contents/content.hpf': strToU8('<package><manifest><item id="section0" href="section0.xml" media-type="application/xml"/></manifest><spine><itemref idref="section0"/></spine></package>'),
    'Contents/section0.xml': strToU8('<sec xmlns="http://www.hancom.co.kr/hwpml/2011/section"><p><run><t>회의 자료</t></run></p></sec>'),
  }));
  // A CFB v3 container with a directory and one empty format-specific stream.
  const bytes = Buffer.alloc(1536);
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
  bytes.writeUInt32LE(1, 76);
  function directory(offset, name, type, child) {
    Buffer.from(`${name}\0`, 'utf16le').copy(bytes, offset);
    bytes.writeUInt16LE((name.length + 1) * 2, offset + 64);
    bytes[offset + 66] = type;
    bytes[offset + 67] = 1;
    bytes.writeUInt32LE(0xffffffff, offset + 68);
    bytes.writeUInt32LE(0xffffffff, offset + 72);
    bytes.writeUInt32LE(child, offset + 76);
    bytes.writeUInt32LE(0xfffffffe, offset + 116);
  }
  directory(512, 'Root Entry', 5, 1);
  directory(640, extension === 'xls' ? 'Workbook' : 'FileHeader', 2, 0xffffffff);
  for (let offset = 1024; offset < 1536; offset += 4) bytes.writeUInt32LE(0xffffffff, offset);
  bytes.writeUInt32LE(0xfffffffe, 1024);
  bytes.writeUInt32LE(0xfffffffd, 1028);
  return bytes;
}

const officeFixtures = new Map();
function officeFixture(extension) {
  if (!officeFixtures.has(extension)) officeFixtures.set(extension, buildOfficeFixture(extension));
  return Buffer.from(officeFixtures.get(extension));
}

async function pdfFixture(pages = 1, width = 400) {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < pages; index += 1) pdf.addPage([width, 500]);
  return Buffer.from(await pdf.save({ addDefaultPage: false }));
}

const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const cookieOf = (response) => response.headers.get('set-cookie').split(';')[0];

async function start(options = {}, root = fs.mkdtempSync(path.join(os.tmpdir(), 'depthm-conversion-'))) {
  const server = createApiServer(root, { dbPath: path.join(root, '.depthm.sqlite'), ...options });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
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
  const upload = async (meetingId, name, bytes, replaceId) => {
    const route = replaceId ? `files/${replaceId}/replace` : `meetings/${meetingId}/files`;
    const response = await fetch(`${base}/admin/${route}`, { method: 'POST',
      headers: { 'X-Depthm-Request': '1', Cookie: cookie, 'X-Category': encodeURIComponent('별첨'), 'X-File-Name': encodeURIComponent(name) }, body: bytes });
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
  return result.data.folders.find((folder) => folder.id === meetingId).children.find((folder) => folder.name === '별첨').children;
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

async function waitForConversion(entering, pending) {
  let timer;
  try {
    await Promise.race([
      entering,
      pending.then((result) => assert.fail(`request ended before invoking converter: ${JSON.stringify(result)}`)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('converter was not invoked within 10 seconds')), 10_000); }),
    ]);
  } finally { clearTimeout(timer); }
}

it('converts all four office formats to viewable PDFs and preserves exact downloadable originals across restart', async () => {
  const converted = await pdfFixture();
  const calls = [];
  let app = await start({ convertDocument: async (input) => { calls.push(input); return new Uint8Array(converted); } });
  try {
    const meetingId = await app.meeting();
    const uploaded = [];
    for (const extension of ['xlsx', 'xls', 'hwp', 'hwpx']) {
      const name = `[교무 별첨${uploaded.length + 1}] 회의자료.${extension === 'xlsx' ? 'XLSX' : extension}`;
      const original = officeFixture(extension);
      const result = await app.upload(meetingId, name, original);
      assert.equal(result.status, 200, JSON.stringify(result));
      const pdfName = name.replace(/\.[^.]+$/, '.pdf');
      assert.equal(result.data.name, pdfName);
      assert.equal(calls.at(-1).name, name);
      assert.equal(calls.at(-1).extension, extension);
      assert.equal(hash(calls.at(-1).bytes), hash(original));
      assert.ok(calls.at(-1).signal instanceof AbortSignal);
      uploaded.push({ id: result.data.id, name, pdfName, original, extension });
    }
    assert.equal(calls.length, 4);
    for (const file of await filesInTree(app, meetingId)) {
      const expected = uploaded.find((item) => item.id === file.id);
      assert.equal(file.name, expected.pdfName);
      assert.equal(file.mimeType, 'application/pdf');
      assert.equal(file.isPdf, true);
      assert.equal(file.originalName, expected.name);
      assert.equal(file.originalExtension, expected.extension);
      assert.equal(file.size, converted.length);
    }
    await app.close();
    app = await start({ convertDocument: async () => { assert.fail('stored documents must not be reconverted while reading'); } }, app.root);
    for (const file of uploaded) {
      const viewed = await app.raw(`/file?id=${file.id}`);
      assert.equal(viewed.status, 200);
      assert.match(viewed.headers.get('content-type'), /^application\/pdf\b/);
      assert.equal(hash(Buffer.from(await viewed.arrayBuffer())), hash(converted));
      const original = await app.raw(`/download/original?id=${file.id}`);
      assert.equal(original.status, 200);
      assert.match(original.headers.get('content-disposition'), /^attachment;/);
      assert.ok(original.headers.get('content-disposition').includes(encodeURIComponent(file.name)));
      assert.doesNotMatch(original.headers.get('content-type'), /application\/pdf/);
      assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(file.original));
      const download = await app.raw(`/download/file?id=${file.id}`);
      assert.equal(download.status, 200);
      assert.equal(hash(Buffer.from(await download.arrayBuffer())), hash(converted));
    }
    const zipResponse = await app.raw(`/download/meeting?id=${meetingId}`);
    assert.equal(zipResponse.status, 200);
    const entries = unzipSync(new Uint8Array(await zipResponse.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), uploaded.map((file) => `별첨/${file.pdfName}`).sort());
    for (const bytes of Object.values(entries)) assert.equal(hash(bytes), hash(converted));
    assert.equal((await app.raw(`/download/original?id=${uploaded[0].id}`, '')).status, 401);
    assert.equal((await app.raw('/download/original?id=f_missing')).status, 404);
  } finally { await app.close(); }
});

it('keeps PDF memo editing and annotated downloads available for converted documents without changing originals', async () => {
  const converted = await pdfFixture();
  const original = officeFixture('hwpx');
  const app = await start({ convertDocument: async () => converted });
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '필기 가능한 한글자료.hwpx', original);
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded));
    const saved = await app.request('PUT', '/admin/officers', { officers: [{ id: 'user_convert1', position: '교무처장', name: '검증 사용자' }] });
    assert.equal(saved.status, 200);
    const response = await fetch(`${app.base}/login`, { method: 'POST', headers: { 'X-Depthm-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ officerId: 'user_convert1' }) });
    assert.equal(response.status, 200);
    const userCookie = cookieOf(response);
    await response.arrayBuffer();
    const annotation = { id: '11111111-1111-4111-8111-111111111111', driveFileId: uploaded.data.id,
      page: 1, x: 0.2, y: 0.3, w: 0.02, h: 0.02, type: 'pin', content: '변환 후 검토 메모', color: '#2f6fed', status: 'active', version: 1,
      createdAt: '2026-12-03T01:00:00.000Z', updatedAt: '2026-12-03T01:00:00.000Z' };
    const put = await app.request('PUT', '/memos', { annotation }, userCookie);
    assert.equal(put.status, 200, JSON.stringify(put));
    const memos = await app.request('GET', `/memos?fileId=${uploaded.data.id}`, undefined, userCookie);
    assert.equal(memos.status, 200);
    assert.equal(memos.data.annotations[0].content, annotation.content);
    const download = await app.raw(`/download/file?id=${uploaded.data.id}`, userCookie);
    assert.equal(download.status, 200);
    const annotated = Buffer.from(await download.arrayBuffer());
    assert.notEqual(hash(annotated), hash(converted));
    assert.equal((await PDFDocument.load(annotated)).getPageCount(), 1);
    const zip = await app.raw(`/download/meeting?id=${meetingId}`, userCookie);
    const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    assert.notEqual(hash(Object.values(entries)[0]), hash(converted));
    const raw = await app.raw(`/file?id=${uploaded.data.id}`, userCookie);
    assert.equal(hash(Buffer.from(await raw.arrayBuffer())), hash(converted));
    const downloadedOriginal = await app.raw(`/download/original?id=${uploaded.data.id}`, userCookie);
    assert.equal(hash(Buffer.from(await downloadedOriginal.arrayBuffer())), hash(original));
  } finally { await app.close(); }
});

it('preserves IDs and order when replacing PDF and office materials, clearing stale original attachments', async () => {
  const converted = await pdfFixture();
  const direct = await pdfFixture(2);
  const app = await start({ convertDocument: async () => converted });
  try {
    const meetingId = await app.meeting();
    const first = await app.upload(meetingId, '[교무] 최초.xlsx', officeFixture('xlsx'));
    const second = await app.upload(meetingId, '[학생] 유지.pdf', direct);
    assert.equal(first.status, 200, JSON.stringify(first));
    assert.equal(second.status, 200);
    const order = (await filesInTree(app, meetingId)).map((file) => file.id);
    const toOffice = await app.upload(meetingId, '[행정] 새원본.hwp', officeFixture('hwp'), first.data.id);
    assert.equal(toOffice.status, 200, JSON.stringify(toOffice));
    assert.equal(toOffice.data.id, first.data.id);
    let tree = await filesInTree(app, meetingId);
    assert.deepEqual(tree.map((file) => file.id), order);
    assert.equal(tree.find((file) => file.id === first.data.id).originalName, '[행정] 새원본.hwp');
    const toPdf = await app.upload(meetingId, '[기획] 직접.pdf', direct, first.data.id);
    assert.equal(toPdf.status, 200, JSON.stringify(toPdf));
    assert.equal(toPdf.data.id, first.data.id);
    tree = await filesInTree(app, meetingId);
    assert.deepEqual(tree.map((file) => file.id), order);
    const replaced = tree.find((file) => file.id === first.data.id);
    assert.equal(replaced.name, '[기획] 직접.pdf');
    assert.ok(!replaced.originalName);
    assert.ok(!replaced.originalExtension);
    const gone = await app.raw(`/download/original?id=${first.data.id}`);
    assert.equal(gone.status, 404);
    assert.equal((await gone.json()).error.code, 'ORIGINAL_NOT_FOUND');
    const directRead = await app.raw(`/file?id=${first.data.id}`);
    assert.equal(hash(Buffer.from(await directRead.arrayBuffer())), hash(direct));
    const back = await app.upload(meetingId, '[교무] 다시.hwpx', officeFixture('hwpx'), first.data.id);
    assert.equal(back.status, 200, JSON.stringify(back));
    assert.equal(back.data.id, first.data.id);
    const original = await app.raw(`/download/original?id=${first.data.id}`);
    assert.equal(original.status, 200);
    assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(officeFixture('hwpx')));
  } finally { await app.close(); }
});

it('does not publish partial uploads or alter existing materials when conversion fails or returns an invalid PDF', async () => {
  const good = await pdfFixture();
  const emptyPdf = await pdfFixture(0);
  let convert = async () => good;
  const app = await start({ convertDocument: (input) => convert(input) });
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '원본.xlsx', officeFixture('xlsx'));
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded));
    for (const failConversion of [
      async () => { throw new Error('remote converter failed'); },
      async () => Buffer.from('%PDF-1.7\nnot a real PDF'),
      async () => Buffer.from('not a PDF at all'),
      async () => emptyPdf,
    ]) {
      convert = failConversion;
      const beforeDisk = diskSnapshot(app.root);
      const beforeRow = { ...app.server.store.file(uploaded.data.id) };
      const beforeTree = await filesInTree(app, meetingId);
      const failedNew = await app.upload(meetingId, '실패.hwpx', officeFixture('hwpx'));
      assertError(failedNew, 422, 'CONVERSION_FAILED');
      const failedReplacement = await app.upload(meetingId, '교체실패.hwp', officeFixture('hwp'), uploaded.data.id);
      assertError(failedReplacement, 422, 'CONVERSION_FAILED');
      assert.deepEqual(diskSnapshot(app.root), beforeDisk);
      assert.deepEqual({ ...app.server.store.file(uploaded.data.id) }, beforeRow);
      assert.deepEqual(await filesInTree(app, meetingId), beforeTree);
      assert.equal(app.server.store.filesFor(meetingId).length, 1);
      const original = await app.raw(`/download/original?id=${uploaded.data.id}`);
      assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(officeFixture('xlsx')));
    }
  } finally { await app.close(); }
});

it('rejects name collisions and mismatched office containers without overwriting any stored data', async () => {
  const pdf = await pdfFixture();
  let calls = 0;
  const app = await start({ convertDocument: async () => { calls += 1; return pdf; } });
  try {
    const meetingId = await app.meeting();
    const first = await app.upload(meetingId, '같은이름.xlsx', officeFixture('xlsx'));
    const second = await app.upload(meetingId, '다른이름.hwp', officeFixture('hwp'));
    assert.equal(first.status, 200, JSON.stringify(first));
    assert.equal(second.status, 200, JSON.stringify(second));
    const before = diskSnapshot(app.root);
    const rows = app.server.store.filesFor(meetingId).map((file) => ({ ...file }));
    const collision = await app.upload(meetingId, '같은이름.hwpx', officeFixture('hwpx'));
    assertError(collision, 409, 'CONFLICT');
    const replaceCollision = await app.upload(meetingId, '같은이름.xls', officeFixture('xls'), second.data.id);
    assertError(replaceCollision, 409, 'CONFLICT');
    assert.deepEqual(diskSnapshot(app.root), before);
    assert.deepEqual(app.server.store.filesFor(meetingId).map((file) => ({ ...file })), rows);
    const callsBeforeInvalid = calls;
    const emptyZip = Buffer.from(zipSync({ 'unrelated.txt': strToU8('no office package') }));
    for (const [name, bytes] of [
      ['거짓.xlsx', pdf], ['거짓.hwpx', officeFixture('xlsx')],
      ['거짓.xls', Buffer.alloc(512)], ['짧음.hwp', officeFixture('hwp').subarray(0, 8)],
      ['빈패키지.xlsx', emptyZip], ['빈패키지.hwpx', emptyZip], ['지원안함.docx', officeFixture('xlsx')],
    ]) {
      const invalid = await app.upload(meetingId, name, bytes);
      assert.equal(invalid.status, 400, `${name}: ${JSON.stringify(invalid)}`);
      assert.equal(invalid.ok, false);
    }
    assert.equal(calls, callsBeforeInvalid, 'invalid containers must not be sent to conversion');
    assert.deepEqual(diskSnapshot(app.root), before);
    assert.deepEqual(app.server.store.filesFor(meetingId).map((file) => ({ ...file })), rows);
  } finally { await app.close(); }
});

it('reports an unavailable converter and a bounded timeout with cancellation without saving partial files', async () => {
  const unconfigured = await start({ convertDocument: null });
  try {
    const home = await unconfigured.request('GET', '/admin/home');
    assert.equal(home.status, 200);
    assert.equal(home.data.settings.documentConversionConfigured, false);
    const meetingId = await unconfigured.meeting();
    const before = diskSnapshot(unconfigured.root);
    const result = await unconfigured.upload(meetingId, '변환기없음.xlsx', officeFixture('xlsx'));
    assertError(result, 503, 'CONVERTER_NOT_CONFIGURED');
    assert.equal(unconfigured.server.store.filesFor(meetingId).length, 0);
    assert.deepEqual(diskSnapshot(unconfigured.root), before);
    const direct = await unconfigured.upload(meetingId, '직접PDF.pdf', await pdfFixture());
    assert.equal(direct.status, 200, JSON.stringify(direct));
  } finally { await unconfigured.close(); }
  let signal;
  let complete;
  const app = await start({ conversionTimeoutMs: 30, convertDocument: (input) => { signal = input.signal; return new Promise((resolve) => { complete = resolve; }); } });
  try {
    const meetingId = await app.meeting();
    const before = diskSnapshot(app.root);
    const result = await app.upload(meetingId, '시간초과.hwpx', officeFixture('hwpx'));
    assertError(result, 504, 'CONVERSION_TIMEOUT');
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, true);
    assert.equal(app.server.store.filesFor(meetingId).length, 0);
    assert.deepEqual(diskSnapshot(app.root), before);
    complete(await pdfFixture());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(app.server.store.filesFor(meetingId).length, 0, 'a late converter result must not publish a timed-out upload');
    assert.deepEqual(diskSnapshot(app.root), before);
  } finally { await app.close(); }
});

it('does not resurrect or overwrite materials changed by another request while conversion is running', async () => {
  const converted = await pdfFixture();
  const newerPdf = await pdfFixture(2, 450);
  let release;
  let started;
  let entering = new Promise((resolve) => { started = resolve; });
  const app = await start({ convertDocument: () => { started(); return new Promise((resolve) => { release = () => resolve(converted); }); } });
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '기존.pdf', converted);
    assert.equal(uploaded.status, 200);
    let pending = app.upload(meetingId, '느린변환.xlsx', officeFixture('xlsx'), uploaded.data.id);
    await waitForConversion(entering, pending);
    const newer = await app.upload(meetingId, '최신수정.pdf', newerPdf, uploaded.data.id);
    assert.equal(newer.status, 200, JSON.stringify(newer));
    const before = diskSnapshot(app.root);
    const row = { ...app.server.store.file(uploaded.data.id) };
    release();
    let conflict = await pending;
    assert.equal(conflict.status, 409, JSON.stringify(conflict));
    assert.deepEqual(diskSnapshot(app.root), before);
    assert.deepEqual({ ...app.server.store.file(uploaded.data.id) }, row);
    const current = await app.raw(`/file?id=${uploaded.data.id}`);
    assert.equal(hash(Buffer.from(await current.arrayBuffer())), hash(newerPdf));
    entering = new Promise((resolve) => { started = resolve; });
    pending = app.upload(meetingId, '삭제중.hwpx', officeFixture('hwpx'), uploaded.data.id);
    await waitForConversion(entering, pending);
    const deleted = await app.request('POST', `/admin/files/${uploaded.data.id}/delete`);
    assert.equal(deleted.status, 200);
    const afterDelete = diskSnapshot(app.root);
    release();
    conflict = await pending;
    assert.equal(conflict.status, 409, JSON.stringify(conflict));
    assert.equal(app.server.store.file(uploaded.data.id).deleted, 1);
    assert.deepEqual(diskSnapshot(app.root), afterDelete);
    assert.equal((await filesInTree(app, meetingId)).length, 0);
    assert.equal((await app.raw(`/download/original?id=${uploaded.data.id}`)).status, 404);
  } finally { release?.(); await app.close(); }
});

it('rolls back both database changes and new disk generations when saving fails after the SQL write', async () => {
  const pdf = await pdfFixture();
  const app = await start({ convertDocument: async () => pdf });
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '저장된자료.xlsx', officeFixture('xlsx'));
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded));
    const beforeDisk = diskSnapshot(app.root);
    const beforeRows = app.server.store.filesFor(meetingId).map((file) => ({ ...file }));
    const beforeTree = await filesInTree(app, meetingId);
    const insert = app.server.store.insertFile;
    app.server.store.insertFile = function (...args) {
      insert.apply(this, args);
      throw new Error('injected failure after inserting a file');
    };
    try {
      for (const [name, bytes] of [['저장실패.hwp', officeFixture('hwp')], ['직접PDF실패.pdf', pdf]]) {
        const result = await app.upload(meetingId, name, bytes);
        assert.equal(result.status, 500, JSON.stringify(result));
        assert.equal(result.ok, false);
        assert.deepEqual(diskSnapshot(app.root), beforeDisk);
        assert.deepEqual(app.server.store.filesFor(meetingId).map((file) => ({ ...file })), beforeRows);
        assert.deepEqual(await filesInTree(app, meetingId), beforeTree);
      }
    } finally { app.server.store.insertFile = insert; }
    const update = app.server.store.updateFileBytes;
    app.server.store.updateFileBytes = function (...args) {
      update.apply(this, args);
      throw new Error('injected failure after updating a file');
    };
    try {
      for (const [name, bytes] of [['교체실패.hwpx', officeFixture('hwpx')], ['PDF교체실패.pdf', pdf]]) {
        const result = await app.upload(meetingId, name, bytes, uploaded.data.id);
        assert.equal(result.status, 500, JSON.stringify(result));
        assert.equal(result.ok, false);
        assert.deepEqual(diskSnapshot(app.root), beforeDisk);
        assert.deepEqual(app.server.store.filesFor(meetingId).map((file) => ({ ...file })), beforeRows);
        assert.deepEqual(await filesInTree(app, meetingId), beforeTree);
        const raw = await app.raw(`/file?id=${uploaded.data.id}`);
        assert.equal(hash(Buffer.from(await raw.arrayBuffer())), hash(pdf));
        const original = await app.raw(`/download/original?id=${uploaded.data.id}`);
        assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(officeFixture('xlsx')));
      }
    } finally { app.server.store.updateFileBytes = update; }
  } finally { await app.close(); }
});

it('allows deleted names to be reused and does not import retired PDF aliases as duplicates after restart', async () => {
  const pdf = await pdfFixture();
  const newer = await pdfFixture(2, 450);
  let app = await start({ convertDocument: async () => pdf });
  try {
    const meetingId = await app.meeting();
    const old = await app.upload(meetingId, '재사용.pdf', pdf);
    assert.equal(old.status, 200);
    assert.equal((await app.request('POST', `/admin/files/${old.data.id}/delete`)).status, 200);
    const reused = await app.upload(meetingId, '재사용.xlsx', officeFixture('xlsx'));
    assert.equal(reused.status, 200, JSON.stringify(reused));
    assert.notEqual(reused.data.id, old.data.id);
    const officeToPdf = await app.upload(meetingId, '변환자료최신.pdf', newer, reused.data.id);
    assert.equal(officeToPdf.status, 200, JSON.stringify(officeToPdf));
    const direct = await app.upload(meetingId, '직접등록.pdf', pdf);
    assert.equal(direct.status, 200);
    const directReplace = await app.upload(meetingId, '직접등록최신.pdf', newer, direct.data.id);
    assert.equal(directReplace.status, 200);
    // Reproduce an old alias left behind by a crash or a restored backup.
    fs.writeFileSync(path.join(app.root, '26.12.03.', '별첨', '재사용.pdf'), pdf);
    fs.writeFileSync(path.join(app.root, '26.12.03.', '별첨', '직접등록.pdf'), pdf);
    await app.close();
    app = await start({ convertDocument: async () => pdf }, app.root);
    const tree = await filesInTree(app, meetingId);
    assert.deepEqual(tree.map((file) => file.id).sort(), [reused.data.id, direct.data.id].sort());
    assert.deepEqual(tree.map((file) => file.name).sort(), ['변환자료최신.pdf', '직접등록최신.pdf'].sort());
    assert.equal(app.server.store.file(old.data.id).deleted, 1);
    for (const file of tree) {
      const raw = await app.raw(`/file?id=${file.id}`);
      assert.equal(hash(Buffer.from(await raw.arrayBuffer())), hash(newer));
      const original = await app.raw(`/download/original?id=${file.id}`);
      assert.equal(original.status, 404);
      assert.equal((await original.json()).error.code, 'ORIGINAL_NOT_FOUND');
    }
    const again = await app.upload(meetingId, '재사용.hwpx', officeFixture('hwpx'));
    assert.equal(again.status, 200, JSON.stringify(again));
    assert.equal((await filesInTree(app, meetingId)).length, 3);
    const original = await app.raw(`/download/original?id=${again.data.id}`);
    assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(officeFixture('hwpx')));
  } finally { await app.close(); }
});

it('keeps the published PDF and source readable when marking one material deleted fails after SQL', async () => {
  const pdf = await pdfFixture();
  const source = officeFixture('xlsx');
  const app = await start({ convertDocument: async () => pdf });
  try {
    const meetingId = await app.meeting();
    const uploaded = await app.upload(meetingId, '삭제실패.xlsx', source);
    assert.equal(uploaded.status, 200);
    const beforeRow = { ...app.server.store.file(uploaded.data.id) };
    const beforeTree = await filesInTree(app, meetingId);
    const publishedFiles = diskSnapshot(app.root);
    const markDeleted = app.server.store.markFileDeleted;
    app.server.store.markFileDeleted = function (...args) {
      markDeleted.apply(this, args);
      throw new Error('injected failure after marking a material deleted');
    };
    try {
      const failed = await app.request('POST', `/admin/files/${uploaded.data.id}/delete`);
      assert.equal(failed.status, 500, JSON.stringify(failed));
      assert.deepEqual({ ...app.server.store.file(uploaded.data.id) }, beforeRow);
      assert.deepEqual(await filesInTree(app, meetingId), beforeTree);
      const after = new Map(diskSnapshot(app.root));
      for (const [name, sha256] of publishedFiles) assert.equal(after.get(name), sha256, `active content disappeared: ${name}`);
      const viewed = await app.raw(`/file?id=${uploaded.data.id}`);
      assert.equal(viewed.status, 200);
      assert.equal(hash(Buffer.from(await viewed.arrayBuffer())), hash(pdf));
      const original = await app.raw(`/download/original?id=${uploaded.data.id}`);
      assert.equal(original.status, 200);
      assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(source));
    } finally { app.server.store.markFileDeleted = markDeleted; }
  } finally { await app.close(); }
});

it('rolls back every meeting and material when deleting a date folder fails midway', async () => {
  const pdf = await pdfFixture();
  const app = await start({ convertDocument: async () => pdf });
  try {
    const firstMeeting = await app.meeting();
    const secondMeeting = await app.meeting();
    const sources = [officeFixture('xlsx'), officeFixture('hwpx')];
    const first = await app.upload(firstMeeting, '첫회의.xlsx', sources[0]);
    const second = await app.upload(secondMeeting, '두번째회의.hwpx', sources[1]);
    assert.equal(first.status, 200, JSON.stringify(first));
    assert.equal(second.status, 200, JSON.stringify(second));
    const fileIds = [first.data.id, second.data.id];
    const beforeRows = fileIds.map((id) => ({ ...app.server.store.file(id) }));
    const beforeMeetings = [firstMeeting, secondMeeting].map((id) => ({ ...app.server.store.meeting(id) }));
    const beforeTree = (await app.request('GET', '/tree')).data.folders;
    const publishedFiles = diskSnapshot(app.root);
    const markDeleted = app.server.store.markFileDeleted;
    let marks = 0;
    app.server.store.markFileDeleted = function (...args) {
      markDeleted.apply(this, args);
      marks += 1;
      if (marks === 2) throw new Error('injected failure after deleting the second material');
    };
    try {
      const failed = await app.request('POST', '/admin/folders/delete', { dateKey: '2026-12-03' });
      assert.equal(failed.status, 500, JSON.stringify(failed));
      assert.equal(marks, 2);
      assert.deepEqual(fileIds.map((id) => ({ ...app.server.store.file(id) })), beforeRows);
      assert.deepEqual([firstMeeting, secondMeeting].map((id) => ({ ...app.server.store.meeting(id) })), beforeMeetings);
      assert.deepEqual((await app.request('GET', '/tree')).data.folders, beforeTree);
      const after = new Map(diskSnapshot(app.root));
      for (const [name, sha256] of publishedFiles) assert.equal(after.get(name), sha256, `active content disappeared: ${name}`);
      for (const [index, id] of fileIds.entries()) {
        const viewed = await app.raw(`/file?id=${id}`);
        assert.equal(viewed.status, 200);
        assert.equal(hash(Buffer.from(await viewed.arrayBuffer())), hash(pdf));
        const original = await app.raw(`/download/original?id=${id}`);
        assert.equal(original.status, 200);
        assert.equal(hash(Buffer.from(await original.arrayBuffer())), hash(sources[index]));
      }
    } finally { app.server.store.markFileDeleted = markDeleted; }
  } finally { await app.close(); }
});

it('downloads one consistent meeting generation when another material is replaced during ZIP composition', async () => {
  const firstPdf = await pdfFixture(1, 400);
  const oldSecondPdf = await pdfFixture(1, 410);
  const newSecondPdf = await pdfFixture(2, 450);
  const app = await start({ convertDocument: null });
  try {
    const meetingId = await app.meeting();
    const first = await app.upload(meetingId, '[기획] 첫째.pdf', firstPdf);
    const second = await app.upload(meetingId, '[교무] 둘째.pdf', oldSecondPdf);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const secondRow = { ...app.server.store.file(second.data.id) };
    const oldSecondPath = secondRow.content_path || secondRow.rel_path;
    const newGeneration = '.test-zip-replacement.pdf';
    fs.writeFileSync(path.join(app.root, newGeneration), newSecondPdf);
    const memosFor = app.server.store.memosFor;
    let replaced = false;
    app.server.store.memosFor = function (...args) {
      if (!replaced && args[1] === first.data.id) {
        replaced = true;
        // Publish another material generation at a deterministic point after
        // the download started, retaining the old immutable bytes as uploads do.
        this.tx(() => this.updateFileBytes(second.data.id, {
          name: '[교무] 둘째최신.pdf', relPath: secondRow.rel_path.replace(/[^/]+$/, '[교무] 둘째최신.pdf'),
          contentPath: newGeneration, originalPath: '', originalName: '', originalSha256: '',
          size: newSecondPdf.length, sha256: hash(newSecondPdf), updatedAt: new Date().toISOString(),
        }));
      }
      return memosFor.apply(this, args);
    };
    try {
      const response = await app.raw(`/download/meeting?id=${meetingId}`);
      assert.equal(response.status, 200);
      const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
      assert.equal(replaced, true);
      assert.deepEqual(Object.keys(entries).sort(), ['별첨/[기획] 첫째.pdf', '별첨/[교무] 둘째.pdf'].sort());
      assert.equal(hash(entries['별첨/[기획] 첫째.pdf']), hash(firstPdf));
      assert.equal(hash(entries['별첨/[교무] 둘째.pdf']), hash(oldSecondPdf));
      assert.equal(hash(fs.readFileSync(path.join(app.root, oldSecondPath))), hash(oldSecondPdf));
      const tree = await filesInTree(app, meetingId);
      assert.equal(tree.find((file) => file.id === second.data.id).name, '[교무] 둘째최신.pdf');
      const latest = await app.raw(`/file?id=${second.data.id}`);
      assert.equal(latest.status, 200);
      assert.equal(hash(Buffer.from(await latest.arrayBuffer())), hash(newSecondPdf));
    } finally { app.server.store.memosFor = memosFor; }
  } finally { await app.close(); }
});
