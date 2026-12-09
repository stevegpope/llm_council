import assert from "node:assert/strict";
import test from "node:test";

import {
  PROVIDERS,
  cleanKeys,
  discoverProvider,
  orderedCandidates,
  queryModel,
  rankModels,
  runCouncil,
} from "../public/app-core.js";

test("unsupported browser-CORS providers are not offered or accepted", () => {
  assert.equal(PROVIDERS.includes("nvidia"), false);
  assert.equal(PROVIDERS.includes("anthropic"), false);
  assert.throws(() => cleanKeys({ nvidia: "test-key" }), /Unknown provider: nvidia/);
  assert.throws(() => cleanKeys({ anthropic: "test-key" }), /Unknown provider: anthropic/);
});

test("OpenRouter ranking keeps free routes and prefers newest model IDs", () => {
  const ranked = rankModels("openrouter", [
    { id: "qwen/qwen3:free", created: 1 },
    { id: "google/gemini-3.1-pro-preview", created: 2 },
    { id: "vendor/embedding-model", created: 3 },
  ]);
  assert.deepEqual(ranked, [
    "google/gemini-3.1-pro-preview",
    "qwen/qwen3:free",
  ]);
});

test("small models remain after regular model candidates", () => {
  assert.deepEqual(
    orderedCandidates("gemini", ["gemini-4-flash", "gemini-3.1-pro-preview"]),
    ["gemini-3.1-pro-preview", "gemini-4-flash"],
  );
});

test("catalog discovery uses the provider catalog without generation calls", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method || "GET" });
    return new Response(JSON.stringify({
      data: [
        { id: "google/gemini-3.1-pro-preview", created: 20 },
        { id: "qwen/qwen3:free", created: 10 },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await discoverProvider("openrouter", "test-key", "catalog");
    assert.deepEqual(result.picks, [
      "google/gemini-3.1-pro-preview",
      "qwen/qwen3:free",
    ]);
    assert.deepEqual(result.candidates, result.picks);
    assert.equal(result.verification, "catalog");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("live discovery lists all candidates while testing a bounded sample", async () => {
  const originalFetch = globalThis.fetch;
  const catalog = Array.from({ length: 16 }, (_, index) => ({
    id: `vendor/model-${index + 1}`,
    created: 16 - index,
  }));
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") {
      return new Response("model unavailable", { status: 404 });
    }
    return new Response(JSON.stringify({ data: catalog }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const result = await discoverProvider("openrouter", "test-key", "test");
    assert.equal(result.candidates.length, 16);
    assert.equal(result.picks.length, 0);
    assert.equal(result.attempted, 6);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("council runs more than 12 selected models", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("model unavailable", { status: 404 });
  try {
    const result = await runCouncil({
      keys: { openrouter: "test-key" },
      prompt: "Reply OK",
      models: Array.from({ length: 13 }, (_, index) => `openrouter:model-${index + 1}`),
      timeout: 10,
      concurrency: 4,
    });
    assert.equal(result.results.length, 13);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a model without its provider key is returned as a model failure", async () => {
  const progress = [];
  const result = await runCouncil({
    keys: { openai: "test-key" },
    prompt: "Reply OK",
    models: ["openrouter:missing-key-model"],
    timeout: 10,
    concurrency: 1,
    onProgress: (update) => progress.push(update),
  });
  assert.equal(result.results.length, 1);
  assert.match(result.results[0].error, /No API key configured for openrouter/);
  assert.deepEqual(progress, [{ phase: "models", completed: 1, total: 1 }]);
});

test("model errors preserve the full provider response and acceptance URL", async () => {
  const originalFetch = globalThis.fetch;
  const acceptanceUrl = `https://console.groq.com/organizations/${"a".repeat(500)}/terms`;
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      error: { message: `This model requires terms acceptance at ${acceptanceUrl}` },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  );
  try {
    const result = await runCouncil({
      keys: { groq: "test-key" },
      prompt: "Reply OK",
      models: ["groq:canopylabs/orpheus-v1-english"],
      timeout: 10,
      concurrency: 1,
    });
    assert.ok(result.results[0].error.includes(acceptanceUrl));
    assert.ok(result.results[0].error.length > 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("missing OpenRouter text content returns a useful error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{
      message: { content: null },
      finish_reason: "tool_calls",
    }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    await assert.rejects(
      queryModel(
        "openrouter",
        "~recursive/flint-latest:free",
        "test-key",
        "Reply OK",
      ),
      /no text content \(finish_reason=tool_calls\)/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
