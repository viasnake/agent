import { ProjectDeliveries } from "./project-deliveries.js";
import { ProjectTimeline } from "./project-timeline.js";
import { ProjectAnswer, clearAnswerDraft } from "./project-response.js";
import { ProjectTeamStatus } from "./project-team.js";
import {
  ProjectDashboard,
  dashboardMode,
  dashboardTitles,
  ProjectStatus,
} from "./projects.js";
import { ParallelWork } from "./parallel-work.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs.js";
import { useReadingPosition } from "./reading-position.js";
import { NotificationProvider, useNotify } from "./notifications.js";
import { ModelPicker } from "./model-picker.js";
import { SessionActions, SessionList } from "./sessions.js";
import { SessionUsage, UsageStatistics } from "./usage.js";
import { GitReview } from "./git-review.js";
import { MessageActions, MessageActionDialog } from "./message-actions.js";
import { SelectionToolbar, SessionBranches } from "./message-controls.js";
import type { MessageAction } from "./message-actions.js";
import type { ProjectInput } from "../src/projects.js";
import { interruptionText } from "./project-response.js";
import {
  readDraft,
  saveDraft,
  readDraftAction,
  saveDraftAction,
} from "./drafts.js";
import { ConversationSearch } from "./search.js";
import type { MemoryDraft, MemorySource } from "./memory.js";
import type { ReactNode } from "react";
import { followLink } from "./project-link.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { Settings, confirmSettingsExit } from "./settings.js";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  useAuiState,
} from "@assistant-ui/react";
import type { AppendMessage } from "@assistant-ui/react";
import {
  api,
  autoModelChoiceId,
  modelChoiceId,
  modelChoices,
  ApiError,
  setCsrf,
  renewBrowserSession,
  fileSize,
  forget,
  requestId,
  statuses,
  sendMessage,
} from "./api.js";
import type { Conversation, Entry, Files, View, ModelOptions } from "./api.js";
import {
  AssistantMessage,
  conversationThread,
  ConversationId,
  UserMessage,
} from "./messages.js";
import { Icon } from "./icons.js";

const projectActions = {
  supplement: "補足を送る",
  change: "依頼を変更",
  new: "新しい依頼",
} as const;
type ThreadProps = {
  projectDraft: boolean;
  timelineVisible: boolean;
  onOpenChat: () => void;
  onOpenTimeline: () => void;
  draftId: string | null;
  view: View | null;
  entries: Entry[];
  cursor: unknown;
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
function Chat({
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
              <ThreadPrimitive.Messages>
                {({ message }) =>
                  message.role === "user" ? (
                    <UserMessage />
                  ) : (
                    <AssistantMessage />
                  )
                }
              </ThreadPrimitive.Messages>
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

function conversationFromUrl(params: URLSearchParams, key: "project" | "chat") {
  const id = params.get(key);
  return id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
    ? id
    : null;
}

function workspaceSearch(): string {
  return new URLSearchParams(location.search).has("settings")
    ? (history.state?.workspaceSearch ?? "")
    : location.search;
}
const portfolioLinks = [
  { mode: "home", label: "概要", icon: "overview", search: "?projects" },
  { mode: "list", label: "一覧", icon: "list", search: "?projects=list" },
] as const;
function App() {
  const notify = useNotify();
  const [modelOptions, setModelOptions] = useState<ModelOptions>({
    catalog: [],
    models: [],
    initialModel: null,
    recentModels: [],
  });
  const [loadingModelOptions, setLoadingModelOptions] = useState(true);
  const choices = useMemo(() => modelChoices(modelOptions), [modelOptions]);
  const recentChoices = modelOptions.recentModels.map(({ modelId, model }) =>
    modelChoiceId(modelId, model),
  );
  const initialModel =
    choices.find((choice) => choice.connectionId === modelOptions.initialModel)
      ?.id ??
    choices.find((choice) => choice.id !== autoModelChoiceId)?.id ??
    "";
  const [draftAuto, setDraftAuto] = useState(false);
  const draftModel = draftAuto
    ? autoModelChoiceId
    : (recentChoices.find(
        (id) =>
          id !== autoModelChoiceId &&
          choices.some((choice) => choice.id === id),
      ) ?? initialModel);
  const draftChoice = choices.find((model) => model.id === draftModel);
  const [changingModel, setChangingModel] = useState(false);
  const modelSelectionVersion = useRef(0);
  const [settingsOpen, setSettingsOpen] = useState(
    new URLSearchParams(location.search).has("settings"),
  );
  const [dashboardSearch, setDashboardSearch] = useState<string | null>(() =>
    new URLSearchParams(workspaceSearch()).has("projects")
      ? workspaceSearch()
      : null,
  );
  const dashboard = dashboardSearch !== null;
  const [focusProject, setFocusProject] = useState<string | null>(null);
  const historyIndex = useRef<number>(history.state?.agentIndex ?? 0);
  const revertingNavigation = useRef(false);
  const dashboardOrigin = history.state?.fromDashboard ?? "?projects=list";
  const returnMode = dashboardMode(dashboardOrigin);
  const lastDashboard = useRef<string>(
    dashboardSearch ?? history.state?.lastDashboard ?? "?projects",
  );
  const lastChat = useRef<string | null>(
    conversationFromUrl(new URLSearchParams(workspaceSearch()), "chat") ??
      history.state?.lastChat ??
      null,
  );
  const dashboardLabel = {
    home: "概要",
    list: "プロジェクト一覧",
    activity: "活動履歴",
  }[returnMode];
  function writeLocation(
    search: string,
    replace: boolean,
    state: {
      sessionId?: string | null;
      fromDashboard?: string | null;
      workspaceSearch?: string;
    } = {},
  ) {
    if (!replace) historyIndex.current++;
    history[replace ? "replaceState" : "pushState"](
      {
        ...state,
        agentIndex: historyIndex.current,
        lastChat: lastChat.current,
        lastDashboard: lastDashboard.current,
      },
      "",
      location.pathname + search,
    );
  }
  function navigateDashboard(
    search: string,
    replace = false,
    focus: string | null = null,
  ) {
    cancelSourceNavigation();
    lastDashboard.current = search;
    setFocusProject(focus);
    if (search !== location.search) writeLocation(search, replace);
    setDashboardSearch(search);
    setSettingsOpen(false);
    setSearchOpen(false);
    setSidebar(false);
  }
  const [newProject, setNewProject] = useState(
    new URLSearchParams(workspaceSearch()).has("new-project"),
  );
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft | null>(null);
  const memoryTarget = useRef<{ sessionId: string; entryId?: number } | null>(
    null,
  );
  const sourceVersion = useRef(0);
  function cancelSourceNavigation() {
    sourceVersion.current++;
    memoryTarget.current = null;
  }
  const [ready, setReady] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState<string | null>(() => {
    const params = new URLSearchParams(workspaceSearch());
    return (
      conversationFromUrl(params, "project") ??
      conversationFromUrl(params, "chat")
    );
  });
  const openHomeOnArrival = useRef(!location.search);
  const selectedRef = useRef(selected);
  const selectionVersion = useRef(0);
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [view, setView] = useState<View | null>(null);
  const [messageAction, setMessageAction] = useState<MessageAction | null>(
    null,
  );
  const messageActionOrigin = useRef<HTMLElement | null>(null);
  const [activeEntry, setActiveEntry] = useState<number | null>(null);
  const attachmentDrafts = useRef(new Map<string, File[]>());
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<unknown>(null);
  const [files, setFiles] = useState<Files>({ files: [] });
  const [chosenTab, setTab] = useState<
    "default" | "timeline" | "chat" | "changes" | "files" | "usage"
  >("default");
  const tab =
    chosenTab === "default"
      ? view?.project
        ? "timeline"
        : "chat"
      : chosenTab === "timeline" && !view?.project
        ? "chat"
        : chosenTab;
  const timelineVisible = tab === "timeline";
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState("");
  const filesVersion = useRef(0);
  const listVersion = useRef(0);
  const [attachments, setAttachments] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [threadKey, setThreadKey] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const sidebarOrigin = useRef<HTMLElement | null>(null);
  const sidebarElement = useRef<HTMLElement | null>(null);
  const [connection, setConnection] = useState("接続中");
  const [error, setError] = useState("");
  const notice = useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && error.status === 401) setReady(false);
      const message =
        error instanceof Error ? error.message : "操作を完了できませんでした";
      setError(message);
      notify(message, true);
    },
    [notify],
  );
  const list = useCallback(async () => {
    const version = ++listVersion.current;
    const result = await api<{ conversations: Conversation[] }>(
      "/api/conversations",
    );
    if (listVersion.current === version) {
      setConversations(result.conversations);
      if (
        openHomeOnArrival.current &&
        !selectionVersion.current &&
        !location.search
      ) {
        if (
          !readDraft(null) &&
          result.conversations.some((c) => c.managedProject && !c.archived)
        ) {
          writeLocation("?projects", true);
          setDashboardSearch("?projects");
        } else writeLocation("?chats", true);
      }
      openHomeOnArrival.current = false;
    }
  }, []);
  const refreshFiles = useCallback(
    async (id: string) => {
      const version = selectionVersion.current;
      const request = ++filesVersion.current;
      const isCurrent = () =>
        selectedRef.current === id &&
        selectionVersion.current === version &&
        filesVersion.current === request;
      setFilesLoading(true);
      setFilesError("");
      try {
        const result = await api<Files>(`/api/conversations/${id}/files`);
        if (isCurrent()) setFiles(result);
      } catch (error) {
        if (!isCurrent()) return;
        if (error instanceof ApiError && error.status === 401) notice(error);
        else setFilesError("ファイルを読み込めませんでした");
      } finally {
        if (isCurrent()) setFilesLoading(false);
      }
    },
    [notice],
  );
  const merge = useCallback((next: View) => {
    if (selectedRef.current !== next.conversation.id) return;
    const id = next.conversation.id;
    const params = new URLSearchParams(workspaceSearch());
    const projectId = conversationFromUrl(params, "project");
    const chatId = conversationFromUrl(params, "chat");
    if (projectId === id || chatId === id) {
      if (!next.project) lastChat.current = id;
      else if (lastChat.current === id) lastChat.current = null;
      if (next.project ? chatId === id : projectId === id) {
        const search = (next.project ? "?project=" : "?chat=") + id;
        if (new URLSearchParams(location.search).has("settings")) {
          writeLocation("?settings", true, {
            ...history.state,
            workspaceSearch: search,
          });
        } else
          writeLocation(search, true, {
            ...history.state,
            fromDashboard: null,
          });
      }
    }
    setView(next);
    setEntries((previous) => [
      ...new Map(
        [...previous, ...next.transcript].map((entry) => [entry.id, entry]),
      ).values(),
    ]);
  }, []);
  function select(
    id: string | null,
    project = false,
    navigation: "visit" | "restore" | "replace" = "visit",
  ) {
    cancelSourceNavigation();
    setDashboardSearch(null);
    setNewProject(!id && project);
    setSearchOpen(false);
    setSettingsOpen(false);
    setMemoryDraft(null);
    const managed =
      project || conversations.some((c) => c.id === id && c.managedProject);
    if (!managed) lastChat.current = id;
    if (navigation !== "restore") {
      const search = id
        ? (managed ? "?project=" : "?chat=") + encodeURIComponent(id)
        : project
          ? "?new-project"
          : "?chats";
      if (location.search !== search) {
        writeLocation(search, navigation === "replace", {
          fromDashboard: managed && !settingsOpen ? dashboardSearch : null,
          sessionId: id,
        });
      }
    }
    setSidebar(false);
    // Reselecting the visible conversation must preserve its subscription and draft.
    if (selectedRef.current === id && (id !== null || newProject === project))
      return;
    attachmentDrafts.current.set(
      selectedRef.current ?? (newProject ? "new-project" : "new"),
      attachments,
    );
    selectionVersion.current++;
    setReload((value) => value + 1);
    selectedRef.current = id;
    setSelected(id);
    setView(null);
    setEntries([]);
    setCursor(null);
    setFiles({ files: [] });
    setFilesLoading(false);
    setFilesError("");
    setTab("default");
    setAttachments(
      attachmentDrafts.current.get(id ?? (project ? "new-project" : "new")) ??
        [],
    );
    setActiveEntry(null);
    setError("");
    setLoadError("");
    setThreadKey((key) => key + 1);
  }
  const restoreLocation = useEffectEvent((event: PopStateEvent) => {
    const nextIndex = event.state?.agentIndex ?? 0;
    if (revertingNavigation.current) {
      revertingNavigation.current = false;
      return;
    }
    if (
      navigationBusy ||
      (settingsOpen && !confirmSettingsExit(settingsDirty))
    ) {
      const distance = historyIndex.current - nextIndex;
      if (distance) {
        revertingNavigation.current = true;
        history.go(distance);
        return;
      }
    }
    cancelSourceNavigation();
    historyIndex.current = nextIndex;
    openHomeOnArrival.current = false;
    const settings = new URLSearchParams(location.search).has("settings");
    const search = workspaceSearch();
    const params = new URLSearchParams(search);
    if (params.has("projects")) {
      setFocusProject(dashboard || settings ? null : selectedRef.current);
      lastDashboard.current = search;
      setDashboardSearch(search);
      setSearchOpen(false);
      setSidebar(false);
    } else {
      const project = conversationFromUrl(params, "project");
      select(
        project ??
          conversationFromUrl(params, "chat") ??
          event.state?.sessionId ??
          null,
        !!project || params.has("new-project"),
        "restore",
      );
    }
    setSettingsOpen(settings);
  });
  useEffect(() => {
    window.addEventListener("popstate", restoreLocation);
    return () => window.removeEventListener("popstate", restoreLocation);
  }, []);
  const connect = useCallback(async () => {
    setError("");
    try {
      const session = await api<{ csrf: string }>("/api/session");
      setCsrf(session.csrf);
      setReady(true);
    } catch (error) {
      notice(error);
    }
  }, [notice]);
  useEffect(() => {
    void connect();
  }, [connect]);
  useEffect(() => {
    if (!ready || settingsOpen) return;
    let active = true;
    setLoadingModelOptions(true);
    const version = modelSelectionVersion.current;
    void api<ModelOptions>("/api/model-options")
      .then((options) => {
        if (!active) return;
        setModelOptions((previous) =>
          version === modelSelectionVersion.current
            ? options
            : { ...options, recentModels: previous.recentModels },
        );
        const failures = options.models.filter((model) => model.error);
        if (failures.length)
          notify(
            failures
              .map((model) => `${model.name}: ${model.error}`)
              .join(" / "),
            true,
          );
      })
      .catch((error) => {
        if (active) notice(error);
      })
      .finally(() => {
        if (active) setLoadingModelOptions(false);
      });
    return () => {
      active = false;
    };
  }, [ready, settingsOpen, notice, notify]);
  async function changeModel(choiceId: string, effort?: ModelThinkingLevel) {
    const choice = choices.find((m) => m.id === choiceId);
    if (!choice) return;
    const id = selectedRef.current;
    const selection = {
      modelId: choice.connectionId,
      model: choice.model,
      effort,
    };
    setChangingModel(true);
    try {
      type RecentModels = Pick<ModelOptions, "recentModels">;
      let recentModels: ModelOptions["recentModels"];
      if (id) {
        const result = await api<View & RecentModels>(
          `/api/conversations/${id}/model`,
          "PUT",
          selection,
        );
        merge(result);
        recentModels = result.recentModels;
      } else {
        ({ recentModels } = await api<RecentModels>(
          "/api/recent-models",
          "PUT",
          selection,
        ));
        setDraftAuto(choiceId === autoModelChoiceId);
      }
      modelSelectionVersion.current++;
      setModelOptions((previous) => ({
        ...previous,
        recentModels,
      }));
    } catch (error) {
      notice(error);
    } finally {
      setChangingModel(false);
    }
  }
  useEffect(() => {
    if (!ready) return;
    void list().catch(notice);
  }, [ready, list, notice]);
  useEffect(() => {
    if (!ready || !selected) return;
    let active = true;
    let snapshotReceived = false;
    let historyInitialized = false;
    const version = selectionVersion.current;
    const isCurrent = () => active && selectionVersion.current === version;
    const id = selected;
    setLoadError("");
    setConnection("接続中");
    let events: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    void api<View>(`/api/conversations/${id}`)
      .then((next) => {
        if (isCurrent()) {
          // The initial HTTP response can arrive after a newer live snapshot.
          if (!snapshotReceived) merge(next);
          if (!historyInitialized) setCursor(next.cursor);
          historyInitialized = true;
        }
      })
      .catch((error) => {
        if (!isCurrent()) return;
        if (error instanceof ApiError && error.status === 401) notice(error);
        else if (!snapshotReceived) setLoadError("会話を読み込めませんでした");
      });
    const reconnect = () => {
      retry = setTimeout(() => {
        void renewBrowserSession().then(
          () => {
            if (isCurrent()) subscribe();
          },
          () => {
            if (isCurrent()) reconnect();
          },
        );
      }, 1500);
    };
    const subscribe = () => {
      const stream = (events = new EventSource(
        `/api/conversations/${id}/events`,
      ));
      const current = () => isCurrent() && events === stream;
      stream.addEventListener("snapshot", (event) => {
        if (!current()) return;
        const next: View = JSON.parse((event as MessageEvent).data);
        if (!historyInitialized) setCursor(next.cursor);
        historyInitialized = true;
        snapshotReceived = true;
        setLoadError("");
        merge(next);
      });
      stream.onopen = () => {
        if (current()) setConnection("接続中");
      };
      stream.onerror = () => {
        if (!current()) return;
        setConnection("再接続中");
        // EventSource retries transport failures but not a rejected browser session.
        if (stream.readyState === EventSource.CLOSED) {
          events = undefined;
          reconnect();
        }
      };
    };
    subscribe();
    return () => {
      active = false;
      clearTimeout(retry);
      events?.close();
    };
  }, [ready, selected, reload, merge, notice]);
  const currentStatus = view?.conversation.status;
  const connectionId = view?.conversation.modelConfigId;
  const currentModelId = !selected
    ? draftModel
    : connectionId === "auto"
      ? autoModelChoiceId
      : connectionId
        ? modelChoiceId(
            connectionId,
            view?.conversation.model ??
              modelOptions.models.find((m) => m.id === connectionId)?.model,
          )
        : initialModel;
  const openModelFor = useRef<string | null>(null);
  const resumeLabel =
    view?.conversation.interruption === "model" ? "モデルを変更" : "再開";
  const modelDisabled =
    sending ||
    deleting ||
    changingModel ||
    (selected !== null && !view) ||
    currentStatus === "running" ||
    currentStatus === "stopping";
  useEffect(() => {
    if (
      !modelDisabled &&
      view &&
      openModelFor.current === view.conversation.id
    ) {
      openModelFor.current = null;
      if (view.conversation.interruption === "model")
        document
          .querySelector<HTMLButtonElement>("#message-form .model-trigger")
          ?.click();
    }
  }, [modelDisabled, view]);
  useEffect(() => {
    if (!ready || !selected) return;
    void list().catch(notice);
    void refreshFiles(selected).catch(notice);
  }, [ready, selected, currentStatus, list, refreshFiles, notice]);
  const [choiceFocus, setChoiceFocus] = useState<string | null>(null);
  useEffect(() => {
    if (sending || !choiceFocus) return;
    if (
      selectedRef.current === choiceFocus &&
      document.activeElement === document.body
    ) {
      const target = window.matchMedia("(pointer: coarse)").matches
        ? "title"
        : "message";
      document.getElementById(target)?.focus({ preventScroll: true });
    }
    setChoiceFocus(null);
  }, [choiceFocus, sending]);
  async function sendChoice(entryId: number, option: number | string) {
    const id = selectedRef.current;
    if (!id || sending) return;
    const choice =
      typeof option === "string"
        ? { entryId, answer: option }
        : { entryId, option };
    const key = `choice-${id}-${entryId}`;
    setSending(true);
    setError("");
    try {
      await api(`/api/conversations/${id}/choices`, "POST", {
        requestId: await requestId(key, choice),
        choice,
      });
      forget(key);
      setChoiceFocus(id);
      await api<View>(`/api/conversations/${id}`).then(merge).catch(notice);
      await list().catch(notice);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409)
        await api<View>(`/api/conversations/${id}`).then(merge).catch(notice);
      throw error;
    } finally {
      setSending(false);
    }
  }

  async function send(message: AppendMessage, project?: ProjectInput) {
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const attached = [...attachments];
    setSending(true);
    setError("");
    try {
      let id = selectedRef.current;
      if (!id) {
        const title = text.slice(0, 80);
        if (draftAuto && !draftChoice)
          throw new Error("Auto を利用できません。モデルを選び直してください");
        const selection = {
          ...(newProject ? { managedProject: true } : {}),
          ...(draftChoice
            ? {
                modelId: draftChoice.connectionId,
                model: draftChoice.model,
                effort: draftChoice.recentEffort,
              }
            : {}),
        };
        const created = await api<{ id: string }>(
          "/api/conversations",
          "POST",
          {
            requestId: await requestId("create", {
              title,
              ...selection,
            }),
            title,
            ...selection,
          },
        );
        id = created.id;
        setDraftAuto(false);
        saveDraft(newProject ? "new-project" : null, "");
        if (newProject) saveDraftAction("new-project");
        if (newProject) setNewProject(false);
        else lastChat.current = id;
        writeLocation((newProject ? "?project=" : "?chat=") + id, true, {
          fromDashboard: history.state?.fromDashboard,
          sessionId: id,
        });
        attachmentDrafts.current.delete(newProject ? "new-project" : "new");
        // Keep the composer mounted so a rejected/lost response can restore its draft.
        selectedRef.current = id;
        setSelected(id);
      }
      if (project) saveDraftAction(id, project);
      await sendMessage(id, text, attached, project);
      forget("create");
      saveDraft(id, "");
      saveDraftAction(id);
      setAttachments([]);
      await api<View>(`/api/conversations/${id}`).then(merge).catch(notice);
      await list().catch(notice);
    } catch (error) {
      if (
        project &&
        selectedRef.current &&
        error instanceof ApiError &&
        error.status === 409
      )
        await api<View>("/api/conversations/" + selectedRef.current)
          .then(merge)
          .catch(notice);
      if (error instanceof ApiError && error.status === 410) forget("create");
      notice(error);
      throw error;
    } finally {
      setSending(false);
    }
  }
  async function earlier() {
    if (!selected || !cursor) return;
    const version = selectionVersion.current;
    try {
      const encoded = btoa(JSON.stringify(cursor))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      const next = await api<View>(
        `/api/conversations/${selected}?cursor=${encodeURIComponent(encoded)}`,
      );
      if (
        selectedRef.current !== selected ||
        selectionVersion.current !== version
      )
        return;
      // Older pages extend the transcript without replacing the current execution state.
      setEntries((previous) => [
        ...new Map(
          [...next.transcript, ...previous].map((entry) => [entry.id, entry]),
        ).values(),
      ]);
      setCursor(next.cursor);
    } catch (error) {
      if (selectionVersion.current === version) notice(error);
    }
  }
  async function action() {
    if (!selected || !view) return;
    const id = selected;
    if (
      view.conversation.status === "interrupted" &&
      view.conversation.interruption === "model"
    ) {
      setTab(view.project ? "timeline" : "chat");
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLButtonElement>("#message-form .model-trigger")
          ?.click(),
      );
      return;
    }
    setActing(true);
    try {
      const resume = view.conversation.status === "interrupted";
      await api(
        `/api/conversations/${id}/${resume ? "resume" : "stop"}`,
        "POST",
        resume ? { requestId: await requestId(`resume-${id}`, {}) } : {},
      );
      forget(`resume-${id}`);
      merge(await api<View>(`/api/conversations/${id}`));
    } catch (error) {
      notice(error);
    } finally {
      setActing(false);
    }
  }
  async function deleteSession(session: Conversation) {
    if (sending || acting || deleting) return;
    const id = session.id;
    if (
      settingsOpen &&
      selectedRef.current === id &&
      !confirmSettingsExit(settingsDirty)
    )
      return;
    setDeleting(true);
    try {
      await api(`/api/conversations/${id}`, "DELETE", {});
      // A failed first send can leave its creation request saved for retry.
      if (selectedRef.current === id) forget("create");
      saveDraft(id, "");
      clearAnswerDraft(id);
      saveDraftAction(id);
      if (lastChat.current === id) lastChat.current = null;
      if (selectedRef.current === id) {
        select(null, !!session.managedProject, "restore");
        if (session.managedProject) navigateDashboard("?projects=list", true);
        else writeLocation("?chats", true);
      }
      attachmentDrafts.current.delete(id);
      setConversations((items) => items.filter((item) => item.id !== id));
      await list().catch(notice);
      notify(
        session.managedProject
          ? "プロジェクトを削除しました"
          : "チャットを削除しました",
      );
    } finally {
      setDeleting(false);
    }
  }
  async function renameSession(session: Conversation, title: string) {
    await updateSession(session, { title });
    notify("名前を変更しました");
  }
  async function updateSession(
    session: Conversation,
    change: { title?: string; pinned?: boolean; archived?: boolean },
  ) {
    const updated = await api<Conversation>(
      `/api/conversations/${session.id}`,
      "PATCH",
      change,
    );
    setConversations((sessions) =>
      sessions.map((item) =>
        item.id === updated.id ? { ...item, ...change } : item,
      ),
    );
    setView((view) =>
      view?.conversation.id === updated.id
        ? { ...view, conversation: { ...view.conversation, ...change } }
        : view,
    );
  }
  async function branchMessage(
    entryId: number,
    mode: MessageAction["kind"] | "edit",
    text = "",
  ) {
    if (!selected) return;
    const sourceId = selected;
    const version = selectionVersion.current;
    const body = { entryId, mode };
    const key =
      mode === "edit"
        ? `branch-${sourceId}-edit-${entryId}`
        : `branch-${sourceId}`;
    setActing(true);
    try {
      const branch = await api<{ id: string }>(
        `/api/conversations/${sourceId}/branch`,
        "POST",
        { ...body, requestId: await requestId(key, { ...body, text }) },
      );
      // Creation and execution have separate durable receipts. A lost response never
      // authorizes another inference or tool mutation with a different identity.
      if (mode !== "fork") {
        const sendKey = `branch-send-${branch.id}`;
        const content =
          mode === "edit"
            ? {
                text,
                source: { sessionId: sourceId, entryId },
              }
            : {};
        await api(
          `/api/conversations/${branch.id}/${mode === "edit" ? "messages" : "continue"}`,
          "POST",
          { ...content, requestId: await requestId(sendKey, content) },
        );
        forget(sendKey);
      }
      forget(key);
      if (selectionVersion.current === version) select(branch.id);
    } finally {
      setActing(false);
      await list().catch(notice);
    }
  }
  async function jumpTo(entryId: number) {
    if (!selected) return;
    const id = selected,
      request = sourceVersion.current;
    const isCurrent = () =>
      selectedRef.current === id && sourceVersion.current === request;
    let nextCursor = cursor;
    const loaded = [...entries];
    for (
      let page = 0;
      !loaded.some((entry) => entry.id === entryId) && nextCursor && page < 40;
      page++
    ) {
      const encoded = btoa(JSON.stringify(nextCursor))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      const next = await api<View>(
        `/api/conversations/${id}?cursor=${encodeURIComponent(encoded)}`,
      );
      if (!isCurrent()) return;
      loaded.push(...next.transcript);
      nextCursor = next.cursor;
    }
    setEntries((old) => [
      ...new Map(
        [...old, ...loaded].map((entry) => [entry.id, entry]),
      ).values(),
    ]);
    setCursor(nextCursor);
    if (!loaded.some((entry) => entry.id === entryId))
      throw new Error("履歴の読み込み上限に達しました");
    setTab("chat");
    setActiveEntry(entryId);
    requestAnimationFrame(() => {
      if (!isCurrent()) return;
      const viewport = document.getElementById("transcript");
      const target = viewport?.querySelector<HTMLElement>(
        `[data-entry-id="${entryId}"]`,
      );
      if (viewport && target) {
        const bounds = viewport.getBoundingClientRect();
        const message = target.getBoundingClientRect();
        // Only the transcript may scroll; scrollIntoView also moves clipped ancestors.
        viewport.scrollTo({
          top:
            viewport.scrollTop +
            message.top -
            bounds.top -
            Math.max(0, (viewport.clientHeight - message.height) / 2),
          behavior: "instant",
        });
      }
    });
  }
  useEffect(() => {
    const target = memoryTarget.current;
    if (settingsOpen || !target || view?.conversation.id !== target.sessionId)
      return;
    memoryTarget.current = null;
    if (target.entryId) void jumpTo(target.entryId).catch(notice);
  }, [view?.conversation.id, settingsOpen]);
  function openSettings(draft: MemoryDraft | null) {
    if (navigationBusy) return;
    if (settingsOpen && !draft) {
      setSidebar(false);
      return;
    }
    cancelSourceNavigation();
    if (!settingsOpen)
      writeLocation("?settings", false, {
        workspaceSearch: location.search,
        fromDashboard: history.state?.fromDashboard,
        sessionId: selected,
      });
    setMemoryDraft(draft);
    setSettingsOpen(true);
    setSidebar(false);
  }
  async function openSource(source: MemorySource) {
    if (navigationBusy) return;
    if (selectedRef.current === source.sessionId && !settingsOpen) {
      select(source.sessionId, !!view?.project);
      setTab("chat");
      if (source.entryId) await jumpTo(source.entryId);
    } else {
      const request = ++sourceVersion.current;
      const target = await api<View>(`/api/conversations/${source.sessionId}`);
      if (request !== sourceVersion.current) return;
      select(source.sessionId, !!target.project);
      memoryTarget.current = source;
      setTab("chat");
    }
  }
  useEffect(() => {
    const shortcuts = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "f" &&
        selected &&
        !dashboard &&
        !settingsOpen
      ) {
        event.preventDefault();
        setTab("chat");
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [selected, dashboard, settingsOpen]);
  const navigationBusy = sending || acting || deleting || changingModel;
  const sessions = conversations.map((session) =>
    session.id === view?.conversation.id ? view.conversation : session,
  );
  const running = (session: Conversation) =>
    session.status === "running" || session.status === "stopping";
  const sessionsBusy =
    sessions.some(running) || !!(view && running(view.conversation));
  const projectFamily =
    dashboard ||
    newProject ||
    !!(
      selected &&
      (view
        ? view.project
        : new URLSearchParams(workspaceSearch()).has("project"))
    );
  const detailTitle =
    view?.conversation.title ??
    (newProject
      ? "新しいプロジェクト"
      : selected
        ? "読み込み中…"
        : "新しいチャット");
  const currentMode = dashboardMode(dashboardSearch ?? lastDashboard.current);
  const pageTitle = settingsOpen
    ? "設定"
    : dashboard
      ? dashboardTitles[currentMode]
      : detailTitle;
  useEffect(() => {
    document.title = ready ? pageTitle + " · Agent" : "Agent";
  }, [ready, pageTitle]);
  function canNavigate() {
    return (
      !navigationBusy && (!settingsOpen || confirmSettingsExit(settingsDirty))
    );
  }
  function switchFamily(projects: boolean) {
    if (!canNavigate()) return;
    if (projects) navigateDashboard(lastDashboard.current);
    else select(lastChat.current);
    if (sidebar && projects !== projectFamily) setSidebar(true);
  }
  function openSidebar() {
    sidebarOrigin.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setSidebar(true);
  }
  function closeSidebar() {
    setSidebar(false);
  }
  useEffect(() => {
    if (!sidebar) {
      const origin = sidebarOrigin.current;
      if (origin) {
        sidebarOrigin.current = null;
        const target =
          origin.isConnected &&
          origin.checkVisibility() &&
          !origin.closest("[inert]")
            ? origin
            : Array.from(
                document.querySelectorAll<HTMLElement>(
                  ".workspace-stack [aria-controls=sidebar]",
                ),
              ).find(
                (item) => item.checkVisibility() && !item.closest("[inert]"),
              );
        target?.focus();
      }
      return;
    }
    const drawer = sidebarElement.current!;
    drawer
      .querySelector<HTMLElement>(".workspace-nav [aria-pressed=true]")
      ?.focus();
    const mobile = matchMedia("(max-width: 767px)");
    function resize() {
      if (!mobile.matches) {
        sidebarOrigin.current = null;
        closeSidebar();
      }
    }
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        document.querySelector("dialog[open], :popover-open")
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeSidebar();
      } else if (event.key === "Tab") {
        const targets = Array.from(
          drawer.querySelectorAll<HTMLElement>(
            "a[href], button:enabled, input:enabled, select:enabled, [tabindex='0']",
          ),
        ).filter((item) => item.tabIndex >= 0 && item.checkVisibility());
        const first = targets[0],
          last = targets.at(-1);
        if (
          event.shiftKey
            ? document.activeElement === first
            : document.activeElement === last
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }
    mobile.addEventListener("change", resize);
    window.addEventListener("keydown", onKey);
    return () => {
      mobile.removeEventListener("change", resize);
      window.removeEventListener("keydown", onKey);
    };
  }, [sidebar]);
  if (!ready)
    return (
      <div className="connection-page">
        {error ? (
          <div role="alert">
            <p>{error}</p>
            <button
              className="btn-solid theme-primary"
              onClick={() => void connect()}
            >
              再接続
            </button>
          </div>
        ) : (
          <span role="status">接続中…</span>
        )}
      </div>
    );
  const currentPortfolio = dashboardSearch ?? lastDashboard.current;
  const portfolioConditions = new URLSearchParams(currentPortfolio);
  portfolioConditions.delete("projects");
  const portfolioSuffix = portfolioConditions.size
    ? "&" + portfolioConditions.toString()
    : "";
  return (
    <div
      id="app"
      className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}
    >
      {sidebar && (
        <button
          className="sidebar-backdrop"
          tabIndex={-1}
          aria-label="ナビゲーションを閉じる"
          onClick={closeSidebar}
        />
      )}
      <aside
        id="sidebar"
        ref={sidebarElement}
        role={sidebar ? "dialog" : undefined}
        aria-modal={sidebar || undefined}
        aria-label="ナビゲーション"
        className={`sidebar d-flex flex-column min-w-0 min-h-0 p-4 bg-1 border-end border-muted ${sidebar ? "sidebar-open" : ""}`}
      >
        <nav
          className="workspace-nav d-grid gap-2 p-2 mb-5 border border-muted rounded-7 bg-2 flex-shrink-0"
          aria-label="ワークスペース"
        >
          {(
            [
              { label: "プロジェクト", icon: "folder", projects: true },
              { label: "チャット", icon: "chat", projects: false },
            ] as const
          ).map(({ label, icon, projects }) => (
            <button
              key={label}
              className={
                "btn-text theme-secondary text-sm px-1 min-w-0 " +
                (projectFamily === projects
                  ? "bg-body shadow-xs fw-semibold fg-body"
                  : "")
              }
              aria-label={label}
              title={label}
              aria-pressed={projectFamily === projects}
              disabled={navigationBusy}
              onClick={() => switchFamily(projects)}
            >
              <Icon name={icon} />
              <span className="sidebar-label-text">{label}</span>
            </button>
          ))}
        </nav>
        <div className="d-flex flex-column flex-fill min-h-0">
          {projectFamily ? (
            <nav
              className="sidebar-project-nav d-grid gap-2"
              aria-label="プロジェクト内"
            >
              {portfolioLinks.map(({ mode, label, icon, search }) => {
                const href = search + portfolioSuffix;
                const origin = dashboard ? currentMode : returnMode;
                const active =
                  !settingsOpen &&
                  (origin === "activity" ? "list" : origin) === mode;
                return (
                  <a
                    key={mode}
                    href={href}
                    className={
                      "justify-content-start text-sm border-0 px-4 gap-3 " +
                      (active
                        ? "btn-subtle theme-primary fg-emphasis-primary fw-semibold"
                        : "btn-text theme-secondary")
                    }
                    aria-label={label}
                    title={label}
                    aria-current={
                      active
                        ? dashboard && currentMode === mode
                          ? "page"
                          : "location"
                        : undefined
                    }
                    onClick={(event) =>
                      followLink(event, () => {
                        if (canNavigate()) navigateDashboard(href);
                      })
                    }
                  >
                    <Icon name={icon} />
                    <span className="sidebar-label-text">{label}</span>
                  </a>
                );
              })}
            </nav>
          ) : (
            <>
              <button
                id="new-conversation"
                className="new-conversation btn-text theme-secondary text-sm justify-content-start flex-shrink-0 border-0 px-4 gap-3"
                aria-label="新しいチャット"
                title="新しいチャット"
                disabled={navigationBusy}
                onClick={() => {
                  if (canNavigate()) select(null);
                }}
              >
                <Icon name="plus" />
                <span className="sidebar-label-text">新しいチャット</span>
              </button>
              <SessionList
                sessions={sessions}
                selected={selected}
                disabled={navigationBusy}
                onSelect={(id) => {
                  if (canNavigate()) select(id);
                }}
                onOpenSource={async (source) => {
                  if (canNavigate()) await openSource(source);
                }}
                onRename={renameSession}
                onDelete={deleteSession}
                onUpdate={(session, change) =>
                  updateSession(session, change).catch(notice)
                }
              />
            </>
          )}
        </div>
        <div className="sidebar-footer d-grid align-items-center gap-2 border-top border-muted pt-4 mt-4 flex-shrink-0">
          <UsageStatistics />
          <a
            className="sidebar-terminal btn-text theme-secondary btn-sm justify-content-start border-0 px-4 gap-3"
            href="/terminal"
            target="_blank"
            rel="noopener"
            aria-label="ターミナル"
            title="ターミナル"
          >
            <Icon name="terminal" />
            <span className="sidebar-label-text">ターミナル</span>
          </a>
          <button
            className="sidebar-settings btn-text theme-secondary btn-sm justify-content-start border-0 px-4 gap-3"
            aria-label="設定"
            title="設定"
            aria-pressed={settingsOpen}
            disabled={navigationBusy}
            onClick={() => openSettings(null)}
          >
            <Icon name="settings" />
            <span className="sidebar-label-text">設定</span>
          </button>
          <button
            className="sidebar-toggle btn-text theme-secondary btn-sm icon-button"
            aria-label={
              collapsed ? "ナビゲーションを開く" : "ナビゲーションを閉じる"
            }
            title={collapsed ? "サイドバーを展開" : "サイドバーを折りたたむ"}
            aria-expanded={!collapsed}
            aria-controls="sidebar"
            onClick={() => setCollapsed((value) => !value)}
          >
            <Icon name={collapsed ? "right" : "left"} />
          </button>
          <button
            className="sidebar-close btn-text theme-secondary btn-sm icon-button"
            aria-label="ナビゲーションを閉じる"
            title="ナビゲーションを閉じる"
            aria-controls="sidebar"
            onClick={closeSidebar}
          >
            <Icon name="left" />
          </button>
          {connection !== "接続中" && (
            <span
              id="connection"
              className="small fg-2 d-flex align-items-center gap-3"
              role="status"
              aria-label={`接続状態: ${connection}`}
              title={connection}
            >
              <span className="status-dot interrupted" aria-hidden="true" />
              <span className="sidebar-label-text">{connection}</span>
            </span>
          )}
        </div>
      </aside>
      <div className="workspace-stack" inert={sidebar}>
        {dashboard && !settingsOpen && (
          <ProjectDashboard
            search={dashboardSearch}
            focusProject={focusProject}
            onNavigate={navigateDashboard}
            onOpen={(id, changeModel) => {
              openModelFor.current = changeModel ? id : null;
              select(id, true);
              setTab("timeline");
            }}
            onNew={() => select(null, true)}
            onMenu={openSidebar}
            sidebarOpen={sidebar}
            onOpenSource={openSource}
          />
        )}
        {settingsOpen && (
          <Settings
            sidebarOpen={sidebar}
            onOpenSidebar={openSidebar}
            onDirtyChange={setSettingsDirty}
            memoryDraft={memoryDraft}
            onSelectSource={openSource}
          />
        )}
        <Tabs
          value={tab}
          onValueChange={(value) => {
            cancelSourceNavigation();
            setTab(value as typeof tab);
            if (value === "files" && selected) void refreshFiles(selected);
          }}
          asChild
        >
          <main
            className="workspace"
            aria-hidden={settingsOpen || dashboard}
            inert={settingsOpen || dashboard}
          >
            <header className="conversation-header d-flex align-items-center flex-shrink-0 border-bottom border-muted">
              <button
                className="mobile-only btn-text theme-secondary btn-sm"
                aria-label="ナビゲーションを開く"
                aria-expanded={sidebar}
                aria-controls="sidebar"
                onClick={openSidebar}
              >
                <Icon name="menu" />
              </button>
              <div className="workspace-heading min-w-0">
                {projectFamily && !dashboard && (
                  <a
                    className="workspace-breadcrumb d-inline-flex align-items-center gap-2 text-xs fg-2 text-nowrap text-decoration-none"
                    href={dashboardOrigin}
                    onClick={(event) =>
                      followLink(event, () => {
                        if (!canNavigate()) return;
                        if (history.state?.fromDashboard) history.back();
                        else navigateDashboard(dashboardOrigin);
                      })
                    }
                  >
                    <Icon name="left" />
                    {dashboardLabel}
                  </a>
                )}
                <h1
                  id="title"
                  className="text-md fw-semibold text-truncate min-w-0 m-0"
                  tabIndex={-1}
                >
                  {detailTitle}
                </h1>
              </div>
              {view?.conversation.parentId && (
                <button
                  className="btn-text theme-secondary btn-sm icon-button"
                  aria-label="分岐元を開く"
                  title="分岐元を開く"
                  onClick={() => select(view.conversation.parentId!)}
                >
                  <Icon name="fork" />
                </button>
              )}
              {view?.project ? (
                <ProjectStatus id="state" project={view.project} />
              ) : (
                view && (
                  <span
                    id="state"
                    className={
                      "badge badge-subtle " +
                      (currentStatus === "running"
                        ? "theme-primary"
                        : "theme-secondary")
                    }
                  >
                    {statuses[currentStatus!] ?? currentStatus}
                  </span>
                )
              )}
              <div
                id="actions"
                className="ms-auto d-flex align-items-center gap-3"
              >
                {!dashboard && !settingsOpen && view?.project && (
                  <SessionActions
                    key={view.conversation.id}
                    session={view.conversation}
                    disabled={navigationBusy}
                    deleteDisabled={sessionsBusy}
                    onRename={renameSession}
                    onDelete={deleteSession}
                    onUpdate={(session, change) =>
                      updateSession(session, change).catch(notice)
                    }
                  />
                )}
                {selected && (
                  <button
                    className="btn-text theme-secondary btn-sm icon-button"
                    aria-label="会話内を検索"
                    title="会話内を検索（Ctrl / ⌘ + Shift + F）"
                    onClick={() => {
                      setTab("chat");
                      setSearchOpen(true);
                    }}
                  >
                    <Icon name="search" />
                  </button>
                )}
                {(currentStatus === "running" ||
                  currentStatus === "interrupted") && (
                  <button
                    className={
                      currentStatus === "interrupted"
                        ? "btn-solid theme-primary btn-sm text-nowrap"
                        : "btn-outline theme-secondary btn-sm icon-button"
                    }
                    aria-label={
                      currentStatus === "running" ? "停止" : resumeLabel
                    }
                    title={currentStatus === "running" ? "停止" : resumeLabel}
                    disabled={acting || deleting}
                    onClick={() => void action()}
                  >
                    <Icon
                      name={currentStatus === "running" ? "stop" : "retry"}
                    />
                    {currentStatus === "interrupted" && resumeLabel}
                  </button>
                )}
              </div>
            </header>
            <TabsList
              className="session-tabs"
              aria-label={
                projectFamily ? "プロジェクトの内容" : "チャットの内容"
              }
            >
              {view?.project && (
                <TabsTrigger
                  value="timeline"
                  id="timeline-tab"
                  aria-controls="timeline-panel"
                >
                  <Icon name="timeline" />
                  進捗
                </TabsTrigger>
              )}
              <TabsTrigger
                value="chat"
                id="chat-tab"
                aria-controls="chat-panel"
              >
                <Icon name="chat" />
                会話
              </TabsTrigger>
              <TabsTrigger
                value="changes"
                id="changes-tab"
                aria-controls="changes-panel"
                disabled={!selected}
              >
                <Icon name="diff" />
                変更
              </TabsTrigger>
              <TabsTrigger
                value="files"
                id="files-tab"
                aria-controls="files-panel"
              >
                <Icon name="file" />
                ファイル
              </TabsTrigger>
              <TabsTrigger
                value="usage"
                id="usage-tab"
                aria-controls="usage-panel"
                disabled={!view}
              >
                <Icon name="usage" />
                使用量
              </TabsTrigger>
            </TabsList>
            <div className="session-panels">
              <TabsContent
                value="usage"
                forceMount
                id="usage-panel"
                aria-labelledby="usage-tab"
                aria-hidden={tab !== "usage"}
                inert={tab !== "usage"}
                className="session-panel"
                tabIndex={0}
              >
                {view && tab === "usage" && (
                  <SessionUsage
                    id={view.conversation.id}
                    usage={view.usage}
                    latestEntry={view.transcript[0]?.id}
                  />
                )}
              </TabsContent>
              <TabsContent
                value="changes"
                forceMount
                id="changes-panel"
                aria-labelledby="changes-tab"
                aria-hidden={tab !== "changes"}
                inert={tab !== "changes"}
                className="session-panel"
                tabIndex={0}
              >
                <div className="files-workspace">
                  {selected && tab === "changes" && (
                    <GitReview
                      key={selected}
                      id={selected}
                      running={
                        currentStatus === "running" ||
                        currentStatus === "stopping"
                      }
                    />
                  )}
                </div>
              </TabsContent>
              <TabsContent
                value="files"
                forceMount
                id="files-panel"
                aria-labelledby="files-tab"
                aria-hidden={tab !== "files"}
                inert={tab !== "files"}
                className="session-panel"
                tabIndex={0}
              >
                <div className="files-workspace">
                  {tab === "files" &&
                    !dashboard &&
                    !settingsOpen &&
                    selected &&
                    view?.project?.id === selected && (
                      <ProjectDeliveries
                        key={selected}
                        session={selected}
                        deliveryPost={view.project.deliveryPost}
                      />
                    )}
                  <section id="files-section" aria-label="添付・生成ファイル">
                    <div className="files-section-heading">
                      <div className="d-flex align-items-center gap-2">
                        <Icon name="down" />
                        <h2 className="h5 m-0">添付・生成ファイル</h2>
                      </div>
                      <button
                        id="refresh-files"
                        className="btn-outline theme-secondary btn-sm d-inline-flex align-items-center gap-2"
                        aria-label="添付・生成ファイルを更新"
                        title="添付・生成ファイルを更新"
                        disabled={!selected || filesLoading}
                        onClick={() => selected && void refreshFiles(selected)}
                      >
                        <Icon name="retry" />
                        更新
                      </button>
                    </div>
                    {filesLoading && <p role="status">読み込み中…</p>}
                    {filesError && <p role="alert">{filesError}</p>}
                    {!filesLoading && !filesError && !files.files.length && (
                      <p className="files-empty">ファイルはありません</p>
                    )}
                    <div
                      id="files"
                      hidden={!files.files.length && !files.truncated}
                    >
                      {files.files.map((file) => (
                        <a
                          key={file.path}
                          className="output-file"
                          href={`/api/conversations/${selected}/download?path=${encodeURIComponent(file.path)}`}
                        >
                          <Icon name="down" />
                          <span>
                            {file.path.startsWith("attachments/")
                              ? file.path.replace(
                                  /^attachments\/[0-9a-f-]{36}-/i,
                                  "",
                                )
                              : file.path.slice(8)}
                          </span>
                          <small>
                            {file.path.startsWith("attachments/")
                              ? "添付"
                              : "生成"}
                          </small>
                          <small>{fileSize(file.size)}</small>
                        </a>
                      ))}
                      {files.truncated && (
                        <span className="small fg-2">表示上限に達しました</span>
                      )}
                    </div>
                  </section>
                </div>
              </TabsContent>
              <TabsContent
                value={timelineVisible ? "timeline" : "chat"}
                forceMount
                id={timelineVisible ? "timeline-panel" : "chat-panel"}
                aria-labelledby={timelineVisible ? "timeline-tab" : "chat-tab"}
                aria-hidden={tab !== "chat" && !timelineVisible}
                inert={tab !== "chat" && !timelineVisible}
                className="session-panel"
              >
                {searchOpen && selected && (
                  <ConversationSearch
                    id={selected}
                    onClose={() => {
                      setSearchOpen(false);
                      document
                        .getElementById("message")
                        ?.focus({ preventScroll: true });
                    }}
                    onSelect={jumpTo}
                  />
                )}
                <SessionBranches.Provider
                  value={{
                    current: view?.conversation ?? null,
                    sessions: conversations,
                    onSelect: select,
                  }}
                >
                  <MessageActions.Provider
                    value={{
                      disabled:
                        sending ||
                        changingModel ||
                        acting ||
                        deleting ||
                        currentStatus === "running" ||
                        currentStatus === "stopping",
                      activeEntry,
                      onEdit: (entryId, text) =>
                        branchMessage(entryId, "edit", text),
                      onRemember: (entryId, text) => {
                        if (selected)
                          openSettings({
                            text,
                            source: { sessionId: selected, entryId },
                          });
                      },
                      onAction: (action) => {
                        messageActionOrigin.current =
                          document.activeElement as HTMLElement;
                        setMessageAction(action);
                      },
                    }}
                  >
                    <Chat
                      draftId={selected ?? (newProject ? "new-project" : null)}
                      projectDraft={newProject}
                      timelineVisible={timelineVisible}
                      onOpenChat={() => setTab("chat")}
                      onOpenTimeline={() => setTab("timeline")}
                      key={threadKey}
                      view={view}
                      entries={entries}
                      cursor={cursor}
                      sending={
                        sending ||
                        acting ||
                        deleting ||
                        changingModel ||
                        (selected !== null && !view)
                      }
                      waitingForModel={selected === null && loadingModelOptions}
                      loading={selected !== null && !view && !loadError}
                      loadError={loadError}
                      onRetry={() => {
                        setLoadError("");
                        setReload((value) => value + 1);
                      }}
                      modelPicker={
                        <ModelPicker
                          label="使用するモデル"
                          compact
                          value={currentModelId}
                          effort={
                            selected
                              ? view?.conversation.effort
                              : draftChoice?.recentEffort
                          }
                          models={choices}
                          recent={recentChoices}
                          disabled={modelDisabled}
                          onChange={changeModel}
                          onManage={() => openSettings(null)}
                        />
                      }
                      attachments={attachments}
                      setAttachments={setAttachments}
                      onSend={send}
                      onChoice={sendChoice}
                      onEarlier={earlier}
                    />
                  </MessageActions.Provider>
                </SessionBranches.Provider>
              </TabsContent>
            </div>
            {messageAction && (
              <MessageActionDialog
                action={messageAction}
                onClose={() => {
                  setMessageAction(null);
                  if (messageActionOrigin.current?.isConnected)
                    messageActionOrigin.current.focus({ preventScroll: true });
                  else
                    document
                      .getElementById("message")
                      ?.focus({ preventScroll: true });
                }}
                onSubmit={() =>
                  branchMessage(messageAction.entryId, messageAction.kind)
                }
              />
            )}
          </main>
        </Tabs>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <NotificationProvider>
    <App />
  </NotificationProvider>,
);
