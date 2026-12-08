import asyncio
import os
import unittest
from unittest.mock import patch

import httpx

import providers
import web_server


class WebServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        web_server._sessions.clear()
        web_server._jobs.clear()
        web_server._login_failures.clear()
        self.environment = patch.dict(os.environ, {
            "WEB_PASSWORD": "test-only-password",
            "WEB_COOKIE_SECURE": "0",
        })
        self.environment.start()
        self.transport = httpx.ASGITransport(app=web_server.app)
        self.client = httpx.AsyncClient(
            transport=self.transport, base_url="http://test")

    async def asyncTearDown(self):
        await self.client.aclose()
        self.environment.stop()
        web_server._sessions.clear()
        web_server._jobs.clear()

    async def login(self):
        return await self.client.post(
            "/api/login", json={"password": "test-only-password"})

    async def test_keys_are_session_scoped_and_never_returned(self):
        self.assertEqual((await self.client.get("/api/session")).status_code, 401)
        self.assertEqual((await self.login()).status_code, 200)

        saved = await self.client.post(
            "/api/keys", json={"keys": {"gemini": "private-test-key"}})
        self.assertEqual(saved.json()["configured"], ["gemini"])
        session = (await self.client.get("/api/session")).json()
        self.assertEqual(session["configured"], ["gemini"])
        self.assertNotIn("private-test-key", str(session))

        with providers.key_scope({"gemini": "private-test-key"}):
            self.assertEqual(providers.get_key("gemini"), "private-test-key")
            self.assertIsNone(providers.get_key("openai"))

        async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=web_server.app),
                base_url="http://test") as other_client:
            await other_client.post(
                "/api/login", json={"password": "test-only-password"})
            other_session = (await other_client.get("/api/session")).json()
            self.assertEqual(other_session["configured"], [])

        self.assertEqual((await self.client.post("/api/logout")).status_code, 200)
        self.assertEqual((await self.client.get("/api/session")).status_code, 401)

    async def test_run_uses_session_key_and_returns_events(self):
        await self.login()
        await self.client.post("/api/keys", json={"keys": {"gemini": "session-key"}})
        seen_keys = []

        async def fake_run_council(**kwargs):
            seen_keys.append(providers.get_key("gemini"))
            kwargs["emit"]("consensus", judge="gemini:test", text="safe output")

        with patch.object(web_server.engine, "run_council", fake_run_council):
            response = await self.client.post("/api/run", json={
                "prompt": "test prompt",
                "models": ["gemini:test"],
                "judge": "Auto",
            })
            self.assertEqual(response.status_code, 200)
            job_id = response.json()["job_id"]
            state = None
            for _ in range(20):
                state = (await self.client.get(f"/api/jobs/{job_id}")).json()
                if state["done"]:
                    break
                await asyncio.sleep(0.01)

        self.assertTrue(state["done"])
        self.assertEqual(seen_keys, ["session-key"])
        self.assertEqual(state["events"][0]["text"], "safe output")

    async def test_discovery_reports_candidate_progress(self):
        await self.login()
        await self.client.post("/api/keys", json={"keys": {"gemini": "session-key"}})

        async def fake_process(client, provider, show_all, do_verify, per,
                               progress=None, verify_mode=None):
            self.assertEqual(verify_mode, "catalog")
            progress("provider_started", provider=provider)
            progress("provider_ready", provider=provider, models=60, checks=1)
            progress("candidate_done", provider=provider, model="gemini:test",
                     ok=True, checks=1)
            progress("provider_done", provider=provider, checks=1, attempted=1)
            return {"provider": provider, "picks": ["test"], "notes": []}

        with patch.object(web_server.discover_models, "process", fake_process):
            response = await self.client.post("/api/discover", json={
                "per_provider": 1,
                "verify_mode": "catalog",
            })
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["providers_total"], 1)
            job_id = response.json()["job_id"]
            state = None
            for _ in range(20):
                state = (await self.client.get(f"/api/jobs/{job_id}")).json()
                if state["done"]:
                    break
                await asyncio.sleep(0.01)

        progress = [e for e in state["events"] if e["kind"] == "discover_progress"]
        self.assertTrue(any(e["event"] == "candidate_done" for e in progress))
        self.assertTrue(any(e["kind"] == "discover_result" for e in state["events"]))

    async def test_login_requires_configured_password(self):
        os.environ.pop("WEB_PASSWORD")
        response = await self.client.post(
            "/api/login", json={"password": "anything"})
        self.assertEqual(response.status_code, 503)
        os.environ["WEB_PASSWORD"] = "short"
        response = await self.client.post(
            "/api/login", json={"password": "short"})
        self.assertEqual(response.status_code, 503)
        os.environ["WEB_PASSWORD"] = "1234567"
        response = await self.client.post(
            "/api/login", json={"password": "1234567"})
        self.assertEqual(response.status_code, 200)


if __name__ == "__main__":
    unittest.main()
