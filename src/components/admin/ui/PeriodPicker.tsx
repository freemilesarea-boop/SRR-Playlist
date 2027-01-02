/**
 * PeriodPicker — 관리자 통계 기간 선택 (오늘 / 7일 / 30일 / 3개월 / 6개월 / 1년 / 직접 선택).
 * 날짜 규칙은 @/lib/adminPeriod (KST, 양 끝 포함).
 */
import { useEffect, useState } from 'react';
import {
  PERIOD_PRESETS, kstToday, presetRange, rangeLabel, validateRange,
  type PeriodPreset, type PeriodRange, type PeriodValue,
} from '@/lib/adminPeriod';

export default function PeriodPicker({
  value,
  onChange,
  disabled,
}: {
  value: PeriodValue;
  onChange: (v: PeriodValue) => void;
  disabled?: boolean;
}) {
  const [customOpen, setCustomOpen] = useState(value.preset === 'custom');
  const [draft, setDraft] = useState<PeriodRange>(value.range);
  const [err, setErr] = useState<string | null>(null);
  const today = kstToday();

  useEffect(() => { setDraft(value.range); }, [value.range]);

  function pick(key: Exclude<PeriodPreset, 'custom'>) {
    setCustomOpen(false);
    setErr(null);
    onChange({ preset: key, range: presetRange(key) });
  }

  function applyCustom() {
    const e = validateRange(draft);
    setErr(e);
    if (!e) onChange({ preset: 'custom', range: draft });
  }

  const btn = (active: boolean) =>
    `rounded-full px-3 py-1.5 text-xs font-semibold transition ${
      active ? 'bg-ink text-bg' : 'bg-bg-card text-ink-mute hover:bg-bg-hover hover:text-ink'
    }`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="조회 기간">
        {PERIOD_PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            disabled={disabled}
            aria-pressed={value.preset === p.key}
            className={btn(value.preset === p.key)}
            onClick={() => pick(p.key)}
          >
            {p.label}
          </button>
        ))}
        <button
          type="button"
          disabled={disabled}
          aria-pressed={value.preset === 'custom'}
          aria-expanded={customOpen}
          className={btn(value.preset === 'custom' || customOpen)}
          onClick={() => setCustomOpen((o) => !o)}
        >
          직접 선택
        </button>
        <span className="ml-1 text-xs text-ink-dim tabular-nums">{rangeLabel(value.range)}</span>
      </div>

      {customOpen && (
        <div className="flex flex-wrap items-end gap-2 rounded-xl bg-bg-card p-3 ring-1 ring-line/10">
          <label className="flex flex-col gap-1 text-[11px] text-ink-mute">
            시작일
            <input
              type="date"
              value={draft.from}
              max={today}
              onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
              className="rounded-lg bg-bg px-2 py-1.5 text-sm text-ink ring-1 ring-line/20"
            />
          </label>
          <label className="flex flex-col gap-1 text-[11px] text-ink-mute">
            종료일
            <input
              type="date"
              value={draft.to}
              max={today}
              onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
              className="rounded-lg bg-bg px-2 py-1.5 text-sm text-ink ring-1 ring-line/20"
            />
          </label>
          <button
            type="button"
            disabled={disabled}
            onClick={applyCustom}
            className="rounded-full bg-ink px-4 py-1.5 text-xs font-semibold text-bg disabled:opacity-50"
          >
            조회
          </button>
          {err && <p className="w-full text-xs text-rose-300">{err}</p>}
        </div>
      )}
    </div>
  );
}
