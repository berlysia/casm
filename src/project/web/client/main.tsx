import { ChevronRight, FolderGit2, HelpCircle } from "lucide-react";
import { Badge, Notice } from "./ui/index.tsx";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useSuspenseQuery } from "@tanstack/react-query";
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useRouter,
  useMatch,
  useMatchRoute,
} from "@tanstack/react-router";
import { errorText, inboxQuery, projectsQuery, threadQuery } from "./data.ts";
import { validateLibrarySearch } from "./Library.tsx";
import { SystemProvider } from "./System.tsx";
import { ProjectManagement } from "./ProjectManagement.tsx";
import { Enroll } from "./Enroll.tsx";
import { projectHash } from "./model/routes.ts";
import { DecisionsScreen } from "./Decisions.tsx";
import { Shell } from "./Shell.tsx";
import { Workspace } from "./Workspace.tsx";
import { ThreadError, ThreadPane, RetryThread } from "./ThreadPane.tsx";
import "../static/style.css";
import "./coordinator-density.css";
import "./decisions.css";

const preventZoom = (event: Event) => event.preventDefault();
if (navigator.maxTouchPoints > 0) {
  // iOS Safari can ignore viewport scale limits. Cancel its multi-touch gesture events.
  const options = { capture: true, passive: false };
  document.addEventListener("gesturestart", preventZoom, options);
  document.addEventListener("gesturechange", preventZoom, options);
}

const cache = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: 1000,
    },
  },
});

function Projects() {
  const { data } = useSuspenseQuery(projectsQuery);
  return (
    <Shell
      refresh={() =>
        cache.invalidateQueries({ queryKey: projectsQuery.queryKey }, { throwOnError: true })
      }
    >
      <div className="max-w-3xl mx-auto py-2 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h1 className="m-0">プロジェクト</h1>
          {data.length > 0 && <Badge tone="subtle">{data.length} 件</Badge>}
        </div>
        <ProjectManagement />
        {data.length ? (
          <div className="project-list">
            {data.map((p) => (
              <a
                key={p.name}
                href={projectHash(p.name)}
                className={p.cards > 0 ? "project-card has-cards" : "project-card"}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="inline-flex size-8 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--accent-fg)] shrink-0">
                    <FolderGit2 className="size-4" aria-hidden="true" />
                  </span>
                  <span className="project-name truncate">{p.name}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="marks">
                    {p.outstanding?.map((label) => (
                      <Badge key={label} tone="amber">
                        {label}
                      </Badge>
                    ))}
                    {p.cards > 0 && (
                      <Badge tone="amber" className="badge-alert">
                        <HelpCircle className="size-3" aria-hidden="true" />
                        <span>回答待ち {p.cards} 件</span>
                      </Badge>
                    )}
                    <Badge tone="subtle">
                      進行中 {p.open} / 全 {p.threads} スレッド
                    </Badge>
                  </span>
                  <ChevronRight
                    className="size-4 text-[var(--muted)] shrink-0"
                    aria-hidden="true"
                  />
                </div>
              </a>
            ))}
          </div>
        ) : (
          <p className="empty-state">
            「プロジェクト管理」を開き、「新しいプロジェクト」から作成してください。
          </p>
        )}
      </div>
    </Shell>
  );
}

const rootRoute = createRootRoute();
const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  loader: async () => {
    await cache.ensureQueryData({ ...projectsQuery, staleTime: 0, revalidateIfStale: true });
  },
  component: Projects,
});
const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "p/$project",
  validateSearch: validateLibrarySearch,
  loader: async ({ params: { project } }) => {
    await Promise.all([
      cache.ensureQueryData(inboxQuery(project)),
      cache.ensureQueryData(threadQuery(project, "coord")),
    ]);
  },
  component: ProjectScreen,
});
const decisionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "p/$project/decisions",
  component: function Decisions() {
    const { project } = decisionsRoute.useParams();
    return <DecisionsScreen key={project} project={project} />;
  },
});
const policyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "p/$project/decisions/policy",
  component: function Policy() {
    const { project } = policyRoute.useParams();
    return <DecisionsScreen key={project} project={project} settings />;
  },
});
const threadRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "t/$thread",
  loader: async ({ params: { project, thread } }) => {
    try {
      await cache.ensureQueryData(threadQuery(project, thread));
      return true;
    } catch {
      // Keep the workspace and its event stream alive. The pane observes this query for a retry.
      return false;
    }
  },
  component: ThreadScreen,
  errorComponent: ThreadError,
  // Let the router keep the committed outlet while the next thread loader runs.
  pendingMs: Infinity,
  pendingComponent: () => (
    <div className="pane-scroll chat-scroll">
      <p className="muted small">読み込み中…</p>
    </div>
  ),
});
function ThreadScreen() {
  const { thread } = threadRoute.useParams();
  const loaded = threadRoute.useLoaderData();
  return loaded ? (
    <ThreadPane key={thread} id={thread} />
  ) : (
    <RetryThread key={thread} id={thread} />
  );
}
function ProjectScreen() {
  const { project } = projectRoute.useParams();
  const thread = useMatch({
    from: threadRoute.id,
    shouldThrow: false,
    select: (m) => m.params.thread,
  });
  const matchRoute = useMatchRoute();
  const target = matchRoute({
    to: "/p/$project/t/$thread",
    pending: true,
    includeSearch: false,
  });
  const requestedThread = target && target.project === project ? target.thread : thread;
  return (
    <Workspace key={project} project={project} thread={thread} requestedThread={requestedThread} />
  );
}
function Failed({ error }: { error: unknown }) {
  const router = useRouter();
  return (
    <Shell refresh={() => router.invalidate()}>
      <Notice tone="error">
        <p className="guide-title">画面を読み込めませんでした</p>
        <p className="guide-body small">{errorText(error)}</p>
      </Notice>
    </Shell>
  );
}
function makeRouter() {
  return createRouter({
    routeTree: rootRoute.addChildren([
      projectsRoute,
      decisionsRoute,
      policyRoute,
      projectRoute.addChildren([threadRoute]),
    ]),
    history: createHashHistory(),
    scrollRestoration: false,
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
    defaultPendingComponent: () => (
      <Shell>
        <p className="muted">読み込み中…</p>
      </Shell>
    ),
    defaultErrorComponent: Failed,
    notFoundMode: "root",
    defaultNotFoundComponent: Projects,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}

const root = createRoot(document.getElementById("root")!);
// Create hash history only on the workspace path. Enrollment fragments are secrets.
function renderWindow() {
  const router = makeRouter();
  root.render(
    <QueryClientProvider client={cache}>
      <SystemProvider>
        <RouterProvider router={router} />
      </SystemProvider>
    </QueryClientProvider>,
  );
}

if (location.pathname === "/enroll") {
  root.render(<Enroll token={location.hash.slice(1)} />);
  // After registration replaceState leaves this document at /. Its home links are now hash links.
  const leaveEnrollment = () => {
    if (location.pathname === "/enroll") return;
    window.removeEventListener("hashchange", leaveEnrollment);
    renderWindow();
  };
  window.addEventListener("hashchange", leaveEnrollment);
} else {
  renderWindow();
}
