#!/usr/bin/env node
/**
 * cap-strip-native-assets.mjs — 앱 번들에 넣을 필요 없는 큰 웹 자산을 빼낸다.
 *
 * Capacitor 는 `cap copy` / `cap sync` 때 dist/ 를 통째로 앱에 복사한 뒤,
 * package.json 의 `capacitor:copy:after` 스크립트로 이 파일을 실행한다.
 *
 * 빼는 것:
 *   - ffmpeg/ (약 31MB) — 관리자·아티스트 업로드의 음원 변환에만 쓰인다. 앱에서는
 *     필요할 때 운영 사이트에서 받는다(src/lib/audioTranscode.ts 의 ffmpegBase).
 *   - robots.txt — 검색엔진용. 앱에는 필요 없다.
 *
 * 웹 배포(dist/)는 건드리지 않는다 — 앱 쪽 복사본만 지운다.
 *
 * 그 다음 앱 복사본을 check-app-bundle.mjs 로 검사한다. 웹용 빌드를 실수로 복사했으면 실패한다.
 */
import { rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const WEB_DIRS = {
  android: 'android/app/src/main/assets/public',
  ios: 'ios/App/App/public',
};

// robots.txt — 검색엔진용(웹 전용). 결제 경로 이름이 들어 있어 앱 번들 검사(check-app-bundle)에 걸린다.
export const STRIP = ['ffmpeg', 'robots.txt'];

// Capacitor 가 대상 플랫폼을 알려 준다. 없으면(직접 실행) 둘 다.
const platform = process.env.CAPACITOR_PLATFORM_NAME;
const targets = platform && WEB_DIRS[platform] ? [platform] : Object.keys(WEB_DIRS);

for (const p of targets) {
  for (const rel of STRIP) {
    const target = resolve(root, WEB_DIRS[p], rel);
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    console.log(`[cap-strip] ${p}: ${rel} 제외`);
  }
}

// 앱 복사본 검사 — 웹 빌드(build:no-lint)를 그대로 cap sync 하면 결제·정산 코드가 앱에 들어간다
// (App Store 2.5.19 반려). 반드시 `npm run build:app` 으로 만든 번들이어야 한다.
let failed = false;
for (const p of targets) {
  const dir = resolve(root, WEB_DIRS[p]);
  if (!existsSync(dir)) continue;
  const r = spawnSync(process.execPath, [resolve(root, 'scripts/check-app-bundle.mjs'), dir], { stdio: 'inherit' });
  if (r.status !== 0) {
    failed = true;
    console.error(`[cap-strip] ${p}: 앱 번들 검사 실패 — 'npm run build:app' 로 다시 빌드한 뒤 cap sync 하세요.`);
  }
}
if (failed) process.exit(1);
