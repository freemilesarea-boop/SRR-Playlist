"""안내방송 문구의 숫자를 소리 나는 대로 한글로 바꾼다.

MeloTTS 한국어 모델은 '1근' 을 '일 근' 으로 읽는다. 매장 안내는 '한 근', '두 시',
'만 원' 처럼 읽어야 자연스러우므로 음성으로 바꾸기 전에 숫자를 한글로 풀어 둔다.

  · 단위가 고유어 수사와 어울리면(근·개·명·시·시간 …) 한/두/세 … 로 읽는다 (1~99).
  · 그 밖(원·%·분·층·년 …)은 일/이/삼 … 한자어로 읽는다.
  · 10,000원 → 만 원, 1만5천원 → 만 오천 원, 30% → 삼십 퍼센트, 10:30 → 열 시 삼십 분.
  · 13~23시 앞에 오전/오후가 없으면 '오후 N시' 로 읽는다.
  · 전화번호(010-1234-5678)는 한 자리씩 읽는다.
"""
from __future__ import annotations

import re

_SINO_DIGITS = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구']
_DIGIT_READ = ['공', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구']

# 고유어 수사 — 단위 앞에 붙을 때의 꼴(한/두/세/네/스무).
_NATIVE_ONES = ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉']
_NATIVE_TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔']

# 고유어로 읽는 단위 (긴 것부터 맞춰야 '시간' 이 '시' 로 잘리지 않는다).
_NATIVE_COUNTERS = [
    '시간', '마리', '그릇', '접시', '송이', '봉지', '켤레', '군데', '가지', '포기', '묶음', '상자',
    '조각', '박스', '바퀴', '번째', '근', '개', '명', '병', '잔', '판', '장', '권', '대', '살', '캔',
    '줄', '쪽', '벌', '곳', '번', '통', '팩', '컵', '시',
]
# 한자어로 읽되 소리 내는 이름이 따로 있는 단위.
_UNIT_WORDS = {
    '%': '퍼센트', '％': '퍼센트',
    'kg': '킬로그램', 'KG': '킬로그램', 'Kg': '킬로그램',
    'km': '킬로미터', 'cm': '센티미터', 'mm': '밀리미터', 'ml': '밀리리터', 'mL': '밀리리터',
    'g': '그램', 'm': '미터', 'L': '리터', 'l': '리터',
}
# 한자어로 읽는 한글 단위 — 숫자와 띄어 읽는다.
_SINO_COUNTERS = [
    '인분', '킬로', '프로', '퍼센트', '원', '분', '초', '층', '호', '년', '월', '일', '주년', '주',
    '회', '차', '등', '위', '점', '세', '박', '평', '개월',
]
# '1번 출구' 처럼 번호를 가리키는 '번' 은 한자어로 읽는다 ('두 번 방문' 은 고유어).
_NUMBERED_AFTER_BEON = ('출구', '테이블', '계산대', '창구', '홀', '게이트', '카운터', '좌석')
# 1+1 → 원 플러스 원 (매장 안내에서 굳은 말).
_PLUS_WORDS = {1: '원', 2: '투', 3: '쓰리', 4: '포', 5: '파이브'}
_PLUS_RE = re.compile(r'(?<!\d)([1-5])\s*\+\s*([1-5])(?!\d)')
_BIG_UNITS = {'만': 10_000, '억': 100_000_000, '조': 1_000_000_000_000}
_SMALL_UNITS = {'천': 1000, '백': 100, '십': 10}

_PHONE_RE = re.compile(r'(?<!\d)(0\d{1,2})-(\d{3,4})-(\d{4})(?!\d)')
_CLOCK_RE = re.compile(r'(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])')
_AMPM_RE = re.compile(r'(오전|오후|아침|저녁|밤|새벽|낮)\s*$')

_unit_alt = '|'.join(re.escape(u) for u in sorted(_UNIT_WORDS, key=len, reverse=True))
_counter_alt = '|'.join(
    re.escape(c) for c in sorted(set(_NATIVE_COUNTERS + _SINO_COUNTERS), key=len, reverse=True)
)
# 숫자 덩어리: 10,000 / 1.5 / 1만5천 / 3천 — 뒤에 단위(선택).
_NUM_RE = re.compile(
    r'(?P<num>(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s?[만억조천백](?:\s?\d+\s?[만억조천백]?)*)?)'
    r'(?P<sp>\s?)'
    r'(?:(?P<unit>' + _unit_alt + r')(?![A-Za-z])|(?P<counter>' + _counter_alt + r'))?'
)


def sino(n: int) -> str:
    """정수를 한자어로 읽는다. 10000 → 만, 15000 → 만 오천, 100000000 → 일억."""
    if n == 0:
        return '영'
    if n < 0:
        return '마이너스 ' + sino(-n)
    groups: list[str] = []
    for unit, size in (('조', 10 ** 12), ('억', 10 ** 8), ('만', 10 ** 4), ('', 1)):
        part, n = divmod(n, size)
        if not part:
            continue
        words = _sino_under_10000(part)
        if unit == '만' and part == 1:
            words = ''  # '일만' 이 아니라 '만'
        groups.append(words + unit)
    return ' '.join(g for g in groups if g)


def _sino_under_10000(n: int) -> str:
    out = ''
    for unit, size in (('천', 1000), ('백', 100), ('십', 10)):
        d, n = divmod(n, size)
        if d:
            out += ('' if d == 1 else _SINO_DIGITS[d]) + unit
    if n:
        out += _SINO_DIGITS[n]
    return out


def native(n: int) -> str | None:
    """단위 앞 고유어 수사 (1~99). 범위 밖이면 None."""
    if not 1 <= n <= 99:
        return None
    tens, ones = divmod(n, 10)
    if ones == 0:
        return '스무' if tens == 2 else _NATIVE_TENS[tens]
    return _NATIVE_TENS[tens] + _NATIVE_ONES[ones]


def _hour(n: int, prefix_text: str) -> str:
    """시각 읽기 — 13~23시는 오전/오후가 없을 때 '오후 N시'."""
    if n == 0:
        return '영 시'
    if 13 <= n <= 23 and not _AMPM_RE.search(prefix_text):
        return '오후 ' + (native(n - 12) or sino(n - 12)) + ' 시'
    word = native(n) if n <= 12 else None
    return (word or sino(n)) + ' 시'


def _parse_number(raw: str) -> tuple[int | None, str | None]:
    """'10,000' / '1.5' / '1만5천' → (정수, 소수부). 정수가 아니면 (None, 소수부 포함 문자열)."""
    s = raw.replace(',', '').replace(' ', '')
    if '.' in s and not any(u in s for u in '만억조천백'):
        whole, frac = s.split('.', 1)
        return int(whole), frac
    total = 0
    section = 0  # 만/억/조 아래 묶음
    num = ''
    for ch in s:
        if ch.isdigit():
            num += ch
        elif ch in _SMALL_UNITS:
            section += (int(num) if num else 1) * _SMALL_UNITS[ch]
            num = ''
        elif ch in _BIG_UNITS:
            section += int(num) if num else 0
            total += (section or 1) * _BIG_UNITS[ch]
            section, num = 0, ''
        elif ch == '.':
            return None, None
    section += int(num) if num else 0
    return total + section, None


def _read_number(m: re.Match[str], text: str) -> str:
    raw, unit, counter = m.group('num'), m.group('unit'), m.group('counter')
    value, frac = _parse_number(raw)
    if value is None:
        return m.group(0)
    prefix_text = text[:m.start()]

    if frac is not None:  # 1.5kg → 일 점 오 킬로그램
        spoken = sino(value) + ' 점 ' + ''.join(_DIGIT_READ[int(d)] for d in frac)
        tail = _UNIT_WORDS[unit] if unit else (counter or '')
        return spoken + (' ' + tail if tail else '')

    if counter == '시':
        return _hour(value, prefix_text)
    if counter == '월':  # 6월 → 유월, 10월 → 시월
        return {6: '유월', 10: '시월'}.get(value, sino(value) + '월')
    if counter == '대' and value >= 10 and value % 10 == 0:
        return sino(value) + ' 대'  # 20대 여성 → 이십 대
    if counter == '번' and text[m.end():].lstrip().startswith(_NUMBERED_AFTER_BEON):
        return sino(value) + ' 번'
    if counter in _NATIVE_COUNTERS:
        word = native(value)
        return (word or sino(value)) + ' ' + counter
    if unit:
        return sino(value) + ' ' + _UNIT_WORDS[unit]
    if counter:
        return sino(value) + ' ' + counter
    return sino(value) + m.group('sp')


def normalize(text: str) -> str:
    """안내 문구 → 음성 합성용 문구."""
    s = text.strip()
    s = _PHONE_RE.sub(
        lambda m: ' '.join(''.join(_DIGIT_READ[int(d)] for d in g) for g in m.groups()), s)
    s = _CLOCK_RE.sub(
        lambda m: f'{m.group(1)}시' + (f' {int(m.group(2))}분' if int(m.group(2)) else ''), s)
    s = _PLUS_RE.sub(lambda m: f'{_PLUS_WORDS[int(m.group(1))]} 플러스 {_PLUS_WORDS[int(m.group(2))]}', s)
    s = re.sub(r'\s*[~∼〜]\s*', ' 에서 ', s)

    out: list[str] = []
    pos = 0
    for m in _NUM_RE.finditer(s):
        out.append(s[pos:m.start()])
        out.append(_read_number(m, s))
        pos = m.end()
    out.append(s[pos:])
    s = ''.join(out)
    # '만원에' 처럼 붙여 쓴 금액도 띄어 읽게.
    s = re.sub(r'(?<=[만천백십억조])원', ' 원', s)
    return re.sub(r'[ \t]{2,}', ' ', s).strip()
