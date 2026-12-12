import {
  PROVIDERS,
  discoverProvider,
  judgeStrength,
  runCouncil,
} from "./app-core.js";

const STORAGE_KEY = "llm-council-static-v1";
const DEFAULT_PROMPT = "How many 'r's are in the word strawberry?";
const DEFAULT_JUDGE = "";
const DEFAULT_TIMEOUT = 30;
const KEY_PAGES = {
  openai: "https://platform.openai.com/api-keys",
  gemini: "https://aistudio.google.com/app/apikey",
  openrouter: "https://openrouter.ai/keys",
  xai: "https://console.x.ai/",
  mistral: "https://console.mistral.ai/api-keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  groq: "https://console.groq.com/keys",
  together: "https://api.together.xyz/settings/api-keys",
  perplexity: "https://www.perplexity.ai/settings/api",
};
const WIZARD_STEP_ORDER = ["key", "discover", "prompt"];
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
    const discovered = {};
    if (saved.discovered && typeof saved.discovered === "object" && !Array.isArray(saved.discovered)) {
      for (const provider of PROVIDERS) {
        const list = saved.discovered[provider];
        if (Array.isArray(list)) {
          discovered[provider] = [...new Set(
            list.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()),
          )];
        }
      }
    }
    return {
      keys,
      prompt: typeof saved.prompt === "string" ? saved.prompt : DEFAULT_PROMPT,
      models: Array.isArray(saved.models) ? saved.models : [],
      judge: typeof saved.judge === "string" ? saved.judge : DEFAULT_JUDGE,
      timeout: Number.isInteger(timeout) && timeout >= 10 && timeout <= 600
        ? timeout
        : DEFAULT_TIMEOUT,
      discovered,
    };
  } catch {
    $("key-status").textContent = "Could not load saved settings from this browser.";
    return {
      keys: {},
      prompt: DEFAULT_PROMPT,
      models: [],
      judge: DEFAULT_JUDGE,
      timeout: DEFAULT_TIMEOUT,
      discovered: {},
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

const wizardOverlay = $("setup-wizard");
const settingsOverlay = $("settings-panel");

function setWizardStep(step) {
  $("wizard-key-step").hidden = step !== "key";
  $("wizard-discover-step").hidden = step !== "discover";
  const index = WIZARD_STEP_ORDER.indexOf(step);
  for (const item of wizardOverlay.querySelectorAll(".wizard-steps li")) {
    const itemIndex = WIZARD_STEP_ORDER.indexOf(item.dataset.step);
    item.classList.toggle("current", itemIndex === index);
    item.classList.toggle("done", itemIndex > -1 && itemIndex < index);
  }
}

function showWizard(step = "key") {
  setWizardStep(step);
  settingsOverlay.hidden = true;
  wizardOverlay.hidden = false;
}

function hideWizard() {
  wizardOverlay.hidden = true;
}

function openSettings() {
  settingsOverlay.hidden = false;
}

function closeSettings() {
  settingsOverlay.hidden = true;
}

function buildWizardKeyLinks() {
  const root = $("wizard-key-links");
  root.replaceChildren();
  for (const provider of PROVIDERS) {
    const row = document.createElement("div");
    row.className = "wizard-link-row";
    const name = document.createElement("span");
    name.textContent = provider;
    const link = document.createElement("a");
    link.href = KEY_PAGES[provider];
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Get API key ↗";
    row.append(name, link);
    root.append(row);
  }
}

function addResult(root, title, detail = "", collapsible = false, markdown = false) {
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
  if (detail && markdown) {
    card.append(renderMarkdown(detail));
  } else if (detail) {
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

const INLINE_PATTERN = /`([^`\n]+)`|\*\*(.+?)\*\*|\*([^*\n]+?)\*|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g;

function appendInline(parent, text) {
  let offset = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    if (match.index > offset) {
      parent.append(document.createTextNode(text.slice(offset, match.index)));
    }
    if (match[1] != null) {
      const code = document.createElement("code");
      code.textContent = match[1];
      parent.append(code);
    } else if (match[2] != null) {
      const strong = document.createElement("strong");
      appendInline(strong, match[2]);
      parent.append(strong);
    } else if (match[3] != null) {
      const em = document.createElement("em");
      appendInline(em, match[3]);
      parent.append(em);
    } else {
      const link = document.createElement("a");
      link.href = match[6];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = match[5];
      parent.append(link);
    }
    offset = match.index + match[0].length;
  }
  if (offset < text.length) parent.append(document.createTextNode(text.slice(offset)));
}

function isMarkdownBlockStart(line) {
  return /^\s*(#{1,6}\s|```|[-*+]\s|\d+[.)]\s|>|\*{3,}\s*$|-{3,}\s*$|_{3,}\s*$)/.test(line);
}

function renderMarkdown(source) {
  const body = document.createElement("div");
  body.className = "md-body";
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = line.match(/^\s*```/);
    if (fence) {
      const buffer = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        buffer.push(lines[index]);
        index += 1;
      }
      index += 1;
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = buffer.join("\n");
      pre.append(code);
      body.append(pre);
      continue;
    }

    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 6);
      const element = document.createElement(`h${level}`);
      appendInline(element, heading[2].trim());
      body.append(element);
      index += 1;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      body.append(document.createElement("hr"));
      index += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      const element = document.createElement("blockquote");
      const paragraph = document.createElement("p");
      appendInline(paragraph, quote.join(" ").trim());
      element.append(paragraph);
      body.append(element);
      continue;
    }

    const unordered = /^\s*[-*+]\s+/.test(line);
    const ordered = /^\s*\d+[.)]\s+/.test(line);
    if (unordered || ordered) {
      const list = document.createElement(unordered ? "ul" : "ol");
      const itemPattern = unordered ? /^\s*[-*+]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/;
      while (index < lines.length) {
        const item = lines[index].match(itemPattern);
        if (!item) break;
        const li = document.createElement("li");
        appendInline(li, item[1]);
        list.append(li);
        index += 1;
      }
      body.append(list);
      continue;
    }

    const paragraph = [];
    while (index < lines.length && lines[index].trim()
        && !isMarkdownBlockStart(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    const element = document.createElement("p");
    appendInline(element, paragraph.join(" "));
    body.append(element);
  }
  return body;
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
      if (!Object.keys(settings.keys).length) showWizard("key");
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
  const failedSpecs = new Set(
    settings.models.filter((model) => model.failed).map((model) => modelSpecKey(model.spec)),
  );
  for (const provider of Object.keys(settings.discovered)) {
    settings.discovered[provider] = settings.discovered[provider]
      .filter((id) => !failedSpecs.has(modelSpecKey(`${provider}:${id}`)));
  }
  saveSettings();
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
  syncJudgeSelect();
}

function syncJudgeSelect() {
  const select = $("judge");
  const specs = [...new Set(
    [...$("model-options").querySelectorAll('input[type="checkbox"]')]
      .map((option) => option.dataset.spec),
  )].sort((left, right) => (judgeStrength(right) ?? -1) - (judgeStrength(left) ?? -1));
  const wanted = typeof settings.judge === "string" ? settings.judge.trim() : "";
  const wantedKey = wanted && wanted.toLowerCase() !== "auto" ? modelSpecKey(wanted) : "";

  select.replaceChildren();
  for (const spec of specs) {
    const option = document.createElement("option");
    option.value = spec;
    option.textContent = spec;
    select.append(option);
  }
  if (!specs.length) {
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "No models discovered";
    empty.disabled = true;
    select.append(empty);
  }

  if (wantedKey) {
    const match = [...select.options].find(
      (option) => modelSpecKey(option.value) === wantedKey);
    if (match) {
      select.value = match.value;
      return;
    }
  }
  select.value = specs.length ? specs[0] : "";
}

function renderDiscoveryResult(result) {
  const label = "live-test results";
  const listed = result.picks.length;
  const cached = result.cached?.length || 0;
  const added = listed - cached;
  addResult(
    $("discoveries"),
    `${result.provider}: ${label}`,
    [...(result.error ? [`Warning: ${result.error}`] : []),
      ...(result.notes || []),
      `${listed} passing models (${added} new, ${cached} remembered; ${result.attempted} tested; ${result.models} candidates found)`].join("\n"),
    true,
  );
  for (const model of result.picks) {
    addModelOption(`${result.provider}:${model}`, selectedSpecs().length < 6);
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
    const empty = $("model-empty");
    if (empty) empty.textContent = "Discovering models…";
    $("discoveries").replaceChildren();
    const providerCount = Object.keys(keys).length;
    const progressContainer = $("discover-progress-container");
    const progress = $("discover-progress");
    const progressLabel = $("discover-progress-label");
    const wizardProgress = $("wizard-progress");
    const wizardProgressLabel = $("wizard-progress-label");
    const wizardDiscoverStatus = $("wizard-discover-status");
    let catalogsLoaded = 0;
    let totalChecks = 0;
    let completedChecks = 0;
    progress.max = 1;
    progress.removeAttribute("value");
    progressLabel.textContent = "Fetching provider catalogs…";
    progressContainer.hidden = false;
    wizardProgress.max = 1;
    wizardProgress.removeAttribute("value");
    wizardProgressLabel.textContent = "Fetching provider catalogs…";
    const startStatus =
      `Discovering and testing models across ${providerCount} providers…`;
    $("discover-status").textContent = startStatus;
    wizardDiscoverStatus.textContent = startStatus;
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
        wizardProgress.max = progress.max;
        const progressValue = progress.getAttribute("value");
        if (progressValue === null) {
          wizardProgress.removeAttribute("value");
        } else {
          wizardProgress.setAttribute("value", progressValue);
        }
        wizardProgressLabel.textContent = progressLabel.textContent;
      }, {
        remembered: new Set(settings.discovered[provider] || []),
        timeoutMs: settings.timeout * 1000,
      })));
    results.forEach(renderDiscoveryResult);
    let added = 0;
    let remembered = 0;
    for (const result of results) {
      if (Array.isArray(result.candidates)) {
        settings.discovered[result.provider] = [...result.picks];
        added += result.picks.length - (result.cached?.length || 0);
        remembered += result.cached?.length || 0;
      }
    }
    saveSettings();
    const catalogCount = results.reduce((total, result) => total + result.models, 0);
    const doneStatus =
      `Discovery complete · ${added} new models added, ${remembered} remembered, from ${catalogCount} catalog models across ${results.length} providers.`;
    $("discover-status").textContent = doneStatus;
    wizardDiscoverStatus.textContent = doneStatus;
  } catch (error) {
    $("discover-status").textContent = error.message;
    $("wizard-discover-status").textContent = error.message;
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
      addResult(panel, title, result.consensus || "No judge returned a consensus response.", false, true);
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
      discovered: settings.discovered,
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
  for (const select of [$("key-provider"), $("wizard-key-provider")]) {
    const option = document.createElement("option");
    option.value = provider;
    option.textContent = provider;
    select.append(option);
  }
}
buildWizardKeyLinks();
for (const [selectId, captureId] of [
  ["key-provider", "key-username"],
  ["wizard-key-provider", "wizard-username"],
]) {
  const select = $(selectId);
  const capture = $(captureId);
  const sync = () => { capture.value = select.value; };
  select.addEventListener("change", sync);
  sync();
}
if (!Object.keys(settings.keys).length) showWizard("key");
$("prompt").value = settings.prompt;
$("timeout").value = String(settings.timeout);
for (const model of settings.models) {
  if (model && typeof model.spec === "string") {
    addModelOption(model.spec, model.checked !== false, model.failed === true);
  }
}
syncJudgeSelect();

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
$("judge").addEventListener("change", () => {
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
$("discover").addEventListener("click", discover);
$("wizard-add-key").addEventListener("click", async () => {
  const provider = $("wizard-key-provider").value;
  const key = $("wizard-key-value").value.trim();
  if (!key) {
    $("wizard-key-status").textContent = "Paste an API key first.";
    return;
  }
  settings.keys[provider] = key;
  $("wizard-key-value").value = "";
  renderProviders();
  saveSettings(`${provider} key saved in this browser.`);
  const button = $("wizard-add-key");
  button.disabled = true;
  setWizardStep("discover");
  try {
    await discover();
  } finally {
    button.disabled = false;
  }
  hideWizard();
  $("models-section").open = true;
  $("discovery-section").open = true;
  $("prompt").scrollIntoView({ behavior: "smooth", block: "center" });
});
$("wizard-skip").addEventListener("click", hideWizard);
$("open-settings").addEventListener("click", openSettings);
$("close-settings").addEventListener("click", closeSettings);
$("settings-panel").addEventListener("click", (event) => {
  if (event.target === settingsOverlay) closeSettings();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !settingsOverlay.hidden) closeSettings();
});
$("select-all-models").addEventListener("click", () => setModelSelection(true));
$("select-no-models").addEventListener("click", () => setModelSelection(false));
$("run").addEventListener("click", run);
$("clear-data").addEventListener("click", () => {
  localStorage.removeItem(STORAGE_KEY);
  window.location.reload();
});
