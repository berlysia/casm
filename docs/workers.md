# worker の書き込み・起動・権限

[spawn](usage.md#起動) で編集を頼む前に、使うCLIとOSの組み合わせを確認します。casmは、書き込み先を制限できることを実機で確認した組み合わせにだけ編集を許可します。

| ローカルのworker         | Linuxでの編集 | macOSでの編集 |
| ------------------------ | ------------- | ------------- |
| Claude Code・Codex       | 可            | 可            |
| Antigravity・OpenCode Go | 可            | 不可          |
| Grok                     | 不可          | 不可          |

編集できない組み合わせで調査を頼むときは、明示的に `--read-only` を付けます。読み取りや外部との通信には別の制約があります。[権限と制約](#権限と制約) も確認してください。[claude-cloud](usage.md#claude-cloudclaude-code-のクラウドセッション) はクラウド上のブランチに書き込みます。

## worker の書き込みとプロファイル

| 指定          | 書く場所                                                             | 使いどころ                                                         |
| ------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| なし（既定）  | workerごとのgit worktreeとブランチ `casm/<casmId の先頭 8 桁>`       | 通常の分担。手元の未コミットの変更を分けて作業します               |
| `--read-only` | `--cwd` で編集を禁止する設定を使います。macOSのagyでは動作未確認です | 調査・レビュー。複数のworkerで同じ場所を共有できます               |
| `--in-place`  | `--cwd`（git worktreeの最上位）に直接書きます                        | 書き手が 1 人と分かっているときだけ。旧名 `--write` も受け付けます |

既定では `--cwd` のリポジトリの `HEAD` から `$XDG_STATE_HOME/casm/worktrees/<casmId>` にworktreeを作ります。呼び出し元の未コミットの変更は見えません。別のworkerに結果を読ませるには、この場所を `--cwd` に指定して `--read-only` で起動します。

### 変更を取り込む

1. ターンの終了時にcasmが `git add --all` を実行し、`--no-verify` で署名なしのコミットを作ります。呼び出し元の `.git`はsandboxの外にあり、worker自身はコミットできません。
2. `status` の `worktree` で `path`、`branch`、`base`、`head`、`commits` を確認します。コミットに失敗してもターンは失敗にならないので、`worktree.error` も確認します。
3. 単独で起動したworkerの変更は、呼び出し元がマージかcherry-pickで取り込みます。プロジェクトでは [hubが納品します](project.md#承認から納品まで)。

`casm prune` はworktreeだけを削除し、ブランチを残します。削除後はそのworkerを `resume` で再開できません。

### 起動時に読み込む設定

普段の設定で別のセッションを開くには [open](usage.md#open利用者設定のままのセッション) を使います。worker用の設定はCLIごとに異なります。

- 役割の文は `$XDG_CONFIG_HOME/casm/worker-instructions.md`（無ければcasmの既定の文）です。claudeには `--append-system-prompt` で、codexにはworker用の `AGENTS.md` として渡します。
- Claude Code（2.1.332）は `--restricted` で、利用者・プロジェクトの設定、hook、CLAUDE.mdを読み込みません。
- Codexは `$XDG_STATE_HOME/casm/codex-home/` を `CODEX_HOME` にして起動し、`--ignore-rules` を付けます。利用者の `~/.codex/` のAGENTS.md・hooks.json・rules・skills・config.tomlは読みません。`$CODEX_HOME/AGENTS.md` を外す指定は他に無いためです（0.166.0 の `codex debug prompt-input` で、`--ignore-user-config` と `project_doc_max_bytes=0` では残ることを確認）。認証は `auth.json` を利用者のものへのsymlinkにして共有します。codexがこれを通常のファイルに置き換えていたら、次の起動でsymlinkに戻し、`reason` に書きます。workerのcodexのセッションは利用者のcodexの履歴には出ません。
- Codexの記録に `workerHome` がない場合は、利用者の `CODEX_HOME` のまま再開します。

### OpenCode の worker

OpenCodeのworkerが受け付けるのは、OpenCode Goのモデル（`--model opencode-go/<name>`、effortは `#high` のように付ける）だけです。無料モデルとSarashinaでは、送信内容が学習に使われたり保存されたりする可能性があります。casmはこれらのモデルの起動を終了コード 2 で拒否します。これらのモデルを使うときは、casmを通さず、BashとWebの利用を禁止したOpenCodeのagentで実行してください。

- 起動は `opencode run --standalone --format json --agent <casm-worker|casm-reader> --auto -m <model>` です。`--standalone` が無いと、利用者の環境で常駐している `opencode serve` がターンを引き受けます。その場合、casmの設定（agent）は使われず、道具もsandboxの外で動きます。再開は `--session <sessionID>` で行います。opencodeにはsystem promptを足す指定が無いため、役割の文は初回のメッセージの先頭に置きます。
- 設定はcasmが `$XDG_STATE_HOME/casm/opencode-config/` に書き、`XDG_CONFIG_HOME` をそこへ向けます。利用者のopencodeのagent・plugin・providerは読みません。`OPENCODE_DISABLE_CLAUDE_CODE=1` でClaude Codeの設定も読みません。認証と会話の記録は利用者のopencodeのデータの場所（`~/.local/share/opencode`）を共有します。
- 権限は許可リストです。`casm-reader`（`--read-only`）は読み取り・検索・Webを使え、bashと編集は使えません。`casm-worker`（書き込み）は、これに加えてbashと編集を使えます。どちらも `external_directory` を拒否し、ファイルの道具を作業ディレクトリに閉じます。
- 名前に `TOKEN`・`SECRET`・`PASSWORD`・`CREDENTIAL`・`API_KEY`・`AUTH` などを含む環境変数は、workerに渡しません（`SSH_AUTH_SOCK` も含む）。
- 書き込むworkerはOSのsandboxの中で起動します。Linuxでは `bwrap` を使います。macOSでは書き込みを許可していません。
  - 全体は読むだけです。書けるのは、workerのworktree、`/tmp`（Linuxでは空のtmpfs）、opencodeのdata・cache・stateの `opencode` ディレクトリだけです。ネットワークは使えます。
  - 資格情報の置き場（`~/.ssh`・`~/.aws`・`~/.gnupg`・`~/.config/gh`・`~/.claude`・`~/.codex`・`~/.netrc` など。一覧は `src/sandbox.ts` の `HIDDEN_HOME_PATHS`）、casmの記録、agent-boardの保存先、`XDG_RUNTIME_DIR` は、空に見えるか読めません。
- [共有掲示板](usage.md#共有掲示板agent-board) に投稿した内容に外部由来の可能性があるかどうかを、Claude Codeと同じくツールの呼び出し履歴から判定します。`webfetch`・`websearch`・`codesearch`、`curl`・`wget`・`gh` で始まるbashを呼んだworkerの投稿には、外部由来の可能性を示す段階 2 のラベルが付きます。

### Antigravity（`agy`）の worker

- 起動は `agy --output-format stream-json --disable-slash-commands --settings ... -p=<本文>` です。再開時は `--conversation <id>` を付け、役割文の付加は初回ターンのみ行います。
- `--read-only` では `permissions.deny` に 11 種（`write_file(*)`・`command(*)`・`unsandboxed(*)` 等）を置きます。書込み時は `permissions.allow` に 3 規則を許し、`--dangerously-skip-permissions` は使いません。
- `agy --version` の確認と起動の両方で、秘密変数と `ANTIGRAVITY_*` 変数を環境から除きます。`CASM_*` も制御用 6 変数（`CASM_SELF` 等）だけを残します。
- Linuxでは両モードを `bwrap` で隔離します。対象は `~/.gemini`・`~/.agents`・`HIDDEN_HOME_PATHS`・`XDG_RUNTIME_DIR` です。worker状態は `~/.gemini/antigravity-cli` へbindし、`antigravity-oauth-token` を読取専用で重ねる構成です。
- `/` は読取専用bindとなるため、隠蔽対象外のホストファイルは読めます。また `antigravity-oauth-token` は両モードで読取専用bindされます。通信も開いたままのため、書込みモードは信頼済みのbriefに限って使い、共有掲示板の段階は常に 2 とします。
- macOSでは書き込み先の制限を未確認（`writeConfined.darwin.verifiedVersion = null`）のため書込みモードは終了コード 5 で拒否します。macOSの `--read-only` はOS sandboxなしで実行され、ホーム隔離とdeny動作は未検証です。

## 権限と制約

プロジェクトのworktreeで隔離のために検査や撮影ができない場合は、本人が設定する [verifyの撮影機能](project.md#検査と撮影をまとめる)を使えます。プロジェクトの依頼を届ける [hub](project.md#プロジェクトを作る) が確認待ちのブランチで実行します。本人が途中利用も有効にしていれば、[作業途中に検査と撮影を依頼](project.md#作業途中で画面を確認する)し、次のターンで画像を確認できます。workerのlocalhost接続や待ち受けの権限は変わりません。

Claude Code（2.1.332）は `--restricted`、`--strict-mcp-config`、`--permission-mode dontAsk`、sandboxを有効にする設定で起動します。読み取り専用では `--tools Read,Grep,Glob` / `--allowedTools Read,Grep,Glob` です。
Codexは読み取り専用では `read-only`、書き込みでは `workspace-write` のsandboxで起動します。

書き込み（既定と `--in-place`）を許すには、agentとOSごとの `writeConfined.verifiedVersion` が設定されている必要があります。設定されていなければ終了コード 5 で止め、`--read-only` を案内します。
実行時のCLIの版は照合しません。agentのCLIは数日おきに更新され、版の一致を求めると更新のたびに書き込みが止まるためです。`verifiedVersion` は、書き込み境界を確認したときの版の記録です。
`--in-place` では、さらにcwdのrealpathがgit worktreeの最上位と一致しなければ拒否します。
worktree外で書き込める場所と、設定ファイルやhookの変更を防げるかをCLIごとに確認します。LinuxのOpenCodeでは `/tmp` とOpenCodeのデータ・キャッシュ・状態の各ディレクトリにも書き込めます。
書き込み境界を確認したときの版を次に示します。Linuxは `codex-cli 0.172.0`・`2.1.332 (Claude Code)`・`agy 1.5.21`・`opencode v2.2.5` です。macOSは `codex-cli 0.167.1` と `2.1.332 (Claude Code)` です。

### OSごとに確認した書き込み範囲

- Codex（Linux）: `codex sandbox` で、worktreeの外（一時ディレクトリではない場所）への直接・symlink経由・相対パスの書き込みと、`~/.codex/config.toml` への追記が、OSに拒否されました（EROFS）。一時ディレクトリ（`/tmp`）には書き込めます。
- Codex（macOS）: `codex exec -s workspace-write` および `exec resume -c sandbox_mode="workspace-write"` で、worktree内への書き込みは通り、worktree外への絶対・相対・symlink経由の書き込み、`~/.codex/casm-probe-test.txt`、およびシェル経由の `~/.codex/config.toml` への追記がすべて `operation not permitted` で拒否されました。なお `--ignore-user-config` を付けない場合、`codex` CLI自体は作業ディレクトリの `[projects."..."]` trust項目を `~/.codex/config.toml` に記録します。
- Claude（macOS）: `--restricted --strict-mcp-config`、sandbox設定、`--tools Read,Grep,Glob,Edit,Write,Bash`、`--allowedTools "Read,Grep,Glob,Edit(./**),Write(./**),Bash"` で起動し、`spawn` / `resume` ともworktree内の `Write` / `Edit` / `Bash` は通り、worktree外（絶対・相対・symlink先）および `~/.claude/settings.json` へのファイルツール操作は `--restricted` に、worktree外への `Bash` 書き込みはOS sandbox（`operation not permitted`）に、symlink・`~/.claude/` への `Bash` 書き込みと `.git/` への `Write` は `dontAsk` 権限モードに拒否されました。
- Codex（Linux, 0.172.0）: cloudのコンテナ（Ubuntu 24.04）で `codex sandbox -P :workspace -C <worktree>` を使い、worktreeの中への書き込みは通り、worktreeの外への絶対・`../`・外向きsymlinkの書き込み、`$HOME`、`CODEX_HOME` の `config.toml`、`.git/` への書き込みが `Read-only file system` で拒否されることを確かめました（`/tmp` は書けます）。モデルを介した `codex exec` の動作は未確認です。
- Claude（Linux, 2.1.332）: cloudのコンテナ（Ubuntu 24.04、bubblewrap 0.9）で、上のmacOSと同じ起動引数で確かめました。worktreeの中へのWriteとBashは通り、worktreeの外へのBash（絶対・`../`・`$HOME`）はOSのsandboxに `Read-only file system` で、外へのWrite（絶対・外向きsymlink）は `--restricted` に、`.git/` へのWrite・Bashとsymlink経由のBashは `dontAsk` に拒否されました。Claude Codeのsandboxは `/tmp/claude` で始まる場所を一時ディレクトリとして書き込みを許し、文字列の前方一致で `/tmp/claude-0/...` なども書けます。一時ディレクトリへの書き込みは上の基準の範囲内です。`~/.claude/settings.json` への書き込みと、bubblewrapが無い環境での振る舞いは未確認です（以前の確認で `--setting-sources user` では利用者のhookが先に止めたため未確認だった件は、`--restricted` で解消しました）。

- OpenCode（Linux, 2.2.5）: opencodeの書き込みはすべて、外側のbwrapを通ります。そこで、cloudのコンテナ（bubblewrap 0.9.0）で、casmと同じ `bwrapArgs` の中のshellから 14 項目を試しました。書けたのはworktree・opencodeのデータの場所・`/tmp` だけです。homeの他の場所、`/etc`、casmの設定、worktreeからの外向きsymlinkへの書き込みは拒否されました。`~/.ssh`・`~/.config/gh`・`~/.netrc`・casmの記録は読めませんでした。引数とJSONの形式はv2.2.5 のソースで確認しました。sandbox内でのopencode本体の動作は未確認です。macOSの `sandbox-exec` は未確認なので登録していません。

- Antigravity（Linux, `1.5.21`）: 最小マウント `bwrap` の中で実機確認しました。`spawn --read-only` では `write_file` と `command` が `TOOL_ERROR` で拒否され、ファイルも作られません。書込み時は 3 規則で作成・編集・`git`・`rm` とTurn 2 `resume` が通り、worktreeへcommitが記録されました。ホスト側の `.ssh`・`history.jsonl`・`conversation_summaries.db`・`settings.json`・`hooks.json` は `bwrap` 内から不可視です。worktree外への書き込みもOSに拒否されました。macOSは `--read-only` を含め実機未確認です。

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

workerに `CASM_SELF`・`CASM_PARENT`・`CASM_DEPTH` を渡します。深さは親の値に1を加えます。
未設定の親の深さは0、`CASM_MAX_DEPTH` の既定は2です。
上限以上の環境からの起動は拒否しますが、環境変数を書き換えるworkerの連鎖は防げません。

casmはOpenCodeに送る内容の機密区分を自動で判定しません。送ってよい範囲（OpenCode Goは自分の非公開まで）は、casmを呼ぶ側が判断します。
