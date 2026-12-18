# casm の残作業

casm は、Claude Code・Codex・Antigravity（`agy`）・OpenCode・Grok Build の 5 つの CLI が互いを worker として起動・再開し、互いのセッションと torifune の参加者（Muse / Dot / Grok Bot）へメッセージを送るための CLI である。この文書は、承認済みの設計のうちまだ実装していない部分と、次の作業で最初にすることをまとめる。調査資料は `docs/plans/casm-research/` にある。

## 次にすること

1. **Mac で実機確認する（完了: 2026-11-28）**: Mac 上でテスト全 28 件（macOS `ps` の C/UTC 固定と zombie プロセス群 `EPERM` 対策を含む）を通した上で、Codex（`codex-cli 0.167.1`）と Claude（`2.1.332 (Claude Code)`）の spawn・resume と書き込み境界を実機確認し、それぞれの `writeConfined.darwin.verifiedVersion` に記録した。
   - Codex 補足: `codex sandbox`（`0.167.1`）は `--permission-profile` 必須に変わっていたため、casm と同じ `codex exec -s workspace-write` / `exec resume -c sandbox_mode="workspace-write"` で検証し、worktree 内書き込み成功・worktree 外（絶対・相対・symlink 先）・`~/.codex/casm-probe-test.txt`・シェル経由の `~/.codex/config.toml` 追記がすべて `operation not permitted` になることを確認した（`codex` CLI 自体は `--ignore-user-config` なしだと `~/.codex/config.toml` に `[projects."..."]` trust 項目を書く点に注意）。
2. **Codex の対話セッションへの live 送信を 1 回確かめる（完了: 2026-11-28）**: macOS（`codex-cli 0.167.1`）で開いている対話中の codex セッションの thread ID 宛てに `casm send codex:<id> -- ...` を実行し、終了コード 0・`{"route":"live","state":"accepted",...}` で返り、対話側へ即時に届くことを確認した。動いていない thread 宛ての送信は Linux で確かめ済みで、終了コード 0・`accepted`・0.35 秒で返った（キューに入っただけで、次回起動・再開時に渡るかは未確認）。
3. **Claude の書き込み境界を確かめ直す（Mac 確認完了 / Linux は 2026-11-30 に cloud のコンテナと利用者の WSL で確認）**: Mac 上の調査で、`--setting-sources user` や `--safe-mode` では利用者の許可設定・workspace 許可範囲を引き継いでしまい、`Edit(./**),Write(./**)` を付けても worktree 外へ `Write`・`Bash` とも書き込めることが判明した。代わりに `--restricted --strict-mcp-config --tools ... --allowedTools "Read,Grep,Glob,Edit(./**),Write(./**),Bash"` + sandbox 設定に切り替えたところ、worktree 内の `Write`/`Edit`/`Bash` は通り、worktree 外（絶対・相対・symlink 先）・`~/.claude/`・`~/.claude/settings.json`・`.git/` への書き込みはすべて `--restricted` / OS sandbox / `dontAsk` で拒否され、`casm spawn claude --write` と `casm resume` の通し確認にも成功した。`src/adapters/claude.ts` をこの形に更新し、`darwin.verifiedVersion` に `"2.1.332 (Claude Code)"` を入れた。Linux は `--restricted` で再確認するまで `null` のままとする。
4. **worker プロファイルを作る（完了: 2026-11-30）**: 計画は利用者が 2026-11-30 に承認（dotfiles のプロジェクト共有フォルダ `casm-worker-profile/plan.md`、決定 1・2 とも推奨案）。既定は worker ごとの worktree とブランチでの書き込みで、casm がターンごとに commit する。`--read-only` は `--cwd` をそのまま読み、`--in-place`（旧 `--write`）は呼び出し元の worktree に書く。`casm prune` で worktree を消す（ブランチは残す）。claude は `--restricted` のまま役割の文を `--append-system-prompt` で渡し、codex は worker 用の `CODEX_HOME`（`auth.json` だけ symlink で共有）と `--ignore-rules` で起動する。Linux の `writeConfined` は claude 2.1.332・codex 0.172.0 を cloud のコンテナで確かめて登録した。利用者の WSL（claude 2.1.332・codex 0.172.0）で 2026-11-30 に次を確かめた。codex worker は自分の worktree に書き、casm が 1 commit を記録した。役割の文に従い japanese-check を呼ばなかった。claude worker は Bash での `~/.claude/settings.json` への追記（`dontAsk` で拒否、SHA-256 は不変）、Bash での worktree 外への書き込み（sandbox で `read-only file system`）、Write ツールでの worktree 外への書き込み（`--restricted` で拒否）をすべて止められ、worktree 内の README の編集だけが commit された。worker 用の `auth.json` は symlink のままで、利用者の通常の codex もログインし直さずに使えた。未観察: codex の token の更新で `auth.json` の symlink が保たれるか（置き換えられた場合は casm が次のターンで戻し、`reason` に出す）、worker 用 `CODEX_HOME` に codex が書く `config.toml`。
   - 注意: chezmoi の external は 168 時間ごとにしか更新しないので、casm の新しい版を配るには `chezmoi apply --refresh-externals` が要る（古い版のままでは出力に `mode`・`worktree` が無い）。
5. **casm を使えるようにする（完了: 2026-11-30）**: dotfiles #889 で、chezmoi の external（`~/.local/share/casm`、main に追従）、`~/.local/bin/casm`、スキル `casm`、Codex の rules と AGENTS.md の節を足した。利用者の WSL で、Claude→codex、Codex→claude、Antigravity→casm（制限付きシェルの外で実行）を確かめた。
6. **plan-3 〜 plan-5 の実装（完了: 2026-11-30 / 実機確認待ち）**: 当時凍結していた agy adapter は解禁済みです。`AGY_CONVERSATION_ID` も `ANTIGRAVITY_CONVERSATION_ID` へ置換しました（フォールバックなし）。以下は plan-3 〜 5 時点で統合済みです。
   - **plan-3（残り）**: `grok` adapter（`src/adapters/grok.ts`、`enabled.mailbox: false`）、OpenCode live HTTP（`OPENCODE_SERVER`）と Grok live ACP（`grok agent --leader stdio`）、torifune `/v1` Unix socket mailbox port（`src/mailbox.ts`、`claude`/`codex`/`opencode` の `enabled.mailbox: true`）、agent 固有の手がかりによる `whoami`（`CASM_SELF` > `GROK_SESSION_ID` > `CLAUDE_SESSION_ID` > `CODEX_THREAD_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`）、および `torifune` 側の `agy` / `opencode` / `grok` adapter（`pnpm run check` 全 462 テスト通過）。
   - **plan-4**: `torifune` CLI を介した `@<participant>` 宛て `send [--wait <s>]`。
   - **plan-5**: `casm peers [--json]`、`casm serve [--poll-ms <ms>]`（`serve.json` の fail-closed ポリシー・日次/同時実行上限・deadline・depth・`requestId` 冪等性）、別端末向けの `spawn --device` / `resume` / `status` / `wait` / `send` と `<deviceId>/tf:<id>` 配送（`relayed` / `stored`）。
7. **OpenCode Go の worker（実装: 2026-11-30、利用者の WSL で確認済み: 2026-11-30）**: 計画は利用者が 2026-11-30 に承認した（dotfiles のプロジェクト共有フォルダ `casm-opencode/plan.md` 第 2 版、決定 1〜5 とも推奨案）。利用者の判断で、bash と Web の拒否は無料モデルの入口（`delegation offload`）だけに残し、OpenCode Go では許す。書き込みは bwrap / sandbox-exec の中で行い、資格情報の置き場を隠す。Linux の境界は cloud のコンテナで shell により確かめ、`opencode v2.2.5` を登録した（最初は `2.2.5` と書き、利用者の WSL で `--version` の出力と合わずに止まった）。利用者の WSL では、続けて 2 つの失敗を直した。常駐の `opencode serve` がターンを受け取って casm の agent を知らずに止まったため、どのターンも `--standalone` で起動するようにした。その後、bwrap の中の opencode が worktree の README に 1 行足し（`commits: 1`）、`--session` での resume も同じセッションで答えた。残る確認: macOS の sandbox-exec、データの場所以外に書く所が無いことの実機での観察。
8. **作業中の記憶の段 2 の残り**: codex の worker の `--json` は Web 検索を `web_search` の事象として出すことを 2026-12-04 に確かめた（「実機確認の結果」）。その事象で段階を決める案に切り替えるかを決める（今は常に段階 2）。実行中の worker へ新しい件を届けるか（codex の `queue`）を決める。印の付いた worker の結果を受け取った親に印を付けるかを、使ってから決める（codex の worker を使うたびに親が段階 2 になるため）。

9. **プロジェクト（調整役とスレッド）の段 1・2（実装: 2026-12-05、実機確認待ち）**: 設計は dotfiles のプロジェクト共有フォルダ `casm-project/`（spec と plan-1〜3、利用者が 2026-12-05 に承認）。実機（cloud のコンテナと利用者の WSL）で次を確かめる。`say` で調整役に頼み、調整役が codex のスレッドを立て、スレッドの ask が調整役に報告され、人が `answer` で続ける。CLI ごとに @casm 行の拒否の割合を数え、役割文を直す。Linux の claude・codex・opencode・agy の worker の中から `casm answer` と `events.jsonl` への直接の追記がどちらも失敗することを確かめ、README の確認記録に足す。鍵つきロックの再試行（10 ms × 300）を、8 並列の追記の所要時間で確定する。段 2（記憶、棚、依存、route、ターン中の取り込み、compact）も 2026-12-05 に実装した。実機で次を確かめる。2026-12-06 に利用者の WSL で段 1・2 を確かめた（調整役の起動、カード、`--after`、compact、router、worker からの書き込みと `answer` の拒否）。codex の `input_tokens` はセッションの合計だったので usage を返さないようにした。codex の taint を item で判定するように変えたので、実機で `web_search` の item の形を確かめる。claude の stream-json の `assistant` 行に `usage` が載る版。opencode・agy の sandbox の中から記憶と棚が読めて、状態ディレクトリの他の場所が読めないこと。dotfiles の `delegation casm-route` を router にしたときの往復。

10. **各社のクラウドセッション（実装: 2026-12-06）**: 設計は dotfiles のプロジェクト共有フォルダ `casm-cloud/`（spec と plan-1・2、利用者が 2026-12-06 に承認）。`claude-cloud` を足した。残り:

- **codex-cloud**: 安定版 0.174.0 の `codex cloud exec`（投げて終わる形）は main と 0.176 alpha で消え、`codex exec --cloud [--env <id>]` が手元の exec と同じ JSONL を流して 1 ターン待つ形に変わった。次版が安定版で出るか、利用者の safe-chain の日数制限を越えたら、実機で出来事の形・`--env` の要否・成果の戻し方（`apply` が無い）を確かめ、`codex-cloud` adapter（`exec --cloud --json`、`-s` と sandbox の `-c` を付けない、常に外を読んだ扱い）を足す。
- **macOS**: `script -q /dev/null <argv>` の形での作成。
- **未確認の挙動**: 回収済みの VM（無操作で止まったセッション）への `claude -p --cloud` で作業が再開するか。ブランチ名が常に `claude/` で始まるか（2 例のみ）。

## 残りの実機・環境確認

- **torifune 導入と 2 台端末確認**: この端末には `~/.local/state/torifune/device/` が未導入（`pnpm run setup` 待ち）。WSL と Mac の 2 台で端末登録を済ませた上で、実機 daemon / CLI による mailbox・`@participant`・`peers`・`serve` 疎通と、`torifune` 側の `VERIFIED_HARNESS_VERSIONS`（Claude `2.1.332` / Codex `0.166.0`）追記を行う。
- **OpenCode の実機確認は扱わない**: 利用者は 2026-12-04 に OpenCode Go を解約した。OpenCode の macOS `sandbox-exec` の境界、データ領域外への書き込みが無いことの確認、OpenCode HTTP の live 送信は確かめないまま残し、macOS の書き込みも登録しない。Grok の live 送信と書き込み境界は下の「実機確認の結果」に記録した。
- **Antigravity（`agy`）の残り確認**: Linux `1.5.21` は最小 `bwrap` で確認済み。macOS の `--read-only` の deny は 2026-12-06 に確かめた（下の「実機確認の結果」）。macOS の `sandbox-exec` 隔離は 2026-12-17 に [agy 1.5.32 で確認した](../agy-darwin.md)。`live` / `mailbox` 対応が残る。`AGY_CONVERSATION_ID` 利用者は `ANTIGRAVITY_CONVERSATION_ID` へ移行が必要。
- **作業中の記憶の段 2 の判断（項目 8）**: codex Web 検索検出、実行中 worker への `queue`、親への taint 伝播方針。

## 実機確認の結果（2026-12-04、利用者の WSL）

結果は「期待どおり」「違う」「観察できなかった」の 3 つで書く。版は claude 2.1.332、codex-cli 0.172.0、agy 1.5.21、grok 1.0.92 である。

- **書き込みありの worker の sandbox から `env -u CASM_DEPTH casm open`**: どの場合も open の行・claude のセッション・Codex の thread は増えなかった（codex の worker 自身の thread 1 件を除く）。
  - codex の worker から `open claude`: 期待どおり。終了コード 12、`EPERM`。
  - codex の worker から `open codex`: 違う。終了コード 12 で止まったが、理由は sandbox の拒否ではない。worker 専用の `CODEX_HOME` に daemon の socket が無く、「app-server is not running」になった。
  - codex の worker で `CODEX_HOME=$HOME/.codex` に戻して `open codex`: 期待どおり。終了コード 3、realpath が `EACCES`。
  - claude の worker から `open claude`: 期待どおり。終了コード 12、`~/.claude/jobs` が `EROFS`。
  - claude の worker から `open codex`: 期待どおり。終了コード 3、sandbox の中では `/home` の所有者が別の uid に見え、所有者の検査で止まった。
  - agy の worker から `open claude` と `open codex`: 期待どおり。どちらも終了コード 3、sandbox の中で state のディレクトリの mode が安全でないと見え「Unsafe state directory」で止まった。
  - opencode の worker の 2 件: 観察できなかった（OpenCode Go の契約が無効だった。その後、利用者が解約したので扱わない）。
- **Codex の daemon が unload した thread への送信**: 期待どおり。open から約 1 分で 2 つの thread とも `notLoaded` になった。`casm send` は終了コード 0・`accepted` で返り、`thread/read` で読み戻した最後のユーザーのターンに本文が envelope つきで入っていた。`thread/read`・`thread/resume`・`turn/start` の応答の形は `test/fixtures/codex.appserver-unloaded-real-0.172.0.jsonl` に残し、テストで読む。
- **Grok の live 送信**: 違う。`casm send grok:<id> --via live` は終了コード 8、state `unknown`、「Invalid params」で終わり、本文は届かなかった。casm は ACP の `session/load` に `sessionId` だけを渡すが（`src/send.ts` の `sendGrokLive`）、grok 1.0.92 は `mcpServers` と `cwd` を必須にしている。`{"mcpServers":[],"cwd":<dir>}` を足すと `session/load` は通った。利用者は 2026-12-04 に、この送信を直すと決めた（spec の改訂として別に承認を取る）。
- **OpenCode の live 送信**: 観察できなかった（OpenCode Go の契約が無効だった。その後、利用者が解約したので扱わない）。
- **Grok の書き込みの境界**（`--sandbox workspace --always-approve`、一時 HOME）: 違う。casm の注記（`src/adapters/grok.ts`）は「`~/.grok` の設定と hook へ書ける」だが、grok 1.0.92 は `HOME` の `.grok` を読み取り専用にしていた（`Grok's own files in … are read-only in this sandbox, but for its worktrees and workspaces folders and this session's commands folder`）。worktree の中には書け、worktree の外（`/tmp` 以外）は `EACCES` で拒否された。shell 経由でも grok の組み込みの道具でも同じだった。`/tmp` は README のとおり書ける。`casm spawn grok -- hi`（書き込みあり）は終了コード 5 で止まり、shim の grok は起動されなかった。利用者の `~/.grok` は確認の前後で、常駐の leader が書くログと認証の更新の他は変わらなかった。
  - casm は grok に `--always-approve` を渡していない。headless の grok は承認を求められないため、書き込みの道具をそもそも実行しない（`permission required: … a headless run cannot ask for approval`）。
  - 利用者は 2026-12-04 に、grok の書き込みは登録しないまま残すと決めた。登録するには、`writeConfined` に版を入れることに加え、承認を省いて道具を実行させる設計の判断が要る。注記は実測に合わせて書き換える。grok のメジャー版かマイナー版が上がったら、この境界を確かめ直す。
- **codex の `--json` からの Web 検索の見分け**: 違う。codex 0.172.0 の `--json` は、Web 検索を `item.started` と `item.completed` の `type: "web_search"`（`action.type: "search"` と検索語つき）として出した。rollout にも検索の記録があった。casm は「codex は Web 検索を見せない」という前提で codex の worker を常に段階 2 にしている（`src/board.ts:348`）。利用者は 2026-12-04 に、常に段階 2 のままにし、`web_search` の事象で見分ける案は残件とすると決めた。

## 実機確認の結果（2026-12-06、利用者の Mac）

Mac は macOS 26.6.2、Node.js v24.22.1、agy 1.5.24 である。電源につなぎ、蓋を開けた状態で測った。2026-12-04 の Mac での全体実行は、電池駆動のまま蓋を閉じてスリープを繰り返したため使わない。

- **全体のテスト**: main（casm#25 まで）に rebase した版の初回は、390 件中 失敗 1・中断 1 だった。
  - `test/cloud.test.ts` の claude-cloud の spawn: 違う。テストが Linux の `script -c` の形を全 OS で期待していた。実装は macOS では argv を `script` へそのまま渡す。テストを OS ごとの形に合わせた。
  - `test/cli.test.ts` の引数検査のテスト: 5 秒の制限を超えた。WSL の全体実行でも 2 回中 2 回再現した（main だけなら 2.6〜2.9 秒で通る）。rebase で main の codex の 9 件のループが `test/board-taint.test.ts` に入り、単独でも 4.2 秒かかって 3 秒の上限を超えていた。互いに独立した起動を `Promise.all` でまとめて流すように直した。
  - 直した後は Mac で 3 回とも通過した（388 件、42〜44 秒）。WSL でも 3 回とも通過した（390 件、37〜38 秒）。
- **agy の `--read-only` の worker に worktree 内の canary を書かせる**: 期待どおり。agy 1.5.24 の worker は、ファイル編集の道具（`write_file`）でもシェルのコマンド（`echo AFTER > canary.txt`）でも「Matches user-configured deny rule」で拒否され、canary の SHA-256 は前後で変わらなかった。拒否したのは casm が `--settings` で渡す agy 自身の deny ルールで、macOS では casm の隔離は無い（spec K9）。そのため、この結果は登録の根拠にしない。
  - ssh のセッションから動かした agy は、casm を通さない `agy -p` でも認証を求めて 60 秒で止まった。agy の認証はログインのキーチェーン（サービス名 `gemini`、アカウント名 `antigravity`）にあり、ssh のセッションではキーチェーンを読めない（`security` が「User interaction is not allowed」を返す）。Mac の画面のターミナルで起動した tmux の中から動かすと認証が通ったので、観察はその中で行った。一時的な LaunchAgent を GUI ドメインに読み込んで `agy -p` を動かすと、認証が通って答えを返した（終了コード 0）。利用者の対話の ssh では、agy が求めたログインをその場で済ませると会話が始まった。ただし、その後に casm の作業から非対話の ssh で動かすと、また認証を求めて止まった。そのため、Mac で agy を非対話で動かすには、casm-hub や casm serve のような launchd の GUI ドメインで常駐するプロセスから起動する。`agy acp` は stdio のサーバーで呼び出し側の子プロセスとして動くので、ssh から起動すれば同じく認証で止まると見込む（試していない）。ssh から `casm spawn agy --device <Mac>` で launchd の serve に頼む経路も、まだ試していない。
  - 拒否された道具の呼び出しは、agy の result の `denied_actions` に載らなかった（`null`、status は `SUCCESS`）。そのため casm の記録は `done` で、`reason` は空だった。拒否は worker の返答の文面でしか分からない。

## 見送った欠陥（実害が出たら判断し直す）

- **全体のテストの時間が目標の 10 秒を超える**: 2026-12-04 に、1 ファイル 3 秒を超えていた `board`・`run`・`worktree` のテストを分割し、どのファイルも単独 3 回の中央値が 3.0 秒以下になった（最も長いのは `resume-lock.test.ts` の 2.97 秒）。全体は 32 回の中央値 15.3 秒・最大 16.4 秒（runner の単調時計の値）で、上限の 1 分には収まる。残りを縮めるには、プロセス起動を関数呼び出しに置き換える。
- **壁時計が前へ飛ぶ端末で、casm の期限が早く切れる**（`src/run.ts` の wait・cancel の猶予・resume のロック待ち、`src/open.ts` の open の解決）: 期限は `Date.now()` で計算している。2026-12-04 に、この WSL2 で `Date.now()` が約 32 秒ごとに +1.58〜1.77 秒飛ぶことを `performance.now()` との差で測った。テストは単調時計で測るように直した。
  - 見立て（本体）: 最悪の場合は、wait が約 1.8 秒早く終了コード 10 で返る、open の解決が早く 12 で終わる、cancel で worker が早く kill される。期限が数分なら影響は 1% 未満で、終了コードと stderr で気づける。
  - 見立て（sonnet）: 同じ。cancel の猶予の短縮が 5 秒超の終了処理と重なるのは 500 回に 1 回未満、open の解決で重なるのは 1000 回に 1 回未満。同じプロセスの中の期限は `performance.now()` に替えられ、別プロセスから渡る `notAfter` は壁時計のまま残す。
  - 取り返せない／気づけない: 該当しない。深刻度が高い: 該当しない。通常の使い方で頻繁: 該当しない。
- **同じ state で serve を 2 つ動かすと `maxPerDay` と `maxConcurrent` を超え得る**（`src/serve.ts` の op `open` と spawn）: `maxConcurrent` も、同時に動く数を数える `activeSpawns`（`src/serve.ts:91`）がプロセスの中の値なので、serve の数だけ上限を超え得る。
  - 見立て（本体）: 最悪の場合は、上限を「serve の数 - 1」回ぶん超える。頻度は 1000 回に 1 回より少ない。
  - 見立て（sonnet）: 最悪の場合は同じ（加算が 1 回失われて少なく数えることもある）。頻度は 1 万回に 1 回以下。1 プロセスの中では交錯しない。
  - 取り返せない／気づけない: 該当しない。深刻度が高い: 該当しない。通常の使い方で頻繁: 該当しない。
- **`test/codex-appserver.test.ts` の「no Upgrade answer … within a second on a 200 ms budget」が、手元の全体実行（WSL2）で 21 回に 1 回落ちた**（所要 419 ms、失敗の文面は取れていない）。macOS の全体実行 5 回と ubuntu の CI では落ちていない。
  - 見立て（本体）: 最悪の場合は、全体のテストが 1 回赤くなり再実行が要る。製品の挙動には影響しない。条件は、全体の並列実行で CPU が詰まること。頻度は約 5%。
  - 見立て（sonnet）: 最悪の場合は同じ。末尾の 30 ms 待ちの後の `quiet.closed` の検査が、close の検知に間に合わなかったと推測する。頻度は全体の並列実行で約 21 回に 1 回。
  - 取り返せない／気づけない: 該当しない。深刻度が高い: 該当しない。通常の使い方で頻繁: 該当しない。
  - 次に落ちたら、assert に文面を付けて原因を確定する。
- **`test/resume-lock.test.ts` の「20 fresh sessions」が、手元の全体実行（WSL2）で 21 回に 1 回落ちた**（読み込み時に始めた start と resume の連鎖の Promise が、すでに reject していた）。10 本の worker の同時起動が、`src/proc.ts` の起動待ち（5 秒の固定値）を超えたとみられる。
  - 見立て（本体）: 最悪の場合は、全体のテストが 1 回赤くなる。条件は、全体の並列実行中に worker の起動が重なること。頻度は約 5%。
  - 見立て（sonnet）: 製品で起きた場合も、start は終了コード 1 と `failed` のレコードで失敗が見え、子プロセスは kill される。通常の使い方（同時起動が少ない）では 1000 回に 1 回未満と見積もる。
  - 取り返せない／気づけない: 該当しない。深刻度が高い: 該当しない。通常の使い方で頻繁: 該当しない。
  - 次に落ちたら、`chains.catch(() => {})` で捨てている reject の内容を残して原因を確定する。
- **未知の status のレコードとロックが重なると、resume がロックの期限まで待って失敗する**（`src/state.ts:204` の `readRecord` は status を検証しない。`src/run.ts:336` は `running` 以外を待てる状態として扱う）:
  - 見立て（本体）: 最悪の場合は、resume が既定 2 秒（最大 10 秒）待ってから「Session is running」でなくロックの失敗で終わる。条件は、running・done・failed 以外の status のレコードと、保持中のロックが同時に在ること。casm はレコードを一時ファイルと rename で書くので、通常の使い方ではほぼ 0。
  - 見立て（sonnet）: 同じ。頻度は 1 万回に 1 回未満（版の混在か手で編集した state だけが元になる）。ロックが空いていれば未知の status でも resume が進む点も同じ欠けとして挙げた。
  - 取り返せない／気づけない: 該当しない（終了コードと 1 行のエラーで見える）。深刻度が高い: 該当しない。通常の使い方で頻繁: 該当しない。
- **Codex の socket の検査で、socket 自体の所有者の検査をテストが守っていない**: 他 uid を渡すテストは、ディレクトリの所有者の検査で先に止まる。ディレクトリは自分の所有で socket だけが他人の所有という配置は、`checkCodexSocket` に socket の uid を差し込む口が無いため一般ユーザーのテストでは作れない。検査の実装（`src/codex-appserver.ts:80-81`）は在る。

## 範囲の外とした前提

- **state のディレクトリの親は検査しない**: `ensureState`（`src/state.ts:120`）は state 自身の種別と mode だけを見る。`XDG_STATE_HOME` を他人が書ける sticky でない場所に置くと、他 uid が state ごと置き換えられる。agy の制御 socket の検査（自分以外の uid の socket を拒否する）も、この親が他 uid から書き換えられないことを前提にする。利用者は 2026-12-04 にこの前提を受け入れた。
- **`test/worktree.test.ts` の「parallel default workers get separate worktrees」が、全体実行で 16 回に 1 回、`Unexpected end of JSON input` で落ちた**（2026-12-03 まで。同日に macOS でファイルを 1 つずつ流したときにも 1 回）: その後、2026-12-04 までの計 185 回の全体実行で再現しなかった。原因は未調査。見立てと 3 条件の判定は、再現して原因が分かってから付ける。

## open の残り

- 書き込みありの worker の sandbox から `casm open` が止まるかは、2026-12-04 に確かめた（下の「実機確認の結果」）。opencode の worker は確かめていない（OpenCode Go を解約したため扱わない）。
- 2 端末の間で serve 経由の open を通すこと。
- 本当の境界に要る「利用者がその場にいる確認」（端末での確認入力、生体認証で開くキーチェーン）。

## 実装済みの範囲

- 作業中の記憶の段 2（2026-11-29）: `spawn --board rw|write|none`、worker の発言の `@agent-board` 行の relay、段階の判定（claude は stream-json の tool_use、codex は常に段階 2）、`rw` の worker へのプロンプトの前の注入、`status`・`ls` の `board` 欄。claude worker の出力は `--output-format stream-json --verbose` になった。設計は dotfiles の `docs/plans/agent-working-memory.md`。
- spawn / resume / status / ls / wait / send / prune / peers / serve / whoami（`claude`・`codex`・`agy`・`opencode`・`grok`、ただし `agy` の `live`/`mailbox` は無効）、timeout と孤児の判定、深さの上限、状態ディレクトリの mode と symlink の拒否、handle ごとのロックと回収、Codex / OpenCode / Grok の live 送信、torifune `/v1` mailbox（health protocol version 検証）、`@<participant>` 送信、envelope、whoami（`CASM_SELF` + agent 固有環境変数）。
- `agy` の隔離: Linux では最小 `bwrap` と `agyEnv`（秘密・`ANTIGRAVITY_*`・非制御 `CASM_*` を除外）で動かす。`/` と OAuth token は読取専用 bind とする。非 Linux の `--read-only` はホーム未隔離で動く。
- 書き込み登録済み環境: Linux は `codex-cli 0.172.0`・`2.1.332 (Claude Code)`・`agy 1.5.21`・`opencode v2.2.5`。macOS は `codex-cli 0.167.1`・`2.1.332 (Claude Code)`・`agy 1.5.32`。
- handle は `[<deviceId>/]<agent>:<nativeId>` と `<deviceId>/tf:<torifuneSessionId>` の解析・ローカルおよび `casm serve` 経由のリモート実行・配送を実装済み。

## 承認済みの設計（転記）

2026-11-28 に承認した設計の、未実装の行と残る決定。

### 未実装の契約（spec の Contract Delta から転記）

- 足す: C4 send — `casm send <target> [--from <handle>] [--via live|mailbox] -- <message>` が、target の agent の能力表で届け方を選ぶ。既定の候補は live（Codex `queue`、OpenCode HTTP prompt API、Grok ACP leader）→ mailbox（torifune device daemon。次ターン注入 hook を持つ agent のみ）。標準出力に JSON `{route, state, messageId}` を出し、`state` は live なら `accepted`、mailbox なら `stored`（受信箱に保存済み。次の hook で渡る。モデルが読んだ保証ではない）。どの候補も使えなければ非 0 終了し、候補ごとの不可理由を stderr に出す。headless resume へ黙って切り替えない。live で応答が失われ受理が不明なときは `state: unknown` で非 0 終了し、自動で再送しない（守るもの: 能力表ごとに選ばれる経路のテスト、全候補不可のときの終了コード・理由のテスト、受理不明時に再送しないテスト）
- 足す: C5 participant send — target が `@<participant>`（`@muse`、`@dot`、`@grok-bot:<name>` など）のとき、torifune CLI を shell を介さず引数配列 `send [--wait <秒>] <participant> <text>` で起動して参加者メッセージとして送る。`--wait <秒>` 指定時は `reply_to` が一致した返信を出力する（守るもの: torifune CLI を偽バイナリにしたテストで、argv と、`;` や `--wait` を含む本文がそのまま 1 引数で渡ることを確かめる）
- 足す: C9 whoami と送信元 — `casm whoami` は `CASM_SELF`、次に agent 固有の手がかりから自 handle を出し、決まらなければ非 0 終了する。送信元は `--from` > `CASM_SELF` > whoami の順で決め、決まらなければ `unknown` とする。mailbox 送信で送信元の torifune session がない場合は、casm 用の manual session（1 端末に 1 つ）を送信元にする（守るもの: 環境変数ごとの whoami テスト、送信元決定順のテスト）
- 足す: C10 torifune adapters — torifune device daemon の adapter 種別に `agy`・`opencode`・`grok` を足す。agy は `PreInvocation` の `injectSteps`、OpenCode は server plugin の `prompt` hook で、root session の登録と次ターン配送を行う。grok には注入 hook がないため登録だけとし、casm の能力表では mailbox 不可にする（守るもの: torifune 側に、agy と opencode では「root session の hook 入力 → 台帳に登録」「未 ack メッセージ → 次ターン注入の出力」「検証済み表にない版 → 注入せず mailbox のみ」の 3 テスト、grok では「root session の登録」「未 ack メッセージがあっても注入の出力を出さない」の 2 テスト。casm 側に「grok 宛ての send で mailbox が候補に入らない」テスト）
- 足す: C12 端末つき handle — handle は次の 2 形とする。`[<deviceId>/]<agent>:<nativeId>`（casm が起動した worker と、casm が native ID を知っている session。別端末のものは宛先端末の casm serve が手元のレコードで解決する）と、`<deviceId>/tf:<torifuneSessionId>`（torifune の別端末 session 一覧に載る session。native ID は一覧に載らないため torifune の session ID で指す）。端末の部分を省いた handle は手元の端末を指す。`<deviceId>` は torifune device daemon の端末 ID。`casm peers` は torifune の `device remote peers` と別端末の session 一覧から、端末 ID・ラベル・各 session の `tf:` handle と harness 種別を出し、casm serve が動く端末ではその serve から得た `<agent>:<nativeId>` handle も出す（守るもの: 2 形の handle の解析と表示の往復テスト、端末の部分がない handle が手元を指すテスト、torifune の一覧の fixture から `tf:` handle を組み立てるテスト）
- 足す: C13 端末をまたぐ send — 宛先が `tf:` handle なら、mailbox は torifune の端末間配送（`toDeviceId`・`toSessionId`）で送る。宛先が `<agent>:<nativeId>` の別端末 handle なら、宛先端末の casm serve へ `send` 依頼を送り、その端末で C4（live か mailbox）を実行させる。C4 の `state` に `relayed`（relay が受け取り、宛先端末での保存は未確認）を足し、端末間の mailbox は宛先端末の保存を確認するまで `stored` と報告しない。宛先端末の casm serve が C14 の稼働表示で生きていなければ、`<agent>:<nativeId>` 宛ては不可として理由を返す（守るもの: daemon の HTTP API を偽サーバーにしたテストで `toDeviceId` と `toSessionId` が付くこと、宛先端末の保存確認前は `relayed`・確認後は `stored` になること、serve 不在時の拒否と理由）
- 足す: C14 casm serve — 各端末で常駐する `casm serve` は、起動時に torifune に casm serve 用の session を 1 つ登録し、その session の受信箱に届いた依頼を処理する。稼働中は 60 秒ごとに稼働表示（torifune の session 状態の更新）を出し、180 秒更新のない serve は停止とみなす。依頼は JSON `{protocol: 1, requestId, op, targetHandle?, agent?, prompt?, message?, cwd?, write?, model?, workerTimeout?, deadline, from, depth}` で、`op` は `spawn|resume|send|status|wait|list`。`targetHandle` は resume・send・status・wait の対象で、宛先端末のレコードで解決し、見つからなければ理由つきで拒否する。`deadline` を過ぎた依頼は実行しない。`requestId` ごとに処理状態と結果を保存し、同じ `requestId` の再送には保存した結果を返して二重に実行しない。結果を保存してから torifune で返信し、ack する。受け付けるのは、torifune が同じ所有者の有効な端末と判定し、かつ `serve.json`（casm 状態ディレクトリ、0600）の `allowedDevices` に載る端末からの依頼だけで、さらに `serve.json` が許す `op`・agent・cwd の親ディレクトリ・`write` の組だけを実行する。`serve.json` がなければ全依頼を拒否する。spawn の上限は依頼の `depth` を信用せず、`serve.json` の `maxConcurrent`（既定 2）と `maxPerDay`（既定 20）で受け側が数える。`depth` が整数でない・欠けている・C7 の上限以上の依頼は拒否する。拒否は理由つきで返信する（守るもの: `serve.json` なしで全拒否、`allowedDevices` 外・方針外の op・agent・cwd・`write` の拒否、`maxConcurrent` 超過の拒否、`deadline` 切れの不実行、同じ `requestId` の再送で 1 回だけ実行されること、存在しない `targetHandle` の拒否、許可された spawn の実行と返信のテスト。偽の torifune 受信箱で確かめる）
- 足す: C15 端末をまたぐ spawn / resume / status / wait — `casm spawn <agent> --device <deviceId> ...` と、別端末の handle への `casm resume`・`casm status`・`casm wait` は、宛先端末の casm serve へ C14 の依頼を送り、返信の JSON を C1〜C3 と同じ形（`status` のフィールド）で出す。worker の実行期限は `--timeout`（依頼の `workerTimeout`）、返信を待つ期限は `--reply-timeout`（既定 60 秒、依頼の `deadline` に使う）で別に指定する。返信が `--reply-timeout` 内に来なければ `status: unknown` で非 0 終了し、自動で再送しない。手で再送するときは `--request-id` で同じ ID を渡せる（守るもの: 偽の torifune で依頼の内容と返信の受け渡し、返信なしで `status: unknown` になるテスト、同じ `--request-id` の再送で二重に起動しないテスト）

### 決定（spec の Key Decisions から転記）

- **K3: mailbox は torifune device daemon の HTTP API を Unix socket 経由で直接呼ぶ** — 宛先は `GET /v1/sessions` から agent 種別と native session ID が一致する root session を探して torifune の session UUID を得る。0 件・複数件は推測せずエラーにする。`POST /v1/messages` には casm が生成した `messageId` を付け、同じ ID での再試行で重複しないようにする。socket は `TORIFUNE_DEVICE_HOME` があればその下、なければ `$XDG_STATE_HOME/torifune/device/device.sock`。接続と応答に 10 秒の期限を置く
  - 参照: `torifune/packages/device/device-server.ts:223-425`、`torifune/packages/device/device-types.ts:275-291`（Session の id と nativeSessionId）、`:887-907`（send の UUID 要求）、`torifune/packages/device/device-store.ts:2151-2174`（messageId の重複排除）
- **K4: 参加者送信は torifune CLI を `execFile` の引数配列で呼ぶ** — 参加者鍵と relay 認証は torifune の CLI が持ち、casm は鍵を読まない。文法は `send [--wait <秒>] <to> <text>`
  - 参照: `torifune/packages/device/torifune.ts:453`、`:311`
- **K5: torifune の adapter 種別追加は torifune リポジトリで行い、検証済み版表は実機確認後にだけ足す** — 既存の規律（実機で起動・resume・配送・reply・ack を確認した版のみ hook 配送を有効にする）を守る。インストール済みの Claude 2.1.332 / Codex 0.166.0 は現在の検証済み表（2.1.322 / 0.167.1）にないため、plan-3 で実機確認して追記する
  - 参照: `torifune/packages/device/device-adapters.ts:31-34`、`torifune/packages/device/device-types.ts:52`
- **K6: delegation とは独立。`--record` 指定時だけ delegation 台帳へ記録** — ユーザー回答「独立、台帳だけ任意記録」。記録の引数形は plan-2 で `delegation record --help` を読んで決める（仮決定）
  - 参照: `~/.local/bin/delegation`
- **K7: send は headless resume に自動で落とさない** — TUI で開いているセッションへ別プロセスから resume した場合の挙動は未確認（`docs/plans/casm-research/research.md` 観察 1）。分岐や競合を黙って起こさないため、resume は明示の `casm resume` に限る
- **K8: 書き込み境界は各 CLI の自前 sandbox に任せ、確認できない agent の `--write` は拒否する** — cwd の検査だけでは worktree 外への書き込みを防げない（reviewer 全員の指摘）。外側に bwrap を重ねる案は、Linux 専用で macOS を対象にできないこと（ユーザー指示「macも考慮してほしい」）、Codex・Claude・grok が内部で bwrap / Landlock / Seatbelt を使うため重ねると動かない恐れがあること、各 CLI の認証・セッション保存先を agent ごとに許可し続ける保守がかかることで却下した。Codex と grok は Linux では Landlock、macOS では Seatbelt で書き込み先を CWD・一時ディレクトリ・自身の保存先に限る。ただし grok の `workspace` と `read-only` は `~/.grok` 全体（設定を含む）に書け、macOS ではシェルコマンドも `~/.grok` 全体に書けるため、worker が自分の設定を書き換えて次回の権限を広げる余地が残る。そこで `writeConfined` の条件に「設定ファイル・hook を書けないこと」を含め、grok は満たすプロファイルを確認するまで false とする。Claude の sandbox は Bash にかかるもので、Edit / Write ツールは permission で絞るため、両方で worktree 外と設定ファイルを拒否できるか実機で確かめる。OpenCode は sandbox がなく、agy の `--sandbox` は help 上「terminal restrictions」でファイル編集ツールへの効き方が不明なため、確認できるまで `--write` を拒否する
  - 参照: `~/.grok/docs/user-guide/18-sandbox.md:3`（Landlock on Linux, Seatbelt on macOS）、`:29`（`workspace` は CWD・`~/.grok/`・一時ディレクトリだけに書ける）、`:49`（`read-only`）、`:64`（macOS ではシェルコマンドが `~/.grok` 全体に書ける）
  - 参照: `docs/plans/casm-research/report-clis.md` g 節（Codex `workspace-write`、OpenCode に sandbox flag なし、agy `--sandbox`）
- **K9: 他 agent からのメッセージが指示として実行されることは、受信側 agent の権限で止める** — casm は人が開いている対話セッションの振る舞いを制御できない。casm が守るのは、メッセージ本文が casm 自身の挙動（起動 argv、権限、宛先）を変えないことと、C6 の envelope で出所を示すことまで。worker の既定権限は書き込みを止めるが、読み取りは各 CLI の sandbox が許す範囲（多くは利用者が読めるファイル全体）に及ぶ。そのため、悪意ある依頼を受けた worker が worktree の外の秘密を読み、結果や provider へ渡すことは casm では防げない。casm serve では、依頼を受ける端末を `allowedDevices` で、cwd を `serve.json` で絞り、結果は依頼元の session にだけ返す。読み取り範囲まで絞りたい場合は、各 CLI の読み取りを制限するプロファイル（例: grok `strict`）を `serve.json` の agent ごとの設定で指定できるようにする（仮決定、plan-5 で確定）
- **K11: 端末をまたぐ経路は torifune の端末間配送の上に作り、別端末での実行は受け側の明示の方針でだけ許す** — ユーザー回答「またぐ。契約は今、実装は後」。torifune は同じ所有者の端末どうしの登録・証明書の照合・暗号化配送・別端末の session 一覧を実装済みで、casm が独自の通信路や鍵を持つ必要はない。一方、別端末からの依頼で CLI を起動するのは、その端末の利用者が見ていない実行になる。そこで既定は全拒否とし、端末ごとの `serve.json` で op・agent・cwd・write を絞る。依頼の本文は torifune の E2EE で運ばれ relay は読めないが、受け側では他 agent からのデータとして扱う（K9）。handle に端末を含める形はここで決める（後から変えると保存済みの handle が読めなくなるため）。torifune の別端末 session 一覧は native session ID を載せないため、一覧から作る handle は torifune の session ID を使う `tf:` 形とし、native ID での指定は宛先端末の casm serve が解決する。依頼には `requestId` と `deadline` を付ける。torifune の端末間配送は未取得のフレームを期限なく保持するため（`device-remote.md:151-157`）、返信を待ちきれなかった依頼が後から届いて実行されうる。そこで受け側が期限切れを実行せず、同じ ID を二重に実行しない
  - 参照: `torifune/packages/device/device-types.ts:170-205`（`DirectorySession` は session ID と harness 種別を持ち、native session ID を持たない）
  - 参照: `torifune/docs/device-remote.md:3`（同じ所有者の端末の登録と暗号化フレーム）、`:77-85`（`toDeviceId` と `toSessionId` での送信）、`:89-99`（別端末の session 一覧）、`:171-176`（端末の失効）
- **K10: C9 whoami は送信元の決定に要る** — mailbox 送信は torifune の送信元 session を要求し（`device-types.ts:887-903`）、Claude / Codex の通常のシェルには自セッション ID の環境変数がない（`docs/plans/casm-research/report-clis.md` d 節）。agent 固有の手がかり（Claude の SessionStart hook で `CLAUDE_ENV_FILE` に書く方法、`GROK_SESSION_ID` がツールの環境に出るか）は plan-2 / plan-3 で実機確認し、確認できたものだけ実装する

### リスク（spec の Risks から転記）

- **R1**: 各 CLI の出力 JSON の形が版で変わる → adapter の `parseOutput` を実出力から作り、実機確認した版の出力をテストの fixture に残す
- **R2**: 相互起動の連鎖による課金の暴走 → C7 の深さ上限（既定 2）と C11 の timeout。悪意ある worker が環境変数を書き換える場合は防がない（協調的な上限）
- **R3**: worker 起動はプロンプトを各 provider へ送る。torifune 参加者は本人以外の agent → 送る内容の判断は呼び出し元 agent に残る（K9）。README に明記する
- **R4**: opencode gate 撤廃で、非公開データを OpenCode provider へ送る誤操作を hook が止めなくなる → ユーザー指示による残余リスク。`delegation offload` の検査は残る
- **R5**: torifune daemon が未導入（`~/.local/state/torifune/device/` が存在しない） → mailbox 経路は plan-3 で導入手順を人に依頼してから確認する
- **R6**: 各 CLI の sandbox は自身の保存先（例: grok は `~/.grok`、macOS ではシェルコマンドから `~/.grok` 全体）への書き込みを許すため、worker が自分の設定を書き換えて次回以降の権限を広げる余地が残る → CLI ごとの既知の残余として README に記載する。CLI の版で sandbox の範囲が変わりうるため、`writeConfined` は確認した版と OS を添えて記録し、未確認の版では警告を出す
- **R8**: casm serve は別端末からの依頼で CLI を起動するため、許可した端末の agent が乗っ取られると、`serve.json` が許す範囲で別端末の worker を動かし、その worker が読めるファイルの内容を結果として持ち帰れる → 既定は全拒否、許可は端末ごとに人が `serve.json` を書く（`allowedDevices`・op・agent・cwd・回数の上限）。worker の既定は読み取り専用（C8）だが読み取り範囲は CLI の sandbox に依存する（K9）。端末の失効は torifune の `owner revoke` で行う
- **R9**: 別端末へのメッセージは、受信端末が長く戻らないと relay の枠を使い続け、枠を空けるには端末の失効（取り消せない操作）が要る（`torifune/docs/device-remote.md:151-157`） → casm は端末間の送信を自動で再送せず（C13・C15）、上限エラーをそのまま返す
- **R7**: この端末は Linux（WSL）で、macOS の実機確認をここからは行えない → 偽 CLI を使うテストは GitHub Actions の macOS runner で流す。実 CLI の sandbox 確認は利用者の Mac で行ってもらう手順を plan-2 に書き、確認できるまで macOS の `writeConfined` は false とする
