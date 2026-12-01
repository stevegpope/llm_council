#!/usr/bin/env python3
"""Send prompt.txt to every LLM in llms.txt in parallel; write one file per LLM.

    python fanout.py [--prompt prompt.txt] [--llms llms.txt] [--out results]
                     [--timeout 240] [--concurrency 8]

If the llms file doesn't exist, ALL providers that have a key in the
environment are used with their default model (see providers.DEFAULT_MODELS).
A progress line is printed every 15s listing models still pending; any model
that takes longer than --timeout seconds is abandoned (and logged as FAIL).
"""
import argparse
import asyncio
import re
import sys
import time
from pathlib import Path

import providers


def load_specs(path: Path) -> list[str]:
    if not path.exists():
        print(f"[info] {path} not found; using all providers with a key set")
        return providers.default_specs()
    specs = []
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            specs.append(line)
    return specs


def filename_for(spec: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", spec.replace(":", "__")) + ".md"


async def _run_one(client, spec, prompt, outdir, timeout, pending) -> tuple[str, bool]:
    t0 = time.time()
    out = outdir / filename_for(spec)
    err = out.with_suffix(".err")
    pending.add(spec)
    try:
        text = await asyncio.wait_for(providers.query(client, spec, prompt), timeout)
        if not text.strip():
            raise RuntimeError("empty response")
        out.write_text(text, encoding="utf-8")
        err.unlink(missing_ok=True)
        print(f"[ ok ] {spec} ({time.time() - t0:.0f}s) -> {out}", flush=True)
        return spec, True
    except Exception as e:  # keep going; one failure must not kill the batch
        msg = str(e) or type(e).__name__
        if isinstance(e, asyncio.TimeoutError):
            msg = f"timed out after {timeout:.0f}s"
        try:
            err.write_text(f"{type(e).__name__}: {msg}\n", encoding="utf-8")
        except Exception:
            pass
        print(f"[FAIL] {spec} ({time.time() - t0:.0f}s): {msg}", file=sys.stderr, flush=True)
        return spec, False
    finally:
        pending.discard(spec)


async def _run_limited(sem, *args):
    async with sem:
        return await _run_one(*args)


async def _heartbeat(pending: set, t0: float, interval: float):
    while True:
        await asyncio.sleep(interval)
        if pending:
            print(f"[wait] {time.time() - t0:.0f}s: {len(pending)} pending: "
                  f"{', '.join(sorted(pending))}", flush=True)


async def fanout(prompt: str, specs: list[str], outdir: Path, concurrency: int = 8,
                 timeout: float = 240.0, heartbeat: float = 15.0) -> list[tuple[str, bool]]:
    outdir.mkdir(parents=True, exist_ok=True)
    runnable = []
    for spec in specs:
        try:
            provider, _ = providers.parse_spec(spec)
        except ValueError as e:
            print(f"[skip] {e}", file=sys.stderr)
            continue
        if not providers.get_key(provider):
            print(f"[skip] {spec}: no key in env", file=sys.stderr)
            continue
        runnable.append(spec)
    if not runnable:
        sys.exit("No runnable LLMs (check llms file and API key env vars).")
    print(f"[info] querying {len(runnable)} models (timeout {timeout:.0f}s each)", flush=True)
    pending: set = set()
    sem = asyncio.Semaphore(concurrency)
    hb = asyncio.create_task(_heartbeat(pending, time.time(), heartbeat))
    try:
        async with providers.new_client(timeout + 30) as client:
            return await asyncio.gather(*(
                _run_limited(sem, client, s, prompt, outdir, timeout, pending)
                for s in runnable))
    finally:
        hb.cancel()


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--prompt", default="prompt.txt")
    ap.add_argument("--llms", default="llms.txt")
    ap.add_argument("--out", default="results")
    ap.add_argument("--concurrency", type=int, default=8, help="max simultaneous requests")
    ap.add_argument("--timeout", type=float, default=240, help="seconds per model")
    a = ap.parse_args()

    prompt_path = Path(a.prompt)
    if not prompt_path.exists():
        sys.exit(f"{prompt_path} not found")
    prompt = prompt_path.read_text(encoding="utf-8-sig")
    specs = load_specs(Path(a.llms))
    results = asyncio.run(fanout(prompt, specs, Path(a.out), a.concurrency, a.timeout))
    ok = sum(1 for _, good in results if good)
    print(f"\n{ok}/{len(results)} succeeded.")


if __name__ == "__main__":
    main()
