import { useEffect, useRef, useState } from 'react';
import type { DriveNode } from '../../api/types';
import { fetchMaterialDocument } from '../../api/materials';
import { SHEET_PAGE_COLUMNS, SHEET_PAGE_ROWS, spreadsheetColumnName, type SheetPage } from '../../domain/spreadsheet';
import { messageOf } from '../../services/runtime';
import { createSpreadsheetSession, type SpreadsheetSession } from '../../services/spreadsheetSession';
import { OriginalDownloadButton } from './OriginalDownloadButton';
import { Spinner } from '../common/Spinner';
import './spreadsheet.css';

export function SpreadsheetViewer({ file }: { file: DriveNode }) {
  const [session, setSession] = useState<SpreadsheetSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [sheet, setSheet] = useState(0);
  const [row, setRow] = useState(0);
  const [column, setColumn] = useState(0);
  const [page, setPage] = useState<SheetPage | null>(null);
  const [pageBusy, setPageBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [hit, setHit] = useState<{ row: number; column: number } | null>(null);
  const activeSession = useRef<SpreadsheetSession | null>(null);
  const searchGeneration = useRef(0);
  const searchCursor = useRef({ query: '', after: -1 });

  useEffect(() => {
    const controller = new AbortController();
    let opened: SpreadsheetSession | null = null;
    setSession(null);
    setPage(null);
    setError('');
    setLoading(true);
    setSheet(0);
    setRow(0);
    setColumn(0);
    setQuery('');
    setSearching(false);
    searchCursor.current = { query: '', after: -1 };
    setHit(null);
    setSearchText('');
    void (async () => {
      const bytes = await fetchMaterialDocument(file.id, controller.signal);
      if (controller.signal.aborted) return;
      opened = await createSpreadsheetSession(bytes, controller.signal);
      if (controller.signal.aborted) { opened.dispose(); return; }
      activeSession.current = opened;
      setSession(opened);
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(messageOf(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => {
      controller.abort();
      opened?.dispose();
      activeSession.current = null;
      searchGeneration.current += 1;
    };
  }, [file.id, file.modifiedTime, file.md5Checksum, retry]);

  useEffect(() => {
    if (!session) return;
    let live = true;
    setPage(null);
    setPageBusy(true);
    setError('');
    void session.page(sheet, row, column).then((next) => {
      if (live) setPage(next);
    }).catch((cause: unknown) => {
      if (live) setError(messageOf(cause));
    }).finally(() => { if (live) setPageBusy(false); });
    return () => { live = false; };
  }, [session, sheet, row, column]);

  const info = session?.info.sheets[sheet];
  const changeSheet = (index: number) => {
    searchGeneration.current += 1;
    searchCursor.current = { query: '', after: -1 };
    setSheet(index);
    setRow(0);
    setColumn(0);
    setHit(null);
    setSearchText('');
    setSearching(false);
  };
  const find = () => {
    if (!session || !query.trim() || searching) return;
    const generation = ++searchGeneration.current;
    const value = query.trim();
    setSearching(true);
    void session.search(sheet, value, searchCursor.current.query === value ? searchCursor.current.after : -1).then((result) => {
      if (generation !== searchGeneration.current || activeSession.current !== session) return;
      searchCursor.current = { query: value, after: result.after };
      if (result.row < 0) {
        setHit(null);
        setSearchText(result.partial ? '이번 검색 범위에서 찾지 못했습니다. 다시 찾기를 누르면 다음 범위를 확인합니다.' : '표시할 수 있는 범위에서 찾지 못했습니다.');
        return;
      }
      setRow(Math.floor(result.row / SHEET_PAGE_ROWS) * SHEET_PAGE_ROWS);
      setColumn(Math.floor(result.column / SHEET_PAGE_COLUMNS) * SHEET_PAGE_COLUMNS);
      setHit({ row: result.row, column: result.column });
      setSearchText(`${spreadsheetColumnName(result.column)}${result.row + 1} 셀을 찾았습니다.${result.limited ? ' 큰 시트는 일부 범위씩 검색합니다.' : ''}`);
    }).catch((cause: unknown) => {
      if (generation === searchGeneration.current) setError(messageOf(cause));
    }).finally(() => { if (generation === searchGeneration.current) setSearching(false); });
  };

  return (
    <div className="viewer-column spreadsheet-viewer">
      <header className="spreadsheet-head">
        <strong title={file.name}>{file.name}</strong>
        <span className="spreadsheet-readonly">읽기 전용</span>
      </header>
      <div className="spreadsheet-notice">
        <OriginalDownloadButton file={file} />
        <div className="spreadsheet-notice-copy">
          <p>엑셀 자료는 화면에서 메모·필기를 지원하지 않습니다. 원본을 내려받아 작성하세요.</p>
          <p>셀 배경·글자색·굵게·기울임을 표시합니다. 수식은 저장된 계산값만 표시하며 차트·이미지·기타 서식과 긴 셀의 전체 내용은 원본에서 확인하세요.</p>
        </div>
      </div>
      {loading && <div className="empty" role="status"><Spinner /> 엑셀 자료를 읽는 중…</div>}
      {error && <div className="spreadsheet-error" role="alert"><p>{error}</p><button className="btn btn-line btn-sm" onClick={() => setRetry((value) => value + 1)} type="button">다시 열기</button></div>}
      {session && info && <>
        <div className="spreadsheet-tabs" role="tablist" aria-label="엑셀 시트">
          {session.info.sheets.map((item, index) => <button key={index} type="button" role="tab" aria-selected={sheet === index} aria-controls="spreadsheet-panel" id={`spreadsheet-tab-${index}`} onClick={() => changeSheet(index)}>{item.name}{item.hidden ? ' (숨김)' : ''}</button>)}
        </div>
        <div className="spreadsheet-controls">
          <div className="spreadsheet-pages" aria-label="행 이동">
            <button className="btn btn-line btn-sm" type="button" disabled={pageBusy || row === 0} onClick={() => setRow(Math.max(0, row - SHEET_PAGE_ROWS))}>이전 행</button>
            <span>{info.rows ? `${row + 1}~${Math.min(info.rows, row + SHEET_PAGE_ROWS)}` : '0'} / {info.rows.toLocaleString()}행</span>
            <button className="btn btn-line btn-sm" type="button" disabled={pageBusy || row + SHEET_PAGE_ROWS >= info.rows} onClick={() => setRow(row + SHEET_PAGE_ROWS)}>다음 행</button>
          </div>
          <div className="spreadsheet-pages" aria-label="열 이동">
            <button className="btn btn-line btn-sm" type="button" disabled={pageBusy || column === 0} onClick={() => setColumn(Math.max(0, column - SHEET_PAGE_COLUMNS))}>이전 열</button>
            <span>{info.columns ? `${spreadsheetColumnName(column)}~${spreadsheetColumnName(Math.min(info.columns, column + SHEET_PAGE_COLUMNS) - 1)}` : '0'} / {info.columns}열</span>
            <button className="btn btn-line btn-sm" type="button" disabled={pageBusy || column + SHEET_PAGE_COLUMNS >= info.columns} onClick={() => setColumn(column + SHEET_PAGE_COLUMNS)}>다음 열</button>
          </div>
          <form className="spreadsheet-search" onSubmit={(event) => { event.preventDefault(); find(); }}>
            <input aria-label="현재 시트에서 찾기" placeholder="현재 시트에서 찾기" maxLength={200} value={query} onChange={(event) => { searchGeneration.current += 1; setSearching(false); setQuery(event.target.value); setHit(null); setSearchText(''); }} />
            <button className="btn btn-line btn-sm" type="submit" disabled={searching || !query.trim()}>{searching ? '찾는 중' : '찾기'}</button>
          </form>
        </div>
        {searchText && <p className="spreadsheet-status" role="status">{searchText}</p>}
        {info.limited && <p className="spreadsheet-status">큰 시트는 최대 20,000행·256열까지만 표시합니다. 전체 자료는 원본을 내려받아 확인하세요.</p>}
        <div className="spreadsheet-scroll" id="spreadsheet-panel" role="tabpanel" aria-labelledby={`spreadsheet-tab-${sheet}`} tabIndex={0}>
          {pageBusy && <div className="empty" role="status"><Spinner /> 표를 표시하는 중…</div>}
          {page && (page.cells.length === 0 || page.cells[0]?.length === 0) && <div className="empty">빈 시트입니다.</div>}
          {page && page.cells.length > 0 && page.cells[0].length > 0 && <table className="spreadsheet-grid" aria-label={`${info.name} 표`} role="grid" aria-readonly="true">
            <thead><tr><th aria-label="행 번호" />{page.cells[0].map((_, index) => <th key={index} scope="col">{spreadsheetColumnName(page.column + index)}</th>)}</tr></thead>
            <tbody>{page.cells.map((cells, r) => <tr key={r}><th scope="row">{page.row + r + 1}</th>{cells.map((cell, c) => {
              if (cell.covered) return null;
              const highlighted = hit?.row === page.row + r && hit.column === page.column + c;
              return <td key={c} rowSpan={cell.rowSpan} colSpan={cell.colSpan} className={highlighted ? 'spreadsheet-hit' : undefined} style={{ backgroundColor: highlighted ? undefined : cell.style?.backgroundColor }}>
                <span className="spreadsheet-cell" title={cell.text} style={{
                  color: highlighted ? '#1f2937' : cell.style?.color,
                  fontWeight: cell.style?.bold === undefined ? undefined : cell.style.bold ? 700 : 400,
                  fontStyle: cell.style?.italic === undefined ? undefined : cell.style.italic ? 'italic' : 'normal',
                }}>{cell.text}</span>
              </td>;
            })}</tr>)}</tbody>
          </table>}
        </div>
      </>}
    </div>
  );
}
