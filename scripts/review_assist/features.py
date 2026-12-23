"""검수 보조(반려 위험도) 특징 추출 — 학습과 GitHub 자동 분석이 같은 코드를 쓴다.

곡 전체를 10초 구간으로 잘라(최대 40구간)
  · 구간별 스펙트럼 특징 23개 (win_feats)
  · 구간별 CLAP 오디오 임베딩 512차원 (laion/clap-htsat-unfused)
을 뽑는다. 곡 단위 특징(spec_track)은 구간 특징의 평균·후반-초반·최대·최소·표준편차·기울기.
"""
import subprocess
import numpy as np

SR_SPEC = 44100
SR_CLAP = 48000
SEG_SEC = 10
MAX_SEGS = 40
MIN_SEGS = 6
NFFT = 4096
HOP = 2048
CLAP_MODEL = 'laion/clap-htsat-unfused'


def decode(path, sr, channels):
    p = subprocess.run(['ffmpeg', '-v', 'quiet', '-i', path, '-ac', str(channels), '-ar', str(sr), '-f', 'f32le', '-'],
                       capture_output=True, timeout=300)
    a = np.frombuffer(p.stdout, dtype=np.float32)
    return a.reshape(-1, channels) if channels > 1 else a


def _band(freqs, lo, hi):
    return (freqs >= lo) & (freqs < hi)


def win_feats(x):
    """x: (samples, 2) float32 at SR_SPEC. 23 spectral/temporal stats."""
    SR = SR_SPEC
    mono = x.mean(1)
    side = (x[:, 0] - x[:, 1]) / 2
    n = (len(mono) - NFFT) // HOP + 1
    idx = np.arange(NFFT)[None, :] + HOP * np.arange(n)[:, None]
    w = np.hanning(NFFT).astype(np.float32)
    S = np.abs(np.fft.rfft(mono[idx] * w, axis=1)) ** 2 + 1e-12
    Ss = np.abs(np.fft.rfft(side[idx] * w, axis=1)) ** 2 + 1e-12
    f = np.fft.rfftfreq(NFFT, 1 / SR)
    tot = S.sum(1)
    cen = (S * f).sum(1) / tot
    cum = np.cumsum(S, 1) / tot[:, None]
    roll85 = f[(cum < 0.85).sum(1).clip(max=len(f) - 1)]
    roll99 = f[(cum < 0.99).sum(1).clip(max=len(f) - 1)]

    def ratio(lo, hi):
        return S[:, _band(f, lo, hi)].sum(1) / tot

    hb = _band(f, 4000, 16000)
    flat_hi = np.exp(np.log(S[:, hb]).mean(1)) / S[:, hb].mean(1)
    mb = _band(f, 1000, 4000)
    flat_mid = np.exp(np.log(S[:, mb]).mean(1)) / S[:, mb].mean(1)
    L = np.log(S)
    flux = np.abs(np.diff(L, axis=0)).mean(1) if n > 1 else np.zeros(1)
    flux_hi = np.abs(np.diff(L[:, hb], axis=0)).mean(1) if n > 1 else np.zeros(1)
    spik = np.log(S[:, hb].max(1) / np.median(S[:, hb], 1))
    rms = np.sqrt((mono ** 2).mean()) + 1e-9
    peak = np.abs(x).max()
    clip = (np.abs(x) > 0.999).mean()
    side_ratio = Ss.sum() / S.sum()
    return dict(
        rms_db=20 * np.log10(rms), crest_db=20 * np.log10(peak / rms + 1e-9), clip=clip,
        cen=cen.mean(), cen_std=cen.std(), roll85=roll85.mean(), roll99=roll99.mean(), roll99_min=roll99.min(),
        r_sub=ratio(20, 80).mean(), r_bass=ratio(80, 250).mean(), r_mid=ratio(250, 2000).mean(),
        r_pres=ratio(2000, 6000).mean(), r_hi=ratio(6000, 12000).mean(), r_air=ratio(12000, 16000).mean(),
        r_ultra=ratio(16000, 22050).mean(), flat_hi=flat_hi.mean(), flat_mid=flat_mid.mean(), flux=flux.mean(),
        flux_hi=flux_hi.mean(), flux_hi_std=flux_hi.std(), spik=spik.mean(), spik_max=spik.max(), side=side_ratio,
    )


SPEC_KEYS = sorted(win_feats(np.random.RandomState(0).randn(SR_SPEC * SEG_SEC, 2).astype(np.float32) * 0.1))


def spec_segments(path):
    """(n_segs, 23) — consecutive 10 s segments, max 40."""
    x = decode(path, SR_SPEC, 2)
    L = SEG_SEC * SR_SPEC
    segs = [win_feats(x[s:s + L]) for s in range(0, len(x) - L + 1, L)][:MAX_SEGS]
    return np.array([[d[k] for k in SPEC_KEYS] for d in segs], np.float32)


class Clap:
    def __init__(self, threads=4):
        import torch
        from transformers import ClapModel, ClapProcessor
        torch.set_num_threads(threads)
        self.torch = torch
        self.m = ClapModel.from_pretrained(CLAP_MODEL).eval()
        self.proc = ClapProcessor.from_pretrained(CLAP_MODEL)

    def segments(self, path):
        """(n_segs, 512) raw CLAP embeddings, consecutive 10 s segments, max 40."""
        a = decode(path, SR_CLAP, 1)
        L = SEG_SEC * SR_CLAP
        clips = [a[s:s + L] for s in range(0, len(a) - L + 1, L)][:MAX_SEGS]
        out = []
        with self.torch.no_grad():
            for b in range(0, len(clips), 16):
                e = self.m.get_audio_features(**self.proc(audio=clips[b:b + 16], sampling_rate=SR_CLAP, return_tensors='pt'))
                out.append(getattr(e, 'pooler_output', e).numpy())
        return np.concatenate(out).astype(np.float32) if out else np.zeros((0, 512), np.float32)


def normalize(E):
    return E / (np.linalg.norm(E, axis=-1, keepdims=True) + 1e-9)


def _thirds(n):
    a = max(1, n // 3)
    return slice(0, a), slice(n - a, n)


def spec_track(F):
    """F: (n, 23) segment features → 138 track features."""
    n = len(F)
    s0, s2 = _thirds(n)
    t = np.arange(n) / max(1, n - 1)
    slope = np.array([np.polyfit(t, F[:, k], 1)[0] for k in range(F.shape[1])])
    return np.r_[F.mean(0), F[s2].mean(0) - F[s0].mean(0), F.max(0), F.min(0), F.std(0), slope]


def mil_agg(s):
    """Per-segment scores (higher = more 'pass'-like) → 6 track features."""
    n = len(s)
    a = max(1, n // 3)
    return np.array([s.min(), np.sort(s)[:3].mean(), s.mean(), s[-a:].mean(), s[:a].mean(), s[-a:].mean() - s[:a].mean()])


def artist_feats(prior_ok, prior_n):
    return np.array([(prior_ok + 1) / (prior_n + 2), np.log1p(prior_n)])
