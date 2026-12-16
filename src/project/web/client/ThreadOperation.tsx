import { useId } from "react";
import type { ThreadView } from "../../types.ts";
import type { ThreadDisplay } from "../types.ts";
import { Badge, Button, PendingContent, StateBadge, type ButtonProps } from "./ui/index.tsx";
import { useThreadOperation, useWorkspace, type Section } from "./workspace-context.ts";

export function ThreadProcessingBadge({ id }: { id: string }) {
  const { label } = useThreadOperation(id);
  return label ? (
    <Badge tone="teal" className="thread-processing">
      <PendingContent>{label}</PendingContent>
    </Badge>
  ) : null;
}

// "自動取り込み待ち（検査待ち）" wraps only before its bracket, never inside a word of the wait.
export function AutoWaitText({ label }: { label: string }) {
  const at = label.indexOf("（");
  if (at <= 0) return <span className="auto-wait-part">{label}</span>;
  return (
    <>
      <span className="auto-wait-part">{label.slice(0, at)}</span>
      <wbr />
      <span className="auto-wait-part">{label.slice(at)}</span>
    </>
  );
}

export function ThreadStateBadge({
  thread,
  display,
}: {
  thread: Pick<ThreadView, "thread" | "state" | "handedTo">;
  display?: ThreadDisplay;
}) {
  const { diagnosticByThread } = useWorkspace();
  const shown = display ?? diagnosticByThread.get(thread.thread)?.display;
  if (thread.handedTo) return <Badge tone="teal">引き継ぎ済み</Badge>;
  return <StateBadge state={shown?.state ?? thread.state} />;
}

export function SectionButton({ section, ...props }: ButtonProps & { section: Section }) {
  const source = useId();
  const { changeSection, pendingSectionSource } = useWorkspace();
  return (
    <Button
      {...props}
      pending={pendingSectionSource === source ? "読み込み中…" : undefined}
      onClick={(event) => {
        props.onClick?.(event);
        changeSection(section, source);
      }}
    />
  );
}
