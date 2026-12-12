import { createContext, useContext, useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import {
  AuiConfig,
  AuiProvider,
  BranchPickerPrimitive,
  SelectionToolbarPrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import type { ClientOutput } from "@assistant-ui/store";
import { resource } from "@assistant-ui/tap";
import type { Conversation } from "../api/client.js";
import { MessageActions } from "./message-actions.js";
import type { MessageAction } from "./message-actions.js";
import { Icon } from "../components/icons.js";
import { useNotify } from "../components/notifications.js";

type BranchGroup = {
  parent: Conversation;
  choices: Conversation[];
  index: number;
};
const Branches = createContext<{
  groups: Map<string, BranchGroup[]>;
  onSelect: (id: string) => void;
}>({ groups: new Map(), onSelect: () => {} });

// These clients adapt only the controls. Pi owns history and branch creation;
// assistant-ui must never edit its local message repository in their place.
const ControlThread = resource(
  (client: ClientOutput<"thread">): ClientOutput<"thread"> => client,
);
const ControlMessage = resource(
  (client: ClientOutput<"message">): ClientOutput<"message"> => client,
);
const ControlComposer = resource(
  (client: ClientOutput<"composer">): ClientOutput<"composer"> => client,
);

export function MessageControlScope({
  children,
  onEdit,
}: {
  children: ReactNode;
  onEdit?: () => void;
}) {
  const aui = useAui();
  const message = useAuiState((state) => state.message);
  const thread = useAuiState((state) => state.thread);
  const { disabled, onAction } = useContext(MessageActions);
  const state = useMemo(
    () => ({
      ...thread,
      isDisabled: disabled,
      capabilities: { ...thread.capabilities, edit: !!onEdit, reload: true },
    }),
    [thread, disabled, onEdit],
  );
  function open(kind: MessageAction["kind"]) {
    const entryId = Number(message.id.split("-")[0]);
    if (disabled || !Number.isFinite(entryId)) return;
    onAction({ kind, entryId });
  }
  return (
    <AuiProvider
      extends={aui}
      config={AuiConfig({
        thread: ControlThread({ ...aui.thread(), getState: () => state }),
        message: ControlMessage({
          ...aui.message(),
          getState: () => message,
          reload: () => open("regenerate"),
        }),
        composer: ControlComposer({
          ...aui.composer(),
          beginEdit: () => {
            if (!disabled) onEdit?.();
          },
        }),
      })}
    >
      {children}
    </AuiProvider>
  );
}

export function SessionBranches({
  current,
  sessions,
  onSelect,
  children,
}: {
  current?: Conversation;
  sessions: Conversation[];
  onSelect: (id: string) => void;
  children: ReactNode;
}) {
  const messages = useAuiState((state) => state.thread.messages);
  const hasEarlier = useAuiState((state) => state.thread.hasEarlier);
  const groups = useMemo(() => {
    const result = new Map<string, BranchGroup[]>();
    if (!current) return result;

    const childrenByEntry = new Map<number, Conversation[]>();
    const siblings: Conversation[] = [];
    let parent: Conversation | undefined;
    const source = current.branchSource;
    for (const session of sessions) {
      if (session.id === current.parentId) parent = session;
      if (!session.branchSource) continue;
      const entry = session.branchSource.entryId;
      if (session.parentId === current.id) {
        const choices = childrenByEntry.get(entry) ?? [current];
        choices.push(session);
        childrenByEntry.set(entry, choices);
      } else if (
        session.parentId === current.parentId &&
        entry === source?.entryId
      ) {
        siblings.push(session);
      }
    }
    if (!parent && !childrenByEntry.size) return result;
    const entryId = (id: string) => Number(id.split("-")[0]);
    for (const message of messages) {
      const choices = childrenByEntry.get(entryId(message.id));
      if (choices)
        result.set(message.id, [{ parent: current, choices, index: 0 }]);
    }
    if (!parent || !source) return result;
    const anchor = messages.find(
      (item) => entryId(item.id) === current.forkEntry,
    );
    if (!anchor && hasEarlier) return result;
    const target =
      source.mode === "fork"
        ? anchor
        : messages.find(
            (item) =>
              entryId(item.id) > (current.forkEntry ?? 0) &&
              (source.mode === "edit"
                ? item.role === "user"
                : item.role === "assistant" &&
                  item.content.some((part) => part.type === "text") &&
                  !item.content.some((part) => part.type === "tool-call")),
          );
    const choices = [parent, ...siblings];
    const index = choices.findIndex((session) => session.id === current.id);
    if (target && index > 0)
      result.set(target.id, [
        ...(result.get(target.id) ?? []),
        { parent, choices, index },
      ]);
    return result;
  }, [current, sessions, messages, hasEarlier]);
  return (
    <Branches.Provider value={{ groups, onSelect }}>
      {children}
    </Branches.Provider>
  );
}

export function MessageBranches() {
  const aui = useAui();
  const message = useAuiState((state) => state.message);
  const { groups, onSelect } = useContext(Branches);
  const { disabled } = useContext(MessageActions);
  const choicesHere = groups.get(message.id);
  if (!choicesHere) return null;
  const thread = aui.thread().getState();
  return choicesHere.map(({ parent, choices, index }) => {
    const state = {
      ...message,
      branchNumber: index + 1,
      branchCount: choices.length,
    };
    const threadState = {
      ...thread,
      capabilities: { ...thread.capabilities, switchToBranch: true },
    };
    return (
      <AuiProvider
        key={parent.id}
        extends={aui}
        config={AuiConfig({
          thread: ControlThread({
            ...aui.thread(),
            getState: () => threadState,
          }),
          message: ControlMessage({
            ...aui.message(),
            getState: () => state,
            switchToBranch: ({ position }) => {
              const next = choices[index + (position === "previous" ? -1 : 1)];
              if (!disabled && next) onSelect(next.id);
            },
          }),
        })}
      >
        <BranchPickerPrimitive.Root
          hideWhenSingleBranch
          className="branch-picker"
          role="group"
          aria-label={`${parent.title} の分岐`}
        >
          <BranchPickerPrimitive.Previous
            className="btn-text theme-secondary btn-sm icon-button"
            aria-label="前の分岐"
            title={choices[index - 1]?.title ?? "前の分岐"}
            disabled={disabled}
          >
            <Icon name="left" />
          </BranchPickerPrimitive.Previous>
          <span aria-live="polite">
            <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
          </span>
          <BranchPickerPrimitive.Next
            className="btn-text theme-secondary btn-sm icon-button"
            aria-label="次の分岐"
            title={choices[index + 1]?.title ?? "次の分岐"}
            disabled={disabled}
          >
            <Icon name="right" />
          </BranchPickerPrimitive.Next>
        </BranchPickerPrimitive.Root>
      </AuiProvider>
    );
  });
}

export function SelectionToolbar({ disabled }: { disabled: boolean }) {
  const aui = useAui();
  const quote = useAuiState((state) => state.thread.composer.quote);
  const notify = useNotify();
  // Store quotes as ordinary editable draft text so reloads and failed sends use
  // the same browser-local draft path as typed input, without hidden metadata.
  useEffect(() => {
    if (!quote) return;
    const composer = aui.thread().composer();
    const current = composer.getState().text;
    const text = `${current}${current ? "\n\n" : ""}${quote.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")}\n\n`;
    composer.setQuote(undefined);
    if (text.length > 64000) {
      notify("入力の上限を超えています", true);
      return;
    }
    composer.setText(text);
    document.getElementById("message")?.focus({ preventScroll: true });
  }, [aui, quote, notify]);
  return (
    <SelectionToolbarPrimitive.Root
      className="selection-toolbar"
      role="toolbar"
      aria-label="選択したテキストの操作"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          window.getSelection()?.removeAllRanges();
          document.getElementById("message")?.focus({ preventScroll: true });
        }
      }}
    >
      <SelectionToolbarPrimitive.Quote
        className="btn-text theme-secondary btn-sm"
        disabled={disabled}
        title="選択範囲を引用して返信"
      >
        <Icon name="quote" />
        引用して返信
      </SelectionToolbarPrimitive.Quote>
    </SelectionToolbarPrimitive.Root>
  );
}
