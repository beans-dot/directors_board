import { useEffect, useState } from 'react';
import { loadLoginHistory } from '../../api/materials';
import type { LoginHistoryPage } from '../../api/types';
import { messageOf } from '../../services/runtime';
import { Button } from '../common/Button';

const koreaTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function AccessLogTab() {
  const [history, setHistory] = useState<LoginHistoryPage | null>(null);
  const [beforeId, setBeforeId] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void loadLoginHistory(beforeId, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setHistory((previous) => beforeId === null || !previous ? page : {
          ...page, entries: [...previous.entries, ...page.entries],
        });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(messageOf(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [beforeId, attempt]);

  return (
    <div>
      {history && <>
        <div className="card">오늘 접속한 계정 {history.todayCount}개</div>
        {history.entries.length ? (
          <table className="data" aria-label="접속 기록">
            <thead><tr><th>접속 시각 (한국시간)</th><th>이름</th><th>보직</th></tr></thead>
            <tbody>
              {history.entries.map(({ id, at, name, position }) => (
                <tr key={id}>
                  <td><time dateTime={at}>{koreaTime.format(new Date(at))}</time></td>
                  <td>{name}</td><td>{position}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p>최근 6개월간 접속 기록이 없습니다.</p>}
      </>}
      {loading && <p role="status">접속 기록을 불러오는 중…</p>}
      {error && <p role="alert">{error} <Button onClick={() => setAttempt(attempt + 1)}>다시 시도</Button></p>}
      {!loading && !error && history?.nextBeforeId != null && (
        <Button onClick={() => setBeforeId(history.nextBeforeId)}>이전 접속 기록 더 보기</Button>
      )}
    </div>
  );
}
