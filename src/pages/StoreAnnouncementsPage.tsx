/**
 * StoreAnnouncementsPage — 사업자 직접 안내방송 (/business/announcements, 0574).
 *
 * 사장님이 문구를 적으면 → 음성으로 만들어 미리 듣고 → 원하는 시간에 매장에서 나오게 예약한다.
 *   예) "오전 10시부터 오후 2시까지 삼겹살 1근에 만원에 할인합니다"
 *       → "오전 열 시부터 오후 두 시까지 삼겹살 한 근에 만 원에 할인합니다" 로 읽는다.
 * 재생은 기존 매장 안내방송(AnnouncementOverlay)이 맡는다 — 매장 음악이 켜진 기기 또는 안내방송 전용 창.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft, CalendarClock, Loader2, Megaphone, Pause, Pencil, Play, Sparkles, Trash2, Wand2,
} from 'lucide-react';
import RecurrenceRuleBuilder from '@/components/admin/RecurrenceRuleBuilder';
import { describeRule } from '@/lib/announcementRecurrence';
import { canShowPurchaseUi } from '@/lib/purchaseGate';
import { toast } from '@/store/toastStore';
import {
  createStoreTtsAnnouncement, deleteStoreTtsAnnouncement, generateStoreTtsVoice, kstDayEnd, kstDayStart,
  listStoreTtsAnnouncements, setStoreTtsAnnouncementStatus, StoreTtsError, toKstDate, updateStoreTtsAnnouncement,
  type GeneratedVoice, type StoreTtsAnnouncement, type StoreTtsListResult,
} from '@/lib/api/storeTtsAnnouncementApi';

const DEFAULT_RULE = 'daily:12:00';
const SPEEDS: { label: string; value: number }[] = [
  { label: '천천히', value: 0.9 },
  { label: '보통', value: 1.0 },
  { label: '조금 빠르게', value: 1.1 },
];
const MAX_PLAYS_OPTIONS = [1, 2, 3, 5, 10, 20, 30, 50];
const EXAMPLES = [
  '오전 10시부터 오후 2시까지 삼겹살 1근에 만원에 할인합니다.',
  '오늘 하루, 아메리카노 2잔 주문 시 1잔을 더 드립니다.',
  '매장은 밤 10시에 영업을 마칩니다. 오늘도 찾아 주셔서 감사합니다.',
];

function errMsg(e: unknown): string {
  return e instanceof StoreTtsError || e instanceof Error ? e.message : '잠시 후 다시 시도해 주세요.';
}

function hhmmKst(iso: string): string {
  return new Date(iso).toLocaleString('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

interface FormState {
  title: string;
  rule: string | null;
  maxPlays: number;
  startDate: string;
  endDate: string;
}

const EMPTY_FORM: FormState = { title: '', rule: DEFAULT_RULE, maxPlays: 20, startDate: '', endDate: '' };

export default function StoreAnnouncementsPage() {
  const navigate = useNavigate();
  const [list, setList] = useState<StoreTtsListResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // 새로 만들기
  const [text, setText] = useState('');
  const [speed, setSpeed] = useState(1.0);
  const [voice, setVoice] = useState<(GeneratedVoice & { forText: string; forSpeed: number }) | null>(null);
  const [generating, setGenerating] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  // 시간 수정 중인 안내
  const [editing, setEditing] = useState<StoreTtsAnnouncement | null>(null);
  const [editForm, setEditForm] = useState<FormState>(EMPTY_FORM);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setList(await listStoreTtsAnnouncements());
      setLoadError(null);
    } catch (e) {
      setLoadError(errMsg(e));
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const maxChars = list?.limits.max_chars ?? 200;
  const voiceIsStale = !!voice && (voice.forText !== text.trim() || voice.forSpeed !== speed);
  const canSave = !!voice && !voiceIsStale && !!form.rule && !saving;

  async function handleGenerate() {
    const t = text.trim();
    if (!t) { toast.warning('안내 문구를 입력해 주세요.'); return; }
    setGenerating(true);
    try {
      const v = await generateStoreTtsVoice(t, speed);
      setVoice({ ...v, forText: t, forSpeed: speed });
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setGenerating(false);
    }
  }

  async function handleSave() {
    if (!voice || !form.rule) return;
    setSaving(true);
    try {
      await createStoreTtsAnnouncement({
        title: form.title.trim() || text.trim(),
        text: text.trim(),
        voice,
        recurrenceRule: form.rule,
        playMode: 'after_current_track',
        maxPlaysPerDay: form.maxPlays,
        startsAt: kstDayStart(form.startDate),
        endsAt: kstDayEnd(form.endDate),
      });
      toast.success('안내방송을 예약했어요.');
      setText(''); setVoice(null); setForm(EMPTY_FORM);
      await reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  function startEdit(a: StoreTtsAnnouncement) {
    setEditing(a);
    setEditForm({
      title: a.title,
      rule: a.recurrence_rule,
      maxPlays: a.max_plays_per_day,
      startDate: toKstDate(a.starts_at),
      endDate: toKstDate(a.ends_at),
    });
  }

  async function handleUpdate() {
    if (!editing || !editForm.rule) return;
    setBusyId(editing.schedule_id);
    try {
      await updateStoreTtsAnnouncement({
        scheduleId: editing.schedule_id,
        title: editForm.title,
        recurrenceRule: editForm.rule,
        playMode: editing.play_mode,
        maxPlaysPerDay: editForm.maxPlays,
        startsAt: kstDayStart(editForm.startDate),
        endsAt: kstDayEnd(editForm.endDate),
      });
      toast.success('재생 시간을 바꿨어요.');
      setEditing(null);
      await reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggle(a: StoreTtsAnnouncement) {
    setBusyId(a.schedule_id);
    try {
      await setStoreTtsAnnouncementStatus(a.schedule_id, a.status === 'active' ? 'paused' : 'active');
      await reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(a: StoreTtsAnnouncement) {
    if (!window.confirm(`'${a.title}' 안내방송을 지울까요? 지우면 되돌릴 수 없어요.`)) return;
    setBusyId(a.schedule_id);
    try {
      await deleteStoreTtsAnnouncement(a.schedule_id);
      toast.success('안내방송을 지웠어요.');
      if (editing?.schedule_id === a.schedule_id) setEditing(null);
      await reload();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusyId(null);
    }
  }

  const activeCount = useMemo(() => list?.data.length ?? 0, [list]);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 pb-10 pt-6 sm:px-6">
      <header className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={() => navigate('/business')}
          className="flex h-11 w-11 items-center justify-center rounded-xl text-ink-dim hover:bg-bg-hover hover:text-ink"
          aria-label="매장으로 돌아가기"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent/15 text-accent ring-1 ring-accent/30">
          <Megaphone size={18} />
        </div>
        <h1 className="text-2xl font-extrabold tracking-tight">안내방송 만들기</h1>
      </header>

      <p className="text-sm leading-relaxed text-ink-mute">
        문구를 적으면 AI가 읽어 주는 음성으로 바꿔서, 정한 시간에 매장 음악 사이로 내보내요.
        숫자는 소리 나는 대로 읽어요 (예: 1근 → 한 근, 10,000원 → 만 원).
      </p>

      {loadError && (
        <p className="rounded-xl bg-rose-500/10 p-3 text-sm text-rose-300 ring-1 ring-rose-400/30">{loadError}</p>
      )}

      {list && !list.is_business ? (
        <section className="rounded-2xl bg-bg-card p-5 ring-1 ring-line/10">
          <p className="text-sm font-bold text-ink">사업자 요금제에서 쓸 수 있어요.</p>
          <p className="mt-1 text-xs text-ink-mute">사업자 요금제로 바꾸면 우리 매장 안내방송을 직접 만들 수 있어요.</p>
          {canShowPurchaseUi() && (
            <Link to="/subscription" className="mt-3 inline-flex min-h-11 items-center rounded-xl bg-accent px-4 text-sm font-bold text-black">
              요금제 보기
            </Link>
          )}
        </section>
      ) : (
        <section className="space-y-4 rounded-2xl bg-bg-card p-4 ring-1 ring-line/10 sm:p-5">
          <div>
            <label htmlFor="tts-text" className="text-sm font-bold text-ink">1. 안내 문구</label>
            <textarea
              id="tts-text"
              value={text}
              onChange={(e) => setText(e.target.value.slice(0, maxChars))}
              rows={3}
              maxLength={maxChars}
              placeholder={EXAMPLES[0]}
              className="mt-2 w-full resize-y rounded-xl bg-bg-deep/40 p-3 text-base text-ink ring-1 ring-line/15 placeholder:text-ink-mute/60 focus:outline-none focus:ring-accent/50"
            />
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {EXAMPLES.map((ex) => (
                  <button
                    key={ex}
                    type="button"
                    onClick={() => setText(ex)}
                    className="rounded-full bg-bg-hover px-2.5 py-1 text-[11px] text-ink-dim hover:text-ink"
                  >
                    {ex.slice(0, 14)}…
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-ink-mute">{text.length}/{maxChars}</span>
            </div>
          </div>

          <div>
            <p className="text-sm font-bold text-ink">2. 읽는 속도</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {SPEEDS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  onClick={() => setSpeed(s.value)}
                  aria-pressed={speed === s.value}
                  className={`min-h-11 rounded-xl px-4 text-sm font-semibold ring-1 transition ${
                    speed === s.value ? 'bg-accent/15 text-accent ring-accent/40' : 'bg-bg-hover text-ink-dim ring-line/10'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleGenerate()}
              disabled={generating || !text.trim()}
              className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-bold text-black disabled:opacity-50"
            >
              {generating ? <Loader2 size={16} className="animate-spin" /> : <Wand2 size={16} />}
              {generating ? '음성 만드는 중… (처음엔 1분 정도 걸릴 수 있어요)' : voice ? '음성 다시 만들기' : '3. 음성 만들기'}
            </button>
            {voice && (
              <div className="space-y-2 rounded-xl bg-bg-deep/40 p-3 ring-1 ring-line/10">
                {voiceIsStale && (
                  <p className="text-xs font-semibold text-amber-300">문구나 속도가 바뀌었어요. 음성을 다시 만들어 주세요.</p>
                )}
                <audio controls src={voice.file_url} className="w-full" preload="auto" />
                <p className="text-xs text-ink-mute">
                  <Sparkles size={12} className="mr-1 inline text-accent" />
                  이렇게 읽어요: <span className="text-ink">{voice.spoken_text}</span>
                </p>
              </div>
            )}
          </div>

          <ScheduleFields
            heading="4. 언제 틀까요?"
            value={form}
            onChange={setForm}
            titlePlaceholder={text.trim().slice(0, 40) || '예) 점심 삼겹살 할인'}
          />

          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!canSave}
            className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-ink px-4 text-sm font-bold text-bg disabled:opacity-40"
          >
            {saving ? <Loader2 size={16} className="animate-spin" /> : <CalendarClock size={16} />}
            저장하고 예약하기
          </button>
          {!voice && <p className="text-center text-[11px] text-ink-mute">음성을 만들어 들어본 뒤 저장할 수 있어요.</p>}
        </section>
      )}

      <section className="space-y-3">
        <div className="flex items-baseline justify-between">
          <h2 className="text-lg font-bold">우리 매장 안내방송</h2>
          {list && <span className="text-xs text-ink-mute">{activeCount}/{list.limits.max_active}개</span>}
        </div>
        <p className="text-xs leading-relaxed text-ink-mute">
          매장 음악을 켜 둔 기기(또는 <Link to="/business/announcer" className="underline">안내방송 전용 창</Link>)에서
          정한 시각에 지금 곡이 끝나면 나와요.
        </p>

        {list === null && !loadError ? (
          <p className="text-sm text-ink-mute">불러오는 중…</p>
        ) : list && list.data.length === 0 ? (
          <p className="rounded-2xl bg-bg-card p-4 text-sm text-ink-mute ring-1 ring-line/10">아직 만든 안내방송이 없어요.</p>
        ) : (
          <ul className="space-y-2">
            {list?.data.map((a) => (
              <li key={a.schedule_id} className="space-y-2 rounded-2xl bg-bg-card p-4 ring-1 ring-line/10">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-sm font-bold text-ink">
                      <span className="truncate">{a.title}</span>
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                        a.status === 'active' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-bg-hover text-ink-mute'
                      }`}>
                        {a.status === 'active' ? '켜짐' : '꺼짐'}
                      </span>
                    </p>
                    {a.text && <p className="mt-1 text-xs leading-relaxed text-ink-dim">{a.text}</p>}
                    <p className="mt-1 text-[11px] text-ink-mute">
                      {describeRule(a.recurrence_rule)} · 하루 최대 {a.max_plays_per_day}번 · 오늘 {a.plays_today}번 나감
                      {a.status === 'active' && a.next_run_at && <> · 다음 {hhmmKst(a.next_run_at)}</>}
                      {(a.starts_at || a.ends_at) && <> · 기간 {toKstDate(a.starts_at) || '지금'} ~ {toKstDate(a.ends_at) || '계속'}</>}
                    </p>
                  </div>
                </div>
                <audio controls src={a.file_url} className="h-9 w-full" preload="none" />
                <div className="flex flex-wrap gap-1.5">
                  <ActionButton onClick={() => void handleToggle(a)} disabled={busyId === a.schedule_id}>
                    {a.status === 'active' ? <><Pause size={14} /> 끄기</> : <><Play size={14} /> 켜기</>}
                  </ActionButton>
                  <ActionButton onClick={() => (editing?.schedule_id === a.schedule_id ? setEditing(null) : startEdit(a))}>
                    <Pencil size={14} /> 시간 바꾸기
                  </ActionButton>
                  <ActionButton onClick={() => void handleDelete(a)} disabled={busyId === a.schedule_id} danger>
                    <Trash2 size={14} /> 지우기
                  </ActionButton>
                </div>

                {editing?.schedule_id === a.schedule_id && (
                  <div className="space-y-3 border-t border-line/10 pt-3">
                    <ScheduleFields heading="재생 시간 바꾸기" value={editForm} onChange={setEditForm} titlePlaceholder={a.title} />
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => void handleUpdate()}
                        disabled={busyId === a.schedule_id || !editForm.rule}
                        className="min-h-11 flex-1 rounded-xl bg-accent text-sm font-bold text-black disabled:opacity-50"
                      >
                        저장
                      </button>
                      <button type="button" onClick={() => setEditing(null)} className="min-h-11 rounded-xl bg-bg-hover px-4 text-sm text-ink-dim">
                        취소
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ActionButton({ children, onClick, disabled, danger }: {
  children: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex min-h-11 items-center gap-1 rounded-xl px-3 text-xs font-semibold ring-1 transition disabled:opacity-50 ${
        danger ? 'bg-rose-500/10 text-rose-300 ring-rose-400/25' : 'bg-bg-hover text-ink-dim ring-line/10 hover:text-ink'
      }`}
    >
      {children}
    </button>
  );
}

function ScheduleFields({ heading, value, onChange, titlePlaceholder }: {
  heading: string;
  value: FormState;
  onChange: (next: FormState) => void;
  titlePlaceholder: string;
}) {
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="space-y-3">
      <p className="text-sm font-bold text-ink">{heading}</p>
      <RecurrenceRuleBuilder value={value.rule} onChange={(r) => set('rule', r)} />
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-xs text-ink-dim">
          하루 최대 횟수
          <select
            value={value.maxPlays}
            onChange={(e) => set('maxPlays', Number(e.target.value))}
            className="mt-1 block min-h-11 w-full rounded-xl bg-bg-deep/40 px-3 text-sm text-ink ring-1 ring-line/15"
          >
            {MAX_PLAYS_OPTIONS.map((n) => <option key={n} value={n}>{n}번</option>)}
          </select>
        </label>
        <label className="block text-xs text-ink-dim">
          이름 (목록에 보일 이름, 선택)
          <input
            value={value.title}
            onChange={(e) => set('title', e.target.value.slice(0, 40))}
            placeholder={titlePlaceholder}
            className="mt-1 block min-h-11 w-full rounded-xl bg-bg-deep/40 px-3 text-sm text-ink ring-1 ring-line/15"
          />
        </label>
        <label className="block text-xs text-ink-dim">
          시작일 (선택)
          <input
            type="date"
            value={value.startDate}
            onChange={(e) => set('startDate', e.target.value)}
            className="mt-1 block min-h-11 w-full rounded-xl bg-bg-deep/40 px-3 text-sm text-ink ring-1 ring-line/15"
          />
        </label>
        <label className="block text-xs text-ink-dim">
          종료일 (선택 — 행사 끝나는 날)
          <input
            type="date"
            value={value.endDate}
            min={value.startDate || undefined}
            onChange={(e) => set('endDate', e.target.value)}
            className="mt-1 block min-h-11 w-full rounded-xl bg-bg-deep/40 px-3 text-sm text-ink ring-1 ring-line/15"
          />
        </label>
      </div>
    </div>
  );
}
