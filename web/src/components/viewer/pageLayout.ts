import type { PDFDocumentProxy } from 'pdfjs-dist';

export type PdfPageLayout = 'single' | 'spread';
export const SPREAD_GAP_PX = 12;

export function spreadStart(page: number): number {
  return Math.floor((Math.max(1, page) - 1) / 2) * 2 + 1;
}

export function adjacentPage(page: number, pageCount: number, layout: PdfPageLayout, direction: -1 | 1): number {
  const next = layout === 'spread' ? spreadStart(page) + direction * 2 : page + direction;
  if (layout === 'spread' && (next < 1 || next > pageCount)) return page;
  return Math.max(1, Math.min(Math.max(1, pageCount), next));
}

/** Reserve the missing last page's width so an odd final spread keeps the same scale. */
export async function getLayoutViewport(doc: PDFDocumentProxy, page: number, layout: PdfPageLayout) {
  const current = Math.min(doc.numPages, Math.max(1, page));
  const firstNumber = layout === 'spread' ? spreadStart(current) : current;
  const first = (await doc.getPage(firstNumber)).getViewport({ scale: 1 });
  if (layout === 'single') return { width: first.width, height: first.height, pageCount: doc.numPages, columns: 1 };
  const second = firstNumber < doc.numPages ? (await doc.getPage(firstNumber + 1)).getViewport({ scale: 1 }) : first;
  return {
    width: first.width + second.width,
    height: Math.max(first.height, second.height),
    pageCount: Math.ceil(doc.numPages / 2),
    columns: 2,
  };
}
