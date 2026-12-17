import type { ModelOptions } from "../../../src/api/contracts.js";

export function modelChoiceId(modelId: string, model?: string) {
  return JSON.stringify([modelId, model]);
}

export const autoModelChoiceId = modelChoiceId("auto", "auto");

export function modelChoices(options: ModelOptions) {
  const manual = options.models
    .filter((connection) => connection.available)
    .flatMap((connection) =>
      connection.catalog.map((model) => ({
        id: modelChoiceId(connection.id, model),
        name: model,
        group: connection.name,
        connectionId: connection.id,
        model,
        efforts: connection.efforts[model] ?? [],
      })),
    );
  const choices = options.autoAvailable
    ? [
        {
          id: autoModelChoiceId,
          name: "Auto",
          group: "自動選択",
          connectionId: "auto",
          model: "auto",
          efforts: options.autoEfforts,
        },
        ...manual,
      ]
    : manual;
  return choices.map((choice) => {
    const effort = options.recentModels.find(
      (item) =>
        item.modelId === choice.connectionId && item.model === choice.model,
    )?.effort;
    return {
      ...choice,
      recentEffort:
        effort && choice.efforts.includes(effort) ? effort : undefined,
    };
  });
}
