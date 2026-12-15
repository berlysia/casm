import type { Event, ThreadState, ThreadView } from "./types.ts";
import type { DiagnosticBlock, ThreadDisplay } from "./web/types.ts";

export function holdSource(hold: { origin: Event["origin"]; from?: unknown }) {
  if (hold.origin === "human") return "本人が指定";
  return typeof hold.from === "string" && hold.from !== "coord"
    ? "スレッドからの申請"
    : "調整役が指定";
}

export function holdLabel(hold: NonNullable<ThreadView["deliveryHold"]>) {
  return "納品前に本人が確認（" + holdSource(hold) + "）" + (hold.reason ? "　" + hold.reason : "");
}

// Threads awaiting the person come first, followed by active and finished work.
export const STATE_LABELS: Record<ThreadState, string> = {
  blocked: "停止中",
  review_ready: "確認待ち",
  failed: "失敗",
  paused: "一時停止",
  working: "作業中",
  // The hub has not started this thread yet, whether for a dependency, a key or a free slot.
  waiting: "開始待ち",
  idle: "待機中",
  done: "完了",
};

// Label, next step and who takes it.
export const DELIVERY_STAGES = {
  work: ["レビュー前", "作業と検査を終える", "スレッド"],
  review: ["承認待ち", "納品案を確認する", "人"],
  pushed: ["PR 待ち", "PR を作成または再利用する", "hub"],
  pr: ["チェック待ち", "必須チェックとレビューを確認する", "hub"],
  checks: ["チェック待ち", "必須チェックとレビューを待つ", "hub"],
  updating: ["既定の枝を取り込み中", "取り込み後に再検査する", "hub"],
  conflict: ["衝突解消中", "衝突を解消してテストする", "スレッド"],
  merging: ["マージ待ち", "既定の枝への到達を確認する", "hub"],
  merged: ["削除待ち", "到達を確認して枝と worktree を削除する", "hub"],
  worktreeRemoved: ["削除待ち", "残った枝を削除する", "hub"],
  localRemoved: ["削除待ち", "リモート枝を削除する", "hub"],
  remoteRemoved: ["削除待ち", "納品完了を記録する", "hub"],
  cleanup: ["削除待ち", "変更された枝と残った worktree を確認する", "人"],
  integrated: ["中間統合済み", "既定の枝への納品案を確認する", "人"],
  stopped: ["要確認", "停止理由を確認して納品案を見直す", "人"],
  retained: ["失敗後の変更を保留", "残った変更の扱いを確認する", "調整役"],
  legacy: ["要確認", "過去の採用結果と既定の枝への到達・後始末を確認する", "調整役"],
} as const;

const askErrors = new Map([
  ["bad question", "質問文は1〜300文字で入力する必要があります。"],
  ["missing question", "質問文がありません。"],
  ["bad options", "選択肢は2〜4件で、各項目に名前（1〜40文字）と説明（1〜200文字）が必要です。"],
  ["bad recommended", "推奨する選択肢の番号が正しくありません。"],
  ["label carries a hub mark", "選択肢にシステム専用の印が含まれています。"],
]);

export const requestLabels = {
  ssh_locked: "SSH 鍵の解錠待ち",
  approval_card: "承認待ち",
  concurrency_full: "同時実行枠待ち",
  hub_stopped: "Hub 起動待ち",
  pending_sweep: "次の巡回待ち",
};

export const requestNext = {
  concurrency_full: "枠が空き次第、Hub が順番に自動で起動します。",
  approval_card: "承認カードで判断してください。",
  hub_stopped: "Hub を起動してください。",
  ssh_locked: "端末で鍵を解錠すると自動で進みます。",
  pending_sweep: "次の巡回で Hub が起動条件を確認します。",
} satisfies Record<keyof typeof requestLabels, string>;

export function coordinatorRejection(
  event: Event,
  title?: string,
  coord?: Pick<ThreadView, "state" | "undelivered">,
  block?: DiagnosticBlock | null,
) {
  const reason = String(event.reason);
  const target =
    title && title !== event.target
      ? "「" + title + "」への"
      : event.target
        ? String(event.target) + " への"
        : "";
  const operation =
    event.action === "thread.send"
      ? target + "追加の依頼"
      : event.action === "thread.new"
        ? "スレッドの作成"
        : "調整役の指示";
  const hints: Record<string, string> = {
    "not JSON": "JSON を読み取れません。引用符や改行を確認し、1 行に収めてください。",
    "misplaced prefix": "行頭に @casm と半角空白を置いてください。",
    "bad title": "題は 1〜80 文字にしてください。",
    "bad brief": "依頼文は 1〜16000 文字にしてください。",
    "thread is done or failed": "終了または失敗した宛先です。別の依頼先を選んでください。",
    "unknown thread": "宛先が見つかりません。スレッドの識別子を確認してください。",
    "bad thread": "宛先には t- で始まるスレッドの識別子を指定してください。",
    "auto needs work and size": "自動選択には作業の種類と規模を指定してください。",
    "agent not allowed": "プロジェクトで使える担当を指定してください。",
  };
  const detail = reason.startsWith("unknown key ")
    ? "未対応の項目を取り除いてください。"
    : Object.hasOwn(hints, reason)
      ? hints[reason]!
      : reason.slice(0, 500);
  const pending = coord?.undelivered.some((item) => item.seq === event.seq);
  const next =
    pending && block?.needsHuman
      ? block.resolution
      : pending && coord?.state === "paused"
        ? "調整役にメッセージを送って再開してください。"
        : undefined;
  const followup =
    next ??
    (event.action === "thread.send"
      ? "調整役が依頼先を確認し、必要なら出し直します。"
      : "調整役が内容を確認し、必要なら修正して出し直します。");
  return operation + "は受理されませんでした。" + detail.replace(/。?$/, "。") + followup;
}

export function rejectionNotice(reason: string) {
  const code = reason.replace(/^ask: /, "");
  const length = /^question length (\d+) \((\d+)-(\d+)\)$/.exec(code);
  if (length)
    return {
      ask: true,
      text: `質問カードが届いていません。質問文は${length[1]}文字で、${length[1] === "0" ? "下限の" + length[2] + "文字に達していません" : "上限の" + length[3] + "文字を超えています"}。`,
    };
  const ask = reason.startsWith("ask: ") || askErrors.has(code);
  const detail =
    askErrors.get(code) ??
    (code === "newline not allowed"
      ? "改行は使えません。"
      : code === "forbidden character"
        ? "使用できない文字が含まれています。"
        : code.startsWith("unknown key")
          ? "未対応の項目が含まれています。"
          : "書式を確認してください。");
  return {
    ask,
    text: (ask ? "質問カードが届いていません。" : "指示の一部が受理されませんでした。") + detail,
  };
}

export function turnRejection(events: Event[], thread: string, casmId: unknown, turn: unknown) {
  const errors = events
    .filter(
      (e) =>
        e.kind === "protocol.rejected" &&
        e.thread === thread &&
        e.casmId === casmId &&
        e.turn === turn &&
        typeof e.reason === "string",
    )
    .map((e) => String(e.reason));
  return errors.findLast((reason) => rejectionNotice(reason).ask) ?? errors.at(-1);
}

export const READ_LABELS = { read_wait: "許可待ち", read_setup: "資料の確認が必要" } as const;

// Only the request made in this turn, or a decision queued for / delivered
// to this turn, explains the stop. Never reuse a previous turn's request.
export function readNotice(
  events: Event[],
  thread: string,
  casmId: unknown,
  turn: unknown,
  state: ThreadState,
  pending: Event[],
  delivered: Set<number>,
  now = Date.now(),
): ThreadView["readNotice"] {
  if (thread === "coord" || (state !== "blocked" && state !== "working")) return;
  const here = (e: Event) => e.casmId === casmId && e.turn === turn;
  const requests = events.filter(
    (e) =>
      e.kind === "message" &&
      e.readAction === "request" &&
      e.from === thread &&
      e.thread === "coord" &&
      here(e),
  );
  const decisions = events.filter(
    (e) => e.thread === thread && e.kind === "message" && e.readAction,
  );
  const waiting = requests.filter(
    (r) =>
      !decisions.some(
        (d) =>
          d.readRequest === r.seq ||
          (d.readAction === "revoke" && d.seq > r.seq && d.readPath === r.readPath),
      ),
  );
  if (waiting.length && state === "blocked" && !pending.length) {
    const paths = waiting.map((e) => "「" + e.readPath + "」").join("、");
    if (!events.some((e) => e.thread === "coord" && e.kind === "thread.created"))
      return {
        state: "read_setup",
        summary:
          paths +
          "の読み取り申請を受け付けました。調整役は未起動です。調整役に申請の確認を依頼してください。",
      };
    const unanswered = waiting.some((request) => {
      const receipt = events.findLast(
        (e) =>
          e.thread === "coord" &&
          e.kind === "delivered" &&
          delivered.has(request.seq) &&
          (e.seqs as number[]).includes(request.seq),
      );
      return (
        receipt &&
        events.some(
          (e) =>
            e.thread === "coord" &&
            e.kind === "turn.finished" &&
            e.casmId === receipt.casmId &&
            e.turn === receipt.turn,
        )
      );
    });
    if (unanswered)
      return {
        state: "read_setup",
        summary:
          paths +
          "の申請は調整役に届きましたが、まだ回答がありません。調整役に許可か拒否の判断を依頼してください。",
      };
    return {
      state: "read_wait",
      summary: paths + "の読み取りについて、調整役の許可を待っています。あなたの操作は不要です。",
    };
  }
  const received = new Set(
    events
      .filter((e) => e.kind === "delivered" && e.thread === thread && here(e))
      .flatMap((e) => e.seqs as number[]),
  );
  const decision = decisions.findLast(
    (e) => pending.some((p) => p.seq === e.seq) || (delivered.has(e.seq) && received.has(e.seq)),
  );
  if (!decision || pending.some((e) => !e.readAction)) return;
  const name = "「" + decision.readPath + "」";
  if (decision.readCode === "unconfigured")
    return {
      state: "read_setup",
      summary:
        name +
        "を渡せません。プロジェクトの管理者が project.json に sharedReadRoot を設定した後、スレッドに再申請を依頼してください。",
    };
  const expired = decision.readAction === "grant" && Number(decision.expiresAt) <= now;
  const refused = events.some((e) => e.kind === "read.refused" && e.about === decision.seq);
  const summary = expired
    ? name + "の許可期限が切れました。"
    : refused
      ? name + "の再確認に失敗しました。"
      : decision.readAction === "grant"
        ? name + "の読み取りを調整役が許可しました。"
        : decision.readAction === "revoke"
          ? name + "の読み取り許可を取り消しました。"
          : name + "の読み取り申請は拒否されました。";
  const allowed = decision.readAction === "grant" && !expired && !refused;
  if (state === "blocked" && !pending.length)
    return {
      state: "read_setup",
      summary:
        summary +
        (allowed
          ? "資料を受け取ったスレッドが再び停止しました。スレッドに状況を確認してください。"
          : "資料が必要なら、スレッドに対象と目的を確認して再申請するよう伝えてください。"),
    };
  return {
    state: state === "working" ? "working" : "resume_pending",
    summary:
      summary +
      (allowed
        ? "スレッドが資料を使って作業を続けます。"
        : "スレッドが理由を確認し、必要なら再申請します。"),
  };
}

export const WAIT_LABELS = {
  thread_wait: "別スレッド待ち",
  coordinator_wait: "調整役待ち",
  hub_wait: "Hub の処理待ち",
  external_wait: "外部の処理待ち",
  unknown_wait: "待ち先不明",
} as const;

// Only current, unresolved waits form edges. An unstarted worker can depend
// on a running one through after. Walk the graph without nesting views in JSON.
export function resolveWait(
  view: ThreadView,
  lookup: (id: string) => ThreadView | undefined,
): ThreadView {
  const id = view.waitFor;
  if (!id?.startsWith("t-") || view.undelivered.length) return view;
  const target = lookup(id);
  if (!target || target.createdSeq === null || target.role !== "thread") return view;
  const pending = [target];
  const seen = new Set<string>();
  let cycle = false;
  while (pending.length) {
    const current = pending.pop()!;
    if (current.thread === view.thread) {
      cycle = true;
      break;
    }
    if (seen.has(current.thread)) continue;
    seen.add(current.thread);
    const next =
      current.state === "waiting"
        ? current.after
        : current.state === "blocked" &&
            !current.undelivered.length &&
            current.waitFor?.startsWith("t-")
          ? [current.waitFor]
          : [];
    for (const key of next) {
      const dep = lookup(key);
      if (dep && dep.createdSeq !== null) pending.push(dep);
    }
  }
  const { thread, title, state, closedFailed } = target;
  return {
    ...view,
    waitTarget: {
      thread,
      title,
      state,
      cycle,
      ...(target.handedTo && { handedTo: target.handedTo }),
      ...(closedFailed && { closedFailed }),
      ...(state === "blocked" &&
        threadDisplay(target).state === "awaiting_answer" && { awaitingAnswer: true }),
    },
  };
}

function passiveWait(view: ThreadView): [keyof typeof WAIT_LABELS, string] {
  switch (view.waitFor) {
    case "coordinator":
      return ["coordinator_wait", "調整役が内容を確認して再開します。"];
    case "hub":
      return ["hub_wait", "Hub の処理後に調整役が結果を確認します。"];
    case "external":
      return ["external_wait", "外部の処理が終わったら、調整役が結果を確認します。"];
  }
  const target = view.waitTarget;
  if (!target)
    return [
      "unknown_wait",
      (view.waitFor?.startsWith("t-")
        ? "このプロジェクトに指定先 " + view.waitFor + " がありません。"
        : "待ち先が指定されていません。") + "調整役が状況を確認します。",
    ];
  const name = "「" + target.title + "」（" + target.thread + "）";
  const status = target.awaitingAnswer
    ? "回答待ち"
    : target.handedTo
      ? "引き継ぎ済み → " + target.handedTo
      : target.closedFailed
        ? "失敗後に終了"
        : target.state === "done"
          ? "終了"
          : STATE_LABELS[target.state];
  const next = target.awaitingAnswer
    ? "待ち先のカードに回答が届き、作業が終わったら調整役が成果を渡します。"
    : target.cycle
      ? "待ちが循環しています。調整役が作業順を見直します。"
      : target.state === "failed" || target.closedFailed
        ? "調整役が再試行や引き継ぎを検討します。"
        : target.state === "done" || target.state === "review_ready"
          ? "調整役が成果の有無を確認し、再開を判断します。"
          : ["blocked", "paused", "idle"].includes(target.state)
            ? "調整役が停止理由と再開方法を確認します。"
            : "作業が終わったら、調整役が成果を添えてこのスレッドを再開します。";
  return ["thread_wait", name + "は" + status + "です。" + next];
}

export function threadDisplay(
  view: ThreadView,
  block: DiagnosticBlock | null = null,
  delivering = view.delivery?.owner === "hub",
): ThreadDisplay {
  const base: ThreadDisplay = {
    state: view.state,
    label: view.handedTo ? "引き継ぎ済み" : STATE_LABELS[view.state],
    reason: block?.kind ?? null,
    summary: block?.summary ?? view.reason,
    action: block?.action ?? null,
    cardId: null,
    rejection: null,
  };
  if (view.state === "done" || view.state === "failed") return base;
  // A card the thread went on past with its recommendation does not hold it up.
  const card = view.cards.find((c) => !c.answered && !c.withdrawn && !c.proceeding);
  if (card)
    return {
      ...base,
      state: "awaiting_answer",
      label: "回答待ち",
      reason: "blocked_card",
      summary: "カードの回答を待っています",
      action: "answer_card",
      cardId: card.card,
    };
  const readStatus = view.readNotice;
  if (readStatus && !delivering && (view.state === "blocked" || view.state === "working")) {
    const { state, summary } = readStatus;
    return {
      ...base,
      read: true,
      state,
      summary: block?.needsHuman ? summary.replace("あなたの操作は不要です。", "") : summary,
      label:
        state === "working"
          ? "作業中"
          : state === "resume_pending"
            ? "再開待ち"
            : READ_LABELS[state],
      action: block?.action ?? (state === "read_setup" ? null : "wait"),
    };
  }
  if (view.undelivered.some((e) => e.kind === "card.answered")) {
    base.answer = "pending";
    base.summary = "回答を受け付けました。スレッドへの配達待ちです。再回答は不要です。";
  }
  if (view.undelivered.length && !["working", "waiting"].includes(view.state))
    return delivering
      ? { ...base, state: "delivering", label: "納品中" }
      : {
          ...base,
          state: "resume_pending",
          label: "再開待ち",
          summary: base.answer ? base.summary : (block?.summary ?? "入力の配達待ちです。"),
        };
  if (view.state === "working" && view.receivedAnswer && !base.answer)
    return { ...base, answer: "working", summary: "回答が届き、作業中です。" };
  if (view.state !== "blocked") return base;
  const rejection = view.turnRejection ?? null;
  const notice = rejection ? rejectionNotice(rejection) : null;
  const reason = view.reason?.trim();
  if (view.waitFor !== "human" && !notice?.ask) {
    const [state, detail] = passiveWait(view);
    return {
      ...base,
      state,
      label: WAIT_LABELS[state],
      passiveWait: true,
      action: block?.action ?? "wait",
      rejection,
      summary:
        detail +
        (block?.needsHuman ? "" : "このスレッドでの操作は不要です。") +
        (notice?.text ?? "") +
        (reason ? "スレッドの報告「" + reason + "」" : ""),
    };
  }
  const stopped = view.receivedAnswer
    ? "回答が届いた後、再び停止しました。"
    : "質問カードなしで停止しました。";
  const explanation = reason
    ? "スレッドの報告「" + reason + "」"
    : notice?.ask
      ? "ほかの停止理由は報告されていません。"
      : "停止理由は不明です。";
  const action = notice?.ask
    ? "このスレッドに「質問カードを直して再送して」と依頼してください。"
    : reason
      ? "対応状況や次の指示をこのスレッドに送ってください。"
      : "「停止理由と必要な対応を教えて」とこのスレッドに送ってください。";
  return {
    ...base,
    state: "no_question",
    label: "連絡待ち",
    action: "send_to_resume",
    rejection,
    ...(view.receivedAnswer && { answer: "stopped" as const }),
    reason: rejection ? "protocol_rejected" : "no_card",
    summary:
      (notice?.ask && !view.receivedAnswer ? "" : stopped) +
      (notice?.text ?? "") +
      explanation +
      action,
  };
}
