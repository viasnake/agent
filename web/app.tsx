import "./style.css";
import {
  WorkspaceNav,
  navigate,
  workspaceReturnUrl,
  followLink,
  workspaceUrl,
  workspaceViews,
  threadUrl,
  workspaceView,
  type WorkspaceView,
} from "./workspace-nav.js";
import { ProjectTimeline } from "./project-timeline.js";
import { ProjectDashboard, projectStatusLabels } from "./projects.js";
import { ParallelWork } from "./parallel-work.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs.js";
import { useReadingPosition } from "./reading-position.js";
import { NotificationProvider, useNotify } from "./notifications.js";
import { ModelPicker } from "./model-picker.js";
import { SessionList } from "./sessions.js";
import { SessionUsage, UsageStatistics } from "./usage.js";
import { GitReview } from "./git-review.js";
import { MessageActions, MessageActionDialog } from "./message-actions.js";
import { SelectionToolbar, SessionBranches } from "./message-controls.js";
import type { MessageAction } from "./message-actions.js";
import { readDraft, saveDraft } from "./drafts.js";
import { ConversationSearch } from "./search.js";
import type { MemoryDraft, MemorySource } from "./memory.js";
import type { ReactNode } from "react";
import { Settings, confirmSettingsExit } from "./settings.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  useAui,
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
  upload,
} from "./api.js";
import type { Conversation, Entry, Files, View, ModelOptions } from "./api.js";
import {
  AssistantMessage,
  conversationThread,
  ConversationId,
  UserMessage,
} from "./messages.js";
import { Icon } from "./icons.js";

type ThreadProps = {
  historyVisible: boolean;
  timelineVisible: boolean;
  onHistory: () => void;
  onReports: () => void;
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
  onSend: (message: AppendMessage, subject: string) => Promise<void>;
  onChoice: (entryId: number, option: number | string) => Promise<void>;
  onEarlier: () => Promise<void>;
};
function SendButton({
  newTopic,
  sending,
  waitingForModel,
}: {
  newTopic: boolean;
  sending: boolean;
  waitingForModel: boolean;
}) {
  const aui = useAui();
  const canSend = useAuiState((state) => state.composer.canSend);
  const label = newTopic ? "投稿する" : "返信する";
  // Pi already accepts steering in its durable inbox; do not introduce a browser queue.
  return (
    <button
      id="send"
      type="button"
      className="btn-solid theme-primary btn-sm ms-auto send-button"
      title={label + "（Ctrl / ⌘ + Enter）"}
      aria-busy={sending}
      disabled={!canSend || sending || waitingForModel}
      onClick={() => aui.composer().send()}
    >
      {sending ? "送信中…" : label}
    </button>
  );
}
function Chat({
  historyVisible,
  timelineVisible,
  onHistory,
  onReports,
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
  const [subject, setSubject] = useState(() =>
    readDraft("new-subject").slice(0, 200),
  );
  const previousScrollTop = useRef(0);
  const { messages, runningTools } = useMemo(
    () => conversationThread(entries, view),
    [entries, view],
  );
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: (message) => message,
    isRunning: view?.conversation.status === "running",
    isSendDisabled:
      sending || waitingForModel || view?.conversation.status === "stopping",
    onNew: async (message) => {
      try {
        await onSend(message, subject);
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
  const projectHistory = historyVisible;
  const newTopic = draftId === null;
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  function saveSubject(value: string) {
    setSubject(value);
    if (!saveDraft("new-subject", value) && !draftFailure.current) {
      draftFailure.current = true;
      notify(
        "下書きを保存できません。画面を閉じる前にコピーしてください",
        true,
      );
    }
  }
  useEffect(() => {
    runtime.thread.composer.setText(readDraft(draftId));
    return runtime.thread.composer.subscribe(() => {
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
          className={`chat-thread ${newTopic ? "topic-compose" : ""} ${dragging ? "drop-target" : ""}`}
          onDragOver={(event) => {
            if (
              !projectHistory &&
              !sending &&
              event.dataTransfer.types.includes("Files")
            ) {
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
            if (projectHistory || sending || !event.dataTransfer.files.length)
              return;
            event.preventDefault();
            setAttachments(
              [...attachments, ...event.dataTransfer.files].slice(0, 20),
            );
          }}
        >
          {view?.project?.hasTeamPosts && view.timeline && (
            <ProjectTimeline
              key={view.project.id}
              project={view.project}
              latest={view.timeline}
              question={view.question}
              active={view.conversation.status === "running"}
              visible={timelineVisible}
              disabled={sending || waitingForModel}
              onChoice={onChoice}
              onHistory={onHistory}
            />
          )}
          <ThreadPrimitive.Viewport
            hidden={timelineVisible || newTopic}
            ref={viewport}
            className="thread-viewport"
            id="transcript"
            aria-label={
              historyVisible ? "エージェントの実行履歴" : "スレッドの履歴"
            }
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
              {!newTopic && !messages.length && !loading && !loadError && (
                <p className="project-empty">投稿はまだありません</p>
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
              {view?.question && !timelineVisible && !historyVisible && (
                <div
                  className="conversation-notice d-grid gap-2"
                  role="group"
                  aria-labelledby="pending-question"
                >
                  <span id="pending-question" className="text-break">
                    {view.question.question}
                  </span>
                  <div className="d-flex flex-wrap gap-2">
                    {view.question.options.map((option, index) => (
                      <button
                        key={index}
                        type="button"
                        className="btn-outline theme-primary btn-sm text-break"
                        disabled={sending || waitingForModel}
                        onClick={() =>
                          void onChoice(view.question!.entryId, index)
                        }
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                </div>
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
                <div id="detail" className="conversation-notice" role="status">
                  {view.conversation.detail}
                </div>
              )}
              {view?.conversation.status === "running" && (
                <div id="live" role="status" className="live-status">
                  <span className="running-dot" />
                  {runningTools.length
                    ? `${runningTools.join("・")}を実行中…`
                    : "応答中"}
                </div>
              )}
            </div>
          </ThreadPrimitive.Viewport>
          {!timelineVisible && <SelectionToolbar disabled={sending} />}
          {projectHistory && (
            <div className="project-history-footer">
              <button
                className="btn-outline theme-secondary btn-sm"
                onClick={onReports}
              >
                スレッドに戻る
              </button>
            </div>
          )}
          <div
            className={
              !newTopic ? "composer-dock project-composer" : "composer-dock"
            }
            hidden={projectHistory}
          >
            {!timelineVisible && !newTopic && (
              <ThreadPrimitive.ScrollToBottom
                className="scroll-bottom btn-outline theme-secondary btn-sm"
                aria-label="最新のメッセージへ"
              >
                <Icon name="down" />
              </ThreadPrimitive.ScrollToBottom>
            )}
            <ComposerPrimitive.Root
              id="message-form"
              className="composer"
              onSubmit={(event) => {
                event.preventDefault();
                runtime.thread.composer.send();
              }}
            >
              {newTopic && (
                <>
                  <label
                    htmlFor="topic-subject"
                    className="topic-compose-label"
                  >
                    件名 <span>（任意）</span>
                  </label>
                  <input
                    id="topic-subject"
                    className="form-control"
                    value={subject}
                    maxLength={200}
                    disabled={sending}
                    onChange={(event) => saveSubject(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        document.getElementById("message")?.focus();
                      }
                    }}
                  />
                </>
              )}
              <label
                htmlFor="message"
                className={newTopic ? "topic-compose-label" : "visually-hidden"}
              >
                {newTopic ? "依頼内容" : "返信"}
              </label>
              <ComposerPrimitive.Input
                id="message"
                placeholder={newTopic ? undefined : "返信を入力…"}
                className="composer-input"
                rows={newTopic ? 6 : 1}
                maxRows={newTopic ? 16 : 8}
                maxLength={64000}
                disabled={sending}
                submitMode="ctrlEnter"
                onKeyDown={(event) => {
                  if (
                    (event.ctrlKey || event.metaKey) &&
                    event.key === "Enter" &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    runtime.thread.composer.send();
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
                autoFocus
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
              <div className="composer-toolbar">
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
                  className="btn-text theme-secondary btn-sm"
                  disabled={sending}
                  aria-label="添付"
                  title="添付"
                  onClick={() => input.current?.click()}
                >
                  <Icon name="attach" />
                  {newTopic && "添付"}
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
                  newTopic={newTopic}
                  sending={sending}
                  waitingForModel={waitingForModel}
                />
              </div>
            </ComposerPrimitive.Root>
            <div className="composer-shortcut">Ctrl / ⌘ + Enter</div>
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

function threadFromUrl(query: URLSearchParams) {
  const id = query.get("thread") ?? query.get("project");
  return id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
    ? id
    : null;
}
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
  const [changingModel, setChangingModel] = useState(false);
  const modelSelectionVersion = useRef(0);
  const [settingsOpen, setSettingsOpen] = useState(
    new URLSearchParams(location.search).has("settings"),
  );
  const query = new URLSearchParams(location.search);
  const [dashboard, setDashboard] = useState(
    () => query.has("view") || query.has("projects") || !location.search,
  );
  const [workspacePage, setWorkspacePage] = useState<WorkspaceView>(() =>
    workspaceView(query),
  );
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem("agent-sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [searchOpen, setSearchOpen] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft | null>(null);
  const memoryTarget = useRef<{ sessionId: string; entryId?: number } | null>(
    null,
  );
  const [ready, setReady] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState<string | null>(() => {
    return threadFromUrl(query);
  });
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
  const tab = chosenTab === "default" ? "timeline" : chosenTab;
  const timelineVisible = tab === "timeline" && !!view?.project?.hasTeamPosts;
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
  const sidebarTrigger = useRef<HTMLElement | null>(null);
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
  const openedThread = useRef<string | null>(null);
  const reading =
    !dashboard &&
    !settingsOpen &&
    tab === "timeline" &&
    selected === view?.conversation.id
      ? selected
      : null;
  const received =
    view?.timeline?.posts.findLast((post) => post.actor !== "user")?.id ?? 0;
  const readThrough = view?.project?.readThrough ?? 0;
  useEffect(() => {
    if (!reading) {
      openedThread.current = null;
      return;
    }
    const acknowledge = () => {
      if (document.hidden || !received || openedThread.current === reading)
        return;
      openedThread.current = reading;
      if (received > readThrough)
        void api(`/api/conversations/${reading}/read-through`, "POST", {
          postId: received,
        }).catch(notice);
    };
    acknowledge();
    document.addEventListener("visibilitychange", acknowledge);
    return () => document.removeEventListener("visibilitychange", acknowledge);
  }, [reading, received, readThrough, notice]);
  const list = useCallback(async () => {
    const version = ++listVersion.current;
    const result = await api<{ conversations: Conversation[] }>(
      "/api/conversations",
    );
    if (listVersion.current === version) {
      setConversations(result.conversations);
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
    setView(next);
    setEntries((previous) => [
      ...new Map(
        [...previous, ...next.transcript].map((entry) => [entry.id, entry]),
      ).values(),
    ]);
  }, []);
  function openWorkspace(
    page: WorkspaceView,
    url: string | false = workspaceUrl(page),
  ) {
    if (url && settingsOpen && !confirmSettingsExit(settingsDirty)) return;
    if (url) navigate(url);
    setWorkspacePage(page);
    setDashboard(true);
    setSettingsOpen(false);
    setSidebar(false);
  }
  function select(
    id: string | null,
    updateUrl = true,
    from: WorkspaceView = workspacePage,
  ) {
    setWorkspacePage(from);
    setDashboard(false);
    setSearchOpen(false);
    setSettingsOpen(false);
    setMemoryDraft(null);
    if (updateUrl) navigate(threadUrl(id, from));
    setSidebar(false);
    // Reselecting the visible conversation must preserve its subscription and draft.
    if (id !== null && selectedRef.current === id) {
      if (dashboard) setTab("default");
      return;
    }
    attachmentDrafts.current.set(selectedRef.current ?? "new", attachments);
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
    setAttachments(attachmentDrafts.current.get(id ?? "new") ?? []);
    setActiveEntry(null);
    setError("");
    setLoadError("");
    setThreadKey((key) => key + 1);
  }
  useEffect(() => {
    const currentUrl = location.href;
    const restore = () => {
      if (settingsOpen && !confirmSettingsExit(settingsDirty)) {
        history.pushState(null, "", currentUrl);
        return;
      }
      const query = new URLSearchParams(location.search);
      if (query.has("settings")) {
        setSettingsOpen(true);
        setSidebar(false);
      } else if (
        !location.search ||
        query.has("view") ||
        query.has("projects")
      ) {
        openWorkspace(workspaceView(query), false);
      } else {
        select(threadFromUrl(query), false, workspaceView(query));
      }
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  });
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
  async function changeModel(choiceId: string) {
    const choice = choices.find((m) => m.id === choiceId);
    if (!choice) return;
    const id = selectedRef.current;
    const selection = { modelId: choice.connectionId, model: choice.model };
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
        else if (!snapshotReceived)
          setLoadError("スレッドを読み込めませんでした");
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
  useEffect(() => {
    if (!ready || !selected) return;
    void list().catch(notice);
    void refreshFiles(selected).catch(notice);
  }, [ready, selected, currentStatus, list, refreshFiles, notice]);
  function openSidebar() {
    sidebarTrigger.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setSidebar(true);
  }
  function dismissSidebar() {
    setSidebar(false);
    requestAnimationFrame(() =>
      sidebarTrigger.current?.focus({ preventScroll: true }),
    );
  }
  function toggleSidebarWidth() {
    setCollapsed(!collapsed);
    try {
      localStorage.setItem("agent-sidebar-collapsed", String(!collapsed));
    } catch {
      // Keep the in-memory preference when browser storage is unavailable.
    }
  }
  useEffect(() => {
    if (!sidebar) return;
    document.getElementById("new-conversation")?.focus({ preventScroll: true });
    const close = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !document.querySelector(":popover-open, dialog[open]")
      )
        dismissSidebar();
    };
    const desktop = matchMedia("(min-width: 768px)");
    const resize = () => {
      if (desktop.matches) setSidebar(false);
    };
    desktop.addEventListener("change", resize);
    window.addEventListener("keydown", close);
    return () => {
      desktop.removeEventListener("change", resize);
      window.removeEventListener("keydown", close);
    };
  }, [sidebar]);
  const [choiceFocus, setChoiceFocus] = useState<string | null>(null);
  useEffect(() => {
    if (sending || !choiceFocus) return;
    if (selectedRef.current === choiceFocus)
      document.getElementById("message")?.focus({ preventScroll: true });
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
      notice(error);
    } finally {
      setSending(false);
    }
  }

  async function send(message: AppendMessage, subject: string) {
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
        const title = subject.trim() || text.slice(0, 80);
        const choice = choices.find((m) => m.id === draftModel);
        if (draftAuto && !choice)
          throw new Error("Auto を利用できません。モデルを選び直してください");
        const selection = {
          ...(choice
            ? { modelId: choice.connectionId, model: choice.model }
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
        saveDraft("new-subject", "");
        saveDraft(null, "");
        history.replaceState(
          null,
          "",
          location.pathname + threadUrl(id, workspacePage),
        );
        attachmentDrafts.current.delete("new");
        // Keep the composer mounted so a rejected/lost response can restore its draft.
        selectedRef.current = id;
        setSelected(id);
      }
      const paths: string[] = [];
      for (const file of attached) paths.push(await upload(id, file));
      const content = paths.length
        ? `${text}\n\n添付：\n${paths.join("\n")}`
        : text;
      const key = `message-${id}`;
      await api(`/api/conversations/${id}/messages`, "POST", {
        requestId: await requestId(key, {
          text: content,
          ...(paths.length ? { attachments: paths } : {}),
        }),
        text: content,
        ...(paths.length ? { attachments: paths } : {}),
      });
      forget(key);
      forget("create");
      saveDraft(id, "");
      for (const file of attached) forget(`upload-${id}-${file.name}`);
      setAttachments([]);
      await api<View>(`/api/conversations/${id}`).then(merge).catch(notice);
      await list().catch(notice);
    } catch (error) {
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
      if (selectedRef.current === id) select(null);
      attachmentDrafts.current.delete(id);
      setConversations((items) => items.filter((item) => item.id !== id));
      await list().catch(notice);
      notify("スレッドを削除しました");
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
      version = selectionVersion.current;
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
      if (selectedRef.current !== id || selectionVersion.current !== version)
        return;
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
    setTab(view?.project?.hasTeamPosts ? "chat" : "timeline");
    setActiveEntry(entryId);
    requestAnimationFrame(() => {
      if (selectedRef.current !== id || selectionVersion.current !== version)
        return;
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
  function openSettings(url = "?settings", draft: MemoryDraft | null = null) {
    if (!settingsOpen) navigate(url);
    setMemoryDraft(draft);
    setSettingsOpen(true);
    setSidebar(false);
  }
  async function openSource(source: MemorySource) {
    if (selectedRef.current === source.sessionId && !settingsOpen) {
      select(source.sessionId);
      setTab(view?.project?.hasTeamPosts ? "chat" : "timeline");
      if (source.entryId) await jumpTo(source.entryId);
      return;
    }
    await api<View>(`/api/conversations/${source.sessionId}`);
    memoryTarget.current = source;
    select(source.sessionId);
    setTab("default");
  }
  useEffect(() => {
    const shortcuts = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "f" &&
        !dashboard &&
        !settingsOpen &&
        selected
      ) {
        event.preventDefault();
        setTab(view?.project?.hasTeamPosts ? "chat" : "timeline");
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [selected, dashboard, settingsOpen, view?.project?.hasTeamPosts]);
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
  return (
    <div
      id="app"
      className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}
    >
      <WorkspaceNav
        current={settingsOpen ? undefined : workspacePage}
        drawerOpen={sidebar}
        insideThread={!dashboard}
        onOpen={openWorkspace}
      />
      {sidebar && (
        <button
          className="sidebar-backdrop"
          aria-label="スレッド一覧を閉じる"
          tabIndex={-1}
          onClick={dismissSidebar}
        />
      )}
      <aside
        id="sidebar"
        className={`sidebar ${sidebar ? "sidebar-open" : ""}`}
      >
        <SessionList
          sessions={conversations.map((session) =>
            session.id === view?.conversation.id ? view.conversation : session,
          )}
          selected={dashboard ? null : selected}
          disabled={sending || deleting}
          onSelect={(id) => {
            if (!settingsOpen || confirmSettingsExit(settingsDirty))
              select(id, true, "board");
          }}
          onOpenSource={async (source) => {
            if (!settingsOpen || confirmSettingsExit(settingsDirty))
              await openSource(source);
          }}
          onRename={renameSession}
          onDelete={deleteSession}
          onUpdate={(session, change) =>
            updateSession(session, change).catch(notice)
          }
        />
        <div className="sidebar-footer">
          <UsageStatistics />
          <a
            className="sidebar-terminal btn-text theme-secondary btn-sm"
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
            className="sidebar-settings btn-text theme-secondary btn-sm"
            aria-label="設定"
            title="設定"
            aria-current={settingsOpen ? "page" : undefined}
            onClick={() => openSettings()}
          >
            <Icon name="settings" />
            <span className="sidebar-label-text">設定</span>
          </button>
          <button
            className="sidebar-toggle btn-text theme-secondary btn-sm icon-button"
            aria-label={
              collapsed ? "スレッド一覧を開く" : "スレッド一覧を閉じる"
            }
            title={collapsed ? "サイドバーを展開" : "サイドバーを折りたたむ"}
            aria-expanded={!collapsed}
            aria-controls="sidebar"
            onClick={toggleSidebarWidth}
          >
            <Icon name={collapsed ? "right" : "left"} />
          </button>
          <button
            className="sidebar-close btn-text theme-secondary btn-sm icon-button"
            aria-label="スレッド一覧を閉じる"
            title="一覧を閉じる"
            aria-controls="sidebar"
            onClick={dismissSidebar}
          >
            <Icon name="left" />
          </button>
          {connection !== "接続中" && (
            <span
              id="connection"
              className="small fg-2"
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
            key={workspacePage}
            mode={workspacePage}
            sidebarOpen={sidebar}
            onOpen={select}
            onNew={() => select(null)}
            onMenu={openSidebar}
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
            <header className="conversation-header">
              <button
                className="mobile-only btn-text theme-secondary btn-sm"
                aria-label="スレッド一覧を開く"
                aria-expanded={sidebar}
                aria-controls="sidebar"
                onClick={openSidebar}
              >
                <Icon name="menu" />
              </button>
              <div className="thread-heading">
                <a
                  className="thread-return"
                  href={workspaceReturnUrl(workspacePage)}
                  onClick={(event) =>
                    followLink(event, () =>
                      openWorkspace(workspacePage, event.currentTarget.search),
                    )
                  }
                  aria-label={workspaceViews[workspacePage].label + "に戻る"}
                >
                  <Icon name="left" />
                  {workspaceViews[workspacePage].label}
                </a>
                <h1 id="title">
                  {view?.conversation.title ?? "新しいスレッド"}
                </h1>
              </div>
              {view?.conversation.parentId && (
                <button
                  className="btn-text theme-secondary btn-sm icon-button"
                  aria-label="元のスレッドを開く"
                  title="元のスレッド"
                  onClick={() => select(view.conversation.parentId!)}
                >
                  <Icon name="fork" />
                </button>
              )}
              {view && (
                <span
                  id="state"
                  className={`badge badge-subtle ${currentStatus === "running" ? "theme-primary" : "theme-secondary"}`}
                >
                  {view.project
                    ? projectStatusLabels[view.project.status]
                    : (statuses[currentStatus!] ?? currentStatus)}
                </span>
              )}
              {view?.project?.hasTeamPosts && (
                <small className="thread-post-count">
                  {view.project.postCount} 投稿
                </small>
              )}
              <div id="actions" className="ms-auto">
                {selected && (
                  <button
                    className="btn-text theme-secondary btn-sm icon-button"
                    aria-label={
                      view?.project?.hasTeamPosts
                        ? "実行履歴を検索"
                        : "会話内を検索"
                    }
                    title={
                      (view?.project?.hasTeamPosts
                        ? "実行履歴を検索"
                        : "会話内を検索") + "（Ctrl / ⌘ + Shift + F）"
                    }
                    onClick={() => {
                      setTab(view?.project?.hasTeamPosts ? "chat" : "timeline");
                      setSearchOpen(true);
                    }}
                  >
                    <Icon name="search" />
                  </button>
                )}
                {(currentStatus === "running" ||
                  currentStatus === "interrupted") && (
                  <button
                    className="btn-outline theme-secondary btn-sm icon-button"
                    aria-label={currentStatus === "running" ? "停止" : "再開"}
                    title={currentStatus === "running" ? "停止" : "再開"}
                    disabled={acting || deleting}
                    onClick={() => void action()}
                  >
                    <Icon
                      name={currentStatus === "running" ? "stop" : "retry"}
                    />
                  </button>
                )}
              </div>
            </header>
            <TabsList className="session-tabs" aria-label="スレッドの内容">
              <TabsTrigger
                value="timeline"
                id="timeline-tab"
                aria-controls="timeline-panel"
              >
                <Icon name="chat" />
                スレッド
              </TabsTrigger>
              {view?.project?.hasTeamPosts && (
                <TabsTrigger
                  value="chat"
                  id="chat-tab"
                  aria-controls="chat-panel"
                >
                  <Icon name="terminal" />
                  実行履歴
                </TabsTrigger>
              )}
              {selected && (
                <TabsTrigger
                  value="changes"
                  id="changes-tab"
                  aria-controls="changes-panel"
                >
                  <Icon name="diff" />
                  変更
                </TabsTrigger>
              )}
              <TabsTrigger
                value="files"
                id="files-tab"
                aria-controls="files-panel"
              >
                <Icon name="file" />
                ファイル
              </TabsTrigger>
              {selected && (
                <TabsTrigger
                  value="usage"
                  id="usage-tab"
                  aria-controls="usage-panel"
                  disabled={!view}
                >
                  <Icon name="usage" />
                  使用量
                </TabsTrigger>
              )}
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
                value={tab === "timeline" ? "timeline" : "chat"}
                forceMount
                id={tab === "timeline" ? "timeline-panel" : "chat-panel"}
                aria-labelledby={
                  tab === "timeline" ? "timeline-tab" : "chat-tab"
                }
                aria-hidden={tab !== "chat" && tab !== "timeline"}
                inert={tab !== "chat" && tab !== "timeline"}
                className="session-panel"
              >
                {searchOpen && selected && (
                  <ConversationSearch
                    id={selected}
                    label={
                      view?.project?.hasTeamPosts ? "実行履歴を検索" : undefined
                    }
                    onClose={() => {
                      setSearchOpen(false);
                      document
                        .getElementById(
                          view?.project?.hasTeamPosts ? "chat-tab" : "message",
                        )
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
                          openSettings("?settings", {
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
                      draftId={selected}
                      historyVisible={tab === "chat"}
                      timelineVisible={timelineVisible}
                      onHistory={() => setTab("chat")}
                      onReports={() => {
                        setTab("timeline");
                        requestAnimationFrame(() =>
                          document.getElementById("timeline-tab")?.focus(),
                        );
                      }}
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
                        <>
                          <ModelPicker
                            label="スレッドのモデル"
                            compact
                            value={
                              view?.conversation.modelConfigId === "auto"
                                ? autoModelChoiceId
                                : view?.conversation.modelConfigId
                                  ? modelChoiceId(
                                      view.conversation.modelConfigId,
                                      view.conversation.model ??
                                        modelOptions.models.find(
                                          (m) =>
                                            m.id ===
                                            view.conversation.modelConfigId,
                                        )?.model,
                                    )
                                  : selected
                                    ? initialModel
                                    : draftModel
                            }
                            models={choices}
                            recent={recentChoices}
                            disabled={
                              sending ||
                              deleting ||
                              changingModel ||
                              (selected !== null && !view) ||
                              currentStatus === "running" ||
                              currentStatus === "stopping"
                            }
                            onChange={(id) => void changeModel(id)}
                            onEditEffort={(choiceId) => {
                              openSettings(
                                "?settings=models&effort=" +
                                  encodeURIComponent(choiceId),
                              );
                            }}
                            onManage={() => openSettings()}
                          />
                        </>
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
                    messageActionOrigin.current.focus({
                      preventScroll: true,
                    });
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
