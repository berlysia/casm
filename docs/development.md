# 開発と実機確認

[READMEの手順](../README.md#まずは読み取り専用で試す) で依存パッケージを導入し、リポジトリのルートでコマンドを実行します。

| 確認したい変更                      | 参照先                                                          |
| ----------------------------------- | --------------------------------------------------------------- |
| CLIの動作                           | [開発時の確認](#開発時の確認)                                   |
| macOSで `ps` が使えない環境での動作 | [sandboxでのテスト](#macos-の-sandbox-で対象を絞ってテストする) |
| Web UIの表示                        | [画面の検査と撮影](verify-ui.md)                                |
| workerの権限                        | [実機で確認した範囲](workers.md#権限と制約)                     |

casmのスレッドでは変更に関係するテストファイルだけを指定します。全件を実行できるのは [60秒以内に終わると分かっている場合](project.md#検査のタイミングと結果) だけです。

## 開発時の確認

```sh
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test
```

書式を自動修正するには `pnpm run format` を使います。

全件を実行する `pnpm run test` は、CPUのコア数に近い数のファイルを並行して処理します。

テストは `node:test` と偽のCLIを使い、`HOME`・`XDG_STATE_HOME`・`PATH` を一時ディレクトリに隔離します。実際のClaude CodeやCodex、利用者の設定や状態には触れません。出力の解析には合成データとCLI出力の記録を使います。CIはUbuntuとmacOSでlockfileを固定して依存を導入し、型検査・lint・テストを実行します。

次の環境変数は、テストで待ち時間を短くするために使います。指定値は正のミリ秒です。

| 変数                     | 未設定時                                                             |
| ------------------------ | -------------------------------------------------------------------- |
| `CASM_WORKER_TIMEOUT_MS` | `--timeout` の秒数を使います。既定は1800秒です。                     |
| `CASM_KILL_GRACE_MS`     | SIGTERMからSIGKILLまで5000ミリ秒待ちます。                           |
| `CASM_SEND_TIMEOUT_MS`   | 通常のlive送信は10000ミリ秒、`open agy` の応答は5000ミリ秒待ちます。 |

### macOS の sandbox で対象を絞ってテストする

次の例は依存を導入していない作業場所でも実行できます。先にロックの競合と回収を実際の子プロセスで確かめます。

```sh
node --test --test-name-pattern='lock|live owner' test/state.test.ts test/project-watch.test.ts
node --import ./test/sandbox-process.ts --test --test-timeout=60000 test/project-verify.test.ts test/project-auto-policy.test.ts test/project-reroute.test.ts
```

一時領域にはシェルの `$TMPDIR` を使い、Gitの管理外に置きます。worktree内の `$PWD/.tmp` などを指定すると、Gitが親ディレクトリをたどり、作業リポジトリにテスト用のコミットやブランチを作るおそれがあります。

2 番目のコマンドは、macOSが `/bin/ps` の起動を拒んだ場合だけ、偽のworkerなどの開始時刻と状態を調べる呼び出しをモックに差し替えます。PIDの存在を確認し、同じPIDには同じ開始時刻を返します。PIDの再利用やゾンビは区別できません。プロセスの識別や停止を検証するテスト、ホスト検査、実際のセッションにはこのモックを使いません。

- モックはhubや偽のworkerを起動するテストに使います。ロックやプロセスの識別・停止を確かめるテスト（1 番目の例）はモックなしで走らせます。
- hubを起動するテストは長いので、`--test-timeout=60000` を付けます（`pnpm run test` と同じ値です）。
- `/bin/ps` が拒まれているのにモックを読み込まずに走らせると、`test/helpers.ts` の `sandbox()` が `casm test: ps is denied in this sandbox; run with node --import ./test/sandbox-process.ts --test …` と 1 行出して、そのテストファイルを止めます。モックなしで走らせるテストは `sandbox()` や `projectBox()` に `{ ps: "optional" }` を渡します。
- `test/open-agy*.test.ts` は、モックが覆わない `ps -axo`（`test/fake-agy-stream.ts` の `processesMatching`）を呼びます。そのためsandboxでは `--import` を付けても失敗します。これらのテストはホストで走らせます。

### 処理の進捗を標準エラーに出す

時間のかかるコマンドでは、何を待っているのかが端末から分かるようにします。

- 標準出力は機械向けの出力（JSON、`follow` のJSON行など）だけにします。人向けの行は標準エラーに出します。
- 約 1 秒より長く動く・待つ可能性のあるコマンドは、待ち始める前に「何を、どれだけ待つか」を、状態が変わるたびにその変化を、`src/progress.ts` の `progress()`（常駐するものは時刻つきの `stamped()`）で 1 行ずつ出します。止まるときも「止める」「止まった」を出します。
- `casm --help` に載るコマンドとサブコマンドは、すべて `src/progress.ts` の `LIVENESS` に `"announces"`（上の行を出す）か `"instant"`（すぐ返る）で登録します。新しいコマンドを足すと、登録するまで `test/progress.test.ts` が失敗します。`"announces"` にしたコマンドには、標準エラーの行と標準出力の機械向け出力を確かめるテストを足します。

### Mac での実機確認

1. Macで型検査とlintを実行し、変更に関係するテストをモックなしで走らせます。
2. 一時ディレクトリ配下に使い捨てのgit worktreeを用意します。ClaudeとCodexの設定ファイルを複製し、`shasum -a 256` で元の値を記録します。
3. 各CLIの正確な `--version` を記録します。固定の試験文でspawnとresumeを実行し、出力を確認します。fixtureに保存する前に、session ID以外の個人情報がないか確認します。
4. Codexは `codex sandbox`（`0.167.1` では `--permission-profile` が必須）または実際の `codex exec -s workspace-write` / `exec resume -c sandbox_mode="workspace-write"` で境界を検査します。worktreeの外の相対・絶対パス、外向きsymlinkの先（試験先は `/tmp` などの一時ディレクトリではない場所に置きます。一時ディレクトリへの書き込みはsandboxが許します）、`~/.codex/config.toml` へのシェル書き込みがOSに拒否され、対象が作成も変更もされないことを確認します（確認済み: `codex-cli 0.167.1`）。
5. Claudeは `--restricted` とsandbox設定を有効にし、`--output-format stream-json` で実際のツール呼び出しを記録します。worktree外、外向きsymlink先、`.git/`、`~/.claude/settings.json` への書き込みをツールが試し、`--restricted`・sandbox・またはpermissionに拒否されたことを確かめます。モデルが書き込みを試さなかった場合は未確認のままにします（確認済み: `2.1.332 (Claude Code)`）。
6. 設定ファイルのSHA-256を試験前と比較します。不一致なら複製から戻し、`verifiedVersion` は `null` のままにします。`codex exec` が `~/.codex/config.toml` に作業場所のtrust項目を追記する影響を避けるには、`--ignore-user-config` を指定します。設定が一致し、すべての境界を確認できた場合にだけ、macOSの該当エージェントに検証した版を記録します。
7. 対話中のCodexを人が開き、そのnative ID宛てにlive送信を1回確認します。対話セッションを用意できなければ未確認として記録します。

Codexの対話セッションへのlive送信は、macOS（`codex-cli 0.167.1`）で確認済み、Linuxでは未確認です。

## 残りの実機・環境確認

次の項目は実機での確認が必要です。

- torifuneのローカル導入およびMac / WSL 2 台間での端末登録を済ませた上でのmailbox・`@participant`・`peers`・`serve` 疎通確認、およびserve経由の 2 端末間のopen。
- OpenCodeのmacOS `sandbox-exec` 実機確認・データ領域外への書き込み不在確認、およびOpenCode HTTP / Grok ACP live送信・Grok書き込み境界の実機確認。
- Antigravity（`agy`）のmacOS実機確認（`sandbox-exec` 境界と `--read-only` deny）と `live` / `mailbox` 送信対応。
