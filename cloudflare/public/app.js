import {
  PROVIDERS,
  discoverProvider,
  runCouncil,
} from "./app-core.js";

const STORAGE_KEY = "llm-council-static-v1";
const DEFAULT_PROMPT = "How many 'r's are in the word strawberry?";
const $ = (id) => document.getElementById(id);

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    const keys = {};
    for (const provider of PROVIDERS) {
      if (typeof saved.keys?.[provider] === "string" && saved.keys[provider].trim()) {
        keys[provider] = saved.keys[provider];
      }
    }
    return {
      keys,
      prompt: typeof saved.prompt === "string" ? saved.prompt : DEFAULT_PROMPT,
      models: Array.isArray(saved.models) ? saved.models : [],
    };
  } catch {
    $("key-status").textContent = "Could not load saved settings from this browser.";
    return { keys: {}, prompt: DEFAULT_PROMPT, models: [] };
  }
}

const settings = readSettings();

function saveSettings(message = "Saved in this browser.") {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    $("key-status").textContent = message;
    return true;
  } catch {
    $("key-status").textContent = "Browser storage is unavailable; changes will not persist.";
    return false;
  }
}

function addResult(root, title, detail = "") {
  const card = document.createElement("article");
  card.className = "result";
  const heading = document.createElement("strong");
  heading.textContent = title;
  card.append(heading);
  if (detail) {
    const content = document.createElement("pre");
    content.textContent = detail;
    card.append(content);
  }
  root.append(card);
}

function renderProviders() {
  const root = $("providers");
  root.replaceChildren();
  const savedProviders = PROVIDERS.filter((provider) => settings.keys[provider]);
  if (!savedProviders.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No API keys saved in this browser yet.";
    root.append(empty);
    return;
  }
  for (const provider of savedProviders) {
    const row = document.createElement("div");
    row.className = "provider-row";

    const name = document.createElement("strong");
    name.textContent = provider;

    const status = document.createElement("span");
    status.className = "key-state";
    status.textContent = "Saved in this browser";
    if (provider === "anthropic" || provider === "nvidia") {
      status.textContent += " · May block browser CORS";
    }

    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "danger";
    clear.textContent = "Remove";
    clear.addEventListener("click", () => {
      delete settings.keys[provider];
      saveSettings(`${provider} key removed from this browser.`);
      renderProviders();
    });

    row.append(name, status, clear);
    root.append(row);
  }
}

function updateModelCount() {
  const options = [...$("model-options").querySelectorAll('input[type="checkbox"]')];
  const selected = options.filter((option) => option.checked).length;
  $("model-count").textContent = `${selected} of ${options.length} selected`;
  settings.models = options.map((option) => ({
    spec: option.dataset.spec,
    checked: option.checked,
  }));
  saveSettings();
}

function addModelOption(spec, checked = true) {
  const cleanSpec = spec.trim();
  if (!cleanSpec) return;
  const options = [...$("model-options").querySelectorAll('input[type="checkbox"]')];
  if (options.some((option) => option.dataset.spec === cleanSpec)) return;

  const empty = $("model-empty");
  if (empty) empty.remove();

  const label = document.createElement("label");
  label.className = "model-option";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = checked;
  checkbox.dataset.spec = cleanSpec;
  checkbox.addEventListener("change", updateModelCount);
  const name = document.createElement("span");
  name.textContent = cleanSpec;
  label.append(checkbox, name);
  $("model-options").append(label);
  updateModelCount();
}

function renderDiscoveryResult(result) {
  const label = result.verification === "catalog"
    ? "catalog-listed picks"
    : result.verification === "test" ? "test-verified picks" : "ranked picks";
  addResult(
    $("discoveries"),
    `${result.provider}: ${result.error || label}`,
    [...(result.notes || []), `${result.models} models listed`].join("\n"),
  );
  for (const model of result.picks || []) {
    addModelOption(`${result.provider}:${model}`);
  }
}

function selectedSpecs() {
  return [...$("model-options").querySelectorAll('input[type="checkbox"]:checked')]
    .map((option) => option.dataset.spec);
}

async function discover() {
  const keys = { ...settings.keys };
  if (!Object.keys(keys).length) {
    $("discover-status").textContent = "Save at least one provider API key first.";
    return;
  }
  const button = $("discover");
  button.disabled = true;
  $("discoveries").replaceChildren();
  $("discover-status").textContent = `Fetching catalogs for ${Object.keys(keys).length} providers…`;
  try {
    const per = Number($("per-provider").value);
    if (!Number.isInteger(per) || per < 1 || per > 12) {
      throw new Error("Picks per provider must be between 1 and 12.");
    }
    const mode = $("verify-mode").value;
    const results = await Promise.all(Object.entries(keys).map(([provider, key]) =>
      discoverProvider(provider, key, per, mode)));
    results.forEach(renderDiscoveryResult);
    const count = results.reduce((total, result) => total + result.models, 0);
    $("discover-status").textContent =
      `Discovery complete · ${count} models listed across ${results.length} providers.`;
  } catch (error) {
    $("discover-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function renderRunResult(result) {
  const root = $("output");
  root.replaceChildren();
  for (const item of result.results) {
    if (item.error) addResult(root, `${item.spec} failed`, item.error);
    else addResult(root, `${item.spec} (${item.seconds.toFixed(1)}s)`, item.text);
  }
  for (const item of result.judgeErrors || []) {
    addResult(root, `Judge ${item.spec} failed`, item.error);
  }
  if (result.consensus) {
    addResult(root, `Consensus · ${result.judge}`, result.consensus);
  } else {
    addResult(root, "Consensus unavailable", "No judge returned a consensus response.");
  }
}

async function run() {
  const specs = selectedSpecs();
  if (!specs.length) {
    $("run-status").textContent = "Select at least one model to run.";
    return;
  }
  if (!settings.keys || !Object.keys(settings.keys).length) {
    $("run-status").textContent = "Save at least one provider API key first.";
    return;
  }
  const button = $("run");
  button.disabled = true;
  $("output").replaceChildren();
  $("run-status").textContent = `Running ${specs.length} models…`;
  try {
    const result = await runCouncil({
      keys: { ...settings.keys },
      prompt: $("prompt").value,
      models: specs,
      judge: $("judge").value,
      timeout: Number($("timeout").value),
      concurrency: Math.min(specs.length, 4),
    });
    renderRunResult(result);
    $("run-status").textContent = "Run complete.";
  } catch (error) {
    $("run-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

renderProviders();
for (const provider of PROVIDERS) {
  const option = document.createElement("option");
  option.value = provider;
  option.textContent = provider;
  $("key-provider").append(option);
}
$("prompt").value = settings.prompt;
for (const model of settings.models) {
  if (model && typeof model.spec === "string") addModelOption(model.spec, model.checked !== false);
}

$("add-key").addEventListener("click", () => {
  const provider = $("key-provider").value;
  const key = $("key-value").value.trim();
  if (!key) {
    $("key-status").textContent = "Paste an API key first.";
    return;
  }
  settings.keys[provider] = key;
  $("key-value").value = "";
  renderProviders();
  saveSettings(`${provider} key saved in this browser.`);
});
$("prompt").addEventListener("change", () => {
  settings.prompt = $("prompt").value;
  saveSettings("Prompt saved in this browser.");
});
$("add-model").addEventListener("click", () => {
  const spec = $("custom-model").value.trim();
  if (!spec.includes(":")) {
    $("run-status").textContent = "Enter a model spec in provider:model format.";
    return;
  }
  addModelOption(spec);
  $("custom-model").value = "";
  $("run-status").textContent = "";
});
$("discover").addEventListener("click", discover);
$("run").addEventListener("click", run);
$("clear-data").addEventListener("click", () => {
  localStorage.removeItem(STORAGE_KEY);
  window.location.reload();
});
