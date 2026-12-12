import type { Tx, ConversationId } from "@earendil-works/pi-durable";
import {
  ProjectDoc,
  ProjectEvidenceDoc,
  type ProjectInput,
  type Project,
} from "./state.js";
import { appendPost } from "./timeline.js";
import { AppError } from "../security.js";

export function checkProjectInput(
  current: Readonly<Project>,
  input: ProjectInput,
) {
  if (
    current.revision !== input.revision ||
    current.question?.entryId !== input.questionId ||
    (input.intent === "supplement" &&
      (current.delivered || current.question || !current.revision))
  )
    throw new AppError(
      409,
      "依頼の状況が変わりました。内容を確認してから送信してください。",
    );
}

export async function recordProjectInput(
  tx: Tx,
  piId: ConversationId,
  text: string,
  {
    questionId,
    intent,
    resume,
  }: { questionId?: number; intent?: ProjectInput["intent"]; resume: boolean },
) {
  const p = await tx.doc(ProjectDoc, piId);
  if (questionId !== undefined) {
    await appendPost(tx, piId, p, {
      kind: "decision",
      actor: "user",
      text,
      questionId,
    });
    p.instruction = (p.instruction.slice(0, 62000) + "\n" + text).slice(-64000);
  } else if (!resume) {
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
    if (p.members.some((m) => m.status === "running" || m.status === "queued"))
      await appendPost(tx, piId, p, {
        kind: "interrupted",
        actor: "system",
        text: "新しい指示を受け取り、進行中の作業を止めました。",
      });
    p.revision++;
    const directive = text.slice(0, 64000);
    await appendPost(tx, piId, p, {
      kind: "directive",
      ...(intent && { intent }),
      actor: "user",
      text: directive,
    });
    if (!p.brief || intent === "new") p.brief = directive;
    p.instruction = supplement
      ? (p.instruction + "\n" + directive).slice(-64000)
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
  } else
    await appendPost(tx, piId, p, {
      kind: "resume",
      actor: "system",
      text: "依頼の作業を再開しました。",
    });
  delete p.question;
  p.updatedAt = Date.now();
}
