import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  holdPageVisibility,
  markPageFromObserver,
  notePageVisibility,
  pausePageVisibility,
  resetPageVisibility,
  scrollFindHit,
  scrollToPdfPage,
  takePageFromObserver,
} from '../components/viewer/pageScroll';

function scrollFixture(pageBox: DOMRect) {
  const scroller = document.createElement('div');
  scroller.className = 'viewer-scroll';
  scroller.scrollTop = 300;
  scroller.scrollLeft = 100;
  Object.defineProperty(scroller, 'clientWidth', { value: 800 });
  scroller.getBoundingClientRect = () => new DOMRect(100, 50, 800, 600);
  const scrollTo = vi.fn();
  scroller.scrollTo = scrollTo;
  const page = document.createElement('div');
  page.id = 'pdf-page-2';
  page.getBoundingClientRect = () => pageBox;
  scroller.appendChild(page);
  document.body.appendChild(scroller);
  return { scroller, page, scrollTo };
}

describe('PDF page scrolling', () => {
  beforeEach(() => resetPageVisibility());

  afterEach(() => {
    document.body.replaceChildren();
    resetPageVisibility();
    vi.restoreAllMocks();
  });

  it('reveals a right-hand page horizontally at a custom zoom and aligns its top', () => {
    const { scrollTo } = scrollFixture(new DOMRect(950, 450, 400, 600));
    scrollToPdfPage(2);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 700, left: 550 });
  });

  it('keeps the current horizontal offset when the requested page already fits in view', () => {
    const { scrollTo } = scrollFixture(new DOMRect(500, 450, 300, 600));
    scrollToPdfPage(2);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 700, left: 100 });
  });

  it('aligns the leading edge of an oversized page and can return to a page on the left', () => {
    const { page, scrollTo } = scrollFixture(new DOMRect(1000, 450, 1000, 600));
    scrollToPdfPage(2);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 700, left: 1000 });
    page.getBoundingClientRect = () => new DOMRect(20, 450, 400, 600);
    scrollToPdfPage(2);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 700, left: 20 });
  });

  it('reveals a search match on the right page and centers the match vertically', () => {
    const { page, scrollTo } = scrollFixture(new DOMRect(950, 450, 400, 600));
    const mark = document.createElement('div');
    mark.getBoundingClientRect = () => new DOMRect(1250, 350, 40, 20);
    page.appendChild(mark);
    expect(scrollFindHit(mark)).toBe(true);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 310, left: 490 });
    mark.getBoundingClientRect = () => new DOMRect(1250, 350, 40, 0);
    expect(scrollFindHit(mark)).toBe(false);
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('ignores observer page changes for 500ms while retaining the latest visibility', () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    expect(notePageVisibility(1, 300)).toBe(1);
    pausePageVisibility();
    now = 1499;
    expect(notePageVisibility(1, 0)).toBeNull();
    expect(notePageVisibility(2, 400)).toBeNull();
    now = 1500;
    expect(notePageVisibility(3, 100)).toBe(2);
    expect(notePageVisibility(2, 0)).toBe(3);
  });

  it('holds the requested page beyond the short scroll delay until its anchor is released', () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const release = holdPageVisibility();
    pausePageVisibility();
    now = 5000;
    expect(notePageVisibility(5, 400)).toBeNull();
    release();
    expect(notePageVisibility(1, 100)).toBe(5);
    release();
    expect(notePageVisibility(1, 0)).toBe(5);
  });

  it('lets only the latest anchor release the visibility hold, including after a reset', () => {
    const oldRelease = holdPageVisibility();
    const currentRelease = holdPageVisibility();
    oldRelease();
    expect(notePageVisibility(3, 200)).toBeNull();
    currentRelease();
    expect(notePageVisibility(3, 200)).toBe(3);
    const beforeResetRelease = holdPageVisibility();
    resetPageVisibility();
    const afterResetRelease = holdPageVisibility();
    beforeResetRelease();
    expect(notePageVisibility(5, 300)).toBeNull();
    afterResetRelease();
    expect(notePageVisibility(5, 300)).toBe(5);
  });

  it('resets a pending visibility pause and consumes observer markers only once', () => {
    pausePageVisibility();
    markPageFromObserver();
    expect(takePageFromObserver()).toBe(true);
    expect(takePageFromObserver()).toBe(false);
    markPageFromObserver();
    resetPageVisibility();
    expect(takePageFromObserver()).toBe(false);
    expect(notePageVisibility(4, 200)).toBe(4);
  });
});
