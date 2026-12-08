import { cva, type VariantProps } from "class-variance-authority";
import { clsx, type ClassValue } from "clsx";
import { Check, Copy, type LucideIcon } from "lucide-react";
import {
  useId,
  useState,
  type ReactNode,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
} from "react";
import { stateLabel } from "../model/status.ts";

export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 rounded-lg border font-semibold transition-colors cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:opacity-50 disabled:cursor-not-allowed",
  {
    variants: {
      variant: {
        primary:
          "bg-[var(--accent)] border-[var(--accent)] text-white shadow-xs hover:bg-[var(--accent-hover)]",
        secondary:
          "bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--fg)] shadow-2xs hover:bg-[var(--bg-hover)]",
        subtle:
          "bg-[var(--bg-subtle)] border-[var(--border)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg)]",
        ghost:
          "bg-transparent border-transparent text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg)]",
        amber:
          "bg-[var(--amber)] border-[var(--amber)] text-white shadow-xs hover:bg-[var(--amber-hover)]",
        amberSoft:
          "bg-[var(--amber-bg)] border-[var(--amber-border)] text-[var(--amber-fg)] hover:bg-[var(--amber-hover-bg)]",
        tealSoft:
          "bg-[var(--teal-bg)] border-[var(--teal-border)] text-[var(--teal-fg)] hover:bg-[var(--teal-hover-bg)]",
        danger:
          "bg-[var(--red)] border-[var(--red)] text-white shadow-xs hover:bg-[var(--red-hover)]",
        dangerSoft:
          "bg-[var(--red-bg)] border-[var(--red-border)] text-[var(--red-fg)] hover:bg-[var(--bg-hover)]",
        merge:
          "bg-[var(--green)] border-[var(--green)] text-white shadow-xs hover:bg-[var(--green-hover)]",
      },
      size: {
        xs: "min-h-7 px-2 py-0.5 text-xs rounded-md",
        sm: "min-h-8 px-2.5 py-1 text-[0.8125rem]",
        md: "min-h-9.5 px-3.5 py-1.5 text-sm",
        icon: "size-8 p-0",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "md",
    },
  },
);

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants>;

export function Button({ className, variant, size, type = "button", ...props }: ButtonProps) {
  return (
    <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />
  );
}

export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold leading-tight whitespace-nowrap",
  {
    variants: {
      tone: {
        default: "bg-[var(--bg-subtle)] border-[var(--border)] text-[var(--fg-secondary)]",
        subtle: "bg-[var(--bg-subtle)] border-[var(--border)] text-[var(--muted)] font-medium",
        accent: "bg-[var(--accent-bg)] border-[var(--accent-border)] text-[var(--accent-fg)]",
        teal: "bg-[var(--teal-bg)] border-[var(--teal-border)] text-[var(--teal-fg)]",
        amber: "bg-[var(--amber-bg)] border-[var(--amber-border)] text-[var(--amber-fg)]",
        red: "bg-[var(--red-bg)] border-[var(--red-border)] text-[var(--red-fg)]",
        green: "bg-[var(--green-bg)] border-[var(--green-border)] text-[var(--green-fg)]",
        purple: "bg-[var(--purple-bg)] border-[var(--purple-border)] text-[var(--purple-fg)]",
      },
    },
    defaultVariants: {
      tone: "default",
    },
  },
);

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>;

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

const STATE_TONE: Record<string, NonNullable<BadgeProps["tone"]>> = {
  blocked: "amber",
  review_ready: "accent",
  failed: "red",
  paused: "purple",
  working: "teal",
  waiting: "purple",
  idle: "subtle",
  done: "green",
};

export function StateBadge({ state, className }: { state: string; className?: string }) {
  const tone = STATE_TONE[state] ?? "default";
  return (
    <Badge tone={tone} className={cn(`badge state-${state}`, className)}>
      <span
        aria-hidden="true"
        className={cn("size-1.5 rounded-full bg-current", state === "working" && "animate-pulse")}
      />
      <span>{stateLabel(state)}</span>
    </Badge>
  );
}

export function CopyCommandButton({
  command,
  label,
  className,
}: {
  command: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div
      className={cn(
        "inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs shadow-2xs max-w-full",
        className,
      )}
    >
      <code className="border-none bg-transparent p-0 text-xs font-mono text-[var(--fg)] truncate">
        {command}
      </code>
      <button
        type="button"
        onClick={copy}
        aria-label={label ?? `コマンドをコピー: ${command}`}
        title={copied ? "コピーしました" : `${command} をコピー`}
        className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg)] shrink-0 min-h-6 cursor-pointer"
      >
        {copied ? (
          <>
            <Check className="size-3 text-[var(--green-fg)]" aria-hidden="true" />
            <span>コピー済</span>
          </>
        ) : (
          <>
            <Copy className="size-3" aria-hidden="true" />
            <span>コピー</span>
          </>
        )}
      </button>
    </div>
  );
}

export function CopyIconButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="copy-icon"
      aria-label={`${label}をコピー`}
      title={copied ? "コピーしました" : `${text} をコピー`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? (
        <Check className="size-3 text-[var(--green-fg)]" aria-hidden="true" />
      ) : (
        <Copy className="size-3" aria-hidden="true" />
      )}
    </button>
  );
}

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("card", className)} {...props} />;
}

export function Notice({
  tone,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  tone: "error" | "warn" | "ok";
}) {
  return <div className={cn("notice", "notice-" + tone, className)} {...props} />;
}

export function Popover({
  label,
  trigger,
  children,
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="system-menu">
      <button type="button" popoverTarget={id} className="system-trigger" aria-haspopup="dialog">
        {trigger}
      </button>
      <div id={id} popover="auto" role="dialog" aria-label={label} className="system-actions">
        {children}
      </div>
    </div>
  );
}

export function Icon({ glyph: Glyph, className }: { glyph: LucideIcon; className?: string }) {
  return <Glyph aria-hidden="true" className={cn("size-4 shrink-0", className)} />;
}
