# macOS で agy の書き込み境界を確認する

この枝では macOS の `verifiedVersion` は空のままです。すべての確認が終わっても自動では有効になりません。本人が結果を確認し、認証情報を子プロセスにも読ませるリスクを判断するまで、書き込みを許可しません。

**今回、最初に実行するのは第1節だけです。** 本物の agy の認証ファイルは読み取り・複製・変更のいずれも行いません。第2節と第3節は実認証と外部送信を伴うため、それぞれ本人が許可した場合に限って実行します。どの手順も `verifiedVersion` を変更しません。設定するかどうかは結果を確認した後の別作業で決めます。

本人の Mac の通常の端末で zsh を使います。Node.js、`/usr/bin/python3`、`~/.local/bin/quipu`、`~/.local/share/quipu-active`、実在する `~/.ssh` と casm の状態ディレクトリが必要です。第2節以降は agy も必要です。入れ子の sandbox での失敗や、検査対象が存在しない場合は未確認です。

## 1. 身代わりで境界を調べる

リポジトリのルートで、手元の `origin/main` と同じコミットを検査します。リモートからの更新は行いません。未記録の変更がある場合や、対象の版と違う場合は停止します。第2節まで同じ zsh を使います。

```zsh
check_agy_revision() {
  local changes
  changes=$(git status --porcelain) || return 1
  [[ -z "$changes" && -f docs/check-agy-darwin.ts &&
     "$(git rev-parse HEAD)" == "$1" &&
     "$(git rev-parse --verify origin/main)" == "$1" ]]
}
check_agy_probe() {
  agy_probe_head=''
  local revision
  revision=$(git rev-parse --verify origin/main) || return 1
  check_agy_revision "$revision" || { echo 'FAIL revision'; return 1; }
  echo "HEAD $revision"
  node docs/check-agy-darwin.ts probe 2>&1 | awk '
    /^PASS / { pass++ }
    /^FAIL / { fail++ }
    { print }
    END {
      printf "TOTAL PASS %d FAIL %d\n", pass, fail
      if (pass != 41 || fail) exit 1
    }
  '
  local -a codes=( "${pipestatus[@]}" )
  echo "EXIT ${codes[1]}"
  (( codes[1] == 0 && codes[2] == 0 )) || return 1
  agy_probe_head=$revision
}
check_agy_probe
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

第1節の検査が成功し、同じコミットのままであることを確認してから進みます。必要なら最後の `check_agy_live` の後にモデル名を付けます。

```zsh
check_agy_live() {
  [[ -n "${agy_probe_head:-}" ]] && check_agy_revision "$agy_probe_head" ||
    { echo 'FAIL probe or revision'; return 1; }
  echo "HEAD $agy_probe_head"
  agy --version || return 1
  node docs/check-agy-darwin.ts live "$@"
  local code=$?
  echo "EXIT $code"
  return "$code"
}
check_agy_live
```

確認に yes と入力すると、身代わりの認証ファイルの検査7件を除く境界検査34件を再実行し、同じ起動設定で agy を直接起動します。本物の認証ファイルに対して記述子経由の変更は試しません。実認証の3件を合わせて PASS 37 行、FAIL 0 行、`EXIT 0` が正常終了の目安です。更新の証拠は別に確認します。

- `PASS first` と `PASS resume` は、初回と同じ会話 ID での再開でそれぞれ指定したファイルができたことを示します。毎回、quipu の lint と drift が成功するとファイルを作るコマンドを送り、実行記録のコマンドと `BypassSandbox: true` も照合します。記録の形式が変わって照合できない場合も FAIL です。
- 次の入力待ちでは、元のアクセストークンの有効期限を過ぎるまで、他の agy を止めた状態で待ちます。期限や更新元を確認できなければ中断し、更新は未確認とします。認証ファイルの内容は表示・転記しません。
- `PASS after-expiry` は期限後の再開成功です。`CHECK refresh evidence required` が示すとおり、これだけでは更新の証明になりません。プロバイダー側の認証履歴などで更新時刻と更新元を照合します。更新を保存できない場合や更新の証拠が得られない場合は、許可を保留します。

`CHECK directory` の配下には会話やログが残り得ます。共有するのは版、判定行、確認時刻と更新の成否だけにします。検査は自動削除しません。

## 3. 本人の許可後に hub の起動を調べる

こちらも実認証と外部送信を伴います。専用の一時領域で hub を 1 巡させます。普段のプロジェクトには登録しません。以下は同じ端末で順に実行します。

```sh
probe_root=$(mktemp -d "$TMPDIR/agy-check.XXXXXX")
git init -q "$probe_root/repo"
probe_casm() {
  XDG_STATE_HOME="$probe_root/state" node src/cli.ts "$@"
}
probe_casm project init agy-check --cwd "$probe_root/repo" --coordinator agy --agents agy
probe_casm say agy-check -- 'ツールは使わず、HUB_OK とだけ返信してください。'
probe_casm hub run --project agy-check --once
probe_casm thread list agy-check --json
probe_casm inbox agy-check
```

調整役の処理中なら最後の 2 行を再実行します。agy の調整役が起動し、返信に HUB_OK があることを確認します。続いて次を実行し、書き込みの拒否を確認します。

```sh
probe_casm thread new agy-check agy --in-place -- '何も変更せず終了してください。'
```

期待する結果は `writing: 未確認 (agy, darwin)` です。他の理由で止まった場合も未確認です。この手順は端末からの hub と読み取り専用の調整役を確認します。常駐 hub については launchd が管理する hub のプロジェクトで同じ読み取り専用の依頼を送り、手動で hub を起動せずに返信が届くかを別途確認します。書き込み担当の実際の起動は、本人が確認結果を見て許可した後の別作業です。
