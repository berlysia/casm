import { createContext, useContext, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";

import type { DiagnosticsResponse, InboxResponse } from "../types.ts";
import type { ReadingPosition } from "./ChatScroll.tsx";
import type { usePostJump } from "./PostJump.tsx";
import type { HubDelivery } from "./model/delivery.ts";
import type { DeliveryDiagnostic } from "./model/diagnostics.ts";

export type Section = "chat" | "diff" | "shelf" | "close";
export type Pane = "coord" | "list" | "thread";
export type ThreadAction = "delivery" | `close:${string}` | "hold" | "untaint" | "target" | "preview" | "refresh-plan";

export function isThreadFinishing(action: ThreadAction | undefined) {
  return action === "delivery" || action?.startsWith("close:") === true;
}

export type WorkspaceState = {
  expanded: boolean;
  setExpanded: (value: boolean) => void;
  positions: Map<string, ReadingPosition>;
  project: string;
  thread: string | undefined;
  requestedThread: string | undefined;
  threadSwitching: boolean;
  hubDown: boolean;
  diagnostics: DiagnosticsResponse | null | undefined;
  // Every list, badge and count reads the same derived state.
  diagnosticByThread: ReadonlyMap<string, DeliveryDiagnostic>;
  inbox: InboxResponse;
  jumpCard: (id: string, inThread?: boolean) => void;
  // Links to posts and the way back from them.
  postJump: Pick<ReturnType<typeof usePostJump>, "jumpPost" | "revealPost" | "arrive" | "leave">;
  // Set while the thread pane is the one that shows the way back.
  threadBack: ReactNode;
  archived: boolean;
  openThread: (id: string, section?: Section) => Promise<void>;
  setTab: (tab: Pane) => void;
  section: Section;
  setSection: (section: Section) => void;
  detail: boolean;
  detailShown: boolean;
  mainDetailShown: boolean;
  setDetail: (checked: boolean) => void;
  changeSection: (section: Section, source: string) => void;
  pendingSectionSource: string | undefined;
  inFlightByThread: ReadonlyMap<string, ThreadAction>;
  hubDeliveryByThread: ReadonlyMap<string, HubDelivery>;
  runThreadAction: (id: string, action: ThreadAction, run: () => Promise<void>) => Promise<void>;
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

export function focusComposer(recipient: "調整役" | "スレッド") {
  document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${recipient}への発言"]`)?.focus();
}

export function useFocusCoordinator() {
  const { setTab } = useWorkspace();
  return () => {
    flushSync(() => setTab("coord"));
    focusComposer("調整役");
  };
}

export function useThreadOperation(id: string) {
  const { inFlightByThread, hubDeliveryByThread } = useWorkspace();
  const action = inFlightByThread.get(id);
  const delivery = hubDeliveryByThread.get(id);
  const checkingPlan = action === "preview" || action === "refresh-plan";
  const label = delivery
    ? (delivery.pending ?? "統合処理中…（納品中）")
    : action === "delivery"
      ? "統合処理中…"
      : action?.startsWith("close:")
        ? "終了処理中…"
        : undefined;
  return { action, checkingPlan, delivery, label, locked: !!(action || delivery) };
}
