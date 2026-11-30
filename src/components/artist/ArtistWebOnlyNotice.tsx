import { Mic2 } from 'lucide-react';
import { ARTIST_WEB_ONLY_TITLE, ARTIST_WEB_ONLY_BODY } from '@/lib/artistAppGate';

/** 앱에서 아티스트 화면에 들어오면 보여 주는 안내. 링크·결제 유도 없음(artistAppGate.ts). */
export default function ArtistWebOnlyNotice() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-6 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-full bg-accent/15 text-accent">
        <Mic2 size={22} />
      </span>
      <p className="text-base font-bold">{ARTIST_WEB_ONLY_TITLE}</p>
      <p className="max-w-sm text-sm text-ink-mute">{ARTIST_WEB_ONLY_BODY}</p>
    </div>
  );
}
