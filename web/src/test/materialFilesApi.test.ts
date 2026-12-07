import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAttachmentDepartment, deleteAttachmentDepartment, downloadOriginalFile, fetchMaterialDocument,
  renameAttachmentDepartment, reorderAttachmentDepartments, replaceMaterialFile, uploadMaterialFile,
} from '../api/materials';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('material source API', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('updates the department catalog using the stable ID and the authenticated admin API', async () => {
    const list = [{ id: '입학', name: '입학홍보처' }];
    const fetcher = vi.fn().mockImplementation(() => json(200, { ok: true, data: { attachmentDepartments: list } }));
    vi.stubGlobal('fetch', fetcher);
    expect(await createAttachmentDepartment('국제교육센터')).toEqual(list);
    expect(await renameAttachmentDepartment('입학', '입학홍보처')).toEqual(list);
    expect(await deleteAttachmentDepartment('입학')).toEqual(list);
    const route = '/materials-api/admin/departments';
    const existing = `${route}/${encodeURIComponent('입학')}`;
    expect(fetcher.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      [route, 'POST', JSON.stringify({ name: '국제교육센터' })],
      [existing, 'PATCH', JSON.stringify({ name: '입학홍보처' })],
      [existing, 'DELETE', undefined],
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init.credentials).toBe('include');
      expect(new Headers(init.headers).get('X-Depthm-Request')).toBe('1');
    }
  });

  it('sends both the requested order and the admin’s last seen department order', async () => {
    const list = [{ id: '행정', name: '행정지원처' }, { id: '입학', name: '입학홍보처' }];
    const fetcher = vi.fn().mockResolvedValue(json(200, { ok: true, data: { attachmentDepartments: list } }));
    vi.stubGlobal('fetch', fetcher);
    const before = ['입학', '행정'];
    const after = ['행정', '입학'];
    expect(await reorderAttachmentDepartments(after, before)).toEqual(list);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/materials-api/admin/departments/order');
    expect(init.method).toBe('PUT');
    expect(init.credentials).toBe('include');
    expect(new Headers(init.headers).get('X-Depthm-Request')).toBe('1');
    expect(JSON.parse(String(init.body))).toEqual({ departmentIds: after, previousDepartmentIds: before });
  });

  it.each([
    ['pdf', 'application/pdf'],
    ['xls', 'application/vnd.ms-excel'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['xlsx', ''],
  ])('uploads %s source bytes under the authenticated upload contract', async (extension, mime) => {
    const fetcher = vi.fn().mockResolvedValue(json(200, { ok: true, data: {} }));
    vi.stubGlobal('fetch', fetcher);
    const source = new File(['raw-source'], `회의안건.${extension}`, { type: mime });
    await uploadMaterialFile(source, 'meeting/1', '별첨', '행정');

    const [url, request] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/materials-api/admin/meetings/meeting%2F1/files');
    expect(request.body).toBe(source);
    expect(request.credentials).toBe('include');
    expect(request.method).toBe('POST');
    const headers = new Headers(request.headers);
    expect(headers.get('X-Depthm-Request')).toBe('1');
    expect(headers.get('X-File-Name')).toBe(encodeURIComponent(source.name));
    expect(headers.get('X-Department')).toBe(encodeURIComponent('행정'));
    expect(headers.get('Content-Type')).toBe(mime || 'application/octet-stream');
  });

  it('keeps the exact server validation message when replacing a source', async () => {
    const fetcher = vi.fn().mockResolvedValue(json(422, { ok: false, error: { message: '파일 내용과 확장자가 일치하지 않습니다.' } }));
    vi.stubGlobal('fetch', fetcher);
    const source = new File(['bad'], '안건.xlsx');
    await expect(replaceMaterialFile(source, 'file/1')).rejects.toThrow('파일 내용과 확장자가 일치하지 않습니다.');
    expect(fetcher.mock.calls[0]?.[0]).toBe('/materials-api/admin/files/file%2F1/replace');
    expect(fetcher.mock.calls[0]?.[1].body).toBe(source);
  });

  it('downloads the authenticated original response with its attachment filename', async () => {
    const sourceName = '[기획] 안건.xlsx';
    const fetcher = vi.fn().mockResolvedValue(new Response('original spreadsheet bytes', {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(sourceName)}`,
      },
    }));
    vi.stubGlobal('fetch', fetcher);
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:original');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    });
    const savedNames: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      savedNames.push(this.download);
    });
    await downloadOriginalFile('file/1', 'fallback.xlsx');

    expect(fetcher).toHaveBeenCalledWith('/materials-api/download/original?id=file%2F1', { credentials: 'include' });
    expect(createObjectURL.mock.calls[0]?.[0]).toHaveProperty('type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(savedNames).toEqual([sourceName]);
  });

  it('shows original-download server failures instead of saving an error response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(404, { ok: false, error: { message: '보관된 원본이 없습니다.' } })));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await expect(downloadOriginalFile('file-1', '안건.hwp')).rejects.toThrow('보관된 원본이 없습니다.');
    expect(click).not.toHaveBeenCalled();
  });

  it('fetches Excel bytes directly with authentication and cancellation, without the PDF payload wrapper', async () => {
    const source = Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3);
    const fetcher = vi.fn().mockResolvedValue(new Response(source, { headers: { 'Content-Type': 'application/vnd.ms-excel' } }));
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    const result = await fetchMaterialDocument('excel/1', controller.signal);
    expect(result).toEqual(source);
    expect(fetcher).toHaveBeenCalledWith('/materials-api/file?id=excel%2F1', { credentials: 'include', signal: expect.any(AbortSignal) });
  });

  it('keeps the Excel fetch server error and rejects empty or oversized responses', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(json(404, { ok: false, error: { message: '자료를 찾을 수 없습니다.' } }))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(new Response('large', { headers: { 'Content-Length': String(31 * 1024 * 1024) } })));
    await expect(fetchMaterialDocument('missing')).rejects.toThrow('자료를 찾을 수 없습니다.');
    await expect(fetchMaterialDocument('empty')).rejects.toThrow('비어 있습니다');
    await expect(fetchMaterialDocument('large')).rejects.toThrow('30MB');
  });

  it('bounds a stalled initial fetch and returns an actionable timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url: RequestInfo | URL, request?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      request?.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true });
    })));
    const pending = fetchMaterialDocument('slow-headers');
    const rejected = expect(pending).rejects.toThrow('받는 시간이 초과');
    await vi.advanceTimersByTimeAsync(45_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a stalled response body at the same total fetch deadline', async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(Uint8Array.of(1)); }, cancel: cancelled });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)));
    const pending = fetchMaterialDocument('slow-body');
    const rejected = expect(pending).rejects.toThrow('받는 시간이 초과');
    await vi.advanceTimersByTimeAsync(45_000);
    await rejected;
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('cancels a response exceeding 30MB even when Content-Length is absent', async () => {
    const cancelled = vi.fn();
    const chunk = new Uint8Array(16 * 1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(chunk); controller.enqueue(chunk); }, cancel: cancelled });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)));
    await expect(fetchMaterialDocument('unbounded-body')).rejects.toThrow('30MB');
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('combines external cancellation with the bounded response reader', async () => {
    const cancelled = vi.fn();
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({ cancel: cancelled });
    const fetcher = vi.fn().mockResolvedValue(new Response(stream));
    vi.stubGlobal('fetch', fetcher);
    const pending = fetchMaterialDocument('switching-file', controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    controller.abort();
    await rejected;
    expect((fetcher.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(cancelled).toHaveBeenCalledOnce();
  });
});
