// App Store 3.1.1 (2026-11-30) — 앱에서는 아티스트 유료 기능(업로드·유통·정산)에 들어갈 수 없다.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ARTIST_WEB_ONLY_TITLE, ARTIST_WEB_ONLY_BODY } from './artistAppGate';

const read = (p: string) => readFileSync(resolve(__dirname, '..', p), 'utf8');

describe('앱에서 아티스트 진입점 차단', () => {
  it('아티스트 화면 전체(ArtistLayout)가 앱에서는 안내만 보여 준다', () => {
    expect(read('components/artist/ArtistLayout.tsx')).toMatch(/if \(!artistToolsInApp\(\)\) return <ArtistWebOnlyNotice \/>/);
  });
  it.each([
    'components/native/NativeMoreSheet.tsx',
    'pages/ProfilePage.tsx',
    'components/auth/SignupTypeSelector.tsx',
    'pages/LoginPage.tsx',
  ])('%s 가 artistToolsInApp 으로 가린다', (f) => {
    expect(read(f)).toContain('artistToolsInApp()');
  });
  it('안내 문구에 결제·가격·주소 유도가 없다', () => {
    const text = ARTIST_WEB_ONLY_TITLE + ARTIST_WEB_ONLY_BODY;
    expect(text).not.toMatch(/결제|구독|요금|[0-9]\s*원|http|www|\.com/);
  });
});
