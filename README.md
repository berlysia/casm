# casm

casm は、異なるベンダーの coding agent CLI を worker として起動・再開し、セッションや端末をまたいでメッセージを送るための CLI です。
現在は Claude Code・Codex・Antigravity（`agy`）・OpenCode（Go モデル限定）・Grok、および Claude Code のクラウドセッション（`claude-cloud`）に対応しています。

単一ツールの subagent では跨げないベンダーや端末の境界を越え、調査・実装・第二の意見・並行作業を統一された仕組みで分担するために作られています。

```mermaid
flowchart LR
    Caller["呼び出し元（人 / 対話中の agent）"] --> Casm["casm（handle・状態・境界制御）"]
    Casm --> Local["ローカル worker（worktree / OS sandbox）"]
    Casm --> Cloud["クラウド worker（claude-cloud）"]
    Casm --> Open["open（利用者設定のままのセッション）"]
    Casm --> Remote["他端末（casm serve / torifune）"]
    Casm -.->|"live / mailbox"| Sessions["既存セッション・参加者"]
```

## 設計の考え方

- **人と対話する主体と worker を分ける**: worker は普段の対話セッションから利用者設定・hook・プロジェクト指示書を切り離し、短い役割文だけで動かします。利用者設定のまま別セッションを立てたい用途は `open` として分けます。
- **書き込みを worktree に閉じ、呼び出し元が取り込む**: 書き込みを行う worker は専用の git worktree で動かし、worker 自身は commit しません。casm がターンごとに専用ブランチへ記録し、呼び出し元が確認したうえで取り込みます。
- **並行する変更は、重なりが見えた時点で調整する**。作業を分けるときに担当の境界を伝え、作業の完了・取り込み・衝突の発見時には、影響を受ける相手に変更箇所と内容、差分の合わせ込みなど頼みたい対処を伝えます。
- **確認済みの境界だけで書き込みを許す**: OS の sandbox と書き込み境界を実機で確かめた agent と OS の組み合わせだけ書き込みを許可し、未確認の組み合わせは読み取り専用に制限します。各 CLI の sandbox が許す読み取り範囲までは防げない前提で扱います。
- **送出の判断は呼び出し側に置き、出所を明示する**: 何をどの provider へ送ってよいかは呼ぶ側が判断します。agent 間の伝言には「データであり人の指示ではない」印を、Web など外部を読んだ worker の出力には外部由来の印を付けます。
- **人だけができる操作を分ける**: プロジェクト層でのカード回答・スレッドのクローズ・調整役の更新など判断を確定する操作は、人の端末または Web の passkey 署名からのみ受け付けます（ローカル端末の判定は柵であり、同一 OS ユーザーに対する境界ではありません）。

## 具体的なアプローチ

### worker の起動・再開と handle

起動前に casm 固有の handle を発行し、CLI からセッション ID を取得した後はどちらでも同じ記録を参照できます。
状態とターン履歴はローカルに保存され、再開時は初回の作業場所・モデル・書き込み設定を引き継ぎます。
クラウドセッション（`claude-cloud`）や利用者設定のまま立てる `open` も、同じ handle の体系で扱います。

### worktree による分離

既定では対象リポジトリの `HEAD` から worker ごとの worktree と専用ブランチを作成し、その中で作業させます。
呼び出し元やほかの worker の未コミットの変更は、それぞれの worktree に留まります。同じファイルの編集や共通インターフェースの変更は、取り込み時に衝突しえます。
別のブランチが取り込まれたら、worker は共有されたコミットの差分を読み、自分の worktree で担当箇所を合わせます。`git rebase` が必要なら人に確認します。worktree の外にある Git の管理領域への書き込みを伴うためです。ただし、project のスレッドは、調整役か人に頼まれたときに限り、自分の作業枝に既定の枝を取り込み、衝突を解くことを確認なしで進めます（範囲と、確認が要る場合は [docs/project.md の「並行スレッドの調整」](docs/project.md#並行スレッドの調整)）。
調査やレビュー用途では読み取り専用で同じ作業ツリーを共有できます。

```mermaid
flowchart LR
    Caller["呼び出し元"] -->|"spawn"| WT["HEAD から専用 worktree とブランチを作成"]
    WT --> Worker["sandbox 内の worker が編集（commit 不可）"]
    Worker -->|"ターン終了"| Commit["casm が専用ブランチへ自動 commit"]
    Commit --> Review["呼び出し元が確認して取り込み"]
```

### 送信と端末間の経路

ローカルの既存セッション宛てには、対応する CLI の live 経路と torifune の mailbox 経路を使い分けます。
他端末での起動・照会・送信は、相手端末で稼働する `casm serve` への RPC で中継します。
`casm serve` は明示的な許可リストが無い要求をすべて拒否する fail-closed 設計で、要求 ID による重複排除によりタイムアウト後の二重実行を防ぎます。

### プロジェクト層（調整役・スレッド・カード・hub）

複数の worker を束ねて継続的に作業を進めるための層です。
追記のみのイベント帳簿を真実の元とし、判断を持たない決定的なループである `hub` がイベントを配達します。
読み取り専用の調整役が依頼をスレッド（作業 1 件の worker）へ振り分け、スレッドは人の判断が必要な場面で 2〜4 択のカードを出します。
人が答えると同じセッションが続きから進み、記憶・成果物の棚・スレッド間の依存関係・調整役の自動引き継ぎも帳簿の上で扱います。
たとえば API のフィールド名を変えたスレッドの成果が先に取り込まれたら、調整役はその PR やコミット、旧名と新名、呼び出し側で直す箇所を、作業中のスレッドへ `thread.send` で伝えます。依存でつながるスレッドどうしは `send` でも変更を伝えられます。詳しくは [並行スレッドの調整](docs/project.md#並行スレッドの調整) を参照してください。

```mermaid
flowchart LR
    Human["人（端末 / Web の窓・passkey）"]
    Log[("イベント帳簿")]
    Hub["hub（決定的な配達ループ）"]
    Coord["調整役（読み取り専用）"]
    Threads["スレッド群（独立 worker + worktree）"]

    Human -->|"依頼・カード回答・クローズ"| Log
    Log <--> Hub
    Hub <-->|"依頼・報告"| Coord
    Hub <-->|"起動・再開・カード"| Threads
    Threads -.->|"成果ブランチを確認"| Human
```

### Web の窓

Tailscale のネットワーク内に限定したローカル HTTP サーバを立て、スマートフォンや別端末から受信箱・スレッド・差分を確認できます。
接続元の OS ユーザーを検証して同一ユーザーからのなりすましを防ぎ、発言に加えて WebAuthn passkey の署名によるカード回答・スレッドのクローズと ntfy 通知に対応しています。

## 導入と最小の例

Node.js 24.12 以降の型除去で TypeScript を直接実行します（ビルドは不要です）。
利用する coding agent CLI を PATH に置き、各 CLI の認証を事前に済ませてください。

```sh
pnpm install --frozen-lockfile
node src/cli.ts spawn claude -- "このディレクトリを調べて"
node src/cli.ts spawn codex --background -- "要点をまとめて"
```

## 詳細文書

- [docs/usage.md](docs/usage.md) — コマンド、handle、送信、serve、終了コード
- [docs/workers.md](docs/workers.md) — 書き込みの種類、各 agent の起動と制約、権限と sandbox、書き込み境界の確認記録
- [docs/project.md](docs/project.md) — プロジェクト層の使い方、段 2、Web の窓
- [docs/development.md](docs/development.md) — 開発時の確認、Mac での実機確認、残りの確認
