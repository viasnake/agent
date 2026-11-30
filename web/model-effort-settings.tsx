import { useEffect, useRef, useState } from "react";
import type { SettingsInput, ModelEffort } from "../src/settings.js";
import { autoModelChoiceId, effortLabels, modelChoices } from "./api.js";
import { ModelPicker } from "./model-picker.js";
import { SettingsDisclosure } from "./settings-layout.js";
import { useModelOptions } from "./use-model-options.js";

export function ModelEffortSettings({
  models,
  revision,
  onChange,
}: {
  models: SettingsInput["models"];
  revision: number;
  onChange: (connectionId: string, model: string, level?: ModelEffort) => void;
}) {
  const target = new URLSearchParams(location.search).get("effort");
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (target !== null)
      body.current?.closest("details")?.querySelector("summary")?.focus();
  }, [target]);
  const [open, setOpen] = useState(target !== null);
  const [selected, setSelected] = useState(target ?? "");
  const { options, failed, retry } = useModelOptions(open, revision);
  const choices = options
    ? modelChoices(options).filter(
        (choice) =>
          choice.effortLevels?.length &&
          models.some((m) => m.id === choice.connectionId),
      )
    : [];
  const choice =
    choices.find((m) => m.id === selected) ??
    ((!selected || selected === autoModelChoiceId) && choices.length === 1
      ? choices[0]
      : undefined);
  const connection = models.find((m) => m.id === choice?.connectionId);
  const partialFailure = options?.models.some((m) => m.error);
  return (
    <SettingsDisclosure
      title="推論の強さ（effort）"
      open={open}
      onToggle={setOpen}
    >
      {open && (
        <div
          ref={body}
          className="accordion-body settings-card d-grid gap-3 p-4"
        >
          {failed || partialFailure ? (
            <div
              className="d-flex align-items-center flex-wrap gap-2"
              role="status"
            >
              モデル一覧を取得できない接続があります
              <button
                type="button"
                className="btn-text theme-secondary btn-sm"
                onClick={retry}
              >
                再試行
              </button>
            </div>
          ) : null}
          {!options && !failed && (
            <p className="small fg-2 m-0" role="status">
              モデルを読み込み中…
            </p>
          )}
          {options && !choices.length && !partialFailure && (
            <p className="small fg-2 m-0">
              推論の強さを設定できるモデルがありません
            </p>
          )}
          {choices.length > 0 && (
            <>
              <div className="settings-form-grid">
                <div>
                  <span className="form-label d-block m-0">モデル</span>
                  <div className="mt-1">
                    <ModelPicker
                      label="推論の強さを設定するモデル"
                      value={choice?.id ?? ""}
                      models={choices}
                      recent={[]}
                      showConnection
                      onChange={setSelected}
                    />
                  </div>
                </div>
                {choice && connection && (
                  <label className="form-label d-block m-0">
                    推論の強さ
                    <select
                      aria-label="推論の強さ"
                      className="form-control mt-1"
                      value={connection.efforts?.[choice.model] ?? ""}
                      onChange={(e) => {
                        const level = choice.effortLevels?.find(
                          (v) => v === e.currentTarget.value,
                        );
                        onChange(connection.id, choice.model, level);
                      }}
                    >
                      <option value="">モデルの既定値</option>
                      {choice.effortLevels?.map((level) => (
                        <option key={level} value={level}>
                          {effortLabels[level]}（{level}）
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              <p className="small fg-2 m-0">
                全スレッド共通です。Auto
                や分担先がこのモデルを使う場合にも適用されます。
              </p>
            </>
          )}
        </div>
      )}
    </SettingsDisclosure>
  );
}
