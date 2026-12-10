import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, FolderPlus, Settings2, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useStatus } from "./Shell.tsx";
import { api, errorText, projectKey, projectsQuery, sign } from "./data.ts";
import { projectBase, projectHash } from "./model/routes.ts";
import { Badge, Button, PendingContent } from "./ui/index.tsx";

type ManagedProject = {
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
type Action = (path: string, payload: Record<string, unknown>, key?: string) => Promise<boolean>;

async function signedAction(path: string, payload: Record<string, unknown>) {
  const credential = await sign(path + "-challenge", payload);
  await api(path, { credential });
}

function ProjectActions({
  project,
  act,
  pending,
}: {
  project: ManagedProject;
  act: Action;
  pending: string | undefined;
}) {
  const [confirmation, setConfirmation] = useState("");
  const version = { projectId: project.projectId, revision: project.revision };
  const base = projectBase(project.name);
  const archivePath = base + (project.archivedAt ? "/unarchive" : "/archive");
  return (
    <div className="panel space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <a
            href={projectHash(project.name)}
            className="font-bold text-sm text-[var(--accent-fg)] hover:underline"
          >
            {project.name}
          </a>
          {project.archivedAt && <Badge tone="purple">アーカイブ済み</Badge>}
        </div>
        <Button
          variant="secondary"
          size="xs"
          pending={
            pending === archivePath ? (project.archivedAt ? "復元中…" : "アーカイブ中…") : undefined
          }
          onClick={() => act(archivePath, version)}
        >
          {project.archivedAt ? (
            <>
              <ArchiveRestore className="size-3.5" aria-hidden="true" />
              <span>復元</span>
            </>
          ) : (
            <>
              <Archive className="size-3.5" aria-hidden="true" />
              <span>アーカイブ</span>
            </>
          )}
        </Button>
      </div>
      {project.archivedAt && (
        <details className="rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-2.5">
          <summary className="cursor-pointer text-xs font-semibold text-[var(--red-fg)]">
            削除
          </summary>
          <form
            className="mt-2 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (confirmation === project.name)
                void act(base + "/delete", { ...version, confirmName: confirmation });
            }}
          >
            <label className="block text-xs font-medium text-[var(--fg-secondary)]">
              削除するプロジェクト名
              <input
                className="mt-1"
                data-dirty={confirmation.length > 0}
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
              />
            </label>
            <Button
              type="submit"
              variant="danger"
              size="xs"
              disabled={confirmation !== project.name}
              pending={pending === base + "/delete" ? "削除中…" : undefined}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              <span>削除（passkey）</span>
            </Button>
          </form>
        </details>
      )}
    </div>
  );
}

export function ProjectManagement() {
  const [open, setOpen] = useState(false);
  const [pendingKey, setPendingKey] = useState<string>();
  const pending = useRef(false);
  const query = useQuery({
    queryKey: ["project-management"],
    queryFn: ({ signal }) => api<Management>("/api/projects/manage", undefined, signal),
    enabled: open,
  });
  const cache = useQueryClient();
  const say = useStatus();
  const act: Action = async (path, payload, key = path) => {
    if (pending.current) return false;
    pending.current = true;
    setPendingKey(key);
    try {
      await signedAction(path, payload);
      await Promise.all([
        query.refetch(),
        cache.invalidateQueries({ queryKey: projectsQuery.queryKey }),
      ]);
      say("プロジェクトを更新しました", "ok");
      return true;
    } catch (error) {
      say(errorText(error), "error");
      return false;
    } finally {
      pending.current = false;
      setPendingKey(undefined);
    }
  };
  const data = query.data;
  return (
    <details className="panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary
        className="cursor-pointer font-semibold text-sm inline-flex items-center gap-1.5"
        aria-busy={query.isLoading || undefined}
      >
        {query.isLoading ? (
          <PendingContent>プロジェクト管理を読み込み中…</PendingContent>
        ) : (
          <>
            <Settings2 className="size-4 text-[var(--muted)]" aria-hidden="true" />
            <span>プロジェクト管理</span>
          </>
        )}
      </summary>
      {query.error && (
        <p role="alert" className="notice notice-error small">
          {errorText(query.error)}
        </p>
      )}
      {data && (
        <fieldset
          disabled={pendingKey !== undefined}
          data-pending={pendingKey !== undefined}
          className="mt-3 border-none p-0 m-0 space-y-3 min-w-0"
        >
          <legend className="sr-only">プロジェクト管理</legend>
          <details className="rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-3">
            <summary className="cursor-pointer text-xs font-bold inline-flex items-center gap-1.5">
              <FolderPlus className="size-3.5 text-[var(--accent-fg)]" aria-hidden="true" />
              <span>新しいプロジェクト</span>
            </summary>
            {data.repos.length ? (
              <form
                className="mt-3 space-y-2.5"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const values = new FormData(form);
                  const agents = values.getAll("agents");
                  if (!agents.length) {
                    say("エージェントを選んでください", "error");
                    return;
                  }
                  if (
                    await act("/api/projects/create", {
                      name: String(values.get("name")).trim(),
                      repo: values.get("repo"),
                      coordinator: values.get("coordinator"),
                      agents,
                    })
                  )
                    form.reset();
                }}
              >
                <label className="block text-xs font-medium text-[var(--fg-secondary)]">
                  プロジェクト名
                  <input className="mt-1" name="name" required pattern="[a-z0-9][a-z0-9-]{0,39}" />
                </label>
                <label className="block text-xs font-medium text-[var(--fg-secondary)]">
                  リポジトリ
                  <select className="mt-1" name="repo">
                    {data.repos.map((repo) => (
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
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  pending={pendingKey === "/api/projects/create" ? "作成中…" : undefined}
                >
                  作成（passkey）
                </Button>
              </form>
            ) : (
              <p className="muted small mt-2 mb-0">
                web.json の repos または repoRoots にリポジトリを設定してください。
              </p>
            )}
          </details>
          {data.proposals.map((p) => {
            const proposalPath = `/api/project-proposals/${encodeURIComponent(p.id)}`;
            return (
              <article
                key={p.id}
                className="rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="m-0 text-sm font-bold">{p.name}</h3>
                  <Badge tone="amber">プロジェクト提案</Badge>
                </div>
                <p className="m-0 text-xs">{p.why}</p>
                <p className="m-0 text-xs text-[var(--muted)] font-mono">
                  {p.repo} · {p.coordinator} · {p.agents.join("、")}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="xs"
                    pending={pendingKey === proposalPath + "/approve" ? "承認中…" : undefined}
                    onClick={() =>
                      act("/api/projects/create", { proposalId: p.id }, proposalPath + "/approve")
                    }
                  >
                    承認して作成（passkey）
                  </Button>
                  <Button
                    variant="secondary"
                    size="xs"
                    pending={pendingKey === proposalPath + "/reject" ? "却下中…" : undefined}
                    onClick={() => act(proposalPath + "/reject", {})}
                  >
                    却下（passkey）
                  </Button>
                </div>
              </article>
            );
          })}
          {data.active.map((project) => (
            <ProjectActions
              key={project.projectId}
              project={project}
              act={act}
              pending={pendingKey}
            />
          ))}
          {!!data.archived.length && (
            <section className="space-y-2 pt-2 border-t border-[var(--border)]">
              <h3 className="m-0 text-xs font-bold text-[var(--muted)]">アーカイブ済み</h3>
              {data.archived.map((project) => (
                <ProjectActions
                  key={project.projectId}
                  project={project}
                  act={act}
                  pending={pendingKey}
                />
              ))}
            </section>
          )}
        </fieldset>
      )}
    </details>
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
        cache.invalidateQueries({ queryKey: ["project-management"] }),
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
