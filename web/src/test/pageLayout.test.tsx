import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriveNode } from '../api/types';
import { PdfViewer } from '../components/viewer/PdfViewer';
import { ZoomControls } from '../components/viewer/ZoomControls';
import { adjacentPage, getLayoutViewport, spreadStart } from '../components/viewer/pageLayout';
import { scrollToPdfPage } from '../components/viewer/pageScroll';
import { useSplit } from '../state/splitView';
import { useViewer } from '../state/viewer';

// Test the real layout and controls without depending on PDF canvas rendering.
vi.mock('../components/viewer/PdfPage', () => ({
  PdfPage: ({ pageNumber, scale }: { pageNumber: number; scale: number }) => (
    <div className="pdf-page" id={`pdf-page-${pageNumber}`} data-page={pageNumber} data-scale={scale} />
  ),
}));
vi.mock('../components/viewer/PlainPdfPage', () => ({
  PlainPdfPage: ({ pageNumber, pageId }: { pageNumber: number; pageId: string }) => (
    <div className="pdf-page" id={pageId} data-page={pageNumber} />
  ),
}));
vi.mock('../components/viewer/pageScroll', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/viewer/pageScroll')>()),
  scrollToPdfPage: vi.fn(),
  scrollFindHit: vi.fn(() => false),
}));

const file: DriveNode = {
  id: 'layout-pdf',
  name: '페이지 보기.pdf',
  kind: 'file',
  mimeType: 'application/pdf',
  isPdf: true,
  path: '26.12.07./페이지 보기.pdf',
};

function documentWithSizes(sizes: Array<[number, number]>): PDFDocumentProxy {
  return {
    numPages: sizes.length,
    fingerprints: ['page-layout-test'],
    getPage: vi.fn(async (number: number) => {
      const [width, height] = sizes[number - 1];
      return {
        getViewport: ({ scale }: { scale: number }) => ({
          width: width * scale,
          height: height * scale,
        }),
        getTextContent: async () => ({ items: [] }),
      };
    }),
  } as unknown as PDFDocumentProxy;
}

function pagesInRows(root: ParentNode): number[][] {
  return Array.from(root.querySelectorAll('.pdf-spread'), (row) =>
    Array.from(row.querySelectorAll('.pdf-page'), (page) => Number((page as HTMLElement).dataset.page)),
  );
}

describe('PDF page layout', () => {
  beforeEach(() => {
    useViewer.setState(useViewer.getInitialState());
    useSplit.setState(useSplit.getInitialState());
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    useViewer.setState(useViewer.getInitialState());
    useSplit.setState(useSplit.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fits mixed page sizes as a pair and reserves the empty half of an odd final spread', async () => {
    const doc = documentWithSizes([
      [400, 600],
      [600, 800],
      [300, 500],
      [300, 500],
      [700, 1000],
    ]);
    expect(spreadStart(1)).toBe(1);
    expect(spreadStart(2)).toBe(1);
    expect(spreadStart(5)).toBe(5);
    expect(await getLayoutViewport(doc, 2, 'spread')).toMatchObject({
      width: 1000,
      height: 800,
      pageCount: 3,
      columns: 2,
    });
    expect(await getLayoutViewport(doc, 5, 'spread')).toMatchObject({
      width: 1400,
      height: 1000,
      pageCount: 3,
      columns: 2,
    });
    expect(await getLayoutViewport(doc, 2, 'single')).toMatchObject({
      width: 600,
      height: 800,
      pageCount: 5,
      columns: 1,
    });
  });

  it('moves between pairs from either page, including the unpaired final page', () => {
    expect(adjacentPage(1, 5, 'spread', -1)).toBe(1);
    expect(adjacentPage(2, 5, 'spread', 1)).toBe(3);
    expect(adjacentPage(3, 5, 'spread', 1)).toBe(5);
    expect(adjacentPage(5, 5, 'spread', 1)).toBe(5);
    expect(adjacentPage(5, 5, 'spread', -1)).toBe(3);
    expect(adjacentPage(4, 5, 'spread', -1)).toBe(1);
    expect(adjacentPage(5, 6, 'spread', 1)).toBe(5);
    expect(adjacentPage(6, 6, 'spread', 1)).toBe(6);
    expect(adjacentPage(2, 6, 'spread', -1)).toBe(2);
    expect(adjacentPage(2, 5, 'single', 1)).toBe(3);
    expect(adjacentPage(2, 5, 'single', -1)).toBe(1);
  });

  it('places the page layout buttons immediately after the separate-document toggle', () => {
    render(<PdfViewer />);
    const split = screen.getByRole('button', { name: 'PDF 2개 보기' });
    const group = screen.getByRole('group', { name: 'PDF 페이지 보기' });
    expect(split.nextElementSibling).toBe(group);
    expect(within(group).getByRole('button', { name: '한 장 보기' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(group).getByRole('button', { name: '두 장 보기' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('pairs each real page exactly once, keeps the current page and returns to one-page layout', async () => {
    const doc = documentWithSizes(Array.from({ length: 5 }, () => [400, 600]));
    useViewer.setState({ doc, file, page: 4, pageCount: 5, fit: 'custom', zoom: 1.2 });
    const view = render(<PdfViewer />);
    fireEvent.click(screen.getByRole('button', { name: '두 장 보기' }));
    await waitFor(() => expect(pagesInRows(view.container)).toEqual([[1, 2], [3, 4], [5]]));
    expect(useViewer.getState().page).toBe(4);
    expect(useViewer.getState().fit).toBe('width');
    expect(view.container.querySelectorAll('.pdf-page')).toHaveLength(5);
    expect(view.container.querySelectorAll('.pdf-spread-blank')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '한 장 보기' }));
    await waitFor(() => expect(view.container.querySelectorAll('.pdf-spread')).toHaveLength(0));
    expect(view.container.querySelectorAll('.pdf-page')).toHaveLength(5);
    expect(useViewer.getState().page).toBe(4);
    expect(screen.getByRole('button', { name: '한 장 보기' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('fits both pages across the available width rather than giving each page the full width', async () => {
    const doc = documentWithSizes([
      [400, 600],
      [600, 800],
    ]);
    useViewer.setState({ doc, file, pageCount: 2, fit: 'width' });
    render(<PdfViewer />);
    await waitFor(() => expect(useViewer.getState().zoom).toBeGreaterThan(2));
    fireEvent.click(screen.getByRole('button', { name: '두 장 보기' }));
    await waitFor(() => {
      const zoom = useViewer.getState().zoom;
      expect(zoom).toBeGreaterThan(0.9);
      expect(1000 * zoom).toBeLessThan(1000);
    });
    expect(screen.getByRole('button', { name: '두 장 보기' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('accepts an exact even page and then advances to the next pair', () => {
    useViewer.setState({ pageLayout: 'spread', page: 1, pageCount: 5 });
    render(<ZoomControls />);
    const input = screen.getByRole('textbox', { name: '페이지' });
    fireEvent.change(input, { target: { value: '2' } });
    expect(useViewer.getState().page).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: '다음 페이지' }));
    expect(useViewer.getState().page).toBe(3);
    fireEvent.click(screen.getByRole('button', { name: '다음 페이지' }));
    expect(useViewer.getState().page).toBe(5);
    fireEvent.click(screen.getByRole('button', { name: '이전 페이지' }));
    expect(useViewer.getState().page).toBe(3);
  });

  it('waits for real target dimensions and follows late layout sizing until the user scrolls', () => {
    const watchers: { callback: ResizeObserverCallback; targets: Set<Element>; active: boolean }[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        watcher: (typeof watchers)[number];
        constructor(callback: ResizeObserverCallback) {
          this.watcher = { callback, targets: new Set(), active: true };
          watchers.push(this.watcher);
        }
        observe(target: Element) {
          this.watcher.targets.add(target);
        }
        disconnect() {
          this.watcher.active = false;
        }
      },
    );
    const resize = (target: Element) => {
      for (const watcher of watchers) {
        if (watcher.active && watcher.targets.has(target)) watcher.callback([], {} as ResizeObserver);
      }
    };
    vi.mocked(scrollToPdfPage).mockClear();
    const doc = documentWithSizes(Array.from({ length: 5 }, () => [400, 600]));
    useViewer.setState({ doc, file, pageCount: 5, fit: 'custom', pageLayout: 'spread' });
    render(<PdfViewer />);
    fireEvent.change(screen.getByRole('textbox', { name: '페이지' }), { target: { value: '5' } });
    const page = document.getElementById('pdf-page-5')!;
    const pages = page.closest('.pdf-pages')!;
    Object.defineProperty(page, 'offsetHeight', { configurable: true, get: () => 702 });
    resize(page);
    expect(scrollToPdfPage).not.toHaveBeenCalled();
    page.style.height = '700px';
    resize(page);
    expect(scrollToPdfPage).toHaveBeenCalledExactlyOnceWith(5);
    resize(pages);
    expect(scrollToPdfPage).toHaveBeenCalledTimes(2);
    fireEvent.wheel(document.querySelector('.viewer-scroll')!);
    resize(pages);
    expect(scrollToPdfPage).toHaveBeenCalledTimes(2);
    expect(useViewer.getState().page).toBe(5);
  });

  it('applies the same layout to both documents while keeping their page selections independent', async () => {
    const doc = documentWithSizes([
      [400, 600],
      [400, 600],
      [400, 600],
    ]);
    useViewer.setState({ doc, file, page: 2, pageCount: 3, fit: 'custom' });
    useSplit.setState({
      open: true,
      doc,
      file: { ...file, id: 'comparison-pdf' },
      page: 3,
      pageCount: 3,
      fit: 'custom',
    });
    const view = render(<PdfViewer />);
    fireEvent.click(screen.getByRole('button', { name: '두 장 보기' }));
    const right = screen.getByRole('region', { name: '오른쪽 PDF' });
    await waitFor(() => expect(pagesInRows(right)).toEqual([[1, 2], [3]]));
    expect(pagesInRows(view.container.querySelector('.split-pane')!)).toEqual([[1, 2], [3]]);
    expect(useSplit.getState().open).toBe(true);
    expect(useViewer.getState().page).toBe(2);
    expect(useSplit.getState().page).toBe(3);
    await act(async () => useViewer.setState({ page: 1 }));
    expect(useSplit.getState().page).toBe(3);
  });
});
