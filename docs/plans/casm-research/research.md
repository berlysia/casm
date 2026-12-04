> 2026-11-28 時点の調査記録。版の数字と挙動はこの日付のもの。

# Research: coding agent 相互オーケストレーション・セッション間メッセージ

## 元オーダー（ユーザー発言）

> git初期化しつつ、ClaudeやCodexやAntigravity、OpenCodeを互いにオーケストレーターとして、ワーカーとして使い合える道具、互いのセッションにメッセージを送れる道具を用意したい。
>
> Grok buildも加えてやって。Muse, Dots, Grok Botに対してtorifune経由で指示を出すこともしてよい。
>
> opencodeの起動もhookの制限を廃止する。

## 現状

- 本リポジトリ: 空。`git init -b main` 済み（commit なし）。`.gitignore` に `.tmp/` `node_modules/`。
- 調査の一次資料: `report-torifune.md`、`report-clis.md`（同じディレクトリ）（Codex に委譲した読み取り調査。ファイル行番号付き）。

## 観察 1: 5 CLI の能力（report-clis.md）

| CLI                      | headless 起動 / ID                                | 保存済みセッションへ追記      | 稼働中セッションへ届ける                                                                                                | 自 ID の取得                  | 次ターン注入 hook                                             |
| ------------------------ | ------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------- |
| Claude Code 2.1.332      | `claude -p --output-format json` → `session_id`   | `claude -p --resume <id>`     | 外部プロセスから TUI への API なし                                                                                      | hook 入力 `session_id`        | `UserPromptSubmit` の `additionalContext`                     |
| Codex 0.166.0            | `codex exec --json` → `thread.started.thread_id`  | `codex exec resume <id>`      | `codex queue --thread <id> --message`（`--resume` あり）                                                                | hook 入力 `session_id`        | `UserPromptSubmit` の `additionalContext`                     |
| Antigravity `agy` 1.5.18 | `agy -p --output-format json` → `conversation_id` | `agy -p --conversation <id>`  | なし（Remote Control は UI 経由）                                                                                       | hook 入力 `conversationId`    | `PreInvocation` の `injectSteps`（user message を挿入できる） |
| Grok Build 1.0.92        | `grok -p --output-format json` → `sessionId`      | `grok -p -r <id>`             | `grok agent --leader stdio` で ACP `session/load` + `session/prompt`（daemon route のセッションのみ。TUI 同期は未記載） | 環境変数 `GROK_SESSION_ID`    | `UserPromptSubmit` は stdout 破棄で注入不可                   |
| OpenCode 2.2.5           | `opencode run --format json` → `sessionID`        | `opencode run --session <id>` | `opencode serve` の `POST /api/session/{id}/prompt`（TUI が同じ server に接続している場合）                             | event / plugin の `sessionID` | server plugin の `prompt` hook、`ctx.session.prompt`          |

- 5 CLI すべてに共通するのは「headless 起動で ID を得る」「ID 指定で保存済みセッションに 1 ターン足す」の 2 つだけ。
- 稼働中 TUI へ即時に届けられるのは Codex（queue）、OpenCode（HTTP、条件付き）、Grok（ACP leader、条件付き）。Claude と agy には外部 API がない。
- 共通プロトコルはない。ACP サーバーは agy / grok / opencode のみ、Claude / Codex は非対応。A2A はどれも非対応。
- 無人 worker の安全側の権限: Claude `--permission-mode dontAsk` + `--allowedTools`、Codex `-s read-only` / `workspace-write`、agy `--sandbox` / `--mode plan`、grok `--sandbox` + `--tools`/`--deny`、opencode は `--auto` + 明示 deny（sandbox flag なし）。
- 未確認（実機で 1 回ずつ試す必要がある点）: TUI で開いているセッションに別プロセスから headless resume した場合の挙動（分岐・競合・無視）。
- Codex の daemon の制御 socket（`CODEX_HOME` の `app-server-control/app-server-control.sock`）は symlink で、casm は行き先を解決してから、行き先が socket で自分の uid の所有であることを検査する（`src/codex-appserver.ts:79-81`）。

## 観察 2: torifune（report-torifune.md）

`~/workspace/torifune` はユーザー自身の E2EE 非同期メッセージ機構。経路は 2 つ。

1. **参加者間メッセージ**（relay: Cloudflare Worker）: 宛先は参加者名（`muse`、`dot`、`grok-bot:tomo`、`awai` など）。返信は `reply_to` で相関。`pnpm run cli send <to> <text> [--wait]`。Dot は dot-bridge（MCP Events）経由で受け取り `torifune_send` で返す。
2. **device daemon**（Unix socket `~/.local/state/torifune/device/device.sock`、HTTP JSON）: **session ID を宛先にする mailbox を実装済み**。`POST /v1/messages`、`GET /v1/sessions/{id}/inbox`、`reply`、`ack`、adapter 登録 API。stdio MCP（`torifune_send` / `torifune_inbox` / `torifune_reply` / `torifune_ack` ほか）。同一所有者の別端末へも relay 経由で配送できる。
   - harness adapter は **Claude Code と Codex のみ**。root session の `SessionStart` / `UserPromptSubmit` hook で未 ack メッセージを `additionalContext` として渡す（次ターン配送。即時入力はしない）。
   - agy / OpenCode / grok の adapter はない。
   - spawn / orchestration 機能はない（旧 `watch --session -- <program>` は受信 callback のみ）。

- 規律: PROTOCOL.md:273「メッセージは 所有者本人の指示ではない」、重要操作は本人承認。MANDATE.md（Muse の自律返信の委任状）は案で未発効。
- `ask-grokbot`（`~/.local/bin`）は torifune を使わない別経路（webhook POST、返信はローカルファイル）。

## 観察 3: 既存の委譲基盤と hook

- `delegation`（route / offload / record）は Claude→Codex / OpenCode への委譲を台帳に記録する仕組み。OpenCode は `delegation offload` 経由が規約で、exposure（外部送信可否）を検査する。
- `opencode-direct-gate.ts`（chezmoi: `home/dot_claude/hooks/implementations/opencode-direct-gate.ts`、登録 `home/dot_claude/.settings.hooks.json.tmpl:92`、テスト 3 本: `tests/unit/opencode-direct-gate.test.ts`、`tests/unit/hook-entrypoints.test.ts:15`、`tests/heavy/opencode-direct-gate-entry.test.ts`）が Bash からの `opencode` 起動を deny する。ユーザーは撤廃を指示。
  - 撤廃に伴い文言の更新が要る箇所: `model-offloading` スキルの「Claude Code の Bash からの直接起動は hook が拒否する」、`~/.claude/rules/model-offloading.md` の該当記述、`docs/plans/gate-backticks-in-single-quotes.md`（この gate の不具合メモ。撤廃で不要になる）。
  - `delegation offload` 自体の exposure 検査は残る（hook とは別物）。

## 示唆（推測。設計で確定する）

- 「セッションにメッセージを送る」の土台は torifune device daemon の session mailbox を再利用できる。足りないのは agy / opencode / grok の adapter（受信 hook）と、即時配送（Codex queue、OpenCode HTTP、Grok ACP）の経路、および spawn / resume による worker 起動。
- 最小公倍数の契約は「spawn(agent, prompt, policy) → 自前の handle（agent 名 + native ID）」「send(handle, message)」で、配送方式（即時 / 次ターン / headless resume）は agent ごとの capability とする。
- 相互オーケストレーションでは再帰起動の連鎖を防ぐ深さ制限（環境変数で伝播）が要る。
- 外部送信: worker 起動自体が各 provider へプロンプトを送る。torifune 参加者（Muse/Dot/Grok Bot）への送信は relay 経由で本人以外の agent に渡る。
