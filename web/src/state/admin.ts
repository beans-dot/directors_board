import { create } from 'zustand';
import type { AdminSettings, SendLogRow } from '../api/types';

interface AdminState {
  tab: 'meeting' | 'materials' | 'access' | 'send' | 'officers' | 'tips';
  sends: SendLogRow[];
  settings: AdminSettings | null;
  loading: boolean;
  patch: (partial: Partial<AdminState>) => void;
}

export const useAdmin = create<AdminState>((set) => ({
  tab: 'materials',
  sends: [],
  settings: null,
  loading: false,
  patch: (partial) => set(partial),
}));
