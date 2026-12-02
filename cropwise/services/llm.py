"""Where chat completions go: OpenRouter by default, or Google Gemini's free tier.

Both speak the OpenAI chat-completions format. The provider is picked from the key itself, so
switching is one environment change on the host:

- `OPENROUTER_API_KEY` holds an OpenRouter key (`sk-or-...`) -> OpenRouter, models like
  `google/gemini-2.5-flash-lite`.
- `OPENROUTER_API_KEY` (or `GEMINI_API_KEY`) holds a Google AI Studio key (`AIza...` / `AQ....`) -> Gemini's
  OpenAI-compatible endpoint, using `GEMINI_MODEL` (default gemini-3.5-flash-lite).

`LLM_CHAT_URL` overrides the endpoint for anything else that speaks the same format.
"""
from __future__ import annotations

import os

OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"

# Request fields only OpenRouter understands; Gemini rejects unknown fields.
_OPENROUTER_ONLY = ("usage", "provider", "transforms", "models", "route")


def api_key() -> str:
    return os.environ.get("GEMINI_API_KEY") or os.environ.get("OPENROUTER_API_KEY") or ""


def configured() -> bool:
    return bool(api_key())


def is_gemini() -> bool:
    # AI Studio keys start "AIza" (older) or "AQ." (newer); OpenRouter keys start "sk-or-".
    return bool(os.environ.get("GEMINI_API_KEY")) or api_key().startswith(("AIza", "AQ."))


def chat_url() -> str:
    if url := os.environ.get("LLM_CHAT_URL"):
        return url
    return GEMINI_URL if is_gemini() else OPENROUTER_URL


GEMINI_DEFAULT_MODEL = "gemini-3.5-flash-lite"  # 2.5 models are closed to new AI Studio keys


def model_id(model: str) -> str:
    """On Gemini use GEMINI_MODEL (bare ids, no "google/" prefix); OpenRouter ids pass through."""
    if is_gemini():
        return os.environ.get("GEMINI_MODEL", GEMINI_DEFAULT_MODEL)
    return model


def headers(title: str | None = None) -> dict[str, str]:
    h = {"Authorization": f"Bearer {api_key()}"}
    if title and not is_gemini():
        h["X-Title"] = title
    return h


def prepare(payload: dict) -> dict:
    """Fit one OpenAI-format payload to the active provider."""
    body = dict(payload)
    if "model" in body:
        body["model"] = model_id(body["model"])
    if is_gemini():
        for field in _OPENROUTER_ONLY:
            body.pop(field, None)
        if body.get("stream"):
            body.setdefault("stream_options", {"include_usage": True})
    return body
