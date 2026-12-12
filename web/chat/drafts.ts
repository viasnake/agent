import type { ProjectInput } from "../../src/api/contracts.js";
const prefix = "agent-draft-";
export function readDraft(id: string | null): string {
  try {
    return localStorage.getItem(prefix + (id ?? "new"))?.slice(0, 64000) ?? "";
  } catch {
    return "";
  }
}
export function saveDraft(id: string | null, text: string) {
  try {
    if (text)
      localStorage.setItem(prefix + (id ?? "new"), text.slice(0, 64000));
    else localStorage.removeItem(prefix + (id ?? "new"));
    return true;
  } catch {
    /* The in-memory composer remains usable when browser storage is unavailable. */
    return false;
  }
}

const actionPrefix = "agent-project-input-";
export function readDraftAction(id: string): ProjectInput | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(actionPrefix + id) ?? "null");
    if (
      value &&
      ["change", "supplement", "new"].includes(value.intent) &&
      Number.isSafeInteger(value.revision) &&
      value.revision >= 0 &&
      (value.questionId === undefined || Number.isSafeInteger(value.questionId))
    )
      return value;
  } catch {
    // Malformed or unavailable storage should not prevent composing.
  }
}
export function saveDraftAction(id: string, action?: ProjectInput) {
  try {
    if (action) localStorage.setItem(actionPrefix + id, JSON.stringify(action));
    else localStorage.removeItem(actionPrefix + id);
  } catch {
    // The composer keeps the action in memory for this visit.
  }
}
