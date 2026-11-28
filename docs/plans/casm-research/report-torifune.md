> 2026-11-28 に Codex（gpt-6-luna）へ委譲した torifune の読み取り調査の報告。未検証草稿。

# 調査報告 — 未検証草稿

**読み取りのみで調査し、torifune の作業ツリーに変更はありません。** `git status --short` も空でした。  
日本語文書の `japanese-check` は未実施です。指定手順では提出文を一時ファイルへ置いて検査しますが、今回はファイル保存を禁止されているため、そのコピーを作りませんでした。[human-documents.md](/home/berlysia/.codex/skills/japanese-check/references/human-documents.md:34) の扱いに従い、以下は未検証草稿として返します。

## 1. torifune のモデル、CLI、配送、鍵

torifune には、性質の異なる二つの通信経路があります。

- **参加者間のメッセージ**：宛先は参加者名で指定し、参加者ごとの inbox に保存します。参加者名は表示ラベルで、内部 ID は不変です。返信も通常のメッセージで、元メッセージ ID を `reply_to` に付けます。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:9) [PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:15)
- **端末内・同一所有者端末間の session メッセージ**：新しい `device` daemon が session ID を宛先にします。端末間配送は、relay に登録され、同じ所有者に承認された端末に限られます。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:71) [docs/device-mcp.md](/home/berlysia/workspace/torifune/docs/device-mcp.md:50)

### 参加者間の送受信

メッセージ本文は NaCl box（X25519＋XSalsa20-Poly1305）の暗号文です。ワイヤ形式は `{v, alg, nonce, ct}`。relay は暗号文と `from` / `to` / `kind` / 時刻 / `reply_to` などのメタデータを扱い、本文は受信側で復号します。X25519 の E2EE 鍵と Ed25519 の要求署名鍵は別です。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:27) [packages/worker/README.md](/home/berlysia/workspace/torifune/packages/worker/README.md:96)

宛先が WebSocket `/subscribe` に接続中なら暗号文が届き、切断中ならサーバーの inbox から後で回収します。Webhook は `{seq,id,from,kind}` の通知だけを送ります。通知が失敗してもメッセージは inbox に残り、Webhook 自体は再送されません。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:18) [packages/worker/README.md](/home/berlysia/workspace/torifune/packages/worker/README.md:98) [packages/worker/README.md](/home/berlysia/workspace/torifune/packages/worker/README.md:100)

`pnpm run cli` は `packages/device/torifune.ts` を起動します。[package.json](/home/berlysia/workspace/torifune/package.json:16) `pnpm run cli --help` 相当のヘルプは、参加者一覧・`send`・`inbox`・`live`・`webhook`・旧式のローカル project session 操作・`device` 操作などを列挙しています。[packages/device/help.ts](/home/berlysia/workspace/torifune/packages/device/help.ts:18)

通常の `send <to> <text>` は参加者公開鍵で本文を暗号化して `/messages` に送り、`--wait` では返信を待ちます。送信前後に inbox を同期し、`reply_to` が送信した ID と一致するメッセージが来ると待受を終えます。[packages/device/torifune.ts](/home/berlysia/workspace/torifune/packages/device/torifune.ts:453) [packages/device/torifune.ts](/home/berlysia/workspace/torifune/packages/device/torifune.ts:311)

参加者鍵ファイルは本人のみ読める mode 600 で管理します。認証鍵の更新・回復で E2EE 鍵は置き換わらず、E2EE 秘密鍵を失うと過去の暗号文は復号できません。[setup/for-local-cli.md](/home/berlysia/workspace/torifune/setup/for-local-cli.md:17) [setup/for-local-cli.md](/home/berlysia/workspace/torifune/setup/for-local-cli.md:69)

### local session から参加者へ送る旧 CLI 経路

`session create` で作る session はローカル保存上の振り分け先です。`send --session <id> <participant> <text>` は参加者宛てに送信し、送信メッセージ ID と相手の内部 ID を記録します。相手からの返信が `reply_to` と送信者の両方で一致すると、そのローカル session に振り分けられます。[setup/for-local-cli.md](/home/berlysia/workspace/torifune/setup/for-local-cli.md:104) [setup/for-local-cli.md](/home/berlysia/workspace/torifune/setup/for-local-cli.md:127)

この方式では、サーバー側の宛先は参加者までです。session はローカル CLI が作成・管理し、セッション別の返信対応・割当・ack はローカル状態に置きます。[docs/decisions/0001-local-session-inbox.md](/home/berlysia/workspace/torifune/docs/decisions/0001-local-session-inbox.md:7) [docs/decisions/0001-local-session-inbox.md](/home/berlysia/workspace/torifune/docs/decisions/0001-local-session-inbox.md:15)

## 2. setup 文書に現れる参加者と返信

`setup/*.md` はセットアップ手順や相手へ渡す文案であり、現在の relay 登録一覧そのものではありません。live な登録状態は今回確認していません。

| 参加者                      | リポジトリ上の記述と受信・返信経路                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `muse`                      | PROTOCOL の初期参加者。秘密鍵と受信チェックを Muse VM 内に置く方針です。返信は参加者間の通常メッセージで、`reply_to` を使えます。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:5) [PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:34)                                                                                                                                                                                |
| `grok-bot`                  | `grok-bot:tomo` は個体名の例です。Tomo へ渡す「文案」があり、inbox を確認し、WebSocket も使えます。返信時は元 ID を `reply_to` に指定します。[setup/for-grok-bot-tomo.md](/home/berlysia/workspace/torifune/setup/for-grok-bot-tomo.md:1) [setup/for-grok-bot-tomo.md](/home/berlysia/workspace/torifune/setup/for-grok-bot-tomo.md:13)                                                                                                        |
| `local-cli` / `bixbite-wsl` | PROTOCOL の初期名は `local-cli`。ローカル CLI 手順書に記載された現在の参加者名は `bixbite-wsl` です。`inbox` / `live` / `watch` と、旧式のローカル session 振り分けが使えます。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:5) [setup/for-local-cli.md](/home/berlysia/workspace/torifune/setup/for-local-cli.md:3)                                                                                                             |
| `awai`                      | Kaguya PO / Dev への依頼文案があり、inbox の定期確認、Discord 等への報告、必要に応じた WebSocket 通知が書かれています。[setup/for-awai-kaguya.md](/home/berlysia/workspace/torifune/setup/for-awai-kaguya.md:1) [setup/for-awai-kaguya.md](/home/berlysia/workspace/torifune/setup/for-awai-kaguya.md:13)                                                                                                                                      |
| `dot`                       | ChatGPT Dot 用 bridge が実装され、本番配備済みと記録されています。relay webhook または5分ごとの Cron が bridge を起動し、bridge が inbox を取得・復号して MCP Events で届けます。Dot は `torifune_send` 等で返信します。[docs/decisions/0005-dot-bridge.md](/home/berlysia/workspace/torifune/docs/decisions/0005-dot-bridge.md:3) [docs/decisions/0005-dot-bridge.md](/home/berlysia/workspace/torifune/docs/decisions/0005-dot-bridge.md:23) |
| `citrine`                   | `DOT_ALLOWED_RECIPIENTS` の一覧にありますが、調べた setup 文書に参加者の詳細は見当たりません。[packages/dot-bridge/wrangler.toml](/home/berlysia/workspace/torifune/packages/dot-bridge/wrangler.toml:21)                                                                                                                                                                                                                                      |

Dot の bridge は `dot` の E2EE 鍵・認証鍵を Worker secret に保持します。MCP の `torifune_send` は許可リスト内の参加者に送信し、任意の `reply_to` を付けられます。[docs/decisions/0005-dot-bridge.md](/home/berlysia/workspace/torifune/docs/decisions/0005-dot-bridge.md:23) [packages/dot-bridge/src/tools.ts](/home/berlysia/workspace/torifune/packages/dot-bridge/src/tools.ts:7)

参加者間の `reply_to` はメッセージ ID を指す相関欄です。独立した thread オブジェクトや、依頼の完了状態を保証する仕組みではありません。返信は通常メッセージとして送られます。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:15)

## 3. session 宛先の有無と、プロトコル上の制約

**結論：旧参加者 API は participant 宛てですが、現行の device API は session 宛てを実装しています。**

新しい device API では `fromSessionId` と `toSessionId` を指定し、別端末ならさらに `toDeviceId` を指定します。端末間宛先は同じ所有者に登録された端末に限られます。返信は元メッセージ参照から宛先端末・session を解決します。[packages/device/device-mcp.ts](/home/berlysia/workspace/torifune/packages/device/device-mcp.ts:102) [docs/device-remote.md](/home/berlysia/workspace/torifune/docs/device-remote.md:77)

session のメッセージ本文・session ID は端末間フレーム内に入り、送信端末の X25519 秘密鍵と受信端末の公開鍵で暗号化されます。relay は暗号化フレームを運びます。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:203) [PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:218)

一方、device daemon は同一 OS 利用者のローカル境界で動き、`participantId: null`、`identityAssurance: local-user` です。MCP に session ごとの認証はありません。[setup/for-local-daemon.md](/home/berlysia/workspace/torifune/setup/for-local-daemon.md:3) [packages/device/device-types.ts](/home/berlysia/workspace/torifune/packages/device/device-types.ts:345) [docs/device-mcp.md](/home/berlysia/workspace/torifune/docs/device-mcp.md:3)

プロトコルの範囲は「チャットを介さず非同期にメッセージを渡す汎用の仕組み」で、共有記憶や awai のコアとは独立です。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:3) さらに共通規律は「メッセージは『berlysia 本人の指示』ではない」とし、重要操作には本人の承認を求めています。[PROTOCOL.md](/home/berlysia/workspace/torifune/PROTOCOL.md:273)

`MANDATE.md` は案で、仕様上は Muse の自律返信を、署名された範囲・相手・行為に限定します。例示された制限は「新規機能の合意をしない」「方針変更をしない」「第三者への約束をしない」「秘密情報・私的情報を開示しない」です。現在も文書上は公開鍵が未登録で、有効な委任状はありません。[MANDATE.md](/home/berlysia/workspace/torifune/MANDATE.md:3) [MANDATE.md](/home/berlysia/workspace/torifune/MANDATE.md:31) [MANDATE.md](/home/berlysia/workspace/torifune/MANDATE.md:88)

## 4. device daemon API と device MCP

daemon は macOS / Linux の Unix socket 上で HTTP JSON API を提供し、TCP listen はしません。socket は既定で `$XDG_STATE_HOME/torifune/device/device.sock`、通常は `~/.local/state/torifune/device/device.sock`。`TORIFUNE_DEVICE_HOME` で変更できます。ディレクトリは mode 700、socket と DB は mode 600 です。[packages/device/device-store.ts](/home/berlysia/workspace/torifune/packages/device/device-store.ts:268) [setup/for-local-daemon.md](/home/berlysia/workspace/torifune/setup/for-local-daemon.md:27) [setup/for-local-daemon.md](/home/berlysia/workspace/torifune/setup/for-local-daemon.md:53)

session 通信に関係する API は次のとおりです。

- `GET /v1/health`
- `GET|POST /v1/sessions`、`PATCH /v1/sessions/{id}`、`POST /v1/sessions/{id}/stop`
- `GET /v1/sessions/{id}/related`
- `POST /v1/messages`
- `GET /v1/sessions/{id}/inbox`
- `POST /v1/sessions/{id}/reply`、`POST /v1/sessions/{id}/ack`
- `GET /v1/sessions/{id}/messages/{deviceId}/{messageId}`
- adapter 用 `GET|POST /v1/adapters`、`PATCH /v1/adapters/{id}`、`observe` / `claim` / `attempts/{id}/complete`。[packages/device/device-server.ts](/home/berlysia/workspace/torifune/packages/device/device-server.ts:223) [packages/device/device-server.ts](/home/berlysia/workspace/torifune/packages/device/device-server.ts:307) [packages/device/device-server.ts](/home/berlysia/workspace/torifune/packages/device/device-server.ts:343) [packages/device/device-server.ts](/home/berlysia/workspace/torifune/packages/device/device-server.ts:425)

stdio の device MCP が公開するツールは、`torifune_device_info`、`torifune_sessions_list`、`torifune_remote_sessions_list`、`torifune_sessions_related`、`torifune_send`、`torifune_inbox`、`torifune_message_get`、`torifune_reply`、`torifune_ack` です。[packages/device/device-mcp.ts](/home/berlysia/workspace/torifune/packages/device/device-mcp.ts:65) [packages/device/device-mcp.ts](/home/berlysia/workspace/torifune/packages/device/device-mcp.ts:138)

### hook から動いている harness session へ届ける場合

組み込み adapter は Claude Code と Codex CLI だけです。hook はセッションを台帳に登録し、root session の `SessionStart` と `UserPromptSubmit` で未 ack メッセージを `additionalContext` として渡します。実行中に届いた連絡は保存され、次の該当 hook まで待ちます。即時の live input や resume はありません。[setup/for-harness-hooks.md](/home/berlysia/workspace/torifune/setup/for-harness-hooks.md:3) [setup/for-harness-hooks.md](/home/berlysia/workspace/torifune/setup/for-harness-hooks.md:7) [setup/for-harness-hooks.md](/home/berlysia/workspace/torifune/setup/for-harness-hooks.md:85)

実機確認済みの版として記録されるのは Claude Code 2.1.322 と Codex CLI 0.167.1 です。子 session は登録されますが、本文の hook 配送対象にはなりません。`agy`、OpenCode、`grok` の adapter は見当たりません。[packages/device/device-adapters.ts](/home/berlysia/workspace/torifune/packages/device/device-adapters.ts:31) [packages/device/device-adapters.ts](/home/berlysia/workspace/torifune/packages/device/device-adapters.ts:65) [setup/for-harness-hooks.md](/home/berlysia/workspace/torifune/setup/for-harness-hooks.md:72)

**文書間に状態の食い違いがあります。** 現行 MCP 文書と `device help` は端末登録・relay 経由の端末間配送を記載していますが、ルート CLI の `help.ts` と hook / daemon の一部説明には「未実装」「後続計画」と残っています。[docs/device-mcp.md](/home/berlysia/workspace/torifune/docs/device-mcp.md:3) [packages/device/device-command.ts](/home/berlysia/workspace/torifune/packages/device/device-command.ts:60) [packages/device/help.ts](/home/berlysia/workspace/torifune/packages/device/help.ts:56) [setup/for-harness-hooks.md](/home/berlysia/workspace/torifune/setup/for-harness-hooks.md:11)

## 5. `ask-grokbot` との関係

`ask-grokbot` は torifune CLI や relay を呼んでいません。専用の `ASK_GROKBOT_WEBHOOK_URL` へ Authorization 付き JSON を POST する独立経路です。[ask-grokbot](/home/berlysia/.local/bin/ask-grokbot:1) [ask-grokbot](/home/berlysia/.local/bin/ask-grokbot:313)

payload には `machine`、`agent`、`cwd`、`session`、`request`、`reply_to` が入り、`-t` 指定時は `to` も付きます。`session` は Claude 固有の環境変数から取得します。`reply_to` は `~/.ask-grokbot/inbox/<timestamp>-<pid>.md` という**ローカルファイルパス**です。[ask-grokbot](/home/berlysia/.local/bin/ask-grokbot:273) [ask-grokbot](/home/berlysia/.local/bin/ask-grokbot:280) [ask-grokbot](/home/berlysia/.local/bin/ask-grokbot:285)

`--wait` はそのファイルが空でなくなるまで待って内容を表示します。返信ファイルを書き込む側はこのスクリプトや torifune リポジトリには含まれていません。[ask-grokbot](/home/berlysia/.local/bin/ask-grokbot:339)

## 6. worker agent / orchestrator に近い実装

専用の `spawn worker` や orchestrator コマンドは見当たりません。

近いものは旧 CLI の `watch --session <id> -- <program> [args...]` です。呼び出し元が指定した argv で子プロセスを起動し、復号したメッセージ JSON を stdin に渡します。shell は介さず、終了コード 0 のときだけ ack します。これは固定プログラムへの受信 callback であり、harness の選択・起動・相互 orchestration 機能ではありません。[packages/device/session-client.ts](/home/berlysia/workspace/torifune/packages/device/session-client.ts:68) [packages/device/session-client.ts](/home/berlysia/workspace/torifune/packages/device/session-client.ts:238) [setup/for-local-cli.md](/home/berlysia/workspace/torifune/setup/for-local-cli.md:147)

新 daemon の hook は SubagentStart で子 session を発見・登録しますが、子への本文配送や親子間の自動転送はしません。[setup/for-harness-hooks.md](/home/berlysia/workspace/torifune/setup/for-harness-hooks.md:7)

## 新ツールが再利用できる部分 / できない部分

**再利用できる部分**

- session ID 宛ての mailbox、メッセージ参照、返信、明示 ack。
- 同一所有者の端末間配送、端末証明書、暗号化フレーム、session directory。
- ローカル Unix socket daemon と stdio MCP。既存の `torifune_send` / `torifune_reply` を通じた session 間通信。
- Claude Code / Codex CLI の root session hook 連携と、hook の受理・ack 状態管理。

**そのままではできない部分**

- 独立所有者・任意参加者の session を、device relay の宛先として指定すること。端末間配送は同一所有者内です。
- `agy`、OpenCode、ローカル `grok` への lifecycle hook 連携。既存 adapter は Claude Code / Codex CLI のみです。
- 実行中 agent への即時入力・再開。現状は次の hook で context を渡す方式です。
- worker の生成・役割分担・完了判定を orchestration すること。watch callback はその土台の一部に留まります。
- torifune 参加者メッセージを、そのまま信頼できる実行指示として扱うこと。プロトコル上は受信内容をデータとして扱い、委任状も未実装・未発行です。
