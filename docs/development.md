# 開発と実機確認

[README の手順](../README.md#まずは読み取り専用で試す) で依存パッケージを導入し、リポジトリのルートでコマンドを実行します。

- CLI の変更は、下の型検査とテストで確認します。macOS で `ps` が使えない場合は [sandbox 用の手順](#macos-の-sandbox-で対象を絞ってテストする) を使います。
- Web UI の変更をプロジェクトの検査に組み込むには、[画面の検査と撮影](verify-ui.md) を設定します。
- worker の書き込み権限を変更するときは、[実機で確認した範囲](workers.md#権限と制約) と照らし合わせます。

## 開発時の確認

```sh
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test
```

書式を自動修正するには `pnpm run format` を使います。

`pnpm run test` は全テストファイルを、`node --test` の既定どおりコア数に近い数ずつ並列で走らせ、ホストに大きな負荷をかけます。casm のスレッドでテストするときは、全件の実行を避け、変更に関係するテストファイルだけを指定します（[project.md の検査のタイミングと結果](project.md#検査のタイミングと結果)）。

テストは `node:test` と偽 CLI を使います。HOME・XDG_STATE_HOME・PATH は一時ディレクトリに隔離します。
実際の Claude / Codex、実際の設定・状態には触れません。出力を読み取るテストでは、合成データのほか、実際の CLI の出力を記録したデータも使います。
CI は Ubuntu と macOS で固定した lockfile から導入し、型検査・lint・テストを実行します。

次の環境変数は、テストで待ち時間を短くするために使います。指定値は正のミリ秒です。

| 変数                     | 未設定時                                         |
| ------------------------ | ------------------------------------------------ |
| `CASM_WORKER_TIMEOUT_MS` | `--timeout` の秒数を使います。既定は1800秒です。 |
| `CASM_KILL_GRACE_MS`     | SIGTERM から SIGKILL まで5000ミリ秒待ちます。    |
| `CASM_SEND_TIMEOUT_MS`   | live 送信を10000ミリ秒待ちます。                 |

### macOS の sandbox で対象を絞ってテストする

次の例は依存を導入していない作業場所でも実行できます。先にロックの競合と回収を実際の子プロセスで確かめます。

```sh
node --test --test-name-pattern='lock|live owner' test/state.test.ts test/project-watch.test.ts
node --import ./test/sandbox-process.ts --test --test-timeout=60000 test/project-verify.test.ts test/project-auto-policy.test.ts test/project-reroute.test.ts
```

一時領域は git の管理外に置きます。シェルの `$TMPDIR`（sandbox が書き込みを許す一時ディレクトリ）をそのまま使い、作業場所の中（`$PWD/.tmp` など）を `TMPDIR` に指定しないでください。テストは一時領域で git を動かします。git は親ディレクトリをたどってリポジトリを探すので、一時領域が作業場所の中にあると、テストの git 操作が作業場所のリポジトリに届き、作業ブランチにテスト用のコミットやブランチができることがあります。

2 番目のコマンドは、macOS が `/bin/ps` の起動を拒んだ場合だけ、偽の worker などの開始時刻と状態を調べる呼び出しをモックに差し替えます。PID の存在を確認し、同じ PID には同じ開始時刻を返します。PID の再利用やゾンビは区別できません。プロセスの識別や停止を検証するテスト、ホスト検査、実際のセッションにはこのモックを使いません。

- モックは hub や偽の worker を起動するテストに使います。ロックやプロセスの識別・停止を確かめるテスト（1 番目の例）はモックなしで走らせます。
- hub を起動するテストは長いので、`--test-timeout=60000` を付けます（`pnpm run test` と同じ値です）。
- `/bin/ps` が拒まれているのにモックを読み込まずに走らせると、`test/helpers.ts` の `sandbox()` が `casm test: ps is denied in this sandbox; run with node --import ./test/sandbox-process.ts --test …` と 1 行出して、そのテストファイルを止めます。モックなしで走らせるテストは `sandbox()` や `projectBox()` に `{ ps: "optional" }` を渡します。
- `test/open-agy*.test.ts` は、モックが覆わない `ps -axo`（`test/fake-agy-stream.ts` の `processesMatching`）を呼びます。そのため sandbox では `--import` を付けても失敗します。これらのテストはホストで走らせます。

### 処理の進捗を標準エラーに出す

時間のかかるコマンドでは、何を待っているのかが端末から分かるようにします。

- 標準出力は機械向けの出力（JSON、`follow` の JSON 行など）だけにします。人向けの行は標準エラーに出します。
- 約 1 秒より長く動く・待つ可能性のあるコマンドは、待ち始める前に「何を、どれだけ待つか」を、状態が変わるたびにその変化を、`src/progress.ts` の `progress()`（常駐するものは時刻つきの `stamped()`）で 1 行ずつ出します。止まるときも「止める」「止まった」を出します。
- `casm --help` に載るコマンドとサブコマンドは、すべて `src/progress.ts` の `LIVENESS` に `"announces"`（上の行を出す）か `"instant"`（すぐ返る）で登録します。新しいコマンドを足すと、登録するまで `test/progress.test.ts` が失敗します。`"announces"` にしたコマンドには、標準エラーの行と標準出力の機械向け出力を確かめるテストを足します。

### Mac での実機確認

1. まず上記の型検査・lint・テストを Mac で実行します。
2. 一時ディレクトリ配下に使い捨ての git worktree を用意します。Claude と Codex の設定ファイルを複製し、`shasum -a 256` で元の値を記録します。
3. 各 CLI の正確な `--version` を記録します。固定の試験文で spawn と resume を実行し、出力を確認します。fixture に保存する前に、session ID 以外の個人情報がないか確認します。
4. Codex は `codex sandbox`（`0.167.1` では `--permission-profile` が必須）または実際の `codex exec -s workspace-write` / `exec resume -c sandbox_mode="workspace-write"` で境界を検査します。worktree の外の相対・絶対パス、外向き symlink の先（試験先は `/tmp` などの一時ディレクトリではない場所に置きます。一時ディレクトリへの書き込みは sandbox が許します）、`~/.codex/config.toml` へのシェル書き込みが OS に拒否され、対象が作成も変更もされないことを確認します（確認済み: `codex-cli 0.167.1`）。
5. Claude は `--restricted` と sandbox 設定を有効にし、`--output-format stream-json` で実際のツール呼び出しを記録します。worktree 外、外向き symlink 先、`.git/`、`~/.claude/settings.json` への書き込みをツールが試し、`--restricted`・sandbox・または permission に拒否されたことを確かめます。モデルが書き込みを試さなかった場合は未確認のままにします（確認済み: `2.1.332 (Claude Code)`）。
6. 設定ファイルの SHA-256 が試験前と一致するか確認します。一致しなければ複製から戻し、`verifiedVersion` は null のままにします（なお `codex exec` は `--ignore-user-config` なしだと作業ディレクトリの `[projects."..."]` trust 項目を `~/.codex/config.toml` に追記するため、確認後に複製から戻します）。すべての境界を確認した場合だけ、macOS の該当 agent に確認したバージョン文字列を記録します。
7. 対話中の Codex を人が開き、その native ID 宛てに live 送信を1回確認します。対話セッションを用意できなければ未確認として記録します。

Codex の対話セッションへの live 送信は、macOS（`codex-cli 0.167.1`）で確認済み、Linux では未確認です。

## 残りの実機・環境確認

次の項目は実機での確認が必要です。

- torifune のローカル導入（`pnpm run setup`）および Mac / WSL 2 台間での端末登録を済ませた上での mailbox・`@participant`・`peers`・`serve` 疎通確認、および serve 経由の 2 端末間の open。
- OpenCode の macOS `sandbox-exec` 実機確認・データ領域外への書き込み不在確認、および OpenCode HTTP / Grok ACP live 送信・Grok 書き込み境界の実機確認。
- Antigravity（`agy`）の macOS 実機確認（`sandbox-exec` 境界と `--read-only` deny）と `live` / `mailbox` 送信対応。
