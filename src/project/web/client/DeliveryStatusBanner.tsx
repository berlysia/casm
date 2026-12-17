import { decisionHash } from "./decision-data.ts";
import { deliveryText } from "./model/delivery.ts";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowUpRight, ChevronDown, Clock3, Inbox, Layers, Zap } from "lucide-react";
import { useState, type ReactNode } from "react";
import { pendingAnswerNotice, pendingPreview } from "../../message-source.ts";
import { requestLabels, requestNext } from "../../thread-state.ts";
import type { ThreadView } from "../../types.ts";
import type { DiagnosticBlock, DiagnosticsResponse } from "../types.ts";
import { RestoreProject } from "./ProjectManagement.tsx";
import { SectionButton, ThreadProcessingBadge, ThreadStateBadge } from "./ThreadOperation.tsx";
import { useStatus } from "./Shell.tsx";
import { actionError, api, inboxQuery, projectKey, sign } from "./data.ts";
import {
  needsAction,
  queueLabels,
  shortReason,
  type DeliveryDiagnostic,
} from "./model/diagnostics.ts";
import { projectBase } from "./model/routes.ts";
import { workerThreads } from "./model/status.ts";
import { AsyncButton, Badge, Button, CopyCommandButton, Icon, IdText } from "./ui/index.tsx";
import { useFocusCoordinator, useThreadOperation, useWorkspace } from "./workspace-context.ts";

function Recover({
  action,
  failedSession,
}: {
  action: "start" | "renew";
  failedSession: string | null;
}) {
  const { project, signing, setSigning, passkey } = useWorkspace();
  const cache = useQueryClient();
  const say = useStatus();
  const [busy, setBusy] = useState(false);
  async function recover() {
    if (busy || passkey.current) return;
    const controller = new AbortController();
    passkey.current = controller;
    setSigning(true);
    setBusy(true);
    say("passkey で確かめています…", "progress");
    try {
      const start = action === "start";
      const path = start ? "/api/system/hub/start" : projectBase(project) + "/coordinator/renew";
      const credential = await sign(
        path + "-challenge",
        start ? {} : { casmId: failedSession },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      say(start ? "hub の起動を待っています…" : "調整役を立て直しています…", "progress");
      await api(path, { credential }, controller.signal);
      await cache.invalidateQueries({ queryKey: projectKey(project) }, { throwOnError: true });
      if (start && !cache.getQueryData(inboxQuery(project).queryKey)?.hub.running)
        throw new Error("hub の稼働を確認できませんでした");
      say(start ? "hub が起動しました" : "調整役を立て直しました", "ok");
    } catch (error) {
      if (!controller.signal.aborted) say(actionError("復旧できませんでした。", error), "error");
    } finally {
      passkey.current = null;
      setSigning(false);
      setBusy(false);
    }
  }
  return (
    <Button
      size="xs"
      disabled={signing}
      pending={busy ? (action === "start" ? "起動中…" : "復旧中…") : undefined}
      onClick={recover}
    >
      {action === "start" ? "hub を起動する" : "調整役を立て直す"}
    </Button>
  );
}

type Controls = {
  disabled: boolean;
  focus: (interrupt?: boolean) => void;
  send: (text: string, interrupt?: boolean) => void;
};

function AnswerButton({ onClick }: { onClick: () => void }) {
  return (
    <Button size="xs" onClick={onClick}>
      質問に回答する <Icon glyph={ArrowUpRight} />
    </Button>
  );
}

function BlockActions({
  block,
  view,
  count,
  controls,
}: {
  block: DiagnosticBlock;
  view: ThreadView;
  count: number;
  controls: Controls;
}) {
  const { openThread, jumpCard } = useWorkspace();
  const focusCoordinator = useFocusCoordinator();
  const { disabled, focus, send } = controls;
  switch (block.action) {
    case "interrupt_coord":
      return (
        <Button
          size="xs"
          disabled={disabled}
          onClick={() => (count ? send("届け待ちの内容を確認してください。", true) : focus(true))}
        >
          <Icon glyph={Zap} />
          {count ? "割り込んで今すぐ届ける" : "割り込みメッセージを入力"}
        </Button>
      );
    case "answer_card":
      return <AnswerButton onClick={() => jumpCard(block.cardId, view.thread !== "coord")} />;
    case "send_to_resume":
      return (
        <>
          {block.kind === "paused" && (
            <Button size="xs" disabled={disabled} onClick={() => send("続けてください")}>
              「続けてください」を送って再開
            </Button>
          )}
          <Button size="xs" disabled={disabled} onClick={() => focus()}>
            {block.kind === "coord_unstarted"
              ? "最初の依頼を入力"
              : block.kind === "paused"
                ? "自由に入力して再開"
                : "メッセージを入力して再開"}
          </Button>
        </>
      );
    case "unlock_ssh":
      return <CopyCommandButton command={block.command} label="SSH 解錠コマンドをコピー" />;
    case "start_hub":
    case "renew_coord":
      return (
        <>
          <CopyCommandButton command={block.command} />
          <Recover
            action={block.action === "start_hub" ? "start" : "renew"}
            failedSession={view.casmId}
          />
        </>
      );
    case "open_dependency":
      return block.dependencies.map((dep) => (
        <AsyncButton size="xs" key={dep.thread} onClick={() => openThread(dep.thread)}>
          {dep.title || dep.thread} <ThreadStateBadge thread={dep} />
          <Icon glyph={ArrowUpRight} />
        </AsyncButton>
      ));
    case "close_or_redo":
      return (
        <>
          <SectionButton size="xs" section="close">
            「採否・終了」を開く
          </SectionButton>
          <Button size="xs" onClick={focusCoordinator}>
            調整役にやり直しを頼む
          </Button>
        </>
      );
    default:
      return null;
  }
}

const slotLabels = {
  work: "作業枠",
  human: "人の再開専用枠",
  coordinator: "調整役枠",
} as const;

function Capacity({ hub }: { hub: DiagnosticsResponse["hub"] }) {
  const { slots } = hub;
  return (
    <div className="delivery-group">
      <strong>
        <Icon glyph={Layers} />
        使用中の実行枠{!slots && ` ${hub.activeCount} / ${hub.maxConcurrent ?? "—"}`}
      </strong>
      {slots && (
        <ul className="delivery-slots" aria-label="実行枠の内訳">
          {(Object.keys(slotLabels) as (keyof typeof slotLabels)[]).map((slot) => {
            const { active, limit } = slots[slot];
            return (
              <li key={slot}>
                <Badge tone={limit !== null && active >= limit ? "amber" : "subtle"}>
                  {slotLabels[slot]} {active} / {limit ?? "上限なし"}
                </Badge>
              </li>
            );
          })}
        </ul>
      )}
      <ul>
        {hub.activeWorkers.map((w) => (
          <li key={w.casmId}>
            {w.title}{" "}
            <small>
              {w.project} · {w.agent}
              {w.slot && ` · ${slotLabels[w.slot]}`}
            </small>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DeliveryItem({ thread }: { thread: ThreadView }) {
  const { openThread } = useWorkspace();
  const { label, delivery } = useThreadOperation(thread.thread);
  const status = delivery ?? (!label ? thread.delivery : undefined);
  return (
    <li className="delivery-item">
      <AsyncButton
        variant={null}
        size={null}
        className="delivery-title"
        onClick={() => openThread(thread.thread)}
      >
        {thread.title || thread.thread}
      </AsyncButton>
      {label ? (
        <ThreadProcessingBadge id={thread.thread} />
      ) : (
        <span className="delivery-label">
          {thread.delivery && deliveryText(thread.delivery.label)}
        </span>
      )}
      {status && (
        <span className="muted small">
          {delivery ? deliveryText(status.label) : `${status.owner}が${deliveryText(status.next)}`}
          {status.reason && `（${status.reason}）`}
        </span>
      )}
    </li>
  );
}

export function DeliveryStatusBanner({
  view,
  diagnostic,
  controls,
  jump,
}: {
  view: ThreadView;
  diagnostic: DeliveryDiagnostic;
  controls: Controls;
  /** The coordinator's way to its open cards and approvals, kept on one line with the rest. */
  jump?: ReactNode;
}) {
  const { inbox, diagnostics, project, jumpCard, hubDeliveryByThread } = useWorkspace();
  const { block, display, undelivered } = diagnostic;
  const coordinator = view.thread === "coord";
  const requests = coordinator ? diagnostics?.coordinator.pendingRequests : undefined;
  const activeStep =
    block?.kind === "working" ? view.progress?.find((step) => step.status === "doing") : null;
  const capacity =
    block?.kind === "concurrency_full" || requests?.some((r) => r.reason === "concurrency_full");
  const hub = diagnostics?.hub;
  const sshRequest =
    block?.action !== "unlock_ssh" && hub?.ssh?.locked
      ? requests?.find((request) => request.reason === "ssh_locked")
      : undefined;
  const pending = coordinator
    ? workerThreads(
        inbox.threads.filter((thread) => thread.delivery || hubDeliveryByThread.has(thread.thread)),
      )
    : [];
  const clone = coordinator
    ? inbox.threads.find((thread) => thread.role === "coordinator")?.cloneOutstanding
    : undefined;
  const deliveryCount = pending.length + (clone ? 1 : 0);
  const recoverCoordinator =
    coordinator &&
    view.state === "failed" &&
    view.casmId &&
    !inbox.archived &&
    block?.action !== "renew_coord";
  // An open card or a missing question needs the person even while something else holds the
  // thread, such as a stopped hub.
  const unanswered =
    !inbox.archived && block?.action !== "answer_card" && display.state === "awaiting_answer"
      ? display.cardId
      : null;
  const noQuestion = !inbox.archived && display.state === "no_question";
  const urgent =
    needsAction(block, diagnostics) ||
    !!inbox.archived ||
    !!recoverCoordinator ||
    !!unanswered ||
    display.state === "read_setup" ||
    noQuestion;
  if (
    !display.passiveWait &&
    !display.read &&
    !block &&
    !undelivered.total &&
    !requests?.length &&
    !deliveryCount &&
    !urgent &&
    !jump
  )
    return null;
  // The strip under the coordinator's conversation shows a running turn and offers the
  // interruption. A bar here only for that would push the conversation down while it runs.
  if (
    coordinator &&
    block?.kind === "working" &&
    !display.passiveWait &&
    !display.read &&
    !undelivered.total &&
    !requests?.length &&
    !deliveryCount &&
    !urgent &&
    !sshRequest &&
    !jump
  )
    return null;
  const human = urgent || !!sshRequest || requests?.some((r) => r.reason === "approval_card");
  const hasDetails =
    undelivered.total > 0 || !!requests?.length || !!deliveryCount || (!!block && !urgent);
  const heading = (attention: boolean | undefined) => (
    <div className="delivery-heading" aria-live="polite" aria-atomic="true">
      <Icon glyph={attention ? AlertCircle : Clock3} />
      <strong>
        {(display.passiveWait ||
          display.read ||
          ["awaiting_answer", "resume_pending", "no_question"].includes(display.state)) &&
          `${display.label} · `}
        {attention
          ? "あなたの操作が必要"
          : block?.kind === "waiting_after" && block.worktreeBlocked
            ? "移送元の確認待ち"
            : display.passiveWait
              ? "操作は不要です"
              : "待てば自動で進みます"}
      </strong>
      {!coordinator && undelivered.total > 0 && (
        <span className="queue-total">
          <Icon glyph={Inbox} />
          届け待ち {undelivered.total} 件
        </span>
      )}
    </div>
  );
  const blockReason = block && (
    <div className="delivery-reason">
      <p>
        {block.summary}
        {activeStep && ` · ${activeStep.text}`}
      </p>
      <p>{block.resolution}</p>
      {"error" in block && block.error && <p>{block.error}</p>}
      {block.kind === "paused" && view.reason && <p>{view.reason}</p>}
    </div>
  );
  const reason = (
    <>
      {(display.passiveWait ||
        display.read ||
        unanswered ||
        noQuestion ||
        display.answer === "pending") && (
        <div className="delivery-reason">
          <p>
            <IdText
              text={display.answer === "pending" ? pendingAnswerNotice : (display.summary ?? "")}
            />
          </p>
        </div>
      )}
      {!coordinator && view.undelivered.length > 0 && (
        <div className="delivery-reason">
          <p>{pendingPreview(view.undelivered[0]!)}</p>
          {view.undelivered.length > 1 && (
            <details>
              <summary>ほか {view.undelivered.length - 1} 件の届け待ち</summary>
              {view.undelivered.slice(1).map((item) => (
                <p key={item.seq}>{pendingPreview(item)}</p>
              ))}
            </details>
          )}
        </div>
      )}
      {blockReason}
    </>
  );
  const blockActions = (
    <>
      {unanswered && <AnswerButton onClick={() => jumpCard(unanswered, !coordinator)} />}
      {noQuestion && view.humanWork && (
        <a href={decisionHash(project) + "?work=" + view.thread}>手順を見て結果を送る</a>
      )}
      {noQuestion && !view.humanWork && (
        <Button size="xs" disabled={controls.disabled} onClick={() => controls.focus()}>
          メッセージを入力して再開
        </Button>
      )}
      {block && (
        <BlockActions block={block} view={view} count={undelivered.total} controls={controls} />
      )}
    </>
  );
  const immediate = (
    <>
      {sshRequest && (
        <div className="delivery-reason">
          <p>{sshRequest.summary}</p>
          <p>{sshRequest.resolution}</p>
        </div>
      )}
      <div className="delivery-actions">
        {urgent && blockActions}
        {sshRequest && (
          <CopyCommandButton command={sshRequest.command} label="SSH 解錠コマンドをコピー" />
        )}
        {recoverCoordinator && <Recover action="renew" failedSession={view.casmId} />}
        {inbox.archived && <RestoreProject project={project} version={inbox.archived} />}
      </div>
    </>
  );
  const queueCounts = undelivered.total > 0 && (
    <div className="delivery-chips" aria-label="届け待ちの内訳">
      {(Object.keys(queueLabels) as (keyof typeof queueLabels)[])
        .filter((key) => undelivered[key] > 0)
        .map((key) => (
          <Badge key={key}>
            {queueLabels[key]} {undelivered[key]}
          </Badge>
        ))}
    </div>
  );
  const queueDetails = (
    <>
      {capacity && hub && <Capacity hub={hub} />}
      {!!requests?.length && (
        <div className="delivery-group">
          <strong>作成予定のスレッド {requests.length} 件</strong>
          <ul>
            {requests.map((r) => (
              <li key={r.seq}>
                {r.title}{" "}
                {r.cardId ? (
                  <Button size="xs" variant="amberSoft" onClick={() => jumpCard(r.cardId!)}>
                    承認カードを開く <Icon glyph={ArrowUpRight} />
                  </Button>
                ) : (
                  <>
                    <Badge tone="subtle">{requestLabels[r.reason]}</Badge> {requestNext[r.reason]}
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
  if (
    !coordinator &&
    !human &&
    !undelivered.total &&
    block?.kind === "working" &&
    block.action === "wait"
  )
    return (
      <details
        className="delivery-banner compact-progress"
        data-attention="auto"
        aria-label="状態と届け待ち"
      >
        <summary>
          {display.read || display.answer === "working" ? display.summary : "作業中"} ·
          操作は不要です
        </summary>
        {reason}
      </details>
    );
  if (!coordinator)
    return (
      <section
        className="delivery-banner"
        data-attention={human ? "human" : "auto"}
        aria-label="状態と届け待ち"
      >
        {heading(human)}
        {reason}
        {queueCounts}
        {queueDetails}
        {urgent ? immediate : <div className="delivery-actions">{blockActions}</div>}
      </section>
    );
  // A card the coordinator waits on is already a line in the conversation and in the jump to
  // open items, so it takes a short mark on the status line instead of a banner with
  // instructions. Anything that needs a command or a recovery keeps the banner.
  const answerOnly =
    urgent &&
    !sshRequest &&
    !recoverCoordinator &&
    !inbox.archived &&
    !noQuestion &&
    display.state !== "read_setup" &&
    display.answer !== "pending" &&
    (block ? block.action === "answer_card" : !!unanswered);
  const answerCard = block?.action === "answer_card" ? block.cardId : unanswered;
  const line = answerOnly || !!jump;
  const details = hasDetails && (
    <details className="delivery-notice" data-attention={human ? "human" : "auto"}>
      <summary>
        <Icon glyph={ChevronDown} />
        {deliveryCount > 0 && <span className="delivery-count">未納品 {deliveryCount} 件</span>}
        {undelivered.total > 0 && (
          <span className="queue-count">届け待ち {undelivered.total} 件</span>
        )}
        {!!requests?.length && <span>作成待ち {requests.length} 件</span>}
        {!deliveryCount && !undelivered.total && !requests?.length && (
          <span>{shortReason(block)}</span>
        )}
      </summary>
      <div className="coordinator-status-details" tabIndex={0}>
        {queueCounts}
        {view.undelivered.length > 0 && (
          <div className="delivery-reason">
            {view.undelivered.map((item) => (
              <p key={item.seq}>{pendingPreview(item)}</p>
            ))}
          </div>
        )}
        {deliveryCount > 0 && (
          <ul className="delivery-list" aria-label="未納品">
            {clone && <li className="delivery-item">{clone}</li>}
            {pending.map((thread) => (
              <DeliveryItem key={thread.thread} thread={thread} />
            ))}
          </ul>
        )}
        {!urgent && reason}
        {queueDetails}
        {!urgent && <div className="delivery-actions">{blockActions}</div>}
      </div>
    </details>
  );
  if (line)
    return (
      <section className="coordinator-status" aria-label="状態と届け待ち">
        {(urgent || sshRequest) && !answerOnly && (
          <div className="delivery-banner" data-attention="human">
            {heading(true)}
            {urgent && reason}
            {immediate}
          </div>
        )}
        <div className="coordinator-line">
          {answerOnly && (
            <span
              className="coordinator-alert"
              aria-live="polite"
              aria-atomic="true"
              title={
                block ? `${block.summary}。${block.resolution}` : (display.summary ?? undefined)
              }
            >
              <Icon glyph={AlertCircle} />
              {display.label}
            </span>
          )}
          {jump ||
            (answerOnly && answerCard && (
              <AnswerButton onClick={() => jumpCard(answerCard, false)} />
            ))}
          {details}
        </div>
      </section>
    );
  return (
    <section className="coordinator-status" aria-label="状態と届け待ち">
      {(urgent || sshRequest) && (
        <div className="delivery-banner" data-attention="human">
          {heading(true)}
          {urgent && reason}
          {immediate}
        </div>
      )}
      {details}
    </section>
  );
}
