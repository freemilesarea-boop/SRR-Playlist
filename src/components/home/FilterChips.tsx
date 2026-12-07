import { HOME_FILTERS, type HomeFilter } from '@/lib/homeFilters';

/** 홈 필터 칩 — 높이 32 · 좌우 14 · 모서리 16 · 간격 8. 선택: 글자색 면 / 기본: 카드 면. */
export default function FilterChips({
  value,
  onChange,
}: {
  value: HomeFilter;
  onChange: (v: HomeFilter) => void;
}) {
  return (
    <div
      role="group"
      aria-label="홈 보기 필터"
      className="-mx-4 flex gap-2 overflow-x-auto px-4 no-scrollbar sm:-mx-6 sm:px-6 lg:mx-0 lg:px-0"
    >
      {HOME_FILTERS.map((f) => {
        const on = f.key === value;
        return (
          <button
            key={f.key}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(f.key)}
            className={`h-8 shrink-0 rounded-2xl px-3.5 text-[13px] font-medium transition-colors lg:text-[14px] ${
              on ? 'bg-ink text-bg' : 'bg-bg-hover text-ink hover:bg-bg-card'
            }`}
          >
            {f.label}
          </button>
        );
      })}
    </div>
  );
}
