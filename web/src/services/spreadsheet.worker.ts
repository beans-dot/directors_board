import type { SpreadsheetModel, SpreadsheetRequest, SpreadsheetResponse } from '../domain/spreadsheet';
import { parseSpreadsheet } from './spreadsheetParser';

let model: SpreadsheetModel | null = null;
self.addEventListener('message', (event: MessageEvent<SpreadsheetRequest>) => {
  const request = event.data;
  void (async () => {
    try {
      let data: SpreadsheetResponse['data'];
      if (request.type === 'open') {
        model = await parseSpreadsheet(new Uint8Array(request.bytes));
        data = model.info;
      } else {
        if (!model) throw new Error('엑셀 자료를 먼저 열어 주세요.');
        data = request.type === 'page'
          ? model.page(request.sheet, request.row, request.column)
          : model.search(request.sheet, request.query, request.after);
      }
      self.postMessage({ id: request.id, data } satisfies SpreadsheetResponse);
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      self.postMessage({ id: request.id, error: detail || '엑셀 자료를 읽지 못했습니다. 원본을 내려받아 확인해 주세요.' } satisfies SpreadsheetResponse);
    }
  })();
});
