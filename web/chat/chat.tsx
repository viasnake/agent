import { ProjectTimeline } from "../projects/timeline.js";
import { ProjectAnswer, interruptionText } from "../projects/response.js";
import { ProjectTeamStatus } from "../projects/team.js";
import { ParallelWork } from "../workspace/parallel-work.js";
import { useReadingPosition } from "./reading-position.js";
import { useNotify } from "../components/notifications.js";
import { SelectionToolbar, SessionBranches } from "./message-controls.js";
import type { ProjectInput } from "../../src/api/contracts.js";
import {
  readDraft,
  saveDraft,
  readDraftAction,
  saveDraftAction,
} from "./drafts.js";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  useAuiState,
} from "@assistant-ui/react";
import type { AppendMessage } from "@assistant-ui/react";
import type { Conversation, Entry, View } from "../api/client.js";
import {
  AssistantMessage,
  conversationThread,
  ConversationId,
  UserMessage,
} from "./messages.js";
import { Icon } from "../components/icons.js";

const projectActions = {
  supplement: "補足を送る",
  change: "依頼を変更",
  new: "新しい依頼",
} as const;
type ThreadProps = {
  sessions: Conversation[];
  onSelect: (id: string) => void;
  projectDraft: boolean;
  timelineVisible: boolean;
  onOpenChat: () => void;
  onOpenTimeline: () => void;
  draftId: string | null;
  view: View | null;
  entries: Entry[];
  cursor: string | null;
  modelPicker: ReactNode;
  loading: boolean;
  loadError: string;
  onRetry: () => void;
  sending: boolean;
  waitingForModel: boolean;
  attachments: File[];
  setAttachments: (files: File[]) => void;
  onSend: (message: AppendMessage, project?: ProjectInput) => Promise<void>;
  onChoice: (entryId: number, option: number | string) => Promise<void>;
  onEarlier: () => Promise<void>;
};
function SendButton({
  sending,
  waitingForModel,
  label = "送る",
}: {
  label?: string;
  sending: boolean;
  waitingForModel: boolean;
}) {
  const canSend = useAuiState((state) => state.composer.canSend);
  return (
    <button
      id="send"
      type="submit"
      className="btn-solid theme-primary btn-icon rounded-circle ms-auto flex-shrink-0 send-button"
      aria-label={sending ? "送信中…" : label}
      title={label + "（Ctrl / ⌘ + Enter）"}
      aria-busy={sending}
      disabled={!canSend || sending || waitingForModel}
    >
      <Icon name={sending ? "retry" : "send"} />
    </button>
  );
}
export function Chat({
  sessions,
  onSelect,
  projectDraft,
  timelineVisible,
  onOpenChat,
  onOpenTimeline,
  draftId,
  view,
  entries,
  cursor,
  sending,
  waitingForModel,
  attachments,
  setAttachments,
  onSend,
  onChoice,
  onEarlier,
  modelPicker,
  loading,
  loadError,
  onRetry,
}: ThreadProps) {
  const notify = useNotify();
  const viewport = useReadingPosition();
  const draftFailure = useRef(false);
  const previousScrollTop = useRef(0);
  const messages = useMemo(
    () => conversationThread(entries, view),
    [entries, view],
  );
  const project = view?.project;
  const pendingDirective = project?.question?.entryId;
  const [chosen, setChosen] = useState<ProjectInput | undefined>(() =>
    draftId && readDraft(draftId) ? readDraftAction(draftId) : undefined,
  );
  const defaultIntent = pendingDirective
    ? "change"
    : project?.status === "delivered"
      ? "new"
      : "supplement";
  function actionFor(intent: ProjectInput["intent"]): ProjectInput {
    return {
      intent,
      revision: project?.revision ?? 0,
      ...(pendingDirective && { questionId: pendingDirective }),
    };
  }
  const directive =
    chosen ??
    (project?.revision
      ? actionFor(defaultIntent)
      : project || projectDraft
        ? actionFor("new")
        : undefined);
  function rememberAction(value?: ProjectInput) {
    if (draftId) saveDraftAction(draftId, value);
    setChosen(value);
  }
  const running = view?.conversation.status === "running";
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: (message) => message,
    isRunning: running,
    isSendDisabled:
      sending || waitingForModel || view?.conversation.status === "stopping",
    onNew: async (message) => {
      try {
        await onSend(message, directive);
        rememberAction();
        if (pendingDirective)
          setDirectiveEditor({ question: pendingDirective, open: false });
      } catch {
        // A transport failure may follow durable admission. Restore only for an explicit
        // retry with the saved request ID; never classify it as an unexecuted operation.
        if (!runtime.thread.composer.getState().text)
          runtime.thread.composer.setText(
            message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n"),
          );
      }
    },
    hasEarlier: !!cursor,
    onLoadEarlier: onEarlier,
  });
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const questionHeading = useRef<HTMLHeadingElement>(null);

  const [directiveEditor, setDirectiveEditor] = useState<{
    question: number;
    open: boolean;
  }>();
  const composerOpen =
    pendingDirective === undefined ||
    (directiveEditor?.question === pendingDirective
      ? directiveEditor.open
      : Boolean(
          attachments.length ||
          runtime.thread.composer.getState().text ||
          readDraft(draftId) ||
          document.activeElement?.id === "message",
        ));

  const onDraftChange = useEffectEvent((text: string) => {
    if (text && !chosen && directive) rememberAction(directive);
  });
  useEffect(() => {
    runtime.thread.composer.setText(readDraft(draftId));
    return runtime.thread.composer.subscribe(() => {
      onDraftChange(runtime.thread.composer.getState().text);
      if (
        !saveDraft(draftId, runtime.thread.composer.getState().text) &&
        !draftFailure.current
      ) {
        draftFailure.current = true;
        notify(
          "下書きを保存できません。画面を閉じる前にコピーしてください",
          true,
        );
      }
    });
  }, [runtime, draftId, notify]);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ConversationId.Provider value={view?.conversation.id ?? null}>
        <ThreadPrimitive.Root
          className={`chat-thread ${!timelineVisible && !messages.length && !loading ? "chat-empty" : ""} ${dragging ? "drop-target" : ""}`}
          onDragOver={(event) => {
            if (!sending && event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node | null)
            )
              setDragging(false);
          }}
          onDrop={(event) => {
            setDragging(false);
            if (sending || !event.dataTransfer.files.length) return;
            event.preventDefault();
            setAttachments(
              [...attachments, ...event.dataTransfer.files].slice(0, 20),
            );
          }}
        >
          {view?.project && view.timeline && (
            <ProjectTimeline
              key={view.project.id}
              project={view.project}
              latest={view.timeline}
              question={view.question}
              active={view.conversation.status === "running"}
              visible={timelineVisible}
              historyOpen={historyOpen}
              onHistoryChange={setHistoryOpen}
              questionHeading={questionHeading}
              disabled={sending || waitingForModel}
              onChoice={onChoice}
              onOpenChat={onOpenChat}
            />
          )}
          <ThreadPrimitive.Viewport
            hidden={timelineVisible}
            ref={viewport}
            className="thread-viewport"
            id="transcript"
            aria-label="会話の履歴"
            onScroll={(event) => {
              const top = event.currentTarget.scrollTop;
              const movingUp = top < previousScrollTop.current;
              previousScrollTop.current = top;
              if (movingUp && top <= 32 && cursor && !loading)
                void runtime.thread.loadEarlier();
            }}
          >
            <div className="thread-content">
              {loading && (
                <div className="history-loading" role="status">
                  会話を読み込み中…
                </div>
              )}
              {loadError && (
                <div className="conversation-notice" role="alert">
                  <span>{loadError}</span>
                  <button
                    className="btn-outline theme-secondary btn-sm"
                    onClick={onRetry}
                  >
                    再読み込み
                  </button>
                </div>
              )}
              {!messages.length && !loading && !loadError && (
                <div className="empty-thread">
                  <span className="empty-icon">
                    <Icon name="agent" />
                  </span>
                  <h2>
                    {projectDraft ? "何を依頼しますか？" : "何を始めますか？"}
                  </h2>
                </div>
              )}
              <SessionBranches
                current={view?.conversation}
                sessions={sessions}
                onSelect={onSelect}
              >
                <ThreadPrimitive.Messages>
                  {({ message }) =>
                    message.role === "user" ? (
                      <UserMessage />
                    ) : (
                      <AssistantMessage />
                    )
                  }
                </ThreadPrimitive.Messages>
              </SessionBranches>
              {view?.project &&
                view.timeline &&
                view.question &&
                view.project.status === "decision" && (
                  <button
                    type="button"
                    className="btn-outline theme-primary btn-sm"
                    onClick={() => {
                      setHistoryOpen(false);
                      onOpenTimeline();
                      requestAnimationFrame(() =>
                        questionHeading.current?.focus(),
                      );
                    }}
                  >
                    進捗で質問に回答
                  </button>
                )}
              {view?.question && !view.project && (
                <section className="conversation-question">
                  <h2>{view.question.question}</h2>
                  <ProjectAnswer
                    key={view.question.entryId}
                    session={view.conversation.id}
                    question={view.question}
                    busy={sending || waitingForModel}
                    onAnswer={(value) =>
                      onChoice(view.question!.entryId, value)
                    }
                  />
                </section>
              )}
              {view?.command?.state === "running" && (
                <details
                  className="activity-details tool-card"
                  data-aui-quote-selectable="false"
                >
                  <summary>コマンドの途中出力</summary>
                  {view.command.output ? (
                    <pre
                      className="overflow-auto"
                      style={{ maxBlockSize: "12rem" }}
                    >
                      {view.command.output}
                    </pre>
                  ) : (
                    <p className="fg-2">出力を待っています…</p>
                  )}
                </details>
              )}
              {view?.project && <ProjectTeamStatus project={view.project} />}
              {view?.work?.map((work) => (
                <ParallelWork
                  key={work.id}
                  session={view.conversation.id}
                  work={work}
                />
              ))}
              {view?.conversation.skillNotice && (
                <div className="conversation-notice" role="status">
                  {view.conversation.skillNotice}
                </div>
              )}
              {view?.conversation.status === "interrupted" && (
                <div id="detail" className="conversation-notice">
                  <p className="mb-0" role="status">
                    {view.project || view.conversation.interruption === "model"
                      ? interruptionText(view.conversation.interruption)
                      : "作業を続けるには「再開」を選んでください。"}
                  </p>
                  {view.conversation.detail && (
                    <details className="activity-details">
                      <summary>中断の詳細</summary>
                      <pre>{view.conversation.detail}</pre>
                    </details>
                  )}
                </div>
              )}
              {view?.conversation.status === "running" && (
                <div id="live" role="status" className="live-status">
                  <span className="running-dot" />
                  応答中
                </div>
              )}
            </div>
          </ThreadPrimitive.Viewport>
          {!timelineVisible && <SelectionToolbar disabled={sending} />}
          <div className="composer-dock">
            {!timelineVisible && (
              <ThreadPrimitive.ScrollToBottom
                className="scroll-bottom btn-outline theme-secondary btn-icon rounded-circle shadow-sm"
                aria-label="最新のメッセージへ"
              >
                <Icon name="down" />
              </ThreadPrimitive.ScrollToBottom>
            )}
            {pendingDirective !== undefined && (
              <button
                type="button"
                className="btn-text theme-secondary btn-sm py-4"
                aria-controls="message-form"
                aria-expanded={composerOpen}
                onClick={() => {
                  setDirectiveEditor({
                    question: pendingDirective,
                    open: !composerOpen,
                  });
                  if (!composerOpen)
                    requestAnimationFrame(() =>
                      document.getElementById("message")?.focus(),
                    );
                }}
              >
                <Icon name={composerOpen ? "chevron" : "edit"} />
                {composerOpen ? "入力欄を閉じる" : "依頼を変更する"}
              </button>
            )}
            <ComposerPrimitive.Root
              hidden={!composerOpen}
              onFocusCapture={() => {
                if (
                  pendingDirective !== undefined &&
                  directiveEditor?.question !== pendingDirective
                )
                  setDirectiveEditor({
                    question: pendingDirective,
                    open: true,
                  });
              }}
              id="message-form"
              className="form-control flex-column rounded-9 p-0 shadow-sm"
              // During a run, send additional instructions to Pi's inbox without a client queue.
              onSubmit={
                running
                  ? (event) => {
                      event.preventDefault();
                      runtime.thread.composer.send();
                    }
                  : undefined
              }
            >
              {directive && !!project?.revision && composerOpen && (
                <div className="d-flex align-items-center gap-3 flex-wrap px-4 pt-4 text-sm">
                  <select
                    className="form-control form-control-sm w-auto"
                    aria-label="送信内容の種類"
                    disabled={sending}
                    value={directive.intent}
                    onChange={(event) =>
                      rememberAction(
                        actionFor(
                          event.currentTarget.value as ProjectInput["intent"],
                        ),
                      )
                    }
                  >
                    {Object.entries(projectActions).map(([value, label]) => (
                      <option
                        key={value}
                        value={value}
                        disabled={
                          value === "supplement" &&
                          (pendingDirective !== undefined ||
                            project?.status === "delivered")
                        }
                      >
                        {label}
                      </option>
                    ))}
                  </select>
                  {directive.revision !== project?.revision ||
                  directive.questionId !== pendingDirective ||
                  (directive.intent === "supplement" &&
                    project?.status === "delivered") ? (
                    <button
                      type="button"
                      className="btn-text theme-primary btn-sm"
                      onClick={() => rememberAction(actionFor(defaultIntent))}
                    >
                      現在の依頼に合わせる
                    </button>
                  ) : pendingDirective ? (
                    <small className="fg-2">
                      送信すると回答待ちの質問を閉じます。
                    </small>
                  ) : directive.intent === "change" ? (
                    <small className="fg-2">
                      変更後の条件で作業結果を再確認します。
                    </small>
                  ) : directive.intent === "new" &&
                    project?.status !== "delivered" ? (
                    <small className="fg-2">
                      現在の作業を終えて、別の依頼を始めます。
                    </small>
                  ) : null}
                </div>
              )}
              <label htmlFor="message" className="visually-hidden">
                メッセージ
              </label>
              <ComposerPrimitive.Input
                id="message"
                placeholder={
                  directive
                    ? !project?.revision
                      ? "依頼内容を入力…"
                      : directive.intent === "new"
                        ? "次の依頼を入力…"
                        : directive.intent === "change"
                          ? "変更後の依頼内容を入力…"
                          : "補足したい情報を入力…"
                    : "メッセージを入力…"
                }
                className="composer-input d-block w-100 px-5 pt-4 pb-3 border-0 bg-transparent fg-body"
                rows={2}
                maxRows={8}
                maxLength={64000}
                disabled={sending}
                submitMode="ctrlEnter"
                onKeyDown={(event) => {
                  if (
                    running &&
                    (event.ctrlKey || event.metaKey) &&
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                addAttachmentOnPaste={false}
                onPaste={(event) => {
                  if (!sending && event.clipboardData.files.length) {
                    event.preventDefault();
                    setAttachments(
                      [...attachments, ...event.clipboardData.files].slice(
                        0,
                        20,
                      ),
                    );
                  }
                }}
                autoFocus={draftId === null || projectDraft}
              />
              {attachments.length > 0 && (
                <div className="attachment-chips">
                  {attachments.map((file, index) => (
                    <span key={index} className="attachment-chip">
                      <AttachmentIcon file={file} />
                      <span>{file.name}</span>
                      <button
                        type="button"
                        className="btn-text theme-secondary btn-sm"
                        aria-label={`${file.name} を取り除く`}
                        disabled={sending}
                        onClick={() =>
                          setAttachments(
                            attachments.filter((_, i) => i !== index),
                          )
                        }
                      >
                        <Icon name="close" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="composer-toolbar d-flex align-items-center gap-2 p-3">
                <input
                  id="attachments"
                  type="file"
                  multiple
                  ref={input}
                  hidden
                  onChange={(event) => {
                    setAttachments([
                      ...attachments,
                      ...Array.from(event.target.files ?? []),
                    ]);
                    event.target.value = "";
                  }}
                />
                <button
                  type="button"
                  className="btn-text theme-secondary btn-icon flex-shrink-0"
                  disabled={sending}
                  aria-label="添付"
                  title="添付"
                  onClick={() => input.current?.click()}
                >
                  <Icon name="attach" />
                </button>
                {modelPicker}
                <span id="input-status" className="small fg-2">
                  {view?.pendingInputs
                    ? `反映待ち：${view.pendingInputs}`
                    : view && !view.modelConfigured
                      ? "モデル未設定"
                      : ""}
                </span>
                <SendButton
                  label={
                    directive
                      ? !project?.revision
                        ? "依頼を送る"
                        : directive.intent === "new"
                          ? "新しい依頼を送る"
                          : projectActions[directive.intent]
                      : undefined
                  }
                  sending={sending}
                  waitingForModel={waitingForModel}
                />
              </div>
            </ComposerPrimitive.Root>
            <div
              className="composer-shortcut text-end mt-3 text-xs fg-2"
              hidden={!composerOpen}
            >
              Ctrl / ⌘ + Enter
            </div>
          </div>
        </ThreadPrimitive.Root>
      </ConversationId.Provider>
    </AssistantRuntimeProvider>
  );
}

function AttachmentIcon({ file }: { file: File }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    setUrl("");
    if (
      ![
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/avif",
      ].includes(file.type) ||
      file.size > 20 * 1024 * 1024
    )
      return;
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return url ? (
    <img className="attachment-preview" src={url} alt="" />
  ) : (
    <Icon name="file" />
  );
}
