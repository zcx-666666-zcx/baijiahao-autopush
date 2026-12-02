"""Heuristic copy comparison; callers supply only their user's own history."""

from __future__ import annotations

from itertools import combinations
import hashlib
import re
from typing import Any


MIN_BODY_CHARS = 200
MIN_PARAGRAPH_CHARS = 100
BODY_JACCARD_LIMIT = 0.60
PARAGRAPH_CONTAINMENT_LIMIT = 0.85
MAX_COMPARISONS = 500
MAX_BODY_CHARS = 30000


def _normalize(text: str, facts: dict[str, Any] | None = None) -> str:
    values = [value.strip() for value in (facts or {}).values()
              if isinstance(value, str) and len(value.strip()) >= 4]
    for value in sorted(values, key=len, reverse=True):
        text = text.replace(value, "")
    return re.sub(r"[^\w\u4e00-\u9fff]", "", text).lower()


def _shingles(text: str) -> set[str]:
    return {text[index:index + 5] for index in range(max(0, len(text) - 4))}


def _overlap(left: set[str], right: set[str]) -> tuple[float, float]:
    if not left or not right:
        return 0.0, 0.0
    common = len(left & right)
    return common / len(left | right), common / min(len(left), len(right))


def _digest_tokens(text: str) -> list[str]:
    return sorted(hashlib.sha256(token.encode()).hexdigest()[:16] for token in _shingles(text))


def fingerprint(paragraphs: list[str]) -> dict[str, Any]:
    """Return text digests for optional private retention, never publish them."""
    if not isinstance(paragraphs, list) or not all(isinstance(p, str) for p in paragraphs):
        raise ValueError("正文段落格式不正确")
    if sum(map(len, paragraphs)) > MAX_BODY_CHARS:
        raise ValueError("正文过长")
    normalized = [_normalize(p) for p in paragraphs]
    body = "".join(normalized)
    return {
        "id": hashlib.sha256(body.encode()).hexdigest(),
        "length": len(body), "tokens": _digest_tokens(body),
        "paragraphs": [{"length": len(p), "tokens": _digest_tokens(p)} for p in normalized],
    }


def similarity_warnings(paragraphs: list[str], history: list[dict[str, Any]] | None = None,
                        facts: dict[str, Any] | None = None) -> list[str]:
    """Compare prose using five-character shingles; findings are warnings only.

    History entries contain paragraphs, body, or a fingerprint from this
    module. Callers must filter by owner before supplying history. Results are
    local heuristics, not a prediction of any platform's duplicate detection.
    """
    if not isinstance(paragraphs, list) or not all(isinstance(p, str) for p in paragraphs):
        return ["无法检查相似度：正文段落格式不正确。"]
    if sum(map(len, paragraphs)) > MAX_BODY_CHARS:
        return ["正文过长，未执行相似度检查。"]
    if facts is not None and not isinstance(facts, dict):
        return ["无法检查相似度：已确认事实格式不正确。"]
    if history is not None and not isinstance(history, list):
        return ["无法检查历史相似度。"]
    normalized = [_normalize(p, facts) for p in paragraphs]
    parts = [_shingles(p) for p in normalized]
    warnings: list[str] = []
    for i, j in combinations(range(len(normalized)), 2):
        if (min(len(normalized[i]), len(normalized[j])) >= MIN_PARAGRAPH_CHARS
                and _overlap(parts[i], parts[j])[1] >= PARAGRAPH_CONTAINMENT_LIMIT):
            warnings.append("正文内部有大段重复，请人工检查。")
            break
    body = "".join(normalized)
    if len(body) < MIN_BODY_CHARS:
        return warnings
    body_tokens = _shingles(body)
    rows = history or []
    if len(rows) > MAX_COMPARISONS:
        warnings.append(f"历史稿超过{MAX_COMPARISONS}篇，仅检查了提供列表中的前{MAX_COMPARISONS}篇。")
    raw_fp: dict[str, Any] | None = None
    for row in rows[:MAX_COMPARISONS]:
        if not isinstance(row, dict):
            continue
        stored = row.get("fingerprint")
        if isinstance(stored, dict):
            if raw_fp is None:
                raw_fp = fingerprint(paragraphs)
            prior_tokens = stored.get("tokens")
            prior_length = stored.get("length")
            if (not isinstance(prior_tokens, list) or len(prior_tokens) > MAX_BODY_CHARS
                    or not all(isinstance(token, str) for token in prior_tokens)
                    or not isinstance(prior_length, int) or prior_length < MIN_BODY_CHARS):
                warnings.append("某篇历史指纹格式不正确，未参与相似度比较。")
                continue
            jaccard, containment = _overlap(set(raw_fp["tokens"]), set(prior_tokens))
            raw_length = raw_fp["length"]
            if (jaccard >= BODY_JACCARD_LIMIT
                    or containment >= 0.80 and min(raw_length, prior_length) / max(raw_length, prior_length) >= 0.60):
                warnings.append(f"正文与历史稿高度相似（本地片段重合 {jaccard:.0%}），请人工检查。")
                break
            prior_parts = stored.get("paragraphs")
            if isinstance(prior_parts, list):
                comparable = [set(p["tokens"]) for p in prior_parts
                              if isinstance(p, dict) and isinstance(p.get("length"), int)
                              and p["length"] >= MIN_PARAGRAPH_CHARS and isinstance(p.get("tokens"), list)
                              and len(p["tokens"]) <= MAX_BODY_CHARS
                              and all(isinstance(t, str) for t in p["tokens"])]
                repeated = sum(1 for p in raw_fp["paragraphs"] if p["length"] >= MIN_PARAGRAPH_CHARS
                               and any(_overlap(set(p["tokens"]), old)[1] >= PARAGRAPH_CONTAINMENT_LIMIT
                                       for old in comparable))
                if repeated >= 2:
                    warnings.append("正文至少两段与历史稿大段重复，请人工检查。")
                    break
            continue
        prior = row.get("paragraphs")
        if not isinstance(prior, list):
            prior = [row.get("body", "")]
        if not all(isinstance(p, str) for p in prior) or sum(map(len, prior)) > MAX_BODY_CHARS:
            warnings.append("某篇历史稿格式异常或过长，未参与相似度比较。")
            continue
        prior = [_normalize(p, facts) for p in prior]
        old_body = "".join(prior)
        if len(old_body) < MIN_BODY_CHARS:
            continue
        jaccard, containment = _overlap(body_tokens, _shingles(old_body))
        if (jaccard >= BODY_JACCARD_LIMIT
                or containment >= 0.80 and min(len(body), len(old_body)) / max(len(body), len(old_body)) >= 0.60):
            warnings.append(f"正文与历史稿高度相似（本地片段重合 {jaccard:.0%}），请人工检查。")
            break
        old_parts = [_shingles(p) for p in prior if len(p) >= MIN_PARAGRAPH_CHARS]
        repeated = sum(1 for paragraph, tokens in zip(normalized, parts)
                       if len(paragraph) >= MIN_PARAGRAPH_CHARS
                       and any(_overlap(tokens, old)[1] >= PARAGRAPH_CONTAINMENT_LIMIT for old in old_parts))
        if repeated >= 2:
            warnings.append("正文至少两段与历史稿大段重复，请人工检查。")
            break
    return warnings
