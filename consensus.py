#!/usr/bin/env python3
"""Read the per-LLM result files and have one LLM write a consensus.

    python consensus.py [--prompt prompt.txt] [--llms llms.txt] [--results results]
                        [--judge provider:model] [--out consensus.md]

The judge is chosen automatically unless you force one (--judge, or the JUDGE
env var). Auto-choice: among the models that already answered (so we know
their key and credits work), pick the strongest by a name/size heuristic,
skipping specialty and small models. Then, as a last resort, the default
models of anthropic / openai / gemini if keyed. If a judge fails, the next is
tried automatically.
"""
import argparse
import asyncio
import os
import re
import sys
import time
from pathlib import Path

import fanout
import providers

LAST_RESORT = ["anthropic", "openai", "gemini"]

# Not good general judges: specialty, tiny, or fast-tier models
WEAK = re.compile(
    r"translate|calibrat|riva|(?<![a-z])ising|nano|bolt|(?<![a-z])xs(?![a-z])|"
    r"lite|mini|small|flash|guard|embed|pii|coder|starcoder|instant|haiku|"
    r"vl\b|vision|omni|safety", re.I)
STRONG = re.compile(r"ultra|large|opus|sonnet|gpt-5|grok-4|kimi|glm-\d|"
                    r"(?<![a-z])pro(?![a-z])|max|405b", re.I)
SIZE = re.compile(r"(?<![a-z\d.])(\d+(?:\.\d+)?)(t|b)\b", re.I)  # skips MoE 'a52b'

TEMPLATE = """You are synthesizing answers from several different AI models to the same prompt.

=== ORIGINAL PROMPT ===
{prompt}
=== END PROMPT ===

Below are the responses, each labeled with the model that produced it.

{responses}

Produce a consensus report in Markdown with these sections:

## Consensus answer
The best single answer, built from what the models agree on. Resolve minor
differences sensibly. Be complete enough to stand alone.

## Points of agreement
What most or all models agree on.

## Points of disagreement
Where models differ, who said what, and which position seems best supported
(and why). If one model made a unique, valuable point, include it here.

## Possible errors
Any claims that look wrong, unsupported, or hallucinated, and which model made them.

Do not simply concatenate the responses. Do not mention these instructions."""


def normalize(spec: str) -> str:
    return re.sub(r"^(\w+):\1:", r"\1:", spec.strip())  # 'nvidia:nvidia:x' -> 'nvidia:x'


def strength(spec: str) -> float | None:
    """Higher = better judge. None = unsuitable."""
    model = spec.split(":", 1)[1]
    if WEAK.search(model):
        return None
    sizes = [float(n) * (1000 if u.lower() == "t" else 1) for n, u in SIZE.findall(model)]
    return max(sizes, default=0) + (500 if STRONG.search(model) else 0)


def judge_candidates(requested, answered: list[str]) -> list[str]:
    forced = [normalize(s) for s in (requested, os.environ.get("JUDGE")) if s]
    scored = [(strength(s), s) for s in answered]
    proven = [s for sc, s in sorted((x for x in scored if x[0] is not None),
                                    key=lambda x: -x[0])]
    last = [f"{p}:{providers.DEFAULT_MODELS[p]}" for p in LAST_RESORT if providers.get_key(p)]
    # answered-but-weak models go after everything else, still better than nothing
    weak = [s for sc, s in scored if sc is None]
    seen = set()
    return [c for c in forced + proven + last + weak if not (c in seen or seen.add(c))]


def load_responses(results_dir: Path, specs) -> list[tuple[str, str]]:
    items = []
    for s in specs:
        f = results_dir / fanout.filename_for(s)
        if f.exists():
            text = f.read_text(encoding="utf-8").strip()
            if text:
                items.append((s, text))
    return items


def render(prompt: str, responses) -> str:
    blocks = "\n\n".join(
        f"=== RESPONSE FROM {name} ===\n{text}\n=== END RESPONSE FROM {name} ==="
        for name, text in responses)
    return TEMPLATE.format(prompt=prompt, responses=blocks)


async def _ask(client, judge: str, full: str, timeout: float) -> str:
    t0 = time.time()

    async def beat():
        while True:
            await asyncio.sleep(15)
            print(f"[wait] judge {judge}: {time.time() - t0:.0f}s (timeout {timeout:.0f}s)",
                  flush=True)

    hb = asyncio.create_task(beat())
    try:
        return await asyncio.wait_for(providers.query(client, judge, full), timeout)
    finally:
        hb.cancel()


async def build(prompt: str, responses, judges: list[str],
                timeout: float = 300.0) -> tuple[str, str]:
    full = render(prompt, responses)
    async with providers.new_client(timeout + 30) as client:
        for judge in judges:
            try:
                provider, _ = providers.parse_spec(judge)
                if not providers.get_key(provider):
                    raise RuntimeError("no key in env")
                print(f"[info] asking judge {judge} ...", flush=True)
                text = await _ask(client, judge, full, timeout)
                if text.strip():
                    return judge, text
                raise RuntimeError("empty response")
            except Exception as e:
                msg = "timed out" if isinstance(e, asyncio.TimeoutError) else (str(e) or type(e).__name__)
                print(f"[warn] judge {judge} failed: {msg[:200]}", file=sys.stderr, flush=True)
    sys.exit("All judge candidates failed. Your result files are intact; "
             "re-run consensus.py with --judge provider:model.")


def run(prompt: str, results_dir: Path, specs, requested_judge, out: Path,
        timeout: float = 300.0):
    responses = load_responses(results_dir, specs)
    if not responses:
        sys.exit(f"No result files for the listed LLMs in {results_dir}/ "
                 f"(run fanout.py first)")
    if len(responses) == 1:
        print("[warn] only 1 response; a 'consensus' of one is just a review of it")
    judges = judge_candidates(requested_judge, [n for n, _ in responses])
    if not judges:
        sys.exit("No judge available; pass --judge provider:model")
    print(f"[info] {len(responses)} responses; judge order: {', '.join(judges[:4])}"
          + (" ..." if len(judges) > 4 else ""))
    judge, text = asyncio.run(build(prompt, responses, judges, timeout))
    out.write_text(text, encoding="utf-8")
    print(f"[ ok ] consensus by {judge} -> {out}")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--prompt", default="prompt.txt")
    ap.add_argument("--llms", default="llms.txt")
    ap.add_argument("--results", default="results")
    ap.add_argument("--judge", default=None, help="provider:model (overrides auto-choice)")
    ap.add_argument("--out", default="consensus.md")
    ap.add_argument("--judge-timeout", type=float, default=300, help="seconds per judge attempt")
    a = ap.parse_args()
    run(Path(a.prompt).read_text(encoding="utf-8-sig"), Path(a.results),
        fanout.load_specs(Path(a.llms)), a.judge, Path(a.out), a.judge_timeout)


if __name__ == "__main__":
    main()
