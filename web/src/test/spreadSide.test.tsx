import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriveNode } from '../api/types';
import { SplitPdfPane } from '../components/viewer/SplitPdfPane';
import { useSplit } from '../state/splitView';
import { useViewer } from '../state/viewer';

vi.mock('../components/viewer/PlainPdfPage', () => ({
  PlainPdfPage: ({
    pageNumber,
    pageId,
    onVisible,
  }: {
    pageNumber: number;
    pageId: string;
    onVisible: (page: number, height: number) => void;
  }) => (
    <div className="pdf-page" id={pageId}>
      <button onClick={() => onVisible(pageNumber, 300)}>{`visible ${pageNumber}`}</button>
    </div>
  ),
}));

vi.mock('../components/viewer/ThumbnailRail', () => ({ ThumbnailRail: () => null }));

const file: DriveNode = {
  id: 'side-spread',
  name: '비교.pdf',
  kind: 'file',
  mimeType: 'application/pdf',
  isPdf: true,
  path: '비교.pdf',
};

function documentWithPages(count: number): PDFDocumentProxy {
  return {
    numPages: count,
    fingerprints: ['side-spread'],
    getPage: vi.fn(async () => ({ getViewport: () => ({ width: 400, height: 600 }) })),
  } as unknown as PDFDocumentProxy;
}

describe('two-page layouts in the comparison pane', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    useViewer.setState({ pageLayout: 'spread', page: 1, pageCount: 9 });
    useSplit.setState({
      file,
      doc: documentWithPages(5),
      page: 1,
      pageCount: 5,
      zoom: 1,
      fit: 'custom',
      loading: false,
      thumbOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useSplit.setState({
      file: null,
      doc: null,
      page: 1,
      pageCount: 0,
      zoom: 1,
      fit: 'width',
      loading: false,
      thumbOpen: false,
    });
    useViewer.setState({ pageLayout: 'single', page: 1, pageCount: 0 });
  });

  it('advances by pairs within the side document while keeping the left page unchanged', () => {
    render(<SplitPdfPane />);
    const next = screen.getByRole('button', { name: '다음 페이지' });
    fireEvent.click(next);
    expect(useSplit.getState().page).toBe(3);
    fireEvent.click(next);
    expect(useSplit.getState().page).toBe(5);
    fireEvent.click(next);
    expect(useSplit.getState().page).toBe(5);
    fireEvent.click(screen.getByRole('button', { name: '이전 페이지' }));
    expect(useSplit.getState().page).toBe(3);
    fireEvent.change(screen.getByRole('textbox', { name: '오른쪽 페이지' }), {
      target: { value: '2' },
    });
    expect(useSplit.getState().page).toBe(2);
    expect(useViewer.getState().page).toBe(1);
  });

  it('keeps an explicitly selected even page when both pages of its pair are visible', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    useSplit.setState({ page: 2 });
    render(<SplitPdfPane />);
    fireEvent.wheel(document.querySelector('.viewer-scroll')!);
    now.mockReturnValue(1000);
    fireEvent.click(screen.getByRole('button', { name: 'visible 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'visible 2' }));
    expect(useSplit.getState().page).toBe(2);
  });

  it('regroups pages when the layout changes and renders an odd final page only once', async () => {
    useViewer.setState({ pageLayout: 'single' });
    render(<SplitPdfPane />);
    const first = document.getElementById('side-pdf-page-1');
    expect(first?.parentElement).toBe(document.getElementById('side-pdf-page-3')?.parentElement);
    await act(async () => {
      useViewer.setState({ pageLayout: 'spread' });
    });
    const pages = document.querySelectorAll('.pdf-page');
    expect(pages).toHaveLength(5);
    expect(pages[0].parentElement).toBe(pages[1].parentElement);
    expect(pages[0].parentElement).not.toBe(pages[2].parentElement);
    expect(document.querySelectorAll('#side-pdf-page-5')).toHaveLength(1);
    expect(document.getElementById('side-pdf-page-6')).toBeNull();
  });

  it('waits for real PDF dimensions and follows late content resizing until the user scrolls', () => {
    const watchers: { callback: ResizeObserverCallback; targets: Set<Element>; active: boolean }[] =
      [];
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
        if (watcher.active && watcher.targets.has(target))
          watcher.callback([], {} as ResizeObserver);
      }
    };
    useSplit.setState({ page: 5 });
    render(<SplitPdfPane />);
    const page = document.getElementById('side-pdf-page-5')!;
    const pages = page.closest('.pdf-pages')!;
    const align = vi.fn();
    page.scrollIntoView = align;
    Object.defineProperty(page, 'offsetHeight', { configurable: true, get: () => 702 });
    resize(page);
    expect(align).not.toHaveBeenCalled();
    page.style.height = '700px';
    resize(page);
    expect(align).toHaveBeenCalledTimes(1);
    expect(pages).not.toBeNull();
    resize(pages);
    expect(align).toHaveBeenCalledTimes(2);
    fireEvent.wheel(document.querySelector('.viewer-scroll')!);
    resize(pages);
    expect(align).toHaveBeenCalledTimes(2);
  });
});
