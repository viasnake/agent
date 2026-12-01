import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createPortal } from "react-dom";
import { Icon } from "./icons.js";

type Choice = {
  id: string;
  name: string;
  available?: boolean;
  group?: string;
  efforts: ModelThinkingLevel[];
  recentEffort?: ModelThinkingLevel;
};
export function ModelPicker({
  value,
  effort,
  models,
  recent,
  onChange,
  disabled,
  label,
  compact,
  onManage,
}: {
  value: string;
  effort?: ModelThinkingLevel;
  models: Choice[];
  recent: string[];
  onChange: (id: string, effort?: ModelThinkingLevel) => void;
  disabled?: boolean;
  label: string;
  compact?: boolean;
  onManage?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const heading = useId();
  const summary = useId();
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<{
    id: string;
    effort?: ModelThinkingLevel;
  } | null>(null);
  const open = draft !== null;
  useLayoutEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    search.current?.focus();
  }, [open]);
  const selected = models.find((m) => m.id === value);
  const draftModel = models.find((m) => m.id === draft?.id);
  const draftEffort = draft?.effort;
  const unavailableEffort =
    draftEffort && !draftModel?.efforts.includes(draftEffort);
  const choices = models.filter((m) =>
    `${m.name} ${m.group ?? "OpenAI"}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const recentChoices = recent
    .map((id) => choices.find((m) => m.id === id))
    .filter((choice) => choice !== undefined);
  const groups = new Map<string, Choice[]>();
  for (const choice of choices) {
    if (recent.includes(choice.id)) continue;
    const group = choice.group ?? "OpenAI";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(choice);
  }
  function close() {
    dialog.current?.close();
  }
  function modelGroup(name: string, items: Choice[], showConnection = false) {
    return (
      <div key={name} role="group" aria-label={name}>
        <div className="form-label small fg-2 mb-1">{name}</div>
        <div className="list-group gap-1">
          {items.map((m) => {
            const current = m.id === draft?.id;
            return (
              <button
                type="button"
                key={m.id}
                className={`list-group-item list-group-item-action d-flex align-items-center justify-content-between gap-2 border-0 rounded py-4${current ? " theme-primary fg-emphasis-primary" : ""}`}
                aria-pressed={current}
                onClick={() => {
                  if (!current)
                    setDraft({
                      id: m.id,
                      effort: m.id === value ? effort : m.recentEffort,
                    });
                }}
              >
                <span className="text-break">
                  <bdi className="fw-semibold">{m.name}</bdi>
                  {showConnection && (
                    <small className="d-block">{m.group}</small>
                  )}
                  {m.available === false && (
                    <small className="d-block">未認証</small>
                  )}
                </span>
                {current && <Icon name="check" />}
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <>
      <button
        type="button"
        className={`model-trigger ${compact ? "btn-text theme-secondary btn-sm" : "form-control"}`}
        aria-label={label}
        aria-describedby={summary}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={(e) => {
          setQuery("");
          setDraft({ id: value, effort });
          e.currentTarget.focus({ preventScroll: true });
        }}
      >
        <Icon name="agent" />
        <span id={summary} className="d-inline-flex align-items-center gap-1">
          <span className="text-truncate">
            {selected?.name ?? (value ? "モデルを選び直す" : "モデルを選択")}
          </span>
          {effort && (
            <span className="flex-shrink-0">
              <span aria-hidden="true">· </span>
              <span className="visually-hidden">推論強度 </span>
              {effort}
            </span>
          )}
        </span>
        <Icon name="chevron" />
      </button>
      {draft &&
        createPortal(
          <dialog
            ref={dialog}
            className="dialog dialog-instant dialog-scrollable model-dialog"
            aria-labelledby={heading}
            onClose={() => setDraft(null)}
            onClick={(e) => {
              if (e.target === e.currentTarget) close();
            }}
          >
            <header className="dialog-header justify-content-between">
              <h2 id={heading} className="dialog-title">
                モデルを選択
              </h2>
              <button
                type="button"
                className="btn-text theme-secondary btn-sm"
                aria-label="モデル選択を閉じる"
                onClick={close}
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="px-5 pt-4 pb-3">
              <input
                ref={search}
                className="form-control fs-md"
                type="search"
                aria-label="モデルを検索"
                placeholder="モデルを検索…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    list.current
                      ?.querySelector<HTMLButtonElement>("button")
                      ?.focus();
                  }
                }}
              />
            </div>
            <div
              ref={list}
              role="group"
              className="dialog-body d-flex flex-column gap-3 pt-0"
              aria-label="モデル一覧"
              onKeyDown={(e) => {
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key))
                  return;
                const buttons = [...e.currentTarget.querySelectorAll("button")];
                const index = buttons.indexOf(
                  document.activeElement as HTMLButtonElement,
                );
                if (index < 0) return;
                e.preventDefault();
                const next =
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? buttons.length - 1
                      : (index +
                          (e.key === "ArrowDown" ? 1 : -1) +
                          buttons.length) %
                        buttons.length;
                buttons[next]?.focus();
              }}
            >
              {recentChoices.length > 0 &&
                modelGroup("最近選択したモデル", recentChoices, true)}
              {[...groups].map(([name, items]) => modelGroup(name, items))}
              {!choices.length && (
                <p className="text-center fg-2 my-3">
                  {models.length
                    ? "一致するモデルがありません"
                    : "選択できるモデルがありません"}
                </p>
              )}
            </div>
            <footer className="dialog-footer flex-column align-items-stretch gap-3">
              {draftModel && (draftModel.efforts.length > 0 || draftEffort) && (
                <label className="form-label d-flex align-items-center justify-content-between gap-2 m-0">
                  推論強度
                  <select
                    className="form-control w-auto"
                    value={draftEffort ?? ""}
                    onChange={(event) =>
                      setDraft({
                        id: draftModel.id,
                        effort: draftModel.efforts.find(
                          (level) => level === event.target.value,
                        ),
                      })
                    }
                  >
                    <option value="">指定なし</option>
                    {unavailableEffort && (
                      <option value={draftEffort} disabled>
                        {draftEffort}（利用不可）
                      </option>
                    )}
                    {draftModel.efforts.map((level) => (
                      <option key={level} value={level}>
                        {level}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="d-flex align-items-center flex-wrap gap-2">
                {onManage && (
                  <button
                    type="button"
                    className="btn-text theme-primary btn-sm"
                    onClick={() => {
                      close();
                      onManage();
                    }}
                  >
                    <Icon name="plus" />
                    接続を管理
                  </button>
                )}
                <button
                  type="button"
                  className="btn-text theme-secondary btn-sm ms-auto"
                  onClick={close}
                >
                  キャンセル
                </button>
                <button
                  type="button"
                  className="btn-solid theme-primary btn-sm"
                  disabled={disabled || !draftModel || unavailableEffort}
                  onClick={() => {
                    close();
                    onChange(draft.id, draft.effort);
                  }}
                >
                  適用
                </button>
              </div>
            </footer>
          </dialog>,
          document.body,
        )}
    </>
  );
}
