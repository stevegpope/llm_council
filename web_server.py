#!/usr/bin/env python3
"""Private, browser-based front end for LLM Council."""
import asyncio
import os
import secrets
import tempfile
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

import consensus
import discover_models
import engine
import providers

SESSION_COOKIE = "llm_council_session"
SESSION_TTL = 12 * 60 * 60
JOB_TTL = 60 * 60
MAX_JOBS = 50
MAX_ACTIVE_JOBS = 4


@dataclass
class WebSession:
    keys: dict[str, str] = field(default_factory=dict)
    expires_at: float = 0


@dataclass
class WebJob:
    owner: str
    events: list[dict] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)
    done: bool = False
    task: asyncio.Task | None = None


class LoginRequest(BaseModel):
    password: str = Field(min_length=1, max_length=256)


class KeysRequest(BaseModel):
    keys: dict[str, str]


class DiscoverRequest(BaseModel):
    per_provider: int = Field(default=1, ge=1, le=12)
    verify: bool = True
    verify_mode: Literal["test", "catalog", "off"] | None = None


class RunRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=50_000)
    models: list[str] = Field(min_length=1, max_length=12)
    judge: str = Field(default="Auto", max_length=200)
    timeout: int = Field(default=240, ge=10, le=600)
    concurrency: int = Field(default=4, ge=1, le=8)


@asynccontextmanager
async def lifespan(_: FastAPI):
    if len(os.environ.get("WEB_PASSWORD", "")) < 7:
        raise RuntimeError(
            "Set WEB_PASSWORD to a value at least 7 characters long before starting the web app.")
    cleanup = asyncio.create_task(_cleanup_loop())
    try:
        yield
    finally:
        cleanup.cancel()
        try:
            await cleanup
        except asyncio.CancelledError:
            pass


app = FastAPI(
    title="LLM Council",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
_sessions: dict[str, WebSession] = {}
_jobs: dict[str, WebJob] = {}
_login_failures: dict[str, list[float]] = {}


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


def _prune_state() -> None:
    now = time.time()
    for ip, attempts in list(_login_failures.items()):
        recent = [t for t in attempts if now - t < 900]
        if recent:
            _login_failures[ip] = recent
        else:
            _login_failures.pop(ip, None)
    expired = [sid for sid, session in _sessions.items()
               if session.expires_at <= now]
    for sid in expired:
        _sessions.pop(sid, None)
        for job in _jobs.values():
            if job.owner == sid and not job.done and job.task:
                job.task.cancel()
    for job_id, job in list(_jobs.items()):
        if job.done and now - job.created_at > JOB_TTL:
            _jobs.pop(job_id, None)
    if len(_jobs) > MAX_JOBS:
        finished = sorted(
            ((job.created_at, job_id) for job_id, job in _jobs.items() if job.done))
        for _, job_id in finished[:len(_jobs) - MAX_JOBS]:
            _jobs.pop(job_id, None)


async def _cleanup_loop() -> None:
    while True:
        await asyncio.sleep(60)
        _prune_state()


def _get_session(request: Request) -> tuple[str, WebSession]:
    _prune_state()
    sid = request.cookies.get(SESSION_COOKIE, "")
    session = _sessions.get(sid)
    if session is None or session.expires_at <= time.time():
        raise HTTPException(status_code=401, detail="Sign in to continue.")
    session.expires_at = time.time() + SESSION_TTL
    return sid, session


def _set_session_cookie(response: Response, sid: str) -> None:
    response.set_cookie(
        SESSION_COOKIE,
        sid,
        max_age=SESSION_TTL,
        httponly=True,
        secure=os.environ.get("WEB_COOKIE_SECURE", "0") == "1",
        samesite="strict",
        path="/",
    )


def _configured(session: WebSession) -> list[str]:
    return [provider for provider in providers.KEY_ENV if session.keys.get(provider)]


@app.get("/")
def home():
    return FileResponse(Path(__file__).with_name("web_ui.html"))


@app.get("/healthz")
def health():
    return {"ok": True}


@app.post("/api/login")
def login(body: LoginRequest, request: Request, response: Response):
    expected = os.environ.get("WEB_PASSWORD")
    if not expected or len(expected) < 7:
        raise HTTPException(
            status_code=503,
            detail="Set WEB_PASSWORD to a value at least 7 characters long.",
        )

    ip = request.client.host if request.client else "unknown"
    now = time.time()
    attempts = [t for t in _login_failures.get(ip, []) if now - t < 900]
    if len(attempts) >= 5:
        _login_failures[ip] = attempts
        raise HTTPException(status_code=429, detail="Too many sign-in attempts. Try again later.")
    if not secrets.compare_digest(body.password, expected):
        attempts.append(now)
        _login_failures[ip] = attempts
        raise HTTPException(status_code=401, detail="Incorrect password.")

    _login_failures.pop(ip, None)
    sid = secrets.token_urlsafe(32)
    _sessions[sid] = WebSession(expires_at=now + SESSION_TTL)
    _set_session_cookie(response, sid)
    return {"ok": True}


@app.get("/api/session")
def session_info(request: Request):
    _, session = _get_session(request)
    configured = _configured(session)
    return {
        "providers": list(providers.KEY_ENV),
        "configured": configured,
    }


@app.post("/api/keys")
def save_keys(body: KeysRequest, request: Request):
    _, session = _get_session(request)
    invalid = set(body.keys) - set(providers.KEY_ENV)
    if invalid:
        raise HTTPException(status_code=422, detail="Unknown provider name.")
    for provider, value in body.keys.items():
        if len(value) > 512:
            raise HTTPException(status_code=422, detail="API keys must be at most 512 characters.")
        if value.strip():
            session.keys[provider] = value.strip()
    return {"configured": _configured(session)}


@app.delete("/api/keys/{provider}")
def delete_key(provider: str, request: Request):
    sid, session = _get_session(request)
    if provider not in providers.KEY_ENV:
        raise HTTPException(status_code=404, detail="Unknown provider.")
    session.keys.pop(provider, None)
    for job in _jobs.values():
        if job.owner == sid and not job.done and job.task:
            job.task.cancel()
    return {"configured": _configured(session)}


@app.post("/api/logout")
def logout(request: Request, response: Response):
    sid = request.cookies.get(SESSION_COOKIE, "")
    session = _sessions.pop(sid, None)
    if session:
        session.keys.clear()
    for job in _jobs.values():
        if job.owner == sid and not job.done and job.task:
            job.task.cancel()
    response.delete_cookie(
        SESSION_COOKIE,
        httponly=True,
        secure=os.environ.get("WEB_COOKIE_SECURE", "0") == "1",
        samesite="strict",
        path="/",
    )
    return {"ok": True}


@app.post("/api/discover")
async def start_discover(body: DiscoverRequest, request: Request):
    sid, session = _get_session(request)
    active = _configured(session)
    if not active:
        raise HTTPException(status_code=400, detail="Add at least one provider API key first.")

    active_jobs = [job for job in _jobs.values() if not job.done]
    if any(job.owner == sid for job in active_jobs):
        raise HTTPException(status_code=409, detail="Another job is already in progress.")
    if len(active_jobs) >= MAX_ACTIVE_JOBS:
        raise HTTPException(status_code=503, detail="The server is busy. Try again shortly.")

    job_id = secrets.token_urlsafe(18)
    job = WebJob(owner=sid)
    _jobs[job_id] = job
    job.task = asyncio.create_task(
        _discover_job(job, active, body, dict(session.keys)))
    return {"job_id": job_id, "providers_total": len(active)}


async def _discover_job(job: WebJob, active: list[str], body: DiscoverRequest,
                        keys: dict[str, str]) -> None:
    def emit(kind: str, **data) -> None:
        job.events.append({"kind": kind, **data})

    def report(event: str, **details) -> None:
        emit("discover_progress", event=event, **details)

    try:
        async with providers.new_client(120) as client:
            with providers.key_scope(keys):
                results = await asyncio.gather(
                    *(discover_models.process(
                        client, provider, False, body.verify, body.per_provider,
                        progress=report, verify_mode=body.verify_mode)
                      for provider in active)
                )
        for result in results:
            emit("discover_result", result=result)
    except asyncio.CancelledError:
        emit("log", msg="Discovery cancelled.")
        raise
    except Exception as exc:
        emit("log", msg=f"Discovery failed: {exc}")
    finally:
        job.done = True
        job.task = None


async def _run_job(job: WebJob, body: RunRequest, keys: dict[str, str]) -> None:
    def emit(kind: str, **data) -> None:
        job.events.append({"kind": kind, **data})

    try:
        with tempfile.TemporaryDirectory(prefix="llm-council-") as workdir:
            root = Path(workdir)
            with providers.key_scope(keys):
                await engine.run_council(
                    prompt=body.prompt,
                    specs=body.models,
                    judge_choice=body.judge,
                    out_dir=root / "results",
                    consensus_path=root / "consensus.md",
                    timeout=body.timeout,
                    judge_timeout=min(body.timeout, 300),
                    concurrency=body.concurrency,
                    emit=emit,
                )
    except asyncio.CancelledError:
        emit("log", msg="Run cancelled.")
        raise
    except Exception as exc:
        emit("log", msg=f"Run failed: {exc}")
    finally:
        job.done = True
        job.task = None


@app.post("/api/run")
async def start_run(body: RunRequest, request: Request):
    sid, session = _get_session(request)
    models = list(dict.fromkeys(model.strip() for model in body.models if model.strip()))
    if not models:
        raise HTTPException(status_code=422, detail="Select at least one model.")
    for spec in models:
        try:
            provider, _ = providers.parse_spec(spec)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if provider not in session.keys:
            raise HTTPException(status_code=400, detail=f"No API key configured for {provider}.")

    judge = body.judge.strip()
    if judge and judge.lower() != "auto":
        try:
            judge_provider, _ = providers.parse_spec(judge)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if judge_provider not in session.keys:
            raise HTTPException(status_code=400, detail=f"No API key configured for {judge_provider}.")

    active_jobs = [job for job in _jobs.values() if not job.done]
    if any(job.owner == sid for job in active_jobs):
        raise HTTPException(status_code=409, detail="A run is already in progress.")
    if len(active_jobs) >= MAX_ACTIVE_JOBS:
        raise HTTPException(status_code=503, detail="The server is busy. Try again shortly.")

    job_id = secrets.token_urlsafe(18)
    job = WebJob(owner=sid)
    _jobs[job_id] = job
    run_body = RunRequest(
        prompt=body.prompt,
        models=models,
        judge=body.judge,
        timeout=body.timeout,
        concurrency=body.concurrency,
    )
    job.task = asyncio.create_task(_run_job(job, run_body, dict(session.keys)))
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str, request: Request, after: int = Query(default=0, ge=0)):
    sid, _ = _get_session(request)
    job = _jobs.get(job_id)
    if job is None or job.owner != sid:
        raise HTTPException(status_code=404, detail="Run not found.")
    return {
        "events": job.events[after:],
        "next": len(job.events),
        "done": job.done,
    }


def main() -> None:
    host = os.environ.get("WEB_HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run(
        "web_server:app",
        host=host,
        port=port,
        proxy_headers=True,
        forwarded_allow_ips=os.environ.get("FORWARDED_ALLOW_IPS", "127.0.0.1"),
    )


if __name__ == "__main__":
    main()
