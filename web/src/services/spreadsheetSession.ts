import type { SheetPage, SheetSearchResult, SpreadsheetInfo, SpreadsheetRequest, SpreadsheetResponse } from '../domain/spreadsheet';

export interface SpreadsheetSession {
  info: SpreadsheetInfo;
  page: (sheet: number, row: number, column: number) => Promise<SheetPage>;
  search: (sheet: number, query: string, after?: number) => Promise<SheetSearchResult>;
  dispose: () => void;
}

export async function createSpreadsheetSession(bytes: Uint8Array, signal: AbortSignal): Promise<SpreadsheetSession> {
  if (typeof Worker === 'undefined') throw new Error('이 브라우저에서는 엑셀 미리보기를 지원하지 않습니다. 원본을 내려받아 확인해 주세요.');
  if (signal.aborted) throw new DOMException('자료 열기가 취소되었습니다.', 'AbortError');
  const worker = new Worker(new URL('./spreadsheet.worker.ts', import.meta.url), { type: 'module', name: '엑셀 미리보기' });
  let serial = 0;
  let disposed = false;
  const pending = new Map<number, { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const dispose = (reason: Error = new DOMException('자료 열기가 취소되었습니다.', 'AbortError')) => {
    if (disposed) return;
    disposed = true;
    worker.terminate();
    signal.removeEventListener('abort', abort);
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(reason); }
    pending.clear();
  };
  const abort = () => dispose();
  signal.addEventListener('abort', abort, { once: true });
  worker.addEventListener('message', (event: MessageEvent<SpreadsheetResponse>) => {
    const response = event.data;
    const job = pending.get(response.id);
    if (!job) return;
    pending.delete(response.id);
    clearTimeout(job.timer);
    if (response.error) job.reject(new Error(response.error));
    else job.resolve(response.data);
  });
  worker.addEventListener('error', () => dispose(new Error('엑셀 자료를 읽지 못했습니다. 다시 시도하거나 원본을 내려받아 확인해 주세요.')));
  worker.addEventListener('messageerror', () => dispose(new Error('엑셀 미리보기 응답을 읽지 못했습니다. 다시 시도해 주세요.')));
  const request = <T,>(payload: Omit<Extract<SpreadsheetRequest, { type: 'open' }>, 'id'> | Omit<Extract<SpreadsheetRequest, { type: 'page' }>, 'id'> | Omit<Extract<SpreadsheetRequest, { type: 'search' }>, 'id'>, transfer: Transferable[] = []) => new Promise<T>((resolve, reject) => {
    if (disposed) { reject(new Error('미리보기가 닫혔습니다. 다시 열어 주세요.')); return; }
    const id = ++serial;
    const timer = setTimeout(() => dispose(new Error('엑셀 자료를 읽는 시간이 초과되었습니다. 원본을 내려받아 확인해 주세요.')), payload.type === 'open' ? 45_000 : 10_000);
    pending.set(id, { resolve: (data) => resolve(data as T), reject, timer });
    try { worker.postMessage({ id, ...payload }, transfer); }
    catch { dispose(new Error('엑셀 자료를 읽기 시작하지 못했습니다. 다시 시도해 주세요.')); }
  });
  try {
    const buffer = bytes.slice().buffer as ArrayBuffer;
    const info = await request<SpreadsheetInfo>({ type: 'open', bytes: buffer }, [buffer]);
    return {
      info,
      page: (sheet, row, column) => request<SheetPage>({ type: 'page', sheet, row, column }),
      search: (sheet, query, after) => request<SheetSearchResult>({ type: 'search', sheet, query, after }),
      dispose: () => dispose(),
    };
  } catch (error) { dispose(); throw error; }
}
