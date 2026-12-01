"""스르륵 안내방송 음성 생성 서버 (MeloTTS 한국어).

사업자가 입력한 안내 문구 → 숫자를 한글로 풀고(korean_numbers) → MeloTTS 로 음성 → mp3.
Supabase Edge Function(store-tts-generate) 만 호출한다. 공유 비밀값(TTS_SHARED_SECRET)이 없으면
요청을 받지 않는다.

  GET  /health                → {"ok": true, "model_loaded": bool}
  POST /normalize  {text}     → {"normalized_text"}
  POST /synthesize {text, speed?} → {"normalized_text", "audio_base64"(mp3), "duration_seconds"}
"""
from __future__ import annotations

import base64
import hmac
import os
import subprocess
import tempfile
import threading

import soundfile as sf
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from korean_numbers import normalize

MAX_CHARS = 300
SECRET = os.environ.get('TTS_SHARED_SECRET', '').strip()

app = FastAPI(title='srr-tts', docs_url=None, redoc_url=None)

_model = None
_model_lock = threading.Lock()   # 모델 로드 1회
_synth_lock = threading.Lock()   # CPU 하나로 한 번에 하나씩 — 동시 요청이 서로 느려지지 않게


def _get_model():
    global _model
    with _model_lock:
        if _model is None:
            from melo.api import TTS
            _model = TTS(language='KR', device='cpu')
        return _model


@app.on_event('startup')
def _warm() -> None:
    # 컨테이너가 깨어날 때 모델을 미리 올려 첫 요청을 빠르게.
    threading.Thread(target=_get_model, daemon=True).start()


def _auth(authorization: str | None) -> None:
    if not SECRET:
        raise HTTPException(503, 'TTS_SHARED_SECRET not configured')
    token = (authorization or '').removeprefix('Bearer ').strip()
    if not hmac.compare_digest(token, SECRET):
        raise HTTPException(401, 'unauthorized')


class NormalizeIn(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_CHARS)


class SynthIn(NormalizeIn):
    speed: float = Field(default=1.0, ge=0.7, le=1.4)


@app.get('/health')
def health() -> dict:
    return {'ok': True, 'model_loaded': _model is not None}


@app.post('/normalize')
def normalize_text(body: NormalizeIn, authorization: str | None = Header(default=None)) -> dict:
    _auth(authorization)
    return {'normalized_text': normalize(body.text)}


@app.post('/synthesize')
def synthesize(body: SynthIn, authorization: str | None = Header(default=None)) -> dict:
    _auth(authorization)
    spoken = normalize(body.text)
    if not spoken.strip():
        raise HTTPException(400, 'empty text')
    model = _get_model()
    speaker = model.hps.data.spk2id['KR']
    with _synth_lock:
        audio = model.tts_to_file(spoken, speaker, None, speed=body.speed, quiet=True)
    sr = model.hps.data.sampling_rate
    duration = round(len(audio) / sr, 2)

    with tempfile.TemporaryDirectory() as tmp:
        wav, mp3 = os.path.join(tmp, 'a.wav'), os.path.join(tmp, 'a.mp3')
        sf.write(wav, audio, sr)
        # 앞뒤 0.3초 여유 — 매장 스피커가 첫 음절을 먹지 않게.
        subprocess.run(
            ['ffmpeg', '-loglevel', 'error', '-y', '-i', wav,
             '-af', 'adelay=300:all=1,apad=pad_dur=0.3,loudnorm=I=-16:TP=-1.5:LRA=11',
             '-ar', '44100', '-ac', '1', '-b:a', '128k', mp3],
            check=True,
        )
        data = open(mp3, 'rb').read()

    return {
        'normalized_text': spoken,
        'audio_base64': base64.b64encode(data).decode('ascii'),
        'duration_seconds': round(duration + 0.6, 2),
    }


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host='0.0.0.0', port=int(os.environ.get('PORT', '7860')))
