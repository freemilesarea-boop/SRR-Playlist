import { useEffect } from 'react';
import { ExternalLink } from 'lucide-react';
import { openExternalUrl } from '@/lib/externalNav';

/**
 * 앱 번들용 약관·개인정보 화면 — 본문은 웹(www.deudda.com)에서 연다.
 *
 * 2026-12-16 App Store 2.5.19: 약관 본문에 웹 정기결제 조항(결제 대행사·요금)이 있어
 * 앱 바이너리에 "설명에 없는 결제 기능" 근거로 잡힌다. 앱에는 본문을 넣지 않고
 * 같은 문서를 시스템 브라우저로 연다. 웹 빌드는 기존 TermsPage/PrivacyPage 를 그대로 쓴다.
 */
export default function AppWebLegalPage({ title, path }: { title: string; path: '/terms' | '/privacy' }) {
  const url = `https://www.deudda.com${path}`;

  useEffect(() => {
    void openExternalUrl(url);
  }, [url]);

  return (
    <div className="mx-auto max-w-md px-6 py-16 text-center">
      <h1 className="text-xl font-extrabold">{title}</h1>
      <p className="mt-3 text-sm text-ink-mute">브라우저에서 {title} 전문을 열었어요.</p>
      <button
        type="button"
        onClick={() => void openExternalUrl(url)}
        className="btn-primary mt-6 inline-flex items-center gap-1.5 px-5 py-2.5 text-sm"
      >
        <ExternalLink size={14} /> 다시 열기
      </button>
    </div>
  );
}
