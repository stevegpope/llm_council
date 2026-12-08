#!/usr/bin/env python3
"""Ask each provider which models your key can use, pick sensible candidates,
optionally verify them with a tiny live call, and optionally write llms.txt.

    python discover_models.py                    # show top candidates per provider
    python discover_models.py --verify           # also test-call the picks
    python discover_models.py --providers nvidia --per-provider 6 --verify --write\n    python discover_models.py --verify --write   # ...and write llms.txt (backs up old one)
    python discover_models.py --providers openai,gemini --all   # unfiltered list

Only providers with a key in the environment are queried. The ranking is a
heuristic (newest first, small/specialty models filtered out), which is why
--verify exists: it falls back to the next candidate if a pick doesn't work.
"""
import argparse
import asyncio
import re
import sys
from collections.abc import Callable
from datetime import datetime
from pathlib import Path

import providers

# Non-chat / specialty models
EXCLUDE = re.compile(
    r"embed|whisper|tts|dall-e|moderation|image|audio|realtime|transcri|davinci|"
    r"babbage|rerank|guard|search-preview|computer-use|robotics|aqa|imagen|veo|"
    r"video|live|speech|ocr|safety|sora|learnlm|"
    r"-instruct-\d|translate|calibrat|(?<![a-z])ising|riva|gliner|pii|"
    r"starcoder|bigcode|parakeet|canary|retriev|reward|(?<![a-z])vl\b", re.I)
# Smaller / cheaper tiers (skipped when choosing a default pick)
SMALL = re.compile(
    r"(?<![a-z])(mini|nano|lite|haiku|instant|small|tiny|flash)|"
    r"(?<![\d.])(1|3|7|8|9|11|12)b\b", re.I)
DATED = re.compile(r"-(\d{4}-\d{2}-\d{2}|\d{8}|\d{4}|\d{2}-\d{2})$")

# Within a provider, prefer ids containing these (first one that exists wins)
PREFER = {
    "anthropic": ["sonnet", "opus"],
    "gemini": ["pro"],
}
# Perplexity has no model-list endpoint
PERPLEXITY_STATIC = ["sonar-pro", "sonar-reasoning-pro", "sonar"]
OPENAI_CHAT = re.compile(r"^(gpt-|o\d|chatgpt)")

N_SHOW = 8
N_VERIFY = 6
VERIFY_OUTPUT_TOKENS = 8


async def get_json(client, url, headers, params=None):
    r = await client.get(url, headers=headers, params=params)
    if r.status_code >= 400:
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:300]}")
    return r.json()


async def fetch_models(client, provider: str) -> list[tuple[str, float]]:
    """Return [(model_id, created_timestamp_or_0), ...]."""
    key = providers.get_key(provider)
    if provider == "anthropic":
        data = await get_json(client, "https://api.anthropic.com/v1/models",
                              {"x-api-key": key, "anthropic-version": "2023-06-01"},
                              {"limit": 1000})
        out = []
        for m in data["data"]:
            try:
                ts = datetime.fromisoformat(m["created_at"].replace("Z", "+00:00")).timestamp()
            except Exception:
                ts = 0
            out.append((m["id"], ts))
        return out

    if provider == "gemini":
        out, token = [], None
        while True:
            params = {"pageSize": 1000}
            if token:
                params["pageToken"] = token
            data = await get_json(client,
                                  "https://generativelanguage.googleapis.com/v1beta/models",
                                  {"x-goog-api-key": key}, params)
            for m in data.get("models", []):
                if "generateContent" in m.get("supportedGenerationMethods", []):
                    out.append((m["name"].removeprefix("models/"), 0))
            token = data.get("nextPageToken")
            if not token:
                return out

    if provider == "perplexity":
        return [(m, 0) for m in PERPLEXITY_STATIC]

    base = providers.OPENAI_COMPAT_BASE[provider]
    data = await get_json(client, f"{base}/models", {"Authorization": f"Bearer {key}"})
    items = data["data"] if isinstance(data, dict) else data
    return [(m["id"], float(m.get("created") or 0)) for m in items if "id" in m]


def version_key(model_id: str) -> tuple:
    return tuple(int(x) for x in re.findall(r"\d+", DATED.sub("", model_id))[:4])


def rank(provider: str, models: list[tuple[str, float]], show_all: bool) -> list[str]:
    ids = {m for m, _ in models}
    created = dict(models)
    keep = []
    for mid in ids:
        if not show_all:
            if EXCLUDE.search(mid):
                continue
            if provider == "openai" and not OPENAI_CHAT.match(mid):
                continue
            if provider == "gemini" and not mid.startswith("gemini"):
                continue
            # drop dated snapshot when its undated alias exists
            if DATED.search(mid) and DATED.sub("", mid) in ids:
                continue
        keep.append(mid)
    keep.sort(key=lambda m: (created[m], version_key(m), m), reverse=True)
    return keep


def candidates(provider: str, ranked: list[str]) -> list[str]:
    """Ordered pick list: non-small models, preferred tier first."""
    pool = [m for m in ranked if not SMALL.search(m)]
    fallback = [m for m in ranked if SMALL.search(m)] if pool else []
    if not pool:
        pool = ranked
    for sub in PREFER.get(provider, []):
        preferred = [m for m in pool if sub in m.lower()]
        if preferred:
            return preferred + [m for m in pool if m not in preferred] + fallback
    return pool + fallback


async def verify(client, spec: str) -> tuple[bool, str]:
    try:
        text = await asyncio.wait_for(
            providers.query(client, spec, "Reply with exactly the word: OK",
                            max_output_tokens=VERIFY_OUTPUT_TOKENS), 120)
        if not isinstance(text, str):
            return False, "model returned no text content"
        clean = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
        # must actually follow the instruction; filters out echo/off-topic models
        return (bool(re.fullmatch(r"\W*ok\W*", clean, re.I)), clean[:40])
    except Exception as e:
        message = str(e)
        if "HTTP 429" in message and re.search(
                r"quota|resource[_ ]exhausted", message, re.I):
            return False, "model quota/rate limit (HTTP 429)"
        return False, message[:120]


def diversify(cands: list[str]) -> list[str]:
    """For 'vendor/model' ids, list one model per vendor first, then the rest."""
    seen, first, rest = set(), [], []
    for m in cands:
        vendor = m.split("/")[0] if "/" in m else m
        (rest if vendor in seen else first).append(m)
        seen.add(vendor)
    return first + rest


async def process(client, provider: str, show_all: bool, do_verify: bool,
                  per: int = 1,
                  progress: Callable[..., None] | None = None,
                  verify_mode: str | None = None) -> dict:
    mode = verify_mode or ("test" if do_verify else "off")
    if mode not in {"test", "catalog", "off"}:
        raise ValueError(f"unknown verification mode: {mode}")

    def report(event: str, **details) -> None:
        if progress:
            progress(event, provider=provider, **details)

    res = {
        "provider": provider,
        "verification": mode,
        "ranked": [],
        "cands": [],
        "picks": [],
        "notes": [],
    }
    report("provider_started")
    try:
        models = await fetch_models(client, provider)
    except Exception as e:
        res["error"] = str(e)
        report("provider_ready", models=0, checks=0)
        report("provider_done", checks=0, attempted=0)
        return res
    res["ranked"] = rank(provider, models, show_all)
    res["cands"] = candidates(provider, res["ranked"])
    if per > 1:
        res["cands"] = diversify(res["cands"])
    checks = (min(len(res["cands"]), max(N_VERIFY, per * 3))
              if mode == "test" else min(len(res["cands"]), per)
              if mode == "catalog" else 0)
    report("provider_ready", models=len(res["ranked"]), checks=checks)
    if not res["cands"]:
        res["error"] = "no candidate chat models found"
        report("provider_done", checks=0, attempted=0)
        return res
    if mode == "off":
        res["picks"] = res["cands"][:per]
        report("provider_done", checks=0, attempted=0)
        return res
    if mode == "catalog":
        res["picks"] = res["cands"][:per]
        for mid in res["picks"]:
            res["notes"].append(
                f"listed {mid}: live generation and quota not tested")
            report("candidate_done", model=mid, ok=True, checks=checks,
                   verification="catalog")
        report("provider_done", checks=checks, attempted=len(res["picks"]))
        return res
    quota_limited = False
    attempted = 0
    for mid in res["cands"][:checks]:
        ok, info = await verify(client, f"{provider}:{mid}")
        attempted += 1
        res["notes"].append(f"{'ok  ' if ok else 'FAIL'} {mid}: {info}")
        report("candidate_done", model=mid, ok=ok, checks=checks)
        quota_limited = quota_limited or info.startswith("model quota/rate limit")
        if ok:
            res["picks"].append(mid)
            if len(res["picks"]) >= per:
                break
    report("provider_done", checks=checks, attempted=attempted)
    if not res["picks"] and not res.get("error"):
        res["error"] = "none of the tested candidates worked"
        if quota_limited:
            res["error"] += "; some models hit their individual quota/rate limit"
    return res


def write_llms(path: Path, results: list[dict]):
    if path.exists():
        bak = path.with_suffix(path.suffix + ".bak")
        bak.write_text(path.read_text(encoding="utf-8-sig"), encoding="utf-8")
        print(f"[info] backed up old file to {bak}")
    lines = ["# Generated by discover_models.py",
             "# Uncommented = chosen. Commented lines are alternatives.", ""]
    for r in results:
        if not r.get("picks"):
            continue
        p = r["provider"]
        lines += [f"{p}:{m}" for m in r["picks"]]
        alts = [m for m in r["cands"] if m not in r["picks"]][:3]
        lines += [f"# {p}:{m}" for m in alts]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"[ ok ] wrote {path}")


async def main_async(a):
    wanted = [p.strip().lower() for p in a.providers.split(",")] if a.providers \
        else list(providers.KEY_ENV)
    bad = [p for p in wanted if p not in providers.KEY_ENV]
    if bad:
        sys.exit(f"unknown provider(s): {', '.join(bad)}")
    active = [p for p in wanted if providers.get_key(p)]
    for p in wanted:
        if p not in active:
            print(f"[skip] {p}: no key in env")
    if not active:
        sys.exit("No API keys found in environment.")

    async with providers.new_client(120) as client:
        mode = a.verify_mode or ("test" if a.verify else "off")
        results = await asyncio.gather(
                *(process(client, p, a.all, a.verify, a.per_provider,
                          verify_mode=mode) for p in active))

    for r in results:
        print(f"\n== {r['provider']} ==")
        if r.get("error"):
            print(f"  error: {r['error']}")
        limit = None if a.all else N_SHOW
        for m in r["ranked"][:limit]:
            mark = "  <- pick" if m in r["picks"] else ""
            print(f"  {m}{mark}")
        if len(r["ranked"]) > N_SHOW and not a.all:
            print(f"  ... {len(r['ranked']) - N_SHOW} more (use --all)")
        for n in r["notes"]:
            print(f"  verify: {n}")

    if a.write:
        write_llms(Path(a.write_to), results)
    else:
        print("\n(use --write to generate llms.txt from the picks)")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--providers", help="comma-separated; default: all with keys set")
    ap.add_argument("--all", action="store_true", help="show every model, unfiltered")
    ap.add_argument("--verify", action="store_true",
                    help="test-call top candidates; pick the first that works")
    ap.add_argument("--verify-mode", choices=("test", "catalog", "off"),
                    help="test uses a tiny generation call; catalog uses the model list only")
    ap.add_argument("--per-provider", type=int, default=1, metavar="N",
                    help="pick N models per provider (favoring different vendors)")
    ap.add_argument("--write", action="store_true", help="write picks to llms file")
    ap.add_argument("--write-to", default="llms.txt")
    asyncio.run(main_async(ap.parse_args()))


if __name__ == "__main__":
    main()
