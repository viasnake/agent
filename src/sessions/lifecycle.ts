import { appendPost } from "../projects/timeline.js";
import { ProjectDoc } from "../projects/state.js";
import { pendingQuestion, questionDetails } from "./choices.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  ProviderDoc,
  LiveDoc,
  CompactionEntry,
} from "@earendil-works/pi-durable";
import type {
  Conversation as PiConversation,
  Extension,
} from "@earendil-works/pi-durable";
import { ConversationsDoc } from "./state.js";
import type { Interruption } from "./state.js";
import { AppError, hash } from "../security.js";
import { messageText } from "./transcript.js";
import { compactionRecorder } from "./usage.js";
import type { Active } from "./run-state.js";
import type { AgentService } from "../app.js";

export class RunLifecycle {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "admission"
      | "assertHealthy"
      | "exclusive"
      | "fail"
      | "harness"
      | "models"
      | "notify"
      | "redact"
      | "registry"
      | "runner"
      | "runs"
      | "sanitize"
      | "sessions"
      | "skillManager"
    >,
  ) {}

  release(id: string, provider: string, extensions: Extension[]) {
    this.app.runs.delete(id);
    this.app.models.deleteProvider(provider);
    for (const extension of extensions) this.app.registry.uninstall(extension);
  }

  private readonly monitors = new Set<Promise<void>>();

  track(active: Active, pi: PiConversation) {
    const monitor = this.monitor(active, pi).catch(() => {
      this.app.fail();
    });
    this.monitors.add(monitor);
    void monitor.finally(() => this.monitors.delete(monitor));
  }

  async drain() {
    await Promise.all(this.monitors);
  }

  private async monitor(active: Active, pi: PiConversation): Promise<void> {
    while (this.app.runs.get(active.id) === active) {
      const version = active.version;
      await pi.waitForIdle(ctx);
      const settled = await this.app.exclusive(async () => {
        if (this.app.runs.get(active.id) !== active) return true;
        if (version !== active.version) return false;
        const current = await this.app.sessions.conversation(active.id);
        if (current.status !== "running") return true;
        await active.command?.stop();
        this.app.assertHealthy();
        const cleanup = await this.app.runner.call(active.id, "cleanup", {});
        if (!cleanup.cleanup) {
          throw new Error("Unconfirmed child cleanup");
        }
        const live = await this.app.harness.snapshot(
          LiveDoc,
          current.piId,
          ctx,
        );
        const recent =
          !active.pendingDirective && !live?.runFailure
            ? (await pi.entries({ order: "descending" }, 40, undefined, ctx))
                .items
            : [];
        const question = pendingQuestion(recent, current.piId);
        const prior =
          active.projectFollowup?.version === version
            ? active.projectFollowup.evidence
            : undefined;
        const draft = active.skillMaintenance?.draft;
        const continued = await this.app.harness.commit(async (tx) => {
          const conversation = (
            await tx.doc(ConversationsDoc)
          ).conversations.find((item) => item.id === active.id)!;
          if (conversation.status !== "running") return;
          if (!active.pendingDirective) {
            const p = await tx.doc(ProjectDoc, conversation.piId);
            if (!question && !live?.runFailure && !p.delivered) {
              // Only distinct results can extend an admitted run beyond its first reminder.
              const evidence = new Set<string>();
              for (const m of p.members) {
                if (m.report) evidence.add(hash(["report", m.role, m.report]));
                if (m.check)
                  evidence.add(
                    hash([
                      "check",
                      m.check.tree,
                      m.check.command ?? "",
                      m.check.passed,
                      m.check.output,
                    ]),
                  );
                if (m.patch)
                  evidence.add(hash(["adopt", m.check?.tree ?? m.patch.path]));
              }
              if (p.assessment?.verdict === "revise")
                evidence.add(hash(["review", p.assessment.reason]));
              for (const entry of recent) {
                if (entry.kind === "agent.project-followup") break;
                if (CompactionEntry.is(entry)) continue;
                for (const msg of entry.model ?? []) {
                  if (
                    msg.role === "toolResult" &&
                    !msg.isError &&
                    ["write", "edit", "bash", "bash_status"].includes(
                      msg.toolName,
                    )
                  )
                    evidence.add(hash([msg.toolName, messageText(msg)]));
                }
                if (entry.model?.some((m) => m.role === "user")) break;
              }
              const progressed =
                !prior || [...evidence].some((key) => !prior.has(key));
              const withinBudget =
                conversation.requests < active.limits.modelRequests &&
                Date.now() < active.deadlineAt;
              if (progressed && withinBudget) {
                await pi.admit(tx, {
                  type: "input",
                  content:
                    "Agent 自動進行：依頼の完了報告がありません。直近の担当報告・検証・差し戻しを読み、残った作業を進めてください。成果物の中身を確認し、根拠とともに project_report で納品してください。依頼の範囲で解決できない判断のみ request_user_input で質問してください。",
                  entry: { kind: "agent.project-followup" },
                  // This reminder belongs to this run only. User inputs stay queued.
                  onAbort: "withdraw",
                  requestId: randomUUID(),
                });
                return new Set([...(prior ?? []), ...evidence]);
              }
              conversation.status = "interrupted";
              conversation.interruption = withinBudget ? "stalled" : "limit";
              conversation.detail = withinBudget
                ? "自動で続行しましたが、新しい作業結果や完了報告を取得できませんでした"
                : "実行時間またはモデル呼び出しの上限に達しました";
              await appendPost(tx, conversation.piId, p, {
                kind: "interrupted",
                actor: "system",
                text: conversation.detail,
              });
              conversation.updatedAt = Date.now();
              return false;
            }
            if (question) {
              p.question = this.app.sanitize(question);
              await appendPost(tx, conversation.piId, p, {
                kind: "question",
                actor: "lead",
                text: p.question.question,
                questionId: question.entryId,
                detail: questionDetails(p.question),
              });
            } else delete p.question;
            for (const m of p.members)
              if (m.status === "running" || m.status === "queued") {
                m.status = "interrupted";
                m.activity = "担当の応答が中断";
              }
          }
          const failure = live?.runFailure;
          conversation.status = failure ? "interrupted" : "idle";
          switch (failure?.reason) {
            case undefined:
              conversation.detail = "応答が終了しました";
              break;
            case "no_model":
              conversation.interruption = "model";
              conversation.detail = "モデルを選び直してください";
              break;
            case "model_error":
              conversation.interruption = "provider";
              // A failed compaction stays in LiveDoc until the next successful summary.
              conversation.detail =
                live?.compactionFailure &&
                failure.detail?.endsWith(live.compactionFailure.error)
                  ? "履歴を要約できませんでした。モデルの設定を確認して再開してください"
                  : "応答を取得できませんでした";
              break;
            case "turn_limit":
              conversation.interruption = "limit";
              conversation.detail = "モデル呼び出しの上限に達しました";
              break;
            default:
              conversation.interruption = "unknown";
              conversation.detail = "応答が中断されました";
          }
          if (!active.pendingDirective && failure)
            await appendPost(
              tx,
              conversation.piId,
              await tx.doc(ProjectDoc, conversation.piId),
              {
                kind: "interrupted",
                actor: "system",
                text: conversation.detail,
              },
            );
          conversation.updatedAt = Date.now();
          if (!failure) conversation.activityAt = conversation.updatedAt;
        }, ctx);
        if (continued) {
          active.projectFollowup = { version, evidence: continued };
          this.app.harness.resume();
          this.app.notify(active.id);
          return false;
        }
        clearTimeout(active.timer);
        if (!live?.runFailure && draft)
          this.app.skillManager.queue(active.id, draft);
        this.release(active.id, active.model.provider, active.extensions);
        await this.app.skillManager.publish();
        this.app.notify(active.id);
        return true;
      });
      if (settled) return;
    }
  }

  async stop(
    id: string,
    detail = "応答を停止しました",
    cause: Interruption = "manual",
  ): Promise<{ id: string }> {
    const result = await this.app.exclusive(async () => {
      this.app.assertHealthy();
      const conversation = await this.app.sessions.conversation(id);
      const active = this.app.runs.get(id);
      if (
        !active &&
        (conversation.status === "idle" ||
          conversation.status === "interrupted")
      )
        return { id, pending: this.app.admission.cancel(id) };
      await this.app.harness.commit(async (tx) => {
        const value = (await tx.doc(ConversationsDoc)).conversations.find(
          (item) => item.id === id,
        )!;
        value.status = "stopping";
        value.detail = "停止を確認しています";
      }, ctx);
      if (active) clearTimeout(active.timer);
      this.app.notify(id);
      active?.controller.abort();
      for (const signer of active?.signers ?? []) await signer.close();
      const pi = await this.app.sessions.pi(conversation);
      await pi.abort(ctx, { background: true });
      await active?.command?.stop();
      this.app.assertHealthy();
      await this.app.runner.ready();
      if (!(await this.app.runner.call(id, "cleanup", {})).cleanup) {
        this.app.fail();
        throw new AppError(
          503,
          "子プロセスの停止を確認できません。サービスの再起動が必要です",
        );
      }
      await this.app.harness.commit(async (tx) => {
        const value = (await tx.doc(ConversationsDoc)).conversations.find(
          (item) => item.id === id,
        )!;
        if (active && !active.pendingDirective) {
          const project = await tx.doc(ProjectDoc, value.piId);
          if (conversation.status !== "interrupted")
            await appendPost(tx, value.piId, project, {
              kind: "interrupted",
              actor: "system",
              text: this.app.redact(detail),
            });
          for (const member of project.members)
            if (member.status === "running" || member.status === "queued") {
              member.status = "interrupted";
              member.activity = "実行を中断";
            }
        }
        value.status = "interrupted";
        value.detail = detail;
        value.interruption = cause;
        value.updatedAt = Date.now();
      }, ctx);
      if (active) this.release(id, active.model.provider, active.extensions);
      await this.app.skillManager.publish();
      this.app.notify(id);
      return { id };
    });
    if (result.pending) {
      await result.pending.catch(() => {});
      this.app.assertHealthy();
    }
    return { id };
  }

  async reserve(id: string, sessionId: string | undefined, modelId: string) {
    this.app.assertHealthy();
    const active = this.app.runs.get(id);
    if (!active) throw new Error("No active conversation");
    const harness = this.app.harness;
    const taskId = await harness.commit(async (tx) => {
      const conversation = (await tx.doc(ConversationsDoc)).conversations.find(
        (item) => item.id === active.id,
      )!;
      const provider = await tx.doc(ProviderDoc, conversation.piId);
      if (
        conversation.status !== "running" ||
        !sessionId ||
        provider.sessionId !== sessionId ||
        modelId !== active.model.model ||
        conversation.requests >= active.limits.modelRequests ||
        !conversation.deadlineAt ||
        conversation.deadlineAt <= Date.now()
      )
        throw new Error("Dispatch limit reached");
      conversation.requests++;
      // Only blocking summaries run on the conversation's model dispatch path.
      const live = await tx.doc(LiveDoc, conversation.piId);
      return live.compactions?.find((item) => item.blocking)?.taskId;
    }, ctx);
    if (taskId !== undefined)
      return compactionRecorder(harness, active.piId, taskId);
  }
}
