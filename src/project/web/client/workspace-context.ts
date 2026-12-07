import { createContext, useContext, type RefObject } from "react";

export type Section = "chat" | "diff" | "close";
export type Pane = "coord" | "list" | "thread";
export type WorkspaceState = {
  project: string;
  thread: string | undefined;
  requestedThread: string | undefined;
  threadSwitching: boolean;
  hubDown: boolean;
  archived: boolean;
  openThread: (id: string, section?: Section) => void;
  setTab: (tab: Pane) => void;
  section: Section;
  setSection: (section: Section) => void;
  detail: boolean;
  detailShown: boolean;
  setDetail: (checked: boolean) => void;
  startThreadTransition: (action: () => void) => void;
  passkey: RefObject<AbortController | null>;
  signing: boolean;
  setSigning: (busy: boolean) => void;
};
export const WorkspaceContext = createContext<WorkspaceState | null>(null);
export function useWorkspace() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error("Project workspace required");
  return workspace;
}
