> 2026-11-28 に Codex（gpt-6-luna）へ委譲した読み取り調査の報告。未検証草稿。

# Coding-agent CLI の相互オーケストレーション調査

調査対象は指定されたローカル CLI です。モデルを呼び出す実行は行わず、各 CLI の許可された help、インストール済み資料、公式資料を確認しました。

確認した版: Claude Code 2.1.332、Codex CLI 0.166.0、Antigravity CLI 1.5.18、OpenCode package 2.2.5、Grok Build 1.0.92。OpenCode の許可された診断コマンドはログをホーム配下へ書こうとして `EROFS` で止まりました。OpenCode はコマンドを実行せず、パッケージ情報と公式資料を読みました。

## Claude Code 2.1.332

**a. 非対話の1回実行** — `claude -p "..." --output-format json`。出力は `text|json|stream-json`。JSON結果の `session_id` を次の再開に使えます。`stream-json` はイベント単位の NDJSON。連続入力は `--input-format stream-json`（`-p` 専用）と出力ストリームを組み合わせます。根拠: `claude --help`、[headless CLI reference](https://code.claude.com/docs/en/headless)。

**b. 保存済み会話への追記** — `claude -p --resume <SESSION_ID> "..."`。直近会話なら `-c -p`。根拠: `claude --help`、[継続手順](https://code.claude.com/docs/en/headless)。

**c. 開いている TUI への外部送信** — ローカル TUI のセッションに別プロセスから送る CLI/API は見つかりません。`--remote-control` はブラウザー／モバイルから操作する UI 経路です。`--input-format stream-json` は別の `-p` プロセスへの入力で、既存 TUI への送信ではありません。根拠: `claude --help`、[Remote Control](https://code.claude.com/docs/en/remote-control)。

**d. 自セッション ID** — hooks の標準入力に `session_id` と `transcript_path` が入ります。`-p --output-format json` の結果にも `session_id`。全プロセス共通の `CLAUDE_SESSION_ID` 環境変数は見つかりません。根拠: [hooks input](https://code.claude.com/docs/en/hooks)、[headless output](https://code.claude.com/docs/en/headless)。

**e. 次ターンへの注入** — `UserPromptSubmit` hook で外部キューを確認し、`additionalContext` を返せます。これはモデル向けコンテキストの追加であり、独立した user turn の追加とは異なります。`Stop` hook もあります。根拠: [Hooks](https://code.claude.com/docs/en/hooks)。

**f. MCP / ACP** — MCP クライアント: 対応。`claude mcp serve` でMCPサーバーとしても起動可能。ACP対応は見つかりません。根拠: `claude mcp --help`、`claude mcp serve --help`（“Start the Claude Code MCP server”）、[MCP docs](https://code.claude.com/docs/en/mcp)。

**g. 無人 worker の権限** — 最小権限は `--permission-mode dontAsk` と `--tools` / `--disallowedTools` の絞り込み。編集だけ許可する場合は `acceptEdits`、特定ツールの事前許可は `--allowedTools`。危険側は `bypassPermissions`、`--dangerously-skip-permissions`。根拠: `claude --help`、[自動承認と無人実行](https://code.claude.com/docs/en/headless)。

## Codex CLI 0.166.0

**a. 非対話の1回実行** — `codex exec "..."`。既定は最終テキスト、`--json` は JSONLイベント。最初の `thread.started` イベントの `thread_id` が再開用IDです。プロンプトは標準入力からも渡せます。根拠: `codex exec --help`、[公式イベント実装](https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs)。

**b. 保存済みスレッドへの追記** — `codex exec resume <SESSION_ID> ["..."]` が headless 再開。`codex resume` は対話モード。根拠: `codex exec resume --help`、`codex resume --help`。

**c. 開いている TUI への外部送信** — `codex queue --thread <ID> --message "..."` が既存セッションへメッセージをキューします。`--resume` を付けると保存済みセッションも再開対象にできます。app-server も別の JSON-RPC 経路を提供します。根拠: `codex queue --help`、`codex app-server --help`。

**d. 自セッション ID** — hooks の入力 `session_id` が現在の IDです。app-server なら thread 開始応答で取得できます。`CODEX_THREAD_ID` は exec-server が起動する子プロセス向けで、通常の全セッションにある環境変数ではありません。根拠: [Codex hooks](https://developers.openai.com/codex/hooks)、[SessionStart schema](https://github.com/openai/codex/blob/main/codex-rs/hooks/schema/generated/session-start.command.input.schema.json)、[exec-server README](https://github.com/openai/codex/blob/main/codex-rs/exec-server/README.md)。

**e. 次ターンへの注入** — `UserPromptSubmit` hook は `additionalContext` を返せます。これは開いているセッションの次回モデル入力に追加されます。根拠: [Codex hooks](https://developers.openai.com/codex/hooks)。

**f. MCP / ACP** — MCPクライアント: 対応。MCPサーバーモード: 現行CLIでは削除済み。`codex mcp-server --help` は一般ヘルプに戻り、該当コマンドはありません。app-server は独自JSON-RPCで、MCPサーバーではありません。ACP対応は見つかりません。根拠: `codex mcp --help`、`codex mcp-server --help`、[Codex MCP server removal](https://developers.openai.com/blog/openai-for-developers-2025)。

**g. 無人 worker の権限** — 安全側は `--sandbox read-only` と `--ask-for-approval never`。編集が必要なら `workspace-write` に限定。`danger-full-access` と `--dangerously-bypass-approvals-and-sandbox` は広い権限です。根拠: `codex exec --help`、`codex --help`。

## Antigravity CLI 1.5.18

**a. 非対話の1回実行** — `agy -p "..." --output-format json`。出力形式は `text|json|stream-json`。`json` / stream の `conversation_id` が会話IDです。`--input-format stream-json` は stdin の NDJSON を受け付け、出力にも `stream-json` を指定すると複数ターンを同じプロセスで送れます。根拠: `agy --help`、[headless docs](https://antigravity.google/docs/cli/headless/)。

**b. 保存済み会話への追記** — `agy -p --conversation <ID> "..."`、別名 `--resume <ID>`。`--continue` は直近会話。根拠: `agy --help`、[CLI reference](https://antigravity.google/docs/cli/reference/)。

**c. 開いている TUI への外部送信** — Remote Control を有効にするとブラウザーから実行中CLIへ送信できますが、これはUI経由です。ACPは独立したACPセッションを制御し、既存TUIへの attach ではありません。TUIに対する外部プロセス向け送信APIは見つかりません。根拠: `agy remote-control --help`、[Remote Control](https://antigravity.google/docs/remote-control/)、[ACP server](https://antigravity.google/docs/ide/extensions/acp)。

**d. 自セッション ID** — hooks の共通入力に `conversationId`、headless の init/event に `conversation_id`、ACP応答に `sessionId`。全セッション共通の環境変数は見つかりません。根拠: [headless](https://antigravity.google/docs/cli/headless/)、[hooks](https://antigravity.google/docs/hooks)。

**e. 次ターンへの注入** — `PreInvocation` hook が `injectSteps` を返し、モデル呼び出し前に `userMessage` または `systemMessage` を会話軌跡へ追加できます。今回の5製品では、次の呼び出しに実際の user message を挿入できると明記された拡張点です。根拠: [Hooks](https://antigravity.google/docs/hooks)。

**f. MCP / ACP** — MCPクライアント: 対応。`agy mcp` はサーバー設定。MCPサーバーモードは見つかりません。`agy acp` はACPサーバーです。`--ide-mcp-port` はIDE側のMCPツールをAntigravityへ公開する設定です。根拠: `agy mcp --help`、`agy acp --help`、[ACP docs](https://antigravity.google/docs/cli/acp)。

**g. 無人 worker の権限** — `--sandbox` と `--mode plan` が安全側。`accept-edits` は編集を許可するモード。`--dangerously-skip-permissions` は全ツール許可で、サンドボックスまたは破棄可能な環境向けです。根拠: `agy --help`、`agy acp --help`、[ACP permissions](https://antigravity.google/docs/ide/extensions/acp)。

## Grok Build 1.0.92

**a. 非対話の1回実行** — `grok -p "..." --output-format json`。`-p|--single` は1回実行。形式は `plain|json|streaming-json|streaming-messages-json`。JSONの `sessionId`、streamのsession IDフィールドを保存します。根拠: `grok --help`、[インストール済み headless guide](/home/berlysia/.grok/docs/user-guide/14-headless-mode.md)。

**b. 保存済み会話への追記** — `grok -p -r <ID> "..."`（`-r|--resume`）。`-c` は現ディレクトリの直近会話。根拠: `grok --help`、[sessions guide](/home/berlysia/.grok/docs/user-guide/17-sessions.md)。

**c. 開いている TUI への外部送信** — daemon route なら `grok agent --leader stdio` で共有 leader に接続し、ACPの `session/load` でIDを読み、`session/prompt` で送る経路があります。daemon route の既存セッションを対象にできる経路です。既存TUIとの画面同期や処理中ターンへの到達保証は資料に明記されていません。`--leader-socket` はsocket選択、`grok agent serve` は別サーバー起動で、単独ではTUI送信コマンドではありません。根拠: `grok agent stdio --help`、[agent mode](/home/berlysia/.grok/docs/user-guide/15-agent-mode.md)、[sessions](/home/berlysia/.grok/docs/user-guide/17-sessions.md)。

**d. 自セッション ID** — 全hookプロセスに `GROK_SESSION_ID` が注入されます。headless JSONの `sessionId` も使用可能。根拠: [hooks guide](/home/berlysia/.grok/docs/user-guide/10-hooks.md)、[headless guide](/home/berlysia/.grok/docs/user-guide/14-headless-mode.md)。

**e. 次ターンへの注入** — hooks に `UserPromptSubmit`、`PostToolUse`、`Stop` などがあります。ただし許可された `UserPromptSubmit` hook の stdout は破棄され、`additionalContext` を返せません。`PostToolUse` はツール結果へのフィードバック用。メッセージ注入は上記ACP送信が適切です。根拠: [hooks guide](/home/berlysia/.grok/docs/user-guide/10-hooks.md)。

**f. MCP / ACP** — MCPクライアント: 対応。`grok mcp` は設定コマンドで、MCPサーバーモードは見つかりません。`grok agent stdio` はACPサーバー、`grok agent serve` は独自WebSocket server。根拠: `grok mcp --help`、`grok agent stdio --help`、[agent mode](/home/berlysia/.grok/docs/user-guide/15-agent-mode.md)。

**g. 無人 worker の権限** — `--sandbox <PROFILE>`、`--tools` の許可リスト、`--deny` / `--disallowed-tools` の制限を先に使います。headlessで承認が必要なツールは既定で拒否。`--always-approve` / `--yolo` は対話確認を外すため、使う場合もsandbox・allow/denyを併用します。根拠: `grok agent headless --help`、[headless guide](/home/berlysia/.grok/docs/user-guide/14-headless-mode.md)、[permissions](/home/berlysia/.grok/docs/user-guide/22-permissions-and-safety.md)。

## OpenCode 2.2.5

**a. 非対話の1回実行** — `opencode run "..." --format json`。`--format json` はJSONLイベントで、v2.2.5ソースではイベントに `sessionID` が付与されます。別手段は `opencode session list --format json`。根拠: [CLI commands](https://opencode.ai/docs/cli/commands)、[v2.2.5 noninteractive source](https://raw.githubusercontent.com/anomalyco/opencode/v2.2.5/packages/cli/src/run/noninteractive.ts)。

**b. 保存済み会話への追記** — `opencode run --session <ID> "..."`、直近なら `--continue`。根拠: [CLI commands](https://opencode.ai/docs/cli/commands)。

**c. 開いている TUI への外部送信** — HTTP APIの `POST /api/session/{sessionID}/prompt` はuser messageをqueueし、queue後に応答します。TUIと外部クライアントを同じサーバーへ接続します。`opencode serve` がAPIサーバーを起動し、v2の接続フラグは `--server <URL>`。`--attach` はV1系の名前で、2.2.3以降の `run` では拒否されるため、2.2.5向けには使いません。根拠: [API prompt endpoint](https://opencode.ai/docs/api)、[CLI intro](https://opencode.ai/docs/cli)、[v2.2.3+ flag confirmation](https://github.com/anomalyco/opencode/issues/61021)。

**d. 自セッション ID** — JSONLイベントの `sessionID`、`opencode session list --format json`、plugin API の `sessionID` で取得できます。標準の環境変数は見つかりません。根拠: [v2.2.5 source](https://raw.githubusercontent.com/anomalyco/opencode/v2.2.5/packages/cli/src/run/noninteractive.ts)、[CLI commands](https://opencode.ai/docs/cli/commands)、[plugin session API](https://opencode.ai/docs/build/plugins/server/)。

**e. 次ターンへの注入** — server plugin の `ctx.session.hook("prompt", ...)` が受信プロンプトを変更できます。`event.delivery = "queue"|"steer"` も指定可能。plugin API の `ctx.session.prompt` から指定IDへpromptを送ることもできます。根拠: [Server plugin prompt hook](https://opencode.ai/docs/build/plugins/server/)。

**f. MCP / ACP** — MCPクライアント: 対応（`opencode mcp`）。MCPサーバーモードは見つかりません。`opencode acp` はACPサーバー、`opencode serve` はHTTP API serverで、どちらもMCP serverとは別です。根拠: [CLI commands](https://opencode.ai/docs/cli/commands)、[ACP](https://opencode.ai/docs/cli/acp/)。

**g. 無人 worker の権限** — `run --auto` は明示deny以外のpermissionを自動承認します。明示denyを設定に残して使います。今回確認したCLI資料にsandbox flagは見つかりません。根拠: [CLI commands](https://opencode.ai/docs/cli/commands)。

## 比較表

| CLI         | a. headless / ID                 | b. 保存会話再開     | c. 開いているTUIへ送信              | d. 自ID                  | e. 次ターン注入                    | f. MCP / ACP                     | g. 無人権限                |
| ----------- | -------------------------------- | ------------------- | ----------------------------------- | ------------------------ | ---------------------------------- | -------------------------------- | -------------------------- |
| Claude      | `-p`; json `session_id`          | `--resume ID`       | ローカルTUI APIは未発見             | hook `session_id`        | UserPromptSubmit additionalContext | MCP client + server / ACPなし    | `dontAsk`, tools allowlist |
| Codex       | `exec --json`; `thread_id`       | `exec resume ID`    | `codex queue --thread ID`           | hook `session_id`        | UserPromptSubmit additionalContext | MCP client / server削除、ACPなし | `read-only`, approval制御  |
| Antigravity | `-p`; `conversation_id`          | `--conversation ID` | Remote Control UIのみ               | hook `conversationId`    | PreInvocation `injectSteps`        | MCP client / ACP server          | `--sandbox`, mode          |
| Grok        | `-p`; `sessionId`                | `-r ID`             | ACP + shared leader（daemon route） | `GROK_SESSION_ID`        | UserPromptSubmitは注入不可         | MCP client / ACP server          | sandbox + tools/deny       |
| OpenCode    | `run --format json`; `sessionID` | `--session ID`      | HTTP prompt API + 同じserver        | event/plugin `sessionID` | prompt hook / API                  | MCP client / ACP server          | `--auto` + deny            |

## 共通契約に使える最小公倍数

**共通の会話プロトコルはありません。** ACPは有力ですが、今回ACPサーバーを持つのは Antigravity、Grok、OpenCode の3つです。ClaudeとCodexはACP対応を確認できず、Codex app-serverは独自JSON-RPCです。A2Aは別のエージェント間標準ですが、5 CLIのいずれにもA2A client/server対応を確認できませんでした。[A2A specification](https://a2a-protocol.org/v1.0.0/) を参照。

実装側はCLIごとのadapterを持ち、共通で次を正規化する形が現実的です。

1. `start(prompt, options) → session_id`。IDは各社の形式を保持し、adapter名と組で扱う。
2. `send(session_id, message, delivery)`。live TUI送信の可否と `queue/steer/append` の違いをcapabilityとして公開する。
3. `events(session_id) → message/tool/permission/status/result/error`。JSONL、ACP、HTTPイベントを共通イベントへ変換する。
4. permission policy・sandbox範囲・中断/完了状態を共通結果として返す。

MCPは各agentにツールを渡す用途で5 CLIがクライアントになれますが、セッションID・ターン追記・live TUI送信を定める会話契約の代わりにはなりません。
