"""검수 대기곡 반려 위험도 채점 — GitHub Actions(.github/workflows/review-assist.yml)가 몇 시간마다 실행.

  환경변수: SUPABASE_URL, SUPABASE_ANON_KEY(공개 키), REVIEW_ASSIST_TOKEN(Vault 'review_assist_token').
  service_role 키는 쓰지 않는다 — 전용 토큰으로는 대기곡 목록·채점 저장 두 함수만 부를 수 있다(0584).
  python score.py --max-minutes 50          # 대기곡 채점 → track_review_assist 저장
  python score.py --local a.mp3 b.mp3       # DB 없이 로컬 파일 채점(점검용)

결과는 참고용이다. 자동으로 통과·거절하지 않는다 — 검수 화면에 위험도·의심 구간만 보여 준다.
"""
import argparse, json, os, sys, tempfile, time, urllib.request
import numpy as np
import joblib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import features as fx

MODEL_DIR = os.path.join(HERE, 'model')
META = json.load(open(os.path.join(MODEL_DIR, 'meta.json')))
assert META['spec_keys'] == fx.SPEC_KEYS, 'spectral key order mismatch'
SEG = np.load(os.path.join(MODEL_DIR, 'seg_scorer.npz'))
MODELS = joblib.load(os.path.join(MODEL_DIR, 'models.joblib'))
VERSION = META['version']


def seg_scores(E):
    X = (fx.normalize(E) - SEG['mean']) / SEG['scale']
    return X @ SEG['coef'] + float(SEG['intercept'][0])


def score_file(path, clap, prior_ok=0, prior_n=0):
    F = fx.spec_segments(path)
    E = clap.segments(path)
    n = min(len(F), len(E))
    if len(E) < fx.MIN_SEGS or len(F) < fx.MIN_SEGS:
        return {'error': f'too_short ({n} segments)'}
    s = seg_scores(E)
    mil = fx.mil_agg(s)
    x = np.r_[fx.spec_track(F), fx.artist_feats(prior_ok, prior_n), mil][None, :]
    raw = float(MODELS['risk'].predict_proba(x)[0, 1])
    cal = META['calibration']
    pass_prob = float(np.interp(raw, cal['x'], cal['y']))
    lv = META['levels']
    level = 'high' if pass_prob <= lv['high_max_pass'] else 'low' if pass_prob >= lv['low_min_pass'] else 'mid'
    # 먼저 들어 볼 구간: 위험도가 '낮음'이 아니면 구간 점수가 가장 낮은 2곳(시간순).
    # 통과곡 구간 하위 10%(seg_threshold)보다도 낮으면 강하게 표시한다.
    low = [] if level == 'low' else list(np.argsort(s)[:2])
    suspects = [{'at': int(i * fx.SEG_SEC), 'strong': bool(s[i] < META['seg_threshold'])} for i in sorted(low)]
    # 증상: 거절곡 안에서 잘 가려지는 증상(AUC ≥ 0.65)만, 평소보다 뚜렷할 때
    xs = np.r_[fx.spec_track(F), mil][None, :]
    symptoms = []
    if level != 'low':
        for nm, info in META['symptoms'].items():
            if info['auc'] < 0.65:
                continue
            p = float(MODELS['symptoms'][nm].predict_proba(xs)[0, 1])
            if p >= max(0.5, info['prevalence'] * 1.4):
                symptoms.append(nm)
    return {
        'pass_prob': round(pass_prob, 3), 'level': level, 'suspects': suspects, 'symptoms': symptoms,
        'seg_scores': [round(float(v), 2) for v in s],
    }


class Db:
    def __init__(self):
        self.url = os.environ['SUPABASE_URL'].rstrip('/')
        self.key = os.environ['SUPABASE_ANON_KEY']
        self.token = os.environ['REVIEW_ASSIST_TOKEN']

    def rpc(self, fn, body):
        body = {'p_token': self.token, **body}
        req = urllib.request.Request(f'{self.url}/rest/v1/rpc/{fn}', data=json.dumps(body).encode(), method='POST',
                                     headers={'apikey': self.key, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read() or 'null')


def download(url, dst):
    with urllib.request.urlopen(url, timeout=120) as r, open(dst, 'wb') as f:
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)


def run(max_minutes, batch):
    t0 = time.time()
    db = Db()
    clap = fx.Clap(threads=os.cpu_count() or 4)
    done = failed = 0
    while time.time() - t0 < max_minutes * 60:
        jobs = db.rpc('review_assist_next_batch', {'p_limit': batch, 'p_version': VERSION}) or []
        if not jobs:
            break
        out = []
        for j in jobs:
            if time.time() - t0 >= max_minutes * 60:
                break
            with tempfile.TemporaryDirectory() as td:
                p = os.path.join(td, 'a.mp3')
                try:
                    download(j['audio_url'], p)
                    r = score_file(p, clap, j.get('prior_ok') or 0, j.get('prior_n') or 0)
                except Exception as e:  # noqa: BLE001 — 한 곡 실패가 전체를 멈추지 않게
                    r = {'error': f'{type(e).__name__}: {e}'[:300]}
            r.update(track_id=j['id'], version=VERSION)
            out.append(r)
            failed += 'error' in r
            done += 1
            print(f"{done:4d} {j['id'][:8]} {r.get('level', 'ERR'):4s} pass={r.get('pass_prob', '-')} "
                  f"suspects={r.get('suspects', '')} {r.get('symptoms', '') or r.get('error', '')}", flush=True)
        if out:
            db.rpc('review_assist_save', {'p_rows': out})
    print(f'scored {done} (errors {failed}) in {(time.time() - t0) / 60:.1f} min')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--max-minutes', type=float, default=50)
    ap.add_argument('--batch', type=int, default=8)
    ap.add_argument('--local', nargs='*')
    ap.add_argument('--prior', type=float, nargs=2, default=(0, 0), help='prior_ok prior_n for --local')
    a = ap.parse_args()
    if a.local:
        clap = fx.Clap()
        for p in a.local:
            print(os.path.basename(p), json.dumps(score_file(p, clap, *a.prior), ensure_ascii=False))
    else:
        run(a.max_minutes, a.batch)
