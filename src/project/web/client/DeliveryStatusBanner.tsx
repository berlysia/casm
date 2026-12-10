import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowUpRight, Clock3, Inbox, Layers, Zap } from "lucide-react";
import { flushSync } from "react-dom";
import { useState } from "react";
import type { ThreadView } from "../../types.ts";
import type { DiagnosticBlock } from "../types.ts";
import { RestoreProject } from "./ProjectManagement.tsx";
import { SectionButton } from "./ThreadOperation.tsx";
import { useStatus } from "./Shell.tsx";
import { actionError, api, inboxQuery, projectKey, sign } from "./data.ts";
import { needsAction, queueLabels, type DeliveryDiagnostic } from "./model/diagnostics.ts";
import { projectBase } from "./model/routes.ts";
import { AsyncButton, Badge, Button, CopyCommandButton, Icon, StateBadge } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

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
  const { openThread, jumpCard, setTab } = useWorkspace();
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
      return (
        <Button size="xs" onClick={() => jumpCard(block.cardId, view.thread !== "coord")}>
          質問に回答する <Icon glyph={ArrowUpRight} />
        </Button>
      );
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
          {dep.title || dep.thread} <StateBadge state={dep.state} />
          <Icon glyph={ArrowUpRight} />
        </AsyncButton>
      ));
    case "close_or_redo":
      return (
        <>
          <SectionButton size="xs" section="close">
            「閉じる」を開く
          </SectionButton>
          <Button
            size="xs"
            onClick={() => {
              flushSync(() => setTab("coord"));
              document.querySelector<HTMLTextAreaElement>(".pane-main textarea")?.focus();
            }}
          >
            調整役にやり直しを頼む
          </Button>
        </>
      );
    default:
      return null;
  }
}

const requestLabels = {
  ssh_locked: "SSH 鍵の解錠待ち",
  approval_card: "承認待ち",
  concurrency_full: "同時実行枠待ち",
  hub_stopped: "Hub 起動待ち",
  pending_sweep: "次の巡回待ち",
};

export function DeliveryStatusBanner({
  view,
  diagnostic,
  controls,
}: {
  view: ThreadView;
  diagnostic: DeliveryDiagnostic;
  controls: Controls;
}) {
  const { inbox, diagnostics, project, jumpCard } = useWorkspace();
  const { block, undelivered } = diagnostic;
  const requests = view.thread === "coord" ? diagnostics?.coordinator.pendingRequests : undefined;
  const activeStep =
    block?.kind === "working" ? view.progress?.find((step) => step.status === "doing") : null;
  const capacity =
    block?.kind === "concurrency_full" || requests?.some((r) => r.reason === "concurrency_full");
  const hub = diagnostics?.hub;
  const sshRequest =
    block?.action !== "unlock_ssh" && hub?.ssh?.locked
      ? requests?.find((request) => request.reason === "ssh_locked")
      : undefined;
  if (!block && !undelivered.total && !requests?.length && !inbox.archived) return null;
  const human =
    needsAction(block, diagnostics) ||
    !!inbox.archived ||
    !!sshRequest ||
    requests?.some((r) => r.reason === "approval_card");
  return (
    <section
      className="delivery-banner"
      data-attention={human ? "human" : "auto"}
      aria-label="状態と届け待ち"
    >
      <div className="delivery-heading" aria-live="polite" aria-atomic="true">
        <Icon glyph={human ? AlertCircle : Clock3} />
        <strong>{human ? "あなたの操作が必要" : "待てば自動で進みます"}</strong>
        {undelivered.total > 0 && (
          <span className="queue-total">
            <Icon glyph={Inbox} />
            届け待ち {undelivered.total} 件
          </span>
        )}
      </div>
      {block && (
        <div className="delivery-reason">
          <p>
            {block.summary}
            {activeStep && ` · ${activeStep.text}`}
          </p>
          <p>{block.resolution}</p>
          {"error" in block && block.error && <p>{block.error}</p>}
          {block.kind === "paused" && view.reason && <p>{view.reason}</p>}
        </div>
      )}
      {sshRequest && (
        <div className="delivery-reason">
          <p>{sshRequest.summary}</p>
          <p>{sshRequest.resolution}</p>
        </div>
      )}
      {undelivered.total > 0 && (
        <div className="delivery-chips" aria-label="届け待ちの内訳">
          {(Object.keys(queueLabels) as (keyof typeof queueLabels)[])
            .filter((key) => undelivered[key] > 0)
            .map((key) => (
              <Badge key={key}>
                {queueLabels[key]} {undelivered[key]}
              </Badge>
            ))}
        </div>
      )}
      {capacity && hub && (
        <div className="delivery-group">
          <strong>
            <Icon glyph={Layers} />
            使用中の実行枠 {hub.activeCount} / {hub.maxConcurrent ?? "—"}
          </strong>
          <ul>
            {hub.activeWorkers.map((w) => (
              <li key={w.casmId}>
                {w.title}{" "}
                <small>
                  {w.project} · {w.agent}
                </small>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!!requests?.length && (
        <div className="delivery-group">
          <strong>起票予定のスレッド {requests.length} 件</strong>
          <ul>
            {requests.map((r) => (
              <li key={r.seq}>
                {r.title}{" "}
                {r.cardId ? (
                  <Button size="xs" variant="amberSoft" onClick={() => jumpCard(r.cardId!)}>
                    承認カードを開く <Icon glyph={ArrowUpRight} />
                  </Button>
                ) : (
                  <Badge tone="subtle">{requestLabels[r.reason]}</Badge>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="delivery-actions">
        {block && (
          <BlockActions block={block} view={view} count={undelivered.total} controls={controls} />
        )}
        {sshRequest && (
          <CopyCommandButton command={sshRequest.command} label="SSH 解錠コマンドをコピー" />
        )}
        {view.thread === "coord" &&
          view.state === "failed" &&
          view.casmId &&
          !inbox.archived &&
          block?.action !== "renew_coord" && <Recover action="renew" failedSession={view.casmId} />}
        {inbox.archived && <RestoreProject project={project} version={inbox.archived} />}
      </div>
    </section>
  );
}
