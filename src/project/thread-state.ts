import type { DeliveryStatus, Event, ThreadState, ThreadView } from "./types.ts";
import type { DiagnosticBlock, ThreadDisplay } from "./web/types.ts";
import { pendingAnswerNotice, pendingPreview } from "./message-source.ts";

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
  updating: ["デフォルトブランチを取り込み中", "取り込み後に再検査する", "hub"],
  conflict: ["衝突解消中", "衝突を解消してテストする", "スレッド"],
  merging: ["マージ待ち", "デフォルトブランチへの取り込みを確認する", "hub"],
  merged: ["削除待ち", "取り込みを確認して作業ブランチと worktree を削除する", "hub"],
  worktreeRemoved: ["削除待ち", "残った作業ブランチを削除する", "hub"],
  localRemoved: ["削除待ち", "リモートブランチを削除する", "hub"],
  remoteRemoved: ["削除待ち", "納品完了を記録する", "hub"],
  cleanup: ["削除待ち", "変更された作業ブランチと残った worktree を確認する", "人"],
  integrated: ["中間統合済み", "デフォルトブランチへの納品案を確認する", "人"],
  stopped: ["要確認", "停止理由を確認して納品案を見直す", "人"],
  retained: ["失敗後の変更を保留", "残った変更の扱いを確認する", "調整役"],
  legacy: ["要確認", "過去の採用結果とデフォルトブランチへの取り込み・後始末を確認する", "調整役"],
} as const;

// The coordinator has yet to check the plan, or the hub is moving it. The person may still
// approve early from the thread, but nothing waits on them, so lists and notices stay quiet.
// The same holds for a delivery the hub will take in alone (auto, from the decision list).
export function othersHoldDelivery(
  delivery: Pick<DeliveryStatus, "owner" | "auto"> | null | undefined,
) {
  return delivery?.owner === "調整役" || delivery?.owner === "hub" || !!delivery?.auto;
}

const askErrors = new Map([
  ["bad question", "質問文は1〜300文字で入力する必要があります。"],
  ["missing question", "質問文がありません。"],
  ["bad options", "選択肢は2〜4件で、各項目に名前（1〜40文字）と説明（1〜200文字）が必要です。"],
  [
    "bad recommended",
    "recommended には、0 から数えた選択肢の番号（選択肢の数より小さい整数）を書いてください。",
  ],
  [
    "label carries a hub mark",
    "選択肢の名前に「（推奨）」「（閉じた）」は書けません。名前から外し、推奨は recommended の番号だけで示してください。",
  ],
]);

// The JSON key is shown as written only when it looks like a key; anything else may be
// private text or terminal controls.
function keyName(raw: string) {
  return /^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(raw) ? "「" + raw + "」" : "";
}

// Turns a rejection reason from protocol.ts (or ingest) into what to fix and how.
// Returns null for reasons it does not know, so callers keep their own fallback.
export function explainRejection(reason: string): string | null {
  const code = reason
    .replace(/^(?:ask|thread\.close): /, "")
    .replace(/^question length (\d+) /, "bad question: length $1 ");
  if (code.startsWith("human wait: "))
    return `「${code.slice(12)}」を直してください。本人待ちには task（本人がすること）、steps（手順の場所）、result（返す結果）を各1〜500文字の空白だけでない1行で書きます。カードの回答だけで済む場合は cardOnly に true を指定します。state を書き直してください。`;
  const ask = askErrors.get(code);
  if (ask) return ask;
  let m = /^bad ([\w.]+): (?:length (\d+)|(\d+) bytes) \((\d+)-(\d+)\)$/.exec(code);
  if (m) {
    const [, name, chars, bytes, min, max] = m;
    const unit = chars === undefined ? "バイト（UTF-8）" : "文字";
    const size = Number(chars ?? bytes);
    if (size === 0) return `"${name}" が空です。${min}〜${max}${unit}で書いてください。`;
    return size < Number(min)
      ? `"${name}" は${size}${unit}で、下限の${min}${unit}に足りません。${min}〜${max}${unit}で書いてください。`
      : `"${name}" は${size}${unit}で、上限の${max}${unit}を超えています。${max}${unit}以内に縮めてください。`;
  }
  m = /^bad ([\w.]+): (.+)$/.exec(code);
  if (m) {
    const [, name, rule] = m;
    const field = `"${name}"`;
    const oneOf = /^one of (.+)$/.exec(rule!);
    if (oneOf)
      return `${field} には ${oneOf[1]!.split("|").join("・")} のいずれかを書いてください。`;
    const rules: Record<string, string> = {
      blank: `${field} が空白だけです。内容を書いてください。`,
      "not a string": `${field} は文字列で書いてください。`,
      "thread id": `${field} には t- と 16 進数 8 桁のスレッドの識別子（例 t-0123abcd）を書いてください。`,
      "thread ids (1-8)": `${field} にはスレッドの識別子（例 t-0123abcd）を 1〜8 件並べてください。`,
      "card id": `${field} には c- と seq 番号のカードの識別子（例 c-123）を書いてください。`,
      slug: `${field} は英小文字・数字・ハイフンで 1〜40 文字にし、先頭は英小文字か数字にしてください。`,
      boolean: `${field} には true か false を書いてください（引用符で囲まない）。`,
      "positive integer": `${field} には 1 以上の整数（seq 番号）を書いてください。`,
      "positive integers": `${field} には重複のない 1 以上の整数（seq 番号）を 1 件以上並べてください。`,
      "relative paths": `${field} にはリポジトリ相対のファイル名を 1〜100 件並べてください。各 500 文字までで、空の区切り・「.」「..」・改行は使えません。`,
      "full commit hash": `${field} には英小文字 16 進数で 40 桁か 64 桁の、省略しないコミットハッシュを書いてください。`,
      "at most 20": `${field} は 20 件までにしてください。`,
      "thread id or coord": `${field} にはスレッドの識別子（例 t-0123abcd）か、調整役の会話なら coord を書いてください。`,
    };
    if (rules[rule!]) return rules[rule!]!;
    const files = /^shelf paths \(max (\d+)\)$/.exec(rule!);
    if (files) return `${field} には重複のないファイル一覧の相対パスを ${files[1]} 件まで並べてください。`;
  }
  m = /^(forbidden character|newline not allowed)(?: in ([\w.]+))?$/.exec(code);
  if (m) {
    const where = m[2] ? `"${m[2]}" ` : "";
    return m[1] === "forbidden character"
      ? `${where}に使えない文字（制御文字・ゼロ幅文字・双方向の書式制御文字など）が含まれています。取り除いてください。`
      : `${where}には改行を入れられません。1 行にしてください。`;
  }
  if (code === "missing work")
    return '変更なしで終了する条件を判定するため、名指しでも "work" が必須です。research・impl・mechanical・review・triage・draft から選んでください。';
  m = /^missing ([\w.]+)$/.exec(code);
  if (m) return `必須の "${m[1]}" がありません。`;
  m = /^unknown key (.*)$/.exec(code);
  if (m) return `未対応の項目${keyName(m[1]!)}が含まれています。取り除いてください。`;
  m = /^([\w.]+) is not allowed for a (thread|coordinator)$/.exec(code);
  if (m)
    return `"${m[1]}" は${m[2] === "thread" ? "作業スレッド" : "調整役"}では使えません。役割文の一覧にある kind を使ってください。`;
  m = /^more than (\d+) (lines|bytes) in one turn$/.exec(code);
  if (m)
    return m[2] === "lines"
      ? `1 ターンに書ける @casm 行は ${m[1]} 行までです。超えた行は受理していません。必要な行だけを次のターンで出し直してください。`
      : `1 ターンの @casm 行は合計 ${m[1]} バイトまでです。超えた行は受理していません。次のターンで出し直してください。`;
  const fixed: Record<string, string> = {
    "misplaced prefix": "行頭に @casm と半角空白を置いてください。",
    "live ingest failed":
      "途中の発言の記録に失敗し、最終回答にも同じ行がありませんでした。必要な行を最終回答に書き直してください。",
    "not JSON":
      "@casm の後ろを JSON として読み取れません。引用符やエスケープを確かめ、改行を入れずに 1 行に収めてください。",
    "not an object": "@casm の後ろには JSON のオブジェクト（{ … }）を 1 つだけ書いてください。",
    "unknown kind": '"kind" が未対応の種類です。役割文の一覧にある kind を使ってください。',
    "bad waitFor":
      '"waitFor" は state が blocked のときだけ書けます。human・coordinator・hub・external・unknown か、t- で始まるスレッドの識別子を書いてください。',
    "bad items":
      '"items" は 1〜30 件で、各項目に "text"（1〜200 文字）と "status"（done・doing・todo のいずれか）が必要です。',
    "stale session": "古いセッションからの行のため受理していません。",
    "stale review head":
      '"head" が未納品の残作業にある最新の作業コミットと一致しません。最新の head を省略せずに書き、確認し直してから出し直してください。',
    "thread not ready":
      "このスレッドはまだ納品案を確認できる段階にありません。review_ready の報告と検査の結果が届き、納品の段階が承認待ちになってから出し直してください。",
    "unknown replyTo": '"replyTo" に一致する人の発言が見つかりません。seq 番号を確かめてください。',
    "send to self": "自分宛てには送れません。宛先を確かめてください。",
    "unknown card":
      "その番号のカードが見つかりません。スレッドが確かめられるのは自分のカードだけです。番号（c-N）を確かめてください。",
    "no link to that thread":
      "依存でつながっていないスレッドには送れません。必要なら調整役への報告（post）に書いてください。",
    "unknown proposal": "その seq 番号の記憶の提案が見つかりません。",
    "missing seqs, query or thread":
      'ledger.read には "seqs"（番号の並び）・"query"（語）・"thread"（対象の会話）のどれかを書いてください。',
    "not your open card":
      "取り下げられるのは、自分で出した未回答のカードだけです。ほかのスレッド・調整役・hub のカードは取り下げられません。届いた「未回答の自分の問い」の番号を確かめてください。",
    "card already answered":
      "そのカードには人が先に答えています。答えは取り消せないので取り下げず、届いた答えに従ってください。",
    "named agent needs routeReason":
      '担当を名指しするときは、名指しした理由を "routeReason" に 1 行（1〜200 文字）で書いてください。理由がなければ "agent":"auto" と "work"・"size" で頼んでください。',
    "verify not configured":
      "このプロジェクトにはホスト検査（verify）が設定されていないため、やり直せません。",
    "thread busy":
      "担当が動いているか、終わっているため、検査をやり直せません。担当が止まってから出し直してください。",
    "stale verify head":
      '"head" が担当の作業ブランチの最新のコミットと一致しません。未納品の残作業にある最新の head を省略せずに書いてください。作業ブランチが更新されたなら、hub が新しいコミットを検査します。',
    "verify needs approval":
      "外部資料を参照した案件の検査は、納品案の承認の後に走ります。やり直しは頼めません。",
    "verify running":
      "検査が走っているか、ほかの検査の終了を待っています。結果が届いてから判断してください。",
    "no failed verify for head":
      "この head の最新の検査は失敗していません（未実行・通過・見送り・承認後の検査のいずれか）。やり直せるのは、作業ブランチの最新コミットで失敗した検査だけです。",
    "verify retry used":
      "同じコミットと同じ検査設定のやり直しは 1 回までで、すでに使っています。やり直しても落ちたので、出力の要点を添えて thread.send で担当に直しを頼んでください。",
  };
  return fixed[code] ?? null;
}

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
        : typeof event.action === "string" && /^[a-z.]{1,40}$/.test(event.action)
          ? "調整役の " + event.action + " の指示"
          : "調整役の指示";
  const hints: Record<string, string> = {
    "not JSON": "JSON を読み取れません。引用符や改行を確認し、1 行に収めてください。",
    "bad title": "題は 1〜80 文字にしてください。",
    "bad brief": "依頼文は 1〜16000 文字にしてください。",
    "thread is done or failed": "終了または失敗した宛先です。別の依頼先を選んでください。",
    "unknown thread": "宛先が見つかりません。スレッドの識別子を確認してください。",
    "bad thread": "宛先には t- で始まるスレッドの識別子を指定してください。",
    "auto needs work and size": "自動選択には作業の種類と規模を指定してください。",
    "agent not allowed": "プロジェクトで使える担当を指定してください。",
  };
  const detail = Object.hasOwn(hints, reason)
    ? hints[reason]!
    : (explainRejection(reason) ?? reason.slice(0, 500));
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

// Reasons from the hub's own checks after parsing are already Japanese sentences.
export function rejectionDetail(reason: string) {
  const code = reason.replace(/^ask: /, "");
  return (
    explainRejection(code) ??
    (/[^\p{ASCII}]/u.test(code)
      ? code.slice(0, 300).replace(/。?$/, "。")
      : "書式を確認してください（" + code.slice(0, 200) + "）。")
  );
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
  const detail = rejectionDetail(reason);
  return {
    ask,
    text: (ask ? "質問カードが届いていません。" : "指示の一部が受理されませんでした。") + detail,
  };
}

// One line per rejected @casm line of the thread's last finished turn, each saying what to fix.
export function turnRejectionLines(
  events: Event[],
  view: Pick<ThreadView, "thread" | "casmId" | "turns">,
): string[] {
  const lines = events
    .filter(
      (e) =>
        e.kind === "protocol.rejected" &&
        e.thread === view.thread &&
        e.casmId === view.casmId &&
        e.turn === view.turns &&
        e.feedback !== true &&
        typeof e.reason === "string",
    )
    .map((e) => {
      const reason = String(e.reason);
      const notice = rejectionNotice(reason);
      return (notice.ask ? "質問カード（ask）: " : "") + rejectionDetail(reason);
    });
  return [...new Set(lines)];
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
  if (decision.readCode === "unsupported")
    return {
      state: "read_setup",
      summary:
        name +
        "を渡せません。この OS では資料の読み取り申請を使えません（Linux のみ）。sharedReadRoot を設定しても変わりません。ファイル一覧にある資料なら thread.send の files で渡せます。",
    };
  if (decision.readCode === "unconfigured")
    return {
      state: "read_setup",
      summary:
        name +
        "を渡せません。プロジェクトの管理者が project.json に sharedReadRoot を設定した後、スレッドに再申請を依頼してください。申請できるのは ~/.local/state/shared-tmp/<sharedReadRoot>/ の下だけで、記憶や状態ディレクトリは対象外です。",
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

export function pendingSummary(view: ThreadView, block?: DiagnosticBlock | null) {
  const first = view.undelivered[0];
  const others = view.undelivered.length - 1;
  if (!first) return "";
  const why = block?.kind === "ready_soon" ? block.resolution : block?.summary;
  return (
    "未配達　" +
    pendingPreview(first) +
    (others ? ` ほか${others}件` : "") +
    " · " +
    (why ?? "担当の再開待ちです。")
  );
}

const restoreWorktree = "担当が変更を記録するか元に戻すと、起動条件を再確認します。";

// Show the last probe without treating it as a scheduling dependency. The next sweep
// must still reach startWaiting to notice a restored worktree.
export function rerouteWorktreeBlock(
  view: ThreadView,
  threads: Iterable<ThreadView>,
): DiagnosticBlock | null {
  if (!view.waitDelivery) return null;
  for (const dep of threads) {
    if (!view.after.includes(dep.thread) || !dep.unchanged?.dirty || dep.state === "done") continue;
    const { thread, title, state } = dep;
    return {
      kind: "waiting_after",
      worktreeBlocked: true,
      needsHuman: false,
      action: "open_dependency",
      dependencies: [{ thread, title, state }],
      summary: dep.unchanged.uncommitted
        ? "移送元に未保存の変更があります"
        : "移送元の作業場所と起点の一致を確認できません",
      resolution: dep.unchanged.uncommitted
        ? restoreWorktree
        : "移送元の作業場所とブランチの状態を再確認します。",
    };
  }
  return null;
}

export function unchangedLabel(result: NonNullable<ThreadView["unchanged"]>) {
  return result.dirty ? "作業場所の確認待ち" : "変更なしで完了";
}

export function unchangedWait(result: NonNullable<ThreadView["unchanged"]>) {
  if (result.uncommitted)
    return "未保存の変更があります。担当が変更を記録するか元に戻す必要があります。";
  if (result.dirty) return "作業場所に変更があるか、起点との一致を確認できません";
  return result.blocker ?? (result.automatic ? "自動終了待ち" : "調整役の確認待ち");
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
  if (view.humanWork)
    return {
      ...base,
      state: "no_question",
      label: "あなたの作業待ち",
      action: "send_to_resume",
      summary: view.humanWork.task,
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
    base.summary = pendingAnswerNotice + pendingSummary(view, block);
  }
  if (view.undelivered.length && !["working", "waiting"].includes(view.state))
    return delivering
      ? { ...base, state: "delivering", label: "納品中" }
      : {
          ...base,
          state: "resume_pending",
          label: "再開待ち",
          summary: base.answer ? base.summary : pendingSummary(view, block),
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
