"""Provider registry + a single async `query()` that talks to any supported LLM.

Keys are read from the environment. For each provider the first variable that
is set wins, e.g. GEMINI_KEY, then GEMINI_API_KEY.
"""
import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
import os
import re
from collections.abc import Iterator, Mapping

import sys

import httpx

_KEY_SCOPE: ContextVar[dict[str, str] | None] = ContextVar("provider_key_scope",
                                                          default=None)

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# provider -> env var names to look for
KEY_ENV = {
    "openai":     ["OPENAI_KEY", "OPENAI_API_KEY"],
    "anthropic":  ["ANTHROPIC_KEY", "ANTHROPIC_API_KEY"],
    "gemini":     ["GEMINI_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    "openrouter": ["OPENROUTER_KEY", "OPENROUTER_API_KEY"],
    "xai":        ["XAI_KEY", "XAI_API_KEY"],
    "mistral":    ["MISTRAL_KEY", "MISTRAL_API_KEY"],
    "deepseek":   ["DEEPSEEK_KEY", "DEEPSEEK_API_KEY"],
    "groq":       ["GROQ_KEY", "GROQ_API_KEY"],
    "together":   ["TOGETHER_KEY", "TOGETHER_API_KEY"],
    "perplexity": ["PERPLEXITY_KEY", "PERPLEXITY_API_KEY"],
    "nvidia":     ["NVIDIA_KEY", "NVIDIA_API_KEY"],
}

# Providers that speak the OpenAI /chat/completions protocol
OPENAI_COMPAT_BASE = {
    "openai":     "https://api.openai.com/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "xai":        "https://api.x.ai/v1",
    "mistral":    "https://api.mistral.ai/v1",
    "deepseek":   "https://api.deepseek.com/v1",
    "groq":       "https://api.groq.com/openai/v1",
    "together":   "https://api.together.xyz/v1",
    "perplexity": "https://api.perplexity.ai",
    "nvidia":     "https://integrate.api.nvidia.com/v1",
}

# Used when no llms file exists: every provider that has a key set is queried
# with its model below. Edit freely; model names change often.
DEFAULT_MODELS = {
    "openai":     "gpt-5",
    "anthropic":  "claude-sonnet-5-5",
    "gemini":     "gemini-2.5-pro",
    "openrouter": "meta-llama/llama-3.3-70b-instruct",
    "xai":        "grok-4",
    "mistral":    "mistral-large-latest",
    "deepseek":   "deepseek-chat",
    "groq":       "llama-3.3-70b-versatile",
    "together":   "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    "perplexity": "sonar-pro",
    "nvidia":     "meta/llama-3.3-70b-instruct",
}

ANTHROPIC_MAX_TOKENS = 8192
RETRY_STATUS = {429, 500, 502, 503, 504}
# 429s that retrying cannot fix (account out of money)
NO_RETRY_BODY = re.compile(
    r"insufficient_quota|credit_balance|no credits|billing|"
    r"quota.{0,40}exceeded|exceeded.{0,40}quota|resource_exhausted", re.I)


@contextmanager
def key_scope(keys: Mapping[str, str]) -> Iterator[None]:
    """Use request-scoped keys without changing process environment variables."""
    token = _KEY_SCOPE.set(dict(keys))
    try:
        yield
    finally:
        _KEY_SCOPE.reset(token)


def get_key(provider: str) -> str | None:
    scoped_keys = _KEY_SCOPE.get()
    if scoped_keys is not None:
        return scoped_keys.get(provider)
    for name in KEY_ENV.get(provider, []):
        val = os.environ.get(name)
        if val:
            return val
    return None


def parse_spec(spec: str) -> tuple[str, str]:
    """'openai:gpt-5' -> ('openai', 'gpt-5'). Splits on the FIRST colon only,
    so OpenRouter ids like 'vendor/model:free' survive."""
    provider, _, model = spec.strip().partition(":")
    provider = provider.lower()
    if provider not in KEY_ENV or not model:
        raise ValueError(f"bad LLM spec {spec!r} (expected provider:model; "
                         f"providers: {', '.join(KEY_ENV)})")
    return provider, model


def default_specs() -> list[str]:
    return [f"{p}:{m}" for p, m in DEFAULT_MODELS.items()]


async def _post(client: httpx.AsyncClient, url: str, headers: dict, body: dict,
                retries: int = 3) -> dict:
    for attempt in range(retries + 1):
        try:
            r = await client.post(url, headers=headers, json=body)
        except httpx.TransportError:
            if attempt == retries:
                raise
            await asyncio.sleep(2 ** attempt * 2)
            continue
        if r.status_code in RETRY_STATUS and attempt < retries \
                and not (r.status_code == 429 and NO_RETRY_BODY.search(r.text)):
            await asyncio.sleep(2 ** attempt * 2)
            continue
        if r.status_code >= 400:
            raise RuntimeError(f"HTTP {r.status_code}: {r.text[:500]}")
        return r.json()
    raise RuntimeError("unreachable")


async def query(client: httpx.AsyncClient, spec: str, prompt: str,
                max_output_tokens: int | None = None) -> str:
    provider, model = parse_spec(spec)
    key = get_key(provider)
    if not key:
        raise RuntimeError(f"no API key in env ({' / '.join(KEY_ENV[provider])})")

    if provider == "anthropic":
        data = await _post(
            client,
            "https://api.anthropic.com/v1/messages",
            {"x-api-key": key, "anthropic-version": "2023-06-01"},
            {"model": model,
             "max_tokens": max_output_tokens or ANTHROPIC_MAX_TOKENS,
             "messages": [{"role": "user", "content": prompt}]},
        )
        return "".join(b.get("text", "") for b in data["content"]
                       if b.get("type") == "text")

    if provider == "gemini":
        data = await _post(
            client,
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            {"x-goog-api-key": key},
            {
                "contents": [{"parts": [{"text": prompt}]}],
                **({"generationConfig": {"maxOutputTokens": max_output_tokens}}
                   if max_output_tokens else {}),
            },
        )
        parts = data["candidates"][0]["content"]["parts"]
        return "".join(p.get("text", "") for p in parts)

    base = OPENAI_COMPAT_BASE[provider]
    data = await _post(
        client,
        f"{base}/chat/completions",
        {"Authorization": f"Bearer {key}"},
        {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            **({"max_completion_tokens": max_output_tokens}
               if max_output_tokens and provider == "openai"
               else {"max_tokens": max_output_tokens} if max_output_tokens else {}),
        },
    )
    choices = data.get("choices") if isinstance(data, dict) else None
    if not isinstance(choices, list) or not choices:
        raise RuntimeError("model returned no chat completion choices")
    choice = choices[0]
    if not isinstance(choice, dict):
        raise RuntimeError("model returned an invalid chat completion choice")
    message = choice.get("message")
    if not isinstance(message, dict):
        raise RuntimeError("model returned no chat completion message")
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        text = "".join(
            part["text"] for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        )
        if text:
            return text
    if content is None or isinstance(content, list):
        finish_reason = choice.get("finish_reason")
        reason = f" (finish_reason={finish_reason})" if finish_reason else ""
        raise RuntimeError(f"model returned no text content{reason}")
    raise RuntimeError("model returned an unsupported chat content type")


def new_client(timeout: float = 600.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=30.0))
