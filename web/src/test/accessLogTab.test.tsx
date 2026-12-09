import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { loadLoginHistory } from '../api/materials';
import { AccessLogTab } from '../components/admin/AccessLogTab';

vi.mock('../api/materials', () => ({ loadLoginHistory: vi.fn() }));

it('shows login times in Seoul across midnight and appends older logins on request', async () => {
  vi.mocked(loadLoginHistory)
    .mockResolvedValueOnce({
      entries: [{ id: 9, at: '2026-12-08T15:00:03.000Z', name: '관리자', position: '기획처' }],
      todayCount: 1, nextBeforeId: 9,
    })
    .mockResolvedValueOnce({
      entries: [{ id: 8, at: '2026-12-08T14:59:59.000Z', name: '보직자', position: '교무처' }],
      todayCount: 1, nextBeforeId: null,
    });
  render(<AccessLogTab />);
  const table = await screen.findByRole('table', { name: '접속 기록' });
  expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent))
    .toEqual(['접속 시각 (한국시간)', '이름', '보직']);
  expect(within(table).getByText('2026-12-09 00:00:03')).toBeTruthy();
  expect(screen.getByText('오늘 접속한 계정 1개')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '이전 접속 기록 더 보기' }));
  expect(await within(table).findByText('2026-12-08 23:59:59')).toBeTruthy();
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  expect(screen.queryByRole('button', { name: '이전 접속 기록 더 보기' })).toBeNull();
  expect(vi.mocked(loadLoginHistory).mock.calls.map(([before]) => before)).toEqual([null, 9]);
});
