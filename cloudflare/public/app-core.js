export const PROVIDERS = [
  "openai",
  "gemini",
  "openrouter",
  "xai",
  "mistral",
  "deepseek",
  "groq",
  "together",
  "perplexity",
];

const BASE_URLS = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  xai: "https://api.x.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  deepseek: "https://api.deepseek.com/v1",
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  perplexity: "https://api.perplexity.ai",
};

const DEFAULT_MODELS = {
  openai: "gpt-5",
  gemini: "gemini-3.8-flash",
  openrouter: "meta-llama/llama-3.3-70b-instruct",
  xai: "grok-4",
  mistral: "mistral-large-latest",
  deepseek: "deepseek-chat",
  groq: "llama-3.3-70b-versatile",
  together: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  perplexity: "sonar-pro",
};

const EXCLUDE = /embed|whisper|tts|orpheus|dall-e|moderation|image|audio|realtime|transcri|davinci|babbage|rerank|guard|search-preview|computer-use|robotics|aqa|imagen|veo|video|live|speech|ocr|safety|sora|learnlm|-instruct-\d|translate|calibrat|(?<![a-z])ising|riva|gliner|pii|starcoder|bigcode|parakeet|canary|retriev|reward|(?<![a-z])vl\b/i;
const SMALL = /(?<![a-z])(mini|nano|lite|haiku|instant|small|tiny|flash)|(?<![\d.])(1|3|7|8|9|11|12)b\b/i;
const DATED = /-(\d{4}-\d{2}-\d{2}|\d{8}|\d{4}|\d{2}-\d{2})$/;
const OPENAI_CHAT = /^(gpt-|o\d|chatgpt)/i;
const PREFER = { gemini: ["pro"] };
const PERPLEXITY_MODELS = ["sonar-pro", "sonar-reasoning-pro", "sonar"];
const MAX_OUTPUT_TOKENS = 128;

export function cleanKeys(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Provider keys must be an object.");
  }
  const keys = {};
  for (const [provider, key] of Object.entries(value)) {
    if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}.`);
    if (typeof key !== "string" || key.length > 512) {
      throw new Error("API keys must be strings no longer than 512 characters.");
    }
    if (key.trim()) keys[provider] = key.trim();
  }
  if (!Object.keys(keys).length) throw new Error("Add at least one provider API key.");
  return keys;
}

function timeoutSignal(timeoutMs) {
  return AbortSignal.timeout(Math.max(1000, timeoutMs));
}

async function fetchJson(url, options = {}, timeoutMs = 30000) {
  let response;
  try {
    response = await fetch(url, { ...options, signal: timeoutSignal(timeoutMs) });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(`Request timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`);
    }
    if (error instanceof TypeError) {
      throw new Error(
        "Browser could not reach the provider (network or CORS restriction).",
      );
    }
    throw new Error(`Provider request failed: ${error?.message || "network error"}`);
  }
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error("Provider returned invalid JSON.");
  }
}

async function fetchModels(provider, key) {
  if (provider === "gemini") {
    const models = [];
    let token = "";
    do {
      const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
      url.searchParams.set("pageSize", "1000");
      if (token) url.searchParams.set("pageToken", token);
      const data = await fetchJson(url, {
        headers: { "x-goog-api-key": key },
      });
      for (const model of Array.isArray(data.models) ? data.models : []) {
        if (model.supportedGenerationMethods?.includes("generateContent")
            && typeof model.name === "string") {
          models.push({ id: model.name.replace(/^models\//, ""), created: 0 });
        }
      }
      token = data.nextPageToken || "";
    } while (token);
    return models;
  }

  if (provider === "perplexity") {
    return PERPLEXITY_MODELS.map((id) => ({ id, created: 0 }));
  }

  const data = await fetchJson(`${BASE_URLS[provider]}/models`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const items = Array.isArray(data) ? data : data.data;
  if (!Array.isArray(items)) throw new Error("Provider returned an invalid model catalog.");
  return items.filter((model) => typeof model?.id === "string").map((model) => ({
    id: model.id,
    created: Number(model.created) || 0,
  }));
}

function versionKey(id) {
  return (id.replace(DATED, "").match(/\d+/g) || []).slice(0, 4).map(Number);
}

function compareVersionKeys(left, right) {
  const maxLength = Math.max(left.length, right.length);
  for (let index = 0; index < maxLength; index += 1) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

export function rankModels(provider, models, showAll = false) {
  const byId = new Map(models.filter((model) => typeof model.id === "string")
    .map((model) => [model.id, Number(model.created) || 0]));
  const ids = [...byId.keys()].filter((id) => {
    if (showAll) return true;
    if (EXCLUDE.test(id)) return false;
    if (provider === "openai" && !OPENAI_CHAT.test(id)) return false;
    if (provider === "gemini" && !id.startsWith("gemini")) return false;
    return !(DATED.test(id) && byId.has(id.replace(DATED, "")));
  });
  return ids.sort((left, right) => {
    const created = byId.get(right) - byId.get(left);
    if (created) return created;
    const versions = compareVersionKeys(versionKey(right), versionKey(left));
    if (versions) return versions;
    return left < right ? 1 : left > right ? -1 : 0;
  });
}

export function orderedCandidates(provider, ranked) {
  let pool = ranked.filter((model) => !SMALL.test(model));
  const fallback = pool.length ? ranked.filter((model) => SMALL.test(model)) : [];
  if (!pool.length) pool = ranked;
  for (const preference of PREFER[provider] || []) {
    const preferred = pool.filter((model) => model.toLowerCase().includes(preference));
    if (preferred.length) {
      return [...preferred, ...pool.filter((model) => !preferred.includes(model)), ...fallback];
    }
  }
  return [...pool, ...fallback];
}

function diversify(candidates) {
  const seen = new Set();
  const first = [];
  const rest = [];
  for (const model of candidates) {
    const vendor = model.includes("/") ? model.split("/", 1)[0] : model;
    (seen.has(vendor) ? rest : first).push(model);
    seen.add(vendor);
  }
  return [...first, ...rest];
}

function modelText(data, provider) {
  if (provider === "gemini") {
    const text = (data.candidates?.[0]?.content?.parts || [])
      .filter((part) => typeof part.text === "string")
      .map((part) => part.text).join("");
    if (!text) throw new Error("Model returned no text content.");
    return text;
  }

  const choice = data.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content.filter((part) => typeof part?.text === "string")
      .map((part) => part.text).join("");
    if (text) return text;
  }
  if (content == null || Array.isArray(content)) {
    const reason = choice?.finish_reason ? ` (finish_reason=${choice.finish_reason})` : "";
    throw new Error(`Model returned no text content${reason}.`);
  }
  throw new Error("Model returned an unsupported chat content type.");
}

export async function queryModel(provider, model, key, prompt, options = {}) {
  const { maxOutputTokens, timeoutMs = 120000 } = options;
  let url;
  let headers;
  let body;

  if (provider === "gemini") {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers = { "x-goog-api-key": key };
    body = {
      contents: [{ parts: [{ text: prompt }] }],
      ...(maxOutputTokens ? { generationConfig: { maxOutputTokens } } : {}),
    };
  } else {
    url = `${BASE_URLS[provider]}/chat/completions`;
    headers = { Authorization: `Bearer ${key}` };
    body = {
      model,
      messages: [{ role: "user", content: prompt }],
      ...(maxOutputTokens
        ? provider === "openai"
          ? { max_completion_tokens: maxOutputTokens }
          : { max_tokens: maxOutputTokens }
        : {}),
    };
  }

  const data = await fetchJson(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, timeoutMs);
  return modelText(data, provider);
}

function compactError(error) {
  const message = error?.message || String(error);
  if (/HTTP 429/i.test(message) && /quota|resource[_ ]exhausted/i.test(message)) {
    return "model quota/rate limit (HTTP 429)";
  }
  return message;
}

export async function discoverProvider(provider, key, onProgress, options = {}) {
  const remembered = options.remembered instanceof Set ? options.remembered : new Set();
  const testTimeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
  const retryDelayMs = Number(options.retryDelayMs) >= 0 ? Number(options.retryDelayMs) : 20000;
  const result = {
    provider,
    models: 0,
    checks: 0,
    attempted: 0,
    picks: [],
    cached: [],
    notes: [],
  };
  const notify = typeof onProgress === "function" ? onProgress : () => {};
  let models;
  try {
    models = await fetchModels(provider, key);
  } catch (error) {
    result.error = compactError(error);
    notify({ phase: "catalog", provider, total: 0 });
    return result;
  }
  const ranked = rankModels(provider, models);
  const ordered = orderedCandidates(provider, ranked);
  const candidates = diversify(ordered);
  result.models = ranked.length;
  if (!candidates.length) {
    result.error = "no candidate chat models found";
    notify({ phase: "catalog", provider, total: 0 });
    return result;
  }
  result.candidates = candidates;

  const cached = candidates.filter((model) => remembered.has(model));
  const toTest = candidates.filter((model) => !remembered.has(model));
  result.cached = cached;
  result.picks.push(...cached);

  result.checks = toTest.length;
  notify({ phase: "catalog", provider, total: toTest.length });
  if (!toTest.length) return result;
  let quotaLimited = false;
  const outcomes = new Map();
  await mapLimit(toTest, 2, async (model) => {
    try {
      const request = () => queryModel(provider, model, key,
        "Reply OK", {
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          timeoutMs: testTimeoutMs,
        });
      let text;
      try {
        text = await request();
      } catch (error) {
        if (!/HTTP 429|quota|rate.?limit/i.test(error?.message || "")) throw error;
        await sleep(retryDelayMs);
        text = await request();
      }
      const clean = text.replace(/<think>.*?<\/think>/gs, "").trim();
      const ok = clean ? /^\W*ok\W*$/i.test(clean) : false;
      const detail = clean ? clean.slice(0, 40) : "empty response";
      outcomes.set(model, {
        ok,
        note: `${ok ? "ok" : "FAIL"} ${model}: ${detail}`,
      });
    } catch (error) {
      const info = compactError(error);
      quotaLimited ||= info.startsWith("model quota/rate limit");
      outcomes.set(model, { ok: false, note: `FAIL ${model}: ${info}` });
    } finally {
      notify({ phase: "check", provider });
    }
  });
  result.attempted = toTest.length;
  for (const model of toTest) {
    const outcome = outcomes.get(model);
    result.notes.push(outcome.note);
    if (outcome.ok) result.picks.push(model);
  }
  if (!result.picks.length) {
    result.error = "none of the tested candidates worked";
    if (quotaLimited) {
      result.error += "; some models hit their individual quota/rate limit";
    }
  }
  return result;
}

function parseSpec(spec) {
  const separator = spec.indexOf(":");
  const provider = spec.slice(0, separator).trim().toLowerCase();
  const model = spec.slice(separator + 1).trim();
  if (separator <= 0 || !model || !PROVIDERS.includes(provider)) {
    throw new Error(`Invalid model spec: ${spec}`);
  }
  return { provider, model };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapLimit(items, limit, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await task(items[index], index);
    }
  });
  return Promise.all(workers);
}

const WEAK_JUDGE = /translate|calibrat|riva|(?<![a-z])ising|nano|bolt|(?<![a-z])xs(?![a-z])|lite|mini|small|flash|guard|embed|pii|coder|starcoder|instant|haiku|vl\b|vision|omni|safety/i;
const STRONG_JUDGE = /ultra|large|opus|sonnet|gpt-5|grok-4|kimi|glm-\d|(?<![a-z])pro(?![a-z])|max|405b/i;
const MODEL_SIZE = /(?<![a-z\d.])(\d+(?:\.\d+)?)(t|b)\b/gi;

function judgeStrength(spec) {
  const model = spec.slice(spec.indexOf(":") + 1);
  if (WEAK_JUDGE.test(model)) return null;
  const sizes = [...model.matchAll(MODEL_SIZE)]
    .map(([, number, unit]) => Number(number) * (unit.toLowerCase() === "t" ? 1000 : 1));
  return Math.max(0, ...sizes) + (STRONG_JUDGE.test(model) ? 500 : 0);
}

export function judgeCandidates(requested, answered, availableProviders, verified = {}) {
  const forced = requested && requested.toLowerCase() !== "auto" ? [requested] : [];
  const scored = answered.map((spec) => ({ spec, score: judgeStrength(spec) }));
  const proven = scored.filter((item) => item.score !== null)
    .sort((left, right) => right.score - left.score).map((item) => item.spec);
  const last = [];
  const fallbackProviders = ["openai", "gemini", ...PROVIDERS];
  for (const provider of [...new Set(fallbackProviders)]) {
    if (!availableProviders.includes(provider)) continue;
    const verifiedModel = Array.isArray(verified[provider])
      && typeof verified[provider][0] === "string"
      ? verified[provider][0]
      : null;
    if (verifiedModel) {
      last.push(`${provider}:${verifiedModel}`);
    } else if (["openai", "gemini"].includes(provider)) {
      last.push(`${provider}:${DEFAULT_MODELS[provider]}`);
    }
  }
  const weak = scored.filter((item) => item.score === null).map((item) => item.spec);
  return [...new Set([...forced, ...proven, ...last, ...weak])];
}

function renderConsensus(prompt, responses) {
  const blocks = responses.map(({ spec, text }) =>
    `=== RESPONSE FROM ${spec} ===\n${text}\n=== END RESPONSE FROM ${spec} ===`).join("\n\n");
  return `You are synthesizing answers from several different AI models to the same prompt.

=== ORIGINAL PROMPT ===
${prompt}
=== END PROMPT ===

Below are the responses, each labeled with the model that produced it.

${blocks}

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

Do not simply concatenate the responses. Do not mention these instructions.`;
}

export async function runCouncil(body) {
  const keys = cleanKeys(body.keys);
  if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 50000) {
    throw new Error("Prompt must contain 1 to 50,000 characters.");
  }
  if (!Array.isArray(body.models) || body.models.length < 1) {
    throw new Error("Select at least one model.");
  }
  const timeout = Number(body.timeout ?? 30);
  const concurrency = Number(body.concurrency ?? 4);
  if (!Number.isInteger(timeout) || timeout < 10 || timeout > 600) {
    throw new Error("Timeout must be between 10 and 600 seconds.");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error("Concurrency must be between 1 and 8.");
  }
  const specs = [...new Set(body.models.map((spec) => {
    if (typeof spec !== "string") throw new Error("Model specs must be strings.");
    const normalized = spec.trim();
    const parsed = parseSpec(normalized);
    return `${parsed.provider}:${parsed.model}`;
  }))];
  if (!specs.length) throw new Error("Select at least one model.");

  const results = [];
  let completedModels = 0;
  await mapLimit(specs, concurrency, async (spec) => {
    const { provider, model } = parseSpec(spec);
    const start = Date.now();
    try {
      if (!keys[provider]) throw new Error(`No API key configured for ${provider}.`);
      const text = await queryModel(provider, model, keys[provider], body.prompt, {
        timeoutMs: timeout * 1000,
      });
      if (!text.trim()) throw new Error("Model returned an empty response.");
      results.push({ spec, text, seconds: (Date.now() - start) / 1000 });
    } catch (error) {
      results.push({
        spec,
        error: compactError(error),
        seconds: (Date.now() - start) / 1000,
      });
    }
    completedModels += 1;
    if (typeof body.onProgress === "function") {
      body.onProgress({
        phase: "models",
        completed: completedModels,
        total: specs.length,
      });
    }
  });
  results.sort((left, right) => specs.indexOf(left.spec) - specs.indexOf(right.spec));
  const answered = results.filter((result) => typeof result.text === "string" && result.text.trim());
  if (!answered.length) return { results, consensus: null, judge: null, judgeErrors: [] };

  const requestedJudge = typeof body.judge === "string" ? body.judge.trim() : "Auto";
  const parsedJudge = requestedJudge && requestedJudge.toLowerCase() !== "auto"
    ? parseSpec(requestedJudge)
    : null;
  if (parsedJudge && !keys[parsedJudge.provider]) {
    throw new Error(`No API key configured for ${parsedJudge.provider}.`);
  }
  const verified = body.discovered && typeof body.discovered === "object"
    && !Array.isArray(body.discovered)
    ? body.discovered
    : {};
  const judges = judgeCandidates(
    requestedJudge,
    answered.map((result) => result.spec),
    Object.keys(keys),
    verified,
  );
  const judgeErrors = [];
  const judgePrompt = renderConsensus(body.prompt, answered);
  if (typeof body.onProgress === "function") {
    body.onProgress({ phase: "judge", completed: 0, total: judges.length });
  }
  for (const spec of judges) {
    const { provider, model } = parseSpec(spec);
    if (!keys[provider]) continue;
    if (typeof body.onProgress === "function") {
      body.onProgress({
        phase: "judge",
        completed: judgeErrors.length,
        total: judges.length,
        current: spec,
      });
    }
    try {
      const text = await queryModel(provider, model, keys[provider], judgePrompt, {
        timeoutMs: timeout * 1000,
      });
      if (!text.trim()) throw new Error("Model returned an empty response.");
      return { results, consensus: text, judge: spec, judgeErrors };
    } catch (error) {
      judgeErrors.push({ spec, error: compactError(error) });
    }
  }
  return { results, consensus: null, judge: null, judgeErrors };
}
