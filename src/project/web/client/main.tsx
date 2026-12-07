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
import { SystemProvider } from "./System.tsx";
import { ProjectManagement } from "./ProjectManagement.tsx";
import { Enroll } from "./Enroll.tsx";
import { projectHash } from "./model/routes.ts";
import { Shell } from "./Shell.tsx";
import { Workspace } from "./Workspace.tsx";
import { ThreadError, ThreadPane, RetryThread } from "./ThreadPane.tsx";
import "../static/style.css";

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
      <h1>プロジェクト</h1>
      <ProjectManagement />
      {data.length ? (
        <div className="project-list">
          {data.map((p) => (
            <a
              key={p.name}
              href={projectHash(p.name)}
              className={p.cards > 0 ? "project-card has-cards" : "project-card"}
            >
              <span className="project-name">{p.name}</span>
              <span className="marks">
                {p.cards > 0 && <span className="badge badge-alert">回答待ち {p.cards} 件</span>}
                <span className="badge badge-subtle">
                  進行中 {p.open} / 全 {p.threads} スレッド
                </span>
              </span>
            </a>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <p className="guide-title">端末でプロジェクトを作る</p>
          <ol className="steps">
            <li>
              <div>作る</div>
              <pre>{"casm project init <プロジェクト名> --cwd <リポジトリのパス>"}</pre>
            </li>
            <li>
              <div>hub を起動する</div>
              <pre>casm hub run</pre>
            </li>
            <li>
              <div>調整役に頼む</div>
              <pre>{'casm say <プロジェクト名> -- "やりたいこと"'}</pre>
            </li>
          </ol>
        </div>
      )}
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
  loader: async ({ params: { project } }) => {
    await Promise.all([
      cache.ensureQueryData(inboxQuery(project)),
      cache.ensureQueryData(threadQuery(project, "coord")),
    ]);
  },
  component: ProjectScreen,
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
      <div className="notice notice-error">
        <p className="guide-title">画面を読み込めませんでした</p>
        <p className="guide-body small">{errorText(error)}</p>
      </div>
    </Shell>
  );
}
function makeRouter() {
  return createRouter({
    routeTree: rootRoute.addChildren([projectsRoute, projectRoute.addChildren([threadRoute])]),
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
