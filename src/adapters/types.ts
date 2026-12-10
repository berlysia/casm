export type RunOptions = {
  prompt: string;
  files?: string[];
  images?: string[];
  inputDirectory?: string | null;
  write: boolean;
  nativeId: string | null;
  model: string | null;
  effort?: string | null;
  // The worker role text; claude takes it as --append-system-prompt, codex reads its CODEX_HOME.
  instructions: string;
  // casm project: shell command run after each tool call so a running turn takes new messages
  // (src/project/steer.ts). Null when the run takes none.
  steerHook?: string | null;
};
export type ParsedOutput = {
  nativeId: string | null;
  result: string | null;
  status: "done" | "failed";
  reason: string | null;
  // Input tokens of the last model call (cache reads and writes included), when the CLI reports
  // them; casm project uses it to decide when the coordinator compacts.
  usage?: { contextTokens: number } | null;
};
export type Capabilities = {
  supports: { live: boolean; mailbox: boolean };
  enabled: { live: boolean; mailbox: boolean };
  writeConfined: Record<"linux" | "darwin", { verifiedVersion: string | null }>;
  efforts: readonly string[];
};
// One line of CLI output, as the supervisor sees it while the worker runs (agent-board stage 2).
export type OutputEvent = {
  nativeId: string | null;
  tools: string[] | null;
  toolUses: { name: string; input: unknown }[];
  texts: string[];
};
export type Adapter = {
  command: string;
  capabilities: Capabilities;
  argv: (options: RunOptions) => string[];
  // True when the role text reaches the agent on the first turn only (put before the prompt);
  // casm project then repeats its instructions on a later turn when they changed.
  instructionsOnFirstTurnOnly?: boolean;
  // knownNativeId is the session already being resumed; a resumed turn may not report it again.
  parse: (output: string, exitCode: number | null, knownNativeId?: string | null) => ParsedOutput;
  // Throws SyntaxError for a line that is not JSON.
  events: (line: string) => OutputEvent;
};
