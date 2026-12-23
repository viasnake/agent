import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { skillsTools } from "./tools.js";
import { ConversationsDoc, type Conversation } from "../sessions/state.js";
import { AppError } from "../security.js";
import { validateSkillBody, type SkillImport, SKILL_LIMITS } from "./loader.js";
import type {
  SkillDraft,
  SkillWrite,
  SkillMaintenance,
} from "../sessions/run-state.js";
import type { AgentService } from "../app.js";

export class SkillManager {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "admission"
      | "assertHealthy"
      | "busy"
      | "exclusive"
      | "harness"
      | "healthy"
      | "notify"
      | "redact"
      | "runs"
      | "sanitize"
      | "skills"
      | "toolConversation"
    >,
  ) {}

  private readonly pending = new Map<string, SkillWrite>();

  private publishing = false;

  get busy() {
    return this.publishing;
  }

  queue(id: string, draft: SkillWrite) {
    this.pending.set(id, draft);
  }

  async forRun(
    conversation: Conversation,
    requestId: string,
    {
      starting,
      resume,
      allowWrite,
      requestedSkill,
      text,
    }: {
      starting: boolean;
      resume: boolean;
      allowWrite: boolean;
      requestedSkill?: string;
      text: string;
    },
  ) {
    const { id } = conversation;
    const skillSnapshot = starting
      ? await this.app.skills.discover()
      : undefined;
    if (skillSnapshot && resume && conversation.skills)
      skillSnapshot.retain(conversation.skills);
    const skillState = skillSnapshot?.versions();
    const skillMaintenance: SkillMaintenance | undefined =
      skillSnapshot &&
      !resume &&
      allowWrite &&
      !this.pending.has(id) &&
      this.pending.size +
        this.app.admission.preparingCount +
        [...this.app.runs.values()].filter((run) => run.skillMaintenance)
          .length <
        SKILL_LIMITS.entries &&
      (await this.app.skills.validateRoot())
        ? {
            ticket: requestId,
            catalog: new Map(
              skillSnapshot.view.skills.map((item) => [
                item.name,
                item.state === "ready" ? (item.revision ?? null) : null,
              ]),
            ),
          }
        : undefined;
    const selectedSkill =
      requestedSkill ?? (resume ? conversation.skills?.explicit : undefined);
    const skillRuntime = skillSnapshot?.catalog()
      ? skillsTools(
          this.app,
          skillSnapshot,
          requestedSkill ? this.app.redact(text) : undefined,
          "skills-" + id,
        )
      : undefined;
    if (selectedSkill) {
      if (!skillRuntime)
        throw new AppError(409, "指定された Skill は利用できません");
      await skillRuntime.activate(selectedSkill);
      skillState!.explicit = selectedSkill;
    }
    return { skillSnapshot, skillState, skillRuntime, skillMaintenance };
  }

  async list() {
    return this.app.exclusive(() => this.view());
  }

  private async view() {
    this.app.assertHealthy();
    return this.app.sanitize({
      ...(await this.app.skills.discover()).view,
      writable: await this.app.skills.validateRoot(),
      busy: this.app.busy,
    });
  }

  async detail(name: string) {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      const detail = await this.app.skills.detail(name);
      if (this.app.redact(detail.content) !== detail.content)
        throw new AppError(
          409,
          "秘密情報を含む Skill は管理者がファイルを確認してください",
        );
      return detail;
    });
  }

  async change(
    change:
      | { kind: "create"; input: SkillImport }
      | { kind: "update"; name: string; content: string; revision: string }
      | { kind: "delete"; name: string; revision: string },
  ) {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      if (this.app.busy)
        throw new AppError(
          409,
          "実行中のセッションやターミナルを停止してから Skills を変更してください",
        );
      if (change.kind === "create") await this.app.skills.create(change.input);
      else if (change.kind === "update")
        await this.app.skills.update(
          change.name,
          change.content,
          change.revision,
        );
      else await this.app.skills.remove(change.name, change.revision);
      return this.view();
    });
  }

  prepare(id: string, piId: ConversationId, ticket: string, draft: SkillDraft) {
    this.app.assertHealthy();
    const active = this.app.runs.get(id);
    const maintenance = active?.skillMaintenance;
    if (
      !maintenance ||
      maintenance.ticket !== ticket ||
      active.piId !== piId ||
      active.controller.signal.aborted ||
      Date.now() >= active.deadlineAt
    )
      throw new AppError(409, "今回の応答では Skill を保存できません");
    if (maintenance.draft)
      throw new AppError(409, "1 回の応答につき保存できる Skill は 1 件です");
    const revision = maintenance.catalog.get(draft.name);
    if (revision === null)
      throw new AppError(
        409,
        "この Skill を安全に読み込めないため更新できません",
      );
    validateSkillBody(draft.name, draft.content);
    if (
      this.app.redact(draft.content) !== draft.content ||
      this.app.redact(draft.summary) !== draft.summary
    )
      throw new AppError(400, "秘密情報を含む Skill は保存できません");
    maintenance.draft = { ...draft, revision };
  }

  // Hold the admission lock while publishing. Active runs can read files from this directory.
  async publish() {
    if (!this.app.healthy() || this.app.busy || !this.pending.size) return;
    this.publishing = true;
    try {
      for (const [id, { name, revision, content, summary }] of this.pending) {
        const conversation = (await this.app.harness.snapshot(
          ConversationsDoc,
          ctx,
        ))!.conversations.find((item) => item.id === id && !item.deletedAt);
        let notice: string;
        try {
          if (!conversation) continue;
          if (
            this.app.redact(content) !== content ||
            this.app.redact(summary) !== summary
          )
            throw new AppError(400, "秘密情報を含む Skill は保存できません");
          if (revision) {
            const current = await this.app.skills.detail(name);
            if (current.revision === revision && current.content === content)
              continue;
            await this.app.skills.update(name, content, revision);
          } else
            await this.app.skills.create({
              files: [
                {
                  path: "SKILL.md",
                  data: Buffer.from(content).toString("base64"),
                },
              ],
            });
          notice = `Skill「${name}」を${revision ? "更新" : "登録"}しました：${summary}`;
        } catch (error) {
          notice = `Skill「${name}」を保存できませんでした。${error instanceof AppError ? this.app.redact(error.message) : "設定の Skills で現在の状態を確認してください"}`;
        } finally {
          this.pending.delete(id);
        }
        await this.app.harness.commit(async (tx) => {
          const record = (await tx.doc(ConversationsDoc)).conversations.find(
            (item) => item.id === id,
          );
          if (record && !record.deletedAt)
            record.skillNotice = this.app.redact(notice);
        }, ctx);
      }
      this.app.notify();
    } finally {
      this.publishing = false;
    }
  }
}
