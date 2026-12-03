import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadOriginalFile, replaceMaterialFile, uploadMaterialFile } from '../api/materials';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('material source API', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['xls', 'application/vnd.ms-excel'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['hwp', 'application/x-hwp'],
    ['hwpx', ''],
  ])('uploads %s source bytes under the authenticated upload contract', async (extension, mime) => {
    const fetcher = vi.fn().mockResolvedValue(json(200, { ok: true, data: {} }));
    vi.stubGlobal('fetch', fetcher);
    const source = new File(['raw-source'], `회의안건.${extension}`, { type: mime });
    await uploadMaterialFile(source, 'meeting/1', '별첨');

    const [url, request] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/materials-api/admin/meetings/meeting%2F1/files');
    expect(request.body).toBe(source);
    expect(request.credentials).toBe('include');
    expect(request.method).toBe('POST');
    const headers = new Headers(request.headers);
    expect(headers.get('X-Depthm-Request')).toBe('1');
    expect(headers.get('X-File-Name')).toBe(encodeURIComponent(source.name));
    expect(headers.get('Content-Type')).toBe(mime || 'application/octet-stream');
  });

  it('keeps the exact server conversion message when replacing a source', async () => {
    const fetcher = vi.fn().mockResolvedValue(json(422, { ok: false, error: { message: 'PDF 변환 중 파일을 읽지 못했습니다.' } }));
    vi.stubGlobal('fetch', fetcher);
    const source = new File(['bad'], '안건.xlsx');
    await expect(replaceMaterialFile(source, 'file/1')).rejects.toThrow('PDF 변환 중 파일을 읽지 못했습니다.');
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
});
