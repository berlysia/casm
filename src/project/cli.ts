// casm project: CLI commands (project init, thread, answer, say, inbox, hub, coordinator).
import { capturePlan, retentionEnabled } from "./capture-retention.ts";
import { manageReadPaths, readPathOperation, readPathVersion } from "./read-paths.ts";
import { feedbackCommand } from "./feedback.ts";
import { controlQueue, queueAction } from "./reroute.ts";
import { createInterface } from "node:readline/promises";
import { describePlan } from "./types.ts";
import { projectDiagnostics } from "./diagnostics.ts";
import { markProjectDeliveries } from "./auto-delivery.ts";
import { prepareDelivery } from "./delivery.ts";
import { resolve as resolvePath } from "node:path";
import { localAgentName } from "../envelope.ts";
import { proposeProject } from "./web/proposals.ts";
import { readFileSync } from "node:fs";
import { milliseconds } from "../proc.ts";
import { progress } from "../progress.ts";
import { failure, ensureState } from "../state.ts";
import type { WorkerMode } from "../worktree.ts";
import { renew } from "./coordinator.ts";
import {
  agentMarked,
  answer,
  close,
  originOf,
  recordTarget,
  requireHuman,
  say,
  send,
} from "./human.ts";
import type { Tty } from "./human.ts";
import { RELAUNCH_EXIT, registerRuntime, restart, systemStatus } from "./runtime.ts";
import type { Target } from "./runtime.ts";
import { follow } from "./follow.ts";
import { runHub } from "./hub.ts";
import { upgrade } from "./upgrade.ts";
import { watch } from "./watch.ts";
import { loadWebConfig, publicOrigin } from "./web/config.ts";
import { createEnrollToken, listCredentials, revokeCredential } from "./web/credentials.ts";
import { startNotify } from "./web/notify.ts";
import { browserOpener, listening, openInBrowser, windowUrl } from "./web/open.ts";
import { startWeb } from "./web/server.ts";
import {
  inboxJson,
  inboxText,
  threadEvents,
  threadListJson,
  threadListText,
  threadText,
  threadHint,
} from "./render.ts";
import { putByPerson, listShelf } from "./files.ts";
import { deleteTopic, indexText, topicBody, writeByPerson } from "./memory.ts";
import {
  appendEvents,
  archiveProject,
  unarchiveProject,
  deleteProject,
  requireActiveProject,
  checkName,
  checkThread,
  initProject,
  listProjects,
  readConfig,
  setCoordinator,
  policyOf,
  checkPolicy,
  setPolicy,
  setInstructions,
  setVerify,
  setCi,
  type CiConfig,
  readEvents,
} from "./store.ts";
import { checkSource, commonSources } from "./project-instructions.ts";
import { recordHold } from "./hold.ts";
import { recordTaintClear } from "./taint-clear.ts";
import { allThreads, newThread, threadView } from "./thread.ts";

type Parsed = {
  positionals: string[];
  values: Record<string, string[]>;
  flags: Set<string>;
  text: string | null;
  stdinBody: boolean;
};
// example: a whole command line that shows where the text goes, for the error messages.
export function parse(
  args: string[],
  values: string[],
  flags: string[],
  needsText = false,
  example = 'casm say <project> -- "README を直して"',
): Parsed {
  const result: Parsed = {
    positionals: [],
    values: {},
    flags: new Set(),
    text: null,
    stdinBody: false,
  };
  const rule = `本文は -- の後ろに 1 つの引数で渡す（空白を含むなら引用符で囲む。標準入力から読むなら -- -）。例: ${example}`;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      const rest = args.slice(index + 1);
      if (!needsText)
        throw failure(2, "This command takes no text after -- （このコマンドは本文を取らない）");
      if (rest.length !== 1)
        throw failure(2, `Expected one text after -- (got ${rest.length}) — ${rule}`);
      result.stdinBody = rest[0] === "-";
      result.text = result.stdinBody ? readFileSync(0, "utf8") : rest[0]!;
      break;
    }
    if (flags.includes(arg)) result.flags.add(arg);
    else if (values.includes(arg)) {
      const value = args[++index];
      if (value === undefined || value.startsWith("--"))
        throw failure(
          2,
          `Missing value for ${arg} — ${arg} <値> の形で、すぐ後ろに値を書く${needsText ? `。${rule}` : ""}`,
        );
      (result.values[arg] ??= []).push(value);
    } else if (arg.startsWith("-")) throw failure(2, `Unknown option: ${arg}`);
    else result.positionals.push(arg);
  }
  if (needsText && result.text === null) throw failure(2, `Expected -- <text|-> — ${rule}`);
  return result;
}
function replyOptions(parsed: Parsed): { replyTo?: number } {
  const seq = value(parsed, "--reply-to");
  if (seq === undefined) return {};
  if (!/^[1-9][0-9]*$/.test(seq)) throw failure(2, "Expected a positive seq");
  return { replyTo: Number(seq) };
}
// casm <command> help, or -h / --help before any --.
function wantsHelp(args: string[]): boolean {
  const end = args.indexOf("--");
  const head = end === -1 ? args : args.slice(0, end);
  return head[0] === "help" || head.includes("-h") || head.includes("--help");
}
// Prints casm <name> --help; exit 0 when asked for, 2 when the subcommand was missing.
function help(name: string, code = 0): number {
  process.stdout.write(HELP[name]!);
  return code;
}
const value = (parsed: Parsed, name: string): string | undefined => parsed.values[name]?.at(-1);
function tty(): Tty {
  return { stdin: process.stdin.isTTY === true, stderr: process.stderr.isTTY === true };
}
function json(output: unknown): void {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
function positionals(parsed: Parsed, count: number, usage: string): string[] {
  if (parsed.positionals.length !== count) throw failure(2, `usage: ${usage}`);
  return parsed.positionals;
}

const READ_PATHS_USAGE = [
  "project read-paths <name> list",
  "project read-paths <name> set <alias> <absolute-path> <ISO-8601>",
  "project read-paths <name> remove <alias>",
];
const CI_USAGE =
  "casm project ci <name> [--off | --default | [--branch <b>] [--workflow <w>] [--interval <min>]]";
export const PROJECT_USAGE = `  project init <name> --cwd <repo> [--coordinator claude|codex|agy] [--coordinator-model <m>] [--coordinator-effort <e>] [--agents <a,b,...>]
  project list [--all|--archived] [--json]
  project archive|unarchive <name>
  project delete <name> --yes
  project propose <name> --cwd <repo> [--coordinator <agent>] [--agents <a,b,...>] [--why <text>]
  project policy <name> --turns N   (person only; wakes without the person; combines with the options below)
  project policy <name> [--spawn auto|gate-tainted|manual] [--limit N] [--delivery auto|manual] [--route pr|direct]
  project captures <name> [--on | --off]
  ${READ_PATHS_USAGE.map((line) => line + "   (person only)").join("\n  ")}
  project verify <name> [--off | [--timeout <sec>] [--screenshot [--preview]] -- <command> [args...]]   (person only; the hub runs it on each review_ready branch)
  project instructions <name> [--off | -- <https-url|absolute-path>...]   (person only; read again on every turn)
  ${CI_USAGE.slice("casm ".length)}   (changes: person only; the hub tells the coordinator when GitHub CI turns red)
  thread hold <project> <thread> [--off] [--reason <t>]
  thread untaint <project> <thread> --reason <t>   (person only; lifts the thread's read-outside marks)
  thread new <project> <agent> [--hold [--hold-reason <t>]] [--title <t>] [--after <thread>]... [--read-only|--in-place] [--cwd <dir>] [--model <m>] [--effort <e>] -- <brief|->
  thread reroute <project> <thread> <seq[,seq...]> [--now]
  thread withdraw <project> <thread> <seq[,seq...]>
  thread send <project> <thread> [--reply-to <seq>] -- <message|->
  thread list <project> [--json]
  thread read <project> <thread> [--seq <n>] [--json]   (--seq: one post by its number, as the window's #n)
  thread target <project> <thread> <ref>
  thread close <project> <thread> [--verdict adopted|patched|redone|discarded] [--plan <id>]   (person only; review the delivery plan, then approve its ID)
  say <project> [--interrupt] [--reply-to <seq>] -- <message|->
  answer <project> <card> <number>   (person only)
  feedback list | feedback show <id> | feedback set <id> <state> <reason> [duplicate-id]   (person only)
  inbox <project> [--json]
  watch <project>   (keeps the inbox on screen; the person answers cards there)
  follow <project> [--after <seq>] [--once] [--timeout <s>]   (one JSON line per reply, card or thread report, for the agent that asked)
  web   (the web window on 127.0.0.1 for Tailscale Serve; needs web.json)
  web open [<project>] [--print]   (the running window's URL; opens it in this desktop's browser)
  web enroll | web passkeys | web revoke <id>   (enroll and revoke: person only)
  web status [--json] | web restart   (restart: person only)
  hub run [--project <p>] [--once] [--max-concurrent <n>] [--max-human <n>] [--max-coordinators <n>]
  hub status [--json] | hub restart   (restart: person only)
  upgrade [--no-pull | --rollback]   (person only; pull, install, build, then restart a running web and hub on the new code)
  coordinator renew <project>   (person only)
  coordinator set <project> --agent claude|codex|agy [--model <m>] [--effort <e>]   (person only)
  memory read <project> [<topic>]
  memory delete <project> <topic> --yes   (person only)
  memory write <project> <topic> [--append] [--description <d>] -- <text|->   (person only)
  files list <project>
  files add <project> <name> <source-file>   (person only)`;

const START = `はじめ方（4 ステップ）:
  1. casm project init <name> --cwd <repo>
       プロジェクトを作る。<repo> はエージェントが作業するリポジトリ
  2. casm hub run --project <name>
       調整役とスレッドを動かす。別の端末で起動したままにする（Ctrl-C で止まる）
  3. casm say <name> -- "依頼内容"
       調整役に頼む。本文は -- の後ろに 1 つの引数で渡す
  4. casm watch <name>   （一覧を一度だけ見るなら casm inbox <name>）
       受信箱を見て、調整役やスレッドからの質問カードに答える
`;

// What casm <command> --help prints. "(person only)" commands refuse agent sessions (exit 13).
const HELP: Record<string, string> = {
  project: `casm project — 調整役（coordinator）とスレッドで作業を進める

${START}
使い方:
  casm project init <name> --cwd <repo> [--coordinator claude|codex|agy] [--coordinator-model <m>] [--coordinator-effort <e>] [--agents <a,b,...>]
  casm project list [--all|--archived] [--json]
  casm project archive|unarchive <name>   （本人のみ）
  casm project delete <name> --yes       （本人のみ）
  casm project propose <name> --cwd <repo> [--coordinator <agent>] [--agents <a,b,...>] [--why <text>]
  casm project policy <name> --turns N   （本人のみ。次の行のオプションと併用できる）
  casm project policy <name> [--spawn auto|gate-tainted|manual] [--limit N] [--delivery auto|manual] [--route pr|direct] （変更は本人のみ）
  casm project captures <name> [--on | --off]   （変更は本人のみ）
  ${READ_PATHS_USAGE.map((line) => "casm " + line + "   （本人のみ）").join("\n  ")}
    登録時の期限はタイムゾーン付きの ISO 8601 で指定します。
  casm project verify <name> [--off | [--timeout <sec>] [--screenshot [--preview]] -- <command> [args...]]   （本人のみ）
  casm project instructions <name> [--off | -- <https の URL|絶対パス>...]   （本人のみ）
  ${CI_USAGE}   （変更は本人のみ）

  <name> は小文字英数字とハイフンで 1〜40 文字（先頭は英数字）。
  --coordinator は調整役のエージェント（既定 claude）、--agents はスレッドに使ってよい
  エージェント（既定 claude,codex,opencode,agy）。
  エージェントセッションから作成するときは propose で提案し、Web で本人が承認する。
  --coordinator-model・--coordinator-effort は調整役の CLI に渡すモデルと effort（既定は各 CLI の既定）。
  作った後で変えるときは Web の調整役の欄か casm coordinator set を使う。

  policy は自律ポリシーの表示と変更。オプションなしなら現在の値を表示し、付けたものだけを変える。
  --limit は調整役が連続で自動起票できる上限、--turns は人の発言なしに調整役を再開できる
  回数の上限（どちらも 1 以上の整数。既定は 12 と 10）。--turns はスレッドごとにも同じ上限で
  数えるため、下げるとスレッドへの伝言や検査後の自動差し戻しも早く止まることがある。
  自動起票の件数は、人が発言するか、上限のカードで「立てる」と答えると 0 に戻る。
  上限だけで待つ依頼はまとめて確認する。承認した分は自動起票の件数に含めない。
  上限を変更しても承認したカードの表示件数を守る。新しい上限は次のカードか人の発言から使う。

  verify は、スレッドが review_ready になったとき hub がそのブランチで走らせる確認のコマンド。
  --screenshot で標準出力の PNG 1 枚をファイル一覧に保存する。ログは標準エラーに出す。
  --preview を加えると作業途中の依頼でも同じコマンドをホストで実行する。
  途中の結果は依頼元へ、納品検査の結果は調整役へ届く。

  instructions は、このプロジェクトの調整役とスレッドが毎ターン読み直す指示の読み元。
  ~/.config/casm/project-instructions.txt（1 行 1 つ）の共通の読み元の後に足す。

  ci は、hub が GitHub の CI の結果を読み、赤になったとき・緑に戻ったとき・読めなくなったときに
  調整役へ知らせる設定。origin が github.com なら既定で有効で、origin/HEAD のブランチの各 workflow の
  最新の完了した実行を 30 分ごとに見る。読むのは hub の gh（PR の納品と同じ資格情報）。
  --branch で見るブランチ、--workflow で workflow（ファイル名か名前）、--interval で間隔（分、5 以上）を
  変える。--off で止め、--default で既定に戻す。オプションなしなら現在の設定を表示する。

例:
  casm project init my-app --cwd ~/src/my-app
  casm project policy my-app --turns 20
  casm project verify my-app -- pnpm run test
  casm project instructions my-app -- https://example.com/team-rules.md
  casm project init my-app --cwd ~/src/my-app --coordinator agy --coordinator-model gemini-4-carbon-high
  casm project list

主なコマンド（それぞれ --help で説明と例）:
  casm say <project> -- "..."        調整役に話しかける
  casm inbox <project>               受信箱（質問カードと各スレッドの様子）を一度表示
  casm watch <project>               受信箱を表示し続け、その場でカードに答える
  casm follow <project>              返信・カード・スレッドの報告が届くたびに JSON を 1 行出す（頼んだエージェント向け）
  casm answer <project> <card> <n>   カードに番号で答える（-- の後ろに文を添えても、文だけで答えてもよい。本人のみ）
  casm thread list|read|send|new|close ...   スレッドを見る・話す・作る・閉じる
  casm hub run [--project <p>]       調整役とスレッドを動かす常駐プロセス
  casm coordinator renew <project>   調整役のセッションを新しくする（本人のみ）
  casm coordinator set <project> --agent <a> [--model <m>] [--effort <e>]   調整役のエージェント・モデルを替える（本人のみ）
  casm memory read|write|delete ...         プロジェクトの記憶
  casm files list|add ...            プロジェクトのファイル一覧（共有ファイル）
  casm web ...                       Tailscale 越しに使う Web UI（passkey で本人確認）
  casm upgrade                       casm を更新し、web と hub を新しいコードで再起動する（本人のみ）

「本人のみ」のコマンドは、自分の端末から直接実行する（エージェントのセッションからは拒まれる）。
`,
  thread: `casm thread — スレッド（調整役が任せた個々の作業）を扱う

使い方:
  casm thread list <project> [--json]
  casm thread read <project> <thread> [--seq <n>] [--json]
      --seq は Web UI の投稿に出る番号（#1234）で 1 件だけ出す。パーマリンクの ?seq= と同じ番号。調整役の会話は coord
  casm thread reroute <project> <thread> <seq[,seq...]> [--now]   （本人のみ。既定は元のブランチの取り込みを待つ）
  casm thread withdraw <project> <thread> <seq[,seq...]>   （本人のみ。未配達の発言を取り下げる）
  casm thread send <project> <thread> [--reply-to <seq>] -- <message|->
  casm thread hold <project> <thread> [--off] [--reason <t>]   （本人のみ。--off で解除し、auto なら自動納品を再開）
  casm thread untaint <project> <thread> --reason <t>   （本人のみ。外部参照の印を取り消す。記録は残り、また外部を参照すると付き直す）
  casm thread new <project> <agent> [--hold [--hold-reason <t>]] [--title <t>] [--after <thread>]... [--read-only|--in-place]
                  [--cwd <dir>] [--model <m>] [--effort <e>] -- <brief|->
      --hold はこの案件だけ納品前に本人が確認。検査・撮影は通常どおり進む
      --hold では本人確認のため標準入力と標準エラーに端末が必要です。
      パイプやリダイレクトを使わず、自分の端末で --hold -- "依頼文" のように引数で渡します。
  casm thread target <project> <thread> <ref>
  casm thread close <project> <thread> [--verdict adopted|patched|redone|discarded] [--plan <id>]   （本人のみ）
      adopted は納品案を表示。--plan <id> で承認すると hub がデフォルトブランチへ納品し、作業ブランチと worktree を削除する

  <thread> は t- と 16 進 8 桁（例: t-0123abcd）。casm thread list <project> で確かめる。
  調整役は変更なしの結果報告を確認し、thread.close に unchanged:true と理由を指定して閉じられる。
  調整役は失敗したスレッドを @casm {"kind":"thread.close","thread":"t-0123abcd","reason":"別の手段に引き継いだため"} で閉じられる。
  調整役待ちで変更のない元は thread.new の handoffFrom または thread.handoff で対応を記録し、
  先の完了後に thread.close に handedTo と理由を指定すると「引き継ぎ済み」で閉じられる。
  未配達の入力・未回答のカード・再開処理が残る間は閉じられない。採否は記録せず、作業ブランチと worktree は残る。
  ふだんスレッドは調整役が作る。人は list / read で様子を見て、send で伝え、close で閉じる。

例:
  casm thread list my-app
  casm thread read my-app t-0123abcd
  casm thread send my-app t-0123abcd -- "テストも足して"
  casm thread close my-app t-0123abcd --verdict adopted --merge
`,
  say: `casm say — 調整役に話しかける（依頼・追加の指示・質問）

使い方:
  casm say <project> [--interrupt] [--reply-to <seq>] -- <message|->

  本文は -- の後ろに 1 つの引数で渡す（空白を含むなら引用符で囲む）。
  -- - なら標準入力から読む。調整役は casm hub run が動いていれば次の巡回で読む。
  出力の seq を casm follow <project> --after <seq> に渡すと、この発言の後の返信を待てる。

例:
  casm say my-app -- "ログイン画面のバグを直して、テストも足して"
  cat request.md | casm say my-app -- -
`,
  answer: `casm answer — 質問カードに番号か文で答える（本人のみ）

使い方:
  casm answer <project> <card> <number>
  casm answer <project> <card> [<number>] -- <text|->

  <card> は c- と数字（例: c-12）、<number> は選択肢の番号（1 から）。
  合う選択肢がなければ、番号を省いて -- の後ろに文を書く。番号と文を両方書くと、文は番号への補足になる。
  文のある答えは、推奨どおりの番号でも必ず担当に届く。文は 1〜8000 字（-- - なら標準入力から読む）。
  hub の確認カード（スレッドの起動の可否など）は番号だけで答える。
  開いているカードと選択肢は casm inbox <project> で確かめる。
  自分の端末から直接実行する。エージェントのセッションからは拒まれる（exit 13）。

例:
  casm inbox my-app
  casm answer my-app c-12 1
  casm answer my-app c-12 2 -- "ただしテストは後回しでよい"
  casm answer my-app c-12 -- "どちらでもなく、まず原因を調べてほしい"
`,
  feedback: `casm feedback — 手元に記録した casm 自体の問題を端末で確認する（人専用）

使い方:
  casm feedback list
  casm feedback show <id>
  casm feedback set <id> started|declined|resolved <理由>
  casm feedback set <id> duplicate <理由> <重複先のid>

例:
  casm feedback set 0123456789ab started "再現条件を調査中"

調整役とスレッドは @casm {"kind":"feedback","target":"ask","attempt":"質問した","actual":"届かなかった","expected":"拒否理由を知りたい"} で記録します。
作業対象の不具合や秘密・個人情報・パスは書きません。1ターン1件、送り手ごとに1日5件までです。
一覧の ID で着手・見送り・解決・重複を記録します。理由は1〜300字。自動で作業を始めたり外部送信したりしません。
`,
  inbox: `casm inbox — 受信箱を一度表示する

使い方:
  casm inbox <project> [--json]

  答えを待つ質問カード（c-12 など）と、各スレッドの状態を表示する。
  表示し続けてその場で答えるなら casm watch <project>。

例:
  casm inbox my-app
  casm answer my-app c-12 1
`,
  follow: `casm follow — 返信・カード・スレッドの報告を、頼んだエージェントへ届ける

使い方:
  casm follow <project> [--after <seq>] [--once] [--timeout <s>]

  調整役の返信、答えを待つカード、スレッドの確認待ち・失敗・一時停止・ブロック、調整役の停止を、
  届くたびに JSON で 1 行ずつ出す。各行の seq を次の --after に渡すと続きから待てる。
  --after を省くと今の末尾から（これから届くものだけ）。say や thread send の出力の seq を渡すと取りこぼさない。
  --once は最初の 1 回分を出して終わる（終了コード 0）。--timeout を過ぎると {"kind":"timeout"} を出して終了コード 10。
  hub が動いていないと何も届かないので、標準エラーに知らせる。

例:
  casm say my-app -- "README の誤字を直して"      # {"seq":42,...}
  casm follow my-app --after 42 --once --timeout 3600
  casm follow my-app --after 42                    # 出し続ける（行ごとに知らせる道具向け）
`,
  watch: `casm watch — 受信箱を表示し続け、その場で質問カードに答える

使い方:
  casm watch <project>

  端末で動かすと受信箱を表示し続け、変化があれば描き直す。
  プロンプト（> ）に「カード 番号」と書くと答えになる（例: c-12 1）。q で終わる。
  端末でない（パイプなど）ときは一度だけ表示して終わる。

例:
  casm watch my-app
  > c-12 1
`,
  upgrade: `casm upgrade — casm を更新し、動いている web と hub を新しいコードで再起動する（本人のみ）

使い方:
  casm upgrade [--no-pull | --rollback]

  casm を動かしている clone で次を順に実行する。途中で失敗したらそこで止まり、再起動はしない。
    1. 変更のない main で origin/main を取得し、早送りする（更新済みなら --no-pull で省く）
    2. pnpm install --frozen-lockfile
    3. pnpm run build:web
    4. 動いている web と hub のうち、古いコードで動いているものを再起動する
  systemd（casm-web.service・casm-hub.service）や launchd で動いているものはそのサービスごと
  再起動し、端末で起動したものは自分の後継を起動して引き継ぐ。止まっているものは起動しない。
  hub を再起動しても動いているターンは切れない（エージェントは hub と別に動き、hub は始めかけの
  ターンを渡し終えてから止まる）。
  結果は標準出力に JSON で出す（web・hub それぞれ restarted / current / stopped / failed）。
  再起動後に稼働とコードの一致を確認する。失敗したものがあると終了コード 4。
  --rollback は保存した直前の版に戻し、同じビルドと再起動を行う。
  作業中の変更がある場合やイベントログの互換性を確認できない場合は復旧を中止する。

例:
  casm upgrade
  casm upgrade --no-pull
`,
  hub: `casm hub — 調整役とスレッドを動かす常駐プロセス

使い方:
  casm hub run [--project <p>] [--once] [--max-concurrent <n>] [--max-human <n>] [--max-coordinators <n>]
  casm hub status [--json]
  casm hub restart               （本人のみ）

  新しい依頼や答えを見つけて、調整役とスレッドのエージェントを起動・再開する。別の端末で起動したままにする。
  --project を省くと全プロジェクトを巡回する。--once は一巡して終わる。
  --max-concurrent は同時に動かすスレッドの数（1〜16、既定 3）。回答や人の追送による再開にも使える。
  --max-human は回答や人の追送による再開の追加枠（0〜16、既定 1）。
  --max-coordinators は引き継ぎを含む調整役の全体上限（1〜16、既定 3）。
  casm を更新したときは casm upgrade で pull から再起動までまとめて行う。

例:
  casm hub run --project my-app
  casm hub run --once
`,
  web: `casm web — Tailscale 越しに使う Web UI（passkey で本人確認）

使い方:
  casm web                       127.0.0.1 で待ち受ける（Tailscale Serve で公開する）
  casm web status [--json]
  casm web restart               （本人のみ）
  casm web open [<project>]      動いている Web UI の URL を出し、手元のデスクトップならブラウザで開く（--print で出すだけ）
  casm web enroll                passkey を登録する URL を出す（本人のみ）
  casm web passkeys              登録済みの passkey を一覧
  casm web revoke <id>           passkey を取り消す（本人のみ）

  事前に状態ディレクトリへ web.json（権限 0600）を置く:
    {"owner": "you@example.com", "host": "machine.tailnet.ts.net", "httpsPort": 443, "port": 7417}
  host は tailscale status --json の Self.DNSName（末尾の . を除く）、
  owner は自分の Tailscale ログイン名（同じ出力の User にある LoginName）。

例:
  casm web
  casm web open my-app
  casm web enroll
`,
  coordinator: `casm coordinator — 調整役のセッションを扱う

使い方:
  casm coordinator renew <project>   （本人のみ）
  casm coordinator set <project> --agent claude|codex|agy [--model <m>] [--effort <e>]   （本人のみ）

  renew は調整役のセッションを新しく始め直す。文脈が長くなりすぎたときや、やり直したいときに使う。
  set は調整役のエージェント・モデル・effort を替える（省いた --model・--effort は CLI の既定）。
  動いているセッションはそのまま続き、hub が次に調整役を再開するときに、イベントログの要約を渡して
  新しい組み合わせのセッションを始める。Web の調整役の欄からも替えられる。

例:
  casm coordinator renew my-app
  casm coordinator set my-app --agent agy --model gemini-4-neon-medium
`,
  memory: `casm memory — プロジェクトの記憶（エージェントに渡る覚え書き）

使い方:
  casm memory read <project> [<topic>]
  casm memory delete <project> <topic> --yes   （本人のみ）
  casm memory write <project> <topic> [--append] [--description <d>] -- <text|->   （本人のみ）

  delete は本文を削除し、同じトピックの未反映の提案を却下する。
  topic を省くと目次を表示する。write は既定で置き換え、--append で追記する。

例:
  casm memory read my-app
  casm memory write my-app style --description "書き方の約束" -- "テストは node:test で書く"
`,
  files: `casm files — プロジェクトのファイル一覧（スレッドと共有するファイル）

使い方:
  casm files list <project>
  casm files add <project> <name> <source-file>   （本人のみ）

例:
  casm files list my-app
  casm files add my-app spec.md ./docs/spec.md
`,
};
// The 3 next steps after project init, on stderr so stdout stays JSON.
function nextSteps(name: string): string {
  return `プロジェクト ${name} を作った。次の一手:
  1. casm hub run --project ${name}      （別の端末で起動したままにする）
  2. casm say ${name} -- "依頼内容"       （調整役に頼む）
  3. casm watch ${name}                  （受信箱を見て質問カードに答える。一度だけなら casm inbox ${name}）
`;
}

async function serviceCommand(target: Target, sub: "status" | "restart", args: string[]) {
  const parsed = parse(args, [], sub === "status" ? ["--json"] : []);
  positionals(parsed, 0, `casm ${target} ${sub}`);
  if (sub === "restart") {
    requireHuman(process.env, tty(), target + " restart");
    progress(
      `${target} restart`,
      `${target} の再起動を頼んだ。新しい ${target} が動き出すまで待つ`,
    );
    const done = await restart(ensureState(), target);
    progress(`${target} restart`, "再起動した");
    json(done);
  } else {
    const status = systemStatus(ensureState())[target];
    if (parsed.flags.has("--json")) json(status);
    else
      process.stdout.write(
        `${target}: ${status.running ? "running " + status.generation : "stopped"}${status.updateAvailable ? " (update available)" : ""}\n`,
      );
  }
  return 0;
}

export const projectCommands: Record<string, (args: string[]) => Promise<number>> = {
  project: async (args) => {
    if (wantsHelp(args)) return help("project");
    const [sub, ...rest] = args;
    if (sub === undefined) return help("project", 2);
    if (sub === "list") {
      const parsed = parse(rest, [], ["--json", "--all", "--archived"]);
      positionals(parsed, 0, "casm project list [--all|--archived] [--json]");
      if (parsed.flags.has("--all") && parsed.flags.has("--archived"))
        throw failure(2, "Choose --all or --archived");
      const filter = parsed.flags.has("--all")
        ? "all"
        : parsed.flags.has("--archived")
          ? "archived"
          : "active";
      const dir = ensureState();
      const rows = listProjects(dir, filter).map((name) => {
        const config = readConfig(dir, name);
        const threads = allThreads(dir, name).filter((view) => view.role === "thread");
        return {
          name,
          repo: config.repo,
          ...(filter === "active" ? {} : { archivedAt: config.archivedAt ?? null }),
          coordinator: config.coordinator,
          threads: threads.length,
          open: threads.filter((view) => view.state !== "done").length,
        };
      });
      if (parsed.flags.has("--json")) json(rows);
      else
        process.stdout.write(
          rows.length === 0
            ? filter === "archived"
              ? "（アーカイブ済みのプロジェクトはありません）\n"
              : "（プロジェクトはまだない。次のように作る）\n  casm project init <name> --cwd <repo>\n  例: casm project init my-app --cwd ~/src/my-app\n"
            : `${rows.map((r) => `${r.name}${r.archivedAt ? "（アーカイブ済み）" : ""}  スレッド ${r.threads}（閉じていない ${r.open}）  ${r.repo}`).join("\n")}\n`,
        );
      return 0;
    }
    if (sub === "instructions") {
      const dash = rest.indexOf("--");
      const head = dash === -1 ? rest : rest.slice(0, dash);
      const sources = dash === -1 ? [] : rest.slice(dash + 1).map(checkSource);
      const parsed = parse(head, [], ["--off"]);
      const [name] = positionals(
        parsed,
        1,
        "casm project instructions <name> [--off | -- <https-url|absolute-path>...]",
      );
      const dir = ensureState();
      if (sources.length === 0 && !parsed.flags.has("--off")) {
        json({
          project: name,
          common: commonSources(process.env),
          instructions: readConfig(dir, name!).instructions ?? [],
        });
        return 0;
      }
      requireHuman(process.env, tty(), "project instructions");
      const next = setInstructions(dir, name!, parsed.flags.has("--off") ? [] : sources);
      json({ project: name, instructions: next.instructions ?? [] });
      return 0;
    }
    if (sub === "policy") {
      const parsed = parse(rest, ["--spawn", "--limit", "--turns", "--delivery", "--route"], []);
      const [name] = positionals(
        parsed,
        1,
        "casm project policy <name> [--spawn ...] [--limit N] [--turns N] [--delivery ...] [--route pr|direct]",
      );
      const dir = ensureState();
      const config = readConfig(dir, name!);
      const policy = policyOf(config);
      if (!Object.keys(parsed.values).length) json(policy);
      else {
        requireHuman(process.env, tty(), "project policy");
        const turns = value(parsed, "--turns");
        const next = checkPolicy({
          spawnPolicy: value(parsed, "--spawn") ?? policy.spawnPolicy,
          autonomousSpawnLimit: Number(value(parsed, "--limit") ?? policy.autonomousSpawnLimit),
          delivery: {
            mode: value(parsed, "--delivery") ?? policy.delivery.mode,
            route: value(parsed, "--route") ?? policy.delivery.route,
          },
          ...(turns !== undefined && { coordinatorTurns: Number(turns) }),
        });
        json(
          setPolicy(
            dir,
            name!,
            next,
            { assurance: "tty" },
            { ...config, policyRevision: config.policyRevision ?? 0 },
          ),
        );
      }
      return 0;
    }
    if (sub === "read-paths") {
      requireHuman(process.env, tty(), "project read-paths");
      const [name, action, alias, path, expiry] = rest;
      if (
        !name ||
        rest.length !== (action === "list" ? 2 : action === "set" ? 5 : action === "remove" ? 3 : 0)
      )
        throw failure(2, "usage: casm " + READ_PATHS_USAGE.join("\n       casm "));
      if (
        expiry &&
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(expiry)
      )
        throw failure(2, "期限はタイムゾーン付きの ISO 8601 で指定してください");
      const operation = readPathOperation({
        action,
        alias,
        path,
        expiresAt: Date.parse(expiry ?? ""),
      });
      const dir = ensureState();
      json(
        manageReadPaths(
          dir,
          name,
          operation,
          { assurance: "tty" },
          readPathVersion(readConfig(dir, name)),
        ),
      );
      return 0;
    }
    if (sub === "captures") {
      const parsed = parse(rest, [], ["--on", "--off"]);
      const [name] = positionals(parsed, 1, "casm project captures <name> [--on | --off]");
      const dir = ensureState();
      if (parsed.flags.size > 1) throw failure(2, "Choose --on or --off");
      if (parsed.flags.size) {
        requireHuman(process.env, tty(), "project captures");
        appendEvents(dir, name!, () => [{
          kind: "capture.retention", origin: "human", assurance: "tty", enabled: parsed.flags.has("--on"),
        }]);
      }
      const events = readEvents(dir, name!);
      const plan = capturePlan(dir, name!, events);
      json({ project: name, enabled: retentionEnabled(events), count: plan.length,
        bytes: plan.reduce((sum, e) => sum + Number(e.bytes), 0), paths: plan.map((e) => e.path) });
      return 0;
    }
    if (sub === "verify") {
      // The words after -- are the command itself (no shell), so they are not one text.
      const dash = rest.indexOf("--");
      const head = dash === -1 ? rest : rest.slice(0, dash);
      const command = dash === -1 ? [] : rest.slice(dash + 1);
      const parsed = parse(head, ["--timeout"], ["--off", "--screenshot", "--preview"]);
      const [name] = positionals(
        parsed,
        1,
        "casm project verify <name> [--off | [--timeout <sec>] [--screenshot [--preview]] -- <command> [args...]]",
      );
      const dir = ensureState();
      const screenshot = parsed.flags.has("--screenshot");
      const preview = parsed.flags.has("--preview");
      if (preview && !screenshot) throw failure(2, "--preview requires --screenshot");
      if (parsed.flags.has("--off") && (dash !== -1 || screenshot || value(parsed, "--timeout")))
        throw failure(2, "--off cannot be combined with verify options or a command");
      if (!command.length && (dash !== -1 || screenshot || value(parsed, "--timeout")))
        throw failure(2, "Specify a verify command after --");
      if (command.length === 0 && !parsed.flags.has("--off")) {
        json({ project: name, verify: readConfig(dir, name!).verify ?? null });
        return 0;
      }
      requireHuman(process.env, tty(), "project verify");
      if (parsed.flags.has("--off")) {
        setVerify(dir, name!, undefined);
        json({ project: name, verify: null });
        return 0;
      }
      const timeout = value(parsed, "--timeout");
      const timeoutSec = timeout === undefined ? undefined : Number(timeout);
      if (timeoutSec !== undefined && !(Number.isInteger(timeoutSec) && timeoutSec > 0))
        throw failure(2, "--timeout takes whole seconds, e.g. --timeout 900");
      const next = setVerify(dir, name!, {
        command,
        ...(screenshot && { screenshot }),
        ...(preview && { preview }),
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
      });
      json({ project: name, verify: next.verify });
      return 0;
    }
    if (sub === "ci") {
      const parsed = parse(
        rest,
        ["--branch", "--workflow", "--interval"],
        ["--off", "--default"],
      );
      const [name] = positionals(parsed, 1, CI_USAGE);
      const dir = ensureState();
      const branch = value(parsed, "--branch");
      const workflow = value(parsed, "--workflow");
      const interval = value(parsed, "--interval");
      const off = parsed.flags.has("--off");
      const reset = parsed.flags.has("--default");
      const options = branch !== undefined || workflow !== undefined || interval !== undefined;
      if ((off || reset) && (options || (off && reset)))
        throw failure(2, "--off and --default take no other options");
      if (!off && !reset && !options) {
        json({ project: name, ci: readConfig(dir, name!).ci ?? null });
        return 0;
      }
      requireHuman(process.env, tty(), "project ci");
      const minutes = interval === undefined ? undefined : Number(interval);
      if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 5))
        throw failure(2, "--interval takes whole minutes, 5 or more, e.g. --interval 30");
      // Options given change only themselves; turning on again drops --off.
      const kept: CiConfig = { ...readConfig(dir, name!).ci };
      delete kept.off;
      const next = setCi(
        dir,
        name!,
        reset
          ? undefined
          : off
            ? { off: true }
            : {
                ...kept,
                ...(branch === undefined ? {} : { branch }),
                ...(workflow === undefined ? {} : { workflow }),
                ...(minutes === undefined ? {} : { intervalSec: minutes * 60 }),
              },
      );
      json({ project: name, ci: next.ci ?? null });
      return 0;
    }
    if (sub === "archive" || sub === "unarchive" || sub === "delete") {
      const parsed = parse(rest, [], sub === "delete" ? ["--yes"] : []);
      const [name] = positionals(parsed, 1, `casm project ${sub} <name>`);
      if (sub === "delete" && !parsed.flags.has("--yes"))
        throw failure(2, `削除を確認するには casm project delete ${name} --yes を実行してください`);
      requireHuman(process.env, tty(), `project ${sub}`);
      const dir = ensureState();
      if (sub === "delete") {
        deleteProject(dir, name!);
        json({ project: name });
      } else {
        const update = sub === "archive" ? archiveProject : unarchiveProject;
        json(update(dir, name!, { assurance: "tty" }));
      }
      return 0;
    }
    if (sub !== "init" && sub !== "propose")
      throw failure(
        2,
        `usage: casm project init|list|archive|unarchive|delete|propose|policy|captures|read-paths|verify|instructions|ci ... (unknown subcommand: ${sub})`,
      );
    const parsed = parse(
      rest,
      [
        "--cwd",
        "--coordinator",
        "--agents",
        ...(sub === "init" ? ["--coordinator-model", "--coordinator-effort"] : []),
        ...(sub === "propose" ? ["--why"] : []),
      ],
      [],
    );
    const [name] = positionals(parsed, 1, `casm project ${sub} <name> --cwd <repo>`);
    checkName(name!);
    // casm <command> help shows the help, so a project named help could not be reached.
    if (name === "help") throw failure(2, 'Project name "help" is reserved — 別の名前にする');
    const cwd = value(parsed, "--cwd");
    if (cwd === undefined)
      throw failure(
        2,
        `--cwd is required — エージェントが作業するリポジトリを渡す。例: casm project ${sub} ${name} --cwd ~/src/${name}`,
      );
    const agents = value(parsed, "--agents");
    const options = {
      name: name!,
      repo: cwd,
      ...(value(parsed, "--coordinator") === undefined
        ? {}
        : { coordinator: value(parsed, "--coordinator")! }),
      ...(value(parsed, "--coordinator-model") === undefined
        ? {}
        : { coordinatorModel: value(parsed, "--coordinator-model")! }),
      ...(value(parsed, "--coordinator-effort") === undefined
        ? {}
        : { coordinatorEffort: value(parsed, "--coordinator-effort")! }),
      ...(agents === undefined ? {} : { agents: agents.split(",").filter(Boolean) }),
    };
    const dir = ensureState();
    if (sub === "propose") {
      json(
        proposeProject(dir, loadWebConfig(dir), {
          ...options,
          repo: resolvePath(cwd),
          why: value(parsed, "--why") ?? "CLI からのプロジェクト作成提案",
          from: process.env.CASM_SELF || localAgentName(process.env),
        }),
      );
      return 0;
    }
    if (agentMarked(process.env))
      throw failure(
        13,
        `エージェントからの作成は casm project propose ${name} --cwd <repo> で提案し、Web で承認してください`,
      );
    const created = initProject(dir, options);
    json(created);
    process.stderr.write(nextSteps(created.project));
    return 0;
  },
  thread: async (args) => {
    if (wantsHelp(args)) return help("thread");
    const [sub, ...rest] = args;
    if (sub === undefined) return help("thread", 2);
    const dir = ensureState();
    if (sub === "new") {
      const parsed = parse(
        rest,
        ["--title", "--cwd", "--model", "--effort", "--after", "--hold-reason"],
        ["--read-only", "--in-place", "--hold"],
        true,
        'casm thread new my-app codex -- "README の誤字を直す"',
      );
      const [project, agent] = positionals(
        parsed,
        2,
        "casm thread new <project> <agent> -- <brief|->",
      );
      checkName(project!);
      if (parsed.flags.has("--read-only") && parsed.flags.has("--in-place"))
        throw failure(2, "Choose one of: --read-only, --in-place");
      const mode: WorkerMode = parsed.flags.has("--read-only")
        ? "read-only"
        : parsed.flags.has("--in-place")
          ? "in-place"
          : "worktree";
      const after = parsed.values["--after"] ?? [];
      for (const id of after) checkThread(id, false);
      const hold = parsed.flags.has("--hold");
      if (hold) {
        const terminal = tty();
        if (parsed.stdinBody && !terminal.stdin)
          throw failure(
            13,
            'thread new --hold は本人確認のため標準入力と標準エラーに端末が必要です。パイプやリダイレクトを使わず、自分の端末で --hold -- "依頼文" のように引数で渡してください。',
          );
        requireHuman(process.env, terminal, "thread new --hold");
      }
      if (!hold && value(parsed, "--hold-reason") !== undefined)
        throw failure(2, "--hold-reason needs --hold");
      const created = await newThread(dir, process.env, {
        project: project!,
        agent: agent!,
        brief: parsed.text!,
        hold,
        holdReason: value(parsed, "--hold-reason"),
        mode,
        origin: originOf(process.env, tty(), parsed.stdinBody),
        ...(value(parsed, "--title") === undefined ? {} : { title: value(parsed, "--title")! }),
        ...(value(parsed, "--cwd") === undefined ? {} : { cwd: value(parsed, "--cwd")! }),
        ...(value(parsed, "--model") === undefined ? {} : { model: value(parsed, "--model")! }),
        ...(value(parsed, "--effort") === undefined ? {} : { effort: value(parsed, "--effort")! }),
        ...(after.length === 0 ? {} : { after }),
      });
      json({ thread: created.thread, handle: created.handle, state: created.state });
      return 0;
    }
    if (sub === "hold") {
      const parsed = parse(rest, ["--reason"], ["--off"]);
      const [project, thread] = positionals(parsed, 2, "casm thread hold <project> <thread>");
      requireHuman(process.env, tty(), "thread hold");
      const event = recordHold(
        dir, project!, thread!, !parsed.flags.has("--off"), value(parsed, "--reason"),
        { assurance: "tty" },
      );
      json({ seq: event.seq, hold: event.hold });
      return 0;
    }
    if (sub === "untaint") {
      const parsed = parse(rest, ["--reason"], []);
      const [project, thread] = positionals(parsed, 2, "casm thread untaint <project> <thread>");
      requireHuman(process.env, tty(), "thread untaint");
      const event = recordTaintClear(dir, project!, thread!, value(parsed, "--reason"), {
        assurance: "tty",
      });
      json({ seq: event.seq, through: event.through });
      return 0;
    }
    if (sub === "target") {
      const [project, thread, ref] = positionals(
        parse(rest, [], []),
        3,
        "casm thread target <project> <thread> <ref>",
      );
      requireHuman(process.env, tty(), "thread target");
      const event = recordTarget(dir, project!, thread!, ref!, { assurance: "tty" });
      json({ seq: event.seq, targetRef: event.targetRef });
      return 0;
    }
    if (sub === "reroute" || sub === "withdraw") {
      const parsed = parse(rest, [], sub === "reroute" ? ["--now"] : []);
      const [project, thread, ids] = positionals(
        parsed,
        3,
        "casm thread " + sub + " <project> <thread> <seq[,seq...]>",
      );
      checkName(project!);
      checkThread(thread!);
      if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(ids!)) throw failure(2, "Invalid message seqs");
      const action = queueAction(
        sub,
        ids!.split(",").map(Number),
        sub === "reroute" ? !parsed.flags.has("--now") : undefined,
      );
      requireHuman(process.env, tty(), "thread " + sub);
      json(controlQueue(dir, project!, thread!, action, { assurance: "tty" }));
      return 0;
    }
    if (sub === "send") {
      const parsed = parse(
        rest,
        ["--reply-to"],
        [],
        true,
        'casm thread send my-app t-0123abcd -- "テストも足して"',
      );
      const [project, thread] = positionals(
        parsed,
        2,
        "casm thread send <project> <thread> [--reply-to <seq>] -- <message|->",
      );
      checkName(project!);
      const event = send(
        dir,
        project!,
        thread!,
        parsed.text!,
        process.env,
        tty(),
        parsed.stdinBody,
        replyOptions(parsed).replyTo,
      );
      json({ seq: event.seq, origin: event.origin, vouched: event.vouched === true });
      return 0;
    }
    if (sub === "list") {
      const parsed = parse(rest, [], ["--json"]);
      const [project] = positionals(parsed, 1, "casm thread list <project> [--json]");
      checkName(project!);
      const config = readConfig(dir, project!);
      const events = readEvents(dir, project!);
      const list = markProjectDeliveries(
        dir,
        project!,
        events,
        allThreads(dir, project!, events),
        config,
      );
      if (parsed.flags.has("--json")) json(threadListJson(list));
      else process.stdout.write(threadListText(list, project!));
      return 0;
    }
    if (sub === "read") {
      const parsed = parse(rest, ["--seq"], ["--json"]);
      const [project, thread] = positionals(parsed, 2, "casm thread read <project> <thread>");
      checkName(project!);
      checkThread(thread!);
      const view = threadView(dir, project!, thread!);
      const all = threadEvents(readEvents(dir, project!), thread!);
      // One post by the number the window shows (#1234, a permanent address's ?seq=).
      const seq = value(parsed, "--seq");
      if (seq !== undefined && !/^[1-9]\d{0,15}$/.test(seq))
        throw failure(2, "--seq takes the post's number (a whole number, #1234 → 1234)");
      const events = seq === undefined ? all : all.filter((e) => e.seq === Number(seq));
      if (seq !== undefined && events.length === 0)
        throw failure(
          3,
          `No post #${seq} in ${thread} — 番号と会話を確かめる（調整役の会話は coord）。casm thread read ${project} ${thread} で一覧を見る`,
        );
      if (parsed.flags.has("--json")) json(seq === undefined ? events : events[0]);
      else {
        const hint = threadHint(view, project!);
        process.stdout.write(threadText(events, all) + (hint ? hint + "\n" : ""));
      }
      return 0;
    }
    if (sub === "close") {
      const parsed = parse(rest, ["--verdict", "--plan"], ["--merge"]);
      const [project, thread] = positionals(parsed, 2, "casm thread close <project> <thread>");
      checkName(project!);
      const verdict = value(parsed, "--verdict");
      let planId = value(parsed, "--plan");
      if ((verdict === undefined || verdict === "adopted") && !planId) {
        requireHuman(process.env, tty(), "thread close");
        if (threadView(dir, project!, thread!).branch) {
          const plan = prepareDelivery(dir, project!, thread!);
          const terminal = createInterface({ input: process.stdin, output: process.stderr });
          try {
            const response = await terminal.question(
              describePlan(plan) + "\nこの計画を承認しますか [y/N] ",
            );
            if (response.trim().toLowerCase() !== "y") return 0;
            planId = plan.id;
          } finally {
            terminal.close();
          }
        }
      }
      const event = close(dir, project!, thread!, verdict, process.env, tty(), {
        merge: parsed.flags.has("--merge"),
        planId,
      });
      json({
        seq: event.seq,
        thread,
        ...(event.plan ? { approved: event.plan } : {}),
      });
      return 0;
    }
    throw failure(
      2,
      `usage: casm thread new|send|reroute|withdraw|list|read|hold|untaint|target|close ... (unknown subcommand: ${sub})`,
    );
  },
  say: async (args) => {
    if (wantsHelp(args)) return help("say");
    const parsed = parse(
      args,
      ["--reply-to"],
      ["--interrupt"],
      true,
      'casm say my-app -- "ログイン画面のバグを直して"',
    );
    const [project] = positionals(
      parsed,
      1,
      "casm say <project> [--interrupt] [--reply-to <seq>] -- <message|->",
    );
    checkName(project!);
    const event = say(ensureState(), project!, parsed.text!, process.env, tty(), parsed.stdinBody, {
      ...replyOptions(parsed),
      interrupt: parsed.flags.has("--interrupt"),
    });
    json({ seq: event.seq, origin: event.origin, vouched: event.vouched === true });
    return 0;
  },
  answer: async (args) => {
    if (wantsHelp(args)) return help("answer");
    const usage = "casm answer <project> <card> [<number>] [-- <text|->]";
    const parsed = parse(
      args,
      [],
      [],
      args.includes("--"),
      'casm answer my-app c-12 -- "A 案で、ただし B は残す"',
    );
    // The number may be left out only when the person answers in their own words.
    const words = parsed.positionals.length === 2 && parsed.text !== null;
    const [project, card, option] = positionals(parsed, words ? 2 : 3, usage);
    checkName(project!);
    json(
      answer(
        ensureState(),
        project!,
        card!,
        option ?? null,
        process.env,
        tty(),
        parsed.text,
        parsed.stdinBody,
      ),
    );
    return 0;
  },
  feedback: async (args) => {
    if (wantsHelp(args)) return help("feedback");
    requireHuman(process.env, tty(), "feedback");
    process.stdout.write(feedbackCommand(ensureState(), args) + "\n");
    return 0;
  },
  inbox: async (args) => {
    if (wantsHelp(args)) return help("inbox");
    const parsed = parse(args, [], ["--json"]);
    const [project] = positionals(parsed, 1, "casm inbox <project>");
    checkName(project!);
    const dir = ensureState();
    const events = readEvents(dir, project!);
    const config = readConfig(dir, project!);
    const list = markProjectDeliveries(
      dir,
      project!,
      events,
      allThreads(dir, project!, events),
      config,
    );
    const diagnostics = projectDiagnostics(dir, project!, events, list);
    if (parsed.flags.has("--json")) {
      const { roots, originChange } = diagnostics;
      json({ ...inboxJson(list, events), diagnostics: { roots, originChange } });
    } else process.stdout.write(inboxText(project!, list, events, config, { diagnostics }));
    return 0;
  },
  web: async (args) => {
    if (wantsHelp(args)) return help("web");
    const [sub, ...rest] = args;
    if (sub === "restart" || sub === "status") return serviceCommand("web", sub, rest);
    const dir = ensureState();
    if (sub === undefined) {
      const config = loadWebConfig(dir);
      if (await listening(config.port))
        throw failure(
          1,
          `casm web is already running on 127.0.0.1:${config.port}; open ${windowUrl(config, null)} (or run casm web open)`,
        );
      const server = await startWeb(dir, config);
      let stopped;
      try {
        stopped = registerRuntime(dir, "web");
      } catch (error) {
        await server.close();
        throw error;
      }
      // Web Push needs no configuration, so the notifier always runs (ntfy only when configured).
      const stopNotify = startNotify(dir, config);
      process.stderr.write(
        `casm web: listening on 127.0.0.1:${config.port}; publish it with\n  tailscale serve --bg --https=${config.httpsPort} http://127.0.0.1:${config.port}\nthen open ${publicOrigin(config)}/\n`,
      );
      await new Promise<void>((resolve) => {
        let closing = false;
        const stop = (): void => {
          if (closing) return;
          closing = true;
          progress("web", "止める");
          stopNotify();
          void server.close().then(() => {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
            resolve();
          });
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      const relaunch = stopped();
      progress(
        "web",
        relaunch ? "止まった。新しいコードで起動し直す（サービス管理が再起動する）" : "止まった",
      );
      return relaunch ? RELAUNCH_EXIT : 0;
    }
    if (sub === "open") {
      const parsed = parse(rest, [], ["--print"]);
      if (parsed.positionals.length > 1)
        throw failure(2, "usage: casm web open [<project>] [--print]");
      const [project] = parsed.positionals;
      if (project !== undefined) checkName(project);
      const config = loadWebConfig(dir);
      const url = windowUrl(config, project ?? null);
      process.stdout.write(`${url}\n`);
      if (!(await listening(config.port)))
        process.stderr.write(
          `casm web is not running on 127.0.0.1:${config.port}. Start its service, or run casm web in another terminal; then publish it once with\n  tailscale serve --bg --https=${config.httpsPort} http://127.0.0.1:${config.port}\n`,
        );
      const opener = parsed.flags.has("--print")
        ? null
        : browserOpener(process.platform, process.env);
      if (opener !== null) openInBrowser(opener, url);
      return 0;
    }
    if (sub === "enroll") {
      positionals(parse(rest, [], []), 0, "casm web enroll");
      requireHuman(process.env, tty(), "web enroll");
      const config = loadWebConfig(dir);
      const token = createEnrollToken(dir);
      process.stdout.write(
        `Open this on the device that should hold the passkey (valid 10 minutes, once):\n${publicOrigin(config)}/enroll#${token}\n`,
      );
      return 0;
    }
    if (sub === "passkeys") {
      positionals(parse(rest, [], []), 0, "casm web passkeys");
      json(listCredentials(dir).map(({ id, name, createdAt }) => ({ id, name, createdAt })));
      return 0;
    }
    if (sub === "revoke") {
      const [id] = positionals(parse(rest, [], []), 1, "casm web revoke <passkey id>");
      requireHuman(process.env, tty(), "web revoke");
      json(revokeCredential(dir, id!).map(({ id: removed, name }) => ({ id: removed, name })));
      return 0;
    }
    throw failure(
      2,
      `usage: casm web [open|enroll|passkeys|revoke <id>] (unknown subcommand: ${sub})`,
    );
  },
  follow: async (args) => {
    if (wantsHelp(args)) return help("follow");
    const parsed = parse(args, ["--after", "--timeout"], ["--once"]);
    const [project] = positionals(
      parsed,
      1,
      "casm follow <project> [--after <seq>] [--once] [--timeout <s>]",
    );
    checkName(project!);
    const after = value(parsed, "--after");
    if (after !== undefined && !/^(0|[1-9][0-9]*)$/.test(after))
      throw failure(
        2,
        "--after takes a seq (a whole number from say, thread send or a follow line)",
      );
    const timeout = value(parsed, "--timeout");
    const timeoutSec = timeout === undefined ? undefined : Number(timeout);
    if (timeoutSec !== undefined && !(Number.isFinite(timeoutSec) && timeoutSec > 0))
      throw failure(2, "--timeout must be positive seconds, e.g. --timeout 3600");
    return await follow(ensureState(), project!, {
      once: parsed.flags.has("--once"),
      pollMs: milliseconds(process.env, "CASM_FOLLOW_POLL_MS", 1000),
      ...(after === undefined ? {} : { after: Number(after) }),
      ...(timeoutSec === undefined ? {} : { timeoutSec }),
    });
  },
  watch: async (args) => {
    if (wantsHelp(args)) return help("watch");
    const parsed = parse(args, [], []);
    const [project] = positionals(parsed, 1, "casm watch <project>");
    checkName(project!);
    const ms = Number(process.env.CASM_WATCH_MS);
    return await watch(
      ensureState(),
      project!,
      process.env,
      tty(),
      Number.isFinite(ms) && ms > 0 ? ms : 1000,
    );
  },
  upgrade: async (args) => {
    if (wantsHelp(args)) return help("upgrade");
    const parsed = parse(args, [], ["--no-pull", "--rollback"]);
    positionals(parsed, 0, "casm upgrade [--no-pull | --rollback]");
    requireHuman(process.env, tty(), "upgrade");
    const rollback = parsed.flags.has("--rollback");
    if (rollback && parsed.flags.has("--no-pull"))
      throw failure(2, "--rollback と --no-pull は併用できません");
    const result = await upgrade(ensureState(), {
      pull: !rollback && !parsed.flags.has("--no-pull"),
      rollback,
    });
    json(result);
    return result.web.state === "failed" || result.hub.state === "failed" ? 4 : 0;
  },
  hub: async (args) => {
    if (wantsHelp(args)) return help("hub");
    const [sub, ...rest] = args;
    if (sub === "restart" || sub === "status") return serviceCommand("hub", sub, rest);
    if (sub === undefined) return help("hub", 2);
    if (sub !== "run")
      throw failure(2, `usage: casm hub run [--project <p>] [--once] (unknown subcommand: ${sub})`);
    const parsed = parse(
      rest,
      ["--project", "--max-concurrent", "--max-human", "--max-coordinators"],
      ["--once"],
    );
    positionals(
      parsed,
      0,
      "casm hub run [--project <p>] [--once] [--max-concurrent <n>] [--max-human <n>] [--max-coordinators <n>]",
    );
    const project = value(parsed, "--project");
    if (project !== undefined) checkName(project);
    const limit = (name: string, min: number, fallback: number) => {
      const raw = value(parsed, name) ?? String(fallback);
      if (!/^[0-9]+$/.test(raw) || Number(raw) < min || Number(raw) > 16)
        throw failure(2, `${name} must be ${min}-16 (got ${raw})`);
      return Number(raw);
    };
    const result = await runHub(ensureState(), process.env, {
      ...(project === undefined ? {} : { project }),
      once: parsed.flags.has("--once"),
      maxConcurrent: limit("--max-concurrent", 1, 3),
      maxHuman: limit("--max-human", 0, 1),
      maxCoordinators: limit("--max-coordinators", 1, 3),
    });
    json(result);
    return result.relaunch ? RELAUNCH_EXIT : 0;
  },
  coordinator: async (args) => {
    if (wantsHelp(args)) return help("coordinator");
    const [sub, ...rest] = args;
    if (sub === undefined) return help("coordinator", 2);
    if (sub === "set") {
      const parsed = parse(rest, ["--agent", "--model", "--effort"], []);
      const usage =
        "casm coordinator set <project> --agent claude|codex|agy [--model <m>] [--effort <e>]";
      const [project] = positionals(parsed, 1, usage);
      const agent = value(parsed, "--agent");
      if (agent === undefined) throw failure(2, `usage: ${usage}`);
      const model = value(parsed, "--model");
      const effort = value(parsed, "--effort");
      requireHuman(process.env, tty(), "coordinator set");
      const next = setCoordinator(
        ensureState(),
        checkName(project!),
        {
          agent,
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
        },
        "human",
      );
      json({
        project,
        coordinator: next.coordinator,
        model: next.coordinatorModel ?? null,
        effort: next.coordinatorEffort ?? null,
      });
      return 0;
    }
    if (sub !== "renew")
      throw failure(2, `usage: casm coordinator renew|set <project> (unknown subcommand: ${sub})`);
    const parsed = parse(rest, [], []);
    const [project] = positionals(parsed, 1, "casm coordinator renew <project>");
    checkName(project!);
    json(await renew(ensureState(), process.env, project!, tty()));
    return 0;
  },
  memory: async (args) => {
    if (wantsHelp(args)) return help("memory");
    const [sub, ...rest] = args;
    if (sub === undefined) return help("memory", 2);
    const dir = ensureState();
    if (sub === "read") {
      const parsed = parse(rest, [], []);
      const [project, topic] = parsed.positionals;
      if (project === undefined || parsed.positionals.length > 2)
        throw failure(2, "usage: casm memory read <project> [<topic>]");
      checkName(project);
      readConfig(dir, project);
      const text = topic === undefined ? indexText(dir, project) : topicBody(dir, project, topic);
      if (text === null)
        throw failure(
          3,
          topic === undefined
            ? `No memory yet — 記憶はまだない。本人が書くなら casm memory write ${project} <topic> -- "..."`
            : `No topic: ${topic} — 目次は casm memory read ${project} で見る`,
        );
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      return 0;
    }
    if (sub === "delete") {
      const parsed = parse(rest, [], ["--yes"]);
      const [project, topic] = positionals(parsed, 2, "casm memory delete <project> <topic> --yes");
      if (!parsed.flags.has("--yes")) throw failure(2, "記憶の削除には --yes が必要です");
      requireHuman(process.env, tty(), "memory delete");
      json(deleteTopic(dir, project!, topic!, { assurance: "tty" }));
      return 0;
    }
    if (sub === "write") {
      const parsed = parse(
        rest,
        ["--description"],
        ["--append"],
        true,
        'casm memory write my-app style -- "テストは node:test で書く"',
      );
      const [project, topic] = positionals(
        parsed,
        2,
        "casm memory write <project> <topic> -- <text|->",
      );
      checkName(project!);
      requireActiveProject(dir, project!);
      requireHuman(process.env, tty(), "memory write");
      const description = value(parsed, "--description");
      json(
        writeByPerson(dir, project!, {
          topic: topic!,
          op: parsed.flags.has("--append") ? "append" : "replace",
          text: parsed.text!,
          ...(description === undefined ? {} : { description }),
        }),
      );
      return 0;
    }
    throw failure(
      2,
      `usage: casm memory read|write|delete <project> ... (unknown subcommand: ${sub})`,
    );
  },
  files: async (args) => {
    if (wantsHelp(args)) return help("files");
    const [sub, ...rest] = args;
    if (sub === undefined) return help("files", 2);
    const dir = ensureState();
    if (sub === "list") {
      const [project] = positionals(parse(rest, [], []), 1, "casm files list <project>");
      checkName(project!);
      readConfig(dir, project!);
      json({ files: listShelf(dir, project!) });
      return 0;
    }
    if (sub === "add") {
      const [project, name, source] = positionals(
        parse(rest, [], []),
        3,
        "casm files add <project> <name> <source-file>",
      );
      checkName(project!);
      requireActiveProject(dir, project!);
      requireHuman(process.env, tty(), "files add");
      json(appendEvents(dir, project!, () => [putByPerson(dir, project!, name!, source!)])[0]);
      return 0;
    }
    throw failure(2, `usage: casm files list|add <project> ... (unknown subcommand: ${sub})`);
  },
};
