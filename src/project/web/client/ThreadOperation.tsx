import { useId } from "react";
import { Badge, Button, PendingContent, type ButtonProps } from "./ui/index.tsx";
import { useThreadOperation, useWorkspace, type Section } from "./workspace-context.ts";

export function ThreadProcessingBadge({ id }: { id: string }) {
  const { label } = useThreadOperation(id);
  return label ? (
    <Badge tone="teal" className="thread-processing">
      <PendingContent>{label}</PendingContent>
    </Badge>
  ) : null;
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
