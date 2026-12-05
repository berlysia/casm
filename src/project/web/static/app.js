// casm web window. Everything agents wrote is put on the page with textContent only.
const main = document.getElementById("main");
const where = document.getElementById("where");
const statusLine = document.getElementById("status");
let source = null;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "text") node.textContent = value;
    else if (key === "onclick") node.addEventListener("click", value);
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}
function say(text) {
  statusLine.textContent = text;
}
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
function watch(project, redraw) {
  if (source) source.close();
  source = new EventSource(`/api/p/${encodeURIComponent(project)}/events`);
  source.addEventListener("changed", () => {
    // Do not throw away what the person is typing; the next change or route redraws.
    const active = document.activeElement;
    if ((active?.tagName === "TEXTAREA" || active?.tagName === "INPUT") && active.value) {
      say("新しい動きがある（書き終えると反映する）");
      return;
    }
    redraw().catch((error) => say(error.message));
  });
}

// A passkey assertion for a challenge the window issued.
async function sign(options) {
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

async function projects() {
  where.textContent = "";
  const list = await api("/api/projects");
  main.replaceChildren(
    el("h2", { text: "プロジェクト" }),
    ...(list.length === 0
      ? [el("p", { class: "muted", text: "プロジェクトはまだない。casm project init で作る。" })]
      : list.map((p) =>
          el(
            "div",
            { class: "item" },
            el("a", { href: `#/p/${encodeURIComponent(p.name)}`, text: p.name }),
            el("span", {
              class: "muted",
              text: `  スレッド ${p.threads}（閉じていない ${p.open}）${p.cards > 0 ? `  カード ${p.cards}` : ""}`,
            }),
          ),
        )),
  );
}

function cardBlock(project, card) {
  const block = el("div", { class: "card" }, el("div", { text: `${card.card}  ${card.question}` }));
  card.options.forEach((option, index) => {
    const number = index + 1;
    block.append(
      el("button", {
        class: number === card.recommended ? "recommended" : "",
        text: `${number}. ${option.label}${number === card.recommended ? "（推奨）" : ""}`,
        title: option.consequence,
        onclick: () => answer(project, card.card, number),
      }),
      el("div", { class: "muted", text: `${number}. ${option.consequence}` }),
    );
  });
  return block;
}
async function answer(project, card, option) {
  try {
    say("passkey で確かめています…");
    const base = `/api/p/${encodeURIComponent(project)}/cards/${encodeURIComponent(card)}`;
    const options = await api(`${base}/challenge`, { option });
    const result = await api(`${base}/answer`, { credential: await sign(options) });
    say(`${result.card} に ${result.option}（${result.label}）と答えた`);
  } catch (error) {
    say(`答えられなかった: ${error.message}`);
  }
}

async function inbox(project) {
  where.textContent = `/ ${project}`;
  const data = await api(`/api/p/${encodeURIComponent(project)}/inbox`);
  const nodes = [];
  const cards = data.threads.flatMap((t) => t.cards.filter((c) => c.answered === null));
  if (cards.length > 0)
    nodes.push(el("h2", { text: "答えを待つカード" }), ...cards.map((c) => cardBlock(project, c)));
  if (data.replies.length > 0)
    nodes.push(
      el("h2", { text: "調整役の返信" }),
      ...data.replies.slice(-5).map((r) => el("div", { class: "reply", text: r.text })),
    );
  const box = el("textarea", { placeholder: "調整役に頼む" });
  nodes.push(
    box,
    el("button", {
      text: "送る",
      onclick: async () => {
        try {
          await api(`/api/p/${encodeURIComponent(project)}/say`, { text: box.value });
          box.value = "";
          say("送った");
        } catch (error) {
          say(`送れなかった: ${error.message}`);
        }
      },
    }),
    el("h2", { text: "スレッド" }),
  );
  for (const t of data.threads.filter((item) => item.role === "thread")) {
    const marks = el("span", { class: "marks" });
    for (const mark of [t.state, t.agent, t.tainted ? "外を読んだ" : null])
      if (mark) marks.append(el("span", { text: mark }));
    nodes.push(
      el(
        "div",
        { class: "item" },
        el("a", {
          href: `#/p/${encodeURIComponent(project)}/t/${encodeURIComponent(t.thread)}`,
          text: t.title || t.thread,
        }),
        el("div", {}, marks),
        t.lastPost ? el("div", { class: "muted", text: t.lastPost.slice(0, 200) }) : null,
      ),
    );
  }
  main.replaceChildren(...nodes);
}

async function thread(project, id) {
  where.textContent = `/ ${project} / ${id}`;
  const data = await api(`/api/p/${encodeURIComponent(project)}/threads/${encodeURIComponent(id)}`);
  const nodes = [
    el("h2", { text: `${data.view.title || id}（${data.view.state}、${data.view.agent}）` }),
  ];
  for (const card of data.view.cards.filter((c) => c.answered === null))
    nodes.push(cardBlock(project, card));
  for (const event of data.events) {
    const body = event.text ?? event.question ?? event.state ?? event.reason ?? "";
    nodes.push(
      el(
        "div",
        { class: "item" },
        el("div", {
          class: "muted",
          text: `seq ${event.seq}  ${event.kind}  ${event.origin}${event.tainted ? "  外を読んだ" : ""}`,
        }),
        body ? el("div", { class: "reply", text: String(body).slice(0, 4000) }) : null,
      ),
    );
  }
  if (data.diff) {
    nodes.push(
      el("h2", { text: `変更（${data.diff.branch}）` }),
      el("pre", { text: data.diff.files }),
      el("pre", { text: data.diff.patch }),
    );
    if (data.diff.truncated)
      nodes.push(
        el("p", { class: "muted", text: "差分が大きいので途中で切った。続きは端末か PR で見る。" }),
      );
  }
  if (data.view.state !== "done") {
    const box = el("textarea", { placeholder: "このスレッドに追加で頼む" });
    nodes.push(
      box,
      el("button", {
        text: "送る",
        onclick: async () => {
          try {
            await api(
              `/api/p/${encodeURIComponent(project)}/threads/${encodeURIComponent(id)}/send`,
              { text: box.value },
            );
            box.value = "";
            say("送った");
          } catch (error) {
            say(`送れなかった: ${error.message}`);
          }
        },
      }),
      el("h2", { text: "閉じる（passkey）" }),
    );
    for (const verdict of ["adopted", "patched", "redone", "discarded"])
      nodes.push(el("button", { text: verdict, onclick: () => closeThread(project, id, verdict) }));
  }
  main.replaceChildren(...nodes);
}
async function closeThread(project, id, verdict) {
  try {
    say("passkey で確かめています…");
    const base = `/api/p/${encodeURIComponent(project)}/threads/${encodeURIComponent(id)}`;
    const options = await api(`${base}/close-challenge`, { verdict });
    await api(`${base}/close`, { credential: await sign(options) });
    say(`${id} を ${verdict} で閉じた`);
  } catch (error) {
    say(`閉じられなかった: ${error.message}`);
  }
}

async function enroll() {
  where.textContent = "/ passkey の登録";
  const token = location.hash.slice(1);
  const name = el("input", { placeholder: "この端末の名前（例: iPhone）" });
  main.replaceChildren(
    el("p", { text: "この端末で passkey を作り、casm の承認に使えるようにします。" }),
    name,
    el("button", {
      text: "passkey を作る",
      onclick: async () => {
        try {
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
          say(`登録した: ${result.name}（${result.id.slice(0, 12)}…）`);
        } catch (error) {
          say(`登録できなかった: ${error.message}`);
        }
      },
    }),
  );
}

async function route() {
  say("");
  if (source) {
    source.close();
    source = null;
  }
  try {
    if (location.pathname === "/enroll") return await enroll();
    const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
    if (parts[0] === "p" && parts[2] === "t" && parts[3]) {
      const redraw = () => thread(parts[1], parts[3]);
      await redraw();
      return watch(parts[1], redraw);
    }
    if (parts[0] === "p" && parts[1]) {
      const redraw = () => inbox(parts[1]);
      await redraw();
      return watch(parts[1], redraw);
    }
    await projects();
  } catch (error) {
    main.replaceChildren(el("p", { text: `読めなかった: ${error.message}` }));
  }
}
window.addEventListener("hashchange", route);
route();
