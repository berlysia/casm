import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ChevronDown, FolderOpen, Loader2, Settings2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import {
  type Card,
  type Decision,
  type DecisionsResponse,
  type DeliveryPlan,
  type DeliveryStatus,
  type Resolution,
  type ResolutionShots,
  type Preparing,
  type ThreadView,
} from "../../types.ts";
import {
  api,
  errorText,
  inboxQuery,
  projectKey,
  answerCard,
  sign,
  threadBase,
  useProjectEvents,
} from "./data.ts";
import { decisionHash, decisionQuery, useDecisionAction } from "./decision-data.ts";
import { ReviewNotice, DeliveryNotice, DeliveryPlanButton } from "./DeliveryPlanButton.tsx";
import { ReadPaths } from "./ReadPaths.tsx";
import { DecisionPolicy } from "./DecisionPolicy.tsx";
import { cardOptions, takesText } from "./model/cards.ts";
import { describeWebPlan, deliveryText, recheckNote, resolutionScopes } from "./model/delivery.ts";
import { CardWords, cardWords } from "./CardWords.tsx";
import { projectBase, projectHash, threadHash } from "./model/routes.ts";
import { shelfName } from "./model/shelf.ts";
import { shelfUrl } from "./Library.tsx";
import { DifferenceMarks } from "./DifferenceMarks.tsx";
import { type Difference, useDifference } from "./image-difference.ts";
import { ShelfSlides, Thumbnail } from "./ShelfSlides.tsx";
import { fetchPlan, planProblem, PlanProblemNote, type PlanProblem } from "./PlanProblem.tsx";
import { Shell } from "./Shell.tsx";
import { Badge, Button } from "./ui/index.tsx";

const labels = { discard: "閉じる案", ask: "質問", delivery: "納品の承認", stop: "要確認の停止" } as const;

export function DecisionsScreen({
  project,
  settings = false,
}: {
  project: string;
  settings?: boolean;
}) {
  const cache = useQueryClient();
  const inbox = useQuery(inboxQuery(project));
  const archived = !!inbox.data?.archived;
  const { connection, refreshError } = useProjectEvents(project, archived);
  const title = settings ? "自律ポリシー" : "判断集中ビュー";
  const readOnly = archived || !inbox.data || inbox.isError;
  return (
    <Shell
      project={project}
      thread={title}
      connection={connection}
      refreshError={refreshError ?? inbox.error}
      refresh={() =>
        cache.invalidateQueries({ queryKey: projectKey(project) }, { throwOnError: true })
      }
    >
      <div className="decision-page">
        <div className="decision-heading">
          <h1>{title}</h1>
          <a href={decisionHash(project) + (settings ? "" : "/policy")}>
            {!settings && <Settings2 size={16} aria-hidden="true" />}
            {settings ? "判断一覧へ" : "自律ポリシー"}
          </a>
        </div>
        {archived && <p>アーカイブ済みのため、閲覧のみできます。</p>}
        {settings ? (
          <>
            <DecisionPolicy project={project} readOnly={readOnly} />
            <ReadPaths key={project} project={project} readOnly={readOnly} />
          </>
        ) : (
          <Queue project={project} readOnly={readOnly} threads={inbox.data?.threads} />
        )}
      </div>
    </Shell>
  );
}

function Queue({
  project,
  readOnly,
  threads,
}: {
  project: string;
  readOnly: boolean;
  threads: ThreadView[] | undefined;
}) {
  const query = useQuery(decisionQuery<DecisionsResponse>(project, "decisions"));
  if (query.isError)
    return <p role="alert">判断一覧を取得できませんでした　{errorText(query.error)}</p>;
  if (!query.data) return <p role="status">判断一覧を読み込み中…</p>;
  return <DecisionList project={project} readOnly={readOnly} data={query.data} threads={threads} />;
}

function DecisionList({
  project,
  readOnly,
  threads,
  data: { items, counts, preparing },
}: {
  project: string;
  readOnly: boolean;
  threads: ThreadView[] | undefined;
  data: DecisionsResponse;
}) {
  const [selection, setSelection] = useState(() => {
    const params = new URLSearchParams(window.location.hash.split("?")[1]);
    const target = params.get("thread");
    const work = params.get("work");
    const index = Math.max(
      0,
      items.findIndex((item) =>
        work
          ? item.kind === "stop" && item.humanWork && item.thread === work
          : (item.kind === "delivery" || item.kind === "discard") && item.thread === target,
      ),
    );
    return { id: items[index]?.id, index };
  });
  const present = items.findIndex((item) => item.id === selection.id);
  const index = present >= 0 ? present : Math.min(selection.index, items.length - 1);
  const current = items[index];
  const deliveries = new Map(threads?.map((view) => [view.thread, view.delivery]));
  const delivery =
    current?.kind === "delivery" && current.thread ? deliveries.get(current.thread) : undefined;
  const hubDelivery =
    delivery?.owner === "hub" || delivery?.automation?.state === "waiting" ? delivery : undefined;
  const version =
    current?.kind === "ask"
      ? current.card.cardSha256
      : [current?.stage, current?.reason, current?.kind === "delivery" && current.resolution?.head];
  const action = useDecisionAction(
    project,
    JSON.stringify([current?.id, version, readOnly, !!hubDelivery]),
  );
  const focus = useRef<HTMLButtonElement>(null);
  const empty = useRef<HTMLHeadingElement>(null);
  const previous = useRef(current?.id);
  if (current?.id !== selection.id || (current && index !== selection.index))
    setSelection({ id: current?.id, index: Math.max(0, index) });
  useLayoutEffect(() => {
    if (previous.current && previous.current !== current?.id)
      (focus.current ?? empty.current)?.focus();
    previous.current = current?.id;
  }, [current?.id]);

  if (!items.length)
    return (
      <>
        <section className="decision-sheet decision-empty">
          <CheckCircle2 aria-hidden="true" />
          <h2 ref={empty} tabIndex={-1}>
            すべて判断済み
          </h2>
          <a href={projectHash(project)}>調整役に戻る</a>
        </section>
        <Preparation project={project} preparing={preparing} />
      </>
    );
  return (
    <>
      <p className="decision-total" aria-live="polite">
        未判断 <strong>{counts.total}</strong> 件
        {!!counts.rechecking && `　ほかに調整役の確認待ち ${counts.rechecking} 件`}
      </p>
      <Preparation project={project} preparing={preparing} />
      <ul className="decision-sheet decision-list">
        {items.map((item, i) => {
          const expanded = item.id === current?.id;
          const status =
            item.kind === "delivery" && item.thread ? deliveries.get(item.thread) : undefined;
          const automation = status?.automation;
          const busy = status?.owner === "hub" || automation?.state === "waiting";
          return (
            <li key={item.id} className={expanded ? "is-current" : undefined}>
              <h2>
                <button
                  type="button"
                  className="decision-summary"
                  disabled={!!action.pending && !expanded}
                  aria-expanded={expanded}
                  ref={expanded ? focus : undefined}
                  onClick={() => setSelection({ id: item.id, index: i })}
                >
                  <span className="decision-meta">
                    <Badge
                      tone={
                        item.kind === "stop" || item.kind === "discard"
                          ? "amber"
                          : item.kind === "delivery"
                            ? "teal"
                            : "accent"
                      }
                    >
                      {item.kind === "stop" && item.humanWork
                        ? "あなたの作業待ち"
                        : item.kind === "ask" && item.card.origin === "hub" ? "確認カード" : labels[item.kind]}
                    </Badge>
                    <span className="decision-title">{item.title}</span>
                    {/* The same id badges as the cards in the conversation. */}
                    {item.thread &&
                      item.thread !== "coord" &&
                      item.title &&
                      item.title !== item.thread && (
                        <Badge tone="subtle" className="id-text">
                          {item.thread}
                        </Badge>
                      )}
                    {item.kind === "ask" && (
                      <Badge tone="subtle" className="id-text">
                        {item.card.card}
                      </Badge>
                    )}
                    {item.kind === "delivery" && item.recheck && (
                      <Badge tone="amber">確認待ち</Badge>
                    )}
                  </span>
                  <span
                    className="decision-question"
                    data-spawn-limit={item.kind === "ask" && item.card.spawnRequests ? "" : undefined}
                  >
                    {item.kind === "delivery" && item.recheck
                      ? "調整役の確認が終わるまで承認できません"
                      : busy
                        ? automation?.state === "waiting"
                          ? "自動取り込み待ち"
                          : status && deliveryText(status.label)
                        : item.kind === "delivery"
                          ? (item.resolution?.title ??
                            (item.stage === "conflict"
                              ? "取り込み時の衝突を確認"
                              : "この変更の取り込みを承認しますか？"))
                          : item.reason}
                  </span>
                  {item.kind === "delivery" && (
                    <span className="decision-reason">
                      <ReviewNotice review={item.review} />
                      {automation && item.stage !== "conflict" && !item.recheck ? (
                        <DeliveryNotice automation={automation} />
                      ) : busy ? (
                        (status?.reason ?? (status && deliveryText(status.next)))
                      ) : item.recheck ? (
                        deliveryText(item.recheck)
                      ) : (
                        item.reason
                      )}
                    </span>
                  )}
                  <ChevronDown size={16} aria-hidden="true" />
                </button>
              </h2>
              {expanded && (
                <DecisionDetail
                  key={
                    item.kind === "ask"
                      ? item.card.cardSha256
                      : item.id +
                        (item.kind === "stop" ? item.humanWork?.seq ?? "" : "") +
                        item.stage +
                        item.reason +
                        (item.kind === "delivery"
                          ? (item.review?.originalHead ?? item.review?.head)
                          : "")
                  }
                  project={project}
                  item={item}
                  action={action}
                  readOnly={readOnly}
                  hubDelivery={hubDelivery}
                />
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

// Approvals the hub holds back until their checks are done. Only the ones that have sat still
// for a while say why; the rest are a count, since nothing is asked of the person yet.
function Preparation({
  project,
  preparing,
}: {
  project: string;
  preparing: Preparing[] | undefined;
}) {
  if (!preparing?.length) return null;
  const stalled = preparing.filter((entry) => entry.stalled);
  return (
    <section className="decision-preparing" aria-label="casm が準備中の承認">
      <p>
        <Loader2 size={14} aria-hidden="true" />
        casm が準備中 <strong>{preparing.length}</strong> 件
        <span>点検と検査がそろうと、ここに出ます</span>
      </p>
      {!!stalled.length && (
        <ul>
          {stalled.map((entry) => (
            <li key={entry.thread}>
              <Badge tone="amber">長く止まっています</Badge>
              <a href={threadHash(project, entry.thread)}>{entry.title}</a>
              {entry.title !== entry.thread && (
                <Badge tone="subtle" className="id-text">
                  {entry.thread}
                </Badge>
              )}
              <span className="decision-preparing-reason">{deliveryText(entry.reason)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function DecisionDetail({
  project,
  item,
  action: { run, pending, error },
  readOnly,
  hubDelivery,
}: {
  project: string;
  item: Decision;
  action: ReturnType<typeof useDecisionAction>;
  readOnly: boolean;
  hubDelivery: DeliveryStatus | undefined;
}) {
  const [result, setResult] = useState("");
  const work = item.kind === "stop" ? item.humanWork : undefined;
  const thread = item.thread;
  const disabled = readOnly || !!pending;
  const href = thread && thread !== "coord" ? threadHash(project, thread) : projectHash(project);
  return (
    <div className="decision-detail">
      {work && thread && (
        <>
          <p className="decision-reason">
            <strong>手順</strong>　{work.steps}
          </p>
          <label className="grid min-w-0 w-full gap-2">
            <span>
              <strong>作業結果</strong>　{work.result}
            </span>
            <textarea
              className="min-w-0 w-full rounded-md border p-2"
              rows={4}
              maxLength={8000}
              disabled={disabled}
              value={result}
              onChange={(e) => setResult(e.target.value)}
            />
          </label>
          <Button
            variant="primary"
            disabled={disabled || !result.trim()}
            onClick={() =>
              void run("result", async (signal) => {
                await api(
                  threadBase(project, thread) + "/send",
                  { text: result.trim(), workResult: work.seq },
                  signal,
                );
              })
            }
          >
            {pending ? "送信中…" : "結果を担当に送る"}
          </Button>
        </>
      )}
      {item.kind === "discard" && thread && (
        <div className="grid min-w-0 gap-3">
          <p>納品せずに閉じ、作業場所とローカルの作業ブランチを削除します。{item.remote && "リモート（origin）に同名のブランチがあれば、そちらも削除します。"}棚のファイルは残ります。</p>
          <div className="grid gap-1 break-all">
            <strong>{item.branch}</strong>
            <code className="text-xs">{item.head}</code>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="dangerSoft" disabled={disabled} onClick={() =>
              void run("discard", async (signal) => {
                const url = threadBase(project, thread) + "/discard";
                const credential = await sign(url + "-challenge", { proposal: item.proposal }, signal);
                signal.throwIfAborted();
                await api(url, { credential }, signal);
              })}>
              ブランチを捨てて閉じる
            </Button>
            <Button variant="secondary" disabled={disabled} onClick={() =>
              void run("reject", async (signal) => {
                await api(threadBase(project, thread) + "/discard-reject", { proposal: item.proposal }, signal);
              })}>
              却下
            </Button>
          </div>
          <p className="text-sm">承認には passkey が必要です。却下しても納品前確認は残ります。</p>
        </div>
      )}
      {item.kind === "ask" && (
        <DecisionAnswer
          project={project}
          card={item.card}
          disabled={disabled}
          pending={pending}
          run={run}
        />
      )}
      {item.kind === "delivery" && thread && !item.resolution && !!item.images?.length && (
        <DecisionShots project={project} thread={thread} images={item.images} />
      )}
      {item.kind === "delivery" && thread && item.stage !== "conflict" && (
        <DecisionDelivery
          // A new review or a recheck starts over: no plan or note from the earlier head stays. A
          // plain sync carries the review (originalHead), and the plan with it.
          key={[
            hubDelivery ? "hub" : thread,
            item.review?.originalHead ?? item.review?.head,
            !!item.recheck,
          ].join(":")}
          project={project}
          thread={thread}
          disabled={disabled || !!hubDelivery || !!item.recheck}
          pending={pending}
          run={run}
          resolution={item.resolution}
          shots={item.shots}
          reviewedHead={item.review?.head}
          delivering={hubDelivery}
          recheck={item.recheck && deliveryText(item.recheck)}
        />
      )}
      {item.kind !== "ask" && (
        <a href={href}>{thread && thread !== "coord" ? "スレッドを開く" : "調整役を開く"}</a>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

// A question in the queue: its options, and the person's own words for a thread's or the
// coordinator's question (beside an option, or alone).
function DecisionAnswer({
  project,
  card,
  disabled,
  pending,
  run,
}: Pick<ReturnType<typeof useDecisionAction>, "pending" | "run"> & {
  project: string;
  card: Card;
  disabled: boolean;
}) {
  const [words, setWords] = useState("");
  const writable = takesText(card);
  const send = (key: string, option?: number) => {
    const text = writable ? cardWords(words) : undefined;
    if (option === undefined && text === undefined) return;
    void run(key, async (signal) => {
      const base = projectBase(project) + "/cards/" + encodeURIComponent(card.card);
      await answerCard(
        base,
        card,
        { ...(option !== undefined && { option }), ...(text !== undefined && { text }) },
        signal,
      );
      setWords("");
    });
  };
  return (
    <>
      {card.proceeding && (
        <p className="card-note">
          推奨案で進めています。別の案を選ぶと、回答に合わせてやり直します。
        </p>
      )}
      {cardOptions(card).map((option) => (
        <div className="decision-option" key={option.number}>
          <Button
            size="sm"
            variant={option.recommended ? "primary" : "secondary"}
            disabled={disabled}
            pending={pending === String(option.number) ? "回答中…" : undefined}
            onClick={() => send(String(option.number), option.number)}
          >
            {option.label}
            {option.recommended && "（推奨）"}
          </Button>
          <p>{option.consequence}</p>
        </div>
      ))}
      {writable && (
        <CardWords
          card={card.card}
          value={words}
          onChange={setWords}
          onSubmit={() => send("words")}
          disabled={disabled}
          pending={pending === "words"}
        />
      )}
    </>
  );
}

// The card shows the newest few; the slides step through every image of the thread.
const SHOWN = 4;

function DecisionShots({
  project,
  thread,
  images,
}: {
  project: string;
  thread: string;
  images: string[];
}) {
  const [selected, select] = useState<string | null>(null);
  const rest = images.length - SHOWN;
  return (
    <section className="decision-shots" aria-label="保存済みの画像">
      <p className="decision-shots-title">
        <FolderOpen size={14} aria-hidden="true" />
        保存済みの画像（{images.length} 件・新しい順）
      </p>
      <div className="decision-shot-grid">
        {images.slice(0, SHOWN).map((path, i) => (
          <button
            type="button"
            className="shot"
            key={path}
            aria-haspopup="dialog"
            aria-label={`${shelfName(path)} を拡大`}
            onClick={() => select(path)}
          >
            <Thumbnail project={project} path={path} />
            <span className="shot-name small">
              {i === 0 && <Badge tone="teal">最新</Badge>}
              <span className="decision-shot-file">{shelfName(path)}</span>
            </span>
          </button>
        ))}
      </div>
      {rest > 0 && <p className="decision-shots-more">拡大すると、残り {rest} 件も確認できます</p>}
      {selected && images.includes(selected) && (
        <ShelfSlides
          project={project}
          thread={thread}
          paths={images}
          initialPath={selected}
          onClose={() => select(null)}
        />
      )}
    </section>
  );
}

const shotTime = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function howToCompare(shots: ResolutionShots[]) {
  if (!shots.length)
    return "比べられる保存済みの画像がありません。下の「承認したときからの差分」で、変わった箇所を確かめます。";
  if (shots.some((pair) => !pair.same && pair.before && pair.after))
    return "左右は、承認したときと今の同じ画面です。印の付いた箇所に、困る違いがないかを見ます。押すと拡大し、前後を同じ位置で切り替えられます。";
  if (shots.some((pair) => !pair.same))
    return "前後のどちらかにしか画像がない画面があります。画像では比べられないので、下の「承認したときからの差分」で確かめます。";
  return "撮影した画面は、どれも承認したときと同じ画像です。";
}

const shotName = (pair: ResolutionShots) => pair.scene ?? "検査の全体画像";
type ShotSide = readonly ["before" | "after", label: string, head: string | undefined];

// How to answer the question above it: the same screen at the approved commit and now, side by
// side. Enlarging one opens the pair alone, so the arrows swap the two in the same place. A side
// without a picture says so, since a screen nobody took cannot be judged from here.
function ResolutionCompare({
  project,
  thread,
  resolution,
  shots,
}: {
  project: string;
  thread: string;
  resolution: Resolution;
  shots: ResolutionShots[];
}) {
  const [open, setOpen] = useState<ResolutionShots | null>(null);
  // The ledger is read as it is: a comparison without its commits still shows the rest.
  const sides: ShotSide[] = [
    ["before", "承認したとき", resolution.from?.slice(0, 8)],
    ["after", "今", resolution.head?.slice(0, 8)],
  ];
  const same = shots.filter((pair) => pair.same);
  return (
    <section className="resolution-compare" aria-label="確かめ方">
      <strong>確かめ方</strong>
      <p>{howToCompare(shots)}</p>
      {shots
        .filter((pair) => !pair.same)
        .map((pair) => (
          <ShotPair
            key={shotName(pair)}
            project={project}
            thread={thread}
            pair={pair}
            sides={sides}
          />
        ))}
      {!!same.length && (
        <p className="resolution-same">
          承認したときと同じ画像（{same.length} 画面）
          {same.map((pair) => (
            <button
              type="button"
              key={shotName(pair)}
              aria-haspopup="dialog"
              onClick={() => setOpen(pair)}
            >
              {shotName(pair)}
            </button>
          ))}
        </p>
      )}
      {!!shots.length && (
        <p>
          画像に写っていない画面は、ここでは確かめられません。見たい画面があれば「一言添えて直してもらう」で撮影を頼めます。
        </p>
      )}
      {open && (
        <PairSlides
          project={project}
          thread={thread}
          pair={open}
          sides={sides}
          path={open.after!.path}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  );
}

function PairSlides({
  project,
  thread,
  pair,
  sides,
  path,
  difference,
  onClose,
}: {
  project: string;
  thread: string;
  pair: ResolutionShots;
  sides: ShotSide[];
  path: string;
  difference?: Difference | undefined;
  onClose: () => void;
}) {
  return (
    <ShelfSlides
      project={project}
      thread={thread}
      paths={sides.flatMap(([side]) => pair[side]?.path ?? [])}
      labels={Object.fromEntries(
        sides.flatMap(([side, label, head]) => {
          const shot = pair[side];
          return shot ? [[shot.path, head ? `${label}（${head}）` : label]] : [];
        }),
      )}
      difference={difference}
      initialPath={path}
      onClose={onClose}
    />
  );
}

function differenceText(difference: ReturnType<typeof useDifference>) {
  if (!difference) return "違う箇所を調べています…";
  if (difference === "failed") return "違う箇所を調べられませんでした。拡大して見比べてください。";
  const { bands, height } = difference;
  if (!bands) return "画像の幅が違うため、印を付けられません。拡大して見比べてください。";
  if (!bands.length) return "画素まで同じです。";
  const places = bands
    .slice(0, 3)
    .map(({ top }) => "上から " + Math.round((top / height) * 100) + "%")
    .join("、");
  return `違いは印の ${bands.length} か所です（${places}${bands.length > 3 ? " ほか" : ""}）。ほかは画素まで同じです。`;
}

function ShotPair({
  project,
  thread,
  pair,
  sides,
}: {
  project: string;
  thread: string;
  pair: ResolutionShots;
  sides: ShotSide[];
}) {
  const [open, setOpen] = useState<string | null>(null);
  const comparable = !!pair.before && !!pair.after;
  const difference = useDifference(
    comparable ? shelfUrl(project, pair.before!.path) : undefined,
    comparable ? shelfUrl(project, pair.after!.path) : undefined,
  );
  const found = difference && difference !== "failed" ? difference : undefined;
  const name = shotName(pair);
  return (
    <div role="group" aria-label={name}>
      <p className="resolution-scene">{name}</p>
      {comparable && <p role="status">{differenceText(difference)}</p>}
      <div className="resolution-shots">
        {sides.map(([side, label, head]) => {
          const shot = pair[side];
          return (
            <div key={side}>
              <p>
                <strong>{label}</strong>
                {head && <code>{head}</code>}
                {shot && <time dateTime={shot.at}>{shotTime.format(new Date(shot.at))}</time>}
              </p>
              {shot ? (
                <button
                  type="button"
                  className="shot"
                  aria-haspopup="dialog"
                  aria-label={`${name}（${label}）を拡大`}
                  onClick={() => setOpen(shot.path)}
                >
                  <img src={shelfUrl(project, shot.path)} alt="" />
                  <DifferenceMarks difference={found} />
                </button>
              ) : (
                <p className="resolution-no-shot">この画面の画像はありません</p>
              )}
            </div>
          );
        })}
      </div>
      {open && (
        <PairSlides
          project={project}
          thread={thread}
          pair={pair}
          sides={sides}
          path={open}
          difference={found}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

function DecisionDelivery({
  project,
  thread,
  disabled,
  pending,
  run,
  reviewedHead,
  resolution,
  shots,
  delivering,
  recheck,
}: Pick<ReturnType<typeof useDecisionAction>, "pending" | "run"> & {
  project: string;
  thread: string;
  disabled: boolean;
  reviewedHead: string | undefined;
  resolution: Resolution | undefined;
  shots: ResolutionShots[] | undefined;
  delivering: DeliveryStatus | undefined;
  // Why the item cannot be approved now; the button stays, disabled, with this beside it.
  recheck: string | undefined;
}) {
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState("");
  const [plan, setPlan] = useState<DeliveryPlan>();
  const [problem, setProblem] = useState<PlanProblem | null>(null);
  const [retrying, setRetrying] = useState(false);
  const base = threadBase(project, thread);
  const body = { verdict: "adopted", merge: true };
  async function onClick() {
    if (disabled) return;
    if (!plan) {
      setProblem(null);
      await run("preview", async (signal) => {
        try {
          const result = await fetchPlan(
            base + "/close-challenge",
            () => setRetrying(true),
            signal,
          );
          if (!result.plan) throw new Error("納品案を取得できません");
          if (
            reviewedHead &&
            reviewedHead !== result.plan.head &&
            !result.syncedHeads?.includes(reviewedHead)
          ) {
            // The refreshed list keeps this item in place with the coordinator's recheck.
            setProblem({
              text: result.recheck ? deliveryText(result.recheck) : recheckNote,
              waiting: true,
            });
            return;
          }
          setPlan(result.plan);
        } catch (error) {
          if (!signal.aborted) setProblem(planProblem(error));
        } finally {
          setRetrying(false);
        }
      });
      return;
    }
    await run("approve", async (signal) => {
      const credential = await sign(
        base + "/close-challenge",
        { ...body, planId: plan.id },
        signal,
      );
      signal.throwIfAborted();
      await api(base + "/close", { credential });
    });
    setPlan(undefined);
  }
  if (resolution) {
    const send = (text: string) =>
      void run("change", async (signal) => {
        await api(
          base + "/send",
          { text: "承認後の変更（" + resolution.head + "）について、" + text },
          signal,
        );
        setEditing(false);
        setNote("");
      });
    const primary = resolution.reason === "behavior" || resolution.reason === "appearance";
    const { groups, missing } = resolutionScopes(resolution);
    return (
      <section className="resolution" aria-label="承認後の変更">
        <strong>
          {
            {
              behavior: "動きの変更",
              appearance: "見た目の変更",
              authority: "権限や操作の変更",
              external: "承認後の外部参照",
              unknown: "確認できなかった点",
              same: "承認後の変更",
            }[resolution.reason]
          }
        </strong>
        {resolution.focus && (
          <p className="resolution-focus">
            <strong>注意点</strong>
            {resolution.focus}
          </p>
        )}
        <ResolutionCompare
          project={project}
          thread={thread}
          resolution={resolution}
          shots={shots ?? []}
        />
        <div className="resolution-pair">
          {(
            [
              ["承認したとき", resolution.before],
              ["今", resolution.after],
            ] as const
          ).map(([label, text]) => (
            <div key={label}>
              <strong>{label}</strong>
              {text}
            </div>
          ))}
        </div>
        {groups.map(({ name, boxes }) => (
          <div key={name} className="resolution-scope" role="group" aria-label={name}>
            {boxes.map(([label, text]) => (
              <div key={label}>
                <strong>{label}</strong>
                {text ?? <span className="resolution-missing">{missing}</span>}
              </div>
            ))}
          </div>
        ))}
        <p>
          <strong>変わらないこと</strong>　{resolution.unchanged}
        </p>
        <p>
          <strong>点検役の見立て</strong>　{resolution.opinion}
        </p>
        <details>
          <summary>承認したときからの差分</summary>
          <pre className="decision-plan">{resolution.diff}</pre>
        </details>
        {plan && (
          <>
            <pre className="decision-plan">{describeWebPlan(plan)}</pre>
            <p>承認すると、上の納品案に沿って取り込みを進めます。</p>
          </>
        )}
        <PlanProblemNote problem={problem} />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant={primary ? "primary" : "secondary"}
            disabled={disabled}
            onClick={onClick}
          >
            {plan ? "この納品案を承認" : "納品案を確認"}
          </Button>
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => send("承認したときの動きに戻し、ほかの変更を保って再検査してください。")}
          >
            前の動きに戻すよう依頼
          </Button>
          <Button
            size="sm"
            disabled={disabled}
            aria-expanded={editing}
            onClick={() => setEditing(!editing)}
          >
            一言添えて直してもらう
          </Button>
        </div>
        {editing && (
          <>
            <textarea
              aria-label="修正の依頼"
              value={note}
              disabled={disabled}
              onChange={(e) => setNote(e.target.value)}
            />
            <Button size="sm" disabled={disabled || !note.trim()} onClick={() => send(note.trim())}>
              担当に送る
            </Button>
          </>
        )}
      </section>
    );
  }
  const button = (
    <DeliveryPlanButton
      plan={plan}
      className="w-full"
      disabled={disabled}
      pending={
        delivering
          ? delivering.automation?.state === "waiting"
            ? "自動取り込み待ち…"
            : "統合中…"
          : pending === "approve"
            ? "承認中…"
            : pending === "preview"
              ? retrying
                ? "準備中…"
                : "納品案を確認中…"
              : undefined
      }
      onClick={onClick}
    />
  );
  return (
    <>
      {button}
      <PlanProblemNote problem={recheck ? { text: recheck, waiting: true } : problem} />
      {plan && pending !== "preview" && (
        <>
          <pre className="decision-plan">{describeWebPlan(plan)}</pre>
          {button}
        </>
      )}
    </>
  );
}
