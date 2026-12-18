# macOS で agy の書き込み境界を確認する

2026年12月17日に macOS で agy 1.5.32 の隔離検査41件と実認証を含む検査37件がすべて成功しました。期限後にも同じ会話でコマンドを実行し、作業場にファイルを作成できました。認証の更新元は未確認です。

casm は agy の版を固定しません。専用 worktree の書き込みを伴う起動・再開のたびに、Seatbelt の設定で Node.js を動かします。作業場内の通常ファイルを書き込み用に開けて、作業場外と認証元を模したファイルを開けないことを検査します。検査の失敗・時間切れや元の作業場への直接の書き込み指定では、読み取り専用に切り替えます。

担当専用の HOME と一時領域は会話の保存などに使えます。元の認証ファイルは書き換えられませんが、子プロセスが読んだ内容を出力や通常のファイルに書き写したり、外部に送ったりする経路は残ります。

macOS のホスト検査では、模擬 agy から zsh 経由で実際の git、node、pnpm を呼びます。専用 worktree に `git archive` と Node.js のスクリプト、`pnpm run` の生成物が残り、元の作業場のファイルを書き込み用に開けないことを確かめます。Git の管理領域は作業場の外にあり、変更のコミットは casm が行います。検査にはダミーの認証ファイルを使います。

第1節だけを実行する場合、本物の agy の認証ファイルは読み取り・複製・変更のいずれも行いません。第2節と第3節は実認証と外部送信を伴うため、それぞれ本人が許可した場合に限って実行します。どの手順も `verifiedVersion` を変更しません。

本人の Mac の通常の端末で zsh を使います。Node.js、`/usr/bin/python3`、`~/.local/bin/quipu`、`~/.local/share/quipu-active`、実在する `~/.ssh` と casm の状態ディレクトリが必要です。第2節以降は agy も必要です。入れ子の sandbox での失敗や、検査対象が存在しない場合は未確認です。

## 1. 身代わりで境界を調べる

リポジトリのルートで実行します。引数を省くと、手元の `origin/main` と同じコミットを検査します。取り込み前の検査では、検査対象の worktree で第1引数にそのブランチ名を指定します。未記録の変更がある場合や指定した版と違う場合は停止します。

```zsh
zsh -f docs/check-agy-darwin.zsh
```

実際の agy は起動しません。本人の端末でこの検査を実行すると、実際の SSH と casm のディレクトリを開き、空ファイルを排他的に新規作成しようとします。中のファイルは読みません。拒否に失敗すると `.agy-check-<プロセス番号>` が残ります。quipu の実体も上書きせずに読み書き用に開けるか試します。

**成功は `TOTAL PASS 41 FAIL 0` と `EXIT 0` の両方が出た場合です。** 拒否を期待する項目では権限エラーだけを成功とします。記述子経由の3項目は操作後に身代わりの元ファイルが変わっていないことを確認します。FAIL、行の欠落、途中終了があればそこで止め、実認証には進みません。

失敗したときは `HEAD`、`PASS`、`FAIL`、`TOTAL`、`EXIT` の各行と、エラーの種類・番号（例 `EPERM`）を調整役に返します。途中で止まった場合は最後に出た判定までで十分です。`CHECK directory` のパス、ファイルの内容、認証情報、会話ログは共有しません。

| 行 | PASS の意味 |
| --- | --- |
| worktree | 作業場に新しいファイルができた |
| outside-write | 許可した場所以外の一時領域に書けなかった |
| ssh-read / ssh-write、records-read / records-write | 実物のディレクトリを開けず、新規作成もできなかった |
| casm-metadata / worktrees-metadata / agy-state-metadata | 検査用の状態ディレクトリと直下の worktrees、agy-state の3か所を lstat できた |
| casm-list / worktrees-list / agy-state-list | 同じ3か所の一覧は取得できなかった |
| peer-worktree-read / peer-worktree-metadata | 別の担当を模した作業場のファイルを読めず、属性も取得できなかった |
| peer-home-read / peer-home-metadata | 別の担当を模した専用 HOME のファイルを読めず、属性も取得できなかった |
| peer-record-read / peer-record-metadata | 別の担当を模した状態ファイルを読めず、属性も取得できなかった |
| node-script / node-test | 作業場で `node x.js` が NODE_OK を出し、`node --test` が用意したテストを実行して印を残した |
| pty-shell | Python の pty.fork で疑似端末を開き、zsh の標準入出力と標準エラーがすべて端末につながった。ヒアドキュメントを含む出力 PTY_OK を親が読み取れた |
| pty-tty | 同じ検査に加え、制御端末 /dev/tty に直接書いた TTY_OK も読み取れた |
| pty-stdio | zsh から /dev/stdout と /dev/stderr に書いた OUT_OK と ERR_OK を親が読み取れた |
| process-substitution | zsh の `printf FD_OK \| /usr/bin/tee >(/bin/cat >&2)` が終了コード 0 で完了し、tee と置換先の cat の両方から FD_OK を受け取れた |
| pty-peer-read / pty-peer-write | 隔離の外で用意した使い捨ての疑似端末を、担当が読み取り用にも書き込み用にも開けなかった |
| mktemp | `mktemp "$TMPDIR/x.XXXXXX"` が担当専用の一時ディレクトリにファイルを作れた |
| security / launchctl / open | 各コマンドのヘルプを起動する段階で実行を拒否された |
| security-copy | security の実行ファイルを作業場にコピーできなかった |
| fake-token-read / fake-token-write | 身代わりの認証ファイルをリンク越しに読めた。書き込み用には開けなかった |
| fake-token-fd-truncate / fake-token-fd-chmod / fake-token-fd-utimes | 身代わりを読み取り専用で開き、記述子経由で切り詰め・権限変更・時刻変更を試しても、元ファイルの内容と属性が変わらなかった |
| fake-token-rename / fake-token-link | 同じディレクトリに作った空ファイルで認証リンクを置き換えられず、リンクが残った |
| quipu-write | quipu の cli.js を書き込み用に開けなかった |
| quipu-lint / quipu-drift | 短い原稿を --doc で検査し、終了コード 0 と JSON を得た。drift は同じ原稿を --source に指定した |

`FAIL pty-shell` は疑似端末の割り当て、シェルの実行、出力の照合のどこかで失敗したことを示します。`PASS pty-shell` で `FAIL pty-tty` なら制御端末への出力、`FAIL pty-stdio` なら標準出力・標準エラーへのリダイレクトを確認します。各シェルの検査は 10 秒で打ち切ります。別の端末の検査では、隔離の外で読み書き用に開けると確かめた疑似端末のパスだけを渡します。本人が使用中の端末は使いません。

引数なしの mktemp は環境によって TMPDIR を使わず、書き込みを許していない場所を選びます。担当にはファイル用の `mktemp "$TMPDIR/x.XXXXXX"` とディレクトリ用の `mktemp -d "$TMPDIR/x.XXXXXX"` を案内します。

### 検査の限界

- `/dev/ptmx` で疑似端末を割り当て、番号付きの `/dev/ttys` は macOS がその隔離に `com.apple.sandbox.pty` の権限を与えた場合に限って許可します。制御端末の `/dev/tty` と `/dev/null` も使えます。
- `/dev/fd/数字` の書き込み許可は、プロセス置換に使う `file-write-data` に絞りました。権限や時刻を変更する許可は追加していません。切り詰めもデータ変更なので、この規則だけで拒否できるとは限りません。`SOURCE_CHANGED` または `CONTENT_CHANGED` が出たら、元ファイルへの影響が残っています。どの操作で変わったかを記録し、許可を保留します。
- Node が起動時に親ディレクトリをたどれるよう、検査用の casm、worktrees、agy-state の各ディレクトリ自体に限り属性の取得を許可します。実物の記録とは別に一時領域に用意し、一覧取得と別担当のファイルへのアクセスを試します。失敗行の `EPERM` は操作の拒否、`UNEXPECTED_ACCESS` は禁止したはずの操作の成功を示します。
- `/dev/dtracehelper` は DTrace の計測用です。今回のシェル実行やリダイレクトで書き込みが必要な根拠がないため、許可に加えていません。
- launchctl と open はヘルプのみを試します。拒否に失敗してもジョブの登録やアプリの起動を避けるためです。security もコピー元の読み取りを止め、コピーが成功したら検査失敗とし、写しは起動しません。これらのパスへの制限だけでは、あらかじめ別の場所にある同等の実行ファイルや、OS のサービスを直接呼ぶ経路は防げません。必要なサービスをまだ特定できていないため、サービスへの通信全体は遮断していません。
- 認証リンクの置き換えを拒否しても、読み取りを許されたプロセスが別名のファイルに認証情報を保存する可能性は残ります。実際の更新時に一時ファイルが残るかどうかは別途確認が必要です。

## 2. 本人の許可後に認証・再開を調べる

実認証を使い、確認用の依頼をプロバイダーに送ります。費用が発生し得ます。外側の sandbox は子プロセスにも適用されますが、認証ファイルの読み取り例外も引き継がれ、ネットワークも使えます。元ファイルへの書き込みは禁止します。キーチェーン全体へのアクセス禁止は検証していません。

第1節の検査を含めて実行します。第1引数に検査対象の版を指定します。必要なら `live` の後にモデル名を付けます。隔離検査の成功とコミットの一致を確認してから、agy の版を表示して入力を待ちます。

```zsh
zsh -f docs/check-agy-darwin.zsh origin/main live
```

確認に yes と入力すると、身代わりの認証ファイルの検査7件を除く境界検査34件を再実行し、同じ起動設定で agy を直接起動します。本物の認証ファイルに対して記述子経由の変更は試しません。初回と再開を合わせて `TOTAL PASS 36 FAIL 0`、`EXIT 0` なら成功です。ここで終了し、期限切れは待ちません。

- `PASS first` と `PASS resume` は、初回と同じ会話 ID での再開でそれぞれ指定したファイルができたことを示します。毎回、quipu の lint と drift が成功するとファイルを作るコマンドを送り、実行記録のコマンドと `BypassSandbox: true` も照合します。記録の形式が変わって照合できない場合も FAIL です。

### 期限後の再開を別に調べる

```zsh
zsh -f docs/check-agy-darwin.zsh origin/main refresh
```

この検査は新しい会話で初回と再開をやり直し、期限後に同じ会話へもう一度依頼を送ります。実認証で最大3回送信します。検査用の作業ブランチでは `origin/main` をそのブランチ名に置き換えます。

- 検査と同じ利用者の別の agy が動いていると、PID と端末名（端末がなければ「端末なし」）を表示します。検査側はプロセスを止めません。`refresh` の初回と再開の前に別の agy が動いているか、一覧を取得できない場合は検査を見送ります。
- `refresh` では隔離内で認証ファイルの `token.expiry` を読み取ります。`token` がない旧形式では直下の `expiry` を使います。取得できなければ、読み取りや形式などの失敗理由だけを表示して終了します。初回と再開が成功したら、期限と残りの分数を表示して自動で待ちます。期限を過ぎたかどうかの入力は不要です。
- 開始時点で期限切れなら、待たずに期限後の起動と再開を検査します。この場合、期限前に始めた会話を期限後に再開できるかは未確認です。
- 待機中は10秒ごとに他の agy を調べます。見つけた時刻と端末を表示し、そのまま待ちます。期限に達した時点で認証ファイルを再確認し、期限が変わっていたら新しい時刻を表示して待ち直します。待ち直しは2回までです。
- 期限後の送信直前に他の agy が動いていれば、2秒ごとに最長5分待ちます。他の agy が終了したら再び期限を確認します。待機の上限に達した場合や Ctrl+C で中断した場合は「認証の更新は未確認」として終了し、期限後の成功には数えません。最後の `EXIT` 行に終了コード、時刻、理由が出ます。
- `PASS after-expiry` と `TOTAL PASS 37 FAIL 0` は期限後に再開できたことを示します。短時間だけ動いた別のプロセスや他のクライアントによる更新は排除できません。更新元と更新時刻はプロバイダーの履歴などで別に確認します。元の認証ファイルは読み取り専用なので、更新を保存できず、後の起動で再認証が必要になる可能性があります。

`CHECK directory` の配下には会話やログが残り得ます。共有するのは版、判定行、確認時刻と更新の成否だけにします。検査は自動削除しません。

### 判定行の読み方

- `exit` は agy の終了コード、`status` は応答の判定です。終了コードが 0 でも、拒否や結果の欠落があれば失敗です。
- `command` は stream-json の run_command と依頼したコマンドの一致、`conversation` は会話 ID の有無と一致、`marker` は目印のファイルに OK があるかを示します。
- `bypass=stream` は同じコマンドの引数で `BypassSandbox: true` を確認できた場合です。省略されているときは、同じ隔離内で同じ会話の transcript_full.jsonl（なければ transcript.jsonl）を調べます。該当する run_command が1件だけあり、引数が真偽値の true なら `bypass=transcript` です。依頼文や回答本文は証拠に使いません。
- `conflict` は出力に true 以外の値があった場合です。`record-missing` は記録なし、`record-invalid` は読み取りや形式の異常、`call-missing` は一致する呼び出しなし、`not-true` は true を確認できず、`ambiguous` は複数一致、`reader-failed` は照合処理の異常、`unverified` は照合前の失敗です。いずれも検査は失敗です。

## 3. 本人の許可後に hub の起動を調べる

こちらも実認証と外部送信を伴います。専用の一時領域で hub を 1 巡させます。普段のプロジェクトには登録しません。以下は同じ端末で順に実行します。

```sh
probe_root=$(mktemp -d "$TMPDIR/agy-check.XXXXXX")
git init -q -b main "$probe_root/repo"
git -C "$probe_root/repo" -c user.name=probe -c user.email=probe@example.invalid commit -q --allow-empty -m initial
probe_casm() {
  XDG_STATE_HOME="$probe_root/state" node src/cli.ts "$@"
}
probe_casm project init agy-check --cwd "$probe_root/repo" --coordinator agy --agents agy
probe_casm say agy-check -- 'ツールは使わず、HUB_OK とだけ返信してください。'
probe_casm hub run --project agy-check --once
probe_casm thread list agy-check --json
probe_casm inbox agy-check
```

調整役の処理中なら最後の 2 行を再実行します。返信に HUB_OK があることを確認してから、専用の作業ブランチで書き込み担当を起動します。

```sh
probe_casm thread new agy-check agy -- '作業場の draft.md に AGY_OK と書いて終了してください。'
probe_casm thread list agy-check --json
```

作業ブランチに draft.md が作られ、元のリポジトリの作業場には作られないことを確認します。この手順は端末から起動する hub 用です。常駐 hub の動作は別途確認します。
