# casm

casm は、端末から複数のコーディングエージェントに調査やコードの修正を依頼し、結果を受け取る CLI です。たとえば Codex に修正を頼んでいる間も、手元で別の作業を進められます。修正が済んだら Claude Code に差分をレビューしてもらえます。

1 件ずつ依頼するには `spawn` を使います。casm が起動したエージェントを **worker** と呼びます。[プロジェクト](docs/project.md) を作ると、複数の依頼をどの worker に割り振るかもエージェントに任せられます。

## まずは読み取り専用で試す

Node.js 24.12 以降と pnpm を用意します。以下は casm のリポジトリのルートで実行します。CLI は TypeScript のまま動きます。リンク先の手順で `casm` と書いてある箇所も、このディレクトリで `node src/cli.ts` に置き換えて実行できます。

```sh
pnpm install --frozen-lockfile
node src/cli.ts --help
```

次の例には、認証を済ませた Codex が必要です。端末から `codex` を起動できることを確認してください。Claude Code を使う場合は `codex` を `claude` に置き換えます。

**依頼文は選んだサービスに送られます。** `--read-only` でも worker はファイルを読めます。外部に送ってよい資料だけを使い、依頼文に秘密情報を含めないでください。

```sh
node src/cli.ts spawn codex --read-only -- "package.json を読んで、テストの実行方法を教えて"
```

進捗は標準エラーに、結果は標準出力に JSON で出ます。`status` が `done` なら `result` に回答があります。`failed` なら `reason` を確認します。

### 同じ worker に続きを頼む

結果の `handle` がセッションの識別子です。次の例の値を、実際に返った `handle` に置き換えてください。

```sh
worker='codex:casm-00000000-0000-4000-8000-000000000000'
node src/cli.ts resume "$worker" -- "そのうち、画面のテストには何が必要？"
```

`resume` は最初の作業場所、モデル、書き込み設定を引き継ぎます。読み取り専用で調べた後に修正を頼むときは、新しい worker を起動します。

## 修正とレビューを分担する

この例では casm 自身の README を修正します。別のリポジトリで作業するときは、最初の `spawn` に `--cwd` で対象のパスを指定してください。

```sh
node src/cli.ts spawn codex --background -- "README.md のリンクを調べ、リンク切れがあれば直して"
```

`--background` を付けると起動後すぐに `handle` が返ります。次の例では、その値を `writer` に入れます。

```sh
writer='codex:casm-00000000-0000-4000-8000-000000000000'
node src/cli.ts status "$writer"
node src/cli.ts wait "$writer"
```

書き込み先を指定しない場合、casm は対象の `HEAD` から専用のブランチと作業ディレクトリ（Git worktree）を作ります。手元でまだコミットしていない変更は worker に見えません。各ターンの終了時に casm が変更をコミットします。

`wait` の結果で `status` と `worktree.error` を確認します。コミットに失敗してもターンは成功することがあります。`worktree.commits` が 1 以上なら、次の例の `path`、`base`、`head` にそれぞれ `worktree.path`、`worktree.base`、`worktree.head` の値を入れます。

```sh
path='/path/to/worktree'
base='変更前のコミットID'
head='変更後のコミットID'
git -C "$path" diff "$base" "$head"
node src/cli.ts spawn claude --read-only --cwd "$path" -- "git diff $base $head を読み、リンク先が正しいか確認して"
```

レビュー後、取り込む変更を選んで対象のリポジトリで `worktree.branch` のブランチをマージするか、必要なコミットを cherry-pick します。複数の worker が同じ箇所を編集した場合は、取り込み時に衝突することがあります。[並行スレッドの調整](docs/project.md#並行スレッドの調整) では、他の担当に変更を伝える方法と、履歴を変更する前に確認が必要な場合を説明しています。

## 目的に合わせて選ぶ

| やりたいこと                                           | 使う機能                                                                     |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| セッションを探す、完了を待つ、途中で止める             | [ls・status・wait・cancel](docs/usage.md#コマンド)                           |
| 普段の設定を引き継いで別のセッションを開く             | [open](docs/usage.md#open利用者設定のままのセッション)                       |
| 既存のセッションや別の端末に伝言する                   | [send と serve](docs/usage.md#送信)                                          |
| 作業場所や書き込み権限を選ぶ                           | [worker の設定と制約](docs/workers.md)                                       |
| 並行作業を調整し、質問に答えて変更の取り込みを承認する | [プロジェクトの使い方](docs/project.md)                                      |
| casm を開発する                                        | [開発と実機確認](docs/development.md)・[画面の検査と撮影](docs/verify-ui.md) |

ローカルの worker には Claude Code（`claude`）、Codex（`codex`）、Antigravity（`agy`）、OpenCode（`opencode`、Go モデル限定）、Grok（`grok`）を使えます。書き込みに対応する OS は [worker ごとの一覧](docs/workers.md) で確認できます。[Claude Code のクラウドセッション](docs/usage.md#claude-cloudclaude-code-のクラウドセッション) はクラウド上のブランチで作業します。

## 複数の依頼をまとめて進める

プロジェクトでは、依頼を振り分ける読み取り専用のエージェントを「調整役」と呼びます。調整役は作業ごとに「スレッド」を作ります。スレッドには、担当の worker との会話、進捗、作業結果が残ります。同じ作業について追加で頼むときは、そのスレッドに書き込みます。

```mermaid
sequenceDiagram
    participant H as 利用者
    participant C as 調整役
    participant W as スレッド
    H->>C: 依頼を送る（say）
    C->>W: 作業を割り当てる
    W->>H: 判断が必要な点をカードで質問する
    H->>W: 回答する
    W->>C: 作業結果を報告する
```

判断が必要になると、質問や承認依頼が「カード」として届きます。worker からの質問には、選択肢を選ぶか、自分の言葉で答えます。変更の取り込みを承認する場合は、対象のコミットと取り込み先を確認します。

casm は依頼や回答をイベントログに追記します。`hub` がこのログを読み、調整役やスレッドを起動・再開してメッセージを届けます。作業中は `hub` を起動したままにしてください。

テストの実行方法などを [プロジェクトの記憶](docs/project.md#記憶とファイルを共有し作業の順序を決める) に残しておくと、別のスレッドの worker も参照できます。

質問への回答、スレッドの終了、調整役のセッション更新は本人が行います。ローカル端末では、本人の操作と、同じ OS ユーザーの権限で動くプログラムの操作を完全には区別できません。質問への回答とスレッドの終了は、Tailscale 内の [Web UI](docs/project.md#web-uitailscale-の中だけ) からもパスキーで署名して操作できます。
