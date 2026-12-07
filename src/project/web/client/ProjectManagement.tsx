import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, sign, errorText, projectsQuery, projectKey } from "./data.ts";
import { projectBase, projectHash } from "./model/routes.ts";
import { useStatus } from "./Shell.tsx";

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
type Action = (path: string, payload: Record<string, unknown>) => Promise<boolean>;
async function signedAction(path: string, payload: Record<string, unknown>) {
  const credential = await sign(path + "-challenge", payload);
  await api(path, { credential });
}
function ProjectActions({ project, act }: { project: ManagedProject; act: Action }) {
  const [confirmation, setConfirmation] = useState("");
  const version = { projectId: project.projectId, revision: project.revision };
  const base = projectBase(project.name);
  return (
    <div className="panel">
      <a href={projectHash(project.name)}>{project.name}</a>{" "}
      <button
        type="button"
        onClick={() => act(base + (project.archivedAt ? "/unarchive" : "/archive"), version)}
      >
        {project.archivedAt ? "復元" : "アーカイブ"}
      </button>
      {project.archivedAt && (
        <details>
          <summary>削除</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (confirmation === project.name)
                void act(base + "/delete", { ...version, confirmName: confirmation });
            }}
          >
            <label>
              削除するプロジェクト名
              <input
                data-dirty={confirmation.length > 0}
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
              />
            </label>
            <button disabled={confirmation !== project.name}>削除（passkey）</button>
          </form>
        </details>
      )}
    </div>
  );
}
export function ProjectManagement() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const query = useQuery({
    queryKey: ["project-management"],
    queryFn: ({ signal }) => api<Management>("/api/projects/manage", undefined, signal),
    enabled: open,
  });
  const cache = useQueryClient();
  const say = useStatus();
  const act: Action = async (path, payload) => {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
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
      setBusy(false);
    }
  };
  const data = query.data;
  return (
    <details className="panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>プロジェクト管理</summary>
      {query.error && <p role="alert">{errorText(query.error)}</p>}
      {data && (
        <fieldset disabled={busy} data-pending={busy}>
          <legend>プロジェクト管理</legend>
          <details>
            <summary>新しいプロジェクト</summary>
            {data.repos.length ? (
              <form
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
                <label>
                  プロジェクト名
                  <input name="name" required pattern="[a-z0-9][a-z0-9-]{0,39}" />
                </label>
                <label>
                  リポジトリ
                  <select name="repo">
                    {data.repos.map((repo) => (
                      <option key={repo}>{repo}</option>
                    ))}
                  </select>
                </label>
                <label>
                  調整役
                  <select name="coordinator">
                    {["claude", "codex", "agy"].map((agent) => (
                      <option key={agent}>{agent}</option>
                    ))}
                  </select>
                </label>
                <fieldset>
                  <legend>エージェント</legend>
                  {["claude", "codex", "agy", "opencode"].map((agent) => (
                    <label key={agent}>
                      <input defaultChecked type="checkbox" name="agents" value={agent} />
                      {agent}
                    </label>
                  ))}
                </fieldset>
                <button>作成（passkey）</button>
              </form>
            ) : (
              <p>web.json の repos または repoRoots にリポジトリを設定してください。</p>
            )}
          </details>
          {data.proposals.map((p) => (
            <article key={p.id}>
              <h3>{p.name}</h3>
              <p>{p.why}</p>
              <p>
                {p.repo} · {p.coordinator} · {p.agents.join("、")}
              </p>
              <button onClick={() => act("/api/projects/create", { proposalId: p.id })}>
                承認して作成（passkey）
              </button>
              <button
                onClick={() => act(`/api/project-proposals/${encodeURIComponent(p.id)}/reject`, {})}
              >
                却下（passkey）
              </button>
            </article>
          ))}
          {data.active.map((project) => (
            <ProjectActions key={project.projectId} project={project} act={act} />
          ))}
          {!!data.archived.length && (
            <section>
              <h3>アーカイブ済み</h3>
              {data.archived.map((project) => (
                <ProjectActions key={project.projectId} project={project} act={act} />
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
    } catch (error) {
      say(errorText(error), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-pending={busy}>
      アーカイブ済み　
      <button type="button" disabled={busy} onClick={restore}>
        復元
      </button>
    </div>
  );
}
