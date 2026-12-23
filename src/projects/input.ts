import type { Tx, ConversationId } from "@earendil-works/pi-durable";
import { ProjectDoc, ProjectEvidenceDoc, type Intent } from "./state.js";
import { appendPost } from "./timeline.js";
import { AppError } from "../security.js";

// Allow two UTF-16 units per user character, up to 20 JSON-escaped paths
// of 240 units each, and a clarification. Drop older context first.
export function recentDirective(text: string) {
  return text.slice(-160_000).toWellFormed();
}

// The timeline belongs to the session. Only the request that started work
// can continue it through a decision or an explicit resume.
export async function continueWork(
  tx: Tx,
  piId: ConversationId,
  text: string,
  questionId?: number,
) {
  const p = await tx.doc(ProjectDoc, piId);
  if (questionId !== undefined) {
    await appendPost(tx, piId, p, {
      kind: "decision",
      actor: "user",
      text,
      questionId,
    });
    p.instruction = recentDirective(p.instruction + "\n" + text);
  } else
    await appendPost(tx, piId, p, {
      kind: "resume",
      actor: "system",
      text: "依頼の作業を再開しました。",
    });
  delete p.question;
  p.updatedAt = Date.now();
}

export async function detachWork(
  tx: Tx,
  piId: ConversationId,
  alreadyInterrupted: boolean,
) {
  const p = await tx.doc(ProjectDoc, piId);
  p.detached = true;
  delete p.question;
  if (!p.delivered) {
    for (const member of p.members) {
      if (member.status === "running" || member.status === "queued") {
        member.status = "interrupted";
        member.activity = "新しい入力のため中断";
      }
    }
    if (alreadyInterrupted) return;
    await appendPost(tx, piId, p, {
      kind: "interrupted",
      actor: "system",
      text: "新しい入力のため作業を中断しました。",
    });
  }
}

export async function beginWork(
  tx: Tx,
  piId: ConversationId,
  { text, revision }: { text: string; revision: number },
  intent: Intent = "new",
) {
  const p = await tx.doc(ProjectDoc, piId);

  if (
    !revision ||
    revision <= p.revision ||
    (intent !== "new" && !p.revision) ||
    (intent === "supplement" && p.delivered)
  )
    throw new AppError(409, "現在の依頼を確認してください");
  const supplement = intent === "supplement";
  if (supplement) {
    const reports = p.members.map(({ id, task, status, report }) => ({
      id,
      task,
      status:
        status === "running" || status === "queued"
          ? ("interrupted" as const)
          : status,
      ...(report && { report }),
    }));
    if (reports.length) p.previousWork = reports;
  } else delete p.previousWork;
  p.revision = revision;
  const directive = recentDirective(text);
  await appendPost(tx, piId, p, {
    kind: "directive",
    intent,
    actor: "user",
    text: directive,
  });
  if (!p.brief || intent === "new") p.brief = directive;
  p.instruction = supplement
    ? recentDirective(p.instruction + "\n" + directive)
    : directive;
  delete p.resultPost;
  delete p.completedAt;
  delete p.files;
  p.members = [];
  delete p.assessment;
  if (!supplement) p.summary = "";
  delete p.deliveryPost;
  delete p.nextStep;
  p.delivered = false;
  delete p.evidence;
  (await tx.doc(ProjectEvidenceDoc, piId)).patches = {};

  delete p.detached;
  delete p.question;
  p.updatedAt = Date.now();
}
