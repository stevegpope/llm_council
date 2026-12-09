import assert from "node:assert/strict";
import test from "node:test";

import {
  PROVIDERS,
  cleanKeys,
  discoverProvider,
  judgeCandidates,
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

test("discovery tests every candidate and only returns passing models", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const progress = [];
  const candidates = Array.from({ length: 8 }, (_, index) => ({
    id: `vendor/model-${index + 1}`,
    created: 8 - index,
  }));
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method || "GET" });
    if (options.method === "POST") {
      const request = JSON.parse(options.body);
      assert.equal(request.messages[0].content, "Reply OK");
      assert.equal(request.max_tokens, 128);
      if (request.model === "vendor/model-8") {
        return new Response("model unavailable", { status: 404 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "OK" } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: candidates }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const result = await discoverProvider("openrouter", "test-key", (update) => {
      progress.push(update);
    });
    assert.deepEqual(result.candidates, [
      "vendor/model-1",
      "vendor/model-2",
      "vendor/model-3",
      "vendor/model-4",
      "vendor/model-5",
      "vendor/model-6",
      "vendor/model-7",
      "vendor/model-8",
    ]);
    assert.deepEqual(result.picks, result.candidates.slice(0, 7));
    assert.equal(result.attempted, 8);
    assert.equal(calls.filter((call) => call.method === "GET").length, 1);
    assert.equal(calls.filter((call) => call.method === "POST").length, 8);
    assert.deepEqual(progress[0], {
      phase: "catalog",
      provider: "openrouter",
      total: 8,
    });
    assert.equal(progress.filter((update) => update.phase === "check").length, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discovery lists and tests every candidate even when calls fail", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const catalog = Array.from({ length: 16 }, (_, index) => ({
    id: `vendor/model-${index + 1}`,
    created: 16 - index,
  }));
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method || "GET" });
    if (options.method === "POST") {
      return new Response("model unavailable", { status: 404 });
    }
    return new Response(JSON.stringify({ data: catalog }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const result = await discoverProvider("openrouter", "test-key");
    assert.equal(result.candidates.length, 16);
    assert.equal(result.picks.length, 0);
    assert.equal(result.attempted, 16);
    assert.equal(calls.filter((call) => call.method === "POST").length, 16);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("judge fallbacks prefer discovered models over built-in defaults", () => {
  const judges = judgeCandidates(
    "Auto",
    ["openrouter:vendor/model-1"],
    ["openai", "gemini", "openrouter"],
    {
      gemini: ["gemini-3.8-flash"],
      openrouter: ["vendor/top-model"],
    },
  );
  assert.ok(judges.includes("gemini:gemini-3.8-flash"));
  assert.ok(judges.includes("openrouter:vendor/top-model"));
  assert.ok(!judges.includes("gemini:gemini-2.5-pro"));
  assert.ok(judges.includes("openai:gpt-5"));
});

test("discovery reports empty model responses clearly", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") {
      return new Response(JSON.stringify({
        choices: [{ message: { content: "" } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      data: [{ id: "vendor/reasoning-model", created: 1 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await discoverProvider("openrouter", "test-key");
    assert.equal(result.picks.length, 0);
    assert.ok(result.notes[0].includes("empty response"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discovery retries rate-limited models once", async () => {
  const originalFetch = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") {
      posts += 1;
      if (posts === 1) {
        return new Response('{"error":{"message":"rate limit exceeded"}}',
          { status: 429, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: "OK" } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      data: [{ id: "vendor/model-1", created: 1 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await discoverProvider("openrouter", "test-key", undefined,
      { retryDelayMs: 1 });
    assert.deepEqual(result.picks, ["vendor/model-1"]);
    assert.equal(posts, 2);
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
