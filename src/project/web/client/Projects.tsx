import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { ChevronRight, FolderGit2, HelpCircle } from "lucide-react";
import {
  CreateProject,
  ProjectActions,
  ProjectProposals,
  managementQuery,
  useProjectManagement,
} from "./ProjectManagement.tsx";
import { Shell } from "./Shell.tsx";
import { errorText, projectsQuery, type ProjectSummary } from "./data.ts";
import { deliveryText } from "./model/delivery.ts";
import { projectHash } from "./model/routes.ts";
import { Badge, Notice, PendingContent } from "./ui/index.tsx";
import { useId, type ReactNode } from "react";

function ProjectCard({
  name,
  summary,
  archived,
  children,
}: {
  name: string;
  summary?: ProjectSummary;
  archived?: boolean;
  children?: ReactNode;
}) {
  const statusId = useId();
  return (
    <div className={summary && summary.cards > 0 ? "project-card has-cards" : "project-card"}>
      <a
        href={projectHash(name)}
        className="project-card-link"
        aria-label={name}
        aria-describedby={statusId}
      >
        <div className="flex flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="inline-flex size-8 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--accent-fg)] shrink-0">
              <FolderGit2 className="size-4" aria-hidden="true" />
            </span>
            <span className="project-name [overflow-wrap:anywhere]">{name}</span>
          </div>
          {archived && (
            <Badge id={statusId} tone="purple">
              アーカイブ済み
            </Badge>
          )}
          {summary && (
            <span className="marks" id={statusId}>
              {summary.outstanding?.map((label) => (
                <Badge key={label} tone="amber">
                  {deliveryText(label)}
                </Badge>
              ))}
              {summary.cards > 0 && (
                <Badge tone="amber" className="badge-alert">
                  <HelpCircle className="size-3" aria-hidden="true" />
                  <span>回答待ち {summary.cards} 件</span>
                </Badge>
              )}
              <Badge tone="subtle">
                進行中 {summary.open} / 全 {summary.threads} スレッド
              </Badge>
            </span>
          )}
        </div>
        <ChevronRight className="size-4 text-[var(--muted)] shrink-0" aria-hidden="true" />
      </a>
      {children}
    </div>
  );
}

function ProjectList({ projects }: { projects: ProjectSummary[] }) {
  const { query, pendingKey, act } = useProjectManagement();
  const management = query.data;
  const active = new Map(management?.active.map((project) => [project.name, project]));
  const activeNames = new Set(projects.map((project) => project.name));
  const archived = management?.archived.filter((project) => !activeNames.has(project.name)) ?? [];
  return (
    <div className="max-w-3xl mx-auto py-2 space-y-4" data-pending={pendingKey !== undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h1 className="m-0">プロジェクト</h1>
          {projects.length > 0 && <Badge tone="subtle">{projects.length} 件</Badge>}
        </div>
        {management && (
          <CreateProject
            repos={management.repos ?? []}
            reposConfigured={management.reposConfigured}
            act={act}
            pendingKey={pendingKey}
          />
        )}
      </div>
      {query.isLoading && (
        <p className="small muted" role="status">
          <PendingContent>プロジェクトのオプションを読み込み中…</PendingContent>
        </p>
      )}
      {query.error && (
        <Notice tone="error" role="alert">
          {errorText(query.error)}
        </Notice>
      )}
      {!!management?.proposals?.length && (
        <ProjectProposals proposals={management.proposals} act={act} pendingKey={pendingKey} />
      )}
      {projects.length ? (
        <div className="project-list">
          {projects.map((project) => {
            const managed = active.get(project.name);
            return (
              <ProjectCard key={project.name} name={project.name} summary={project}>
                {managed && (
                  <ProjectActions
                    key={managed.projectId}
                    project={managed}
                    act={act}
                    pendingKey={pendingKey}
                  />
                )}
              </ProjectCard>
            );
          })}
        </div>
      ) : (
        <p className="empty-state">
          {management
            ? "進行中のプロジェクトはありません。「新しいプロジェクト」から作成できます。"
            : "進行中のプロジェクトはありません。"}
        </p>
      )}
      {archived.length > 0 && (
        <section aria-labelledby="archived-projects" className="space-y-2">
          <h2 id="archived-projects" className="m-0 text-sm font-bold text-[var(--muted)]">
            アーカイブ済み
          </h2>
          <div className="project-list">
            {archived.map((project) => (
              <ProjectCard key={project.projectId} name={project.name} archived>
                <ProjectActions project={project} act={act} pendingKey={pendingKey} />
              </ProjectCard>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function Projects() {
  const { data } = useSuspenseQuery(projectsQuery);
  const cache = useQueryClient();
  return (
    <Shell
      refresh={() =>
        Promise.all([
          cache.invalidateQueries({ queryKey: projectsQuery.queryKey }, { throwOnError: true }),
          cache.invalidateQueries({ queryKey: managementQuery.queryKey }, { throwOnError: true }),
        ])
      }
    >
      <ProjectList projects={data} />
    </Shell>
  );
}
