# 開発と実機確認

[READMEの手順](../README.md#まずは読み取り専用で試す) で依存パッケージを導入し、リポジトリのルートでコマンドを実行します。

| 確認したい変更                      | 参照先                                                       |
| ----------------------------------- | ------------------------------------------------------------ |
| CLIの動作                           | [開発時の確認](#開発時の確認)                                |
| macOSで `ps` が使えない環境での動作 | [sandboxでのテスト](#macosのsandboxで対象を絞ってテストする) |
| Web UIの表示                        | [画面の検査と撮影](verify-ui.md)                             |
| workerの権限                        | [実機で確認した範囲](workers.md#権限と制約)                  |

casmのスレッドでは変更に関係するテストファイルだけを指定します。全件を実行できるのは [60秒以内に終わると分かっている場合](project.md#検査のタイミングと結果) だけです。

## 開発時の確認

```sh
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test
```

書式を自動修正するには `pnpm run format` を使います。

### テストの実行環境

`pnpm run test` は全件を対象に、CPUコア数に近い数のファイルを並行処理します。

`CASM_TEST_ENV` が未指定なら、`CODEX_SANDBOX=seatbelt`、`SANDBOX_RUNTIME=1`、`CLAUDE_CODE_SANDBOX=1` のいずれかがあるときだけ隔離として扱います。

判定を上書きするには、隔離の中では `CASM_TEST_ENV=sandbox pnpm run test`、ホストでは `CASM_TEST_ENV=host pnpm run test` を使います。空文字を含め、`sandbox` と `host` 以外の値を指定するとエラーになります。ホストでは必要な機能が使えなくてもテストを実行し、権限エラーを失敗として扱います。

テストに必要な機能は `test/requirements.ts` の `needs` で指定します。たとえば `const needsTcp = await needs("tcp-listen")` をファイルの先頭で定義し、`test("名前", needsTcp, async () => { … })` と書きます。隔離の中で実際に待ち受けを試し、拒否されたときだけそのテストを飛ばします。複数指定すると、最初に使えなかった機能を理由に数えます。依存パッケージの不足やテスト本体の例外は失敗のままです。

最後に理由別の件数と、機能不足で飛ばした合計を表示します。ホストでは `skipped for missing requirements: 0` を確認します。OSによるスキップは別に集計します。対象を絞って同じ集計を得るには、次のコマンドの末尾に対象ファイルを並べます。

```sh
node --import ./test/setup.ts --test --test-timeout=60000 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=./test/skip-reporter.ts --test-reporter-destination=stdout test/proc.test.ts
```

- テストは `node:test` と偽のCLIを使い、`HOME`・`XDG_STATE_HOME`・`PATH` を一時ディレクトリに隔離します。実際のClaude CodeやCodex、利用者の設定や状態には触れません。
- 出力の解析には合成データとCLI出力の記録を使います。CIはUbuntuとmacOSでlockfileを固定して依存を導入し、型検査・lint・テストを実行します。

次の環境変数は、テストで待ち時間を短くするために使います。指定値は正のミリ秒です。

| 変数                     | 未設定時                                                             |
| ------------------------ | -------------------------------------------------------------------- |
| `CASM_WORKER_TIMEOUT_MS` | `--timeout` の秒数を使います。既定は1800秒です。                     |
| `CASM_KILL_GRACE_MS`     | SIGTERMからSIGKILLまで5000ミリ秒待ちます。                           |
| `CASM_SEND_TIMEOUT_MS`   | 通常のlive送信は10000ミリ秒、`open agy` の応答は5000ミリ秒待ちます。 |

### macOSのsandboxで対象を絞ってテストする

次の例は依存を導入していない作業場所でも実行できます。先にロックの競合と回収を実際の子プロセスで確かめます。

```sh
node --test --test-name-pattern='lock|live owner' test/state.test.ts test/project-watch.test.ts
node --import ./test/sandbox-process.ts --test --test-timeout=60000 test/project-verify.test.ts test/project-auto-policy.test.ts test/project-reroute.test.ts
```

一時領域にはGit管理外のシェルの `$TMPDIR` を使います。worktree内の `$PWD/.tmp` などでは、Gitが親をたどって作業リポジトリにテスト用のコミットやブランチを作りかねません。

2番目の例はmacOSが `/bin/ps` を拒んだときだけ、開始時刻と状態の取得をモックに替えます。PIDの存在を調べ、同じPIDに同じ開始時刻を返すため、再利用やゾンビは区別できません。ホスト検査や実セッションには使いません。

- 1番目の例のようにロックやプロセスの識別・停止を調べる場合はモックを外します。hubや偽のworkerを起動するテストにはモックを使います。
- hubの起動には時間がかかるので、`pnpm run test` と同じ `--test-timeout=60000` を付けます。
- `/bin/ps` が拒まれているのにモックを読み込まずに走らせると、`test/helpers.ts` の `sandbox()` が `casm test: ps is denied in this sandbox; run with node --import ./test/sandbox-process.ts --test …` と1行出して、そのテストファイルを止めます。
- モックなしで走らせるテストは `sandbox()` や `projectBox()` に `{ ps: "optional" }` を渡します。
- `test/open-agy*.test.ts` でUnixソケットや `ps -axo` が必要なケースには印があります。全ケースの確認はホストで行います。

### 処理の進捗を標準エラーに出す

- 標準出力は機械向け（JSON、`follow` のJSON行等）専用とし、人向けの進捗は標準エラーへ出します。
- 約1秒超かかる・待つ可能性があるコマンドは、待ち開始前に「何を、どれだけ待つか」、変化ごとにその変化、停止時に「止める」「止まった」を `src/progress.ts` の `progress()`（常駐は時刻付き `stamped()`）で1行ずつ出します。
- `casm --help` の全コマンド・サブコマンドを `src/progress.ts` の `LIVENESS` に `"announces"` か `"instant"` で登録します（未登録だと `test/progress.test.ts` が失敗）。
- `"announces"` にしたコマンドには、標準エラー行と標準出力の機械向け出力を確かめるテストを追加します。

### Macでの実機確認

1. Macで型検査とlintを実行し、変更に関係するテストをモックなしで走らせます。
2. 一時ディレクトリ配下に使い捨てのgit worktreeを用意します。ClaudeとCodexの設定ファイルを複製し、`shasum -a 256` で元の値を記録します。
3. 各CLIの正確な `--version` を記録します。固定の試験文でspawnとresumeを実行し、出力を確認します。fixtureに保存する前に、session ID以外の個人情報がないか確認します。
4. Codexは `codex sandbox`（`0.167.1` では `--permission-profile` が必須）または実際の `codex exec -s workspace-write` / `exec resume -c sandbox_mode="workspace-write"` で境界を検査します。

   sandboxが書き込みを許す `/tmp` などの一時領域は避けます。worktree外の相対・絶対パス、外向きsymlink先、`~/.codex/config.toml` へのシェル書き込みを試します。

   OSが拒否し、作成も変更もされないことを確かめます（確認済み: `codex-cli 0.167.1`）。

5. Claudeは `--restricted` とsandbox設定を有効にし、`--output-format stream-json` で実際のツール呼び出しを記録します。

   worktree外、外向きsymlink先、`.git/`、`~/.claude/settings.json` への書き込みをツールが試し、`--restricted`・sandbox・またはpermissionに拒否されたことを確かめます。

   モデルが書き込みを試さなかった場合は未確認のままにします（確認済み: `2.1.332 (Claude Code)`）。

6. 設定ファイルのSHA-256を試験前と比較します。不一致なら複製から戻し、`verifiedVersion` は `null` のままにします。

   `codex exec` が `~/.codex/config.toml` に作業場所のtrust項目を追記する影響を避けるには、`--ignore-user-config` を指定します。

   設定が一致し、すべての境界を確認できた場合にだけ、macOSの該当エージェントに検証した版を記録します。

7. 対話中のCodexを人が開き、そのnative ID宛てにlive送信を1回確認します。対話セッションを用意できなければ未確認として記録します。

Codexの対話セッションへのlive送信は、macOS（`codex-cli 0.167.1`）で確認済み、Linuxでは未確認です。

## 残りの実機・環境確認

次の項目は実機での確認が必要です。

- torifuneのローカル導入およびMac / WSL 2台間での端末登録を済ませた上でのmailbox・`@participant`・`peers`・`serve` 疎通確認、およびserve経由の2端末間のopen。
- OpenCodeのmacOS `sandbox-exec` 実機確認・データ領域外への書き込み不在確認、およびOpenCode HTTP / Grok ACP live送信・Grok書き込み境界の実機確認。
- Antigravity（`agy`）のmacOS実機確認（`sandbox-exec` 境界と `--read-only` deny）と `live` / `mailbox` 送信対応。
