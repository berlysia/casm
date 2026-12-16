# casm の画面をホストで検査し、撮影する

[プロジェクトの検査](project.md#検査と撮影をまとめる) に `--screenshot` を設定すると、hub が作業中のブランチで画面テストを実行し、確認用の画像を保存します。設定はプロジェクトごとに 1 回行います。

**設定はすべての作業ブランチに適用されます。** 各ブランチのコードが worker の sandbox の外で、hub の権限で動きます。設定前に [通信先や書き込み先](#ホストへの影響) と、各ブランチに `test/web-ui/verify-shot.ts` があることを確認してください。

## 設定する

プロジェクトの管理者が自分の端末で次のコマンドを実行します。プロジェクト名が `casm-ui` でなければ読み替えます。

```sh
casm project verify casm-ui --timeout 1800 --screenshot -- /bin/sh -ec '
  test -f test/web-ui/verify-shot.ts || { echo "test/web-ui/verify-shot.ts がありません。main を取り込んでください" >&2; exit 1; }
  export CASM_TEST_CHROMIUM=1
  TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
  export TMPDIR
  pnpm install --frozen-lockfile >&2
  pnpm exec playwright install --only-shell chromium >&2
  pnpm run build:web >&2
  pnpm run typecheck >&2
  pnpm run lint >&2
  node --test --test-timeout=60000 test/project-auto-policy.test.ts test/web-decisions-api.test.ts test/project-cli-help.test.ts test/project-verify.test.ts test/project-preview.test.ts test/project-diagnostics.test.ts test/web-model-content.test.ts test/web-model-status.test.ts test/web-model-timeline.test.ts test/web-server.test.ts test/web-css.test.ts test/project-state.test.ts test/progress.test.ts test/project-answer.test.ts test/project-watch.test.ts test/project-hub.test.ts test/project-review-thread.test.ts test/web-push.test.ts test/project-web-notify.test.ts >&2
  specs="test/web-ui/layout.spec.ts test/web-ui/rendering.spec.ts $(grep -l CASM_TEST_CHROMIUM test/web-ui/*.spec.ts)"
  pnpm run test:web $specs >&2
  node test/web-ui/verify-shot.ts
'
```

作業途中にもホストで同じ検査と撮影を行う場合は、上の設定の `--screenshot` の直後に `--preview` を加えます。ブランチのコードをホスト権限で実行する機会が増えます。[依頼方法と制限](project.md#作業途中で画面を確認する)を確認してください。

撮影を始める前の設定に戻すときは、次を貼ります。

```sh
casm project verify casm-ui -- /bin/sh -ec 'pnpm install --frozen-lockfile && node --test --test-timeout=60000 test/project-verify.test.ts && pnpm run typecheck && pnpm run lint'
```

撮影を有効にした場合、撮影前の処理が 1 つでも失敗すると、撮影に進まず検査全体が失敗します。各段階のログは標準エラーに流し、標準出力には PNG だけを出します。

## ブラウザと対象の画面テスト

作業ブランチのホスト検査は Chromium を使います。撮影を有効にするコマンドは `layout.spec.ts`、`rendering.spec.ts` と、先頭に `// CASM_TEST_CHROMIUM` というコメントがあるテストを選びます。このコメントで検査対象を選びます。撮影用の `verify-shot.ts` には環境変数 `CASM_TEST_CHROMIUM=1` を渡します。

### develop の公開検査

[公開検査の設定](project.md#取り込み先と検査済みのブランチを分ける)にある `test/verify-release.sh` は `CASM_RELEASE_UI=1` を指定します。ブラウザと対象の組み合わせは `playwright.config.ts` にまとめています。Chromium と WebKit の両方で検査が通ったコミットだけを公開します。

- Chromium で全ファイルを実行します。localhost の HTTPS サーバーは IPv4 で待ち受けるため、Chromium からも同じアドレスに接続します。パスキー登録と署名を伴う操作には Chromium の仮想認証器を使います。
- WebKit では `mobile-fit`、`page-overflow`、`thread-layout` のうち幅 320、375、390 px のケースを追加で実行します。端末登録画面の表示、プロジェクト一覧、会話、入力、ファイル一覧、スクロールなどをテスト用データで確かめます。実際の登録と署名、ホイール操作が必要な `mobile-zoom` は Chromium だけで検査します。実機の Safari での操作は含みません。

## 撮る画面を足す

- 撮影スクリプトは `test/web-ui/verify-shot.ts` です。同じフォルダーの `*-scenes.ts` を名前順にすべて撮り、テストもすべて実行します。
- 画像には、デフォルトブランチ（`origin/main` など）から変わった `*-scenes.ts` の場面だけを載せます。縮小せず縦に並べ、それぞれの上にファイル名を書きます。人と点検の担当が一目で見られるよう、縦は約 4000px で止めます。1 つ目の場面だけは、それより高くても載せます。hub が受け取る画像の上限は 1 枚 8 MiB で、これも超えないようにします。
- 画像の先頭には、変えた場面の数と載せた数を書きます。末尾には、上限に収まらず載せなかった変更場面と、変えていない場面の名前を書きます。並べ方は `test/web-ui/verify-sheet.ts` にあります。
- 画面の見た目を変えるブランチでは、変えた画面を撮る `*-scenes.ts` を足すか変えます。その場面が検査の画像に載ります。
- 共通の見た目だけを変えるときなど、場面を足すのが合わないブランチもあります。`src/project/web/client` か `src/project/web/static` を変え、場面を変えていないブランチでは、代表の場面（`verify-sheet.ts` の `STAND_IN_SCENE`）を載せます。場面も画面のファイルも変えていないブランチは、場面の名前だけの小さな画像になります。
- 承認後の検査は、作業場所を複製した中で動きます。複製の中ではデフォルトブランチを指す名前が作業ブランチ自身を指すため、hub が比べる相手を環境変数で渡します。統合した結果を検査するときは、取り込み先のコミットを `CASM_VERIFY_BASE` で渡します。承認後のどの検査でも、デフォルトブランチを知っている元のリポジトリを `CASM_VERIFY_REFS` で渡します。
- 画面を足すときは、`sceneSheet(browser)` を公開する `*-scenes.ts` を追加します。Playwright の Browser を受け取り、PNG の Buffer を返す関数です。試験用のデータだけを使います。
- 並行するブランチの衝突を避けるため、撮影スクリプトはどのブランチでも同じ内容に保ちます。
- 場面が 1 つもなければ失敗します。`--screenshot` は画像がないと検査に通らないためです。

## ホストへの影響

- **権限**: 設定はプロジェクトの全作業ブランチに適用されます。ブランチのコードが worker の sandbox の外で、hub の権限で動きます。撮影スクリプトがないブランチは検査に失敗します。
- **通信先**: npm のレジストリ、Playwright の配布元、手元の pnpm を包む検査ツールがあればその一覧の取得先です。
- **導入されるもの**: 画面を表示しない Chromium（約 206 MB）と ffmpeg（約 3 MB）が、macOS では `~/Library/Caches/ms-playwright/` に入ります。同じ版があれば取得しません。使われなくなった古い Playwright のブラウザは消えることがあります。
- **worktree の外への書き込み**: 上のブラウザに加えて、pnpm の保管庫とキャッシュ、一時フォルダーに書き込みます。
- **worktree の中への書き込み**: `node_modules`、`.web-dist`、`.tmp` に書き込みます。どれも Git の対象外です。
- **納品時**: hub が casm の状態フォルダーに一時的な複製を作り、依存の導入からやり直します。複製は検査後に消えます。
- **ポート**: `web-server.test.ts`、`project-web-notify.test.ts` の `ntfySender` のテスト、一部の画面テストが 127.0.0.1 のポートを一時的に開きます。

## 最初の実行で確かめること

- 依存パッケージの導入から撮影までが、制限時間の 1800 秒に収まるか。
- 文字を読めるか。画像にはブランチで変えた場面だけを、縦約 4000px・8 MiB までの範囲で載せます。
- 対象の画面テストが Chromium で通るか。
