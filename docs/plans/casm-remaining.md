# casm の残作業

casm は、Claude Code・Codex・Antigravity（`agy`）・OpenCode・Grok Build の 5 つの CLI が互いを worker として起動・再開し、互いのセッションと torifune の参加者（Muse / Dot / Grok Bot）へメッセージを送るための CLI である。この文書は、承認済みの設計のうちまだ実装していない部分と、次の作業で最初にすることをまとめる。調査資料は `docs/plans/casm-research/` にある。

## 次にすること

1. **Mac で実機確認する**: README の「Mac での実機確認」の手順で、Codex と Claude の書き込み境界を確かめ、通った版を `writeConfined.darwin.verifiedVersion` に入れる。
2. **Codex の対話セッションへの live 送信を 1 回確かめる**: 対話の codex を開き、その thread ID に `casm send codex:<id> -- ...` を送り、対話側に届くことを確かめる。動いていない thread 宛ての送信は Linux で確かめ済みで、終了コード 0・`accepted`・0.35 秒で返った（キューに入っただけで、届いたかは未確認）。
3. **Claude の書き込み境界を確かめ直す**: Linux の確認では、Write ツールの書き込みを利用者の PreToolUse hook が Claude 自身の確認より先に止めたため、Claude の file ツールの境界を確かめられなかった。`--allowedTools` を `Edit(./**)`・`Write(./**)` のように作業ディレクトリに限る形に変えるかを決め、その hook を通らない条件で確かめ直す。
4. **worker プロファイルを作る**（2026-11-28 に利用者が決定。別セッションで、Document Workflow で計画して承認を得てから実装する）: worker として動く agent と、人と対話して判断する主体として動く agent とでは求められることが違うので、casm が起動する worker には利用者の設定をそのまま載せず、worker 用の設定で起動する。
   - 決定の元になった観察: いまの claude worker は `--setting-sources user` で起動するため、利用者の hook・CLAUDE.md・スキルが worker にも載る。Linux の確認で、利用者の hook が sandbox の外で動き、読み取り専用の worker でも cwd に記録ファイルを作った（`.claude/.cc-writes`、`.tmp/sessions/<id>/`）。既定の worker は読み取り専用という C8 とずれる。短い試験文 1 ターンで約 0.47 USD、キャッシュ読み約 12.8 万トークンかかった。
   - 方針: adapter ごとに worker プロファイルを持つ。利用者の設定は読み込まず、casm が渡す worker 用の設定だけで起動する。worker 用の設定には、残す guard の hook（破壊的な操作や秘密情報を止めるもの）、最小限の指示、役割を伝える system prompt の追記を入れる。役割の指示は「人に質問できない。brief の範囲で完結し、結果・残作業・plan にない判断を返す。commit・push・承認の手順は行わない」の趣旨にする。中身は dotfiles の worker 用ファイル（置き場所は計画で決める）で管理する。codex（`--ignore-user-config`・`--ignore-rules`）など他の agent にも同じ考えを広げる。
   - 最初に実機で確かめること: claude の `--setting-sources` から user を外したとき、`~/.claude/CLAUDE.md`・スキル・plugin・MCP が読まれなくなるか（settings とは別の仕組みで読み込まれる可能性がある）。外した状態で認証が通るか。worker 用の設定に書いた hook だけが動くか。codex の 2 つのフラグで AGENTS.md と rules がどう変わるか。
   - 既定の権限も改める（2026-11-28 に利用者が指摘。「普通に変更操作できてくれないとワーカー失格」）: いまは既定が読み取り専用で、`--write` も Linux の codex でしか通らないため、claude worker にはファイルを変更させる手段がない。改める方向は次のとおりで、計画で確定する。何も指定しなければ worktree の中への書き込みを許す。`--cwd` が worktree の最上位でなければ、casm が worker 用の worktree を作ってそこで起動する。読み取り専用は明示の指定（例: `--read-only`）にする。worktree の外と設定ファイルへの書き込みは、これまでどおり各 CLI の sandbox で止め、確かめていない agent と OS の組では書き込みを黙って許さず理由を付けて止める。claude の書き込み境界は、worker プロファイルで利用者の hook を外した状態で確かめ直し、通れば claude も書き込みを許す。
   - 変える契約: spec の C8（既定の worker の権限）と、claude・codex adapter の起動引数。承認済みの spec を改訂して承認を取り直す。
5. **casm を使えるようにする**: PATH に置く方法（`pnpm link` か `~/.local/bin` への配置）と、各 agent に casm の存在と使い方を知らせる手段（Claude のスキル、Codex の AGENTS.md など）は、どの plan にも入っていない。
6. **plan-3 以降**へ進む（下の「分割」）。

## 分割

- **plan-3**: agy / opencode / grok の adapter（C1・C2・C4 の live）、torifune 側の adapter 追加と検証済み版の追記（C10）、mailbox 経路（C4）、agent 固有の手がかりによる whoami（C9）。torifune の `/v1` API への依存は casm 内の mailbox の窓口（port）に閉じ、起動時に `/v1/health` の protocol version を確かめ、合わなければ mailbox を不可として理由を返す。torifune の device daemon はこの端末に未導入（`~/.local/state/torifune/device/` がない）なので、先に利用者に `pnpm run setup` を頼む。torifune の検証済み版の表（Claude 2.1.322 / Codex 0.167.1）は、インストール済みの Claude 2.1.332 / Codex 0.166.0 を含まない。
- **plan-4**: torifune の参加者への送信（C5）。
- **plan-5**: 端末をまたぐ経路（C12〜C15）。torifune の端末登録を WSL と Mac の 2 台で済ませてから実機で確かめる。

## 実装済みの範囲

- spawn / resume / status / ls / wait（claude・codex）、timeout と孤児の判定、深さの上限、状態ディレクトリの mode と symlink の拒否、handle ごとのロックと回収、Codex への live 送信、envelope、whoami（`CASM_SELF` のみ）。
- `--write` は Linux の `codex-cli 0.166.0` だけで使える。claude と macOS は未確認で拒否する。
- handle は `[<deviceId>/]<agent>:<nativeId>` と `<deviceId>/tf:<torifuneSessionId>` を解析する。別端末への実行と配送はまだ使えない。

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
