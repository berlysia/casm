import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitMerge,
  Image as ImageIcon,
  Loader2,
  Trash2,
  XCircle,
} from "lucide-react";
import { Fragment, useRef, useState } from "react";
import { describePlan, planGroups, type DeliveryPlan, type PlanRow } from "../../types.ts";
import type { ChallengeResponse, ThreadResponse } from "../types.ts";
import { SanitizedDiff } from "./SanitizedContent.tsx";
import { useStatus } from "./Shell.tsx";
import { actionError, api, projectKey, sign, threadBase } from "./data.ts";
import { diffCounts, diffFiles, patchFiles } from "./model/diff.ts";
import { projectBase, threadHash } from "./model/routes.ts";
import { VERDICTS } from "./model/status.ts";
import { verifySummary } from "./model/verify.ts";
import { Button, CopyIconButton } from "./ui/index.tsx";
import { useWorkspace } from "./workspace-context.ts";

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
  const refs = useRef(new Map<string, HTMLDetailsElement>());
  const files = diffFiles(diff.files);
  const patches = patchFiles(diff.patch);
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
          <span className="muted small">ブランチ</span>
          <code>{diff.branch}</code>
        </div>
        <div className="muted small font-medium">変更ファイル（{files.length} 件）</div>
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
      {patches.reduce((n, file) => n + file.lines.length, 0) > LONG_PATCH_LINES && (
        <MergeBox data={data} />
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
      <MergeBox data={data} />
    </>
  );
}

const LONG_PATCH_LINES = 80;

function Shots({ data }: { data: ThreadResponse }) {
  const { project } = useWorkspace();
  if (!data.images.length) return null;
  return (
    <div className="panel shots">
      <div className="flex items-center gap-1.5 muted small font-medium">
        <ImageIcon className="size-3.5" aria-hidden="true" />
        <span>画面（{data.images.length} 枚）</span>
      </div>
      <div className="shot-grid">
        {data.images.map((path) => {
          const parts = path.split("/");
          const src = `${projectBase(project)}/shelf/${parts.map(encodeURIComponent).join("/")}`;
          return (
            <a className="shot" key={path} href={src} target="_blank" rel="noopener noreferrer">
              <img src={src} alt={parts.at(-1)} loading="lazy" />
              <span className="shot-name small inline-flex items-center gap-1">
                <span>{parts.slice(1).join("/")}</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
              </span>
            </a>
          );
        })}
      </div>
    </div>
  );
}

type Verdict = (typeof VERDICTS)[number];
type CloseResult = { planId?: string };
function useClose(data: ThreadResponse) {
  const { archived, project, signing, setSigning, passkey, setSection, threadSwitching } =
    useWorkspace();
  const say = useStatus();
  const cache = useQueryClient();
  const id = data.view.thread;
  const disabled = archived || signing || threadSwitching;
  async function close(verdict: Verdict, plan?: DeliveryPlan) {
    if (disabled || passkey.current) return;
    const controller = new AbortController();
    passkey.current = controller;
    setSigning(true);
    say(plan ? "納品案を passkey で承認します…" : "passkey で確かめています…", "progress");
    try {
      const base = threadBase(project, id);
      const credential = await sign(
        base + "/close-challenge",
        { verdict: verdict.id, ...(plan && { merge: true, planId: plan.id }) },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      const result = await api<CloseResult>(base + "/close", { credential });
      const label = `「${verdict.label}（${verdict.id}）」`;
      if (result.planId) say("納品案を承認しました。hub が処理します", "ok");
      else say(`${id} を${label}で閉じました`, "ok");
      if (location.hash === threadHash(project, id)) setSection("chat");
    } catch (error) {
      say(actionError(plan ? "納品案を承認できなかった: " : "閉じられなかった: ", error), "error");
    } finally {
      passkey.current = null;
      setSigning(false);
      await cache.invalidateQueries({ queryKey: projectKey(project) });
    }
  }
  return { disabled, close };
}

function TargetRef({ data, disabled }: { data: ThreadResponse; disabled: boolean }) {
  const { project } = useWorkspace();
  const cache = useQueryClient();
  const say = useStatus();
  return (
    <form
      key={data.view.targetRef}
      className="mt-2 flex flex-wrap items-end gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        const targetRef = new FormData(event.currentTarget).get("targetRef");
        try {
          await api(threadBase(project, data.view.thread) + "/target", { targetRef });
          say("中間統合先を更新しました", "ok");
          await cache.invalidateQueries({ queryKey: projectKey(project) });
        } catch (error) {
          say(actionError("中間統合先を変更できませんでした　", error), "error");
        }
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
      <Button type="submit" variant="secondary" size="sm" disabled={disabled}>
        中間統合先を変更
      </Button>
    </form>
  );
}

function MergeBox({ data }: { data: ThreadResponse }) {
  const { disabled, close } = useClose(data);
  const { project } = useWorkspace();
  const say = useStatus();
  const cache = useQueryClient();
  const [plan, setPlan] = useState<DeliveryPlan | null>(null);
  if ((!data.view.branch && !data.diff) || ["working", "waiting", "done"].includes(data.view.state))
    return null;
  const ready =
    plan &&
    plan.branch === data.view.branch &&
    (plan.target === data.view.targetRef?.replace(/^refs\/heads\//, "") || !plan.intermediate);
  async function preview() {
    try {
      const result = await api<ChallengeResponse>(
        threadBase(project, data.view.thread) + "/close-challenge",
        { verdict: "adopted", merge: true },
      );
      if (!result.plan) throw new Error("納品案を取得できません");
      setPlan(result.plan);
    } catch (error) {
      say(actionError("納品案を表示できません　", error), "error");
    } finally {
      await cache.invalidateQueries({ queryKey: projectKey(project) });
    }
  }
  return (
    <div className="merge-box">
      <Verify data={data} />
      <TargetRef data={data} disabled={disabled} />
      {ready && <PlanView plan={plan} />}
      <div className="merge-actions">
        {ready && (
          <Button variant="secondary" size="sm" disabled={disabled} onClick={preview}>
            納品案を更新
          </Button>
        )}
        <Button
          variant="merge"
          size="md"
          className="btn-merge"
          disabled={disabled}
          onClick={ready ? () => close(VERDICTS[0], plan) : preview}
        >
          <GitMerge className="size-4 shrink-0" aria-hidden="true" />
          <span>
            {ready
              ? plan.intermediate
                ? plan.target + " に中間統合する"
                : plan.defaultBranch + " に納品して枝を消す"
              : "納品案を確認"}
          </span>
        </Button>
      </div>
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
        <code className={row.kind === "path" ? "plan-path" : undefined} title={full}>
          {shown}
        </code>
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
      {planGroups(plan).map((group) => (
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
        <pre>{describePlan(plan)}</pre>
      </details>
    </section>
  );
}

export function DiffSection({ data }: { data: ThreadResponse }) {
  const { setSection, startThreadTransition } = useWorkspace();
  return (
    <>
      <Shots data={data} />
      {data.diff ? (
        <Patch diff={data.diff} data={data} />
      ) : (
        <div className="empty-state">
          <p className="guide-title">変更差分なし</p>
        </div>
      )}
      {data.view.state !== "done" && (
        <div className="cta">
          <span className="text-xs text-[var(--fg-secondary)]">
            取り込まずに閉じる場合は終了結果を選択できます
          </span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => startThreadTransition(() => setSection("close"))}
          >
            スレッドを閉じる
          </Button>
        </div>
      )}
    </>
  );
}

export function CloseSection({ data }: { data: ThreadResponse }) {
  const { disabled, close } = useClose(data);
  const { setSection, startThreadTransition } = useWorkspace();
  return (
    <>
      <MergeBox data={data} />
      <div className="panel space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="panel-title m-0">
            {data.diff ? "取り込まずに閉じる" : "スレッドを閉じる"}
          </h3>
          {data.diff && (
            <Button
              variant="secondary"
              size="xs"
              onClick={() => startThreadTransition(() => setSection("diff"))}
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              <span>← 変更差分をもう一度見る</span>
            </Button>
          )}
        </div>
        <div>
          <Button
            variant="dangerSoft"
            size="sm"
            disabled={disabled}
            onClick={() => close(VERDICTS.find((v) => v.id === "discarded")!)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            <span>破棄（discarded）</span>
          </Button>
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
                onClick={() => close(v)}
              >
                <span className="verdict-label">
                  {v.label}（{v.id}）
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
