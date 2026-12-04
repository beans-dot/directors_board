import { PdfViewer } from '../viewer/PdfViewer';
import { MemoListPanel } from '../memo/MemoListPanel';
import { useViewer } from '../../state/viewer';
import { isSpreadsheet } from '../../domain/materialFormats';
import { SpreadsheetViewer } from '../viewer/SpreadsheetViewer';
import { useEffect } from 'react';
import { useTree } from '../../state/tree';
import { collectMaterials } from '../../domain/paths';
import { openMaterial } from '../../services/runtime';

export function MainArea() {
  const file = useViewer((state) => state.file);
  const folders = useTree((state) => state.folders);
  const current = folders.flatMap(collectMaterials).find((node) => node.id === file?.id) || file;
  const spreadsheet = file && isSpreadsheet(file);
  useEffect(() => {
    if (file && current && file.isPdf !== current.isPdf) void openMaterial(current);
  }, [file, current]);
  return (
    <section className="main-area">
      <div className="viewer-wrap">
        {spreadsheet && current && isSpreadsheet(current)
          ? <SpreadsheetViewer key={`${current.id}:${current.md5Checksum || current.modifiedTime || current.name}`} file={current} />
          : <><PdfViewer /><MemoListPanel /></>}
      </div>
    </section>
  );
}
