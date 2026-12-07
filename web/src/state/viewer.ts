import { create } from 'zustand';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { DriveNode, LocalFile } from '../api/types';
import type { MarkColorId } from '../domain/colors';
import type { FindHit } from '../domain/pdfFind';
import type { PdfPageLayout } from '../components/viewer/pageLayout';

export type MemoTool = 'select' | 'pin' | 'highlight' | 'underline' | 'ink' | 'erase';

interface ViewerState {
  file: DriveNode | null;
  local: LocalFile | null;
  doc: PDFDocumentProxy | null;
  page: number;
  pageCount: number;
  pageLayout: PdfPageLayout;
  zoom: number;
  fit: 'width' | 'height' | 'custom' | 'single';
  tool: MemoTool;
  color: MarkColorId;
  thumbOpen: boolean;
  findOpen: boolean;
  findQuery: string;
  findHitQuery: string;
  findHits: FindHit[];
  findIndex: number;
  findTick: number;
  loading: boolean;
  readOnly: boolean;
  viewingKey: string;
  patch: (partial: Partial<ViewerState>) => void;
}

export const useViewer = create<ViewerState>((set) => ({
  file: null,
  local: null,
  doc: null,
  page: 1,
  pageCount: 0,
  pageLayout: 'single',
  zoom: 1,
  fit: 'width',
  tool: 'select',
  color: 'yellow',
  thumbOpen: false,
  findOpen: false,
  findQuery: '',
  findHitQuery: '',
  findHits: [],
  findIndex: -1,
  findTick: 0,
  loading: false,
  readOnly: false,
  viewingKey: '',
  patch: (partial) => set(partial),
}));
