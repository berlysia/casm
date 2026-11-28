export type RunOptions = {
  prompt: string;
  write: boolean;
  nativeId: string | null;
  model: string | null;
};
export type ParsedOutput = {
  nativeId: string | null;
  result: string | null;
  status: "done" | "failed";
  reason: string | null;
};
export type Capabilities = {
  supports: { live: boolean; mailbox: boolean };
  enabled: { live: boolean; mailbox: boolean };
  writeConfined: Record<"linux" | "darwin", { verifiedVersion: string | null }>;
};
export type Adapter = {
  command: string;
  capabilities: Capabilities;
  argv: (options: RunOptions) => string[];
  // knownNativeId is the session already being resumed; a resumed turn may not report it again.
  parse: (output: string, exitCode: number | null, knownNativeId?: string | null) => ParsedOutput;
};
