import unittest
from unittest.mock import AsyncMock, patch

import discover_models
import httpx
import providers


class RankModelsTests(unittest.TestCase):
    def test_openrouter_includes_other_vendors_and_free_routes(self):
        models = [
            ("google/gemma-3-27b-it", 10),
            ("microsoft/phi-4", 9),
            ("qwen/qwen3:free", 8),
        ]

        self.assertCountEqual(
            discover_models.rank("openrouter", models, show_all=False),
            [model for model, _ in models],
        )

    def test_openrouter_keeps_chat_families_filtered_by_name_before(self):
        models = [
            ("openai/gpt-5-codex", 10),
            ("google/gemini-deep-research", 9),
            ("google/gemma-3-27b-it", 8),
            ("meta-llama/llama-4-vision", 7),
        ]

        self.assertCountEqual(
            discover_models.rank("openrouter", models, show_all=False),
            [model for model, _ in models],
        )

    def test_equal_rank_models_have_deterministic_order(self):
        models = [("vendor/z-model", 10), ("vendor/a-model", 10)]

        self.assertEqual(
            discover_models.rank("openrouter", models, show_all=False),
            discover_models.rank("openrouter", list(reversed(models)), show_all=False),
        )


class DiscoveryQuotaTests(unittest.IsolatedAsyncioTestCase):
    async def test_live_verification_caps_generation_output(self):
        with patch("discover_models.providers.query", new_callable=AsyncMock) as query:
            query.return_value = "OK"
            result = await discover_models.verify(object(), "gemini:gemini-4-flash")

        self.assertEqual(result, (True, "OK"))
        query.assert_awaited_once_with(
            unittest.mock.ANY,
            "gemini:gemini-4-flash",
            "Reply with exactly the word: OK",
            max_output_tokens=discover_models.VERIFY_OUTPUT_TOKENS,
        )

    async def test_live_verification_handles_missing_text_response(self):
        with patch("discover_models.providers.query", new_callable=AsyncMock) as query:
            query.return_value = None
            result = await discover_models.verify(
                object(), "openrouter:~recursive/flint-latest:free")

        self.assertEqual(result, (False, "model returned no text content"))

    async def test_query_reports_missing_openrouter_text_content(self):
        response = {
            "choices": [{
                "message": {"content": None},
                "finish_reason": "tool_calls",
            }],
        }
        async with httpx.AsyncClient() as client:
            with patch("providers.get_key", return_value="key"), \
                    patch("providers._post", new_callable=AsyncMock) as post:
                post.return_value = response
                with self.assertRaisesRegex(
                        RuntimeError, "no text content.*tool_calls"):
                    await providers.query(
                        client,
                        "openrouter:~recursive/flint-latest:free",
                        "Reply OK",
                    )

    async def test_catalog_mode_does_not_make_generation_calls(self):
        events = []
        with patch("discover_models.fetch_models", new_callable=AsyncMock) as fetch, \
                patch("discover_models.verify", new_callable=AsyncMock) as verify:
            fetch.return_value = [("gemini-4-hydrogen", 100), ("gemini-4-flash", 90)]
            result = await discover_models.process(
                object(),
                "gemini",
                show_all=False,
                do_verify=False,
                verify_mode="catalog",
                progress=lambda event, **details: events.append((event, details)),
            )

        verify.assert_not_awaited()
        self.assertEqual(result["verification"], "catalog")
        self.assertEqual(result["picks"], ["gemini-4-hydrogen"])
        self.assertIn("live generation and quota not tested", result["notes"][0])
        self.assertTrue(any(event == "candidate_done" for event, _ in events))

    async def test_output_limits_use_provider_specific_request_fields(self):
        cases = [
            ("anthropic:test", {"content": [{"type": "text", "text": "OK"}]},
             "max_tokens"),
            ("gemini:test", {
                "candidates": [{"content": {"parts": [{"text": "OK"}]}}],
            }, "generationConfig.maxOutputTokens"),
            ("openai:test", {"choices": [{"message": {"content": "OK"}}]},
             "max_completion_tokens"),
            ("groq:test", {"choices": [{"message": {"content": "OK"}}]},
             "max_tokens"),
        ]
        async with httpx.AsyncClient() as client:
            for spec, response, field in cases:
                with self.subTest(provider=spec.split(":")[0]):
                    with patch("providers.get_key", return_value="key"), \
                            patch("providers._post", new_callable=AsyncMock) as post:
                        post.return_value = response
                        await providers.query(
                            client, spec, "Reply OK", max_output_tokens=8)

                    body = post.await_args.args[3]
                    if field.startswith("generationConfig."):
                        self.assertEqual(body["generationConfig"]["maxOutputTokens"], 8)
                    else:
                        self.assertEqual(body[field], 8)

    async def test_process_reports_candidate_progress(self):
        events = []
        with patch("discover_models.fetch_models", new_callable=AsyncMock) as fetch, \
                patch("discover_models.verify", new_callable=AsyncMock) as verify:
            fetch.return_value = [("gemini-4-hydrogen", 100)]
            verify.return_value = (True, "OK")

            result = await discover_models.process(
                object(),
                "gemini",
                show_all=False,
                do_verify=True,
                progress=lambda event, **details: events.append((event, details)),
            )

        self.assertEqual(result["picks"], ["gemini-4-hydrogen"])
        self.assertEqual(events[1], (
            "provider_ready", {"provider": "gemini", "models": 1, "checks": 1}))
        self.assertEqual(events[-1], (
            "provider_done", {"provider": "gemini", "checks": 1, "attempted": 1}))

    async def test_quota_limited_models_are_skipped_for_other_candidates(self):
        models = [
            ("gemini-3.1-pro-preview-customtools", 10),
            ("gemini-3.1-pro-preview", 9),
            ("gemini-2.5-pro", 8),
            ("gemini-3.8-flash", 7),
            ("gemini-3.1-flash-lite", 6),
        ]
        with patch("discover_models.fetch_models", new_callable=AsyncMock) as fetch, \
                patch("discover_models.verify", new_callable=AsyncMock) as verify:
            fetch.return_value = models
            verify.side_effect = [
                (False, "model quota/rate limit (HTTP 429)"),
                (False, "model quota/rate limit (HTTP 429)"),
                (False, "HTTP 404: unavailable"),
                (False, "model quota/rate limit (HTTP 429)"),
                (True, "OK"),
            ]

            result = await discover_models.process(
                object(), "gemini", show_all=False, do_verify=True)

        self.assertEqual(verify.await_count, 5)
        self.assertEqual(result["picks"], ["gemini-3.1-flash-lite"])

    async def test_quota_429_is_not_retried(self):
        calls = 0

        def respond(request):
            nonlocal calls
            calls += 1
            return httpx.Response(
                429,
                json={"error": {"message": "You exceeded your current quota"}},
                request=request,
            )

        async with httpx.AsyncClient(
                transport=httpx.MockTransport(respond)) as client:
            with self.assertRaisesRegex(RuntimeError, "HTTP 429"):
                await providers._post(client, "https://example.test", {}, {})

        self.assertEqual(calls, 1)


if __name__ == "__main__":
    unittest.main()
