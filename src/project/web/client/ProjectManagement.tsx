import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Ellipsis, FolderPlus, RefreshCw, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useStatus } from "./Shell.tsx";
import { api, errorText, projectKey, projectsQuery, sign } from "./data.ts";
import { COORDINATOR_AGENTS, modelsQuery } from "./Models.tsx";
import { projectBase, projectHash } from "./model/routes.ts";
import { Badge, Button, Popover, buttonVariants, cn } from "./ui/index.tsx";

export type ManagedProject = {
  name: string;
  projectId: string;
  revision: number;
  archivedAt: string | null;
};
type Proposal = {
  id: string;
  name: string;
  repo: string;
  coordinator: string;
  agents: string[];
  why: string;
};
type Management = {
  active: ManagedProject[];
  archived: ManagedProject[];
  proposals: Proposal[];
  repos: string[];
  reposConfigured: boolean;
};
type Action = (
  path: string,
  payload: Record<string, unknown>,
  options?: { key?: string; project?: string; onError?: (message: string) => void },
) => Promise<boolean>;

export const managementQuery = queryOptions({
  queryKey: ["project-management"],
  queryFn: ({ signal }) => api<Management>("/api/projects/manage", undefined, signal),
});

async function signedAction(path: string, payload: Record<string, unknown>) {
  const credential = await sign(path + "-challenge", payload);
  await api(path, { credential });
}

export function useProjectManagement() {
  const query = useQuery(managementQuery);
  const cache = useQueryClient();
  const say = useStatus();
  const pending = useRef(false);
  const [pendingKey, setPendingKey] = useState<string>();
  const act: Action = async (path, payload, { key = path, project, onError } = {}) => {
    if (pending.current) return false;
    pending.current = true;
    setPendingKey(key);
    try {
      await signedAction(path, payload);
      await Promise.all([
        cache.invalidateQueries({ queryKey: managementQuery.queryKey }),
        cache.invalidateQueries({ queryKey: projectsQuery.queryKey }),
        project && cache.invalidateQueries({ queryKey: projectKey(project) }),
      ]);
      say("プロジェクトを更新しました", "ok");
      return true;
    } catch (error) {
      const message = errorText(error);
      if (onError) onError(message);
      else say(message, "error");
      return false;
    } finally {
      pending.current = false;
      setPendingKey(undefined);
    }
  };
  return { query, pendingKey, act };
}

function ProjectDialog({
  dialogRef,
  title,
  description,
  busy,
  onClose,
  children,
}: {
  dialogRef: Ref<HTMLDialogElement>;
  title: string;
  description?: ReactNode;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <dialog
      ref={dialogRef}
      className="project-dialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      data-pending={busy}
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      <h2 className="m-0 mb-3 text-base font-bold" id={titleId}>
        {title}
      </h2>
      {description && (
        <p className="my-0 mb-3 text-sm [overflow-wrap:anywhere]" id={descriptionId}>
          {description}
        </p>
      )}
      {children}
    </dialog>
  );
}

function DialogActions({ busy, children }: { busy: boolean; children?: ReactNode }) {
  return (
    <div className="mt-3 flex flex-wrap justify-end gap-2">
      <Button
        autoFocus
        size="sm"
        disabled={busy}
        onClick={(event) => event.currentTarget.closest("dialog")?.close()}
      >
        キャンセル
      </Button>
      {children}
    </div>
  );
}

const operations = {
  archive: { label: "アーカイブ", busy: "アーカイブ中…", icon: Archive },
  unarchive: { label: "復元", busy: "復元中…", icon: ArchiveRestore },
  delete: { label: "削除", busy: "削除中…", icon: Trash2 },
};
type Operation = keyof typeof operations;

export function ProjectActions({
  project,
  act,
  pendingKey,
}: {
  project: ManagedProject;
  act: Action;
  pendingKey: string | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState<{ operation: Operation; revision: number }>();
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string>();
  const operation = selection?.operation;
  const path = projectBase(project.name) + "/" + operation;
  const deleting = operation === "delete";
  const busy = pendingKey === path;
  const menuLabel = `${project.name} のオプション`;

  useLayoutEffect(() => {
    if (selection) dialog.current?.showModal();
  }, [selection]);

  return (
    <>
      <Popover
        label={menuLabel}
        triggerLabel={menuLabel}
        triggerClassName={buttonVariants({
          variant: "ghost",
          size: "icon",
          className: "project-options-trigger",
        })}
        className="project-options"
        trigger={<Ellipsis className="size-5" aria-hidden="true" />}
      >
        {(project.archivedAt ? (["unarchive", "delete"] as const) : (["archive"] as const)).map(
          (op) => {
            const { label, icon: Icon } = operations[op];
            return (
              <Button
                key={op}
                variant="ghost"
                size="sm"
                className={cn("w-full justify-start!", op === "delete" && "text-[var(--red-fg)]")}
                disabled={pendingKey !== undefined}
                onClick={(event) => {
                  event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
                  setError(undefined);
                  setConfirmation("");
                  setSelection({ operation: op, revision: project.revision });
                }}
              >
                <Icon className="size-4" aria-hidden="true" />
                {label}
              </Button>
            );
          },
        )}
      </Popover>
      {selection && operation && (
        <ProjectDialog
          dialogRef={dialog}
          title={`プロジェクトを${operations[operation].label}`}
          description={
            <>
              <strong>{project.name}</strong> を{operations[operation].label}します。
              {deleting && "削除を取り消すことはできません。"}
            </>
          }
          busy={busy}
          onClose={() => setSelection(undefined)}
        >
          <form
            className="space-y-3"
            onSubmit={async (event) => {
              event.preventDefault();
              if (deleting && confirmation !== project.name) return;
              setError(undefined);
              if (
                await act(
                  path,
                  {
                    projectId: project.projectId,
                    revision: selection.revision,
                    ...(deleting && { confirmName: confirmation }),
                  },
                  { project: project.name, onError: setError },
                )
              )
                dialog.current?.close();
            }}
          >
            {deleting && (
              <label className="block text-xs font-medium text-[var(--fg-secondary)]">
                削除するプロジェクト名
                <input
                  className="mt-1"
                  autoComplete="off"
                  spellCheck={false}
                  data-dirty={confirmation.length > 0}
                  disabled={busy}
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                />
              </label>
            )}
            {error && (
              <p className="notice notice-error small" role="alert">
                {error}
              </p>
            )}
            <DialogActions busy={busy}>
              <Button
                type="submit"
                variant={deleting ? "danger" : "primary"}
                size="sm"
                disabled={pendingKey !== undefined || (deleting && confirmation !== project.name)}
                pending={busy ? operations[operation].busy : undefined}
              >
                {operations[operation].label}（passkey）
              </Button>
            </DialogActions>
          </form>
        </ProjectDialog>
      )}
    </>
  );
}

export function CreateProject({
  repos,
  reposConfigured,
  act,
  pendingKey,
}: {
  repos: string[];
  reposConfigured: boolean;
  act: Action;
  pendingKey: string | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string>();
  const busy = pendingKey === "/api/projects/create";
  const [coordinator, setCoordinator] = useState("claude");
  const [advanced, setAdvanced] = useState(false);
  const models = useQuery({ ...modelsQuery, enabled: advanced });
  const options = models.data?.agents.find((agent) => agent.agent === coordinator);
  const modelList = useId();
  const repoField = useId();
  // The list stays as fetched while the dialog is open (no refetch on focus), so repositories
  // placed under repoRoots later appear only when asked for here.
  const cache = useQueryClient();
  const management = useQuery(managementQuery);
  const reloading = management.isFetching;
  const reload = () => cache.invalidateQueries({ queryKey: managementQuery.queryKey });
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        aria-haspopup="dialog"
        disabled={pendingKey !== undefined}
        onClick={() => {
          setError(undefined);
          dialog.current?.showModal();
          dialog.current?.querySelector("input")?.focus();
        }}
      >
        <FolderPlus className="size-4" aria-hidden="true" />
        新しいプロジェクト
      </Button>
      <ProjectDialog
        dialogRef={dialog}
        title="新しいプロジェクト"
        busy={busy}
        onClose={() => setError(undefined)}
      >
        {repos.length === 0 && (
          <div className="guide-box small grid gap-2">
            <strong>
              {reposConfigured
                ? "設定した場所に利用できるリポジトリがありません"
                : "web.json にリポジトリが設定されていません"}
            </strong>
            {reposConfigured && (
              <p className="m-0">
                パスと読み取り権限を確認してください。Git リポジトリ以外、シンボリックリンク、casm
                の状態ディレクトリと重なる場所は除外されます。
              </p>
            )}
            <p className="m-0">
              web.json の repoRoots にリポジトリの親ディレクトリを指定し、casm web
              を再起動してください。
            </p>
            <code className="block text-xs! [overflow-wrap:anywhere]">
              {'"repoRoots": ["~/workspace"]'}
            </code>
            <p className="m-0">
              この例では ~/workspace 直下が対象です。個別に指定するには repos を使います。
            </p>
          </div>
        )}
        <form
          className="mt-3 space-y-2.5"
          onSubmit={async (e) => {
            e.preventDefault();
            setError(undefined);
            const form = e.currentTarget;
            const values = new FormData(form);
            if (!repos.length) return;
            const name = String(values.get("name")).trim();
            const coordinatorModel = String(values.get("coordinatorModel") ?? "").trim();
            const coordinatorEffort = values.get("coordinatorEffort");
            const agents = values.getAll("agents");
            if (!agents.length) {
              setError("エージェントを選んでください");
              return;
            }
            if (
              await act(
                "/api/projects/create",
                {
                  name,
                  ...(coordinatorModel && { coordinatorModel }),
                  ...(coordinatorEffort && { coordinatorEffort }),
                  repo: values.get("repo"),
                  coordinator: values.get("coordinator"),
                  agents,
                },
                { project: name, onError: setError },
              )
            ) {
              dialog.current?.close();
              location.hash = projectHash(name);
            }
          }}
        >
          <fieldset disabled={busy} className="m-0 min-w-0 space-y-2.5 border-0 p-0">
            <label className="block text-xs font-medium text-[var(--fg-secondary)]">
              プロジェクト名
              <input
                className="mt-1"
                name="name"
                autoComplete="off"
                placeholder="例　my-app"
                required
                maxLength={40}
                pattern="[a-z0-9][a-z0-9\-]{0,39}"
              />
              <span className="block mt-1 muted">
                英小文字・数字・ハイフンで40文字以内（先頭は英数字）
              </span>
            </label>
            <div className="text-xs font-medium text-[var(--fg-secondary)]">
              <label htmlFor={repoField}>リポジトリ</label>
              <div className="mt-1 flex items-center gap-1.5">
                <select
                  id={repoField}
                  className="min-w-0 flex-1"
                  name="repo"
                  required
                  disabled={!repos.length}
                >
                  {!repos.length && <option value="">候補がありません</option>}
                  {repos.map((repo) => (
                    <option key={repo}>{repo}</option>
                  ))}
                </select>
                <Button
                  variant="secondary"
                  size={reloading ? "xs" : "icon"}
                  className="shrink-0"
                  aria-label={reloading ? "リポジトリの候補を取得中…" : "リポジトリの候補を再取得"}
                  title={reloading ? "リポジトリの候補を取得中…" : "リポジトリの候補を再取得"}
                  pending={reloading ? "取得中…" : undefined}
                  onClick={reload}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              {management.isRefetchError && (
                <p className="notice notice-error small mt-1.5 mb-0" role="alert">
                  リポジトリの候補を取得できませんでした。{errorText(management.error)}
                </p>
              )}
            </div>
            <label className="block text-xs font-medium text-[var(--fg-secondary)]">
              調整役
              <select
                className="mt-1"
                name="coordinator"
                value={coordinator}
                onChange={(e) => setCoordinator(e.target.value)}
              >
                {COORDINATOR_AGENTS.map((agent) => (
                  <option key={agent}>{agent}</option>
                ))}
              </select>
            </label>
            <fieldset className="rounded-lg border border-[var(--border)] bg-[var(--bg-surface)] p-2.5">
              <legend className="px-1 text-xs font-semibold text-[var(--fg-secondary)]">
                利用エージェント
              </legend>
              <div className="flex flex-wrap gap-3">
                {["claude", "codex", "agy", "opencode"].map((agent) => (
                  <label
                    key={agent}
                    className="inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                  >
                    <input
                      defaultChecked
                      type="checkbox"
                      name="agents"
                      value={agent}
                      className="accent-[var(--accent)]"
                    />
                    <span>{agent}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <details onToggle={(event) => setAdvanced(event.currentTarget.open)}>
              <summary className="cursor-pointer py-1 text-sm font-medium">
                調整役の詳細設定（任意）
              </summary>
              <div
                key={coordinator}
                className="mt-2 grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-2 text-xs font-medium"
              >
                <label>
                  モデル
                  <input
                    className="mt-1"
                    name="coordinatorModel"
                    list={modelList}
                    placeholder="既定"
                    autoComplete="off"
                    maxLength={100}
                  />
                  <datalist id={modelList}>
                    {options?.models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.label}
                      </option>
                    ))}
                  </datalist>
                </label>
                <label>
                  effort
                  <select name="coordinatorEffort" className="mt-1">
                    <option value="">既定</option>
                    {(options?.efforts ?? ["low", "medium", "high", "xhigh", "max"]).map(
                      (effort) => (
                        <option key={effort}>{effort}</option>
                      ),
                    )}
                  </select>
                </label>
              </div>
            </details>
          </fieldset>
          {error && (
            <p className="notice notice-error small" role="alert">
              {error}
            </p>
          )}
          <DialogActions busy={busy}>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!repos.length || busy}
              pending={busy ? "作成中…" : undefined}
            >
              作成（passkey）
            </Button>
          </DialogActions>
        </form>
      </ProjectDialog>
    </>
  );
}

export function ProjectProposals({
  proposals,
  act,
  pendingKey,
}: {
  proposals: Proposal[];
  act: Action;
  pendingKey: string | undefined;
}) {
  return (
    <section aria-label="プロジェクト提案" className="space-y-2">
      {proposals.map((p) => {
        const proposalPath = `/api/project-proposals/${encodeURIComponent(p.id)}`;
        return (
          <article
            key={p.id}
            className="rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] p-3 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 min-w-0 text-sm font-bold [overflow-wrap:anywhere]">{p.name}</h3>
              <Badge tone="amber">プロジェクト提案</Badge>
            </div>
            <p className="m-0 text-xs [overflow-wrap:anywhere]">{p.why}</p>
            <p className="m-0 text-xs text-[var(--muted)] font-mono [overflow-wrap:anywhere]">
              {p.repo} · {p.coordinator} · {p.agents.join("、")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                size="xs"
                disabled={pendingKey !== undefined}
                pending={pendingKey === proposalPath + "/approve" ? "承認中…" : undefined}
                onClick={() =>
                  act(
                    "/api/projects/create",
                    { proposalId: p.id },
                    { key: proposalPath + "/approve" },
                  )
                }
              >
                承認して作成（passkey）
              </Button>
              <Button
                variant="secondary"
                size="xs"
                disabled={pendingKey !== undefined}
                pending={pendingKey === proposalPath + "/reject" ? "却下中…" : undefined}
                onClick={() => act(proposalPath + "/reject", {})}
              >
                却下（passkey）
              </Button>
            </div>
          </article>
        );
      })}
    </section>
  );
}

export function RestoreProject({
  project,
  version,
}: {
  project: string;
  version: Pick<ManagedProject, "projectId" | "revision">;
}) {
  const cache = useQueryClient();
  const say = useStatus();
  const [busy, setBusy] = useState(false);
  const restore = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const path = projectBase(project) + "/unarchive";
      await signedAction(path, version);
      await Promise.all([
        cache.invalidateQueries({ queryKey: projectKey(project) }),
        cache.invalidateQueries({ queryKey: projectsQuery.queryKey }),
        cache.invalidateQueries({ queryKey: managementQuery.queryKey }),
      ]);
      say("プロジェクトを復元しました", "ok");
    } catch (error) {
      say(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-pending={busy} className="inline-flex items-center gap-1.5">
      <Button variant="primary" size="xs" pending={busy ? "復元中…" : undefined} onClick={restore}>
        <ArchiveRestore className="size-3.5" aria-hidden="true" />
        <span>復元</span>
      </Button>
    </div>
  );
}
