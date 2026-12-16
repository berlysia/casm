# worker の書き込み・起動・権限

[spawn](usage.md#起動) で編集を頼む前に、使う CLI と OS の組み合わせを確認します。casm は、書き込み先を制限できることを実機で確認した組み合わせにだけ編集を許可します。

| ローカルの worker        | Linux での編集 | macOS での編集 |
| ------------------------ | -------------- | -------------- |
| Claude Code・Codex       | 可             | 可             |
| Antigravity・OpenCode Go | 可             | 不可           |
| Grok                     | 不可           | 不可           |

編集できない組み合わせで調査を頼むときは、明示的に `--read-only` を付けます。読み取りや外部との通信には別の制約があります。[権限と制約](#権限と制約) も確認してください。[claude-cloud](usage.md#claude-cloudclaude-code-のクラウドセッション) はクラウド上のブランチに書き込みます。

## worker の書き込みとプロファイル

worker の書き込みは次の 3 つから選びます。

| 指定          | 書く場所                                                          | 使いどころ                                                         |
| ------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| なし（既定）  | worker ごとの git worktree とブランチ `casm/<casmId の先頭 8 桁>` | 通常の分担。手元の未コミットの変更を分けて作業します               |
| `--read-only` | 書きません。`--cwd` をそのまま読みます                            | 調査・レビュー。複数の worker で同じ場所を共有できます             |
| `--in-place`  | `--cwd`（git worktree の最上位）に直接書きます                    | 書き手が 1 人と分かっているときだけ。旧名 `--write` も受け付けます |

- 既定では、`--cwd` の repository の `HEAD` から `$XDG_STATE_HOME/casm/worktrees/<casmId>` に worktree を作り、そこで worker を起動します。呼び出し元の未 commit の変更は worker に見えません。
- worker は commit できません（worktree の git の情報は呼び出し元の `.git` にあり、sandbox の外です）。そこで casm がターンの終わりごとに変更を `git add --all` し、`--no-verify`・署名なしで commit します。`status` の `worktree` に `path`・`branch`・`base`・`head`・`commits` が出ます。呼び出し元はこのブランチを merge か cherry-pick で取り込みます。commit に失敗したときは `worktree.error` に理由を残し、ターンは失敗にしません。
- 書いた worker の結果を別の worker に読ませるときは、その worktree を `--cwd` に渡して `--read-only` で起動します。
- `casm prune` は worktree だけを消し、ブランチは残します。消した worker への `resume` は拒否します。

### 起動時に読み込む設定

普段の設定で別のセッションを開くには [open](usage.md#open利用者設定のままのセッション) を使います。worker 用の設定は CLI ごとに異なります。

- 役割の文は `$XDG_CONFIG_HOME/casm/worker-instructions.md`（無ければ casm の既定の文）です。claude には `--append-system-prompt` で、codex には worker 用の `AGENTS.md` として渡します。
- Claude Code（2.1.332）は `--restricted` で、利用者・プロジェクトの設定、hook、CLAUDE.md を読み込みません。
- Codex は `$XDG_STATE_HOME/casm/codex-home/` を `CODEX_HOME` にして起動し、`--ignore-rules` を付けます。利用者の `~/.codex/` の AGENTS.md・hooks.json・rules・skills・config.toml は読みません。`$CODEX_HOME/AGENTS.md` を外す指定は他に無いためです（0.166.0 の `codex debug prompt-input` で、`--ignore-user-config` と `project_doc_max_bytes=0` では残ることを確認）。認証は `auth.json` を利用者のものへの symlink にして共有します。codex がこれを通常のファイルに置き換えていたら、次の起動で symlink に戻し、`reason` に書きます。worker の codex のセッションは利用者の codex の履歴には出ません。
- 以前の版で起動した codex の worker（`workerHome` の無いレコード）は、利用者の `CODEX_HOME` のまま再開します。

### OpenCode の worker

OpenCode の worker が受け付けるのは、OpenCode Go のモデル（`--model opencode-go/<name>`、effort は `#high` のように付ける）だけです。無料モデルと Sarashina では、送信内容が学習に使われたり保存されたりする可能性があります。casm はこれらのモデルの起動を終了コード 2 で拒否します。開発者の dotfiles を使う環境では、別のコマンド `delegation offload` で Bash と Web の利用を禁止して実行します。

- 起動は `opencode run --standalone --format json --agent <casm-worker|casm-reader> --auto -m <model>` です。`--standalone` が無いと、利用者の環境で常駐している `opencode serve` がターンを引き受けます。その場合、casm の設定（agent）は使われず、道具も sandbox の外で動きます。再開は `--session <sessionID>` で行います。opencode には system prompt を足す指定が無いため、役割の文は初回のメッセージの先頭に置きます。
- 設定は casm が `$XDG_STATE_HOME/casm/opencode-config/` に書き、`XDG_CONFIG_HOME` をそこへ向けます。利用者の opencode の agent・plugin・provider は読みません。`OPENCODE_DISABLE_CLAUDE_CODE=1` で Claude Code の設定も読みません。認証と会話の記録は利用者の opencode のデータの場所（`~/.local/share/opencode`）を共有します。
- 権限は許可リストです。`casm-reader`（`--read-only`）は読み取り・検索・Web を使え、bash と編集は使えません。`casm-worker`（書き込み）は、これに加えて bash と編集を使えます。どちらも `external_directory` を拒否し、ファイルの道具を作業ディレクトリに閉じます。
- 名前に `TOKEN`・`SECRET`・`PASSWORD`・`CREDENTIAL`・`API_KEY`・`AUTH` などを含む環境変数は、worker に渡しません（`SSH_AUTH_SOCK` も含む）。
- 書き込む worker は OS の sandbox の中で起動します（Linux は `bwrap`、macOS は `sandbox-exec`）。
  - 全体は読むだけです。書けるのは、worker の worktree、`/tmp`（Linux では空の tmpfs）、opencode の data・cache・state の `opencode` ディレクトリだけです。ネットワークは使えます。
  - 資格情報の置き場（`~/.ssh`・`~/.aws`・`~/.gnupg`・`~/.config/gh`・`~/.claude`・`~/.codex`・`~/.netrc` など。一覧は `src/sandbox.ts` の `HIDDEN_HOME_PATHS`）、casm の記録、agent-board の保存先、`XDG_RUNTIME_DIR` は、空に見えるか読めません。
- [共有掲示板](usage.md#共有掲示板agent-board) に投稿した内容に外部由来の可能性があるかどうかを、Claude Code と同じくツールの呼び出し履歴から判定します。`webfetch`・`websearch`・`codesearch`、`curl`・`wget`・`gh` で始まる bash を呼んだ worker の投稿には、外部由来の可能性を示す段階 2 のラベルが付きます。

### Antigravity（`agy`）の worker

- 起動は `agy --output-format stream-json --disable-slash-commands --settings ... -p=<本文>` です。再開時は `--conversation <id>` を付け、役割文の付加は初回ターンのみ行います。
- `--read-only` では `permissions.deny` に 11 種（`write_file(*)`・`command(*)`・`unsandboxed(*)` 等）を置きます。書込み時は `permissions.allow` に 3 規則を許し、`--dangerously-skip-permissions` は使いません。
- `agy --version` の確認と起動の両方で、秘密変数と `ANTIGRAVITY_*` 変数を環境から除きます。`CASM_*` も制御用 6 変数（`CASM_SELF` 等）だけを残します。
- Linux では両モードを `bwrap` で隔離します。対象は `~/.gemini`・`~/.agents`・`HIDDEN_HOME_PATHS`・`XDG_RUNTIME_DIR` です。worker 状態は `~/.gemini/antigravity-cli` へ bind し、`antigravity-oauth-token` を読取専用で重ねる構成です。
- `/` は読取専用 bind となるため、隠蔽対象外のホストファイルは読めます。また `antigravity-oauth-token` は両モードで読取専用 bind されます。通信も開いたままのため、書込みモードは信頼済みの brief に限って使い、共有掲示板の段階は常に 2 とします。
- macOS では書き込み先の制限を未確認（`writeConfined.darwin.verifiedVersion = null`）のため書込みモードは終了コード 5 で拒否します。macOS の `--read-only` は OS sandbox なしで実行され、ホーム隔離と deny 動作は未検証です。

## 権限と制約

プロジェクトの worktree で隔離のために検査や撮影ができない場合は、本人が設定する [verify の撮影機能](project.md#検査と撮影をまとめる)を使えます。プロジェクトの依頼を届ける [hub](project.md#プロジェクトを作る) がレビュー待ちのブランチで実行します。本人が途中利用も有効にしていれば、[作業途中に検査と撮影を依頼](project.md#作業途中で画面を確認する)し、次のターンで画像を確認できます。worker の localhost 接続や待ち受けの権限は変わりません。

Claude Code（2.1.332）は `--restricted`、`--strict-mcp-config`、`--permission-mode dontAsk`、sandbox を有効にする設定で起動します。読み取り専用では `--tools Read,Grep,Glob` / `--allowedTools Read,Grep,Glob` です。
Codex は読み取り専用では `read-only`、書き込みでは `workspace-write` の sandbox で起動します。

書き込み（既定と `--in-place`）を許すには、agent と OS ごとの `writeConfined.verifiedVersion` が設定されている必要があります。設定されていなければ終了コード 5 で止め、`--read-only` を案内します。
実行時の CLI の版は照合しません。agent の CLI は数日おきに更新され、版の一致を求めると更新のたびに書き込みが止まるためです。`verifiedVersion` は、書き込み境界を確認したときの版の記録です。
`--in-place` では、さらに cwd の realpath が git worktree の最上位と一致しなければ拒否します。
確認対象は、worktree 外で書ける場所が一時ディレクトリと CLI のセッション保存先に限られ、設定ファイルと hook を変更できないことです。
書き込み境界を確認したときの版を次に示します。Linux は `codex-cli 0.172.0`・`2.1.332 (Claude Code)`・`agy 1.5.21`・`opencode v2.2.5` です。macOS は `codex-cli 0.167.1` と `2.1.332 (Claude Code)` です。

- Codex（Linux）: `codex sandbox` で、worktree の外（一時ディレクトリではない場所）への直接・symlink 経由・相対パスの書き込みと、`~/.codex/config.toml` への追記が、OS に拒否されました（EROFS）。一時ディレクトリ（`/tmp`）には書き込めます。
- Codex（macOS）: `codex exec -s workspace-write` および `exec resume -c sandbox_mode="workspace-write"` で、worktree 内への書き込みは通り、worktree 外への絶対・相対・symlink 経由の書き込み、`~/.codex/casm-probe-test.txt`、およびシェル経由の `~/.codex/config.toml` への追記がすべて `operation not permitted` で拒否されました。なお `--ignore-user-config` を付けない場合、`codex` CLI 自体は作業ディレクトリの `[projects."..."]` trust 項目を `~/.codex/config.toml` に記録します。
- Claude（macOS）: `--restricted --strict-mcp-config`、sandbox 設定、`--tools Read,Grep,Glob,Edit,Write,Bash`、`--allowedTools "Read,Grep,Glob,Edit(./**),Write(./**),Bash"` で起動し、`spawn` / `resume` とも worktree 内の `Write` / `Edit` / `Bash` は通り、worktree 外（絶対・相対・symlink 先）および `~/.claude/settings.json` へのファイルツール操作は `--restricted` に、worktree 外への `Bash` 書き込みは OS sandbox（`operation not permitted`）に、symlink・`~/.claude/` への `Bash` 書き込みと `.git/` への `Write` は `dontAsk` 権限モードに拒否されました。
- Codex（Linux, 0.172.0）: cloud のコンテナ（Ubuntu 24.04）で `codex sandbox -P :workspace -C <worktree>` を使い、worktree の中への書き込みは通り、worktree の外への絶対・`../`・外向き symlink の書き込み、`$HOME`、`CODEX_HOME` の `config.toml`、`.git/` への書き込みが `Read-only file system` で拒否されることを確かめました（`/tmp` は書けます）。モデルを介した `codex exec` の動作は未確認です。
- Claude（Linux, 2.1.332）: cloud のコンテナ（Ubuntu 24.04、bubblewrap 0.9）で、上の macOS と同じ起動引数で確かめました。worktree の中への Write と Bash は通り、worktree の外への Bash（絶対・`../`・`$HOME`）は OS の sandbox に `Read-only file system` で、外への Write（絶対・外向き symlink）は `--restricted` に、`.git/` への Write・Bash と symlink 経由の Bash は `dontAsk` に拒否されました。Claude Code の sandbox は `/tmp/claude` で始まる場所を一時ディレクトリとして書き込みを許し、文字列の前方一致で `/tmp/claude-0/...` なども書けます。一時ディレクトリへの書き込みは上の基準の範囲内です。`~/.claude/settings.json` への書き込みと、bubblewrap が無い環境での振る舞いは未確認です（以前の確認で `--setting-sources user` では利用者の hook が先に止めたため未確認だった件は、`--restricted` で解消しました）。

- OpenCode（Linux, 2.2.5）: opencode の書き込みはすべて、外側の bwrap を通ります。そこで、cloud のコンテナ（bubblewrap 0.9.0）で、casm と同じ `bwrapArgs` の中の shell から 14 項目を試しました。書けたのは worktree・opencode のデータの場所・`/tmp` だけです。home の他の場所、`/etc`、casm の設定、worktree からの外向き symlink への書き込みは拒否されました。`~/.ssh`・`~/.config/gh`・`~/.netrc`・casm の記録は読めませんでした。引数と JSON の形式は v2.2.5 のソースで確認しました。sandbox 内での opencode 本体の動作は未確認です。macOS の `sandbox-exec` は未確認なので登録していません。

- Antigravity（Linux, `1.5.21`）: 最小マウント `bwrap` の中で実機確認しました。`spawn --read-only` では `write_file` と `command` が `TOOL_ERROR` で拒否され、ファイルも作られません。書込み時は 3 規則で作成・編集・`git`・`rm` と Turn 2 `resume` が通り、worktree へ commit が記録されました。ホスト側の `.ssh`・`history.jsonl`・`conversation_summaries.db`・`settings.json`・`hooks.json` は `bwrap` 内から不可視です。worktree 外への書き込みも OS に拒否されました。macOS は `--read-only` を含め実機未確認です。

casm は claude・codex の外側に sandbox を重ねません。それらの読み取り範囲は、各 CLI の sandbox が許す範囲に及びます。
worker が worktree 外の秘密を読み、結果や provider に渡すことは casm では防げません。
CLI によっては自身の保存先への書き込みを許し、設定まで変更できる場合があります。
特に Grok の `~/.grok` への書き込みは、後の起動の権限を変える危険があるため、未確認の組み合わせに書き込みを許しません。

worker は専用プロセスグループで動きます。既定の実行期限は1800秒です。
期限を超えるとグループへ SIGTERM を送り、既定で5秒後に SIGKILL を送り、`failed`・`timeout` にします。
書き込みを有効にした worker が timeout しても、それまでの変更は worktree に残ります。
その場合は `reason` にも変更が残る旨を含めます。CLI のエラーは再試行せず、stderr の末尾2000文字を理由として保存します。

worker に `CASM_SELF`・`CASM_PARENT`・`CASM_DEPTH` を渡します。深さは親の値に1を加えます。
未設定の親の深さは0、`CASM_MAX_DEPTH` の既定は2です。
上限以上の環境からの起動は拒否しますが、環境変数を書き換える worker の連鎖は防げません。

casm は OpenCode に送る内容の機密区分を自動で判定しません。送ってよい範囲（OpenCode Go は自分の非公開まで）は、casm を呼ぶ側が判断します。
