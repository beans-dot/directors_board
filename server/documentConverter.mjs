import { createHash, createHmac, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_PDF_BYTES = 60 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const SUPPORTED_EXTENSIONS = new Set(['xls', 'xlsx', 'hwp', 'hwpx']);

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function converterEndpoint(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/converter/from-file`;
    return url.toString();
  } catch {
    return null;
  }
}

function tokenFor(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function readResponse(response, signal, maxPdfBytes, maxJsonBytes) {
  if (!response.body) throw failure(422, 'CONVERSION_FAILED', '문서 변환 응답이 비어 있습니다.');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let limit = Math.max(maxPdfBytes, maxJsonBytes);
  let prefix = Buffer.alloc(0);
  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      // Trust actual bytes, not MIME labels. Every non-PDF response gets the smaller JSON limit.
      if (prefix.length < 5) prefix = Buffer.concat([prefix, Buffer.from(value.subarray(0, 5 - prefix.length))]);
      if (prefix.length === 5) limit = prefix.equals(Buffer.from('%PDF-')) ? maxPdfBytes : maxJsonBytes;
      if (total > limit) throw failure(422, 'CONVERSION_FAILED', '변환 결과가 허용 크기를 초과했습니다.');
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** ONLYOFFICE Docs 10.0+; the shared secret remains on the application server. */
export function createDocumentConverter(env = process.env, options = {}) {
  const endpoint = converterEndpoint(env.DEPTHM_CONVERTER_URL);
  const secret = String(env.DEPTHM_CONVERTER_SECRET || '');
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = positiveInteger(env.DEPTHM_CONVERTER_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const concurrency = positiveInteger(env.DEPTHM_CONVERTER_MAX_CONCURRENT, 1);
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxPdfBytes = options.maxPdfBytes ?? MAX_PDF_BYTES;
  const maxJsonBytes = options.maxJsonBytes ?? MAX_JSON_BYTES;
  let active = 0;

  const convertDocument = async function ({ bytes, name, extension, signal }) {
    if (!endpoint || !secret.trim()) throw failure(503, 'CONVERTER_NOT_CONFIGURED', '문서 변환 서버 설정이 필요합니다.');
    if (active >= concurrency) throw failure(503, 'CONVERTER_BUSY', '다른 문서를 변환하고 있습니다. 잠시 후 다시 시도해 주세요.');
    const format = String(extension || '').replace(/^\./, '').toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(format) || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw failure(422, 'CONVERSION_FAILED', '변환할 문서 형식 또는 파일 내용이 올바르지 않습니다.');
    }
    if (signal?.aborted) throw failure(422, 'CONVERSION_FAILED', '문서 변환이 취소되었습니다.');

    active += 1;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Conversion deadline exceeded'));
    }, timeoutMs);
    const abort = () => controller.abort(signal.reason || new Error('Conversion cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const key = createHash('sha256').update(bytes).update(randomBytes(24)).digest('hex');
      const params = { async: true, filetype: format, key, outputtype: 'pdf', title: String(name || `document.${format}`), operation: 'converter' };
      // Explicit layout requests all sheets. Unspecified scale/fit retain the
      // workbook's print settings instead of overriding them with 100% scaling.
      if (format === 'xls' || format === 'xlsx') params.spreadsheetLayout = { ignorePrintArea: false };
      const nowSeconds = Math.floor(Date.now() / 1000);
      const token = tokenFor({ ...params, iat: nowSeconds, exp: nowSeconds + Math.ceil(timeoutMs / 1000) + 30 }, secret);
      const requestUrl = new URL(endpoint);
      requestUrl.searchParams.set('shardkey', key);
      let includeFile = true;
      while (true) {
        const form = new FormData();
        form.set('token', token);
        if (includeFile) form.set('file', new Blob([bytes]), String(name || `document.${format}`));
        const response = await abortable(fetchImpl(requestUrl, {
          method: 'POST', body: form, redirect: 'error', signal: controller.signal,
        }), controller.signal);
        if (response.status === 429 || response.status === 503) {
          void response.body?.cancel().catch(() => {});
          throw failure(503, 'CONVERTER_BUSY', '문서 변환 서버가 사용 중입니다. 잠시 후 다시 시도해 주세요.');
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw failure(422, 'CONVERSION_FAILED', '문서 변환 서버에서 파일을 처리하지 못했습니다.');
        }
        const result = await readResponse(response, controller.signal, maxPdfBytes, maxJsonBytes);
        if (result.subarray(0, 5).equals(Buffer.from('%PDF-'))) return new Uint8Array(result);
        if (result.byteLength > maxJsonBytes) throw failure(422, 'CONVERSION_FAILED', '문서 변환 결과가 PDF 형식이 아닙니다.');
        let status;
        try { status = JSON.parse(result.toString('utf8').replace(/^\uFEFF/, '')); } catch {
          throw failure(422, 'CONVERSION_FAILED', '문서 변환 서버의 응답이 올바르지 않습니다.');
        }
        if (!status || Array.isArray(status) || typeof status !== 'object' || status.error !== undefined || status.endConvert !== false) {
          throw failure(422, 'CONVERSION_FAILED', '문서를 PDF로 변환하지 못했습니다. 파일 내용을 확인해 주세요.');
        }
        includeFile = false;
        await delay(pollIntervalMs, undefined, { signal: controller.signal });
      }
    } catch (error) {
      if (timedOut) throw failure(504, 'CONVERSION_TIMEOUT', '문서 변환 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.');
      if (controller.signal.aborted) throw failure(422, 'CONVERSION_FAILED', '문서 변환이 취소되었습니다.');
      if (error?.code && Number.isInteger(error.status)) throw error;
      throw failure(422, 'CONVERSION_FAILED', '문서 변환 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      controller.abort();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      active -= 1;
    }
  };
  convertDocument.configured = Boolean(endpoint && secret.trim());
  return convertDocument;
}
