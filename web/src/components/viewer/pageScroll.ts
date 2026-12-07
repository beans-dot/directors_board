let fromObserver = false;
let ignoreVisibilityUntil = 0;
let visibilityHold = 0;
let holdSequence = 0;
const visiblePx = new Map<number, number>();

export function markPageFromObserver(): void {
  fromObserver = true;
}

export function notePageVisibility(pageNumber: number, visibleHeight: number): number | null {
  if (visibleHeight <= 0) visiblePx.delete(pageNumber);
  else visiblePx.set(pageNumber, visibleHeight);
  if (visibilityHold || Date.now() < ignoreVisibilityUntil) return null;
  let bestPage = 0;
  let bestHeight = 0;
  for (const [page, height] of visiblePx) {
    if (height > bestHeight) {
      bestPage = page;
      bestHeight = height;
    }
  }
  if (bestHeight < 80) return null;
  return bestPage;
}

export function clearPageVisibility(pageNumber: number): void {
  visiblePx.delete(pageNumber);
}

export function resetPageVisibility(): void {
  visiblePx.clear();
  fromObserver = false;
  ignoreVisibilityUntil = 0;
  visibilityHold = 0;
}

export function holdPageVisibility(): () => void {
  const token = ++holdSequence;
  visibilityHold = token;
  return () => {
    if (visibilityHold === token) visibilityHold = 0;
  };
}

/** Let a requested page settle before scroll observers update the page counter. */
export function pausePageVisibility(): void {
  ignoreVisibilityUntil = Date.now() + 500;
}

function horizontalTarget(node: HTMLElement, scroller: HTMLElement): number {
  const box = node.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  if (box.left >= view.left && box.right <= view.left + scroller.clientWidth) return scroller.scrollLeft;
  if (box.width > scroller.clientWidth || box.left < view.left)
    return Math.max(0, box.left - view.left + scroller.scrollLeft);
  return Math.max(0, box.right - view.left - scroller.clientWidth + scroller.scrollLeft);
}

export function scrollToPdfPage(page: number): void {
  const node = document.getElementById(`pdf-page-${page}`);
  const scroller = node?.closest('.viewer-scroll');
  if (!node || !(scroller instanceof HTMLElement)) return;
  pausePageVisibility();
  const top = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTo({ top, left: horizontalTarget(node, scroller) });
}

export function scrollFindHit(node: HTMLElement): boolean {
  const scroller = node.closest('.viewer-scroll');
  if (!(scroller instanceof HTMLElement)) return false;
  const mark = node.getBoundingClientRect();
  if (mark.height < 1) return false;
  const view = scroller.getBoundingClientRect();
  const top = mark.top - view.top + scroller.scrollTop - view.height / 2 + mark.height / 2;
  pausePageVisibility();
  scroller.scrollTo({ top: Math.max(0, top), left: horizontalTarget(node, scroller) });
  return true;
}

export function takePageFromObserver(): boolean {
  const marked = fromObserver;
  fromObserver = false;
  return marked;
}
