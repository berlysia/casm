// casm web window. Everything agents wrote is put on the page with textContent only.
const main = document.getElementById("main");
const where = document.getElementById("where");
const homeLink = document.getElementById("home");
const connectionBadge = document.getElementById("connection");
const refreshButton = document.getElementById("refresh");
const reloadAssetsButton = document.getElementById("reload-assets");
const systemMenu = document.getElementById("system-menu");
const systemUpdate = document.getElementById("system-update");
const systemServices = document.getElementById("system-services");
const statusBar = document.getElementById("status");
const statusText = document.getElementById("status-text");
const statusClose = document.getElementById("status-close");

// Threads that need the person come first, then running work, then the finished ones.
const STATE_ORDER = [
  "blocked",
  "review_ready",
  "failed",
  "paused",
  "working",
  "waiting",
  "idle",
  "done",
];

const ATTENTION_STATES = new Set(["blocked", "review_ready", "failed", "paused"]);

const STATE_LABELS = {
  blocked: "回答待ち",
  review_ready: "確認待ち",
  failed: "失敗",
  paused: "一時停止",
  working: "作業中",
  waiting: "依存待ち",
  idle: "待機中",
  done: "完了",
};

const VERDICTS = [
  { id: "adopted", label: "採用", desc: "採用" },
  { id: "patched", label: "修正して採用", desc: "手直しして採用" },
  { id: "redone", label: "やり直し", desc: "やり直し" },
  { id: "discarded", label: "破棄", desc: "破棄" },
];

const VERDICT_MAP = Object.fromEntries(VERDICTS.map((v) => [v.id, v]));

// Ledger events that only matter when reading the detailed log.
const INTERNAL_EVENTS = new Set([
  "delivered",
  "turn.finished",
  "progress",
  "report",
  "state",
  "card.answered",
  "compact.started",
  "thread.linked",
  "thread.routed",
  "recorder.done",
  "recorder.failed",
  "protocol.rejected",
]);

// report states shown as a divider in the conversation (blocked shows up as its card instead).
const REPORT_DIVIDER_STATES = new Set(["review_ready", "failed", "paused"]);

const UNDELIVERED_LABEL = "未配達";

const PASSKEY_MISSING_MESSAGE = "この端末は未登録（casm web enroll）";

// Libraries served by casm web itself under /vendor/ (allow-listed in vendor.ts; no CDN).
// Markdown and diffs fall back to plain text when they are missing; marked's and diff2html's
// output is never put on the page without DOMPurify.
const lib = { marked: null, purify: null, diff2html: null };

const MD_TAGS = [
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "strong", "em", "b",
  "i", "del", "s", "code", "pre", "a", "table", "thead", "tbody", "tr", "th", "td", "blockquote",
];
const MD_ATTRS = ["href", "title", "align", "start"];

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const script = el("script", { src });
    script.addEventListener("load", () => resolve());
    script.addEventListener("error", () => reject(new Error(`${src} を読み込めませんでした`)));
    document.head.append(script);
  });
}

async function loadVendors() {
  const [markedMod, purifyMod, diffLoaded] = await Promise.allSettled([
    import("/vendor/marked.esm.js"),
    import("/vendor/purify.es.mjs"),
    loadClassicScript("/vendor/diff2html.min.js"),
  ]);
  const purify = purifyMod.status === "fulfilled" ? purifyMod.value.default : null;
  if (!purify || purify.isSupported === false || typeof purify.sanitize !== "function") return;
  lib.purify = purify;
  if (markedMod.status === "fulfilled") {
    const { Marked, marked } = markedMod.value;
    lib.marked = Marked ? new Marked({ gfm: true, breaks: true, async: false }) : marked;
  }
  if (diffLoaded.status === "fulfilled" && typeof globalThis.Diff2Html?.html === "function") {
    lib.diff2html = globalThis.Diff2Html;
  }
}

const vendorsReady = loadVendors().catch(() => undefined);

// External links open without a referrer or opener. Memory may opt into topic links.
function fixLinks(root, openTopic) {
  for (const anchor of root.querySelectorAll("a")) {
    const href = (anchor.getAttribute("href") ?? "").trim();
    const topic = openTopic && /^topics\/([a-z0-9][a-z0-9-]{0,39})\.md$/.exec(href);
    if (topic) {
      anchor.replaceWith(el("button", {
        type: "button",
        class: "topic-link link-btn",
        text: anchor.textContent,
        onclick: (event) => openTopic(topic[1], event.currentTarget),
      }));
      continue;
    }
    let ok = false;
    try {
      const url = new URL(href);
      ok = url.protocol === "http:" || url.protocol === "https:";
    } catch {
      ok = false;
    }
    if (!ok) {
      anchor.replaceWith(el("span", { text: anchor.textContent ?? "" }));
      continue;
    }
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
  }
}

// Agent-written text as Markdown: marked → DOMPurify (DOM fragment) → links fixed → appended.
function richText(text, className, { openTopic, limit = 8000 } = {}) {
  const value = String(text ?? "").slice(0, limit);
  const node = el("div", { class: className });
  if (!lib.marked || !lib.purify) {
    node.classList.add("plain");
    node.textContent = value;
    return node;
  }
  try {
    const fragment = lib.purify.sanitize(lib.marked.parse(value), {
      ALLOWED_TAGS: MD_TAGS,
      ALLOWED_ATTR: MD_ATTRS,
      ALLOW_DATA_ATTR: false,
      RETURN_DOM_FRAGMENT: true,
    });
    fixLinks(fragment, openTopic);
    node.classList.add("md");
    node.append(fragment);
  } catch {
    node.classList.add("plain");
    node.textContent = value;
  }
  return node;
}

let source = null;
let currentRedraw = null;
let routeSeq = 0;
// The project workspace (three panes). Kept across thread switches inside one project.
let ws = null;
let pendingPosts = 0;
let passkeyChecks = 0;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else if (key.startsWith("on") && typeof value === "function")
      node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

function stateLabel(state) {
  return STATE_LABELS[state] ?? state;
}

function stateRank(state) {
  const idx = STATE_ORDER.indexOf(state);
  return idx === -1 ? STATE_ORDER.length : idx;
}

function stateBadge(state) {
  return el("span", { class: `badge state-${state}`, text: stateLabel(state) });
}

function formatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Chat time: hh:mm today, mm/dd hh:mm otherwise.
function chatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  }
  return formatTime(iso);
}

function timeNode(iso) {
  if (!iso) return null;
  return el("time", { class: "msg-time", datetime: iso, title: formatTime(iso), text: chatTime(iso) });
}

function clip(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function say(text, tone = "info") {
  if (!text) {
    statusBar.hidden = true;
    statusText.textContent = "";
    statusBar.className = "status";
    return;
  }
  statusText.textContent = text;
  statusBar.className = `status status-${tone}`;
  statusBar.hidden = false;
}

statusClose.addEventListener("click", () => say(""));

function setConnection(mode, label) {
  if (!mode) {
    connectionBadge.hidden = true;
    connectionBadge.textContent = "";
    connectionBadge.className = "conn";
    return;
  }
  connectionBadge.hidden = false;
  connectionBadge.textContent = label;
  connectionBadge.className = `conn conn-${mode}`;
}

function setBreadcrumbs(items) {
  const nodes = [];
  for (const item of items) {
    nodes.push(el("span", { class: "sep", text: "/" }));
    if (item.href) nodes.push(el("a", { href: item.href, class: "crumb-link", text: item.label }));
    else nodes.push(el("span", { class: "crumb-current", text: item.label }));
  }
  where.replaceChildren(...nodes);
}

refreshButton.addEventListener("click", async () => {
  if (!currentRedraw) return;
  const redraw = currentRedraw;
  refreshButton.disabled = true;
  refreshButton.textContent = "更新中…";
  try {
    await redraw();
    if (redraw === currentRedraw) say("");
  } catch (error) {
    say(`更新できなかった（${error.message}）`, "error");
  } finally {
    refreshButton.disabled = false;
    refreshButton.textContent = "更新";
  }
});

async function api(path, body, options) {
  const post = body !== undefined;
  if (post) {
    pendingPosts += 1;
    scheduleUpdateCheck();
  }
  try {
    const response = await fetch(path, {
      ...options,
      method: post ? "POST" : "GET",
      headers: post ? { "content-type": "application/json" } : {},
      body: post ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
    const value = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(new Error(value?.error ?? `HTTP ${response.status}`), { status: response.status });
    }
    return value;
  } finally {
    if (post) {
      pendingPosts -= 1;
      scheduleUpdateCheck();
    }
  }
}

const b64 = {
  toBuffer: (text) =>
    Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
  fromBuffer: (buffer) =>
    btoa(String.fromCharCode(...new Uint8Array(buffer)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, ""),
};

function projectBase(project) {
  return `/api/p/${encodeURIComponent(project)}`;
}

function projectHash(project) {
  return `#/p/${encodeURIComponent(project)}`;
}

function threadHash(project, id) {
  return `${projectHash(project)}/t/${encodeURIComponent(id)}`;
}

// One EventSource per project; thread switches inside the project keep it.
function watch(workspace) {
  stopWatching();
  const { project } = workspace;
  setConnection("connecting", "接続中…");
  const mine = new EventSource(`${projectBase(project)}/events`);
  source = mine;
  let timer = null;
  mine.addEventListener("open", () => {
    if (source !== mine) return;
    setConnection("connected", "接続中");
  });
  mine.addEventListener("error", () => {
    if (source !== mine) return;
    setConnection("reconnecting", "再接続中");
  });
  mine.addEventListener("changed", () => {
    if (source !== mine) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (source !== mine) return;
      refreshWorkspace().catch((error) => {
        if (source === mine) say(error.message, "error");
      });
    }, 200);
  });
  mine.addEventListener("deleted", () => {
    if (source === mine) void projectDeleted();
  });
  mine.addEventListener("archived", () => {
    if (source !== mine) return;
    stopWatching();
    workspace.archived = true;
    setConnection(null, "");
    renderProjectAccess(workspace);
    renderMain();
    renderSub();
    say(`${project} はアーカイブ済みです`);
    void reloadProject(workspace).catch((error) => {
      if (ws === workspace) say(error.message, "error");
    });
  });
}

function stopWatching() {
  if (source) source.close();
  source = null;
}

// A passkey assertion for a challenge the window issued.
async function sign(options) {
  if (!navigator.credentials) {
    throw new Error("このブラウザは passkey 非対応");
  }
  passkeyChecks += 1;
  scheduleUpdateCheck();
  try {
    const credential = await navigator.credentials.get({
      publicKey: {
        challenge: b64.toBuffer(options.challenge),
        rpId: options.rpId,
        allowCredentials: options.allowCredentials.map((c) => ({
          type: c.type,
          id: b64.toBuffer(c.id),
        })),
        userVerification: "required",
        timeout: 60000,
      },
    });
    return {
      id: credential.id,
      response: {
        clientDataJSON: b64.fromBuffer(credential.response.clientDataJSON),
        authenticatorData: b64.fromBuffer(credential.response.authenticatorData),
        signature: b64.fromBuffer(credential.response.signature),
      },
    };
  } finally {
    passkeyChecks -= 1;
    scheduleUpdateCheck();
  }
}

/* ---------- System updates ---------- */

const RELOAD_DRAFT_KEY = "casm.reloadDraft";
let systemSource = null;
let systemState = null;
let systemRevision = 0;
let initialStaticHash = null;
let staticUpdateAvailable = false;
let restartPending = false;
let webRefreshPending = false;
let updateCheckTimer = null;
let composingInput = null;

const systemControls = Object.fromEntries([["web", "Web"], ["hub", "Hub"]].map(([target, label]) => {
  const running = el("span", { class: "sys-running" });
  const version = el("code");
  const update = el("span", { class: "sys-update" });
  const button = el("button", {
    type: "button", class: "btn-secondary btn-sm", text: `${label} 再起動`,
    onclick: () => restartSystem(target),
  });
  systemServices.append(el("div", { class: "sys-service" },
    el("div", { class: "sys-service-info" }, el("strong", { text: label }), running, version, update),
    button,
  ));
  return [target, { running, version, update, button }];
}));

function renderSystem() {
  if (!systemState) return;
  systemMenu.hidden = false;
  systemUpdate.hidden = !(systemState.web.updateAvailable || systemState.hub.updateAvailable);
  for (const [target, { running, version, update, button }] of Object.entries(systemControls)) {
    const service = systemState[target];
    running.textContent = service.running ? "稼働中" : "停止中";
    running.classList.toggle("sys-running-active", service.running);
    version.hidden = !service.gitHead;
    version.textContent = clip(service.gitHead, 12);
    version.title = service.gitHead ?? "";
    update.textContent = service.updateAvailable ? "更新あり" : "更新なし";
    button.classList.toggle("btn-primary", service.updateAvailable === true);
    button.classList.toggle("btn-secondary", service.updateAvailable !== true);
    button.disabled = restartPending;
  }
}

function acceptSystem(snapshot) {
  if (typeof snapshot?.staticHash === "string" && snapshot.staticHash) {
    initialStaticHash ??= snapshot.staticHash;
    staticUpdateAvailable = snapshot.staticHash !== initialStaticHash;
    scheduleUpdateCheck();
  }
  if (typeof snapshot?.web?.running === "boolean" && typeof snapshot?.hub?.running === "boolean") {
    systemRevision += 1;
    systemState = snapshot;
    renderSystem();
  }
}

function readSystem(signal = AbortSignal.timeout(5000)) {
  return api("/api/system", undefined, { cache: "no-store", signal }).catch(() => null);
}

async function refreshSystem() {
  const revision = systemRevision;
  const snapshot = await readSystem();
  if (revision === systemRevision) acceptSystem(snapshot);
}

function watchSystem() {
  if (location.pathname === "/enroll" || systemSource) return;
  systemSource = new EventSource("/api/events");
  systemSource.addEventListener("system", (event) => {
    let snapshot;
    try {
      snapshot = JSON.parse(event.data);
    } catch {
      return;
    }
    acceptSystem(snapshot);
  });
  void refreshSystem();
}

function actionPending() {
  return pendingPosts > 0 || passkeyChecks > 0 || projectActionPending || ws?.busy > 0
    || ws?.dom.mainComposer.busy || ws?.dom.subComposer.busy || composingInput?.isConnected;
}

function reloadBlocked() {
  return restartPending || actionPending() || (ws && Object.values(ws.live).some(
    (live) => live && live.source.readyState !== EventSource.CLOSED,
  ));
}

function hasDraft(draft) {
  return Boolean(draft?.text || draft?.reply);
}

function collectReloadDraft(w) {
  if (!w) return null;
  const mainDraft = w.dom.mainComposer.draft;
  const drafts = new Map(w.drafts);
  if (w.threadId) {
    const subDraft = w.dom.subComposer.draft;
    if (hasDraft(subDraft)) drafts.set(w.threadId, subDraft);
    else drafts.delete(w.threadId);
  }
  const threads = [...drafts].filter(([, draft]) => hasDraft(draft));
  if (hasDraft(mainDraft) || threads.length > 0) return { project: w.project, main: mainDraft, threads };
  return null;
}

function restoreReloadDraft(w) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(RELOAD_DRAFT_KEY));
    if (saved?.project !== w.project) return;
    w.drafts = new Map(saved.threads);
    w.dom.mainComposer.loadDraft(null, saved.main);
    if (w.threadId) w.dom.subComposer.loadDraft(w.threadId, w.drafts.get(w.threadId));
    sessionStorage.removeItem(RELOAD_DRAFT_KEY);
  } catch {
    // Storage may be blocked or a draft from another UI version may be unreadable.
  }
}

function hasFormDraft() {
  return [...main.querySelectorAll("form input, form textarea, form select")].some((field) => {
    if (field instanceof HTMLSelectElement) {
      const options = [...field.options];
      const defaults = options.filter((option) => option.defaultSelected);
      if (!field.multiple && defaults.length === 0) return field.selectedIndex !== 0;
      return options.some((option) => option.selected !== option.defaultSelected);
    }
    if (field.type === "checkbox" || field.type === "radio") return field.checked !== field.defaultChecked;
    return field.value !== field.defaultValue;
  });
}

function reloadWithDraft(draft = collectReloadDraft(ws)) {
  try {
    if (draft) sessionStorage.setItem(RELOAD_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    say("下書きを退避できませんでした", "error");
    return;
  }
  location.reload();
}

function scheduleUpdateCheck(delay = 0) {
  if (updateCheckTimer !== null || !(staticUpdateAvailable || webRefreshPending || !reloadAssetsButton.hidden)) return;
  updateCheckTimer = setTimeout(checkForUpdate, delay);
}

function checkForUpdate() {
  updateCheckTimer = null;
  const blocked = reloadBlocked();
  if (document.hidden || !staticUpdateAvailable) reloadAssetsButton.hidden = true;
  else if (!blocked) reloadAssetsButton.hidden = false;
  reloadAssetsButton.disabled = Boolean(blocked);
  if (!(staticUpdateAvailable || webRefreshPending)) return;
  if (blocked) {
    scheduleUpdateCheck(250);
    return;
  }
  if (hasFormDraft()) return;
  const draft = collectReloadDraft(ws);
  if (staticUpdateAvailable) {
    if (document.hidden ? !draft : webRefreshPending) {
      webRefreshPending = false;
      reloadWithDraft(draft);
    }
  } else if (webRefreshPending) {
    webRefreshPending = false;
    const w = ws;
    if (w) {
      for (const pane of ["main", "sub"]) {
        if (w.live[pane]?.source.readyState === EventSource.CLOSED) stopLive(w, pane);
      }
    }
    const refresh = w ? currentRedraw?.() : projects(routeSeq, { preserveForm: true });
    refresh?.catch((error) => say(error.message, "error"));
  }
}

reloadAssetsButton.addEventListener("click", () => {
  if (staticUpdateAvailable && !reloadBlocked()) reloadWithDraft();
});
document.addEventListener("compositionstart", (event) => {
  composingInput = event.target;
  scheduleUpdateCheck();
});
document.addEventListener("compositionend", () => {
  composingInput = null;
  scheduleUpdateCheck();
});
for (const event of ["visibilitychange", "input", "change", "click"]) {
  document.addEventListener(event, () => scheduleUpdateCheck());
}

async function waitForWebRestart(generation) {
  const signal = AbortSignal.timeout(20_000);
  while (!signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (signal.aborted) break;
    const snapshot = await readSystem(signal);
    const web = snapshot?.web;
    if (web?.running && typeof web.generation === "string" && web.generation && web.generation !== generation) {
      acceptSystem(snapshot);
      return true;
    }
  }
  return false;
}

async function restartSystem(target) {
  if (!systemState || restartPending || actionPending()) return;
  const generation = systemState[target].generation ?? null;
  restartPending = true;
  renderSystem();
  say("passkey で承認中…");
  try {
    const options = await api("/api/system/restart-challenge", { target, generation });
    if (!Array.isArray(options?.allowCredentials) || options.allowCredentials.length === 0) {
      throw new Error(PASSKEY_MISSING_MESSAGE);
    }
    if (typeof options.opId !== "string" || !options.opId) throw new Error("再起動を開始できませんでした");
    const credential = await sign(options);
    const result = await api("/api/system/restart", { credential, opId: options.opId });
    if (result?.ok !== true || result.opId !== options.opId || result.target !== target) {
      throw new Error("再起動を確認できませんでした");
    }
    if (target === "hub") {
      say("Hub を再起動しました", "ok");
      await refreshSystem();
    } else {
      say("Web を再起動中…");
      if (await waitForWebRestart(generation)) {
        say("Web を再起動しました", "ok");
        if (systemSource?.readyState === EventSource.CLOSED) {
          systemSource = null;
          watchSystem();
        }
        webRefreshPending = true;
      } else {
        say("Web の再起動を確認できませんでした", "error");
      }
    }
  } catch (error) {
    if ([404, 405, 501].includes(error.status)) say("");
    else say(error.message, "error");
  } finally {
    restartPending = false;
    renderSystem();
    scheduleUpdateCheck();
  }
}

function progressList(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const symbols = { done: "✓", doing: "▶", todo: "○" };
  return el(
    "ul",
    { class: "progress-list" },
    ...items.map((item) =>
      el(
        "li",
        { class: `progress-item progress-${item.status || "todo"}` },
        el("span", { class: "progress-mark", text: symbols[item.status] ?? "○" }),
        el("span", { text: item.text ?? "" }),
      ),
    ),
  );
}

// A text box whose node lives as long as the workspace, so redraws never drop a draft.
function composerBlock({ placeholder, buttonLabel, onSubmit, label, canInterrupt = false }) {
  const box = el("textarea", { placeholder, rows: "2", "aria-label": label ?? placeholder });
  const button = el("button", {
    type: "button",
    class: "btn-primary",
    text: buttonLabel,
    title: "Ctrl+Enter / Cmd+Enter",
    disabled: true,
  });
  const interruptButton = canInterrupt ? el("button", {
    type: "button",
    class: "btn-secondary",
    text: "割り込んで送る",
    hidden: true,
  }) : null;
  const previewText = el("span", { class: "reply-preview-text" });
  const preview = el("div", { class: "reply-preview", hidden: true }, previewText,
    el("button", {
      type: "button", class: "btn-sm btn-ghost", text: "×", "aria-label": "返信先を解除",
      onclick: () => {
        setReply(null);
        box.focus();
      },
    }),
  );
  let writable = false;
  let busy = false;
  let reply = null;
  let context = null;
  const setReply = (next) => {
    reply = next;
    preview.hidden = !reply;
    previewText.textContent = reply ? quoteLabel(reply.seq, reply.text) : "";
  };
  const sync = () => {
    const disabled = !writable || busy;
    box.disabled = disabled;
    button.disabled = disabled || !box.value.trim();
    if (interruptButton) interruptButton.disabled = button.disabled;
  };
  box.addEventListener("input", sync);

  const submit = async (interrupt = false) => {
    const text = box.value.trim();
    if (!writable || busy || !text || (interrupt && interruptButton?.hidden)) return;
    const sendingContext = context;
    const workspace = ws;
    const replyTo = reply?.seq;
    busy = true;
    sync();
    button.textContent = "送信中…";
    try {
      await onSubmit({ text, ...(replyTo ? { replyTo } : {}), ...(interrupt ? { interrupt: true } : {}) }, sendingContext);
      if (context === sendingContext) {
        box.value = "";
        setReply(null);
      }
      if (ws === workspace) await syncAfterAction();
    } catch (error) {
      if (ws === workspace) say(`送れなかった（${error.message}）`, "error");
    } finally {
      busy = false;
      button.textContent = buttonLabel;
      sync();
    }
  };

  button.addEventListener("click", () => submit());
  interruptButton?.addEventListener("click", () => submit(true));
  box.addEventListener("keydown", (event) => {
    if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });

  const node = el(
    "div",
    { class: "composer" },
    preview,
    box,
    el("div", { class: "composer-actions" }, button, interruptButton),
  );
  sync();
  return {
    node, box,
    get busy() { return busy; },
    get draft() { return { text: box.value, reply }; },
    loadDraft(id, draft) {
      context = id;
      box.value = draft?.text ?? "";
      setReply(draft?.reply ?? null);
      sync();
    },
    setMode(enabled, interrupt = false) {
      writable = enabled;
      if (interruptButton) interruptButton.hidden = !enabled || !interrupt;
      sync();
    },
    replyTo(event) {
      if (!writable || busy) return;
      setReply({ seq: event.seq, text: excerpt(event) });
      box.focus();
    },
  };
}

/* ---------- Project management ---------- */

let projectActionPending = false;

async function passkeyAction(challengePath, actionPath, payload) {
  const options = await api(challengePath, payload);
  if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
    throw new Error(PASSKEY_MISSING_MESSAGE);
  }
  return api(actionPath, { ...payload, credential: await sign(options) });
}

async function projectAction(path, payload, control, onSuccess) {
  if (projectActionPending) return;
  projectActionPending = true;
  const workspace = ws;
  const seq = routeSeq;
  const isCurrent = () => workspace ? ws === workspace : seq === routeSeq;
  control.disabled = true;
  say("passkey で承認中…");
  try {
    await passkeyAction(`${path}-challenge`, path, payload);
    if (isCurrent()) {
      say("");
      await onSuccess();
    }
  } catch (error) {
    if (isCurrent()) {
      const message = path.endsWith("/archive") && error.status === 409
        ? "稼働中のプロジェクトはアーカイブできません"
        : error.message;
      say(message, "error");
    }
  } finally {
    projectActionPending = false;
    control.disabled = false;
  }
}

function projectOperation(project, action, control, onSuccess, confirmName) {
  return projectAction(
    `${projectBase(project.name)}/${action}`,
    {
      projectId: project.projectId,
      revision: project.revision,
      ...(action === "delete" ? { confirmName } : {}),
    },
    control,
    onSuccess,
  );
}

function projectRow(project, redraw, managed) {
  const { name, cards, open, threads, archivedAt } = project;
  const link = el(
    "a",
    { class: "project-row-link", href: projectHash(name) },
    el("span", { class: "project-name", text: name }),
    el(
      "span", { class: "marks" },
      cards > 0 ? el("span", { class: "badge badge-alert", text: `回答待ち ${cards} 件` }) : null,
      el("span", { class: "badge badge-subtle", text: `進行中 ${open} / 全 ${threads} スレッド` }),
    ),
  );
  const row = el("div", { class: cards > 0 ? "project-card has-cards" : "project-card" }, link);
  if (!managed) return row;

  const action = archivedAt ? "unarchive" : "archive";
  const button = el("button", {
    type: "button", class: "btn-sm btn-secondary", text: archivedAt ? "復元" : "アーカイブ",
    onclick: () => projectOperation(project, action, button, redraw),
  });
  row.append(button);
  if (archivedAt) {
    const input = el("input", {
      type: "text", required: true, autocomplete: "off", "aria-label": "削除するプロジェクト名",
    });
    const remove = el("button", {
      type: "submit", class: "btn-sm btn-danger", text: "削除（passkey）", disabled: true,
    });
    input.addEventListener("input", () => { remove.disabled = input.value !== name; });
    const form = el("form", {
      class: "project-form",
      onsubmit: async (event) => {
        event.preventDefault();
        if (input.value !== name) return;
        input.disabled = true;
        await projectOperation(project, "delete", remove, redraw, input.value);
        input.disabled = false;
      },
    }, el("label", {}, "プロジェクト名を入力", input), remove);
    row.append(el(
      "details", { class: "project-delete" },
      el("summary", { text: "削除" }),
      el("p", { class: "small", text: "プロジェクトの記録を完全に削除します。" }),
      form,
    ));
  }
  return row;
}

function projectCreation(repos, redraw) {
  const details = el("details", { class: "panel project-disclosure" },
    el("summary", { text: "新しいプロジェクト" }));
  if (repos.length === 0) {
    details.append(el("p", { class: "small muted", text: "web.json の repos または repoRoots にリポジトリを設定してください。" }));
    return details;
  }
  const names = ["claude", "codex", "agy"];
  const repo = el("select", { id: "project-repo", name: "repo", required: true },
    ...repos.map((path) => el("option", { value: path, text: path })));
  const name = el("input", { id: "project-name", name: "name", type: "text", required: true, autocomplete: "off" });
  const coordinator = el("select", { id: "project-coordinator", name: "coordinator" },
    ...names.map((agent) => el("option", { value: agent, text: agent })));
  const button = el("button", { type: "submit", class: "btn-primary", text: "作成（passkey）" });
  const agents = el("fieldset", { class: "agent-options" },
    el("legend", { text: "エージェント" }),
    ...[...names, "opencode"].map((agent) => el("label", {},
      el("input", { type: "checkbox", name: "agents", value: agent, checked: true }), agent,
    )),
  );
  const form = el("form", {
    class: "project-form",
    oninput: () => { button.disabled = !agents.querySelector(":checked"); },
    onsubmit: async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const selected = values.getAll("agents");
      if (selected.length === 0) return;
      fields.disabled = true;
      await projectAction("/api/projects/create", {
        repo: values.get("repo"),
        name: values.get("name").trim(),
        coordinator: values.get("coordinator"),
        agents: selected,
      }, button, redraw);
      fields.disabled = false;
    },
  });
  const field = (label, input) => el("div", { class: "project-field" }, el("label", { for: input.id, text: label }), input);
  const fields = el("fieldset", { class: "project-fields" },
    field("リポジトリ", repo),
    field("プロジェクト名", name),
    field("調整役", coordinator),
    agents,
    button,
  );
  form.append(fields);
  details.append(form);
  return details;
}

function projectProposals(proposals, redraw) {
  if (proposals.length === 0) return null;
  return el("section", { class: "project-proposals" },
    el("h2", { text: "承認待ちのプロジェクト提案" }),
    ...proposals.map((proposal) => {
      const actions = el("fieldset", { class: "project-actions" });
      const actionButton = (text, path, payload, primary = false) => {
        const button = el("button", {
          type: "button", text, class: primary ? "btn-primary" : "btn-secondary",
          onclick: async () => {
            actions.disabled = true;
            await projectAction(path, payload, button, redraw);
            actions.disabled = false;
          },
        });
        return button;
      };
      actions.append(
        actionButton("承認して作成（passkey）", "/api/projects/create", { proposalId: proposal.id }, true),
        actionButton("却下（passkey）", `/api/project-proposals/${encodeURIComponent(proposal.id)}/reject`, {}),
      );
      const metadata = [
        ["リポジトリ", proposal.repo],
        ["調整役", proposal.coordinator],
        ["エージェント", proposal.agents.join("、")],
      ];
      return el("article", { class: "panel project-proposal" },
        el("h3", { text: proposal.name }),
        el("dl", {}, ...metadata.flatMap(([label, value]) => [
          el("dt", { text: label }), el("dd", { text: value }),
        ])),
        el("p", { text: proposal.why }),
        actions,
      );
    }),
  );
}

async function projects(seq, { preserveForm = false } = {}) {
  document.title = "casm";
  setBreadcrumbs([]);
  const managed = await api("/api/projects/manage").catch(() => null);
  const active = managed?.active ?? await api("/api/projects");
  if (seq !== routeSeq) return;
  if (preserveForm && hasFormDraft()) {
    webRefreshPending = true;
    return;
  }
  const redraw = () => projects(seq);
  const archived = managed?.archived ?? [];
  const archiveOpen = main.querySelector(".project-archive")?.open;
  main.replaceChildren(
    el("h1", { text: "プロジェクト" }),
    el("div", { class: "project-home" },
      managed ? projectProposals(managed.proposals, redraw) : null,
      managed ? projectCreation(managed.repos, redraw) : null,
      el("div", { class: "project-list" }, ...active.map((p) => projectRow(p, redraw, managed))),
      archived.length > 0 ? el("details", { class: "panel project-disclosure project-archive", open: archiveOpen },
        el("summary", { text: "アーカイブ済み" }),
        el("div", { class: "project-list" }, ...archived.map((p) => projectRow(p, redraw, managed))),
      ) : null,
    ),
  );
}

/* ---------- Conversation building blocks ---------- */

// Person's words on the right, agents' words on the left.
function bubble({ side, who, text, at, undelivered, tainted, tone }) {
  return el(
    "div",
    {
      class: [
        "msg",
        side === "right" ? "msg-right" : "msg-left",
        tone ? `msg-${tone}` : null,
        undelivered ? "is-undelivered" : null,
      ]
        .filter(Boolean)
        .join(" "),
    },
    el(
      "div",
      { class: "msg-meta" },
      el("span", { class: "msg-who", text: who }),
      timeNode(at),
      tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
    ),
    richText(text, "msg-bubble"),
    undelivered ? el("div", { class: "msg-flag", role: "note", text: UNDELIVERED_LABEL }) : null,
  );
}

function excerpt(event) {
  return clip(String(event?.text ?? event?.question ?? "").replace(/\s+/g, " ").trim(), 100);
}

function quoteLabel(seq, text) {
  return text ? `#${seq} ${text}` : `#${seq}`;
}

function jumpToQuote(w, pane, seq) {
  const selector = `[data-seq="${seq}"]`;
  const { mainScroll, subScroll } = w.dom;
  const here = pane === "main" ? mainScroll : subScroll;
  const there = pane === "main" ? subScroll : mainScroll;
  let node = here.querySelector(selector) ?? there.querySelector(selector);
  if (!node && pane === "main" && w.section !== "chat" && w.data.thread?.events.some((e) => e.seq === seq)) {
    setSection("chat");
    node = subScroll.querySelector(selector);
  }
  if (!node) return;
  w.tab = mainScroll.contains(node) ? "coord" : "thread";
  applyTab();
  node.focus({ preventScroll: true });
  node.scrollIntoView({
    block: "center",
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
  });
  node.classList.add("quote-highlight");
  setTimeout(() => node.classList.remove("quote-highlight"), 1600);
}

function conversation(w, pane, events, writable) {
  const composer = pane === "main" ? w.dom.mainComposer : w.dom.subComposer;
  const known = new Map();
  for (const event of [...(w.data.coord?.events ?? []), ...(w.data.thread?.events ?? []), ...events]) {
    known.set(event.seq, event);
  }
  for (const thread of w.data.inbox?.threads ?? []) {
    for (const card of thread.cards) known.set(card.seq, { ...known.get(card.seq), ...card });
  }
  return (event, node) => {
    if (!Number.isSafeInteger(event.seq)) return node;
    node.dataset.seq = String(event.seq);
    node.tabIndex = -1;
    const replyTo = event.replyTo;
    if (Number.isSafeInteger(replyTo) && replyTo > 0) {
      const original = known.get(replyTo);
      const text = quoteLabel(replyTo, excerpt(original));
      node.prepend(original ? el("button", {
        type: "button", class: "quote-chip", text,
        onclick: () => jumpToQuote(w, pane, replyTo),
      }) : el("span", { class: "quote-chip", text }));
    }
    if (writable) {
      const replyButton = el("button", {
        type: "button", class: "btn-sm btn-ghost reply-button", text: "返信",
        "aria-label": `投稿 #${event.seq} に返信`,
        onclick: () => composer.replyTo(event),
      });
      (node.querySelector(".msg-meta") ?? node).append(replyButton);
    }
    return node;
  };
}

// A small system line between messages, for state changes worth seeing.
function divider({ text, at, tone, actions = [] }) {
  return el(
    "div",
    { class: `sys-divider${tone ? ` sys-${tone}` : ""}`, role: "separator" },
    el(
      "div",
      { class: "sys-body" },
      el("span", { class: "sys-text", text }),
      timeNode(at),
      ...actions,
    ),
  );
}

function logLine(event) {
  return el(
    "div",
    { class: "log-line" },
    el("span", { class: "log-time", text: chatTime(event.at) }),
    el("span", { class: "log-kind", text: event.kind }),
    el("span", { class: "log-text", text: eventSummary(event) }),
  );
}

function eventSummary(event) {
  const parts = [`#${event.seq}`];
  if (event.origin) parts.push(event.origin);
  if (event.kind === "delivered" && Array.isArray(event.seqs)) {
    parts.push(`配達 ${event.seqs.map((s) => `#${s}`).join(", ")}`);
  } else if (event.kind === "turn.finished") {
    if (event.turn !== undefined) parts.push(`turn ${event.turn}`);
    if (event.status) parts.push(`status: ${event.status}`);
    if (event.reason) parts.push(why(event.reason));
  } else if (event.kind === "report") {
    if (event.about) parts.push(`${event.about}`);
    if (event.state) parts.push(stateLabel(event.state));
    if (event.card) parts.push(event.card);
  } else if (event.kind === "state") {
    parts.push(`${stateLabel(String(event.state ?? ""))}${event.reason ? ` — ${event.reason}` : ""}`);
  } else if (event.kind === "progress" && Array.isArray(event.items)) {
    parts.push(event.items.map((i) => `${i.status === "done" ? "✓" : i.status === "doing" ? "▶" : "○"} ${i.text}`).join(" / "));
  } else if (event.kind === "card.answered") {
    parts.push(`${event.card ?? ""}: ${event.option}. ${event.label ?? ""}`);
  } else {
    const body = event.text ?? event.question ?? event.reason ?? event.title ?? event.state ?? "";
    if (body) parts.push(clip(body, 200));
  }
  return parts.join("  ");
}

function stopLive(w, pane) {
  w.live[pane]?.source.close();
  w.live[pane] = null;
}

function syncLive(w, pane, id, view) {
  const previous = w.live[pane];
  if (w.archived || view?.state !== "working") {
    stopLive(w, pane);
    return;
  }
  if (previous?.id === id && previous.turns === view.turns) {
    previous.progress = view.progress;
    drawLive(previous);
    return;
  }
  stopLive(w, pane);
  const heading = el("span", { class: "working-text", role: "status" });
  const body = el("div", { class: "working-body" });
  const stream = el("div", { class: "streaming-response", hidden: true });
  const panel = el("details", { class: "working-panel working" },
    el("summary", { class: "working-head" },
      el("span", { class: "working-dots", "aria-hidden": "true" },
        el("span", { class: "dot" }), el("span", { class: "dot" }), el("span", { class: "dot" }),
      ),
      heading,
    ),
    body,
  );
  panel.addEventListener("toggle", () => {
    if (panel.open && panel.isConnected) panel.scrollIntoView({ block: "nearest" });
  });
  const liveSource = new EventSource(`${projectBase(w.project)}/threads/${encodeURIComponent(id)}/live`);
  const live = {
    source: liveSource, id, turns: view.turns, progress: view.progress, snapshot: null,
    heading, body, stream, node: el("div", { class: "working-tail" }, stream, panel),
  };
  w.live[pane] = live;
  drawLive(live);

  const scroll = pane === "main" ? w.dom.mainScroll : w.dom.subScroll;
  const update = (snapshot) => {
    if (w !== ws || w.live[pane] !== live) return;
    live.snapshot = snapshot;
    if (live.node.isConnected) keepScroll(scroll, false, () => drawLive(live));
    else drawLive(live);
  };
  liveSource.addEventListener("live", (event) => {
    let snapshot;
    try {
      snapshot = JSON.parse(event.data);
    } catch {
      return;
    }
    update(snapshot);
  });
  liveSource.addEventListener("done", () => {
    liveSource.close();
    if (w === ws && w.live[pane] === live) void syncAfterAction();
  });
  liveSource.addEventListener("error", () => {
    liveSource.close();
    update(null);
  });
}

function drawLive(live) {
  const { snapshot, progress, heading, body, stream } = live;
  const steps = snapshot?.steps ?? [];
  const active = steps.at(-1)?.label || progress?.find((item) => item.status === "doing")?.text;
  const count = steps.length || progress?.length;
  const label = [active || "作業中…", count ? `${count} ステップ` : ""].filter(Boolean).join(" · ");
  if (heading.textContent !== label) heading.textContent = label;

  const content = [];
  if (steps.length > 0) {
    content.push(el("ol", { class: "live-steps" }, ...steps.map((step) => el("li", {},
      el("div", { class: "live-step-head" },
        el("span", { class: "badge badge-subtle", text: step.kind }),
        el("strong", { text: step.label }),
        el("span", { class: "live-step-state", text: step.state === "done" ? "完了" : "実行中" }),
      ),
      step.detail ? el("pre", { class: "live-step-detail", text: step.detail }) : null,
    ))));
  }
  const checklist = progressList(progress);
  if (checklist) content.push(checklist);
  body.replaceChildren(...content);

  const text = snapshot?.text ?? "";
  if (text !== live.text || snapshot?.truncated !== live.truncated) {
    live.text = text;
    live.truncated = snapshot?.truncated;
    stream.hidden = !text;
    stream.replaceChildren(...(text ? [
      el("div", { class: "msg msg-left" }, richText(text, "msg-bubble", { limit: Infinity }),
        snapshot?.truncated ? el("span", { class: "small muted", text: "一部のみ表示" }) : null),
    ] : []));
  }
}

function undeliveredSummary(count) {
  if (count <= 0) return null;
  return el("span", { class: "badge badge-pending undelivered-badge", role: "note", text: `${UNDELIVERED_LABEL} ${count}` });
}

// A reason in parentheses, or nothing.
function why(reason) {
  return reason ? `（${reason}）` : "";
}

function openThreadButton(id, label = "スレッドを開く") {
  return el("button", {
    type: "button",
    class: "btn-sm btn-open-thread",
    text: label,
    onclick: () => openThread(id),
  });
}

function cardBlock(project, card, owner, { inMain }) {
  const buttons = [];
  const answerable =
    !ws?.archived && card.answered === null && owner && owner.state !== "done" && owner.state !== "failed";
  const metaLeft = el("div", { class: "marks" });
  if (inMain && owner) {
    if (owner.role === "coordinator" || owner.thread === "coord") {
      metaLeft.append(el("span", { class: "badge", text: "調整役" }));
    } else {
      metaLeft.append(el("strong", { class: "card-owner", text: owner.title || owner.thread }));
      if (owner.title && owner.title !== owner.thread) {
        metaLeft.append(el("span", { class: "badge badge-subtle", text: owner.thread }));
      }
      metaLeft.append(stateBadge(owner.state));
    }
  }
  metaLeft.append(el("span", { class: "badge badge-subtle", text: card.card }));
  if (card.tainted) metaLeft.append(el("span", { class: "badge badge-tainted", text: "外を読んだ" }));
  const metaRight =
    inMain && owner && owner.role !== "coordinator" && owner.thread !== "coord"
      ? openThreadButton(owner.thread)
      : null;

  const optionList = el("div", { class: "option-list" });
  const chosen = card.answered ? Number(card.answered.option) : null;
  card.options.forEach((option, index) => {
    const number = index + 1;
    const recommended = index === card.recommended;
    if (answerable) {
      const btn = el("button", {
        type: "button",
        class: recommended ? "option-btn recommended" : "option-btn",
        text: `${number}. ${option.label}${recommended ? "（推奨）" : ""}`,
        title: option.consequence,
      });
      btn.addEventListener("click", () => answer(project, card.card, number, buttons));
      buttons.push(btn);
      optionList.append(
        el(
          "div",
          { class: "option-item" },
          btn,
          el("div", { class: "option-consequence", text: option.consequence }),
        ),
      );
    } else {
      const picked = chosen === number;
      optionList.append(
        el(
          "div",
          { class: "option-item" },
          el("button", {
            type: "button",
            class: picked ? "option-btn is-chosen" : "option-btn",
            "aria-pressed": picked ? "true" : "false",
            disabled: true,
            text: `${number}. ${option.label}${recommended ? "（推奨）" : ""}`,
          }),
          el("div", { class: "option-consequence", text: option.consequence }),
        ),
      );
    }
  });

  return el(
    "div",
    { class: answerable ? "card" : "card card-closed" },
    el("div", { class: "card-meta" }, metaLeft, metaRight),
    richText(card.question, "card-question"),
    optionList,
  );
}

async function answer(project, card, option, buttons) {
  const w = ws;
  if (!w || w.archived || w.busy) return;
  for (const btn of buttons) btn.disabled = true;
  w.busy += 1;
  try {
    say("passkey で承認中…", "info");
    const base = `${projectBase(project)}/cards/${encodeURIComponent(card)}`;
    const options = await api(`${base}/challenge`, { option });
    if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
      say(PASSKEY_MISSING_MESSAGE, "error");
      return;
    }
    const credential = await sign(options);
    if (ws !== w || w.archived) return;
    await api(`${base}/answer`, { credential });
    if (ws === w) say("");
  } catch (error) {
    if (ws === w) say(`答えられなかった（${error.message}）`, "error");
  } finally {
    for (const btn of buttons) btn.disabled = false;
    w.busy -= 1;
    if (ws === w) await syncAfterAction();
  }
}

// After a send, answer or close: bring every pane up to date.
async function syncAfterAction() {
  try {
    if (ws) await refreshWorkspace();
    else if (currentRedraw) await currentRedraw();
  } catch (error) {
    say(error.message, "error");
  }
}

async function closeThread(project, id, verdict, buttons, { merge = false } = {}) {
  const w = ws;
  if (!w || w.archived || w.busy) return;
  for (const btn of buttons) btn.disabled = true;
  w.busy += 1;
  try {
    say("passkey で承認中…", "info");
    const base = `${projectBase(project)}/threads/${encodeURIComponent(id)}`;
    const options = await api(
      `${base}/close-challenge`,
      merge ? { verdict: verdict.id, merge: true } : { verdict: verdict.id },
    );
    if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
      say(PASSKEY_MISSING_MESSAGE, "error");
      return;
    }
    const credential = await sign(options);
    if (ws !== w || w.archived) return;
    const result = await api(`${base}/close`, { credential });
    if (ws !== w) return;
    if (merge && result?.merged) {
      const m = result.merged;
      say(`${m.branch} を ${m.into} に取り込んだ（${String(m.commit ?? "").slice(0, 10)}）`, "ok");
    } else if (merge) {
      say("取り込み結果を確認できませんでした", "error");
    } else {
      say(`${verdict.desc}で閉じた`, "ok");
    }
    if (w.threadId === id) w.section = "chat";
  } catch (error) {
    if (ws === w) say(`${merge ? "取り込めなかった" : "閉じられなかった"}（${error.message}）`, "error");
  } finally {
    for (const btn of buttons) btn.disabled = false;
    w.busy -= 1;
    if (ws === w) await syncAfterAction();
  }
}

function drawerSection(title, loadList) {
  const list = el("div", { class: "drawer-body" });
  const viewer = el("div", { class: "drawer-body drawer-viewer", hidden: true });
  const details = el("details", { class: "drawer" }, el("summary", { text: title }), list, viewer);
  let loaded = false;
  let listSeq = 0;
  let selection = null;

  const showItem = async (item) => {
    const heading = el("h4", { text: item.title });
    const body = el("div", { class: "drawer-content", "aria-live": "polite", text: "読み込み中…" });
    const back = el("button", {
      type: "button", class: "btn-sm btn-secondary", text: "一覧へ戻る",
      onclick: () => {
        selection = null;
        viewer.hidden = true;
        list.hidden = false;
        if (loaded && list.contains(item.trigger)) item.trigger.focus();
        else {
          details.querySelector("summary").focus();
          void load();
        }
      },
    });
    list.hidden = true;
    viewer.hidden = false;
    viewer.replaceChildren(back, heading, body);
    back.focus();
    try {
      body.replaceChildren(...await item.load());
    } catch (error) {
      body.textContent = `読めなかった（${error.message}）`;
    }
  };

  const openItem = (itemTitle, trigger, load) => {
    selection = { title: itemTitle, trigger, load };
    void showItem(selection);
  };

  const load = async () => {
    if (loaded) return;
    const seq = ++listSeq;
    loaded = true;
    list.replaceChildren(el("p", { class: "muted small", text: "読み込み中…" }));
    try {
      const content = await loadList(openItem);
      if (seq === listSeq) list.replaceChildren(...content);
    } catch (error) {
      if (seq !== listSeq) return;
      loaded = false;
      list.replaceChildren(el("p", { class: "muted small", text: `読めなかった（${error.message}）` }));
    }
  };

  details.addEventListener("toggle", () => {
    if (details.open && !selection) void load();
  });

  const reload = () => {
    listSeq += 1;
    loaded = false;
    if (!details.open) return;
    if (selection) void showItem(selection);
    else void load();
  };
  return { node: details, reload };
}

function memoryDrawer(project) {
  const base = `${projectBase(project)}/memory`;
  return drawerSection("プロジェクトの記憶", async (openItem) => {
    const mem = await api(base);
    await vendorsReady;
    const openTopic = (slug, trigger) => openItem(slug, trigger, async () => {
      const topic = await api(`${base}/${encodeURIComponent(slug)}`);
      return [richText(topic.body, "drawer-markdown", { openTopic, limit: Infinity })];
    });
    const content = [];
    if (mem.index?.trim()) {
      content.push(richText(mem.index, "drawer-markdown", { openTopic, limit: Infinity }));
    }
    if (mem.topics?.length) {
      content.push(el("ul", { class: "chip-list", "aria-label": "トピック" },
        ...mem.topics.map((slug) => el("li", {}, el("button", {
          type: "button", class: "btn-sm btn-secondary", text: slug,
          onclick: (event) => openTopic(slug, event.currentTarget),
        }))),
      ));
    }
    return content;
  });
}

function shelfDrawer(project) {
  const base = `${projectBase(project)}/files`;
  return drawerSection("棚のファイル", async (openItem) => {
    const shelf = await api(base);
    if (!shelf.files?.length) return [];
    const openFile = (path, trigger) => openItem(path, trigger, async () => {
      const encodedPath = path.split("/").map(encodeURIComponent).join("/");
      const file = await api(`${base}/${encodedPath}`);
      await vendorsReady;
      const content = file.binary
        ? el("p", { class: "small", text: `バイナリファイル（${file.bytes.toLocaleString("ja-JP")} バイト）` })
        : /\.md$/i.test(path)
          ? richText(file.text, "drawer-markdown", { limit: Infinity })
          : el("pre", { text: file.text });
      return [
        file.truncated ? el("p", { class: "small muted", text: "先頭部分のみ表示" }) : null,
        content,
      ].filter(Boolean);
    });
    return [el("ul", { class: "file-list" }, ...shelf.files.map((path) => el("li", {},
      el("button", {
        type: "button", class: "link-btn", text: path,
        onclick: (event) => openFile(path, event.currentTarget),
      }),
    )))];
  });
}

/* ---------- Workspace (project screen) ---------- */

function createWorkspace(project) {
  const state = {
    project,
    threadId: null,
    // Which pane shows on narrow screens: coord | list | thread.
    tab: "coord",
    // Which part of the thread pane shows: chat | diff | close.
    section: "chat",
    detail: { main: false, sub: false },
    drafts: new Map(),
    live: { main: null, sub: null },
    archived: false,
    metadata: null,
    accessSeq: 0,
    data: { inbox: null, coord: null, thread: null, threadError: null },
    loadSeq: 0,
    threadSeq: 0,
    busy: 0,
    firstMain: true,
    scrollSubToEnd: true,
    cardNodes: new Map(),
    dom: {},
  };
  const d = state.dom;

  // Narrow-screen tabs.
  d.tabCoordBadge = el("span", { class: "tab-badge", hidden: true });
  d.tabListBadge = el("span", { class: "tab-badge", hidden: true });
  d.tabThreadLabel = el("span", { text: "スレッド" });
  const tabButton = (tab, ...content) =>
    el(
      "button",
      {
        type: "button",
        class: `ws-tab ws-tab-${tab}`,
        role: "tab",
        onclick: () => {
          state.tab = tab;
          applyTab();
        },
      },
      ...content,
    );
  d.tabs = {
    coord: tabButton("coord", el("span", { text: "調整役" }), d.tabCoordBadge),
    list: tabButton("list", el("span", { text: "スレッド一覧" }), d.tabListBadge),
    thread: tabButton("thread", d.tabThreadLabel),
  };
  const tabBar = el(
    "nav",
    { class: "ws-tabs", role: "tablist", "aria-label": "表示する欄" },
    d.tabs.coord,
    d.tabs.list,
    d.tabs.thread,
  );

  // Left: threads by state, memory and shelf.
  d.listCount = el("span", { class: "muted small" });
  d.listBody = el("div", { class: "thread-groups" });
  d.drawers = [memoryDrawer(project), shelfDrawer(project)];
  const listPane = el(
    "section",
    { class: "pane pane-list", "aria-label": "スレッド一覧" },
    el("div", { class: "pane-head" }, el("h2", { class: "pane-title", text: "スレッド" }), d.listCount),
    el(
      "div",
      { class: "pane-scroll" },
      d.listBody,
      el(
        "div",
        { class: "list-extras" },
        el("h3", { class: "list-extras-title", text: "記憶と棚" }),
        ...d.drawers.map((drawer) => drawer.node),
      ),
    ),
  );

  // Centre: the coordinator conversation with every thread's cards.
  d.mainMarks = el("div", { class: "marks" });
  d.mainToggle = detailToggle("main");
  d.mainNotice = el("div", { class: "pane-notice" });
  d.projectNotice = el("div", { class: "project-notice", hidden: true });
  // "Go to the N questions": a button in the header, so it never covers the conversation.
  d.mainBanner = el("button", { type: "button", class: "btn-sm btn-attention", hidden: true });
  d.mainBanner.addEventListener("click", () => {
    const first = state.firstOpenCard;
    if (!first || ws !== state) return;
    state.tab = "coord";
    applyTab();
    const node = state.cardNodes.get(first);
    if (node) {
      node.scrollIntoView({ block: "center" });
      node.classList.add("is-flash");
      setTimeout(() => node.classList.remove("is-flash"), 1600);
    }
  });
  d.mainScroll = el("div", { class: "pane-scroll chat-scroll" });
  d.mainChat = el("div", { class: "chat", "aria-live": "off" });
  d.mainScroll.append(d.mainChat);
  d.mainComposer = composerBlock({
    placeholder: "調整役へ",
    label: "調整役へ",
    buttonLabel: "送る",
    canInterrupt: true,
    onSubmit: async (payload) => {
      await api(`${projectBase(project)}/say`, payload);
      state.forceMainBottom = true;
    },
  });
  const mainPane = el(
    "section",
    { class: "pane pane-main", "aria-label": "調整役との会話" },
    el(
      "div",
      { class: "pane-head" },
      el("div", { class: "pane-head-row" }, el("h2", { class: "pane-title", text: "調整役" }), d.mainMarks),
      el("div", { class: "pane-head-row" }, d.mainBanner, d.mainToggle.node),
    ),
    d.mainNotice,
    d.mainScroll,
    el("div", { class: "pane-foot" }, d.mainComposer.node),
  );

  // Right: the selected thread's conversation, diff and close.
  d.subHead = el("div", { class: "pane-head sub-head" });
  d.subGuide = el("div", { class: "sub-guide" });
  d.subSections = el("div", { class: "segmented", role: "tablist", "aria-label": "スレッドの表示" });
  d.subToggle = detailToggle("sub");
  d.subScroll = el("div", { class: "pane-scroll chat-scroll" });
  d.subComposer = composerBlock({
    placeholder: "このスレッドへ",
    label: "このスレッドへ",
    buttonLabel: "送る",
    onSubmit: async (payload, id) => {
      await api(`${projectBase(project)}/threads/${encodeURIComponent(id)}/send`, payload);
      state.drafts.delete(id);
      if (state.threadId === id) state.scrollSubToEnd = true;
    },
  });
  d.subFoot = el("div", { class: "pane-foot" }, d.subComposer.node);
  const subPane = el(
    "section",
    { class: "pane pane-sub", "aria-label": "スレッドの会話" },
    d.subHead,
    d.subGuide,
    el("div", { class: "sub-toolbar" }, d.subSections, d.subToggle.node),
    d.subScroll,
    d.subFoot,
  );

  d.root = el(
    "div",
    { class: "workspace tab-coord" },
    d.projectNotice,
    tabBar,
    el("div", { class: "ws-grid" }, listPane, mainPane, subPane),
  );
  return state;
}

function detailToggle(which) {
  const input = el("input", {
    type: "checkbox",
    onchange: (event) => {
      if (!ws) return;
      ws.detail[which] = event.target.checked;
      if (which === "main") renderMain();
      else renderSub();
    },
  });
  const label = el("span", { text: "詳細ログ" });
  return { node: el("label", { class: "toggle-label" }, input, label), input, label };
}

function applyTab() {
  if (!ws) return;
  const root = ws.dom.root;
  for (const tab of ["coord", "list", "thread"]) {
    root.classList.toggle(`tab-${tab}`, ws.tab === tab);
    ws.dom.tabs[tab].classList.toggle("is-active", ws.tab === tab);
    ws.dom.tabs[tab].setAttribute("aria-selected", ws.tab === tab ? "true" : "false");
  }
}

function openThread(id, section) {
  if (!ws) return;
  ws.tab = "thread";
  applyTab();
  const target = threadHash(ws.project, id);
  if (ws.threadId === id) {
    if (section) setSection(section);
    ws.dom.subScroll.scrollIntoView?.({ block: "nearest" });
    return;
  }
  ws.pendingSection = section ?? null;
  location.hash = target;
}

function setSection(section) {
  if (!ws) return;
  ws.section = section;
  if (section === "chat") ws.scrollSubToEnd = true;
  renderSub();
  ws.dom.subScroll.scrollTop = section === "chat" ? ws.dom.subScroll.scrollHeight : 0;
}

async function enterWorkspace(project, threadId) {
  ws = createWorkspace(project);
  document.body.classList.add("workspace-mode");
  main.replaceChildren(ws.dom.root);
  ws.dom.mainChat.replaceChildren(el("p", { class: "muted small", text: "読み込み中…" }));
  const w = ws;
  currentRedraw = async () => {
    for (const drawer of w.dom.drawers) drawer.reload();
    await reloadProject(w);
  };
  await selectThread(threadId, { skipFetch: true });
  if (ws !== w) return;
  w.tab = threadId ? "thread" : "coord";
  applyTab();
  await reloadProject(w);
  if (ws === w) restoreReloadDraft(w);
}

function projectDeleted() {
  const project = ws?.project;
  if (!project) return;
  history.replaceState(null, "", "#/");
  const redraw = route();
  say(`${project} は削除されました`);
  return redraw;
}

async function reloadProject(w) {
  const seq = ++w.accessSeq;
  const managed = await api("/api/projects/manage").catch(() => null);
  const legacy = !managed && !w.archived ? await api("/api/projects") : null;
  if (w !== ws || seq !== w.accessSeq) return;
  if (managed) {
    const metadata = [...managed.active, ...managed.archived].find((p) => p.name === w.project);
    if (!metadata || (w.metadata && w.metadata.projectId !== metadata.projectId)) {
      await projectDeleted();
      return;
    }
    w.metadata = metadata;
    w.archived = Boolean(metadata.archivedAt);
  } else if (legacy) {
    w.archived = !legacy.some((p) => p.name === w.project);
  }
  renderProjectAccess(w);
  if (w.archived) {
    stopWatching();
    stopLive(w, "main");
    stopLive(w, "sub");
    setConnection(null, "");
    renderMain();
    renderSub();
  } else if (!source || source.readyState === EventSource.CLOSED) {
    watch(w);
  }
  await refreshWorkspace();
}

function renderProjectAccess(w) {
  const notice = w.dom.projectNotice;
  notice.hidden = !w.archived;
  if (!w.archived) {
    notice.replaceChildren();
    return;
  }
  const restore = w.metadata?.archivedAt ? el("button", {
    type: "button", class: "btn-sm btn-secondary", text: "復元",
    onclick: () => projectOperation(w.metadata, "unarchive", restore, () => reloadProject(w)),
  }) : null;
  notice.replaceChildren(el("span", { class: "badge badge-subtle", text: "アーカイブ済み" }));
  if (restore) notice.append(restore);
}

function leaveWorkspace() {
  if (ws) {
    stopLive(ws, "main");
    stopLive(ws, "sub");
  }
  ws = null;
  document.body.classList.remove("workspace-mode");
}

async function selectThread(id, { skipFetch = false } = {}) {
  const w = ws;
  if (!w) return;
  const next = id ?? null;
  if (w.threadId === next && !skipFetch) {
    if (next) w.tab = "thread";
    applyTab();
    if (next && w.pendingSection) {
      setSection(w.pendingSection);
      w.pendingSection = null;
    }
    return;
  }
  // Keep what was being typed for the thread we are leaving.
  const composer = w.dom.subComposer;
  if (w.threadId) {
    const draft = composer.draft;
    if (hasDraft(draft)) w.drafts.set(w.threadId, draft);
    else w.drafts.delete(w.threadId);
  }
  w.threadId = next;
  w.section = w.pendingSection ?? "chat";
  w.pendingSection = null;
  w.data.thread = null;
  w.data.threadError = null;
  w.scrollSubToEnd = true;
  composer.setMode(false);
  composer.loadDraft(next, w.drafts.get(next));
  if (next) w.tab = "thread";
  else if (w.tab === "thread") w.tab = "list";
  applyTab();
  updateTitle();
  if (w.data.inbox) renderList();
  renderSub();
  if (!next || skipFetch) return;
  const seq = ++w.threadSeq;
  try {
    const data = await api(`${projectBase(w.project)}/threads/${encodeURIComponent(next)}`);
    if (w !== ws || w.threadId !== next || seq !== w.threadSeq) return;
    w.data.thread = data;
  } catch (error) {
    if (w !== ws || w.threadId !== next || seq !== w.threadSeq) return;
    w.data.threadError = error;
  }
  await vendorsReady;
  if (w !== ws || w.threadId !== next) return;
  updateTitle();
  renderSub();
}

async function refreshWorkspace() {
  const w = ws;
  if (!w) return;
  // A passkey prompt is open: redraw when it settles instead of under it.
  if (w.busy > 0) return;
  const seq = ++w.loadSeq;
  await vendorsReady;
  const base = projectBase(w.project);
  const id = w.threadId;
  const [inbox, coord, threadResult] = await Promise.all([
    api(`${base}/inbox`),
    api(`${base}/threads/coord`),
    id
      ? api(`${base}/threads/${encodeURIComponent(id)}`).then(
          (data) => ({ data }),
          (error) => ({ error }),
        )
      : Promise.resolve(null),
  ]);
  if (w !== ws || seq !== w.loadSeq || w.busy > 0) return;
  w.data.inbox = inbox;
  w.data.coord = coord;
  if (id && id === w.threadId && threadResult) {
    w.data.thread = threadResult.data ?? null;
    w.data.threadError = threadResult.error ?? null;
  }
  updateTitle();
  renderList();
  renderMain();
  renderSub();
}

function updateTitle() {
  if (!ws) return;
  const project = ws.project;
  const view = ws.data.thread?.view;
  if (ws.threadId) {
    const label = view?.title || ws.threadId;
    document.title = `${label} - ${project} - casm`;
    setBreadcrumbs([{ label: project, href: projectHash(project) }, { label }]);
    ws.dom.tabThreadLabel.textContent = clip(label, 14);
  } else {
    document.title = `${project} - casm`;
    setBreadcrumbs([{ label: project }]);
    ws.dom.tabThreadLabel.textContent = "スレッド";
  }
}

function workerThreads() {
  const inbox = ws?.data.inbox;
  if (!inbox) return [];
  return inbox.threads
    .filter((t) => t.role === "thread" && t.thread !== "coord")
    .toSorted((a, b) => {
      const rankDiff = stateRank(a.state) - stateRank(b.state);
      if (rankDiff !== 0) return rankDiff;
      return (b.createdSeq ?? 0) - (a.createdSeq ?? 0);
    });
}

function openCardsOf(t) {
  if (t.state === "done" || t.state === "failed") return [];
  return t.cards.filter((c) => c.answered === null);
}

/* ---------- Left pane ---------- */

function renderList() {
  const d = ws.dom;
  const threads = workerThreads();
  d.listCount.textContent = `${threads.length} 件`;
  const attention = threads.filter((t) => ATTENTION_STATES.has(t.state)).length;
  d.tabListBadge.hidden = attention === 0;
  d.tabListBadge.textContent = String(attention);

  if (threads.length === 0) {
    d.listBody.replaceChildren();
    return;
  }

  const groups = new Map();
  for (const t of threads) {
    const key = STATE_ORDER.includes(t.state) ? t.state : "other";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const active = threads.some((t) => t.state !== "done");
  const nodes = [];
  for (const key of [...STATE_ORDER, "other"]) {
    const items = groups.get(key);
    if (!items) continue;
    const heading = el(
      "div",
      { class: "group-head" },
      key === "other" ? el("span", { class: "badge", text: "その他" }) : stateBadge(key),
      el("span", { class: "group-count", text: `${items.length} 件` }),
    );
    const list = el("ul", { class: "thread-list" }, ...items.map((t) => threadRow(t)));
    if (key === "done" && active) {
      const details = el(
        "details",
        { class: "group group-done", open: ws.doneOpen === true },
        el("summary", {}, heading),
        list,
      );
      details.addEventListener("toggle", () => {
        if (ws) ws.doneOpen = details.open;
      });
      nodes.push(details);
    } else {
      nodes.push(
        el(
          "div",
          { class: ATTENTION_STATES.has(key) ? "group group-attention" : "group" },
          heading,
          list,
        ),
      );
    }
  }
  d.listBody.replaceChildren(...nodes);
}

function threadRow(t) {
  const openCards = openCardsOf(t).length;
  const selected = ws.threadId === t.thread;
  const preview = t.lastPost ? clip(t.lastPost.replace(/\s+/g, " "), 90) : null;
  const reason =
    (t.state === "failed" || t.state === "paused") && t.reason ? clip(t.reason, 90) : null;
  const waiting =
    t.state === "waiting" && Array.isArray(t.after) && t.after.length > 0
      ? `${t.after.join(", ")} の完了待ち`
      : null;
  const link = el(
    "a",
    {
      href: threadHash(ws.project, t.thread),
      class: [
        "thread-row",
        selected ? "is-selected" : null,
        ATTENTION_STATES.has(t.state) ? "needs-you" : null,
      ]
        .filter(Boolean)
        .join(" "),
      "aria-current": selected ? "true" : null,
      onclick: () => {
        if (!ws) return;
        ws.tab = "thread";
        applyTab();
      },
    },
    el(
      "div",
      { class: "thread-row-head" },
      el("span", { class: "thread-row-title", text: t.title || t.thread }),
      openCards > 0 ? el("span", { class: "badge badge-alert", text: `質問 ${openCards}` }) : null,
    ),
    el(
      "div",
      { class: "thread-row-meta" },
      el("span", { text: t.thread }),
      t.agent ? el("span", { text: t.agent }) : null,
      t.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
      Array.isArray(t.undelivered) && t.undelivered.length > 0
        ? el("span", { class: "badge badge-pending", text: `${UNDELIVERED_LABEL} ${t.undelivered.length}` })
        : null,
    ),
    reason ? el("div", { class: "thread-row-reason line-icon icon-warn", text: reason }) : null,
    waiting ? el("div", { class: "thread-row-preview", text: waiting }) : null,
    preview ? el("div", { class: "thread-row-preview", text: preview }) : null,
  );
  return el("li", {}, link);
}

/* ---------- Centre pane ---------- */

function keepScroll(container, toEnd, draw) {
  const nearEnd = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  const top = container.scrollTop;
  draw();
  if (toEnd || nearEnd) container.scrollTop = container.scrollHeight;
  else container.scrollTop = top;
}

function personLabel(event) {
  return event.origin === "human" ? "あなた" : "あなた（手元のセッション）";
}

function isPerson(event) {
  return event.kind === "message" && (event.origin === "human" || event.vouched === true);
}

function renderMain() {
  const w = ws;
  const d = w.dom;
  const inbox = w.data.inbox;
  const coordData = w.data.coord;
  if (!inbox || !coordData) return;
  const project = w.project;
  const view = coordData.view;
  const events = Array.isArray(coordData.events) ? coordData.events : [];
  const owners = new Map(inbox.threads.map((t) => [t.thread, t]));
  const coordOwner = owners.get("coord") ?? view;
  const undelivered = new Set((view.undelivered ?? []).map((e) => e.seq));
  const writable = !w.archived;
  d.mainComposer.setMode(writable, view.state === "working");
  syncLive(w, "main", "coord", view);
  const decorate = conversation(w, "main", events, writable);
  const started = view.casmId !== null && view.casmId !== undefined;

  // Header.
  d.mainMarks.replaceChildren(...[
    started ? stateBadge(view.state) : el("span", { class: "badge state-idle", text: "未起動" }),
    view.agent ? el("span", { class: "badge badge-subtle", text: view.agent }) : null,
    view.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
  ].filter(Boolean));
  d.mainToggle.input.checked = w.detail.main;
  let notice = null;
  if (started && view.state === "paused") {
    notice = view.reason
      ? el("div", { class: "notice notice-paused small line-icon icon-pause", text: view.reason })
      : null;
  } else if (started && view.state === "failed") {
    notice = el(
      "div",
      { class: "notice notice-error small" },
      view.reason ? el("div", { class: "line-icon icon-warn", text: view.reason }) : null,
      el("code", { text: `casm coordinator renew ${project}` }),
    );
  }
  d.mainNotice.replaceChildren(...(notice ? [notice] : []));

  // Conversation items in ledger order.
  const items = [];
  const push = (seq, node, internal = false) => items.push({ seq, node, internal });
  const pushMessage = (event, props) => push(event.seq, decorate(event, bubble({ ...event, ...props })));
  for (const e of events) {
    if (e.kind === "message") {
      if (isPerson(e)) {
        pushMessage(e, { side: "right", who: personLabel(e), undelivered: undelivered.has(e.seq) });
      } else {
        pushMessage(e, { side: "left", who: `${e.from || "エージェント"} からの伝言`, undelivered: undelivered.has(e.seq), tone: "relay" });
      }
    } else if (e.kind === "reply") {
      pushMessage(e, { side: "left", who: "調整役" });
    } else if (e.kind === "report") {
      const owner = owners.get(e.about);
      const name = owner?.title || e.about || "スレッド";
      if (REPORT_DIVIDER_STATES.has(e.state)) {
        push(
          e.seq,
          divider({
            text: `${name}は${stateLabel(e.state)}`,
            at: e.at,
            tone: e.state,
            actions: e.about ? [openThreadButton(e.about)] : [],
          }),
        );
      } else if (e.state === "blocked" && !e.card) {
        push(e.seq, divider({ text: `${name}は${stateLabel(e.state)}`, at: e.at, tone: e.state, actions: e.about ? [openThreadButton(e.about)] : [] }));
      } else {
        push(e.seq, logLine(e), true);
      }
    } else if (e.kind === "thread.requested") {
      push(e.seq, divider({ text: `${e.title || e.agent || "スレッド"} を手配`, at: e.at }));
    } else if (e.kind === "thread.refused") {
      push(e.seq, divider({ text: `手配を見送り${why(e.reason)}`, at: e.at, tone: "failed" }));
    } else if (e.kind === "coordinator.failed") {
      push(e.seq, divider({ text: `調整役が失敗${why(e.reason)}`, at: e.at, tone: "failed" }));
    } else if (e.kind === "coordinator.paused") {
      push(e.seq, divider({ text: `調整役が一時停止${why(e.reason)}`, at: e.at, tone: "paused" }));
    } else if (e.kind === "coordinator.renewed" || (e.kind === "thread.created" && e.thread === "coord")) {
      push(e.seq, divider({ text: "調整役が起動", at: e.at }));
    } else if (e.kind === "wake.failed") {
      push(e.seq, divider({ text: `調整役を起こせなかった${why(e.reason)}`, at: e.at, tone: "failed" }));
    } else if (e.kind === "ask") {
      // Cards come from the inbox below, with their owner's state.
      continue;
    } else if (e.kind === "post" || e.kind === "handoff") {
      pushMessage(e, { side: "left", who: "調整役" });
    } else if (INTERNAL_EVENTS.has(e.kind)) {
      push(e.seq, logLine(e), true);
    } else {
      push(e.seq, divider({ text: `${e.kind}（${eventSummary(e)}）`, at: e.at }));
    }
  }
  // Thread births (from the inbox) and every card of every thread.
  w.cardNodes = new Map();
  const answerable = [];
  for (const t of inbox.threads) {
    if (t.role === "thread" && t.thread !== "coord" && typeof t.createdSeq === "number") {
      push(
        t.createdSeq,
        divider({
          text: `${t.title || t.thread} を作成${t.agent ? `（${t.agent}）` : ""}`,
          at: t.createdAt,
          actions: [openThreadButton(t.thread)],
        }),
      );
    }
    for (const card of t.cards) {
      const node = el("div", { class: "msg msg-left msg-card" }, cardBlock(project, card, t, { inMain: true }));
      w.cardNodes.set(card.card, node);
      push(card.seq, decorate(card, node));
      if (writable && card.answered === null && t.state !== "done" && t.state !== "failed") answerable.push(card);
    }
  }
  if (!owners.has("coord")) {
    for (const card of view.cards ?? []) {
      const node = el("div", { class: "msg msg-left msg-card" }, cardBlock(project, card, coordOwner, { inMain: true }));
      w.cardNodes.set(card.card, node);
      push(card.seq, decorate(card, node));
      if (writable && card.answered === null) answerable.push(card);
    }
  }
  const ordered = items.toSorted((a, b) => a.seq - b.seq);
  const waiting = answerable.toSorted((a, b) => a.seq - b.seq);

  // One button in the header for the questions waiting on the person.
  d.tabCoordBadge.hidden = answerable.length === 0;
  d.tabCoordBadge.textContent = String(answerable.length);
  d.mainBanner.hidden = answerable.length === 0;
  d.mainBanner.textContent = `質問 ${answerable.length} 件へ移動`;
  w.firstOpenCard = waiting[0]?.card ?? null;

  const visible = ordered.filter((item) => w.detail.main || !item.internal).map((item) => item.node);
  const tail = [];
  if (w.live.main) tail.push(w.live.main.node);
  const undeliveredCount = (view.undelivered ?? []).length;
  const summary = undeliveredSummary(undeliveredCount);
  if (summary) tail.push(summary);

  keepScroll(d.mainScroll, w.firstMain || w.forceMainBottom, () => {
    d.mainChat.replaceChildren(...visible, ...tail);
  });
  w.firstMain = false;
  w.forceMainBottom = false;
}

/* ---------- Right pane ---------- */

function renderSub() {
  const w = ws;
  const d = w.dom;
  const project = w.project;
  d.subToggle.input.checked = w.detail.sub;
  syncLive(w, "sub", w.threadId, w.data.thread?.view);

  if (!w.threadId) {
    renderSubEmpty();
    return;
  }

  const clearButton = el("button", {
    type: "button",
    class: "btn-sm btn-ghost",
    "aria-label": "選択を解除",
    title: "選択を解除",
    text: "×",
    onclick: () => {
      if (!ws) return;
      ws.tab = "list";
      location.hash = projectHash(ws.project);
    },
  });

  if (w.data.threadError) {
    d.subHead.replaceChildren(
      el("div", { class: "pane-head-row" }, el("h2", { class: "pane-title", text: w.threadId }), clearButton),
    );
    d.subGuide.replaceChildren(
      el(
        "div",
        { class: "notice notice-error small" },
        el("div", { class: "line-icon icon-warn", text: `読めなかった（${w.data.threadError.message}）` }),
      ),
    );
    d.subSections.replaceChildren();
    d.subToggle.node.hidden = true;
    d.subScroll.replaceChildren();
    d.subFoot.hidden = true;
    return;
  }

  const data = w.data.thread;
  if (!data) {
    d.subHead.replaceChildren(
      el("div", { class: "pane-head-row" }, el("h2", { class: "pane-title", text: w.threadId }), clearButton),
    );
    d.subGuide.replaceChildren();
    d.subSections.replaceChildren();
    d.subToggle.node.hidden = true;
    d.subScroll.replaceChildren(el("p", { class: "muted small", text: "読み込み中…" }));
    d.subFoot.hidden = true;
    return;
  }

  const view = data.view;
  const id = w.threadId;
  d.subHead.replaceChildren(
    el(
      "div",
      { class: "pane-head-row" },
      el("h2", { class: "pane-title", text: view.title || id }),
      clearButton,
    ),
    el(
      "div",
      { class: "marks" },
      stateBadge(view.state),
      view.agent ? el("span", { class: "badge badge-subtle", text: view.agent }) : null,
      el("span", { class: "badge badge-subtle", text: id }),
      view.branch ? el("span", { class: "badge badge-subtle", text: view.branch }) : null,
      view.turns > 0 ? el("span", { class: "badge badge-subtle", text: `${view.turns} ターン` }) : null,
      view.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
    ),
  );
  const guide = threadGuide(view, data);
  d.subGuide.replaceChildren(...(guide ? [guide] : []));

  // Section switcher: conversation / diff / close.
  const canClose = !w.archived && view.state !== "done";
  if (!canClose && w.section === "close") w.section = "chat";
  const fileCount = data.diff ? diffFiles(data.diff.files).length : 0;
  const sections = [
    { id: "chat", label: "会話" },
    { id: "diff", label: data.diff ? `差分 ${fileCount}` : "差分" },
    canClose ? { id: "close", label: "閉じる" } : null,
  ].filter(Boolean);
  d.subSections.replaceChildren(
    ...sections.map((s) =>
      el("button", {
        type: "button",
        role: "tab",
        class: w.section === s.id ? "seg-btn is-active" : "seg-btn",
        "aria-selected": w.section === s.id ? "true" : "false",
        text: s.label,
        onclick: () => setSection(s.id),
      }),
    ),
  );
  d.subToggle.node.hidden = w.section !== "chat";

  const canSend = id !== "coord" && view.state !== "done" && view.state !== "failed";
  const writable = canSend && !w.archived;
  d.subComposer.setMode(writable);
  d.subFoot.hidden = !(w.section === "chat" && canSend);

  if (w.section === "diff") {
    d.subScroll.replaceChildren(...diffSection(view, data));
    return;
  }
  if (w.section === "close") {
    d.subScroll.replaceChildren(...closeSection(project, id, view, data));
    return;
  }
  const toEnd = w.scrollSubToEnd;
  keepScroll(d.subScroll, toEnd, () => {
    d.subScroll.replaceChildren(el("div", { class: "chat" }, ...threadChat(project, view, data, writable)));
  });
  w.scrollSubToEnd = false;
}

function renderSubEmpty() {
  const d = ws.dom;
  d.subHead.replaceChildren(
    el("div", { class: "pane-head-row" }, el("h2", { class: "pane-title", text: "スレッド" })),
  );
  d.subSections.replaceChildren();
  d.subToggle.node.hidden = true;
  d.subFoot.hidden = true;
  const attention = workerThreads().filter((t) => ATTENTION_STATES.has(t.state));
  d.subGuide.replaceChildren();
  if (attention.length === 0) {
    d.subScroll.replaceChildren();
    return;
  }
  d.subScroll.replaceChildren(
    el(
      "div",
      { class: "quick-list" },
      ...attention.map((t) =>
        el(
          "button",
          {
            type: "button",
            class: "quick-btn",
            onclick: () => openThread(t.thread, t.state === "review_ready" ? "diff" : null),
          },
          stateBadge(t.state),
          el("span", { class: "quick-title-text", text: t.title || t.thread }),
          el("span", { class: "muted small", text: t.thread }),
        ),
      ),
    ),
  );
}

// What the person can do with this thread now: buttons, plus one short line when needed.
function threadGuide(view, data) {
  const lines = [];
  const actions = [];
  const sectionButton = (section, label, primary = false) =>
    el("button", {
      type: "button",
      class: primary ? "btn-sm btn-primary" : "btn-sm",
      text: label,
      onclick: () => setSection(section),
    });

  if (view.state === "blocked" && !ws.archived) {
    actions.push(
      el("button", {
        type: "button",
        class: "btn-sm btn-primary",
        text: "質問に答える",
        onclick: () => {
          if (!ws) return;
          setSection("chat");
          const node = ws.dom.subScroll.querySelector(".card:not(.card-closed)");
          if (node) node.scrollIntoView({ block: "center" });
        },
      }),
    );
  } else if (view.state === "review_ready" && !ws.archived && ws.section !== "close") {
    if (canMerge(view, data)) {
      if (ws.section !== "diff") actions.push(sectionButton("diff", "差分を見る"));
      actions.push(
        mergeCloseButton(ws.project, ws.threadId, view, data),
        verdictButton(ws.project, ws.threadId, VERDICT_MAP.discarded, "btn-sm btn-secondary"),
      );
    } else {
      actions.push(sectionButton("close", "閉じる", true));
    }
  } else if (view.state === "failed") {
    if (view.reason) lines.push(el("div", { class: "line-icon icon-warn", text: view.reason }));
    if (!ws.archived) actions.push(
      el("button", {
        type: "button",
        class: "btn-sm",
        text: "調整役に伝える",
        onclick: () => {
          if (!ws) return;
          ws.tab = "coord";
          applyTab();
          ws.dom.mainComposer.box.focus();
        },
      }),
      sectionButton("close", "閉じる"),
    );
  } else if (view.state === "done") {
    lines.push(el("div", { class: "line-icon icon-done", text: doneLabel(data) }));
  } else if (view.state === "waiting" && view.after.length > 0) {
    lines.push(el("div", { class: "line-icon icon-wait", text: `${view.after.join(", ")} の完了待ち` }));
  } else if (view.state === "paused" && view.reason) {
    lines.push(el("div", { class: "line-icon icon-pause", text: view.reason }));
  }

  if (lines.length === 0 && actions.length === 0) return null;
  return el(
    "div",
    { class: `guide-box guide-${view.state}` },
    ...lines,
    actions.length > 0 ? el("div", { class: "guide-actions" }, ...actions) : null,
  );
}

// "採用で完了" from the last thread.closed.
function doneLabel(data) {
  const closed = data.events.filter((e) => e.kind === "thread.closed").at(-1);
  const info = closed?.verdict ? VERDICT_MAP[closed.verdict] : null;
  return info ? `${info.desc}で完了` : closed?.verdict ? `${closed.verdict}で完了` : "完了";
}

function threadChat(project, view, data, writable) {
  const events = Array.isArray(data.events) ? data.events : [];
  const undelivered = new Set((view.undelivered ?? []).map((e) => e.seq));
  const cards = new Map((view.cards ?? []).map((c) => [c.card, c]));
  const showAll = ws.detail.sub;
  const nodes = [];
  const add = (node, internal = false) => {
    if (internal && !showAll) return;
    nodes.push(node);
  };
  const decorate = conversation(ws, "sub", events, writable);
  const addMessage = (event, props) => add(decorate(event, bubble({ ...event, ...props })));
  const agentName = view.agent ? `スレッド（${view.agent}）` : "スレッド";

  for (const e of events) {
    if (e.kind === "thread.created") {
      add(divider({ text: `作成${e.agent ? `（${e.agent}）` : ""}`, at: e.at }));
      if (e.briefHead) {
        add(
          el(
            "details",
            { class: "brief" },
            el("summary", { text: "依頼文" }),
            el("div", { class: "brief-text", text: e.briefHead }),
          ),
        );
      }
    } else if (e.kind === "message") {
      if (isPerson(e)) {
        addMessage(e, { side: "right", who: personLabel(e), undelivered: undelivered.has(e.seq) });
      } else {
        addMessage(e, { side: "left", who: `${e.from || "エージェント"} からの伝言`, undelivered: undelivered.has(e.seq), tone: "relay" });
      }
    } else if (e.kind === "post" || e.kind === "reply") {
      addMessage(e, { side: "left", who: agentName });
    } else if (e.kind === "handoff") {
      addMessage(e, { side: "left", who: `${agentName}・引き継ぎ`, tone: "relay" });
    } else if (e.kind === "ask") {
      const card = cards.get(`c-${e.seq}`);
      if (card) add(decorate({ ...e, ...card }, el("div", { class: "msg msg-left msg-card" }, cardBlock(project, card, view, { inMain: false }))));
      else add(logLine(e), true);
    } else if (e.kind === "card.answered") {
      if (undelivered.has(e.seq)) {
        add(divider({ text: `${e.card ?? "質問"} への回答は${UNDELIVERED_LABEL}`, at: e.at, tone: "pending" }));
      } else {
        add(logLine(e), true);
      }
    } else if (e.kind === "report") {
      if (REPORT_DIVIDER_STATES.has(e.state)) {
        const actions =
          e.state === "review_ready"
            ? [
                el("button", { type: "button", class: "btn-sm", text: "差分を見る", onclick: () => setSection("diff") }),
              ]
            : [];
        add(divider({ text: stateLabel(e.state), at: e.at, tone: e.state, actions }));
      } else {
        add(logLine(e), true);
      }
    } else if (e.kind === "thread.closed") {
      const info = e.verdict ? VERDICT_MAP[e.verdict] : null;
      add(divider({ text: info ? `${info.desc}で完了` : "完了", at: e.at, tone: "done" }));
    } else if (e.kind === "thread.failed") {
      add(divider({ text: `失敗${why(e.reason)}`, at: e.at, tone: "failed" }));
    } else if (e.kind === "thread.paused") {
      add(divider({ text: `一時停止${why(e.reason)}`, at: e.at, tone: "paused" }));
    } else if (e.kind === "wake.failed") {
      add(divider({ text: `起動できなかった${why(e.reason)}`, at: e.at, tone: "failed" }));
    } else if (e.kind === "file.put") {
      add(divider({ text: `${e.path ?? ""} を棚へ`, at: e.at }));
    } else if (e.kind === "memory.proposed") {
      add(divider({ text: `記憶 ${e.topic ?? ""} の${e.op === "append" ? "追記" : "置き換え"}を提案`, at: e.at }));
    } else if (e.kind === "memory.accepted" || e.kind === "memory.applied" || e.kind === "memory.rejected") {
      const label = { "memory.accepted": "記憶の承認", "memory.applied": "記憶へ反映", "memory.rejected": "記憶の却下" }[e.kind];
      add(divider({ text: `${label}${why(e.topic)}`, at: e.at }));
    } else if (INTERNAL_EVENTS.has(e.kind)) {
      add(logLine(e), true);
    } else {
      add(divider({ text: `${e.kind}（${eventSummary(e)}）`, at: e.at }));
    }
  }
  if (ws.live.sub) nodes.push(ws.live.sub.node);
  const summary = undeliveredSummary((view.undelivered ?? []).length);
  if (summary) nodes.push(summary);
  return nodes;
}

// Lines of `git diff --stat`, without the summary line.
function diffFiles(stat) {
  return String(stat ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("|"))
    .map((line) => {
      const bar = line.lastIndexOf("|");
      return { path: line.slice(0, bar).trim(), stat: line.slice(bar + 1).trim() };
    });
}

function patchFiles(patch) {
  const files = [];
  let current = null;
  for (const line of String(patch ?? "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = / b\/(.+)$/.exec(line);
      current = { path: match ? match[1] : line.slice(11), lines: [] };
      files.push(current);
    }
    if (!current) {
      current = { path: "", lines: [] };
      files.push(current);
    }
    current.lines.push(line);
  }
  return files;
}

function diffCounts(lines) {
  let add = 0;
  let del = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) add += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) del += 1;
  }
  return { add, del };
}

// Digits of the largest line number in a file's hunks (1–6), for the number column's width.
function lineDigits(lines) {
  let max = 1;
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const before = Number(hunk[1]) + Number(hunk[2] ?? 1);
    const after = Number(hunk[3]) + Number(hunk[4] ?? 1);
    max = Math.max(max, before, after);
  }
  return Math.min(6, Math.max(1, String(max).length));
}

// One file's patch through diff2html (sanitized), or the plain coloured fallback.
function diffBody(lines) {
  if (lib.diff2html && lib.purify) {
    try {
      const html = lib.diff2html.html(lines.join("\n"), {
        drawFileList: false,
        outputFormat: "line-by-line",
        matching: "lines",
        colorScheme: "auto",
      });
      const fragment = lib.purify.sanitize(html, {
        RETURN_DOM_FRAGMENT: true,
        FORBID_TAGS: ["style", "script", "form", "input", "button"],
        FORBID_ATTR: ["style"],
      });
      return el("div", { class: `d2h-host digits-${lineDigits(lines)}` }, fragment);
    } catch {
      // Fall through to the plain view.
    }
  }
  return patchBlock(lines);
}

function patchBlock(lines) {
  const pre = el("pre", { class: "diff" });
  for (const line of lines) {
    let cls = "diff-line";
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) cls += " diff-file";
    else if (line.startsWith("@@")) cls += " diff-hunk";
    else if (line.startsWith("+")) cls += " diff-add";
    else if (line.startsWith("-")) cls += " diff-del";
    pre.append(el("span", { class: cls, text: line }), "\n");
  }
  return pre;
}

function diffSummary(file) {
  const { add, del } = diffCounts(file.lines);
  return el(
    "summary",
    {},
    el("code", { class: "diff-file-name", text: file.path || "(差分)" }),
    el("span", { class: "diff-count diff-count-add", text: `+${add}` }),
    el("span", { class: "diff-count diff-count-del", text: `−${del}` }),
  );
}

function hasDiff(diff) {
  return Boolean(diff?.patch?.trim() || diff?.files?.trim());
}

function canMerge(view, data) {
  return !ws.archived && hasDiff(data.diff) && view.state !== "done" && view.state !== "working";
}

function mergeCloseButton(project, id, view, data) {
  const btn = el("button", {
    type: "button",
    class: "btn-primary btn-merge",
    text: `${data.diff.branch} を取り込む（passkey）`,
    title: `${data.diff.branch} を取り込んで閉じる`,
    // Older servers accept close challenges but ignore merge.
    disabled: !Object.hasOwn(view, "targetRef"),
    onclick: () => closeThread(project, id, VERDICT_MAP.adopted, [btn], { merge: true }),
  });
  return btn;
}

function targetSection(view) {
  const w = ws;
  const id = w.threadId;
  const editable = !w.archived && view.state !== "done";
  const target = view.targetRef ?? "";
  if (!editable) {
    return target ? el("div", { class: "target-ref" }, "取り込み先", el("code", { text: target })) : null;
  }
  if (w.targetEditor?.id === id && w.targetEditor.ref === target) return w.targetEditor.node;

  const input = el("input", { type: "text", value: target, required: true, autocomplete: "off", spellcheck: "false" });
  const save = el("button", { type: "submit", class: "btn-sm btn-secondary", text: "保存" });
  const node = el("details", { class: "target-editor", open: w.targetEditor?.id === id && w.targetEditor.node.open },
    el("summary", {},
      target ? "取り込み先 " : "取り込み先を設定",
      target ? el("code", { text: target }) : null,
    ),
    el("form", {
      class: "target-form",
      onsubmit: async (event) => {
        event.preventDefault();
        const targetRef = input.value.trim();
        if (!targetRef || w !== ws || w.archived || w.busy || w.threadId !== id) return;
        input.disabled = true;
        save.disabled = true;
        w.busy += 1;
        try {
          await api(`${projectBase(w.project)}/threads/${encodeURIComponent(id)}/target`, { targetRef });
          if (ws === w) {
            node.open = false;
            say("");
          }
        } catch (error) {
          if (ws === w) say(`取り込み先を保存できませんでした（${error.message}）`, "error");
        } finally {
          w.busy -= 1;
          input.disabled = false;
          save.disabled = false;
          if (ws === w) await syncAfterAction();
        }
      },
    }, el("label", {}, "取り込み先 ref", input), save),
  );
  w.targetEditor = { id, ref: target, node };
  return node;
}

function diffSection(view, data) {
  const diff = data.diff;
  if (!hasDiff(diff)) {
    return [
      targetSection(view),
      el("p", { class: "line-icon icon-empty", text: "変更なし" }),
      !ws.archived && view.state !== "done" ? closeCta() : null,
    ].filter(Boolean);
  }
  const files = diffFiles(diff.files);
  const patches = patchFiles(diff.patch);
  const fileNodes = new Map();
  const patchNodes = patches.map((file) => {
    const details = el(
      "details",
      { class: "diff-file-block", open: patches.length <= 8 },
      diffSummary(file),
      diffBody(file.lines),
    );
    if (file.path) fileNodes.set(file.path, details);
    return details;
  });

  const out = [
    el(
      "div",
      { class: "panel diff-summary" },
      el("div", { class: "diff-branch" }, el("code", { text: diff.branch })),
      targetSection(view),
      files.length > 0
        ? el(
            "ul",
            { class: "diff-file-list" },
            ...files.map((f) =>
              el(
                "li",
                {},
                el("button", {
                  type: "button",
                  class: "link-btn",
                  text: f.path,
                  onclick: () => {
                    const target = fileNodes.get(f.path) ??
                      [...fileNodes.entries()].find(([p]) => f.path.endsWith(p.split("/").pop() ?? ""))?.[1];
                    if (target) {
                      target.open = true;
                      target.scrollIntoView({ block: "start" });
                    }
                  },
                }),
                el("span", { class: "diff-stat", text: f.stat }),
              ),
            ),
          )
        : el("pre", { text: diff.files }),
    ),
    view.state !== "review_ready" && canMerge(view, data)
      ? mergeCloseButton(ws.project, ws.threadId, view, data)
      : null,
  ].filter(Boolean);
  if (diff.truncated) {
    const shown = String(diff.patch ?? "").split("\n").length;
    out.push(el("p", { class: "line-icon icon-warn small", text: `先頭 ${shown} 行まで表示` }));
  }
  out.push(...patchNodes);
  if (!ws.archived && view.state !== "done") out.push(closeCta());
  return out;
}

function closeCta() {
  return el(
    "div",
    { class: "cta" },
    el("button", {
      type: "button",
      class: "btn-secondary",
      text: "取り込まずに閉じる",
      onclick: () => setSection("close"),
    }),
  );
}

function verdictButton(project, id, verdict, className = "btn-secondary") {
  const button = el("button", {
    type: "button", class: className, text: verdict.label, title: "passkey",
    onclick: () => closeThread(project, id, verdict, [button]),
  });
  return button;
}

function closeSection(project, id, view, data) {
  const otherVerdicts = VERDICTS.filter((verdict) => verdict.id !== "discarded");
  return [
    targetSection(view),
    el(
      "div",
      { class: "close-actions" },
      canMerge(view, data) ? mergeCloseButton(project, id, view, data) : null,
      verdictButton(project, id, VERDICT_MAP.discarded),
    ),
    el(
      "details",
      { class: "panel close-verdicts" },
      el("summary", { text: "その他の結果で閉じる" }),
      el("div", { class: "close-actions" }, ...otherVerdicts.map((verdict) =>
        verdictButton(project, id, verdict),
      )),
    ),
  ].filter(Boolean);
}

/* ---------- passkey enrolment ---------- */

function enroll() {
  document.title = "passkey の登録 - casm";
  homeLink.setAttribute("href", "/");
  setBreadcrumbs([{ label: "passkey の登録" }]);
  const token = location.hash.slice(1);

  if (!token) {
    main.replaceChildren(
      el("h1", { text: "passkey の登録" }),
      el("p", { class: "line-icon icon-warn", text: "登録用の URL ではない" }),
      el("pre", { text: "casm web enroll" }),
    );
    return;
  }

  const name = el("input", {
    type: "text",
    placeholder: "端末の名前（例: iPhone）",
    "aria-label": "端末の名前",
  });

  const submitBtn = el("button", {
    type: "button",
    class: "btn-primary",
    text: "この端末を登録",
  });

  submitBtn.addEventListener("click", async () => {
    submitBtn.disabled = true;
    name.disabled = true;
    submitBtn.textContent = "登録中…";
    try {
      if (!navigator.credentials) {
        throw new Error("このブラウザは passkey 非対応");
      }
      const options = await api("/api/enroll/options", { token });
      const credential = await navigator.credentials.create({
        publicKey: {
          ...options,
          challenge: b64.toBuffer(options.challenge),
          user: { ...options.user, id: b64.toBuffer(options.user.id) },
          excludeCredentials: options.excludeCredentials.map((c) => ({
            type: c.type,
            id: b64.toBuffer(c.id),
          })),
        },
      });
      const result = await api("/api/enroll", {
        token,
        name: name.value,
        credential: {
          id: credential.id,
          response: {
            clientDataJSON: b64.fromBuffer(credential.response.clientDataJSON),
            attestationObject: b64.fromBuffer(credential.response.attestationObject),
          },
        },
      });
      history.replaceState(null, "", "/");
      homeLink.setAttribute("href", "#/");
      main.replaceChildren(
        el("h1", { text: "この端末を登録しました" }),
        el("p", { class: "muted small", text: `${result.name}（${result.id.slice(0, 12)}…）` }),
      );
    } catch (error) {
      say(`登録できなかった（${error.message}）`, "error");
      submitBtn.disabled = false;
      name.disabled = false;
      submitBtn.textContent = "この端末を登録";
    }
  });

  main.replaceChildren(
    el("h1", { text: "passkey の登録" }),
    el("div", { class: "panel" }, el("div", { class: "composer" }, name, submitBtn)),
  );
}

/* ---------- Routing ---------- */

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (parts[0] === "p" && parts[1]) {
    return { project: parts[1], threadId: parts[2] === "t" && parts[3] ? parts[3] : null };
  }
  return { project: null, threadId: null };
}

async function route() {
  const seq = ++routeSeq;
  const target = location.pathname === "/enroll" ? { project: null, threadId: null } : parseHash();
  watchSystem();
  scheduleUpdateCheck();

  // Inside the same project: switch the thread pane only, keep SSE, drafts and toggles.
  if (location.pathname !== "/enroll" && target.project && ws && ws.project === target.project) {
    try {
      await selectThread(target.threadId);
    } catch (error) {
      say(error.message, "error");
    }
    return;
  }

  say("");
  setConnection(null, "");
  currentRedraw = null;
  stopWatching();
  leaveWorkspace();

  try {
    if (location.pathname === "/enroll") {
      refreshButton.hidden = true;
      enroll();
      return;
    }
    homeLink.setAttribute("href", "#/");
    refreshButton.hidden = false;

    if (target.project) {
      await enterWorkspace(target.project, target.threadId);
      return;
    }
    const redraw = () => projects(seq);
    currentRedraw = redraw;
    await redraw();
  } catch (error) {
    if (seq !== routeSeq) return;
    leaveWorkspace();
    stopWatching();
    setConnection(null, "");
    main.replaceChildren(
      el(
        "div",
        { class: "notice notice-error" },
        el("p", { class: "guide-title", text: "画面を読み込めませんでした" }),
        el("p", { class: "guide-body small", text: error.message }),
      ),
    );
  }
}

window.addEventListener("hashchange", route);
route();
