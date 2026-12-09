import {
  PROVIDERS,
  discoverProvider,
  runCouncil,
} from "./app-core.js";

const STORAGE_KEY = "llm-council-static-v1";
const DEFAULT_PROMPT = "How many 'r's are in the word strawberry?";
const DEFAULT_JUDGE = "Auto";
const DEFAULT_TIMEOUT = 240;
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
    const timeout = Number(saved.timeout);
    return {
      keys,
      prompt: typeof saved.prompt === "string" ? saved.prompt : DEFAULT_PROMPT,
      models: Array.isArray(saved.models) ? saved.models : [],
      judge: typeof saved.judge === "string" ? saved.judge : DEFAULT_JUDGE,
      timeout: Number.isInteger(timeout) && timeout >= 10 && timeout <= 600
        ? timeout
        : DEFAULT_TIMEOUT,
    };
  } catch {
    $("key-status").textContent = "Could not load saved settings from this browser.";
    return {
      keys: {},
      prompt: DEFAULT_PROMPT,
      models: [],
      judge: DEFAULT_JUDGE,
      timeout: DEFAULT_TIMEOUT,
    };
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

function addResult(root, title, detail = "", collapsible = false) {
  const card = document.createElement(collapsible ? "details" : "article");
  card.className = "result";
  const heading = document.createElement("strong");
  heading.textContent = title;
  if (collapsible) {
    const summary = document.createElement("summary");
    summary.append(heading);
    card.append(summary);
  } else {
    card.append(heading);
  }
  if (detail) {
    const content = document.createElement("pre");
    const urls = /https?:\/\/[^\s"'<>]+/g;
    let offset = 0;
    for (const match of detail.matchAll(urls)) {
      let url = match[0];
      while (/[),.;!?}\]]$/.test(url)) url = url.slice(0, -1);
      if (!url) continue;

      content.append(document.createTextNode(detail.slice(offset, match.index)));
      const link = document.createElement("a");
      link.className = "result-link";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = /terms|accept/i.test(detail)
        ? "Open terms acceptance page ↗"
        : url;
      link.title = url;
      content.append(link);
      offset = match.index + url.length;
    }
    content.append(document.createTextNode(detail.slice(offset)));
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
    failed: option.closest(".model-option")?.classList.contains("failed") || false,
  }));
  saveSettings();
}

function clearModelOptions() {
  const root = $("model-options");
  root.replaceChildren();
  const empty = document.createElement("p");
  empty.id = "model-empty";
  empty.className = "muted";
  empty.textContent = "Discovering new models…";
  root.append(empty);
  updateModelCount();
}

function addModelOption(spec, checked = selectedSpecs().length < 6, failed = false, before = null) {
  const cleanSpec = spec.trim();
  if (!cleanSpec) return;
  const options = [...$("model-options").querySelectorAll('input[type="checkbox"]')];
  if (options.some((option) => option.dataset.spec === cleanSpec)) return;

  const empty = $("model-empty");
  if (empty) empty.remove();

  const label = document.createElement("label");
  label.className = "model-option";
  if (failed) {
    label.classList.add("failed");
    label.title = "Discovery test or last model call failed. See discovery output or result tab for details.";
  }
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = checked;
  checkbox.dataset.spec = cleanSpec;
  checkbox.addEventListener("change", updateModelCount);
  const name = document.createElement("span");
  name.textContent = cleanSpec;
  label.append(checkbox, name);
  $("model-options").insertBefore(label, before);
  updateModelCount();
}

function renderDiscoveryResult(result) {
  const label = "live-test results";
  const listed = (result.candidates || result.picks || []).length;
  addResult(
    $("discoveries"),
    `${result.provider}: ${label}`,
    [...(result.error ? [`Warning: ${result.error}`] : []),
      ...(result.notes || []),
      `${listed} models added to the list (${result.models} catalog models found)`].join("\n"),
    true,
  );
  for (const model of result.candidates || result.picks || []) {
    const passed = result.picks.includes(model);
    addModelOption(
      `${result.provider}:${model}`,
      passed && selectedSpecs().length < 6,
      !passed,
    );
  }
}

function selectedSpecs() {
  return [...$("model-options").querySelectorAll('input[type="checkbox"]:checked')]
    .map((option) => option.dataset.spec);
}

function setModelSelection(checked) {
  for (const option of $("model-options").querySelectorAll('input[type="checkbox"]')) {
    option.checked = checked;
  }
  updateModelCount();
}

function moveFailedModelsToBottom() {
  const root = $("model-options");
  const rows = [...root.querySelectorAll(".model-option")];
  for (const row of rows.filter((item) => !item.classList.contains("failed"))) {
    root.append(row);
  }
  for (const row of rows.filter((item) => item.classList.contains("failed"))) {
    root.append(row);
  }
}

function selectFirstGoodModels(limit) {
  let selected = 0;
  for (const option of $("model-options").querySelectorAll('input[type="checkbox"]')) {
    const healthy = !option.closest(".model-option").classList.contains("failed");
    option.checked = healthy && selected < limit;
    if (option.checked) selected += 1;
  }
}

async function discover() {
  const keys = { ...settings.keys };
  if (!Object.keys(keys).length) {
    $("discover-status").textContent = "Save at least one provider API key first.";
    return;
  }
  const button = $("discover");
  button.disabled = true;
  try {
    clearModelOptions();
    $("discoveries").replaceChildren();
    const providerCount = Object.keys(keys).length;
    const progressContainer = $("discover-progress-container");
    const progress = $("discover-progress");
    const progressLabel = $("discover-progress-label");
    let catalogsLoaded = 0;
    let totalChecks = 0;
    let completedChecks = 0;
    progress.max = 1;
    progress.removeAttribute("value");
    progressLabel.textContent = "Fetching provider catalogs…";
    progressContainer.hidden = false;
    $("discover-status").textContent =
      `Discovering and testing models across ${providerCount} providers…`;
    const results = await Promise.all(Object.entries(keys).map(([provider, key]) =>
      discoverProvider(provider, key, (update) => {
        if (update.phase === "catalog") {
          catalogsLoaded += 1;
          totalChecks += update.total;
          if (catalogsLoaded === providerCount) {
            progress.max = Math.max(totalChecks, 1);
            progress.value = completedChecks;
          }
        } else if (update.phase === "check") {
          completedChecks += 1;
          if (catalogsLoaded === providerCount) {
            progress.max = Math.max(totalChecks, 1);
            progress.value = completedChecks;
          }
        }
        progressLabel.textContent = catalogsLoaded < providerCount
          ? `Catalogs: ${catalogsLoaded} of ${providerCount} providers · ${completedChecks} model checks complete`
          : `Model checks: ${completedChecks} of ${totalChecks}`;
      })));
    results.forEach(renderDiscoveryResult);
    const listed = results.reduce(
      (total, result) => total + (result.candidates || result.picks || []).length,
      0,
    );
    const catalogCount = results.reduce((total, result) => total + result.models, 0);
    $("discover-status").textContent =
      `Discovery complete · ${listed} models added from ${catalogCount} catalog models across ${results.length} providers.`;
  } catch (error) {
    $("discover-status").textContent = error.message;
  } finally {
    $("discover-progress-container").hidden = true;
    button.disabled = false;
  }
}

function renderRunResult(result) {
  const root = $("output");
  const tabs = document.createElement("div");
  tabs.className = "result-tabs";
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Run results");
  const panels = document.createElement("div");
  panels.className = "result-panels";
  const entries = [
    { label: "Consensus", consensus: true },
    ...(result.results || []).map((item) => ({
      label: item.error ? `${item.spec} · failed` : item.spec,
      spec: item.spec,
      item,
    })),
  ];

  let deselected = 0;
  let modelStateChanged = false;
  let hasFailures = false;
  for (const entry of entries) {
    if (!entry.item) continue;
    const option = [...$("model-options").querySelectorAll('input[type="checkbox"]')]
      .find((checkbox) => modelSpecKey(checkbox.dataset.spec) === modelSpecKey(entry.spec));
    if (!option) continue;
    const row = option.closest(".model-option");
    const failed = Boolean(entry.item.error);
    hasFailures ||= failed;
    if (row && row.classList.contains("failed") !== failed) modelStateChanged = true;
    if (failed) {
      row?.classList.add("failed");
      if (row) row.title = "Last model call failed. See its result tab for details.";
    } else {
      row?.classList.remove("failed");
      row?.removeAttribute("title");
    }
    if (failed && option.checked) {
      option.checked = false;
      deselected += 1;
      modelStateChanged = true;
    }
  }
  if (hasFailures) {
    moveFailedModelsToBottom();
    selectFirstGoodModels(6);
    modelStateChanged = true;
  } else {
    moveFailedModelsToBottom();
  }
  if (modelStateChanged) updateModelCount();

  const activateTab = (activeIndex) => {
    [...tabs.children].forEach((tab, index) => {
      const active = index === activeIndex;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      panels.children[index].hidden = !active;
    });
  };
  entries.forEach((entry, index) => {
    const tab = document.createElement("button");
    const panel = document.createElement("section");
    const panelId = `result-panel-${index}`;
    const tabId = `result-tab-${index}`;
    tab.type = "button";
    tab.className = entry.consensus ? "result-tab consensus-tab" : "result-tab";
    tab.id = tabId;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panelId);
    tab.setAttribute("aria-selected", "false");
    tab.tabIndex = -1;
    tab.textContent = entry.label;
    tab.addEventListener("click", () => activateTab(index));
    tab.addEventListener("keydown", (event) => {
      let nextIndex = index;
      if (event.key === "ArrowRight") nextIndex = (index + 1) % entries.length;
      else if (event.key === "ArrowLeft") nextIndex = (index - 1 + entries.length) % entries.length;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = entries.length - 1;
      else return;
      event.preventDefault();
      activateTab(nextIndex);
      tabs.children[nextIndex].focus();
    });

    panel.className = entry.consensus
      ? "result-panel consensus-panel"
      : "result-panel";
    panel.id = panelId;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tabId);
    panel.hidden = true;
    if (entry.consensus) {
      const title = result.consensus ? `Consensus · ${result.judge}` : "Consensus unavailable";
      addResult(panel, title, result.consensus || "No judge returned a consensus response.");
      for (const item of result.judgeErrors || []) {
        addResult(panel, `Judge ${item.spec} failed`, item.error);
      }
    } else if (entry.item.error) {
      addResult(panel, `${entry.spec} failed · model deselected`, entry.item.error);
    } else {
      addResult(panel, `${entry.spec} (${entry.item.seconds.toFixed(1)}s)`, entry.item.text);
    }
    tabs.append(tab);
    panels.append(panel);
  });
  root.replaceChildren(tabs, panels);
  activateTab(0);
  return deselected;
}

function modelSpecKey(spec) {
  const separator = spec.indexOf(":");
  return separator > 0
    ? `${spec.slice(0, separator).trim().toLowerCase()}:${spec.slice(separator + 1).trim()}`
    : spec.trim();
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
  const progressContainer = $("run-progress-container");
  const progress = $("run-progress");
  const progressLabel = $("run-progress-label");
  progress.max = specs.length;
  progress.value = 0;
  progressContainer.hidden = false;
  progressLabel.textContent = `Waiting for ${specs.length} model responses…`;
  try {
    const result = await runCouncil({
      keys: { ...settings.keys },
      prompt: $("prompt").value,
      models: specs,
      judge: $("judge").value,
      timeout: Number($("timeout").value),
      concurrency: Math.min(specs.length, 4),
      onProgress: (update) => {
        if (update.phase === "models") {
          progress.max = update.total;
          progress.value = update.completed;
          progressLabel.textContent =
            `Model responses: ${update.completed} of ${update.total}`;
        } else if (update.phase === "judge") {
          progress.removeAttribute("value");
          progressLabel.textContent = update.current
            ? `Building consensus · ${update.current}`
            : "Building consensus…";
        }
      },
    });
    const deselected = renderRunResult(result);
    $("run-status").textContent = deselected
      ? `Run complete · ${deselected} failed model${deselected === 1 ? "" : "s"} unchecked.`
      : "Run complete.";
  } catch (error) {
    $("run-status").textContent = error.message;
  } finally {
    button.disabled = false;
    progressContainer.hidden = true;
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
$("judge").value = settings.judge;
$("timeout").value = String(settings.timeout);
for (const model of settings.models) {
  if (model && typeof model.spec === "string") {
    addModelOption(model.spec, model.checked !== false, model.failed === true);
  }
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
$("judge").addEventListener("input", () => {
  settings.judge = $("judge").value;
  saveSettings("Judge saved in this browser.");
});
$("timeout").addEventListener("input", () => {
  const timeout = Number($("timeout").value);
  if (Number.isInteger(timeout) && timeout >= 10 && timeout <= 600) {
    settings.timeout = timeout;
    saveSettings("Timeout saved in this browser.");
  }
});
$("timeout").addEventListener("change", () => {
  const timeout = Number($("timeout").value);
  if (!Number.isInteger(timeout) || timeout < 10 || timeout > 600) {
    $("timeout").value = String(settings.timeout);
    $("run-status").textContent = "Timeout must be between 10 and 600 seconds.";
  }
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
$("select-all-models").addEventListener("click", () => setModelSelection(true));
$("select-no-models").addEventListener("click", () => setModelSelection(false));
$("run").addEventListener("click", run);
$("clear-data").addEventListener("click", () => {
  localStorage.removeItem(STORAGE_KEY);
  window.location.reload();
});
