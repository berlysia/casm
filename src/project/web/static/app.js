// casm web window. Everything agents wrote is put on the page with textContent only.
const main = document.getElementById("main");
const where = document.getElementById("where");
const homeLink = document.getElementById("home");
const connectionBadge = document.getElementById("connection");
const refreshButton = document.getElementById("refresh");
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
  { id: "adopted", label: "採用", desc: "変更をそのまま取り込んだ" },
  { id: "patched", label: "修正して採用", desc: "手直しを加えて取り込んだ" },
  { id: "redone", label: "やり直し", desc: "方針を見直して別スレッドでやり直す" },
  { id: "discarded", label: "破棄", desc: "成果物は使わずに閉じる" },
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

const PASSKEY_MISSING_MESSAGE =
  "passkey が未登録です。hub 端末の `casm web enroll` が出す URL をこの端末で開いてください";

// Libraries served by casm web itself under /vendor/ (allow-listed in vendor.ts; no CDN).
// Markdown and diffs fall back to plain text when they are missing; marked's and diff2html's
// output is never put on the page without DOMPurify.
const lib = { marked: null, purify: null, diff2html: null };

const MD_TAGS = [
  "p",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "b",
  "i",
  "del",
  "s",
  "code",
  "pre",
  "a",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "blockquote",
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
  const [markedMod, purifyMod, diffLoaded, cjkMod] = await Promise.allSettled([
    import("/vendor/marked.esm.js"),
    import("/vendor/purify.es.mjs"),
    loadClassicScript("/vendor/diff2html.min.js"),
    import("/vendor/marked-cjk-friendly.js"),
  ]);
  const purify = purifyMod.status === "fulfilled" ? purifyMod.value.default : null;
  if (!purify || purify.isSupported === false || typeof purify.sanitize !== "function") return;
  lib.purify = purify;
  if (markedMod.status === "fulfilled") {
    const { Marked, marked } = markedMod.value;
    lib.marked = Marked ? new Marked({ gfm: true, breaks: true, async: false }) : marked;
    // CommonMark does not close **…** next to Japanese punctuation such as 「」 or ：.
    if (cjkMod.status === "fulfilled") lib.marked.use(cjkMod.value.default());
  }
  if (diffLoaded.status === "fulfilled" && typeof globalThis.Diff2Html?.html === "function") {
    lib.diff2html = globalThis.Diff2Html;
  }
}

const vendorsReady = loadVendors().catch(() => undefined);

// Links: absolute http(s) only, opened in a new tab without referrer or opener.
function fixLinks(root) {
  for (const anchor of root.querySelectorAll("a")) {
    const href = (anchor.getAttribute("href") ?? "").trim();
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
function richText(text, className) {
  const value = String(text ?? "").slice(0, 8000);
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
    fixLinks(fragment);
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
  for (const child of children)
    if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

// replaceChildren() turns null into the text "null"; skip absent children.
function fill(node, ...children) {
  node.replaceChildren(
    ...children.filter((child) => child !== null && child !== undefined && child !== false),
  );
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

function verdictLabel(verdict) {
  if (!verdict) return "記録なし";
  const info = VERDICT_MAP[verdict];
  return info ? `${info.label}（${info.id}）` : verdict;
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
  return el("time", {
    class: "msg-time",
    datetime: iso,
    title: formatTime(iso),
    text: chatTime(iso),
  });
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
  fill(where, ...nodes);
}

refreshButton.addEventListener("click", async () => {
  if (!currentRedraw) return;
  refreshButton.disabled = true;
  refreshButton.textContent = "更新中…";
  try {
    await currentRedraw();
    say("最新の状態を読み込みました", "info");
  } catch (error) {
    say(`更新できなかった　${error.message}`, "error");
  } finally {
    refreshButton.disabled = false;
    refreshButton.textContent = "更新";
  }
});

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new Error(value?.error ?? `HTTP ${response.status}`);
  return value;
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
function watch(project, onChange) {
  stopWatching();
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
      onChange().catch((error) => say(error.message, "error"));
    }, 200);
  });
}

function stopWatching() {
  if (source) source.close();
  source = null;
}

// A passkey assertion for a challenge the window issued.
async function sign(options) {
  if (!navigator.credentials) {
    throw new Error("このブラウザでは passkey（WebAuthn）を利用できません");
  }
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
function composerBlock({ placeholder, buttonLabel, onSubmit, label }) {
  const box = el("textarea", { placeholder, rows: "2", "aria-label": label ?? placeholder });
  const button = el("button", { type: "button", class: "btn-primary", text: buttonLabel });
  const hint = el("span", {
    class: "muted small composer-hint",
    text: "Ctrl+Enter / Cmd+Enter で送信",
  });
  let busy = false;

  const submit = async () => {
    if (busy) return;
    if (!box.value.trim()) {
      say("内容を入力してください", "error");
      box.focus();
      return;
    }
    busy = true;
    button.disabled = true;
    box.disabled = true;
    button.textContent = "送信中…";
    try {
      await onSubmit(box.value.trim());
      box.value = "";
    } catch (error) {
      say(`送れなかった　${error.message}`, "error");
    } finally {
      busy = false;
      button.disabled = false;
      box.disabled = false;
      button.textContent = buttonLabel;
    }
  };

  button.addEventListener("click", submit);
  box.addEventListener("keydown", (event) => {
    if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });

  const node = el(
    "div",
    { class: "composer" },
    box,
    el("div", { class: "composer-actions" }, hint, button),
  );
  return { node, box, button };
}

async function projects(seq) {
  document.title = "casm";
  setBreadcrumbs([]);
  const list = await api("/api/projects");
  if (seq !== routeSeq) return;
  if (list.length === 0) {
    fill(
      main,
      el("h1", { text: "プロジェクト" }),
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "guide-title", text: "端末でプロジェクトを作る" }),
        el(
          "ol",
          { class: "steps" },
          el(
            "li",
            {},
            el("div", { text: "作る" }),
            el("pre", { text: "casm project init <プロジェクト名> --cwd <リポジトリのパス>" }),
          ),
          el("li", {}, el("div", { text: "hub を起動する" }), el("pre", { text: "casm hub run" })),
          el(
            "li",
            {},
            el("div", { text: "調整役に頼む" }),
            el("pre", { text: 'casm say <プロジェクト名> -- "やりたいこと"' }),
          ),
        ),
      ),
    );
    return;
  }

  fill(
    main,
    el("h1", { text: "プロジェクト" }),
    el(
      "div",
      { class: "project-list" },
      ...list.map((p) => {
        const marks = el(
          "span",
          { class: "marks" },
          p.cards > 0
            ? el("span", { class: "badge badge-alert", text: `回答待ち ${p.cards} 件` })
            : null,
          el("span", {
            class: "badge badge-subtle",
            text: `進行中 ${p.open} / 全 ${p.threads} スレッド`,
          }),
        );
        return el(
          "a",
          {
            href: projectHash(p.name),
            class: p.cards > 0 ? "project-card has-cards" : "project-card",
          },
          el("span", { class: "project-name", text: p.name }),
          marks,
        );
      }),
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
    parts.push(`配達　${event.seqs.map((s) => `#${s}`).join(", ")}`);
  } else if (event.kind === "turn.finished") {
    if (event.turn !== undefined) parts.push(`turn ${event.turn}`);
    if (event.status) parts.push(`status: ${event.status}`);
    if (event.reason) parts.push(`理由　${event.reason}`);
  } else if (event.kind === "report") {
    if (event.about) parts.push(`${event.about}`);
    if (event.state) parts.push(stateLabel(event.state));
    if (event.card) parts.push(event.card);
  } else if (event.kind === "state") {
    parts.push(
      `${stateLabel(String(event.state ?? ""))}${event.reason ? ` — ${event.reason}` : ""}`,
    );
  } else if (event.kind === "progress" && Array.isArray(event.items)) {
    parts.push(
      event.items
        .map((i) => `${i.status === "done" ? "✓" : i.status === "doing" ? "▶" : "○"} ${i.text}`)
        .join(" / "),
    );
  } else if (event.kind === "card.answered") {
    parts.push(`${event.card ?? ""}: ${event.option}. ${event.label ?? ""}`);
  } else {
    const body = event.text ?? event.question ?? event.reason ?? event.title ?? event.state ?? "";
    if (body) parts.push(clip(body, 200));
  }
  return parts.join("  ");
}

// The moving "working…" line at the end of a conversation while a turn runs.
function workingIndicator(label, progress) {
  return el(
    "div",
    { class: "working", role: "status", "aria-live": "polite" },
    el(
      "div",
      { class: "working-head" },
      el(
        "span",
        { class: "working-dots", "aria-hidden": "true" },
        el("span", { class: "dot" }),
        el("span", { class: "dot" }),
        el("span", { class: "dot" }),
      ),
      el("span", { class: "working-text", text: `${label}作業中…` }),
    ),
    progressList(progress),
  );
}

function undeliveredSummary(count) {
  if (count <= 0) return null;
  return el(
    "div",
    { class: "undelivered-note", role: "note" },
    el("strong", { text: `${UNDELIVERED_LABEL} ${count} 件` }),
  );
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
    card.answered === null &&
    !card.withdrawn &&
    owner &&
    owner.state !== "done" &&
    owner.state !== "failed";
  const metaLeft = el("div", { class: "marks" });
  if (inMain && owner) {
    if (owner.role === "coordinator" || owner.thread === "coord") {
      metaLeft.append(el("span", { class: "badge", text: "調整役からの質問" }));
    } else {
      metaLeft.append(el("strong", { class: "card-owner", text: owner.title || owner.thread }));
      if (owner.title && owner.title !== owner.thread) {
        metaLeft.append(el("span", { class: "badge badge-subtle", text: owner.thread }));
      }
      metaLeft.append(stateBadge(owner.state));
    }
  }
  metaLeft.append(el("span", { class: "badge badge-subtle", text: card.card }));
  if (card.tainted)
    metaLeft.append(el("span", { class: "badge badge-tainted", text: "外を読んだ" }));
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
      optionList.append(
        el(
          "div",
          {
            class:
              chosen === number
                ? "option-item option-static is-chosen"
                : "option-item option-static",
          },
          el("div", {
            class: "option-static-label",
            text: `${chosen === number ? "✓ " : ""}${number}. ${option.label}${recommended ? "（推奨）" : ""}`,
          }),
          el("div", { class: "option-consequence", text: option.consequence }),
        ),
      );
    }
  });

  let note;
  if (answerable) {
    note = null;
  } else if (card.answered) {
    note = el("p", {
      class: "card-note card-note-answered",
      text: `回答済み　${card.answered.option}. ${card.answered.label}`,
    });
  } else if (card.withdrawn) {
    note = el("p", {
      class: "card-note",
      text: "スレッドが先に進んだため取り下げ",
    });
  } else {
    note = el("p", {
      class: "card-note",
      text: "スレッドが終了したため回答できません",
    });
  }

  return el(
    "div",
    {
      class: answerable
        ? "card"
        : `card card-closed${card.answered ? " is-answered" : ""}${card.withdrawn ? " is-withdrawn" : ""}`,
    },
    el("div", { class: "card-meta" }, metaLeft, metaRight),
    richText(card.question, "card-question"),
    note,
    optionList,
  );
}

async function answer(project, card, option, buttons) {
  for (const btn of buttons) btn.disabled = true;
  if (ws) ws.busy += 1;
  try {
    say("passkey で確かめています…", "info");
    const base = `${projectBase(project)}/cards/${encodeURIComponent(card)}`;
    const options = await api(`${base}/challenge`, { option });
    if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
      say(PASSKEY_MISSING_MESSAGE, "error");
      return;
    }
    const result = await api(`${base}/answer`, { credential: await sign(options) });
    say(`${result.card} に ${result.option}（${result.label}）と答えました`, "ok");
  } catch (error) {
    say(`答えられなかった　${error.message}`, "error");
  } finally {
    for (const btn of buttons) btn.disabled = false;
    if (ws) ws.busy = Math.max(0, ws.busy - 1);
    await syncAfterAction();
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

// merge: merge the thread's branch into the repository's current branch (--no-ff), then close.
async function closeThread(project, id, verdict, buttons, { merge = false } = {}) {
  for (const btn of buttons) btn.disabled = true;
  if (ws) ws.busy += 1;
  try {
    say(
      merge ? "取り込みの準備を確かめ、passkey で承認します…" : "passkey で確かめています…",
      "info",
    );
    const base = `${projectBase(project)}/threads/${encodeURIComponent(id)}`;
    const options = await api(
      `${base}/close-challenge`,
      merge ? { verdict: verdict.id, merge: true } : { verdict: verdict.id },
    );
    if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
      say(PASSKEY_MISSING_MESSAGE, "error");
      return;
    }
    const result = await api(`${base}/close`, { credential: await sign(options) });
    if (merge && result?.merged) {
      const m = result.merged;
      say(
        `${m.branch} を ${m.into} に取り込み（${String(m.commit ?? "").slice(0, 10)}）、「${verdict.label}（${verdict.id}）」で閉じました`,
        "ok",
      );
    } else if (merge) {
      say(
        `${id} は「${verdict.label}（${verdict.id}）」で閉じましたが、取り込みの結果が返りませんでした。サーバが取り込みに対応しているか確かめてください`,
        "error",
      );
    } else {
      say(`${id} を「${verdict.label}（${verdict.id}）」で閉じました`, "ok");
    }
    if (ws && ws.threadId === id) ws.section = "chat";
  } catch (error) {
    say(`${merge ? "取り込んで閉じられなかった" : "閉じられなかった"}: ${error.message}`, "error");
  } finally {
    for (const btn of buttons) btn.disabled = false;
    if (ws) ws.busy = Math.max(0, ws.busy - 1);
    await syncAfterAction();
  }
}

function drawerSection(key, title, loader) {
  const body = el("div", { class: "drawer-body" });
  const details = el("details", { class: "drawer" }, el("summary", { text: title }), body);
  let loaded = false;

  const load = async () => {
    if (loaded) return;
    loaded = true;
    fill(body, el("p", { class: "muted small", text: "読み込み中…" }));
    try {
      const content = await loader();
      fill(body, ...content);
    } catch (error) {
      loaded = false;
      fill(body, el("p", { class: "muted small", text: `読めなかった　${error.message}` }));
    }
  };

  details.addEventListener("toggle", () => {
    if (details.open) load();
  });

  const reload = () => {
    loaded = false;
    if (details.open) load();
  };
  return { node: details, reload, key };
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
  d.drawers = [
    drawerSection("memory", "プロジェクトの記憶", async () => {
      const mem = await api(`${projectBase(project)}/memory`);
      const out = [];
      if (mem.index && mem.index.trim() !== "") out.push(el("pre", { text: mem.index }));
      if (Array.isArray(mem.topics) && mem.topics.length > 0) {
        out.push(
          el("div", { class: "muted small", text: `トピック（${mem.topics.length} 件）` }),
          el(
            "ul",
            { class: "chip-list" },
            ...mem.topics.map((slug) => el("li", {}, el("code", { text: slug }))),
          ),
        );
      }
      return out;
    }),
    drawerSection("files", "棚のファイル", async () => {
      const shelf = await api(`${projectBase(project)}/files`);
      if (!Array.isArray(shelf.files) || shelf.files.length === 0) {
        return [];
      }
      return [
        el(
          "ul",
          { class: "file-list" },
          ...shelf.files.map((filePath) => el("li", {}, el("code", { text: filePath }))),
        ),
      ];
    }),
  ];
  const listPane = el(
    "section",
    { class: "pane pane-list", "aria-label": "スレッド一覧" },
    el(
      "div",
      { class: "pane-head" },
      el("h2", { class: "pane-title", text: "スレッド" }),
      d.listCount,
    ),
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
  d.mainBanner = el("div", { class: "attention-banner", hidden: true });
  d.mainScroll = el("div", { class: "pane-scroll chat-scroll" });
  d.mainChat = el("div", { class: "chat", "aria-live": "off" });
  d.mainScroll.append(d.mainChat);
  d.mainComposer = composerBlock({
    placeholder: "調整役に頼む…",
    label: "調整役への発言",
    buttonLabel: "調整役に送る",
    onSubmit: async (text) => {
      await api(`${projectBase(project)}/say`, { text });
      say("調整役に送りました", "ok");
      state.forceMainBottom = true;
      await refreshWorkspace();
    },
  });
  const mainPane = el(
    "section",
    { class: "pane pane-main", "aria-label": "調整役との会話" },
    el(
      "div",
      { class: "pane-head" },
      el(
        "div",
        { class: "pane-head-row" },
        el("h2", { class: "pane-title", text: "調整役" }),
        d.mainMarks,
      ),
      d.mainToggle.node,
    ),
    d.mainNotice,
    d.mainBanner,
    d.mainScroll,
    el("div", { class: "pane-foot" }, d.mainComposer.node),
  );

  // Right: the selected thread's conversation, diff and close.
  d.subHead = el("div", { class: "pane-head sub-head" });
  d.subGuide = el("div", { class: "sub-guide" });
  d.subSections = el("div", {
    class: "segmented",
    role: "tablist",
    "aria-label": "スレッドの表示",
  });
  d.subToggle = detailToggle("sub");
  d.subScroll = el("div", { class: "pane-scroll chat-scroll" });
  d.subComposer = composerBlock({
    placeholder: "このスレッドに指示する…",
    label: "スレッドへの発言",
    buttonLabel: "スレッドに送る",
    onSubmit: async (text) => {
      const id = state.threadId;
      if (!id) throw new Error("スレッドが選ばれていません");
      await api(`${projectBase(project)}/threads/${encodeURIComponent(id)}/send`, { text });
      state.drafts.delete(id);
      say("スレッドに送りました", "ok");
      state.scrollSubToEnd = true;
      await refreshWorkspace();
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
  const label = el("span", { text: "詳細ログを表示" });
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
  fill(main, ws.dom.root);
  fill(ws.dom.mainChat, el("p", { class: "muted small", text: "読み込み中…" }));
  const w = ws;
  currentRedraw = async () => {
    for (const drawer of w.dom.drawers) drawer.reload();
    await refreshWorkspace();
  };
  await selectThread(threadId, { skipFetch: true });
  if (ws !== w) return;
  w.tab = threadId ? "thread" : "coord";
  applyTab();
  await refreshWorkspace();
  if (ws === w) watch(project, () => refreshWorkspace());
}

function leaveWorkspace() {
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
  const box = w.dom.subComposer.box;
  if (w.threadId) {
    if (box.value) w.drafts.set(w.threadId, box.value);
    else w.drafts.delete(w.threadId);
  }
  w.threadId = next;
  w.section = w.pendingSection ?? "chat";
  w.pendingSection = null;
  w.data.thread = null;
  w.data.threadError = null;
  w.scrollSubToEnd = true;
  box.value = next ? (w.drafts.get(next) ?? "") : "";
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
  if (w !== ws || seq !== w.loadSeq) return;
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
    ws.dom.tabThreadLabel.textContent = `スレッド　${clip(label, 14)}`;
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
  return t.cards.filter((c) => c.answered === null && !c.withdrawn);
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
    fill(d.listBody);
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
  fill(d.listBody, ...nodes);
}

function threadRow(t) {
  const openCards = openCardsOf(t).length;
  const selected = ws.threadId === t.thread;
  const preview = t.lastPost ? clip(t.lastPost.replace(/\s+/g, " "), 90) : null;
  const reason =
    (t.state === "failed" || t.state === "paused") && t.reason
      ? `理由　${clip(t.reason, 90)}`
      : null;
  const waiting =
    t.state === "waiting" && Array.isArray(t.after) && t.after.length > 0
      ? `依存待ち　${t.after.join(", ")}`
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
        ? el("span", { class: "badge badge-subtle", text: `未配達 ${t.undelivered.length}` })
        : null,
    ),
    reason ? el("div", { class: "thread-row-reason", text: reason }) : null,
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

// What the person typed is "あなた"; a request their own agent session sent for them is marked
// as such, so the log never shows words as theirs that they did not type.
function personLabel(event) {
  if (event.origin === "human") return "あなた";
  const agent = String(event.from ?? "").split(":")[0];
  return `代理送信（${agent || "手元"} のセッション）`;
}

// The person's answer to a card, as their own line in the conversation.
function answerBubble(card) {
  return el(
    "div",
    { class: "msg msg-right msg-answer" },
    el(
      "div",
      { class: "msg-meta" },
      el("span", { class: "msg-who", text: "あなた" }),
      timeNode(card.answered.at),
    ),
    el(
      "div",
      { class: "msg-bubble" },
      el("div", { class: "answer-q", text: clip(card.question, 80) }),
      el("div", {
        class: "answer-a",
        text: `${card.answered.option}. ${card.answered.label}`,
      }),
    ),
  );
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
  const started = view.casmId !== null && view.casmId !== undefined;

  // Header.
  fill(
    d.mainMarks,
    started ? stateBadge(view.state) : el("span", { class: "badge state-idle", text: "未起動" }),
    view.agent ? el("span", { class: "badge badge-subtle", text: view.agent }) : null,
    view.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
  );
  d.mainToggle.input.checked = w.detail.main;
  let notice = null;
  if (started && view.state === "paused") {
    notice = el(
      "div",
      { class: "notice notice-paused small" },
      el("div", { text: view.reason ? `一時停止　${view.reason}` : "一時停止" }),
    );
  } else if (started && view.state === "failed") {
    notice = el(
      "div",
      { class: "notice notice-error small" },
      view.reason ? el("div", { text: view.reason }) : null,
      el(
        "div",
        {},
        "立て直す（hub 端末）　",
        el("code", { text: `casm coordinator renew ${project}` }),
      ),
    );
  }
  // Nothing is delivered while the hub is down; say so instead of letting 未配達 sit there.
  const hubDown =
    inbox.hub?.running === false
      ? el(
          "div",
          { class: "notice notice-error small" },
          el("div", { text: "hub が止まっています" }),
          el("div", {}, "起動する（hub 端末）　", el("code", { text: "casm hub run" })),
        )
      : null;
  fill(d.mainNotice, hubDown, notice);

  // Conversation items in ledger order.
  const items = [];
  const push = (seq, node, internal = false) => items.push({ seq, node, internal });
  for (const e of events) {
    if (e.kind === "message") {
      if (isPerson(e)) {
        push(
          e.seq,
          bubble({
            side: "right",
            who: personLabel(e),
            text: e.text,
            at: e.at,
            undelivered: undelivered.has(e.seq),
            tainted: e.tainted,
            tone: e.origin === "human" ? null : "proxy",
          }),
        );
      } else {
        push(
          e.seq,
          bubble({
            side: "left",
            who: `${e.from || "エージェント"} からの伝言`,
            text: e.text,
            at: e.at,
            undelivered: undelivered.has(e.seq),
            tainted: e.tainted,
            tone: "relay",
          }),
        );
      }
    } else if (e.kind === "reply") {
      push(
        e.seq,
        bubble({ side: "left", who: "調整役", text: e.text, at: e.at, tainted: e.tainted }),
      );
    } else if (e.kind === "report") {
      const owner = owners.get(e.about);
      const name = owner?.title || e.about || "スレッド";
      if (REPORT_DIVIDER_STATES.has(e.state)) {
        push(
          e.seq,
          divider({
            text: `${name} が「${stateLabel(e.state)}」になりました`,
            at: e.at,
            tone: e.state,
            actions: e.about ? [openThreadButton(e.about)] : [],
          }),
        );
      } else if (e.state === "blocked" && !e.card) {
        push(
          e.seq,
          divider({
            text: `${name} が「${stateLabel(e.state)}」になりました`,
            at: e.at,
            tone: e.state,
            actions: e.about ? [openThreadButton(e.about)] : [],
          }),
        );
      } else {
        push(e.seq, logLine(e), true);
      }
    } else if (e.kind === "thread.requested") {
      push(
        e.seq,
        divider({ text: `調整役がスレッドを手配　${e.title || e.agent || ""}`, at: e.at }),
      );
    } else if (e.kind === "thread.refused") {
      push(
        e.seq,
        divider({
          text: `スレッドの手配が見送られました${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "failed",
        }),
      );
    } else if (e.kind === "coordinator.failed") {
      push(
        e.seq,
        divider({
          text: `調整役が失敗しました${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "failed",
        }),
      );
    } else if (e.kind === "coordinator.paused") {
      push(
        e.seq,
        divider({
          text: `調整役が一時停止しました${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "paused",
        }),
      );
    } else if (
      e.kind === "coordinator.renewed" ||
      (e.kind === "thread.created" && e.thread === "coord")
    ) {
      push(e.seq, divider({ text: "調整役が起動しました", at: e.at }));
    } else if (e.kind === "wake.failed") {
      push(
        e.seq,
        divider({
          text: `調整役を起こせませんでした${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "failed",
        }),
      );
    } else if (e.kind === "ask") {
      // Cards come from the inbox below, with their owner's state.
      continue;
    } else if (e.kind === "post" || e.kind === "handoff") {
      push(
        e.seq,
        bubble({ side: "left", who: "調整役", text: e.text, at: e.at, tainted: e.tainted }),
      );
    } else if (e.kind === "verify.finished" || e.kind === "verify.skipped") {
      // The hub's check of a thread's branch: one line, with the way to that thread.
      const name = owners.get(e.about)?.title || e.about;
      const text =
        e.kind === "verify.skipped"
          ? `${name} の確認は未実行`
          : e.ok === true
            ? `${name} の確認 通過`
            : `${name} の確認 失敗${e.exitCode !== null && e.exitCode !== undefined ? `（exit ${e.exitCode}）` : ""}`;
      push(
        e.seq,
        divider({
          text,
          at: e.at,
          tone: e.kind === "verify.finished" && e.ok === true ? "ok" : "failed",
          actions: [openThreadButton(e.about)],
        }),
      );
    } else if (INTERNAL_EVENTS.has(e.kind) || e.kind === "verify.started") {
      push(e.seq, logLine(e), true);
    } else {
      push(e.seq, divider({ text: `${e.kind}: ${eventSummary(e)}`, at: e.at }));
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
          text: `スレッド作成　${t.title || t.thread}${t.agent ? `（${t.agent}）` : ""}`,
          at: t.createdAt,
          actions: [openThreadButton(t.thread)],
        }),
      );
    }
    for (const card of t.cards) {
      const node = el(
        "div",
        { class: "msg msg-left msg-card" },
        cardBlock(project, card, t, { inMain: true }),
      );
      w.cardNodes.set(card.card, node);
      push(card.seq, node);
      if (card.answered) push(card.answered.seq, answerBubble(card));
      if (card.answered === null && !card.withdrawn && t.state !== "done" && t.state !== "failed")
        answerable.push(card);
    }
  }
  if (!owners.has("coord")) {
    for (const card of view.cards ?? []) {
      const node = el(
        "div",
        { class: "msg msg-left msg-card" },
        cardBlock(project, card, coordOwner, { inMain: true }),
      );
      w.cardNodes.set(card.card, node);
      push(card.seq, node);
      if (card.answered) push(card.answered.seq, answerBubble(card));
      if (card.answered === null && !card.withdrawn) answerable.push(card);
    }
  }
  const ordered = items.toSorted((a, b) => a.seq - b.seq);
  const waiting = answerable.toSorted((a, b) => a.seq - b.seq);

  // Banner for questions waiting on the person.
  d.tabCoordBadge.hidden = answerable.length === 0;
  d.tabCoordBadge.textContent = String(answerable.length);
  if (answerable.length > 0) {
    d.mainBanner.hidden = false;
    fill(
      d.mainBanner,
      el("button", {
        type: "button",
        class: "btn-sm btn-primary",
        text: `未回答の質問 ${answerable.length} 件へ移動`,
        onclick: () => {
          if (!ws) return;
          ws.tab = "coord";
          applyTab();
          const node = ws.cardNodes.get(waiting[0].card);
          if (node) {
            node.scrollIntoView({ block: "center" });
            node.classList.add("is-flash");
            setTimeout(() => node.classList.remove("is-flash"), 1600);
          }
        },
      }),
    );
  } else {
    d.mainBanner.hidden = true;
    fill(d.mainBanner);
  }

  const visible = ordered
    .filter((item) => w.detail.main || !item.internal)
    .map((item) => item.node);
  const tail = [];
  if (visible.length === 0) {
    tail.push(
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "guide-title", text: "調整役に頼みたいことを書く" }),
      ),
    );
  }
  if (view.state === "working") tail.push(workingIndicator("調整役が", view.progress));
  const undeliveredCount = (view.undelivered ?? []).length;
  const summary = undeliveredSummary(undeliveredCount);
  if (summary) tail.push(summary);

  keepScroll(d.mainScroll, w.firstMain || w.forceMainBottom, () => {
    fill(d.mainChat, ...visible, ...tail);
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

  if (!w.threadId) {
    renderSubEmpty();
    return;
  }

  const clearButton = el("button", {
    type: "button",
    class: "btn-sm btn-ghost",
    "aria-label": "スレッドの選択を解除",
    title: "選択を解除",
    text: "× 閉じる",
    onclick: () => {
      if (!ws) return;
      ws.tab = "list";
      location.hash = projectHash(ws.project);
    },
  });

  if (w.data.threadError) {
    fill(
      d.subHead,
      el(
        "div",
        { class: "pane-head-row" },
        el("h2", { class: "pane-title", text: w.threadId }),
        clearButton,
      ),
    );
    fill(
      d.subGuide,
      el(
        "div",
        { class: "notice notice-error small" },
        el("p", { class: "guide-title", text: "スレッドを読み込めませんでした" }),
        el("p", { class: "guide-body", text: w.data.threadError.message }),
      ),
    );
    fill(d.subSections);
    d.subToggle.node.hidden = true;
    fill(d.subScroll);
    d.subFoot.hidden = true;
    return;
  }

  const data = w.data.thread;
  if (!data) {
    fill(
      d.subHead,
      el(
        "div",
        { class: "pane-head-row" },
        el("h2", { class: "pane-title", text: w.threadId }),
        clearButton,
      ),
    );
    fill(d.subGuide);
    fill(d.subSections);
    d.subToggle.node.hidden = true;
    fill(d.subScroll, el("p", { class: "muted small", text: "読み込み中…" }));
    d.subFoot.hidden = true;
    return;
  }

  const view = data.view;
  const id = w.threadId;
  fill(
    d.subHead,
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
      view.turns > 0
        ? el("span", { class: "badge badge-subtle", text: `${view.turns} ターン` })
        : null,
      view.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
    ),
  );
  fill(d.subGuide, threadGuide(view, data));

  // Section switcher: conversation / diff / close.
  const canClose = view.state !== "done";
  if (!canClose && w.section === "close") w.section = "chat";
  const fileCount = data.diff ? diffFiles(data.diff.files).length : 0;
  const sections = [
    { id: "chat", label: "会話" },
    { id: "diff", label: data.diff ? `差分 ${fileCount}` : "差分" },
    canClose ? { id: "close", label: "閉じる" } : { id: "close", label: "結果" },
  ];
  fill(
    d.subSections,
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

  const writable = view.state !== "done" && view.state !== "failed";
  d.subFoot.hidden = !(w.section === "chat" && writable);

  if (w.section === "diff") {
    fill(d.subScroll, ...diffSection(view, data));
    return;
  }
  if (w.section === "close") {
    fill(d.subScroll, ...closeSection(project, id, view, data));
    return;
  }
  const toEnd = w.scrollSubToEnd;
  keepScroll(d.subScroll, toEnd, () => {
    fill(d.subScroll, el("div", { class: "chat" }, ...threadChat(project, view, data)));
  });
  w.scrollSubToEnd = false;
}

function renderSubEmpty() {
  const d = ws.dom;
  fill(
    d.subHead,
    el("div", { class: "pane-head-row" }, el("h2", { class: "pane-title", text: "スレッド" })),
  );
  fill(d.subSections);
  d.subToggle.node.hidden = true;
  d.subFoot.hidden = true;
  const attention = workerThreads().filter((t) => ATTENTION_STATES.has(t.state));
  fill(
    d.subGuide,
    el("div", { class: "guide-box" }, el("p", { class: "guide-title", text: "スレッドを選ぶ" })),
  );
  if (attention.length === 0) {
    fill(d.subScroll);
    return;
  }
  fill(
    d.subScroll,
    el("h3", { class: "quick-title", text: "あなたの確認待ち" }),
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

function threadGuide(view, data) {
  let title = "";
  let body = "";
  let extra = null;
  const actions = [];
  const sectionButton = (section, label, primary = false) =>
    el("button", {
      type: "button",
      class: primary ? "btn-sm btn-primary" : "btn-sm",
      text: label,
      onclick: () => setSection(section),
    });

  if (view.state === "blocked") {
    title = "質問に回答する";
    actions.push(
      el("button", {
        type: "button",
        class: "btn-sm btn-primary",
        text: "質問を開く",
        onclick: () => {
          if (!ws) return;
          setSection("chat");
          const node = ws.dom.subScroll.querySelector(".card:not(.card-closed)");
          if (node) node.scrollIntoView({ block: "center" });
        },
      }),
    );
  } else if (view.state === "review_ready") {
    title = "変更差分を確かめて閉じる";
    extra = verifyLine(data);
    actions.push(
      data.diff ? sectionButton("diff", "変更差分を見る", true) : null,
      sectionButton("close", "スレッドを閉じる", !data.diff),
    );
  } else if (view.state === "failed") {
    title = "失敗しました";
    body = view.reason ?? "";
    actions.push(
      el("button", {
        type: "button",
        class: "btn-sm",
        text: "調整役にやり直しを頼む",
        onclick: () => {
          if (!ws) return;
          ws.tab = "coord";
          applyTab();
          ws.dom.mainComposer.box.focus();
        },
      }),
      sectionButton("diff", "変更差分を見る"),
      sectionButton("close", "スレッドを閉じる"),
    );
  } else if (view.state === "done") {
    const closedEvent = data.events.filter((e) => e.kind === "thread.closed").at(-1);
    title = closedEvent?.verdict
      ? `「${verdictLabel(closedEvent.verdict)}」で閉じました`
      : "閉じました";
  } else if (view.state === "working") {
    title = "作業中";
  } else if (view.state === "waiting") {
    title = "先行スレッドの完了待ち";
    body = view.after.join(", ");
  } else if (view.state === "paused") {
    title = "一時停止";
    body = view.reason ?? "";
  } else {
    title = "待機中";
  }

  return el(
    "div",
    { class: `guide-box guide-${view.state}` },
    el("p", { class: "guide-title", text: title }),
    body ? el("p", { class: "guide-body small", text: body }) : null,
    extra,
    actions.length > 0 ? el("div", { class: "guide-actions" }, ...actions.filter(Boolean)) : null,
  );
}

function threadChat(project, view, data) {
  const events = Array.isArray(data.events) ? data.events : [];
  const undelivered = new Set((view.undelivered ?? []).map((e) => e.seq));
  const cards = new Map((view.cards ?? []).map((c) => [c.card, c]));
  const showAll = ws.detail.sub;
  const nodes = [];
  const add = (node, internal = false) => {
    if (internal && !showAll) return;
    nodes.push(node);
  };
  const agentName = view.agent ? `スレッド（${view.agent}）` : "スレッド";

  for (const e of events) {
    if (e.kind === "thread.created") {
      add(divider({ text: `スレッド作成${e.agent ? `（${e.agent}）` : ""}`, at: e.at }));
      if (e.briefHead) {
        add(
          el(
            "details",
            { class: "brief" },
            el("summary", { text: "依頼文の冒頭を見る" }),
            el("div", { class: "brief-text", text: e.briefHead }),
          ),
        );
      }
    } else if (e.kind === "message") {
      if (isPerson(e)) {
        add(
          bubble({
            side: "right",
            who: personLabel(e),
            text: e.text,
            at: e.at,
            undelivered: undelivered.has(e.seq),
            tainted: e.tainted,
            tone: e.origin === "human" ? null : "proxy",
          }),
        );
      } else {
        add(
          bubble({
            side: "left",
            who: `${e.from || "エージェント"} からの伝言`,
            text: e.text,
            at: e.at,
            undelivered: undelivered.has(e.seq),
            tainted: e.tainted,
            tone: "relay",
          }),
        );
      }
    } else if (e.kind === "post") {
      add(bubble({ side: "left", who: agentName, text: e.text, at: e.at, tainted: e.tainted }));
    } else if (e.kind === "handoff") {
      add(
        bubble({
          side: "left",
          who: `${agentName}・引き継ぎ`,
          text: e.text,
          at: e.at,
          tainted: e.tainted,
          tone: "relay",
        }),
      );
    } else if (e.kind === "ask") {
      const card = cards.get(`c-${e.seq}`);
      if (card)
        add(
          el(
            "div",
            { class: "msg msg-left msg-card" },
            cardBlock(project, card, view, { inMain: false }),
          ),
        );
      else add(logLine(e), true);
    } else if (e.kind === "card.answered") {
      const answeredCard = cards.get(e.card);
      if (answeredCard?.answered) add(answerBubble(answeredCard));
      if (undelivered.has(e.seq)) {
        add(
          divider({
            text: `${e.card ?? "質問"} への回答は${UNDELIVERED_LABEL}`,
            at: e.at,
            tone: "pending",
          }),
        );
      } else {
        add(logLine(e), true);
      }
    } else if (e.kind === "report") {
      if (REPORT_DIVIDER_STATES.has(e.state)) {
        const actions =
          e.state === "review_ready"
            ? [
                el("button", {
                  type: "button",
                  class: "btn-sm",
                  text: "変更差分を見る",
                  onclick: () => setSection("diff"),
                }),
              ]
            : [];
        add(
          divider({
            text: `状態が「${stateLabel(e.state)}」になりました`,
            at: e.at,
            tone: e.state,
            actions,
          }),
        );
      } else {
        add(logLine(e), true);
      }
    } else if (e.kind === "thread.closed") {
      add(
        divider({
          text: `スレッドを閉じました（結果　${verdictLabel(e.verdict)}）`,
          at: e.at,
          tone: "done",
        }),
      );
    } else if (e.kind === "thread.failed") {
      add(
        divider({
          text: `スレッドが失敗しました${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "failed",
        }),
      );
    } else if (e.kind === "thread.paused") {
      add(
        divider({
          text: `一時停止しました${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "paused",
        }),
      );
    } else if (e.kind === "wake.failed") {
      add(
        divider({
          text: `起動できませんでした${e.reason ? `: ${e.reason}` : ""}`,
          at: e.at,
          tone: "failed",
        }),
      );
    } else if (e.kind === "file.put") {
      add(
        divider({
          text: `棚へ保存　${e.path ?? ""}${e.bytes ? `（${e.bytes} bytes）` : ""}`,
          at: e.at,
        }),
      );
    } else if (e.kind === "memory.proposed") {
      add(
        divider({
          text: `記憶の提案　${e.topic ?? ""}（${e.op === "append" ? "追記" : "置き換え"}）`,
          at: e.at,
        }),
      );
    } else if (
      e.kind === "memory.accepted" ||
      e.kind === "memory.applied" ||
      e.kind === "memory.rejected"
    ) {
      const label = {
        "memory.accepted": "記憶の承認",
        "memory.applied": "記憶へ反映",
        "memory.rejected": "記憶の却下",
      }[e.kind];
      add(divider({ text: `${label}${e.topic ? `: ${e.topic}` : ""}`, at: e.at }));
    } else if (INTERNAL_EVENTS.has(e.kind)) {
      add(logLine(e), true);
    } else {
      add(divider({ text: `${e.kind}: ${eventSummary(e)}`, at: e.at }));
    }
  }
  if (nodes.length === 0) {
    nodes.push(el("p", { class: "muted small", text: "まだ会話はありません。" }));
  }
  if (view.state === "working") nodes.push(workingIndicator("", view.progress));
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
      return el("div", { class: "d2h-host" }, fragment);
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
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    )
      cls += " diff-file";
    else if (line.startsWith("@@")) cls += " diff-hunk";
    else if (line.startsWith("+")) cls += " diff-add";
    else if (line.startsWith("-")) cls += " diff-del";
    pre.append(el("span", { class: cls, text: line }), "\n");
  }
  return pre;
}

// A path that may wrap only after a "/", so a file name is never split in the middle.
function pathText(path) {
  const frag = document.createDocumentFragment();
  const parts = path.split("/");
  parts.forEach((part, i) => {
    frag.append(i < parts.length - 1 ? `${part}/` : part);
    if (i < parts.length - 1) frag.append(document.createElement("wbr"));
  });
  return frag;
}

function diffSummary(file) {
  const { add, del } = diffCounts(file.lines);
  return el(
    "summary",
    {},
    el("code", { class: "diff-file-name diff-path" }, file.path ? pathText(file.path) : "(差分)"),
    el("span", { class: "diff-count diff-count-add", text: `+${add}` }),
    el("span", { class: "diff-count diff-count-del", text: `−${del}` }),
  );
}

function canMerge(view, data) {
  return Boolean(data.diff) && view.state !== "done" && view.state !== "working";
}

// "Merge and close": the branch goes into the repository's current branch, then adopted.
// The hub's run of the project's check command on this branch.
function verifyLine(data) {
  if (!data.verifyCommand) return null;
  const v = data.verify;
  const commit = v?.commit ? `（${v.commit.slice(0, 7)}）` : "";
  const command = clip(v?.command ?? data.verifyCommand, 48);
  if (!v)
    return el("div", {
      class: "verify verify-pending small",
      text: `確認待ち　${command}`,
    });
  if (v.state === "running")
    return el("div", {
      class: "verify verify-pending small",
      text: `確認中　${command}${commit}`,
    });
  if (v.state === "passed")
    return el("div", { class: "verify verify-ok small", text: `確認 通過　${command}${commit}` });
  if (v.state === "skipped")
    return el("div", {
      class: "verify verify-pending small",
      text: `確認 未実行　${v.reason ?? ""}`,
    });
  return el(
    "div",
    { class: "verify verify-failed small" },
    el("div", {
      text: `確認 失敗　${command}${commit}${v.exitCode !== null ? `　exit ${v.exitCode}` : ""}${v.reason ? `　${v.reason}` : ""}`,
    }),
    v.tail
      ? el("details", {}, el("summary", { text: "出力の末尾" }), el("pre", { text: v.tail }))
      : null,
  );
}

// Screenshots the thread put on the shelf.
function shotsBlock(project, data) {
  const images = Array.isArray(data.images) ? data.images : [];
  if (images.length === 0) return null;
  return el(
    "div",
    { class: "panel shots" },
    el("div", { class: "muted small", text: `画面（${images.length} 枚）` }),
    el(
      "div",
      { class: "shot-grid" },
      ...images.map((path) => {
        const src = `${projectBase(project)}/shelf/${path.split("/").map(encodeURIComponent).join("/")}`;
        return el(
          "a",
          { href: src, target: "_blank", rel: "noopener noreferrer", class: "shot" },
          el("img", { src, alt: path.split("/").pop(), loading: "lazy" }),
          el("span", { class: "shot-name small", text: path.split("/").slice(1).join("/") }),
        );
      }),
    ),
  );
}

function mergeCloseBlock(project, id, view, data) {
  if (!canMerge(view, data)) return null;
  const buttons = [];
  const btn = el("button", {
    type: "button",
    class: "btn-primary btn-merge",
    text: "取り込んで閉じる",
  });
  btn.addEventListener("click", () =>
    closeThread(project, id, VERDICT_MAP.adopted, buttons, { merge: true }),
  );
  buttons.push(btn);
  return el(
    "div",
    { class: "merge-box" },
    el(
      "div",
      { class: "merge-text" },
      el("strong", { text: `${data.diff.branch} を取り込み、「採用」で閉じる` }),
      verifyLine(data),
    ),
    btn,
  );
}

function diffSection(view, data) {
  const diff = data.diff;
  if (!diff) {
    return [
      shotsBlock(ws.project, data),
      el("div", { class: "empty-state" }, el("p", { class: "guide-title", text: "変更差分なし" })),
      view.state !== "done" ? closeCta() : null,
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
    shotsBlock(ws.project, data),
    el(
      "div",
      { class: "panel diff-summary" },
      el(
        "div",
        { class: "diff-branch" },
        el("span", { class: "muted small", text: "ブランチ" }),
        el("code", { text: diff.branch }),
      ),
      el("div", { class: "muted small", text: `変更ファイル（${files.length} 件）` }),
      files.length > 0
        ? el(
            "ul",
            { class: "diff-file-list" },
            ...files.map((f) =>
              el(
                "li",
                {},
                el(
                  "button",
                  {
                    type: "button",
                    class: "link-btn diff-path",
                    title: f.path,
                    onclick: () => {
                      const target =
                        fileNodes.get(f.path) ??
                        [...fileNodes.entries()].find(([p]) =>
                          f.path.endsWith(p.split("/").pop() ?? ""),
                        )?.[1];
                      if (target) {
                        target.open = true;
                        target.scrollIntoView({ block: "start" });
                      }
                    },
                  },
                  pathText(f.path),
                ),
                el("span", { class: "diff-stat", text: f.stat }),
              ),
            ),
          )
        : el("pre", { text: diff.files }),
    ),
    mergeCloseBlock(ws.project, ws.threadId, view, data),
  ].filter(Boolean);
  if (diff.truncated) {
    out.push(
      el("p", {
        class: "notice notice-warn small",
        text: "差分が大きいため途中まで表示しています",
      }),
    );
  }
  out.push(...patchNodes);
  const mergeAgain = mergeCloseBlock(ws.project, ws.threadId, view, data);
  if (mergeAgain) out.push(mergeAgain);
  if (view.state !== "done") out.push(closeCta());
  return out;
}

function closeCta() {
  return el(
    "div",
    { class: "cta" },
    el("button", {
      type: "button",
      class: "btn-secondary",
      text: "スレッドを閉じる",
      onclick: () => setSection("close"),
    }),
  );
}

function closeSection(project, id, view, data) {
  if (view.state === "done") {
    const closedEvent = data.events.filter((e) => e.kind === "thread.closed").at(-1);
    return [
      el(
        "div",
        { class: "notice notice-ok" },
        el("p", {
          class: "guide-title",
          text: `「${verdictLabel(closedEvent?.verdict)}」で閉じました${closedEvent?.at ? `（${formatTime(closedEvent.at)}）` : ""}`,
        }),
      ),
    ];
  }
  const closeButtons = [];
  const grid = el("div", { class: "verdict-grid" });
  for (const verdict of VERDICTS) {
    const btn = el(
      "button",
      {
        type: "button",
        class: verdict.id === "adopted" ? "verdict-btn is-primary" : "verdict-btn",
      },
      el("span", { class: "verdict-label", text: `${verdict.label}（${verdict.id}）` }),
      el("span", { class: "verdict-desc", text: verdict.desc }),
    );
    btn.addEventListener("click", () => closeThread(project, id, verdict, closeButtons));
    closeButtons.push(btn);
    grid.append(btn);
  }
  return [
    mergeCloseBlock(project, id, view, data),
    el(
      "div",
      { class: "panel" },
      el("h3", {
        class: "panel-title",
        text: data.diff ? "取り込まずに閉じる" : "スレッドを閉じる",
      }),
      data.diff
        ? el("button", {
            type: "button",
            class: "btn-sm",
            text: "← 変更差分をもう一度見る",
            onclick: () => setSection("diff"),
          })
        : null,
      grid,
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
    fill(
      main,
      el("h1", { text: "passkey の登録" }),
      el(
        "div",
        { class: "notice notice-warn" },
        el("p", { class: "guide-title", text: "登録トークンが見つかりません" }),
        el(
          "p",
          { class: "guide-body small" },
          "URL の末尾にトークンが付いていません。hub 端末で ",
          el("code", { text: "casm web enroll" }),
          " を実行し、表示された URL をそのまま開いてください。",
        ),
      ),
      el("a", { href: "/", class: "btn-link btn-secondary", text: "プロジェクト一覧へ戻る" }),
    );
    return;
  }

  const name = el("input", {
    type: "text",
    placeholder: "この端末の名前（iPhone、MacBook など）",
  });

  const submitBtn = el("button", {
    type: "button",
    class: "btn-primary",
    text: "passkey を作る",
  });

  submitBtn.addEventListener("click", async () => {
    submitBtn.disabled = true;
    name.disabled = true;
    submitBtn.textContent = "登録中…";
    try {
      if (!navigator.credentials) {
        throw new Error("このブラウザでは passkey（WebAuthn）を利用できません");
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
      say(`passkey を登録しました　${result.name}（${result.id.slice(0, 12)}…）`, "ok");
      fill(
        main,
        el("h1", { text: "passkey の登録が完了しました" }),
        el(
          "div",
          { class: "notice notice-ok" },
          el("p", {
            class: "guide-body",
            text: `「${result.name}」を登録しました`,
          }),
        ),
        el("a", { href: "#/", class: "btn-link btn-primary", text: "プロジェクト一覧へ戻る" }),
      );
    } catch (error) {
      say(`登録できなかった　${error.message}`, "error");
      submitBtn.disabled = false;
      name.disabled = false;
      submitBtn.textContent = "passkey を作る";
    }
  });

  fill(
    main,
    el("h1", { text: "passkey の登録" }),
    el("div", { class: "panel" }, el("div", { class: "composer" }, name, submitBtn)),
  );
}

/* ---------- Routing ---------- */

function parseHash() {
  const parts = location.hash
    .replace(/^#\/?/, "")
    .split("/")
    .map((part) => {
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
    fill(
      main,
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
