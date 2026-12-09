import type { Officer } from '../api/types';

export type { Officer };

export function officerCanLogin(officer: Pick<Officer, 'position' | 'name' | 'ready'>): boolean {
  if (officer.ready === false) return false;
  return Boolean(officer.position.trim() && officer.name.trim());
}

export function moveOfficer<T extends { id: string }>(rows: T[], fromId: string, toId: string): T[] {
  const from = rows.findIndex((row) => row.id === fromId);
  const to = rows.findIndex((row) => row.id === toId);
  if (from < 0 || to < 0 || from === to) return rows;
  const next = rows.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function prepareOfficerList(rows: Officer[]): { officers: Officer[] } | { error: string } {
  if (rows.length > 30) return { error: '보직자는 30명까지 등록할 수 있습니다.' };
  const officers: Officer[] = [];
  for (const row of rows) {
    const position = row.position.trim();
    const name = row.name.trim();
    if (!position) return { error: '직위가 비어 있는 항목이 있습니다.' };
    if (position.length > 40) return { error: '직위는 40자 이내로 입력해 주세요.' };
    if (name.length > 40) return { error: '이름은 40자 이내로 입력해 주세요.' };
    officers.push({ id: row.id, position, name });
  }
  return { officers };
}
