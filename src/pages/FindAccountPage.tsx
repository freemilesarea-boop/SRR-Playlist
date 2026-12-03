import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Mail, Phone, User, CheckCircle2, AlertCircle } from 'lucide-react';
import {
  findAccountByNamePhone, sendPasswordResetEmail, accountRecoveryErrorMessage,
  providerLabel, isSocialProvider, type FoundAccount,
} from '@/lib/accountRecovery';

type Tab = 'id' | 'password';

/**
 * 아이디 찾기 · 비밀번호 찾기 (/auth/find?tab=id|password).
 * 아이디 = 가입 이메일. 이름 + 휴대폰 번호로 찾고, 이메일은 일부 가려서 보여 준다(0575).
 * 비밀번호는 재설정 메일 → /auth/reset 에서 새 비밀번호를 정한다.
 */
export default function FindAccountPage() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'password' ? 'password' : 'id';

  return (
    <div className="flex min-h-dvh flex-col items-center bg-bg px-6 pt-safe pb-safe">
      <div className="w-full max-w-md space-y-6 py-10 animate-fade-in">
        <Link to="/login" className="inline-flex items-center gap-1 text-sm text-ink-mute hover:text-ink">
          <ArrowLeft size={14} /> 로그인으로
        </Link>
        <h1 className="text-2xl font-bold tracking-tight">계정 찾기</h1>

        <div role="tablist" className="grid grid-cols-2 gap-1 rounded-xl bg-bg-card p-1 ring-1 ring-line/10">
          {([['id', '아이디 찾기'], ['password', '비밀번호 찾기']] as const).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              onClick={() => setParams({ tab: key }, { replace: true })}
              className={`rounded-lg py-2 text-sm font-semibold transition ${tab === key ? 'bg-accent text-white' : 'text-ink-mute hover:text-ink'}`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'id' ? <FindId onGoPassword={() => setParams({ tab: 'password' }, { replace: true })} /> : <FindPassword />}
      </div>
    </div>
  );
}

function FindId({ onGoPassword }: { onGoPassword: () => void }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<FoundAccount[] | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    if (name.trim().length < 2 || phone.replace(/\D/g, '').length < 9) {
      setError('가입할 때 입력한 이름과 휴대폰 번호를 입력해 주세요.');
      return;
    }
    setBusy(true);
    try {
      setResult(await findAccountByNamePhone(name, phone));
    } catch (err) {
      setError(accountRecoveryErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-mute">듣다의 아이디는 가입한 이메일이에요. 가입할 때 입력한 이름과 휴대폰 번호로 찾을 수 있어요.</p>
      <form onSubmit={onSubmit} className="space-y-3">
        <div className="relative">
          <User size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-dim" />
          <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="이름" aria-label="이름" className="input pl-10" />
        </div>
        <div className="relative">
          <Phone size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-dim" />
          <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" placeholder="휴대폰 번호 (010-0000-0000)" aria-label="휴대폰 번호" className="input pl-10" />
        </div>
        {error && <p className="flex items-center gap-1.5 text-xs text-red-400"><AlertCircle size={13} /> {error}</p>}
        <button type="submit" disabled={busy} className="btn-primary w-full py-3">{busy ? '찾는 중…' : '아이디 찾기'}</button>
      </form>

      {result && result.length === 0 && (
        <div className="space-y-1 rounded-xl bg-bg-card p-4 text-sm ring-1 ring-line/10">
          <p className="font-semibold">일치하는 계정을 찾지 못했어요.</p>
          <p className="text-ink-mute">휴대폰 번호 없이 가입했거나 Google·카카오·Apple로 가입하셨다면 그 버튼으로 로그인해 보세요. 계속 찾을 수 없으면 고객센터로 문의해 주세요.</p>
          <Link to="/support" className="inline-block pt-1 text-accent">고객센터</Link>
        </div>
      )}

      {result && result.length > 0 && (
        <div className="space-y-2 rounded-xl bg-bg-card p-4 ring-1 ring-line/10">
          <p className="text-sm font-semibold">가입된 계정을 찾았어요.</p>
          <ul className="space-y-2">
            {result.map((a) => (
              <li key={`${a.masked_email}-${a.joined_on}`} className="rounded-lg bg-ink/5 p-3 text-sm">
                <p className="font-mono font-semibold">{a.masked_email}</p>
                <p className="mt-0.5 text-xs text-ink-mute">
                  {providerLabel(a.provider)}로 가입 · {a.joined_on}
                </p>
                {isSocialProvider(a.provider) && (
                  <p className="mt-1 text-xs text-ink-mute">로그인 화면에서 {providerLabel(a.provider)} 버튼으로 로그인하세요.</p>
                )}
              </li>
            ))}
          </ul>
          <div className="flex gap-2 pt-1">
            <Link to="/login" className="btn-primary flex-1 py-2.5 text-center text-sm">로그인하기</Link>
            <button type="button" onClick={onGoPassword} className="btn-ghost flex-1 py-2.5 text-sm">비밀번호 찾기</button>
          </div>
        </div>
      )}
    </div>
  );
}

function FindPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError('가입한 이메일을 정확히 입력해 주세요.');
      return;
    }
    setBusy(true);
    try {
      await sendPasswordResetEmail(email);
      setSent(true);
    } catch (err) {
      setError(accountRecoveryErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div className="flex items-start gap-2 rounded-xl border border-green-500/40 bg-green-500/15 p-4 text-sm">
        <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-green-500" />
        <div className="space-y-1">
          <p className="font-semibold">재설정 메일을 보냈어요.</p>
          <p className="text-ink-mute">가입된 이메일이면 몇 분 안에 메일이 도착해요. 메일의 링크를 눌러 새 비밀번호를 정해 주세요. 메일이 없으면 스팸함도 확인해 주세요.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-mute">가입한 이메일로 비밀번호 재설정 링크를 보내 드려요. Google·카카오·Apple로 가입하셨다면 비밀번호 없이 그 버튼으로 로그인하면 돼요.</p>
      <form onSubmit={onSubmit} className="space-y-3">
        <div className="relative">
          <Mail size={16} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-dim" />
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="가입한 이메일" aria-label="가입한 이메일" className="input pl-10" />
        </div>
        {error && <p className="flex items-center gap-1.5 text-xs text-red-400"><AlertCircle size={13} /> {error}</p>}
        <button type="submit" disabled={busy} className="btn-primary w-full py-3">{busy ? '보내는 중…' : '재설정 메일 받기'}</button>
      </form>
    </div>
  );
}
