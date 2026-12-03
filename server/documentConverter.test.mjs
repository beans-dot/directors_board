import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { createDocumentConverter } from './documentConverter.mjs';

const env = { DEPTHM_CONVERTER_URL: 'http://converter.internal:80', DEPTHM_CONVERTER_SECRET: 'server-only-test-secret' };
const pdf = Buffer.from('%PDF-1.7\nconverted document\n%%EOF');
const input = { bytes: new Uint8Array([1, 2, 3]), name: '한글 회의자료.hwpx', extension: 'hwpx' };
const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const checkError = (status, code) => (error) => error.status === status && error.statusCode === status && error.code === code;

function verifyToken(value) {
  const [header, payload, signature] = value.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'HS256', typ: 'JWT' });
  assert.equal(signature, createHmac('sha256', env.DEPTHM_CONVERTER_SECRET).update(`${header}.${payload}`).digest('base64url'));
  return JSON.parse(Buffer.from(payload, 'base64url'));
}

test('requires a valid server URL and a nonempty server secret before making requests', async () => {
  for (const config of [
    {}, { ...env, DEPTHM_CONVERTER_SECRET: ' ' },
    ...['file:///tmp', 'ftp://host', 'http://user:pass@host', 'http://host?x=1', 'http://host#part', 'bad'].map((url) => ({ ...env, DEPTHM_CONVERTER_URL: url })),
  ]) {
    const convert = createDocumentConverter(config, { fetch: () => assert.fail('must not call the service') });
    await assert.rejects(convert(input), checkError(503, 'CONVERTER_NOT_CONFIGURED'));
  }
});

test('uploads bytes directly and signs the exact top-level conversion parameters', async () => {
  const convert = createDocumentConverter({ ...env, DEPTHM_CONVERTER_URL: 'https://converter.internal/prefix/' }, { fetch: async (url, init) => {
    assert.equal(url.origin, 'https://converter.internal');
    assert.equal(url.pathname, '/prefix/converter/from-file');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual([...init.body.keys()].sort(), ['file', 'token']);
    const file = init.body.get('file');
    assert.equal(file.name, input.name);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), input.bytes);
    const claims = verifyToken(init.body.get('token'));
    assert.equal(claims.operation, 'converter');
    assert.equal(claims.filetype, 'hwpx');
    assert.equal(claims.outputtype, 'pdf');
    assert.equal(claims.async, true);
    assert.equal(claims.title, input.name);
    assert.match(claims.key, /^[a-f0-9]{64}$/);
    assert.equal(url.searchParams.get('shardkey'), claims.key);
    assert.equal(claims.url, undefined);
    assert.equal(claims.payload, undefined);
    assert.ok(claims.exp > claims.iat);
    return new Response(pdf, { headers: { 'content-type': 'application/octet-stream' } });
  } });
  const converted = await convert(input);
  assert.ok(converted instanceof Uint8Array);
  assert.deepEqual(Buffer.from(converted), pdf);
});

test('polls the same task without uploading the source again', async () => {
  const calls = [];
  const convert = createDocumentConverter(env, { pollIntervalMs: 1, fetch: async (url, init) => {
    calls.push({ url: String(url), token: init.body.get('token'), file: init.body.get('file') });
    return calls.length < 3 ? json({ endConvert: false, percent: 30 }) : new Response(pdf);
  } });
  await convert(input);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].file);
  assert.equal(calls[1].file, null);
  assert.equal(calls[2].file, null);
  assert.equal(new Set(calls.map((call) => call.url)).size, 1);
  assert.equal(new Set(calls.map((call) => call.token)).size, 1);
});

test('handles every supported format and requests all spreadsheet sheets while retaining source scaling', async () => {
  const keys = [];
  const convert = createDocumentConverter(env, { fetch: async (_url, init) => {
    const claims = verifyToken(init.body.get('token'));
    keys.push(claims.key);
    if (['xls', 'xlsx'].includes(claims.filetype)) {
      assert.deepEqual(claims.spreadsheetLayout, { ignorePrintArea: false });
    } else assert.equal(claims.spreadsheetLayout, undefined);
    return new Response(pdf);
  } });
  for (const extension of ['xls', '.XLSX', 'hwp', 'hwpx']) await convert({ ...input, extension });
  assert.equal(new Set(keys).size, 4);
});

test('rejects vendor errors and never follows a fileUrl or non-PDF response', async () => {
  for (const reply of [
    () => json({ error: -3 }), () => json({ endConvert: true, fileUrl: 'http://private/secret.pdf' }),
    () => json({ endConvert: false, error: -8 }), () => json([]), () => json(null),
    () => new Response('<html>service unavailable</html>'),
    () => new Response('not a PDF', { headers: { 'content-type': 'application/pdf' } }),
    () => new Response('%PDFx malformed'),
  ]) {
    let calls = 0;
    const convert = createDocumentConverter(env, { fetch: async () => { calls += 1; return reply(); } });
    await assert.rejects(convert(input), checkError(422, 'CONVERSION_FAILED'));
    assert.equal(calls, 1);
  }
});

test('maps overload responses to a retryable busy result and other HTTP failures to conversion failure', async () => {
  for (const status of [429, 503, 401, 403, 413, 500, 302]) {
    const convert = createDocumentConverter(env, { fetch: async () => new Response('', { status }) });
    await assert.rejects(convert(input), checkError([429, 503].includes(status) ? 503 : 422, [429, 503].includes(status) ? 'CONVERTER_BUSY' : 'CONVERSION_FAILED'));
  }
});

test('enforces a deadline even when a fetch implementation does not respond to abort', async () => {
  const convert = createDocumentConverter({ ...env, DEPTHM_CONVERTER_TIMEOUT_MS: '20' }, { fetch: () => new Promise(() => {}) });
  await assert.rejects(convert(input), checkError(504, 'CONVERSION_TIMEOUT'));
});

test('the deadline includes polling waits', async () => {
  let calls = 0;
  const convert = createDocumentConverter({ ...env, DEPTHM_CONVERTER_TIMEOUT_MS: '20' }, { fetch: async () => { calls += 1; return json({ endConvert: false }); } });
  await assert.rejects(convert(input), checkError(504, 'CONVERSION_TIMEOUT'));
  assert.equal(calls, 1);
});

test('rejects concurrent work immediately, then releases the slot after success', async () => {
  let finish;
  let calls = 0;
  const convert = createDocumentConverter(env, { fetch: () => {
    calls += 1;
    return calls === 1 ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve(new Response(pdf));
  } });
  const first = convert(input);
  await assert.rejects(convert(input), checkError(503, 'CONVERTER_BUSY'));
  assert.equal(calls, 1);
  finish(new Response(pdf));
  await first;
  await convert(input);
  assert.equal(calls, 2);
});

test('caller cancellation aborts in-flight work and releases its slot', async () => {
  const aborter = new AbortController();
  let calls = 0;
  let requestSignal;
  const convert = createDocumentConverter(env, { fetch: (_url, init) => {
    calls += 1;
    requestSignal = init.signal;
    return calls === 1 ? new Promise(() => {}) : Promise.resolve(new Response(pdf));
  } });
  const pending = convert({ ...input, signal: aborter.signal });
  aborter.abort();
  await assert.rejects(pending, checkError(422, 'CONVERSION_FAILED'));
  assert.equal(requestSignal.aborted, true);
  await convert(input);
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(convert({ ...input, signal: alreadyAborted.signal }), checkError(422, 'CONVERSION_FAILED'));
  assert.equal(calls, 2);
});

test('bounds PDF output even without Content-Length and cancels excess bytes', async () => {
  let cancelled = false;
  const convert = createDocumentConverter(env, { maxPdfBytes: 10, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('%PDF-1.7\nthis is too big')); },
    cancel() { cancelled = true; },
  })) });
  await assert.rejects(convert(input), checkError(422, 'CONVERSION_FAILED'));
  assert.equal(cancelled, true);
});

test('bounds JSON output with correct or misleading Content-Type', async () => {
  for (const contentType of ['application/json', 'application/pdf', 'application/octet-stream']) {
    const convert = createDocumentConverter(env, { maxJsonBytes: 32, fetch: async () => new Response(JSON.stringify({ endConvert: false, padding: 'x'.repeat(100) }), { headers: { 'content-type': contentType } }) });
    await assert.rejects(convert(input), checkError(422, 'CONVERSION_FAILED'));
  }
});

test('streaming PDF body reads also obey the deadline', async () => {
  let cancelled = false;
  const convert = createDocumentConverter({ ...env, DEPTHM_CONVERTER_TIMEOUT_MS: '20' }, { fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('%PDF-1.7\n')); },
    cancel() { cancelled = true; },
  })) });
  await assert.rejects(convert(input), checkError(504, 'CONVERSION_TIMEOUT'));
  assert.equal(cancelled, true);
});

test('network failures and malformed input give controlled errors', async () => {
  const convert = createDocumentConverter(env, { fetch: async () => { throw new Error('sensitive internal URL and secret must not leak'); } });
  await assert.rejects(convert(input), (error) => {
    assert.equal(error.message.includes('sensitive'), false);
    return checkError(422, 'CONVERSION_FAILED')(error);
  });
  for (const data of [{ ...input, extension: 'exe' }, { ...input, bytes: new Uint8Array() }, { ...input, bytes: 'text' }]) {
    await assert.rejects(convert(data), checkError(422, 'CONVERSION_FAILED'));
  }
});
