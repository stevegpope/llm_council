#!/usr/bin/env python3
"""Run the whole pipeline: fan out prompt.txt, then build the consensus.

    python run.py [--prompt prompt.txt] [--llms llms.txt] [--out results]
                  [--judge provider:model] [--consensus consensus.md]
"""
import argparse
import asyncio
import sys
from pathlib import Path

import consensus
import fanout


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--prompt", default="prompt.txt")
    ap.add_argument("--llms", default="llms.txt")
    ap.add_argument("--out", default="results")
    ap.add_argument("--judge", default=None)
    ap.add_argument("--consensus", default="consensus.md")
    ap.add_argument("--timeout", type=float, default=240, help="seconds per model")
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--judge-timeout", type=float, default=300, help="seconds per judge attempt")
    a = ap.parse_args()

    prompt_path = Path(a.prompt)
    if not prompt_path.exists():
        sys.exit(f"{prompt_path} not found")
    prompt = prompt_path.read_text(encoding="utf-8-sig")

    specs = fanout.load_specs(Path(a.llms))
    results = asyncio.run(fanout.fanout(prompt, specs, Path(a.out), a.concurrency, a.timeout))
    ok_specs = [s for s, ok in results if ok]
    print()
    consensus.run(prompt, Path(a.out), ok_specs, a.judge, Path(a.consensus), a.judge_timeout)


if __name__ == "__main__":
    main()
