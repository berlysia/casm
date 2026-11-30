# Antigravity CLI の headless 実行（2026-11-30、公式資料のみ）

agy の adapter を凍結した時点での調べ。実機では確かめていない。出典は antigravity.google の `docs/cli/headless`・`docs/cli/reference`・`docs/hooks`・`docs/sandbox`・`docs/permissions`・`docs/cli/modes`・`docs/cli/conversations`・`docs/ide/extensions/acp`。

- 出力: `--output-format json` は完了時に 1 つの JSON を出す。欄は `conversation_id`・`status`（`SUCCESS`・`ERROR`・`CANCELED`・`INTERRUPTED` など）・`response`・`error`（失敗時のみ）・`duration_seconds`・`num_turns`・`usage`。`stream-json` は `init`・`step_update`・`result` の NDJSON で、`result` の中身は json と同じ形。
- 再開: `-p "..." --conversation <ID>`。会話の履歴は作業ディレクトリごとに分かれる。`--output-format json` と組み合わせられるかは書かれていない。
- 権限: `--sandbox` が閉じ込めるのはシェルのコマンドだけで、ファイル編集のツールは permission の規則で決まる（workspace の中は確認なし、外は確認が要る）。headless で承認できない操作は拒否されたまま実行が続き、終了コードは 0 になる。`--mode plan` は読み取りの道具だけを使う。`--mode auto` は個人アカウントでのみ使える。
- 利用者の設定: `~/.gemini/antigravity-cli/settings.json`、hook は `~/.gemini/config/hooks.json` と `.agents/hooks.json`。利用者の設定・hook を外す flag、home を差し替える環境変数、system prompt を足す flag は資料に無い。
- 作業ディレクトリを指す flag は無く、子プロセスの cwd で決める。

worker にするときの論点: 利用者の設定と hook を外せないので worker プロファイル（項目 4）をそのまま当てられない。書き込み境界はファイル編集のツールについて実機で確かめる必要がある。
