import { Fragment, type ReactNode } from 'react';
import type { PdfPageLayout } from './pageLayout';

export function PdfPageRows({
  pageCount,
  layout,
  renderPage,
}: {
  pageCount: number;
  layout: PdfPageLayout;
  renderPage: (page: number) => ReactNode;
}) {
  const rows =
    layout === 'single'
      ? Array.from({ length: pageCount }, (_, index) => <Fragment key={index + 1}>{renderPage(index + 1)}</Fragment>)
      : Array.from({ length: Math.ceil(pageCount / 2) }, (_, index) => {
          const first = index * 2 + 1;
          return (
            <div className="pdf-spread" key={first}>
              {renderPage(first)}
              {first < pageCount ? renderPage(first + 1) : <div className="pdf-spread-blank" aria-hidden="true" />}
            </div>
          );
        });
  return <div className="pdf-pages">{rows}</div>;
}
