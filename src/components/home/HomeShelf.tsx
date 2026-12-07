/**
 * 홈 리뉴얼 공용 부품 — 모든 줄이 같은 규칙을 따른다(리뉴얼 시안 2b).
 *
 *   섹션 제목 22/700(모바일 18) · 설명 14(모바일 13) · 오른쪽 "모두 보기" 13/600
 *   카드: 정사각형 168(모바일 140) · 모서리 8 · 간격 24(모바일 12) · 데스크톱은 한 화면에 6장
 *   카드 제목 15/600(모바일 14) 1줄 · 설명 13(모바일 12) 1줄
 *
 * 색은 테마 토큰만 쓴다(bg-bg-card / text-ink / text-ink-mute / text-ink-dim / accent) —
 * 그래야 나이트 모드와 라이트 모드가 각자의 팔레트로 칠해진다.
 * 보라(accent)는 재생 버튼·진행 바·선택 상태에만 쓴다.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Play } from 'lucide-react';
import AutoCover from '@/components/AutoCover';

export function ShelfHeader({
  title,
  description,
  seeAllHref,
  right,
}: {
  title: string;
  description?: string;
  seeAllHref?: string;
  right?: ReactNode;
}) {
  return (
    <div className="mb-3 flex items-end justify-between gap-4 lg:mb-4">
      <div className="min-w-0">
        <h2 className="truncate text-[18px] font-bold tracking-[-0.02em] text-ink lg:text-[22px]">{title}</h2>
        {description && (
          <p className="mt-0.5 truncate text-[13px] text-ink-mute lg:mt-1 lg:text-[14px]">{description}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {right}
        {seeAllHref && (
          <Link to={seeAllHref} className="text-[13px] font-semibold text-ink-mute transition-colors hover:text-ink">
            모두 보기
          </Link>
        )}
      </div>
    </div>
  );
}

export function HomeSection({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section aria-label={label} className="min-w-0">
      {children}
    </section>
  );
}

/** 가로 줄 — 모바일은 손가락으로 넘기고, 데스크톱은 한 화면에 6장(나머지는 가로 스크롤). */
export function ShelfRow({ children }: { children: ReactNode }) {
  return (
    <div className="-mx-4 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 pb-1 no-scrollbar sm:-mx-6 sm:scroll-px-6 sm:px-6 lg:mx-0 lg:scroll-px-0 lg:gap-6 lg:px-0">
      {children}
    </div>
  );
}

/** 줄 안의 한 칸 — 폭만 정한다. */
export function ShelfItem({ children }: { children: ReactNode }) {
  return <div className="w-[140px] shrink-0 snap-start lg:w-[calc((100%-120px)/6)]">{children}</div>;
}

interface SquareCardBase {
  title: string;
  description?: string | null;
  category?: string | null;
  imageUrl?: string | null;
  /** 커버 위 작은 표시(예: 음원 준비중) */
  badge?: string | null;
  /** 커버 아래쪽 진행 바(0~100). 이어 듣기에서만. */
  progress?: number | null;
  /** 지금 재생 중인 항목이면 제목을 강조한다 */
  active?: boolean;
  dimmed?: boolean;
  round?: boolean;
}

function CardBody({ title, description, category, imageUrl, badge, progress, active, dimmed, round, showPlay }: SquareCardBase & { showPlay: boolean }) {
  return (
    <div className={dimmed ? 'opacity-[0.55]' : ''}>
      <div
        className={`relative aspect-square w-full overflow-hidden bg-bg-card ${round ? 'rounded-full' : 'rounded-lg'}`}
      >
        <AutoCover title={title} category={category ?? null} imageUrl={imageUrl ?? null} size="lg" useAbstract />
        {badge && (
          <span className="absolute left-2 top-2 rounded-full bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white">
            {badge}
          </span>
        )}
        {showPlay && !round && (
          <span className="pointer-events-none absolute bottom-2 right-2 flex h-10 w-10 translate-y-1 items-center justify-center rounded-full bg-accent text-white opacity-0 shadow-lg transition-all duration-200 group-hover:translate-y-0 group-hover:opacity-100 group-focus-visible:translate-y-0 group-focus-visible:opacity-100">
            <Play size={16} fill="currentColor" className="ml-0.5" aria-hidden />
          </span>
        )}
        {typeof progress === 'number' && (
          <span className="absolute inset-x-0 bottom-0 h-1 bg-black/30">
            <span className="block h-full bg-accent" style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
          </span>
        )}
      </div>
      <p
        className={`mt-2.5 truncate text-[14px] font-semibold lg:text-[15px] ${round ? 'text-center' : ''} ${
          active ? 'text-accent' : 'text-ink'
        }`}
      >
        {title}
      </p>
      {description && (
        <p className={`mt-0.5 truncate text-[12px] text-ink-dim lg:text-[13px] ${round ? 'text-center' : ''}`}>
          {description}
        </p>
      )}
    </div>
  );
}

/** 링크 카드 — 누르면 상세로 이동한다(재생하지 않는다). */
export function SquareLinkCard({ to, ...rest }: SquareCardBase & { to: string }) {
  return (
    <Link to={to} className="group block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
      <CardBody {...rest} showPlay={!rest.round} />
    </Link>
  );
}

/** 버튼 카드 — 누르면 onClick(재생)을 부른다. 재생 로직은 부르는 쪽이 그대로 가진다. */
export function SquareButtonCard({
  onClick,
  disabledReason,
  ariaLabel,
  ...rest
}: SquareCardBase & { onClick?: () => void; disabledReason?: string; ariaLabel?: string }) {
  const disabled = !onClick;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-disabled={disabled}
      aria-label={ariaLabel}
      title={disabled ? disabledReason : undefined}
      className={`group block w-full rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        disabled ? 'cursor-not-allowed' : ''
      }`}
    >
      <CardBody {...rest} dimmed={rest.dimmed ?? disabled} showPlay={!disabled} />
    </button>
  );
}

export function ShelfSkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className="space-y-9 lg:space-y-12" aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i}>
          <div className="mb-4 h-5 w-48 animate-pulse rounded bg-bg-card" />
          <div className="flex gap-3 overflow-hidden lg:gap-6">
            {Array.from({ length: 6 }, (_, j) => (
              <div key={j} className="w-[140px] shrink-0 lg:w-[calc((100%-120px)/6)]">
                <div className="aspect-square animate-pulse rounded-lg bg-bg-card" />
                <div className="mt-2.5 h-3.5 w-3/4 animate-pulse rounded bg-bg-card" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
