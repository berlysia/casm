# casmの画面をホストで検査し、撮影する

プロジェクトに `--screenshot` で [撮影付きの検査](project.md#検査と撮影をまとめる) を設定すると、hubが各作業ブランチで画面テストを実行し、確認用のPNGを保存します。

設定は全作業ブランチに適用されます。コードはworkerのsandboxの外でhubの権限で動きます。[通信先と書き込み先](#ホストへの影響) を確認し、各ブランチに `test/web-ui/verify-shot.ts` があることを確かめてください。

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

次は撮影を外し、依存の導入、`project-verify.test.ts`、型検査、lintだけを実行する設定例です。元に戻す場合は、変更前に控えた設定を使います。

```sh
casm project verify casm-ui -- /bin/sh -ec 'pnpm install --frozen-lockfile && node --test --test-timeout=60000 test/project-verify.test.ts && pnpm run typecheck && pnpm run lint'
```

撮影を有効にした場合、撮影前の処理が1つでも失敗すると、撮影に進まず検査全体が失敗します。各段階のログは標準エラーに流し、標準出力にはPNGだけを出します。

## ブラウザと対象の画面テスト

ホスト検査ではChromiumを使います。上のコマンドは `layout.spec.ts`、`rendering.spec.ts` と、`CASM_TEST_CHROMIUM` を含むテストを選びます。撮影も `CASM_TEST_CHROMIUM=1` でChromiumを指定します。

### developの公開検査

[公開検査の設定](project.md#取り込み先と検査済みのブランチを分ける)にある `test/verify-release.sh` は `CASM_RELEASE_UI=1` を指定します。

ブラウザと対象の組み合わせは `playwright.config.ts` にまとめています。ChromiumとWebKitの両方で検査が通ったコミットだけを公開します。

- Chromiumで全ファイルを実行します。localhostのHTTPSサーバーはIPv4で待ち受けるため、Chromiumからも同じアドレスに接続します。パスキー登録と署名を伴う操作にはChromiumの仮想認証器を使います。
- WebKitでは `mobile-fit`、`page-overflow`、`thread-layout` のうち幅320、375、390 pxのケースを追加で実行します。
- 端末登録画面の表示、プロジェクト一覧、会話、入力、ファイル一覧、スクロールなどをテスト用データで確かめます。実際の登録と署名、ホイール操作が必要な `mobile-zoom` はChromiumだけで検査します。実機のSafariでの操作は含みません。

## 解説用の画像を撮り直す

[プロジェクトの作成例](project.md#web-uiでプロジェクトを作る) はリポジトリ直下で次の手順で撮ります。依存パッケージを導入した環境で実行します。

```sh
pnpm exec playwright install firefox
pnpm run build:web
node test/web-ui/project-create.ts
```

`--api` は付けません。`shot-fixture.ts` の `serveWorkspace` が画面と固定のAPI応答を返し、別の接続先へのリクエストを遮断します。実際のhubやプロジェクトは使いません。

- `shots/project-create-details.png` には架空の `my-app` と調整役の設定が、`shots/project-create-empty.png` には候補がない場合の案内が写ります。
- モバイル版の `shots/project-create-mobile.png` も更新されます。公開前に名前とパスが撮影コードの固定値に一致することを確認します。

ホスト検査では `docs-project-scenes.ts` が同じ2場面を並べます。左では作成でき、右では設定例が出て作成できないことを確認します。検査画像に載る条件は次の節のとおりです。

## 撮る画面を足す

- 撮影対象と上限: `test/web-ui/verify-shot.ts` が同ディレクトリの `*-scenes.ts` を名前順に確認・撮影します。`*.spec.ts` は撮影前の `pnpm run test:web` で実行します。
- 画像にはデフォルトブランチ（`origin/main` 等）から変わった場面だけを縮小せず縦に並べ、各場面の上にファイル名を書きます。
- 本人と点検の担当が一目で見られるよう、縦は約4000pxで止めます。最初の場面だけはそれより高くても載せます。上限は1枚8 MiBです。
- 先頭に変更場面数と掲載数、末尾に未掲載の変更場面と未変更場面の名を載せます（並べ方は `test/web-ui/verify-sheet.ts`）。場面が1つもなければ画像を出せず、`--screenshot` の検査に失敗します。
- 場面の選び方: 見た目を変えるブランチでは `*-scenes.ts` を追加・更新します。`src/project/web/client` か `src/project/web/static` の変更で場面を変えていない場合は代表場面（`verify-sheet.ts` の `STAND_IN_SCENE`）を載せ、どちらも未変更なら場面名だけの小さな画像になります。
- 承認後の比較: 複製ディレクトリ内ではデフォルトブランチ名が作業ブランチ自身を指すため、hubが統合結果検査では取り込み先コミットを `CASM_VERIFY_BASE` で、承認後検査全般では元リポジトリを `CASM_VERIFY_REFS` で渡します。
- 追加方法: `sceneSheet(browser)`（PlaywrightのBrowserを受け取りPNGのBufferを返す、試験データ専用）を公開する `*-scenes.ts` を足します。
- 並行するブランチの衝突を避けるため `verify-shot.ts` 自体は全ブランチで同一に保ちます。
- 場面ごとの画像: 並べた1枚とは別に場面ごとの画像を残す場合は、hubが `CASM_VERIFY_SCENES` で渡すディレクトリに `<場面名>.png` を書きます。名前の規則、上限、保存先は [場面ごとの画像を受け渡す](project.md#場面ごとの画像を受け渡す) を参照してください。

## ホストへの影響

| 項目                   | 影響の範囲                                                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ブラウザ               | この設定のホスト検査と撮影はChromium。developの公開検査では、スマホ幅の一部をWebKitでも検査                                                                    |
| 権限                   | 全作業ブランチに適用され、sandbox外のhub権限で実行。`verify-shot.ts` がなければ検査に失敗                                                                      |
| 通信先                 | npmレジストリ、Playwright配布元、手元のpnpmを包む検査ツールがあればその一覧の取得先                                                                            |
| 導入物                 | ヘッドレスChromium（約206 MB）とffmpeg（約3 MB）をmacOSでは `~/Library/Caches/ms-playwright/` へ保存（同版は再取得せず、不要な旧ブラウザは削除される場合あり） |
| worktree外への書き込み | Chromiumとffmpegに加え、pnpm保管庫・キャッシュ・一時ディレクトリ                                                                                               |
| worktree内への書き込み | `node_modules`・`.web-dist`・`.tmp`（いずれもGit対象外）                                                                                                       |
| 納品時                 | hubが状態ディレクトリへ一時複製を作り依存導入から再実行し、検査後に削除                                                                                        |
| ポート                 | `web-server.test.ts`、`project-web-notify.test.ts` の `ntfySender` テスト、一部画面テストが127.0.0.1のポートを一時開放                                         |

## 最初の実行で確かめること

- 依存パッケージ導入から撮影までが制限時間の1800秒に収まるか。
- 変更場面だけの画像（縦約4000px・8 MiB以内）で文字が読めるか。
- 対象の画面テストがChromiumで通るか。
