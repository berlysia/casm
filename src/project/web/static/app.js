// casm web window. Everything agents wrote is put on the page with textContent only.
const main = document.getElementById("main");
const where = document.getElementById("where");
const homeLink = document.getElementById("home");
const connectionBadge = document.getElementById("connection");
const refreshButton = document.getElementById("refresh");
const statusBar = document.getElementById("status");
const statusText = document.getElementById("status-text");
const statusClose = document.getElementById("status-close");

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

const INTERNAL_EVENTS = new Set([
  "delivered",
  "turn.finished",
  "progress",
  "compact.started",
  "thread.linked",
  "thread.routed",
  "recorder.done",
  "recorder.failed",
  "protocol.rejected",
]);

const PASSKEY_MISSING_MESSAGE =
  "passkey が未登録です。hub 端末で `casm web enroll` を実行し、表示された URL をこの端末で開いて登録してください";

let source = null;
let currentRedraw = null;
let routeSeq = 0;
let showDetailLogs = false;
let activeDrawerProject = null;
const openDrawers = new Set();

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
  refreshButton.disabled = true;
  refreshButton.textContent = "更新中…";
  try {
    await currentRedraw();
    say("最新の状態を読み込みました", "info");
  } catch (error) {
    say(`更新できなかった: ${error.message}`, "error");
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

function watch(project, redraw, seq) {
  if (source) source.close();
  setConnection("connecting", "接続中…");
  source = new EventSource(`/api/p/${encodeURIComponent(project)}/events`);
  source.addEventListener("open", () => {
    if (seq !== routeSeq) return;
    setConnection("connected", "接続中");
  });
  source.addEventListener("error", () => {
    if (seq !== routeSeq) return;
    setConnection("reconnecting", "再接続中");
  });
  source.addEventListener("changed", () => {
    if (seq !== routeSeq) return;
    // Do not throw away what the person is typing; the next change or manual refresh redraws.
    const active = document.activeElement;
    if ((active?.tagName === "TEXTAREA" || active?.tagName === "INPUT") && active.value) {
      say("新しい動きがあります（書き終えたら「更新」または送信で反映されます）", "info");
      return;
    }
    redraw().catch((error) => say(error.message, "error"));
  });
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
        el("span", { text: symbols[item.status] ?? "○" }),
        el("span", { text: item.text ?? "" }),
      ),
    ),
  );
}

function composerBlock({ placeholder, buttonLabel, onSubmit }) {
  const box = el("textarea", { placeholder });
  const button = el("button", { type: "button", class: "btn-primary", text: buttonLabel });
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
      say(`送れなかった: ${error.message}`, "error");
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

  return el(
    "div",
    { class: "composer" },
    box,
    el(
      "div",
      { class: "composer-actions" },
      el("span", { class: "muted small", text: "Ctrl+Enter / Cmd+Enter でも送信できます" }),
      button,
    ),
  );
}

async function projects(seq) {
  document.title = "casm";
  setBreadcrumbs([]);
  const list = await api("/api/projects");
  if (seq !== routeSeq) return;
  if (list.length === 0) {
    main.replaceChildren(
      el("h1", { text: "プロジェクト" }),
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "guide-title", text: "まだプロジェクトがありません" }),
        el("p", {
          class: "guide-body muted",
          text: "端末で次の 3 ステップを実行すると、ここにプロジェクトが表示されます。",
        }),
        el(
          "ol",
          { class: "steps" },
          el(
            "li",
            {},
            el("div", { text: "プロジェクトを作成する" }),
            el("pre", { text: "casm project init <プロジェクト名> --cwd <リポジトリのパス>" }),
          ),
          el(
            "li",
            {},
            el("div", { text: "hub を起動して常駐させる" }),
            el("pre", { text: "casm hub run" }),
          ),
          el(
            "li",
            {},
            el("div", { text: "調整役に話しかけて作業を始める" }),
            el("pre", { text: 'casm say <プロジェクト名> -- "やりたいこと"' }),
          ),
        ),
      ),
    );
    return;
  }

  main.replaceChildren(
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
            href: `#/p/${encodeURIComponent(p.name)}`,
            class: p.cards > 0 ? "project-card has-cards" : "project-card",
          },
          el("span", { class: "project-name", text: p.name }),
          marks,
        );
      }),
    ),
  );
}

function cardBlock(project, card, ownerThread, showThreadLink) {
  const buttons = [];
  const metaLeft = el("div", { class: "marks" });
  if (showThreadLink && ownerThread) {
    if (ownerThread.role === "coordinator") {
      metaLeft.append(el("span", { class: "badge", text: "調整役" }));
    } else {
      metaLeft.append(
        el("a", {
          href: `#/p/${encodeURIComponent(project)}/t/${encodeURIComponent(ownerThread.thread)}`,
          class: "crumb-link",
          text: ownerThread.title || ownerThread.thread,
        }),
      );
      if (ownerThread.title && ownerThread.title !== ownerThread.thread) {
        metaLeft.append(el("span", { class: "badge badge-subtle", text: ownerThread.thread }));
      }
    }
  }
  metaLeft.append(el("span", { class: "badge badge-subtle", text: card.card }));
  if (card.tainted)
    metaLeft.append(el("span", { class: "badge badge-tainted", text: "外を読んだ" }));

  const optionList = el("div", { class: "option-list" });
  card.options.forEach((option, index) => {
    const number = index + 1;
    const btn = el("button", {
      type: "button",
      class: index === card.recommended ? "option-btn recommended" : "option-btn",
      text: `${number}. ${option.label}${index === card.recommended ? "（推奨）" : ""}`,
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
  });

  return el(
    "div",
    { class: "card" },
    el("div", { class: "card-meta" }, metaLeft),
    el("div", { class: "card-question", text: card.question }),
    el("p", { class: "card-note", text: "回答には passkey での承認が必要です。" }),
    optionList,
  );
}

async function answer(project, card, option, buttons) {
  for (const btn of buttons) btn.disabled = true;
  try {
    say("passkey で確かめています…", "info");
    const base = `/api/p/${encodeURIComponent(project)}/cards/${encodeURIComponent(card)}`;
    const options = await api(`${base}/challenge`, { option });
    if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
      say(PASSKEY_MISSING_MESSAGE, "error");
      return;
    }
    const result = await api(`${base}/answer`, { credential: await sign(options) });
    say(`${result.card} に ${result.option}（${result.label}）と答えました`, "ok");
    if (currentRedraw) await currentRedraw();
  } catch (error) {
    say(`答えられなかった: ${error.message}`, "error");
  } finally {
    for (const btn of buttons) btn.disabled = false;
  }
}

function coordinatorCard(project, coord) {
  const marks = el("div", { class: "marks" });
  let guidance = null;
  let reasonNode = null;
  let undeliveredNode = null;

  if (!coord || coord.casmId === null) {
    marks.append(el("span", { class: "badge state-idle", text: "未起動" }));
    guidance = el("p", {
      class: "muted small",
      text: "調整役はまだ起動していません。下の入力欄から話しかけると作業を始められます。",
    });
  } else {
    marks.append(stateBadge(coord.state));
    if (coord.agent) marks.append(el("span", { class: "badge badge-subtle", text: coord.agent }));
    if (coord.tainted)
      marks.append(el("span", { class: "badge badge-tainted", text: "外を読んだ" }));

    if (coord.state === "paused") {
      if (coord.reason) {
        reasonNode = el("div", {
          class: "item-reason item-reason-paused",
          text: `停止理由: ${coord.reason}`,
        });
      }
      guidance = el("p", {
        class: "muted small",
        text: "下の入力欄から調整役に発言すると再開できます。",
      });
    } else if (coord.state === "failed") {
      if (coord.reason) {
        reasonNode = el("div", { class: "item-reason", text: `失敗理由: ${coord.reason}` });
      }
      guidance = el(
        "p",
        { class: "small" },
        "調整役を立て直すには端末で ",
        el("code", { text: `casm coordinator renew ${project}` }),
        " を実行してください。",
      );
    } else if (coord.state === "working") {
      guidance = el("p", {
        class: "muted small",
        text: "調整役が応答・手配を進めています。完了すると下に返信が表示されます。",
      });
    }
  }

  const undeliveredCount = Array.isArray(coord?.undelivered) ? coord.undelivered.length : 0;
  if (undeliveredCount > 0) {
    undeliveredNode = el(
      "div",
      { class: "notice notice-warn small" },
      `未配送の連絡が ${undeliveredCount} 件あります。反応がない場合は、端末で `,
      el("code", { text: "casm hub run" }),
      " が起動しているか確認してください。",
    );
  }

  return el(
    "div",
    { class: "panel panel-coord" },
    el("div", { class: "item-head" }, el("strong", { text: "調整役" }), marks),
    reasonNode,
    guidance,
    undeliveredNode,
  );
}

function threadRow(project, t) {
  const marks = el(
    "span",
    { class: "marks" },
    stateBadge(t.state),
    t.agent ? el("span", { class: "badge badge-subtle", text: t.agent }) : null,
    t.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
  );
  const openCards = t.cards.filter((c) => c.answered === null).length;
  if (openCards > 0 && t.state !== "done" && t.state !== "failed") {
    marks.append(el("span", { class: "badge badge-alert", text: `カード ${openCards}` }));
  }
  if (Array.isArray(t.undelivered) && t.undelivered.length > 0) {
    marks.append(
      el("span", { class: "badge badge-subtle", text: `未配送 ${t.undelivered.length}` }),
    );
  }

  const reasonNode =
    (t.state === "failed" || t.state === "paused") && t.reason
      ? el("div", {
          class: t.state === "paused" ? "item-reason item-reason-paused" : "item-reason",
          text: `理由: ${t.reason}`,
        })
      : null;

  const waitingNode =
    t.state === "waiting" && Array.isArray(t.after) && t.after.length > 0
      ? el("div", { class: "item-meta-line", text: `依存待ち: ${t.after.join(", ")}` })
      : null;

  const progressNode = t.state === "working" ? progressList(t.progress) : null;

  const previewText = t.lastPost
    ? t.lastPost.length > 200
      ? `${t.lastPost.slice(0, 200)}…`
      : t.lastPost
    : null;

  return el(
    "div",
    { class: "item" },
    el(
      "div",
      { class: "item-head" },
      el(
        "div",
        { class: "item-title-row" },
        el("a", {
          href: `#/p/${encodeURIComponent(project)}/t/${encodeURIComponent(t.thread)}`,
          class: "item-link",
          text: t.title || t.thread,
        }),
        t.title && t.title !== t.thread
          ? el("span", { class: "muted small", text: t.thread })
          : null,
      ),
      marks,
    ),
    reasonNode,
    waitingNode,
    progressNode,
    previewText ? el("div", { class: "item-preview", text: previewText }) : null,
  );
}

function drawerSection(key, title, loader) {
  const body = el("div", { class: "drawer-body" });
  const details = el(
    "details",
    { class: "drawer", open: openDrawers.has(key) },
    el("summary", { text: title }),
    body,
  );
  let loaded = false;

  const load = async () => {
    if (loaded) return;
    loaded = true;
    body.replaceChildren(el("p", { class: "muted small", text: "読み込み中…" }));
    try {
      const content = await loader();
      body.replaceChildren(...content);
    } catch (error) {
      loaded = false;
      body.replaceChildren(
        el("p", { class: "muted small", text: `読めなかった: ${error.message}` }),
      );
    }
  };

  details.addEventListener("toggle", () => {
    if (details.open) {
      openDrawers.add(key);
      load();
    } else {
      openDrawers.delete(key);
    }
  });

  if (details.open) load();
  return details;
}

async function inbox(project, seq) {
  if (activeDrawerProject !== project) {
    activeDrawerProject = project;
    openDrawers.clear();
  }
  document.title = `${project} - casm`;
  setBreadcrumbs([{ label: project }]);

  const data = await api(`/api/p/${encodeURIComponent(project)}/inbox`);
  if (seq !== routeSeq) return;

  const nodes = [];
  const coord = data.threads.find((t) => t.role === "coordinator" || t.thread === "coord") ?? null;

  const openCardPairs = data.threads
    .filter((t) => t.state !== "done" && t.state !== "failed")
    .flatMap((t) => t.cards.filter((c) => c.answered === null).map((card) => ({ card, owner: t })));

  if (openCardPairs.length > 0) {
    nodes.push(
      el("h2", { text: `答えを待つカード（${openCardPairs.length} 件）` }),
      ...openCardPairs.map(({ card, owner }) => cardBlock(project, card, owner, true)),
    );
  }

  nodes.push(el("h2", { text: "調整役" }), coordinatorCard(project, coord));

  if (data.replies.length > 0) {
    nodes.push(
      el("h3", { text: "最近の返信" }),
      ...data.replies
        .slice(-5)
        .map((r) =>
          el(
            "div",
            { class: "reply-card" },
            el(
              "div",
              { class: "reply-meta" },
              el("span", { text: formatTime(r.at) }),
              r.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
            ),
            el("div", { class: "reply", text: r.text }),
          ),
        ),
    );
  }

  nodes.push(
    composerBlock({
      placeholder: "調整役に作業を頼む、または質問・再開の指示を送る…",
      buttonLabel: "調整役に送る",
      onSubmit: async (text) => {
        await api(`/api/p/${encodeURIComponent(project)}/say`, { text });
        say("調整役に送りました", "ok");
        await inbox(project, routeSeq);
      },
    }),
  );

  const threads = data.threads
    .filter((item) => item.role === "thread")
    .sort((a, b) => {
      const rankDiff = stateRank(a.state) - stateRank(b.state);
      if (rankDiff !== 0) return rankDiff;
      return (b.createdSeq ?? 0) - (a.createdSeq ?? 0);
    });

  const activeThreads = threads.filter((t) => t.state !== "done");
  const doneThreads = threads.filter((t) => t.state === "done");

  nodes.push(el("h2", { text: `スレッド（${threads.length} 件）` }));

  if (threads.length === 0) {
    nodes.push(
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "guide-title", text: "スレッドはまだありません" }),
        el("p", {
          class: "guide-body muted",
          text: "上の入力欄から調整役に作業を依頼すると、ここにスレッドが作られて進捗を確認できます。",
        }),
      ),
    );
  } else {
    for (const t of activeThreads) nodes.push(threadRow(project, t));
    if (doneThreads.length > 0) {
      if (activeThreads.length > 0) {
        const doneDetails = el(
          "details",
          { class: "drawer", open: openDrawers.has("done") },
          el("summary", { text: `完了したスレッド（${doneThreads.length} 件）` }),
          el("div", { class: "drawer-body" }, ...doneThreads.map((t) => threadRow(project, t))),
        );
        doneDetails.addEventListener("toggle", () => {
          if (doneDetails.open) openDrawers.add("done");
          else openDrawers.delete("done");
        });
        nodes.push(doneDetails);
      } else {
        for (const t of doneThreads) nodes.push(threadRow(project, t));
      }
    }
  }

  nodes.push(
    el("h2", { text: "記憶と棚" }),
    drawerSection("memory", "プロジェクトの記憶", async () => {
      const mem = await api(`/api/p/${encodeURIComponent(project)}/memory`);
      const out = [];
      if (mem.index && mem.index.trim() !== "") {
        out.push(el("pre", { text: mem.index }));
      }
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
      if (out.length === 0) {
        out.push(el("p", { class: "muted small", text: "記憶はまだ記録されていません。" }));
      }
      return out;
    }),
    drawerSection("files", "棚のファイル", async () => {
      const shelf = await api(`/api/p/${encodeURIComponent(project)}/files`);
      if (!Array.isArray(shelf.files) || shelf.files.length === 0) {
        return [el("p", { class: "muted small", text: "棚に置かれたファイルはまだありません。" })];
      }
      return [
        el(
          "ul",
          { class: "file-list" },
          ...shelf.files.map((filePath) => el("li", {}, el("code", { text: filePath }))),
        ),
      ];
    }),
  );

  main.replaceChildren(...nodes);
}

function threadGuide(project, view, events) {
  let title = "";
  let bodyNodes = [];

  if (view.state === "blocked") {
    title = "次にすること: カードに回答する";
    bodyNodes = [
      "このスレッドはあなたの判断を待っています。下の「答えを待つカード」から選択肢を選び、passkey で承認してください。",
    ];
  } else if (view.state === "review_ready") {
    title = "次にすること: 変更を確認して閉じる";
    bodyNodes = [
      "作業が完了し、確認待ちです。下の変更差分を確認し、端末でブランチを取り込んでから、画面下部の「スレッドを閉じる」で結果を記録してください。",
    ];
  } else if (view.state === "failed") {
    title = "このスレッドは失敗しました";
    bodyNodes = [
      view.reason ? `理由: ${view.reason}。` : "",
      "続けて作業する場合は、",
      el("a", {
        href: `#/p/${encodeURIComponent(project)}`,
        class: "crumb-link",
        text: `${project} のプロジェクト画面`,
      }),
      "から調整役に伝えて新しいスレッドを作成してください。",
    ];
  } else if (view.state === "done") {
    const closedEvent = events.filter((e) => e.kind === "thread.closed").at(-1);
    title = "このスレッドは完了済みです";
    bodyNodes = [
      closedEvent?.verdict
        ? `記録された結果: ${verdictLabel(closedEvent.verdict)}`
        : "クローズ済みです。タイムラインと変更履歴を閲覧できます。",
    ];
  } else if (view.state === "working") {
    title = "作業中です";
    bodyNodes = ["エージェントが作業を進めています。新しい動きがあると自動で反映されます。"];
  } else if (view.state === "waiting") {
    title = "依存スレッドの完了を待っています";
    bodyNodes = [
      view.after.length > 0
        ? `待機対象: ${view.after.join(", ")}。完了すると自動で開始されます。`
        : "依存先の完了を待っています。",
    ];
  } else if (view.state === "paused") {
    title = "一時停止中です";
    bodyNodes = [
      view.reason ? `理由: ${view.reason}。` : "",
      "下の入力欄から追加の指示を送ると再開できます。",
    ];
  } else {
    title = "待機中です";
    bodyNodes = ["追加で依頼したいことがあれば、下の入力欄から送れます。"];
  }

  return el(
    "div",
    { class: `guide-box guide-${view.state}` },
    el("p", { class: "guide-title", text: title }),
    el("p", { class: "guide-body small" }, ...bodyNodes.filter(Boolean)),
  );
}

function formatEvent(event) {
  const internal = INTERNAL_EVENTS.has(event.kind);
  let label = event.kind;
  const details = [];

  if (event.kind === "thread.created") {
    label = "スレッド作成";
    const summary = [
      event.title ? `タイトル: ${event.title}` : null,
      event.agent ? `エージェント: ${event.agent}` : null,
      Array.isArray(event.after) && event.after.length > 0
        ? `依存: ${event.after.join(", ")}`
        : null,
    ]
      .filter(Boolean)
      .join(" / ");
    if (summary) details.push(el("div", { class: "event-detail", text: summary }));
  } else if (event.kind === "post") {
    label = "報告";
    if (event.text)
      details.push(el("div", { class: "reply", text: String(event.text).slice(0, 4000) }));
  } else if (event.kind === "message") {
    label =
      event.origin === "human" ? "人からの指示" : `メッセージ（${event.from || event.origin}）`;
    if (event.text)
      details.push(el("div", { class: "reply", text: String(event.text).slice(0, 4000) }));
  } else if (event.kind === "ask") {
    label = `質問カード（c-${event.seq}）`;
    if (event.question)
      details.push(el("div", { class: "event-detail", text: String(event.question) }));
    if (Array.isArray(event.options) && event.options.length > 0) {
      details.push(
        el(
          "ol",
          { class: "event-options" },
          ...event.options.map((opt, idx) =>
            el("li", {
              text: `${opt.label}${idx === event.recommended ? "（推奨）" : ""}${opt.consequence ? ` — ${opt.consequence}` : ""}`,
            }),
          ),
        ),
      );
    }
  } else if (event.kind === "card.answered") {
    label = `カード回答（${event.card ?? ""}）`;
    const chosen = `${event.option}. ${event.label ?? ""}${event.assurance ? `（${event.assurance}）` : ""}`;
    details.push(el("div", { class: "event-detail", text: `選択: ${chosen}` }));
  } else if (event.kind === "state") {
    label = "状態変更";
    const text = `${stateLabel(String(event.state ?? ""))}${event.reason ? ` — ${event.reason}` : ""}`;
    details.push(el("div", { class: "event-detail", text }));
  } else if (event.kind === "thread.closed") {
    label = "スレッド完了";
    details.push(
      el("div", { class: "event-detail", text: `結果: ${verdictLabel(event.verdict)}` }),
    );
  } else if (event.kind === "thread.failed") {
    label = "スレッド失敗";
    if (event.reason)
      details.push(el("div", { class: "event-detail", text: `理由: ${event.reason}` }));
  } else if (event.kind === "thread.paused") {
    label = "一時停止";
    if (event.reason)
      details.push(el("div", { class: "event-detail", text: `理由: ${event.reason}` }));
  } else if (event.kind === "file.put") {
    label = "棚へ保存";
    const info = event.bytes ? `${event.path}（${event.bytes} bytes）` : String(event.path ?? "");
    details.push(el("div", { class: "event-detail" }, el("code", { text: info })));
  } else if (event.kind === "memory.proposed") {
    label = "記憶の提案";
    const opLabel = event.op === "append" ? "追記" : "置き換え";
    const head = `トピック: ${event.topic}（${opLabel}）${event.why ? ` / 理由: ${event.why}` : ""}`;
    details.push(el("div", { class: "event-detail", text: head }));
    if (event.text)
      details.push(el("div", { class: "reply", text: String(event.text).slice(0, 1000) }));
  } else if (event.kind === "memory.accepted") {
    label = "記憶の承認";
    details.push(
      el("div", {
        class: "event-detail",
        text: event.proposal ? `提案 #${event.proposal} を承認` : "記憶の提案を承認",
      }),
    );
  } else if (event.kind === "memory.applied") {
    label = "記憶へ反映";
    details.push(el("div", { class: "event-detail", text: `トピック: ${event.topic ?? ""}` }));
  } else if (event.kind === "memory.rejected") {
    label = "記憶の却下";
    details.push(
      el("div", {
        class: "event-detail",
        text: `トピック: ${event.topic ?? ""}${event.reason ? ` / 理由: ${event.reason}` : ""}`,
      }),
    );
  } else if (event.kind === "delivered") {
    label = "配送済み";
    const seqs = Array.isArray(event.seqs) ? event.seqs.map((s) => `#${s}`).join(", ") : "";
    if (seqs) details.push(el("div", { class: "event-detail muted", text: `対象: ${seqs}` }));
  } else if (event.kind === "turn.finished") {
    label = "ターン終了";
    const summary = [
      event.turn !== undefined ? `turn ${event.turn}` : null,
      event.status ? `status: ${event.status}` : null,
      event.reason ? `理由: ${event.reason}` : null,
    ]
      .filter(Boolean)
      .join(" / ");
    if (summary) details.push(el("div", { class: "event-detail muted", text: summary }));
  } else if (event.kind === "report") {
    label = "調整役への報告";
    const summary = event.text ?? event.state ?? event.reason ?? "";
    if (summary) details.push(el("div", { class: "reply", text: String(summary).slice(0, 4000) }));
  } else if (event.kind === "wake.failed") {
    label = "起動失敗";
    if (event.reason)
      details.push(el("div", { class: "event-detail", text: `理由: ${event.reason}` }));
  } else if (event.kind === "handoff") {
    label = "引き継ぎ";
    if (event.text)
      details.push(el("div", { class: "reply", text: String(event.text).slice(0, 4000) }));
  } else {
    const body = event.text ?? event.question ?? event.state ?? event.reason ?? "";
    if (body) details.push(el("div", { class: "reply", text: String(body).slice(0, 4000) }));
  }

  return el(
    "div",
    { class: internal ? "event-item event-internal" : "event-item" },
    el(
      "div",
      { class: "event-head" },
      el(
        "span",
        { class: "marks" },
        el("span", { class: "event-kind", text: label }),
        event.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
      ),
      el("span", {
        class: "muted small",
        text: `${formatTime(event.at)}  #${event.seq}  ${event.origin}`,
      }),
    ),
    ...details,
  );
}

async function thread(project, id, seq) {
  document.title = `${id} - ${project} - casm`;
  setBreadcrumbs([{ label: project, href: `#/p/${encodeURIComponent(project)}` }, { label: id }]);

  const data = await api(`/api/p/${encodeURIComponent(project)}/threads/${encodeURIComponent(id)}`);
  if (seq !== routeSeq) return;

  const view = data.view;
  if (view.title) document.title = `${view.title} - ${project} - casm`;

  const meta = el(
    "div",
    { class: "marks" },
    stateBadge(view.state),
    view.agent ? el("span", { class: "badge badge-subtle", text: view.agent }) : null,
    el("span", { class: "badge badge-subtle", text: id }),
    view.tainted ? el("span", { class: "badge badge-tainted", text: "外を読んだ" }) : null,
    view.turns > 0
      ? el("span", { class: "badge badge-subtle", text: `${view.turns} ターン` })
      : null,
  );

  const nodes = [
    el("h1", { text: view.title || id }),
    meta,
    threadGuide(project, view, data.events),
  ];

  if (view.state === "working") {
    const prog = progressList(view.progress);
    if (prog) nodes.push(el("div", { class: "panel" }, el("strong", { text: "現在の進捗" }), prog));
  }

  const openCards =
    view.state !== "done" && view.state !== "failed"
      ? view.cards.filter((c) => c.answered === null)
      : [];
  if (openCards.length > 0) {
    nodes.push(
      el("h2", { text: "答えを待つカード" }),
      ...openCards.map((card) => cardBlock(project, card, view, false)),
    );
  }

  const internalCount = data.events.filter((e) => INTERNAL_EVENTS.has(e.kind)).length;
  const timelineContainer = el("div", { class: "timeline" });

  const renderTimeline = () => {
    const visibleEvents = showDetailLogs
      ? data.events
      : data.events.filter((e) => !INTERNAL_EVENTS.has(e.kind));
    if (visibleEvents.length === 0) {
      timelineContainer.replaceChildren(
        el("p", { class: "muted small", text: "表示するイベントはありません。" }),
      );
      return;
    }
    timelineContainer.replaceChildren(...visibleEvents.map((e) => formatEvent(e)));
  };

  const toggleCheckbox = el("input", {
    type: "checkbox",
    checked: showDetailLogs,
    onchange: (event) => {
      showDetailLogs = event.target.checked;
      renderTimeline();
    },
  });

  nodes.push(
    el(
      "div",
      { class: "section-head" },
      el("h2", { text: "タイムライン" }),
      internalCount > 0
        ? el(
            "label",
            { class: "toggle-label" },
            toggleCheckbox,
            el("span", { text: `詳細ログを表示（${internalCount} 件）` }),
          )
        : null,
    ),
    timelineContainer,
  );
  renderTimeline();

  if (data.diff) {
    nodes.push(
      el("h2", { text: `変更差分（${data.diff.branch}）` }),
      el("pre", { text: data.diff.files }),
      el("pre", { text: data.diff.patch }),
    );
    if (data.diff.truncated) {
      nodes.push(
        el("p", {
          class: "muted small",
          text: "差分が大きいので途中で切っています。続きは端末か PR で確認してください。",
        }),
      );
    }
  }

  if (view.state !== "done" && view.state !== "failed") {
    nodes.push(
      el("h2", { text: "追加で頼む" }),
      composerBlock({
        placeholder: "このスレッドに追加の指示や修正依頼を送る…",
        buttonLabel: "スレッドに送る",
        onSubmit: async (text) => {
          await api(
            `/api/p/${encodeURIComponent(project)}/threads/${encodeURIComponent(id)}/send`,
            { text },
          );
          say("スレッドに送りました", "ok");
          await thread(project, id, routeSeq);
        },
      }),
    );
  }

  if (view.state !== "done") {
    const closeButtons = [];
    // A thread with a branch can be merged into the repository and closed in one passkey step.
    const canMerge = Boolean(data.diff) && view.state !== "working" && view.state !== "waiting";
    const mergeBlock = canMerge
      ? (() => {
          const adopted = VERDICTS.find((v) => v.id === "adopted");
          const btn = el("button", {
            type: "button",
            class: "btn-primary merge-btn",
            text: `取り込んで閉じる（${data.diff.branch} を merge）`,
          });
          btn.addEventListener("click", () =>
            closeThread(project, id, adopted, closeButtons, true),
          );
          closeButtons.push(btn);
          return el(
            "div",
            { class: "panel" },
            el("p", {
              class: "small",
              text: "差分を確かめたら、ここでブランチをプロジェクトのリポジトリの今のブランチへ取り込み（--no-ff）、「採用」で閉じます。未コミットの変更があるときや衝突したときは何もせずに止まります。push はしません。",
            }),
            btn,
          );
        })()
      : null;
    const grid = el("div", { class: "verdict-grid" });
    for (const verdict of VERDICTS) {
      const btn = el(
        "button",
        { type: "button", class: "verdict-btn" },
        el("span", { class: "verdict-label", text: `${verdict.label}（${verdict.id}）` }),
        el("span", { class: "verdict-desc", text: verdict.desc }),
      );
      btn.addEventListener("click", () => closeThread(project, id, verdict, closeButtons));
      closeButtons.push(btn);
      grid.append(btn);
    }
    if (mergeBlock) nodes.push(el("h2", { text: "取り込む（passkey 承認）" }), mergeBlock);
    nodes.push(
      el("h2", { text: "スレッドを閉じる（passkey 承認）" }),
      el(
        "div",
        { class: "panel" },
        el("p", {
          class: "small muted",
          text: "取り込まずに閉じるときは、結果を選んで passkey で閉じてください。",
        }),
        grid,
      ),
    );
  }

  main.replaceChildren(...nodes);
}

async function closeThread(project, id, verdict, buttons, merge = false) {
  for (const btn of buttons) btn.disabled = true;
  try {
    say("passkey で確かめています…", "info");
    const base = `/api/p/${encodeURIComponent(project)}/threads/${encodeURIComponent(id)}`;
    const options = await api(`${base}/close-challenge`, { verdict: verdict.id, merge });
    if (!Array.isArray(options.allowCredentials) || options.allowCredentials.length === 0) {
      say(PASSKEY_MISSING_MESSAGE, "error");
      return;
    }
    const result = await api(`${base}/close`, { credential: await sign(options) });
    say(
      result.merged
        ? `${result.merged.branch} を ${result.merged.into} に取り込み（${result.merged.commit.slice(0, 8)}）、${id} を閉じました`
        : `${id} を「${verdict.label}（${verdict.id}）」で閉じました`,
      "ok",
    );
    if (currentRedraw) await currentRedraw();
  } catch (error) {
    say(`閉じられなかった: ${error.message}`, "error");
  } finally {
    for (const btn of buttons) btn.disabled = false;
  }
}

function enroll() {
  document.title = "passkey の登録 - casm";
  homeLink.setAttribute("href", "/");
  setBreadcrumbs([{ label: "passkey の登録" }]);
  const token = location.hash.slice(1);

  if (!token) {
    main.replaceChildren(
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
    placeholder: "この端末の名前（例: iPhone, MacBook）",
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
      say(`passkey を登録しました: ${result.name}（${result.id.slice(0, 12)}…）`, "ok");
      main.replaceChildren(
        el("h1", { text: "passkey の登録が完了しました" }),
        el(
          "div",
          { class: "notice notice-ok" },
          el("p", {
            class: "guide-body",
            text: `端末名「${result.name}」（ID: ${result.id.slice(0, 12)}…）を登録しました。これでカードの回答やスレッドのクローズを承認できます。`,
          }),
        ),
        el("a", { href: "#/", class: "btn-link btn-primary", text: "プロジェクト一覧へ戻る" }),
      );
    } catch (error) {
      say(`登録できなかった: ${error.message}`, "error");
      submitBtn.disabled = false;
      name.disabled = false;
      submitBtn.textContent = "passkey を作る";
    }
  });

  main.replaceChildren(
    el("h1", { text: "passkey の登録" }),
    el(
      "div",
      { class: "panel" },
      el("p", {
        text: "この端末で passkey を作り、casm のカード回答やスレッドのクローズ承認に使えるようにします。",
      }),
      el("div", { class: "composer" }, name, submitBtn),
    ),
  );
}

async function route() {
  const seq = ++routeSeq;
  say("");
  setConnection(null, "");
  currentRedraw = null;
  if (source) {
    source.close();
    source = null;
  }

  try {
    if (location.pathname === "/enroll") {
      refreshButton.hidden = true;
      enroll();
      return;
    }
    homeLink.setAttribute("href", "#/");
    refreshButton.hidden = false;

    const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
    if (parts[0] === "p" && parts[2] === "t" && parts[3]) {
      const project = parts[1];
      const threadId = parts[3];
      const redraw = () => thread(project, threadId, seq);
      currentRedraw = redraw;
      await redraw();
      if (seq === routeSeq) watch(project, redraw, seq);
      return;
    }
    if (parts[0] === "p" && parts[1]) {
      const project = parts[1];
      const redraw = () => inbox(project, seq);
      currentRedraw = redraw;
      await redraw();
      if (seq === routeSeq) watch(project, redraw, seq);
      return;
    }
    const redraw = () => projects(seq);
    currentRedraw = redraw;
    await redraw();
  } catch (error) {
    if (seq !== routeSeq) return;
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
