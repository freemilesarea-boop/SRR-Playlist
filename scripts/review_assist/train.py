"""검수 보조 모델 학습 (오프라인, 한 번만 돌린다 — 결과물은 model/ 에 커밋).

입력: 파일럿에서 만든 구간 임베딩/특징 npz + 표본 CSV
  python train.py <sample.csv> <clapseg.npz> <featseg.npz> <out_dir>

모델 (2026-12 파일럿, 최근 업로드 3,124곡, 아티스트 묶음 5-fold AUC 0.796)
  1) 구간 채점기: 10초 구간 CLAP 임베딩 → 로지스틱 회귀(곡 라벨을 구간에 물려 학습, 1/n 가중)
  2) 곡 위험도: [곡 스펙트럼 특징 138 + 아티스트 과거 통과율 2 + 구간 점수 요약 6] → 그래디언트 부스팅
  3) 증상: 거절곡 안에서 증상별(후반 열화·잡음·금속음·저음 과다·보컬 깨짐·왜곡) 분류기
  4) 보정: 교차검증 예측으로 '실제 통과율'(운영 통과율 20.5% 기준) 대응표
"""
import csv, json, os, sys
import numpy as np
import joblib
from sklearn.model_selection import StratifiedGroupKFold
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.isotonic import IsotonicRegression
from sklearn.metrics import roc_auc_score

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import features as fx

VERSION = 'ra-v1'
BASE_PASS = 0.205
SYMPTOMS = [('L', 'late_degradation'), ('N', 'noise'), ('M', 'metallic'), ('B', 'boomy_bass'), ('V', 'vocal_crack'), ('D', 'distortion')]

csv_path, clap_path, feat_path, out = sys.argv[1:5]
rows = {os.path.basename(r['path']): r for r in csv.DictReader(open(csv_path))}
c = np.load(clap_path, allow_pickle=True); E, N = c['E'], c['N']; paths = [os.path.basename(p) for p in c['paths']]
fz = np.load(feat_path, allow_pickle=True); F = fz['F']
assert list(fz['keys']) == fx.SPEC_KEYS, 'spectral key order mismatch'
assert paths == [os.path.basename(p) for p in fz['paths']]
meta = [rows[p] for p in paths]
y = np.array([int(m['ok']) for m in meta]); recent = np.array([int(m['recent']) for m in meta])
owner = np.unique([m['owner'] for m in meta], return_inverse=True)[1]
codes = np.array([m['codes'] for m in meta])
art = np.array([fx.artist_feats(float(m['prior_ok']), float(m['prior_n'])) for m in meta])
nF = np.array([int((~np.isnan(F[i, :, 0])).sum()) for i in range(len(F))])
keep = (N >= fx.MIN_SEGS) & (nF >= fx.MIN_SEGS)
En = fx.normalize(E)
seg_n = np.minimum(N, nF)
S = np.array([fx.spec_track(F[i, :seg_n[i]]) if keep[i] else np.full(6 * len(fx.SPEC_KEYS), np.nan) for i in range(len(F))])


def fit_seg(idx):
    Xs = np.concatenate([En[i, :N[i]] for i in idx]); ys = np.concatenate([[y[i]] * N[i] for i in idx])
    ws = np.concatenate([[1 / N[i]] * N[i] for i in idx])
    sc = StandardScaler().fit(Xs)
    lr = LogisticRegression(C=0.01, max_iter=3000).fit(sc.transform(Xs), ys, sample_weight=ws)
    return sc, lr


def seg_scores(sc, lr, i):
    return lr.decision_function(sc.transform(En[i, :N[i]]))


def hgb():
    return HistGradientBoostingClassifier(max_iter=300, learning_rate=0.05, max_leaf_nodes=15, l2_regularization=1.0)


# ---- risk model: recent uploads only (the era the reviewers judge now)
R = np.where(keep & (recent == 1))[0]
print('train tracks', len(R), 'pass', y[R].sum())
cv = list(StratifiedGroupKFold(5, shuffle=True, random_state=0).split(R, y[R], owner[R]))
mil_oof = np.zeros((len(R), 6))
for tr, te in cv:
    sc, lr = fit_seg(R[tr])
    mil_oof[te] = [fx.mil_agg(seg_scores(sc, lr, i)) for i in R[te]]
X = np.c_[S[R], art[R], mil_oof]
p_oof = np.zeros(len(R))
for tr, te in cv:
    p_oof[te] = hgb().fit(X[tr], y[R][tr]).predict_proba(X[te])[:, 1]
auc = roc_auc_score(y[R], p_oof)
print('risk OOF AUC %.3f' % auc)
risk_model = hgb().fit(X, y[R])
sc, lr = fit_seg(R)

# calibration: OOF score → real pass rate at the production base rate
w = np.where(y[R] == 1, BASE_PASS / y[R].mean(), (1 - BASE_PASS) / (1 - y[R].mean()))
iso = IsotonicRegression(out_of_bounds='clip', y_min=0, y_max=1).fit(p_oof, y[R], sample_weight=w)
grid = np.linspace(0, 1, 101); cal = iso.predict(grid)
pc = iso.predict(p_oof)


def share(mask):
    return float((w * mask).sum() / w.sum())


def pass_rate(mask):
    return float((w * mask * (y[R] == 1)).sum() / max(1e-9, (w * mask).sum()))


# levels: 반려 유력 (실제 통과 ≤ 10% 구간), 통과 가능 (실제 통과 ≥ 45%), 나머지 확인 필요
HIGH_MAX_PASS, LOW_MIN_PASS = 0.10, 0.45
for nm, m in [('high', pc <= HIGH_MAX_PASS), ('mid', (pc > HIGH_MAX_PASS) & (pc < LOW_MIN_PASS)), ('low', pc >= LOW_MIN_PASS)]:
    print(f'  level {nm}: share {share(m):.1%}  real pass {pass_rate(m):.1%}  '
          f'good tracks in it {float((w * m * (y[R] == 1)).sum() / (w * (y[R] == 1)).sum()):.1%}')

# suspicious segment threshold: 10th percentile of segment scores within released tracks (in-sample is fine for display)
rel_seg = np.concatenate([seg_scores(sc, lr, i) for i in R if y[i] == 1])
seg_thr = float(np.percentile(rel_seg, 10))

# ---- symptom heads: among rejects, which symptoms (multi-label)
J = np.where(keep & (y == 0))[0]
milJ = np.array([fx.mil_agg(seg_scores(sc, lr, i)) for i in J])  # in-sample seg scorer; used only for ranking symptoms
XJ = np.c_[S[J], milJ]
gJ = owner[J]
sym_models, sym_auc = {}, {}
for ch, nm in SYMPTOMS:
    t = np.array([ch in c_ for c_ in codes[J]]).astype(int)
    po = np.zeros(len(J))
    for tr, te in StratifiedGroupKFold(5, shuffle=True, random_state=0).split(XJ, t, gJ):
        po[te] = hgb().fit(XJ[tr], t[tr]).predict_proba(XJ[te])[:, 1]
    sym_auc[nm] = round(float(roc_auc_score(t, po)), 3)
    sym_models[nm] = (hgb().fit(XJ, t), float(t.mean()))
    print(f'  symptom {nm:17s} prevalence {t.mean():.2f}  within-reject AUC {sym_auc[nm]:.3f}')

os.makedirs(out, exist_ok=True)
np.savez(f'{out}/seg_scorer.npz', mean=sc.mean_, scale=sc.scale_, coef=lr.coef_[0], intercept=lr.intercept_)
joblib.dump({'risk': risk_model, 'symptoms': {k: v[0] for k, v in sym_models.items()}}, f'{out}/models.joblib', compress=3)
json.dump({
    'version': VERSION, 'trained_tracks': int(len(R)), 'oof_auc': round(float(auc), 3), 'base_pass': BASE_PASS,
    'calibration': {'x': grid.round(4).tolist(), 'y': cal.round(4).tolist()},
    'levels': {'high_max_pass': HIGH_MAX_PASS, 'low_min_pass': LOW_MIN_PASS},
    'seg_threshold': round(seg_thr, 4),
    'symptoms': {nm: {'prevalence': round(sym_models[nm][1], 3), 'auc': sym_auc[nm]} for _, nm in SYMPTOMS},
    'spec_keys': fx.SPEC_KEYS,
}, open(f'{out}/meta.json', 'w'), ensure_ascii=False, indent=1)
print('saved', out)
