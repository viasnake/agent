import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";

export const resumePrompt =
  "実行を中断しました。Shell・CLI・外部更新は完了した可能性があります。履歴と作業ファイルを確認し、通常の CLI/API で状態を調べてから続けてください。判断できない場合は利用者に確認し、同じ更新を無条件に再送しないでください。\n\n状態を確認して、前の依頼を続けてください。";

export function recordedMessages(entry: EntryRecord) {
  return (entry.model ?? []).flatMap((message, index) => {
    if (message.role === "user") {
      if (
        entry.kind === "agent.project-followup" ||
        entry.kind === "pi.compaction" ||
        entry.kind === "pi.reset"
      )
        return [];
      if (entry.kind === "agent.resume") {
        // The first block is the recovery instruction. A second block is the user's own note.
        if (!Array.isArray(message.content) || message.content.length < 2)
          return [];
        return [
          { message: { ...message, content: message.content.slice(1) }, index },
        ];
      }
      // Older resumes had no entry marker and consisted solely of this exact instruction.
      if (
        (entry.kind === "pi.user" || entry.kind === "agent.skill-input") &&
        message.content === resumePrompt
      )
        return [];
    }
    return [{ message, index }];
  });
}

export function isConversationMessage(message: Message): boolean {
  if (message.role === "user") return true;
  if (message.role !== "assistant") return false;
  // Pi ends a turn on these reasons, except when toolUse starts another round.
  return (
    message.stopReason === "stop" ||
    message.stopReason === "length" ||
    (message.stopReason === "toolUse" &&
      !message.content.some((part) => part.type === "toolCall"))
  );
}

export function messageText(message: Message): string {
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}
