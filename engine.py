"""GUI-independent engine. Everything here reports progress by calling
emit(kind, **data) from a worker thread; the GUI turns those into UI updates.

Events:
  model_skip(spec,msg)  model_start(spec)  model_done(spec,text,secs)  model_fail(spec,msg,secs)
  judge_start(judge)    judge_fail(judge,msg)   consensus(judge,text)   consensus_fail(msg)
  disc_start(provider)  disc_provider(provider,result)   disc_done(written)
  log(msg)              finished()
"""
import asyncio
import json
import os
import sys
import threading
import time
from pathlib import Path

import consensus
import discover_models
import fanout
import providers


# ---------------------------------------------------------------- paths / keys
def app_dir() -> Path:
    """Folder holding llms.txt, prompt.txt, results/, consensus.md.
    Next to the .exe when frozen (so put the exe in your llm_runner folder)."""
    base = Path(sys.executable).parent if getattr(sys, "frozen", False) \
        else Path(__file__).resolve().parent
    try:
        probe = base / ".write_test"
        probe.write_text("x")
        probe.unlink()
        return base
    except OSError:
        d = Path(os.environ.get("APPDATA", str(Path.home()))) / "LLMCouncil"
        d.mkdir(parents=True, exist_ok=True)
        return d


def config_dir() -> Path:
    d = Path(os.environ.get("APPDATA", str(Path.home() / ".config"))) / "LLMCouncil"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _keys_file() -> Path:
    return config_dir() / "keys.json"


def load_saved_keys() -> dict:
    try:
        return json.loads(_keys_file().read_text(encoding="utf-8"))
    except Exception:
        return {}


def apply_saved_keys():
    """Saved keys fill in only providers that have nothing in the environment."""
    for p, v in load_saved_keys().items():
        if p in providers.KEY_ENV and v and not providers.get_key(p):
            os.environ[providers.KEY_ENV[p][0]] = v


def set_key(provider: str, value: str, remember: bool):
    os.environ[providers.KEY_ENV[provider][0]] = value
    if remember:
        saved = load_saved_keys()
        saved[provider] = value
        _keys_file().write_text(json.dumps(saved, indent=2), encoding="utf-8")


def forget_key(provider: str):
    saved = load_saved_keys()
    if saved.pop(provider, None) is not None:
        _keys_file().write_text(json.dumps(saved, indent=2), encoding="utf-8")
    for name in providers.KEY_ENV[provider]:
        os.environ.pop(name, None)


# ------------------------------------------------------------------ job runner
class Job:
    """Runs one coroutine factory on its own thread/event loop; cancellable."""

    def __init__(self, factory, emit):
        self.factory, self.emit = factory, emit
        self.loop = None
        self.task = None

    def start(self):
        threading.Thread(target=lambda: asyncio.run(self._main()), daemon=True).start()

    async def _main(self):
        self.loop = asyncio.get_running_loop()
        self.task = asyncio.current_task()
        try:
            await self.factory()
        except asyncio.CancelledError:
            self.emit("log", msg="Cancelled.")
        except Exception as e:
            self.emit("log", msg=f"Error: {e!r}")
        finally:
            self.emit("finished")

    def cancel(self):
        if self.loop and self.task:
            self.loop.call_soon_threadsafe(self.task.cancel)


def _msg(e: Exception, timeout: float | None = None) -> str:
    if isinstance(e, asyncio.TimeoutError) and timeout:
        return f"timed out after {timeout:.0f}s"
    return str(e) or type(e).__name__


# -------------------------------------------------------------------- run
async def run_council(prompt: str, specs: list[str], judge_choice: str, out_dir: Path,
                      consensus_path: Path, timeout: float, judge_timeout: float,
                      concurrency: int, emit):
    out_dir.mkdir(parents=True, exist_ok=True)
    runnable = []
    for s in specs:
        try:
            p, _ = providers.parse_spec(s)
        except ValueError as e:
            emit("model_skip", spec=s, msg=str(e))
            continue
        if not providers.get_key(p):
            emit("model_skip", spec=s, msg="no API key")
            continue
        runnable.append(s)
    if not runnable:
        emit("consensus_fail", msg="No runnable models. Check API keys (Keys button) "
                                   "and that at least one model is ticked.")
        return

    sem = asyncio.Semaphore(concurrency)
    results: dict[str, str] = {}

    async def one(client, spec):
        async with sem:
            t0 = time.time()
            emit("model_start", spec=spec)
            try:
                text = await asyncio.wait_for(providers.query(client, spec, prompt), timeout)
                if not text.strip():
                    raise RuntimeError("empty response")
                (out_dir / fanout.filename_for(spec)).write_text(text, encoding="utf-8")
                results[spec] = text
                emit("model_done", spec=spec, text=text, secs=time.time() - t0)
            except Exception as e:
                emit("model_fail", spec=spec, msg=_msg(e, timeout), secs=time.time() - t0)

    async with providers.new_client(max(timeout, judge_timeout) + 30) as client:
        await asyncio.gather(*(one(client, s) for s in runnable))

        responses = [(s, results[s]) for s in runnable if s in results]
        if not responses:
            emit("consensus_fail", msg="Every model failed; see the Log tab and each "
                                       "model's tab for the error.")
            return
        if len(responses) == 1:
            emit("log", msg="Only 1 model answered; the consensus will just be a review of it.")

        requested = None if judge_choice.strip().lower() in ("", "auto") else judge_choice
        judges = consensus.judge_candidates(requested, [s for s, _ in responses])
        full = consensus.render(prompt, responses)
        for j in judges:
            try:
                jp, _ = providers.parse_spec(j)
                if not providers.get_key(jp):
                    raise RuntimeError("no API key")
                emit("judge_start", judge=j)
                text = await consensus._ask(client, j, full, judge_timeout)
                if not text.strip():
                    raise RuntimeError("empty response")
                consensus_path.write_text(text, encoding="utf-8")
                emit("consensus", judge=j, text=text)
                return
            except Exception as e:
                emit("judge_fail", judge=j, msg=_msg(e, judge_timeout))
        emit("consensus_fail", msg="All judge candidates failed. Pick a judge manually "
                                   "(Judge box) and run again.")


# --------------------------------------------------------------- discovery
async def discover(per: int, verify: bool, llms_path: Path, emit):
    active = [p for p in providers.KEY_ENV if providers.get_key(p)]
    if not active:
        emit("log", msg="No API keys set. Use the Keys button first.")
        emit("disc_done", written=False)
        return
    async with providers.new_client(120) as client:
        async def one(p):
            emit("disc_start", provider=p)
            r = await discover_models.process(client, p, False, verify, per)
            emit("disc_provider", provider=p, result=r)
            return r
        results = await asyncio.gather(*(one(p) for p in active))
    if any(r.get("picks") for r in results):
        discover_models.write_llms(llms_path, results)
        emit("disc_done", written=True)
    else:
        emit("disc_done", written=False)
