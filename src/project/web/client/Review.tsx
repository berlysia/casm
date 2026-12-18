import { describeWebPlan, webPlanGroups } from "./model/delivery.ts";
import { holdSource } from "../../thread-state.ts";
import { seenLines } from "../../taint-basis.ts";
import { ReviewNotice, DeliveryNotice, DeliveryPlanButton } from "./DeliveryPlanButton.tsx";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CheckCircle2,
  FileCode2,
  GitBranch,
  Loader2,
  Trash2,
  XCircle,
} from "lucide-react";
import { Fragment, useRef, useState } from "react";
import type { DeliveryPlan, PlanRow } from "../../types.ts";
import type { ThreadResponse } from "../types.ts";
import { SanitizedDiff } from "./SanitizedContent.tsx";
import { useStatus } from "./Shell.tsx";
import { actionError, api, projectKey, sign, threadBase } from "./data.ts";
import { diffCounts, diffFiles, patchFiles } from "./model/diff.ts";
import { Shots } from "./ShelfSlides.tsx";
import { VERDICTS } from "./model/status.ts";
import { verifySummary } from "./model/verify.ts";
import { SectionButton } from "./ThreadOperation.tsx";
import { useDeliveryPlan, useThreadClose } from "./thread-actions.ts";
import { PlanProblemNote } from "./PlanProblem.tsx";
import { Button, CopyIconButton, PendingContent } from "./ui/index.tsx";
import { useThreadOperation, useWorkspace } from "./workspace-context.ts";

export function Verify({ data }: { data: ThreadResponse }) {
  const summary = verifySummary(data);
  if (!summary) return null;
  return (
    <div className={`verify verify-${summary.tone} small`}>
      <div className="flex items-center gap-1.5 font-medium">
        {summary.tone === "ok" ? (
          <CheckCircle2 className="size-3.5 shrink-0 text-[var(--green-fg)]" aria-hidden="true" />
        ) : summary.tone === "failed" ? (
          <XCircle className="size-3.5 shrink-0 text-[var(--red-fg)]" aria-hidden="true" />
        ) : (
          <Loader2
            className="size-3.5 shrink-0 animate-spin text-[var(--amber-fg)]"
            aria-hidden="true"
          />
        )}
        <span>{summary.text}</span>
      </div>
      {summary.tail && (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-xs font-semibold text-[var(--fg-secondary)]">
            出力の末尾
          </summary>
          <pre className="mt-1">{summary.tail}</pre>
        </details>
      )}
    </div>
  );
}

function PathText({ path }: { path: string }) {
  const parts = path.split("/");
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {part}
          {i < parts.length - 1 && (
            <>
              /<wbr />
            </>
          )}
        </Fragment>
      ))}
    </>
  );
}

function lineDigits(lines: string[]) {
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

function Patch({
  diff,
  data,
}: {
  data: ThreadResponse;
  diff: NonNullable<ThreadResponse["diff"]>;
}) {
  const [detailsAtTop, setDetailsAtTop] = useState(false);
  const refs = useRef(new Map<string, HTMLDetailsElement>());
  const files = diffFiles(diff.files);
  const patches = diff.patch ? patchFiles(diff.patch) : [];
  const longPatch = patches.reduce((n, file) => n + file.lines.length, 0) > LONG_PATCH_LINES;
  function go(path: string) {
    const target =
      refs.current.get(path) ??
      [...refs.current].find(([p]) => path.endsWith(p.split("/").pop() ?? ""))?.[1];
    if (target) {
      target.open = true;
      target.scrollIntoView({ block: "start" });
    }
  }
  return (
    <>
      <div className="panel diff-summary">
        <div className="diff-branch">
          <GitBranch className="size-3.5 text-[var(--muted)] shrink-0" aria-hidden="true" />
          <span className="muted small">作業ブランチ</span>
          <code>{diff.branch}</code>
        </div>
        <div className="muted small font-medium">
          コミット済みの変更ファイル（{files.length} 件）
        </div>
        {!!diff.uncommitted && (
          <p className="notice notice-warn small">
            未コミットの変更が {diff.uncommitted}{" "}
            件あります。以下の差分と取り込み対象には含まれません。
          </p>
        )}
        {files.length > 0 ? (
          <ul className="diff-file-list">
            {files.map((f) => (
              <li key={f.path}>
                <button
                  type="button"
                  className="link-btn diff-path"
                  title={f.path}
                  onClick={() => go(f.path)}
                >
                  <FileCode2
                    className="size-3.5 inline mr-1 align-text-bottom text-[var(--muted)]"
                    aria-hidden="true"
                  />
                  <PathText path={f.path} />
                </button>
                <span className="diff-stat">{f.stat}</span>
              </li>
            ))}
          </ul>
        ) : (
          <pre>{diff.files}</pre>
        )}
      </div>
      {/** On a long patch the merge controls also sit above it, so they are reachable without
       * scrolling past the whole diff; a short one keeps a single set below. */}
      {longPatch && (
        <MergeBox data={data} showDetails={detailsAtTop} onPreview={() => setDetailsAtTop(true)} />
      )}
      {diff.truncated && (
        <p className="notice notice-warn small">差分が大きいため途中まで表示しています</p>
      )}
      {patches.map((file, i) => {
        const { add, del } = diffCounts(file.lines);
        return (
          <details
            key={file.path || i}
            className="diff-file-block"
            open={patches.length <= 8}
            ref={(node) => {
              if (!file.path) return;
              if (node) refs.current.set(file.path, node);
              else refs.current.delete(file.path);
            }}
          >
            <summary>
              <code className="diff-file-name diff-path flex-1">
                {file.path ? <PathText path={file.path} /> : "(差分)"}
              </code>
              <span className="diff-count diff-count-add">+{add}</span>
              <span className="diff-count diff-count-del">−{del}</span>
            </summary>
            <SanitizedDiff
              className={`d2h-host digits-${lineDigits(file.lines)}`}
              text={file.lines.join("\n")}
            />
          </details>
        );
      })}
      <MergeBox
        data={data}
        showDetails={!longPatch || !detailsAtTop}
        onPreview={() => setDetailsAtTop(false)}
      />
    </>
  );
}

const LONG_PATCH_LINES = 80;

function DeliveryHold({ data }: { data: ThreadResponse }) {
  const { archived, project, signing, setSigning, passkey, runThreadAction, threadSwitching } =
    useWorkspace();
  const { thread, deliveryHold: held, state } = data.view;
  const { action } = useThreadOperation(thread);
  const cache = useQueryClient();
  const say = useStatus();
  if (state === "done") return null;
  // A hub waiting for PR checks can still relinquish automatic approval.
  const disabled = archived || signing || threadSwitching || !!action;
  return (
    <form
      key={thread}
      className="panel space-y-2 small"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || passkey.current) return;
        const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
        await runThreadAction(thread, "hold", async () => {
          const url = threadBase(project, thread) + "/hold";
          const controller = new AbortController();
          // Setting and lifting a hold both need the passkey; the challenge binds the reason.
          const request = held ? { seq: held.seq } : { hold: true, reason: reason || undefined };
          try {
            passkey.current = controller;
            setSigning(true);
            const credential = await sign(url + "-challenge", request, controller.signal);
            controller.signal.throwIfAborted();
            await api(url, { hold: !held, credential });
            say(held ? "納品前確認を解除しました" : "納品前確認を指定しました", "ok");
          } catch (error) {
            say(actionError("納品前確認を変更できませんでした　", error), "error");
          } finally {
            passkey.current = null;
            setSigning(false);
            await cache.invalidateQueries({ queryKey: projectKey(project) });
          }
        });
      }}
    >
      {held ? (
        <>
          <strong>納品前確認を指定中（{holdSource(held)}）</strong>
          {held.reason && <p className="[overflow-wrap:anywhere]">{held.reason}</p>}
          {data.view.unchanged ? (
            <p>
              納品案はありません。結果報告を確認し、納品前確認を解除してください。
              {data.view.unchanged.automatic
                ? "ほかの条件がそろうと自動で閉じます。"
                : "解除後、調整役が報告と終了条件を確認して閉じます。"}
            </p>
          ) : (
            <p>納品前確認を解除せずに承認できます。自動納品が有効な場合、解除してほかの条件がそろうと自動納品が再開します。</p>
          )}
        </>
      ) : (
        // space-y spaces with margin-block-end, which an inline label drops; the focus ring needs it.
        <label className="block">
          納品前に本人が確認する理由（任意）
          <input className="mt-1" name="reason" maxLength={500} disabled={disabled} />
        </label>
      )}
      <Button
        type="submit"
        variant="secondary"
        size="sm"
        disabled={disabled}
        pending={action === "hold" ? "変更中…" : undefined}
      >
        {held ? "passkey で納品前確認を解除" : "passkey でこの案件だけ納品前に確認する"}
      </Button>
    </form>
  );
}

// Only the person lifts the read-outside marks, with a passkey bound to the newest mark shown.
function TaintClear({ data }: { data: ThreadResponse }) {
  const { archived, project, signing, setSigning, passkey, runThreadAction, threadSwitching } =
    useWorkspace();
  const view = data.view;
  const { action } = useThreadOperation(view.thread);
  const cache = useQueryClient();
  const say = useStatus();
  const marked = view.tainted || view.directTainted || view.inheritedTainted;
  // A mark that is not the thread's own read came with its input.
  const inherited = view.inheritedTainted === true || !view.directTainted;
  if (view.state === "done" || !marked || typeof view.taintMark !== "number") return null;
  const disabled = archived || signing || threadSwitching || !!action;
  const through = view.taintMark;
  return (
    <form
      key={view.thread + ":" + through}
      className="panel space-y-2 small"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || passkey.current) return;
        const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
        await runThreadAction(view.thread, "untaint", async () => {
          const url = threadBase(project, view.thread) + "/taint-clear";
          const controller = new AbortController();
          try {
            passkey.current = controller;
            setSigning(true);
            const credential = await sign(
              url + "-challenge",
              { through, reason },
              controller.signal,
            );
            controller.signal.throwIfAborted();
            await api(url, { credential });
            say("外部参照の印を取り消しました", "ok");
          } catch (error) {
            say(actionError("外部参照の印を取り消せませんでした　", error), "error");
          } finally {
            passkey.current = null;
            setSigning(false);
            await cache.invalidateQueries({ queryKey: projectKey(project) });
          }
        });
      }}
    >
      <strong>外部参照の印</strong>
      {/* What each mark stops, as derive.ts automaticBlock, verify.ts needsVerifyApproval and
          preview.ts decide it. */}
      <ul className="list-disc ps-5 [overflow-wrap:anywhere]">
        {view.directTainted && (
          <li>
            直接参照:
            このスレッドが外部を参照しました。自動納品と自動検査を止め、作業途中の撮影もできません。
          </li>
        )}
        {inherited && (
          <li>
            引き継ぎ:
            外部資料に由来する内容を受け取りました。作業途中の撮影はできません。自動取り込みの設定承認がない間は、自動検査も止めます。
          </li>
        )}
      </ul>
      {view.directTainted && inherited && (
        <p>取り消すと、直接参照と引き継ぎの両方の印が外れます。</p>
      )}
      {view.directTainted && (
        <ul className="list-disc ps-5 [overflow-wrap:anywhere]">
          {seenLines(view.directTaints ?? []).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <p>
        外部の内容が成果に入り込んでいないことを確かめたら、印を取り消せます。記録は消えず、この後にまた外部を参照するか、印の付いた入力を受け取ると印が付き直します。
      </p>
      <label className="block">
        取り消す理由（必須）
        <input className="mt-1" name="reason" required maxLength={500} disabled={disabled} />
      </label>
      <Button
        type="submit"
        variant="secondary"
        size="sm"
        disabled={disabled}
        pending={action === "untaint" ? "取り消し中…" : undefined}
      >
        passkey で外部参照の印を取り消す
      </Button>
    </form>
  );
}

function TargetRef({ data, disabled }: { data: ThreadResponse; disabled: boolean }) {
  const { project, runThreadAction } = useWorkspace();
  const { action } = useThreadOperation(data.view.thread);
  const cache = useQueryClient();
  const say = useStatus();
  return (
    <form
      key={data.view.targetRef}
      className="mt-2 flex flex-wrap items-end gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled) return;
        const targetRef = new FormData(event.currentTarget).get("targetRef");
        await runThreadAction(data.view.thread, "target", async () => {
          try {
            await api(threadBase(project, data.view.thread) + "/target", { targetRef });
            say("中間統合先を更新しました", "ok");
            await cache.invalidateQueries({ queryKey: projectKey(project) });
          } catch (error) {
            say(actionError("中間統合先を変更できませんでした　", error), "error");
          }
        });
      }}
    >
      <label className="flex-1 min-w-44 text-xs font-medium text-[var(--fg-secondary)]">
        中間統合先
        <input
          name="targetRef"
          required
          className="mt-1 font-mono text-xs"
          defaultValue={data.view.targetRef ?? ""}
          disabled={disabled}
        />
      </label>
      <Button
        type="submit"
        variant="secondary"
        size="sm"
        disabled={disabled}
        pending={action === "target" ? "変更中…" : undefined}
      >
        中間統合先を変更
      </Button>
    </form>
  );
}

function MergeBox({
  data,
  showDetails = true,
  onPreview,
  onlyWithPlan = false,
}: {
  data: ThreadResponse;
  showDetails?: boolean;
  onPreview?: () => void;
  onlyWithPlan?: boolean;
}) {
  const { threadSwitching, inbox } = useWorkspace();
  const automation = inbox.threads.find((v) => v.thread === data.view.thread)?.delivery?.automation;
  const { disabled, close, checkingPlan, delivery, action } = useThreadClose(
    data.view.thread,
    threadSwitching,
  );
  const { plan, preview, clearPlan, pending, refreshPending, verifying, problem } = useDeliveryPlan(
    data.view,
    data.verify?.state,
  );
  if (data.view.unchanged) return null;
  if (onlyWithPlan && !plan && !checkingPlan && !delivery && action !== "delivery") return null;
  if (
    !delivery &&
    !checkingPlan &&
    ((!data.view.branch && !data.diff) || ["working", "waiting", "done"].includes(data.view.state))
  )
    return null;
  return (
    <div className="merge-box">
      <Verify data={data} />
      <TargetRef data={data} disabled={disabled} />
      {data.view.delivery?.review ? (
        <ReviewNotice review={data.view.delivery.review} />
      ) : (
        !delivery && (
          <p className="small">
            調整役による最新コミットの確認記録はありません。先に進める場合は、差分と検査結果を確認してください。
          </p>
        )
      )}
      <DeliveryNotice automation={automation} />
      <DeliveryPlanButton
        plan={plan}
        size="md"
        className="btn-merge"
        disabled={disabled || verifying}
        pending={pending}
        onClick={() => {
          if (plan) return close(VERDICTS[0], plan, clearPlan);
          onPreview?.();
          return preview("preview");
        }}
      />
      <PlanProblemNote problem={problem} />
      {plan && showDetails && (
        <>
          <PlanView plan={plan} />
          <Button
            variant="secondary"
            size="sm"
            className="delivery-plan-action self-start"
            disabled={disabled || verifying}
            pending={refreshPending}
            onClick={() => preview("refresh-plan")}
          >
            納品案を更新
          </Button>
        </>
      )}
    </div>
  );
}

/** Home directory as ~, then only the last two segments when still long. */
export function shortPath(path: string): string {
  const home = path.replace(/^(?:\/home|\/Users)\/[^/]+(?=\/|$)/, "~");
  if (home.length <= 36) return home;
  const parts = home.split("/");
  return parts.length > 3 ? "…/" + parts.slice(-2).join("/") : home;
}

function PlanValue({ row }: { row: PlanRow }) {
  const full = row.value + (row.hash ? " @ " + row.hash : "");
  const shown =
    row.kind === "id"
      ? row.value.slice(0, 12) + "…"
      : row.kind === "path"
        ? shortPath(row.value)
        : row.value;
  const copyable = row.kind === "id" || row.kind === "path" || row.hash;
  return (
    <dd>
      <span className="plan-value">
        <code title={full}>{shown}</code>
        {row.hash && (
          <code className="plan-hash" title={row.hash}>
            @ {row.hash.slice(0, 8)}
          </code>
        )}
        {copyable && (
          <CopyIconButton
            text={row.hash && row.kind !== "path" ? row.hash : row.value}
            label={row.label}
          />
        )}
      </span>
      {row.note && <span className="plan-note">{row.note}</span>}
    </dd>
  );
}

function PlanView({ plan }: { plan: DeliveryPlan }) {
  return (
    <section className="plan" aria-label="納品案">
      {webPlanGroups(plan).map((group) => (
        <div className="plan-group" key={group.title}>
          <h4 className="plan-group-title">{group.title}</h4>
          <dl className="plan-rows">
            {group.rows.map((row) => (
              <div className="plan-row" key={row.label}>
                <dt>{row.short ?? row.label}</dt>
                <PlanValue row={row} />
              </div>
            ))}
          </dl>
        </div>
      ))}
      <details className="plan-raw">
        <summary>全文をテキストで見る</summary>
        <pre>{describeWebPlan(plan)}</pre>
      </details>
    </section>
  );
}

export function DiffSection({ data }: { data: ThreadResponse }) {
  return (
    <>
      <DeliveryHold data={data} />
      <TaintClear data={data} />
      <Shots data={data} imagesOnly />
      {data.diff ? (
        <Patch diff={data.diff} data={data} />
      ) : (
        <div className="empty-state">
          <p className="guide-title">変更差分なし</p>
        </div>
      )}
      {!data.diff && <MergeBox data={data} onlyWithPlan />}
      {data.view.state !== "done" && (
        <div className="cta">
          <span className="text-xs text-[var(--fg-secondary)]">
            取り込まずに閉じる場合は終了結果を選択できます
          </span>
          <SectionButton variant="secondary" size="sm" section="close">
            スレッドを閉じる
          </SectionButton>
        </div>
      )}
    </>
  );
}

export function CloseSection({ data }: { data: ThreadResponse }) {
  const { threadSwitching } = useWorkspace();
  const { disabled, close, action } = useThreadClose(data.view.thread, threadSwitching);
  return (
    <>
      <DeliveryHold data={data} />
      <TaintClear data={data} />
      <MergeBox data={data} />
      <div className="panel space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="panel-title m-0">
            {data.diff ? "取り込まずに閉じる" : "スレッドを閉じる"}
          </h3>
          {data.diff && (
            <SectionButton variant="secondary" size="xs" section="diff">
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              <span>変更差分をもう一度見る</span>
            </SectionButton>
          )}
        </div>
        <div>
          <Button
            variant="dangerSoft"
            size="sm"
            disabled={disabled}
            pending={action === "close:discarded" ? "処理中…" : undefined}
            onClick={() => close(VERDICTS.find((v) => v.id === "discarded")!)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            <span>破棄（discarded）</span>
          </Button>
          {data.view.branch && <p className="text-sm">作業ブランチと作業場所は残ります。</p>}
        </div>
        <details className="rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-2.5">
          <summary className="cursor-pointer text-xs font-semibold text-[var(--fg-secondary)]">
            その他の結果で閉じる
          </summary>
          <div className="verdict-grid">
            {VERDICTS.filter(
              (v) => v.id !== "discarded" && !(v.id === "adopted" && data.view.branch),
            ).map((v) => (
              <button
                type="button"
                key={v.id}
                className={v.id === "adopted" ? "verdict-btn is-primary" : "verdict-btn"}
                disabled={disabled}
                aria-busy={action === `close:${v.id}` || undefined}
                onClick={() => close(v)}
              >
                <span className="verdict-label">
                  {action === `close:${v.id}` ? (
                    <PendingContent>処理中…</PendingContent>
                  ) : (
                    `${v.label}（${v.id}）`
                  )}
                </span>
                <span className="verdict-desc">{v.desc}</span>
              </button>
            ))}
          </div>
        </details>
      </div>
    </>
  );
}
