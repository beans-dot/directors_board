import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSpreadsheetSession } from '../services/spreadsheetSession';
import type { SpreadsheetResponse } from '../domain/spreadsheet';

class FakeWorker extends EventTarget {
  static instances: FakeWorker[] = [];
  terminated = false;
  postMessage = vi.fn();
  constructor() { super(); FakeWorker.instances.push(this); }
  terminate() { this.terminated = true; }
  reply(response: SpreadsheetResponse) { this.dispatchEvent(new MessageEvent('message', { data: response })); }
}
const info = { sheets: [{ name: '예산', rows: 2, columns: 2, hidden: false, limited: false }] };

describe('isolated spreadsheet worker session', () => {
  beforeEach(() => { FakeWorker.instances = []; vi.stubGlobal('Worker', FakeWorker); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('transfers bytes to the worker, correlates page requests, and closes the worker', async () => {
    const controller = new AbortController();
    const opening = createSpreadsheetSession(Uint8Array.of(1, 2), controller.signal);
    const worker = FakeWorker.instances[0];
    const [request, transfer] = worker.postMessage.mock.calls[0];
    expect(request.type).toBe('open');
    expect(transfer).toEqual([request.bytes]);
    worker.reply({ id: request.id, data: info });
    const session = await opening;
    const page = session.page(0, 100, 20);
    const pageRequest = worker.postMessage.mock.calls[1][0];
    expect(pageRequest).toMatchObject({ type: 'page', sheet: 0, row: 100, column: 20 });
    const result = { sheet: 0, row: 100, column: 20, cells: [] };
    worker.reply({ id: pageRequest.id, data: result });
    expect(await page).toEqual(result);
    session.dispose();
    expect(worker.terminated).toBe(true);
  });

  it('aborts a pending parse and ignores its late result', async () => {
    const controller = new AbortController();
    const opening = createSpreadsheetSession(Uint8Array.of(1), controller.signal);
    const rejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    const worker = FakeWorker.instances[0];
    controller.abort();
    worker.reply({ id: 1, data: info });
    await rejected;
    expect(worker.terminated).toBe(true);
  });

  it('terminates a parse that exceeds the time limit', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const opening = createSpreadsheetSession(Uint8Array.of(1), controller.signal);
    const rejected = expect(opening).rejects.toThrow('시간이 초과');
    await vi.advanceTimersByTimeAsync(45_000);
    await rejected;
    expect(FakeWorker.instances[0].terminated).toBe(true);
  });

  it('keeps parser failures actionable and disposes the failed worker', async () => {
    const controller = new AbortController();
    const opening = createSpreadsheetSession(Uint8Array.of(1), controller.signal);
    const rejected = expect(opening).rejects.toThrow('암호화된 자료');
    FakeWorker.instances[0].reply({ id: 1, error: '암호화된 자료를 읽을 수 없습니다. 원본을 내려받아 확인해 주세요.' });
    await rejected;
    expect(FakeWorker.instances[0].terminated).toBe(true);
  });

  it('falls back to original download instructions when workers are unavailable', async () => {
    vi.stubGlobal('Worker', undefined);
    await expect(createSpreadsheetSession(Uint8Array.of(1), new AbortController().signal)).rejects.toThrow('원본을 내려받아');
  });
});
