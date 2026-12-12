import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Ellipsis, FolderPlus, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useStatus } from "./Shell.tsx";
import { api, errorText, projectKey, projectsQuery, sign } from "./data.ts";
import { projectBase } from "./model/routes.ts";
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
  act,
  pendingKey,
}: {
  repos: string[];
  act: Action;
  pendingKey: string | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string>();
  const busy = pendingKey === "/api/projects/create";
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
        {repos.length ? (
          <form
            className="mt-3 space-y-2.5"
            onSubmit={async (e) => {
              e.preventDefault();
              setError(undefined);
              const form = e.currentTarget;
              const values = new FormData(form);
              const agents = values.getAll("agents");
              if (!agents.length) {
                setError("エージェントを選んでください");
                return;
              }
              if (
                await act(
                  "/api/projects/create",
                  {
                    name: String(values.get("name")).trim(),
                    repo: values.get("repo"),
                    coordinator: values.get("coordinator"),
                    agents,
                  },
                  { onError: setError },
                )
              ) {
                form.reset();
                dialog.current?.close();
              }
            }}
          >
            <fieldset disabled={busy} className="m-0 min-w-0 space-y-2.5 border-0 p-0">
              <label className="block text-xs font-medium text-[var(--fg-secondary)]">
                プロジェクト名
                <input className="mt-1" name="name" required pattern="[a-z0-9][a-z0-9-]{0,39}" />
              </label>
              <label className="block text-xs font-medium text-[var(--fg-secondary)]">
                リポジトリ
                <select className="mt-1" name="repo">
                  {repos.map((repo) => (
                    <option key={repo}>{repo}</option>
                  ))}
                </select>
              </label>
              <label className="block text-xs font-medium text-[var(--fg-secondary)]">
                調整役
                <select className="mt-1" name="coordinator">
                  {["claude", "codex", "agy"].map((agent) => (
                    <option key={agent}>{agent}</option>
                  ))}
                </select>
              </label>
              <fieldset className="rounded-lg border border-[var(--border)] bg-[var(--bg-surface)] p-2.5">
                <legend className="px-1 text-xs font-semibold text-[var(--fg-secondary)]">
                  エージェント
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
                pending={pendingKey === "/api/projects/create" ? "作成中…" : undefined}
              >
                作成（passkey）
              </Button>
            </DialogActions>
          </form>
        ) : (
          <>
            <p className="muted small m-0">
              web.json の repos または repoRoots にリポジトリを設定してください。
            </p>
            <DialogActions busy={busy} />
          </>
        )}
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
