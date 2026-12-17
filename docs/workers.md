# workerの書き込み・起動・権限

[spawn](usage.md#起動) で編集を頼む前に、使うCLIとOSの組み合わせを確認します。casmは、書き込み先を制限できることを実機で確認した組み合わせにだけ編集を許可します。

| ローカルのworker         | Linuxでの編集 | macOSでの編集 |
| ------------------------ | ------------- | ------------- |
| Claude Code・Codex       | 可            | 可            |
| Antigravity              | 可            | 1.5.32 の専用 worktree のみ |
| OpenCode Go              | 可            | 不可          |
| Grok                     | 不可          | 不可          |

編集できない組み合わせで調査を頼むときは、明示的に `--read-only` を付けます。読み取りや外部との通信には別の制約があります。[権限と制約](#権限と制約) も確認してください。

[claude-cloud](usage.md#claude-cloudclaude-codeのクラウドセッション) はクラウド上のブランチに書き込みます。

## workerの書き込みとプロファイル

| 指定          | 書く場所                                                             | 使いどころ                                                       |
| ------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| なし（既定）  | workerごとのgit worktreeとブランチ `casm/<casmId の先頭 8 桁>`       | 通常の分担。手元の未コミットの変更を分けて作業します             |
| `--read-only` | `--cwd` で編集を禁止する設定を使います。 | 調査・レビュー。複数のworkerで同じ場所を共有できます             |
| `--in-place`  | `--cwd`（git worktreeの最上位）に直接書きます                        | 書き手が1人と分かっているときだけ。旧名 `--write` も受け付けます |

既定では `--cwd` のリポジトリの `HEAD` から `$XDG_STATE_HOME/casm/worktrees/<casmId>` にworktreeを作ります。呼び出し元の未コミットの変更は見えません。

別のworkerに結果を読ませるには、この場所を `--cwd` に指定して `--read-only` で起動します。

### 変更を取り込む

1. ターンの終了時にcasmが `git add --all` を実行し、`--no-verify` で署名なしのコミットを作ります。呼び出し元の `.git`はsandboxの外にあり、worker自身はコミットできません。
2. `status` の `worktree` で `path`、`branch`、`base`、`head`、`commits` を確認します。コミットに失敗してもターンは失敗にならないので、`worktree.error` も確認します。
3. 単独で起動したworkerの変更は、呼び出し元がマージかcherry-pickで取り込みます。プロジェクトでは [hubが納品します](project.md#承認から納品まで)。

`casm prune` はworktreeだけを削除し、ブランチを残します。削除後はそのworkerを `resume` で再開できません。

### 起動時に読み込む設定

普段の設定で別のセッションを開くには [open](usage.md#open利用者設定のままのセッション) を使います。worker用の設定はCLIごとに異なります。

- 役割の文は `$XDG_CONFIG_HOME/casm/worker-instructions.md`（無ければcasmの既定の文）です。claudeには `--append-system-prompt` で、codexにはworker用の `AGENTS.md` として渡します。
- Claude Code（2.1.332）: `--restricted` で利用者・プロジェクト設定、hook、CLAUDE.mdを読み込みません。
- Codex: `$XDG_STATE_HOME/casm/codex-home/` を `CODEX_HOME` にして `--ignore-rules` 付きで起動し、利用者の `~/.codex/`（AGENTS.md・hooks.json・rules・skills・config.toml）を読みません。
  - 専用の `CODEX_HOME` を使うのは、`--ignore-user-config` と `project_doc_max_bytes=0` でも `$CODEX_HOME/AGENTS.md` が読み込まれるためです。Codex 0.166.0の `codex debug prompt-input` で確認しました。
  - `auth.json` は利用者ファイルへのsymlinkで共有し、通常ファイルへ置き換わっていたら次回起動で戻して `reason` に記します。履歴は利用者のcodexに出ません。
  - 旧版の `workerHome` がないレコードは利用者の `CODEX_HOME` のまま再開します。

### OpenCodeのworker

OpenCodeのworkerが受け付けるのは、OpenCode Goのモデル（`--model opencode-go/<name>`、effortは `#high` のように付ける）だけです。

無料モデルとSarashinaでは、送信内容が学習に使われたり保存されたりする可能性があります。casmはこれらのモデルの起動を終了コード2で拒否します。

これらのモデルを使うときは、casmを通さず、BashとWebの利用を禁止したOpenCodeのagentで実行してください。

- 起動は `opencode run --standalone --format json --agent <casm-worker|casm-reader> --auto -m <model>` です。
- `--standalone` が無いと、利用者の環境で常駐している `opencode serve` がターンを引き受けます。その場合、casmの設定（agent）は使われず、道具もsandboxの外で動きます。
- 再開は `--session <sessionID>` で行います。opencodeにはsystem promptを足す指定が無いため、役割の文は初回のメッセージの先頭に置きます。
- 設定はcasmが `$XDG_STATE_HOME/casm/opencode-config/` に書き、`XDG_CONFIG_HOME` をそこへ向けます。利用者のopencodeのagent・plugin・providerは読みません。
- `OPENCODE_DISABLE_CLAUDE_CODE=1` でClaude Codeの設定も読みません。認証と会話の記録は利用者のopencodeのデータの場所（`~/.local/share/opencode`）を共有します。
- 権限は許可リストです。`casm-reader`（`--read-only`）は読み取り・検索・Webを使え、bashと編集は使えません。`casm-worker`（書き込み）は、これに加えてbashと編集を使えます。
- どちらも `external_directory` を拒否し、ファイルの道具を作業ディレクトリに閉じます。
- 名前に `TOKEN`・`SECRET`・`PASSWORD`・`CREDENTIAL`・`API_KEY`・`AUTH` などを含む環境変数は、workerに渡しません（`SSH_AUTH_SOCK` も含む）。
- 書き込むworkerはOSのsandboxの中で起動します。Linuxでは `bwrap` を使います。macOSでは書き込みを許可していません。
  - 全体は読むだけです。書けるのは、workerのworktree、`/tmp`（Linuxでは空のtmpfs）、opencodeのdata・cache・stateの `opencode` ディレクトリだけです。ネットワークは使えます。
  - 資格情報の置き場（`~/.ssh`・`~/.aws`・`~/.gnupg`・`~/.config/gh`・`~/.claude`・`~/.codex`・`~/.netrc` など）、casmの記録、agent-boardの保存先、`XDG_RUNTIME_DIR` は、空に見えるか読めません。対象は `src/sandbox.ts` の `HIDDEN_HOME_PATHS` を参照してください。
- Claude Codeと同じく、ツールの履歴で[共有掲示板の投稿を判定](usage.md#投稿が段階2になる条件)します。`webfetch`・`websearch`・`codesearch` やbashでの `curl`・`wget`・`gh` の呼び出し以降は段階2です。

### Antigravity（`agy`）のworker

- 起動は `agy --output-format stream-json --disable-slash-commands --settings ... -p=<本文>` です。再開時は `--conversation <id>` を付け、役割文の付加は初回ターンのみ行います。
- `--read-only` では `permissions.deny` に11種（`write_file(*)`・`command(*)`・`unsandboxed(*)` 等）を置きます。
- 書き込み時は `permissions.allow` に3規則を渡し、`--dangerously-skip-permissions` は使いません。
- `agy --version` の確認と起動の両方で、秘密変数と `ANTIGRAVITY_*` 変数を環境から除きます。`CASM_*` も制御用6変数（`CASM_SELF` 等）だけを残します。
- Linuxでは両モードを `bwrap` で隔離します。対象は `~/.gemini`・`~/.agents`・`HIDDEN_HOME_PATHS`・`XDG_RUNTIME_DIR` です。
- worker状態は `~/.gemini/antigravity-cli` へbindし、`antigravity-oauth-token` を読取専用で重ねる構成です。
- `/` は読取専用bindとなるため、隠蔽対象外のホストファイルは読めます。また `antigravity-oauth-token` は両モードで読取専用bindされます。通信も可能なので、書き込みは信頼できる依頼に限ります。[共有掲示板の判定条件](usage.md#投稿が段階2になる条件)はツールごとに異なります。
- macOS で編集できるのは、`agy --version` が正常終了して `1.5.32` を返したときの専用 worktree だけです。`--in-place`（旧名 `--write`）、版の不一致、版の取得失敗では読み取り専用で起動します。再開時も照合します。読み取り専用に切り替わった会話では、後から版が一致しても編集を再開しません。
- macOS で書き込みを依頼した場合、子プロセスも Seatbelt で隔離します。読み取り専用に切り替わると、作業場への書き込みを禁止します。担当専用の HOME とその中の一時領域には、会話の保存などのために書き込めます。
- 元の agy 認証ファイルは書き換えられませんが、子プロセスもその内容を読み取れます。読み取った値を出力に含めたり、書き込める通常のファイルに複製したり、外部に送信したりできるため、信頼できる依頼に限ります。
- macOSの `--read-only` はOS sandboxなしで実行され、ホームは隔離されません。

## 権限と制約

プロジェクトのworktreeで隔離のために検査や撮影ができない場合は、本人が設定する [verifyの撮影機能](project.md#検査と撮影をまとめる)を使えます。

- プロジェクトの依頼を届ける [hub](project.md#プロジェクトを作る) が確認待ちのブランチで実行します。本人が途中利用も有効にしていれば、[作業途中に検査と撮影を依頼](project.md#作業途中で画面を確認する)し、次のターンで画像を確認できます。
- workerのlocalhost接続や待ち受けの権限は変わりません。

### CLIごとの隔離と書き込み条件

Claude Code（2.1.332）は `--restricted`、`--strict-mcp-config`、`--permission-mode dontAsk`、sandboxを有効にする設定で起動します。

読み取り専用では `--tools Read,Grep,Glob` / `--allowedTools Read,Grep,Glob` です。
Codexは読み取り専用では `read-only`、書き込みでは `workspace-write` のsandboxで起動します。

- 既定と `--in-place` ではagent・OSごとに `writeConfined.verifiedVersion` が必要です。未設定なら終了コード5で止め、`--read-only` を案内します。`--in-place` はcwdのrealpathとgit worktreeの最上位の一致も必要です。
- `verifiedVersion` は境界を確かめた版です。実行時の版と照合するのは macOS の agy だけです。
- CLIごとにworktree外への書き込みと設定・hookの保護を確認します。LinuxのOpenCodeは `/tmp` と専用のデータ・キャッシュ・状態ディレクトリにも書き込めます。

Linuxで確認した版は `codex-cli 0.172.0`・`2.1.332 (Claude Code)`・`agy 1.5.21`・`opencode v2.2.5` です。

macOSは `codex-cli 0.167.1`・`2.1.332 (Claude Code)`・`agy 1.5.32` です。

### OSごとに確認した書き込み範囲

| Codexの環境                                                                                 | worktree外への書き込み                                                                                                                                                 |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux（`codex sandbox`）                                                                    | 直接・symlink・相対パスと `~/.codex/config.toml` への追記はEROFS。一時ディレクトリ（`/tmp`）には書き込み可                                                             |
| macOS（`codex exec -s workspace-write` と `exec resume -c sandbox_mode="workspace-write"`） | 絶対・相対・symlink経由、`~/.codex/casm-probe-test.txt`、シェルからの `~/.codex/config.toml` への追記は `operation not permitted`。worktree内は成功                    |
| Linux 0.172.0（cloudのUbuntu 24.04、`codex sandbox -P :workspace -C <worktree>`）           | 絶対・`../`・外向きsymlink、`$HOME`、`CODEX_HOME` の `config.toml`、`.git/` は `Read-only file system`。worktree内と `/tmp` は成功。モデル経由の `codex exec` は未確認 |

macOSで `--ignore-user-config` を省くと、`codex` CLI自体は作業ディレクトリの `[projects."..."]` trust項目を `~/.codex/config.toml` に記録します。

#### Claudeの書き込み

両OSともsandboxを設定し、`--restricted --strict-mcp-config`、`--tools Read,Grep,Glob,Edit,Write,Bash`、`--allowedTools "Read,Grep,Glob,Edit(./**),Write(./**),Bash"` で起動しました。

| 操作・制約            | macOS（`spawn`・`resume`）                                                 | Linux（2.1.332、cloudのUbuntu 24.04、bubblewrap 0.9）                 |
| --------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| worktree内で成功      | `Write`・`Edit`・`Bash`                                                    | Write・Bash                                                           |
| `--restricted` が拒否 | 外部（絶対・相対・symlink先）と `~/.claude/settings.json` へのファイル操作 | 外部へのWrite（絶対・外向きsymlink）                                  |
| OSが拒否              | 外部へのBash書き込み（`operation not permitted`）                          | 外部へのBash書き込み（絶対・`../`・`$HOME`、`Read-only file system`） |
| `dontAsk` が拒否      | symlink・`~/.claude/` へのBash書き込み、`.git/` へのWrite                  | `.git/` へのWrite・Bash、symlink経由のBash                            |

Linuxでは `/tmp/claude` で始まるパス（`/tmp/claude-0/...` など）を一時領域として書き込めます。上記の基準内です。

`--restricted` で `--setting-sources user` 時の利用者hookによる停止は解消しました。`~/.claude/settings.json` への書き込みとbubblewrapなしの動作は未確認です。

#### OpenCodeとAntigravity

- OpenCode（Linux, 2.2.5）: opencodeの書き込みはすべて、外側のbwrapを通ります。そこで、cloudのコンテナ（bubblewrap 0.9.0）で、casmと同じ `bwrapArgs` の中のshellから14項目を試しました。
- 書けたのはworktree・opencodeのデータの場所・`/tmp` だけです。homeの他の場所、`/etc`、casmの設定、worktreeからの外向きsymlinkへの書き込みは拒否されました。
- `~/.ssh`・`~/.config/gh`・`~/.netrc`・casmの記録は読めませんでした。引数とJSONの形式はv2.2.5のソースで確認しました。sandbox内でのopencode本体の動作は未確認です。
- macOSの `sandbox-exec` は未確認なので登録していません。

- Antigravity（Linux, `1.5.21`）: 最小マウント `bwrap` の中で実機確認しました。
- `spawn --read-only` では `write_file` と `command` が `TOOL_ERROR` で拒否され、ファイルも作られません。
- 書込み時は3規則で作成・編集・`git`・`rm` とTurn 2 `resume` が通り、worktreeへcommitが記録されました。
- ホスト側の `.ssh`・`history.jsonl`・`conversation_summaries.db`・`settings.json`・`hooks.json` は `bwrap` 内から不可視です。worktree外への書き込みもOSに拒否されました。
- Antigravity（macOS、`1.5.32`）では、[隔離と実認証の検査](agy-darwin.md)で作業場の外への書き込み拒否、quipu の実行、初回と再開、認証期限後の再開を確認しました。認証の更新元は未確認です。

### 読み取りと外部通信の制約

casmはclaude・codexの外側にsandboxを重ねません。それらの読み取り範囲は、各CLIのsandboxが許す範囲に及びます。
workerがworktree外の秘密を読み、結果やproviderに渡すことはcasmでは防げません。

CLIによっては自身の保存先への書き込みを許し、設定まで変更できる場合があります。
特にGrokの `~/.grok` への書き込みは、後の起動の権限を変える危険があるため、未確認の組み合わせに書き込みを許しません。

### 実行期限と子プロセス

workerは専用プロセスグループで動きます。既定の実行期限は1800秒です。
期限を超えるとグループへSIGTERMを送り、既定で5秒後にSIGKILLを送り、`failed`・`timeout` にします。

書き込みを有効にしたworkerがtimeoutしても、それまでの変更はworktreeに残ります。
その場合は `reason` にも変更が残る旨を含めます。CLIのエラーは再試行せず、stderrの末尾2000文字を理由として保存します。

### workerの入れ子の上限

workerに `CASM_SELF`・`CASM_PARENT`・`CASM_DEPTH` を渡します。深さは親の値に1を加えます。
未設定の親の深さは0、`CASM_MAX_DEPTH` の既定は2です。
上限以上の環境からの起動は拒否しますが、環境変数を書き換えるworkerの連鎖は防げません。

### OpenCodeに送る情報

casmはOpenCodeに送る内容の機密区分を自動で判定しません。送ってよい範囲（OpenCode Goは自分の非公開まで）は、casmを呼ぶ側が判断します。
