import { useEffect, useId, useRef, useState } from "react";
import "./workspace-register.css";
import { fetchTimelinePost } from "./api.js";
import {
  hasUnreadPost,
  ListToolbar,
  PostTime,
  ThreadLink,
} from "./workspace-list.js";
import { useListLocation } from "./workspace-nav.js";
import { Icon } from "./icons.js";
import { Post, PostFile, actors, kindLabel } from "./project-timeline.js";
import { DeliveryBody, ProjectAnswer } from "./project-response.js";
import type { ProjectPost } from "../src/project-timeline.js";
import type { WorkspaceThread, WorkspaceDocument } from "../src/workspace.js";

function OriginalPost({
  session,
  id,
  onRead,
  showBody,
  displayedQuestion,
}: {
  session: string;
  id: number;
  onRead?: (id: number) => void;
  showBody?: boolean;
  displayedQuestion?: number;
}) {
  const [post, setPost] = useState<ProjectPost>(),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const read = useRef(onRead);
  read.current = onRead;
  useEffect(() => {
    const abort = new AbortController();
    setError("");
    void fetchTimelinePost(session, id, abort.signal)
      .then((found) => {
        if (!abort.signal.aborted) {
          setPost(found);
          read.current?.(found.id);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted)
          setError(
            e instanceof Error ? e.message : "投稿を取得できませんでした",
          );
      });
    return () => abort.abort();
  }, [session, id, retry]);
  if (showBody && post?.deliverable)
    return (
      <>
        <DeliveryBody
          session={session}
          postId={post.id}
          body={post.deliverable}
          evidence={post.detail}
        />
        {post.file && <PostFile session={session} file={post.file} />}
      </>
    );
  if (
    post?.kind === "question" &&
    displayedQuestion !== undefined &&
    post.questionId === displayedQuestion
  )
    return null;
  return post ? (
    <Post session={session} post={post} />
  ) : error ? (
    <p role="alert">
      {error}{" "}
      <button className="project-link" onClick={() => setRetry((v) => v + 1)}>
        再読み込み
      </button>
    </p>
  ) : (
    <p role="status">投稿を読み込み中…</p>
  );
}
function RegisterColumns({ kind, date }: { kind: string; date: string }) {
  return (
    <div className="register-columns" aria-hidden="true">
      <span>件名</span>
      <span>{kind}</span>
      <span>{date}</span>
    </div>
  );
}

function RecordSummary({
  label,
  secondary,
  at,
  title,
  excerpt,
}: {
  label: string;
  secondary?: string;
  at: number;
  title: string;
  excerpt?: string;
}) {
  return (
    <span className="record-copy">
      <span className="record-subject">
        <strong>{title}</strong>
        {excerpt && excerpt !== title && (
          <span className="record-excerpt">{excerpt}</span>
        )}
      </span>
      <span className="record-kind">
        <span>{label}</span>
        {secondary && <small>{secondary}</small>}
      </span>
      <PostTime at={at} />
    </span>
  );
}

function ReportRow({
  thread,
  selected,
  onOpen,
}: {
  thread: WorkspaceThread;
  selected?: boolean;
  onOpen: (button: HTMLButtonElement) => void;
}) {
  const notice = thread.notice;
  const isUnread = hasUnreadPost(thread);
  const kind =
    thread.status === "decision"
      ? "回答待ち"
      : notice
        ? kindLabel[notice.kind]
        : "質問";
  return (
    <button
      type="button"
      className="record-row mail-row"
      aria-pressed={selected}
      data-unread={isUnread || undefined}
      data-pending={thread.status === "decision" || undefined}
      onClick={(e) => onOpen(e.currentTarget)}
    >
      <span className="mail-dot" aria-hidden="true" />
      <span className="visually-hidden">{isUnread ? "未読" : "既読"}</span>
      <RecordSummary
        label={kind}
        secondary={notice && (notice.name || actors[notice.actor])}
        at={notice?.at ?? thread.updatedAt}
        title={thread.title}
        excerpt={thread.question?.question || notice?.text}
      />
      <Icon name="right" />
    </button>
  );
}
type MailHandlers = {
  open: (id: string) => void;
  answer: (row: WorkspaceThread, option: number | string) => void;
  busy: boolean;
  mark: (session: string, id: number) => void;
};
export function Inbox({
  threads,
  open,
  answer,
  busy,
  mark,
}: MailHandlers & {
  threads: WorkspaceThread[];
}) {
  const list = useListLocation("inbox");
  const filter =
    list.filter === "decision" || list.filter === "unread"
      ? list.filter
      : "all";
  const [selection, setSelection] = useState<
    { session: string; postId?: number; questionId?: number } | undefined
  >();
  const mail = threads
    .filter((t) => !t.archived && (t.notice || t.question))
    .sort(
      (a, b) => (b.notice?.at ?? b.updatedAt) - (a.notice?.at ?? a.updatedAt),
    );
  const group = {
    all: mail,
    unread: mail.filter(hasUnreadPost),
    decision: mail.filter((t) => t.status === "decision"),
  };
  const text = list.query.trim().toLocaleLowerCase();
  const visible = group[filter].filter((t) =>
    [
      t.title,
      t.notice?.text,
      t.question?.question,
      t.notice?.name,
      t.notice?.model,
    ].some((v) => v?.toLocaleLowerCase().includes(text)),
  );
  // Marking a report as read keeps it open. Resolving a decision returns to its queue.
  const selected = mail.find(
    (t) =>
      t.id === selection?.session &&
      (filter !== "decision" ||
        (t.status === "decision" &&
          t.question?.entryId === selection.questionId)),
  );
  const limit = list.page * 30;
  const inbox = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (selection && !selected) {
      closeReport();
      return;
    }
    if (
      selected &&
      !inbox.current?.querySelector<HTMLElement>(".mail-list")?.offsetWidth
    )
      back.current?.focus();
  }, [selected?.id, selection]);
  function closeReport() {
    setSelection(undefined);
    requestAnimationFrame(() => {
      const target = opener.current?.isConnected
        ? opener.current
        : inbox.current?.querySelector<HTMLButtonElement>(
            ".list-filters [aria-pressed=true]",
          );
      target?.focus();
    });
  }
  const question =
    selected?.status === "decision" &&
    selected.question?.entryId === selection?.questionId
      ? selected.question
      : undefined;
  return (
    <section
      ref={inbox}
      className="workspace-list inbox-register"
      data-reading={selected ? "" : undefined}
      aria-label="受信箱の報告"
    >
      <ListToolbar
        label="受信箱の表示"
        options={[
          { value: "all", label: "すべて", count: group.all.length },
          { value: "unread", label: "未読", count: group.unread.length },
          {
            value: "decision",
            label: "回答待ち",
            count: group.decision.length,
          },
        ]}
        value={filter}
        onSelect={(v) => {
          list.change({ filter: v, query: list.query, page: 1 });
          setSelection(undefined);
        }}
        search="受信箱を検索"
        query={list.query}
        onSearch={(v) => {
          list.change({ filter, query: v, page: 1 });
          setSelection(undefined);
        }}
      />
      <div className="mail-layout">
        <div className="mail-list" aria-label="受信した報告">
          {visible.length > 0 && (
            <RegisterColumns kind="報告" date="受信日時" />
          )}
          {visible.slice(0, limit).map((t) => (
            <ReportRow
              key={t.id}
              thread={t}
              selected={t.id === selected?.id}
              onOpen={(button) => {
                if (
                  t.id === selection?.session &&
                  t.notice?.id === selection.postId &&
                  t.question?.entryId === selection.questionId
                ) {
                  closeReport();
                  return;
                }
                opener.current = button;
                setSelection({
                  session: t.id,
                  postId: t.notice?.id,
                  questionId: t.question?.entryId,
                });
              }}
            />
          ))}
          {!visible.length && (
            <p className="portal-empty">
              {text
                ? "一致する報告はありません"
                : filter === "unread"
                  ? "未読の報告はありません"
                  : filter === "decision"
                    ? "回答待ちの質問はありません"
                    : "報告はまだありません"}
            </p>
          )}
          {visible.length > limit && (
            <button
              className="portal-more"
              onClick={() =>
                list.change({ filter, query: list.query, page: list.page + 1 })
              }
            >
              さらに表示
            </button>
          )}
        </div>
        {selected && selection && (
          <section className="mail-reader" aria-label="報告の本文">
            <div className="reader-navigation">
              <button
                ref={back}
                type="button"
                className="mail-back portal-link"
                onClick={closeReport}
              >
                <Icon name="left" />
                報告一覧に戻る
              </button>
              <ThreadLink
                className="portal-link"
                id={selected.id}
                onOpen={open}
              >
                スレッドを開く <Icon name="right" />
              </ThreadLink>
            </div>
            <h2>{selected.title}</h2>
            {question && (
              <section className="mail-question">
                <h3>{question.question}</h3>
                <ProjectAnswer
                  key={question.entryId}
                  question={question}
                  busy={busy}
                  onAnswer={(value) => answer(selected, value)}
                />
              </section>
            )}
            {selection.postId && (
              <OriginalPost
                key={selected.id + ":" + selection.postId}
                session={selected.id}
                id={selection.postId}
                displayedQuestion={question?.entryId}
                onRead={(id) => {
                  if (id > selected.readThrough) mark(selected.id, id);
                }}
              />
            )}
          </section>
        )}
      </div>
    </section>
  );
}
const documentKinds = {
  all: "すべて",
  written: "文書",
  patch: "パッチ",
  report: "完了報告",
} as const;
function documentKind(d: WorkspaceDocument) {
  return d.file ? "patch" : d.written ? "written" : "report";
}

function DeliveryList({
  items,
  open,
  mark,
}: {
  items: WorkspaceDocument[];
  mark: (session: string, id: number) => void;
  open: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState("");
  const listId = useId();
  return (
    <div className="delivery-register">
      {items.length > 0 && <RegisterColumns kind="種類" date="納品日時" />}
      {items.map((d) => {
        const key = d.session + ":" + d.id;
        const expandedHere = key === expanded;
        const previewId = listId + "-" + key;
        return (
          <article className="file-row" key={key}>
            <button
              type="button"
              className="record-row file-subject"
              aria-expanded={expandedHere}
              aria-controls={expandedHere ? previewId : undefined}
              onClick={() => setExpanded(expandedHere ? "" : key)}
            >
              <Icon name={d.file ? "diff" : "file"} />
              <RecordSummary
                label={documentKinds[documentKind(d)]}
                secondary={d.archived ? "アーカイブ" : undefined}
                at={d.at}
                title={d.title}
                excerpt={d.text}
              />
              <Icon name="chevron" />
            </button>
            {expandedHere && (
              <div className="file-preview" id={previewId}>
                <OriginalPost
                  key={key}
                  session={d.session}
                  showBody
                  id={d.id}
                  onRead={(id) => mark(d.session, id)}
                />
                <ThreadLink
                  className="portal-link"
                  id={d.session}
                  onOpen={open}
                >
                  元のスレッドを開く <Icon name="right" />
                </ThreadLink>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

export function Documents({
  items,
  open,
  mark,
}: {
  items: WorkspaceDocument[];
  mark: (session: string, id: number) => void;
  open: (id: string) => void;
}) {
  const list = useListLocation("documents");
  const kind = Object.hasOwn(documentKinds, list.filter) ? list.filter : "all";
  const limit = list.page * 30;
  const text = list.query.trim().toLocaleLowerCase();
  const visible = items.filter(
    (d) =>
      (kind === "all" || kind === documentKind(d)) &&
      [d.title, d.text, d.name, d.model, d.file].some((v) =>
        v?.toLocaleLowerCase().includes(text),
      ),
  );
  return (
    <section className="workspace-list" aria-label="納品物一覧">
      <ListToolbar
        label="成果物の種類"
        options={Object.entries(documentKinds).map(([value, label]) => ({
          value,
          label,
        }))}
        value={kind}
        onSelect={(filter) =>
          list.change({ filter, query: list.query, page: 1 })
        }
        search="成果物を検索"
        query={list.query}
        onSearch={(query) => list.change({ filter: kind, query, page: 1 })}
      />
      <DeliveryList items={visible.slice(0, limit)} open={open} mark={mark} />
      {!visible.length && (
        <p className="portal-empty">
          {items.length
            ? "一致する成果物はありません"
            : "納品された成果物はまだありません"}
        </p>
      )}
      {visible.length > limit && (
        <button
          className="portal-more"
          onClick={() =>
            list.change({
              filter: kind,
              query: list.query,
              page: list.page + 1,
            })
          }
        >
          さらに表示
        </button>
      )}
    </section>
  );
}
