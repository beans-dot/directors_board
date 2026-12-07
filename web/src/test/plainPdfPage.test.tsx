import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriveNode } from '../api/types';
import { PlainPdfPage } from '../components/viewer/PlainPdfPage';

vi.mock('../components/memo/MemoLayer', () => ({
  MemoLayer: () => <div data-testid="memo-layer" />,
}));

describe('comparison PDF page geometry', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sizes distant pages without drawing canvases or mounting their memo layers', async () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => ({}) as CanvasRenderingContext2D,
    );
    const draw = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
    const doc = {
      getPage: vi.fn(async () => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => ({
          width: 420 * scale,
          height: 594 * scale,
        }),
        render: draw,
      })),
    } as unknown as PDFDocumentProxy;
    const file: DriveNode = {
      id: 'geometry',
      name: '자료.pdf',
      kind: 'file',
      mimeType: 'application/pdf',
      isPdf: true,
      path: '자료.pdf',
    };
    const props = { doc, file, pageNumber: 100, activePage: 1, pageId: 'side-far-page' };
    const view = render(<PlainPdfPage {...props} scale={0.5} />);
    const page = document.getElementById('side-far-page')!;
    await waitFor(() => expect(page.style.width).toBe('210px'));
    expect(page.style.height).toBe('297px');
    expect(page.querySelector('canvas')).toBeNull();
    expect(screen.queryByTestId('memo-layer')).toBeNull();
    expect(draw).not.toHaveBeenCalled();

    view.rerender(<PlainPdfPage {...props} scale={1.25} />);
    await waitFor(() => expect(page.style.width).toBe('525px'));
    expect(page.style.height).toBe('742.5px');
    expect(draw).not.toHaveBeenCalled();

    view.rerender(<PlainPdfPage {...props} activePage={100} scale={1.25} />);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(1));
    expect(page.querySelector('canvas')).not.toBeNull();
    expect(screen.getByTestId('memo-layer')).toBeTruthy();
  });
});
