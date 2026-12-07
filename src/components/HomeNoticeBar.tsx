/**
 * HomeNoticeBar — 홈 상단 최신 공지 한 줄 (공지사항 게시판 0566).
 *
 * 무엇을 띄우나: 공지 목록 순서 그대로 맨 앞 글 — 상단 고정 글이 있으면 그 글, 없으면 가장 최근 글.
 *   고정하지 않은 글은 게시 30일이 지나면 홈에서 내린다(오래된 소식이 계속 맨 위에 있지 않게).
 * 닫기: 같은 글은 이 기기에서 다시 안 띄운다. 새 공지가 올라오면 다시 보인다.
 * 공지가 없거나 불러오기에 실패하면 아무것도 그리지 않는다 — 홈은 그대로.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { listNoticePosts, formatNoticeDate, pickHomeNotice, type NoticePostSummary } from '@/lib/noticePostsApi';

const DISMISS_KEY = 'deudda.homeNotice.dismissedNo';
function readDismissed(): number | null {
  try {
    const v = window.localStorage.getItem(DISMISS_KEY);
    return v ? Number(v) : null;
  } catch {
    return null;
  }
}

export default function HomeNoticeBar() {
  const [notice, setNotice] = useState<NoticePostSummary | null>(null);

  useEffect(() => {
    let alive = true;
    listNoticePosts()
      .then((rows) => { if (alive) setNotice(pickHomeNotice(rows, readDismissed())); })
      .catch(() => { /* 홈은 공지 없이도 정상 */ });
    return () => { alive = false; };
  }, []);

  if (!notice) return null;

  function dismiss() {
    try { window.localStorage.setItem(DISMISS_KEY, String(notice!.no)); } catch { /* 저장 못 해도 이번엔 닫는다 */ }
    setNotice(null);
  }

  return (
    <div className="flex h-10 items-center gap-3 rounded-lg bg-bg-card px-4 text-[13px]" role="region" aria-label="최신 공지">
      <span className="shrink-0 font-semibold text-ink">{notice.category || '공지'}</span>
      <Link to={`/notice/${notice.no}`} className="min-w-0 flex-1 truncate text-ink-mute hover:text-ink">
        {notice.title}
        <span className="ml-2 hidden text-ink-dim sm:inline">{formatNoticeDate(notice.published_at)}</span>
      </Link>
      <Link to={`/notice/${notice.no}`} className="shrink-0 font-semibold text-ink-mute hover:text-ink">
        자세히
      </Link>
      <button type="button" onClick={dismiss} aria-label="공지 닫기" title="이 공지 닫기"
        className="-mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-dim hover:bg-bg-hover hover:text-ink">
        <X size={14} />
      </button>
    </div>
  );
}
