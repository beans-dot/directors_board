import { useEffect, useRef, useState } from 'react';
import { closeSidePdf, openSidePdf } from '../../services/runtime';
import { useSplit } from '../../state/splitView';
import { useViewer } from '../../state/viewer';
import { fitTargetBox, pageFitZoom, type PageFit } from './fitZoom';
import { EmptyState } from '../common/EmptyState';
import { Spinner } from '../common/Spinner';
import { PdfTab } from './PdfTab';
import { ThumbnailRail } from './ThumbnailRail';
import { PlainPdfPage } from './PlainPdfPage';
import { useCtrlWheelZoom } from './useCtrlWheelZoom';
import { zoomFromWheel } from './wheelZoom';
import { usePdfDrop } from './usePdfDrop';
import { PdfPageRows } from './PdfPageRows';
import { getLayoutViewport, spreadStart } from './pageLayout';

function pdfTitle(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

export function SplitPdfPane() {
  const file = useSplit((state) => state.file);
  const doc = useSplit((state) => state.doc);
  const page = useSplit((state) => state.page);
  const pageCount = useSplit((state) => state.pageCount);
  const zoom = useSplit((state) => state.zoom);
  const fit = useSplit((state) => state.fit);
  const thumbOpen = useSplit((state) => state.thumbOpen);
  const loading = useSplit((state) => state.loading);
  const pageLayout = useViewer((state) => state.pageLayout);
  const scrollRef = useRef<HTMLDivElement>(null);
  const applyFitRef = useRef<() => Promise<void>>(async () => {});
  const heights = useRef(new Map<number, number>());
  const ignoreScrollUntil = useRef(0);
  const pendingScroll = useRef(false);
  const [scrollTick, setScrollTick] = useState(0);
  const [fitDoc, setFitDoc] = useState<typeof doc>(null);
  const [fitLayout, setFitLayout] = useState(pageLayout);
  const drop = usePdfDrop((node) => {
    void openSidePdf(node);
  });
  const ratio = useSplit((state) => state.ratio);
  const fitted = !doc || fit === 'custom' || (fitDoc === doc && fitLayout === pageLayout);

  useCtrlWheelZoom(scrollRef, (deltaY) => {
    const current = useSplit.getState().zoom;
    const next = zoomFromWheel(current, deltaY);
    if (Math.abs(next - current) <= 0.0005) return;
    useSplit.getState().patch({ zoom: next, fit: 'custom' });
  });

  useEffect(() => {
    heights.current.clear();
    setFitDoc(null);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [doc]);

  useEffect(() => {
    heights.current.clear();
    ignoreScrollUntil.current = Date.now() + 500;
    pendingScroll.current = true;
  }, [pageLayout]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !doc || (fit !== 'width' && fit !== 'height')) {
      if (doc) {
        setFitDoc(doc);
        setFitLayout(pageLayout);
      }
      return;
    }
    let cancel = false;
    let generation = 0;
    const apply = async () => {
      const token = ++generation;
      const state = useSplit.getState();
      if (!state.doc || (state.fit !== 'width' && state.fit !== 'height')) return;
      const isCurrent = () =>
        !cancel &&
        token === generation &&
        useSplit.getState().doc === state.doc &&
        useSplit.getState().fit === state.fit &&
        useViewer.getState().pageLayout === pageLayout;
      try {
        const viewport = await getLayoutViewport(state.doc, state.page, pageLayout);
        if (!isCurrent()) return;
        const next = pageFitZoom({
          mode: state.fit,
          pageWidth: viewport.width,
          pageHeight: viewport.height,
          pageCount: viewport.pageCount,
          ...fitTargetBox(scroller, viewport.columns),
        });
        if (!isCurrent()) return;
        if (next !== null && Math.abs(next - useSplit.getState().zoom) > 0.0005) {
          useSplit.getState().patch({ zoom: next });
        }
        setFitDoc(state.doc);
        setFitLayout(pageLayout);
      } catch {
        if (isCurrent()) {
          setFitDoc(state.doc);
          setFitLayout(pageLayout);
        }
      }
    };
    applyFitRef.current = apply;
    void apply();
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => void apply());
    observer?.observe(scroller);
    return () => {
      cancel = true;
      observer?.disconnect();
    };
  }, [doc, fit, page, pageLayout]);

  useEffect(() => {
    if (!pendingScroll.current) return;
    const node = document.getElementById(`side-pdf-page-${page}`);
    const scroller = scrollRef.current;
    if (!node || !scroller) return;
    let observer: ResizeObserver | null = null;
    const stopAnchoring = () => {
      pendingScroll.current = false;
      observer?.disconnect();
    };
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const event of events) scroller.addEventListener(event, stopAnchoring, { passive: true });
    const alignPage = () => {
      // A lazy page already has a CSS placeholder height; wait for its PDF dimensions.
      if (!pendingScroll.current || !node.style.height || node.offsetHeight < 40) return;
      node.scrollIntoView({ block: 'start', inline: 'nearest' });
    };
    if (typeof ResizeObserver === 'undefined') {
      alignPage();
    } else {
      observer = new ResizeObserver(alignPage);
      observer.observe(node);
      const pages = node.closest('.pdf-pages');
      if (pages) observer.observe(pages);
      alignPage();
    }
    return () => {
      observer?.disconnect();
      for (const event of events) scroller.removeEventListener(event, stopAnchoring);
    };
  }, [page, zoom, doc, fitted, pageLayout, scrollTick]);

  const chooseFit = (mode: PageFit) => {
    pendingScroll.current = true;
    setScrollTick((tick) => tick + 1);
    if (useSplit.getState().fit !== mode) useSplit.getState().patch({ fit: mode });
    else void applyFitRef.current();
  };

  const goToPage = (next: number) => {
    ignoreScrollUntil.current = Date.now() + 500;
    pendingScroll.current = true;
    setScrollTick((tick) => tick + 1);
    useSplit.getState().patch({ page: next });
  };

  const onVisible = (pageNumber: number, height: number) => {
    if (height <= 0) heights.current.delete(pageNumber);
    else heights.current.set(pageNumber, height);
    if (pendingScroll.current || Date.now() < ignoreScrollUntil.current) return;
    let best = 0;
    let bestPage = 0;
    for (const [number, visible] of heights.current) {
      if (visible > best) {
        best = visible;
        bestPage = number;
      }
    }
    if (best < 80) return;
    const currentPage = useSplit.getState().page;
    if (pageLayout === 'spread') {
      bestPage = spreadStart(bestPage);
      if (spreadStart(currentPage) === bestPage) return;
    }
    if (bestPage === currentPage) return;
    useSplit.getState().patch({ page: bestPage });
  };

  return (
    <section
      className={`split-pane${drop.over ? ' over' : ''}`}
      aria-label="오른쪽 PDF"
      style={{ flex: `${Math.max(0.2, 1 - ratio)} 1 0` }}
      {...drop.bind}
    >
      {doc && <ThumbnailRail doc={doc} page={page} open={thumbOpen} onPage={goToPage} />}
      <div className="pane-column">
        {file && (
          <PdfTab
            title={pdfTitle(file.name)}
            closeLabel="오른쪽 PDF 닫기"
            onClose={closeSidePdf}
            zoom={zoom}
            page={page}
            pageCount={pageCount}
            pageLabel="오른쪽 페이지"
            zoomLabel="오른쪽 확대 비율"
            side="오른쪽"
            fit={fit}
            thumbOpen={thumbOpen}
            onFit={chooseFit}
            onToggleThumbs={() =>
              useSplit.getState().patch({ thumbOpen: !useSplit.getState().thumbOpen })
            }
            onPage={goToPage}
            onZoom={(next) => useSplit.getState().patch({ zoom: next, fit: 'custom' })}
          />
        )}
        <div className="viewer-scroll" ref={scrollRef}>
          {(loading || (doc && !fitted)) && (
            <div className="empty">
              <Spinner /> 자료를 여는 중…
            </div>
          )}
          {!doc && !loading && <EmptyState stage>자료 폴더에서 PDF를 이 영역으로 끌어오세요</EmptyState>}
          {doc && fitted && (
            <PdfPageRows
              pageCount={pageCount}
              layout={pageLayout}
              renderPage={(pageNumber) => (
                <PlainPdfPage
                  key={`${doc.fingerprints?.[0] || 'side'}-${pageNumber}`}
                  doc={doc}
                  pageNumber={pageNumber}
                  scale={zoom}
                  activePage={page}
                  pageId={`side-pdf-page-${pageNumber}`}
                  onVisible={onVisible}
                  file={file}
                />
              )}
            />
          )}
        </div>
      </div>
    </section>
  );
}
