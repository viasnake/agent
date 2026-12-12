import { readDeliveries, readPosts, type PortfolioPost } from "./timeline.js";
import {
  projectReviewSources,
  browseProjectSources,
  type sourceQuery,
} from "./sources.js";
import {
  dashboardRow,
  type DashboardRow,
  type TeamInput,
  type ResultFile,
  type adoptInput,
  type projectReportInput,
} from "./state.js";
import type { z } from "zod";
import { randomUUID } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Conversation } from "../sessions/state.js";
import { AppError, byteHash } from "../security.js";
import type { Active } from "../sessions/run-state.js";
import type { AgentService } from "../app.js";

export class ProjectSessions {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "assertHealthy"
      | "exclusive"
      | "files"
      | "harness"
      | "redact"
      | "runs"
      | "sessions"
      | "team"
      | "toolConversation"
    >,
  ) {}

  // A process restart or an expired cursor forces a full resync. Keep no project content here.
  private readonly dashboardEpoch = randomUUID();

  private dashboardVersion = 0;

  private readonly dashboardChanges = new Map<string, number>();

  private dashboardFloor = 0;

  recordChange(id: string) {
    this.dashboardChanges.delete(id);
    this.dashboardChanges.set(id, ++this.dashboardVersion);
    if (this.dashboardChanges.size > 1024) {
      const [oldest, version] = this.dashboardChanges.entries().next().value!;
      this.dashboardChanges.delete(oldest);
      this.dashboardFloor = version;
    }
  }

  async owner(piId: ConversationId) {
    const c = await this.app.sessions.conversation(
      await this.app.toolConversation(piId),
    );
    if (!c.managedProject)
      throw new AppError(400, "プロジェクトを指定してください");
    return c;
  }

  async dashboard(cursor?: string) {
    this.app.assertHealthy();
    const version = this.dashboardVersion;
    const since = Number(cursor?.split("/")[1]);
    const reset =
      !cursor ||
      cursor !== this.dashboardEpoch + "/" + since ||
      !Number.isSafeInteger(since) ||
      since < this.dashboardFloor ||
      since > version;
    const changed = new Set<string>();
    if (!reset)
      for (const [id, at] of this.dashboardChanges)
        if (at > since) changed.add(id);
    const projects: DashboardRow[] = [];
    if (reset || changed.size) {
      for (const c of await this.app.sessions.records()) {
        if (c.deletedAt || !c.managedProject || (!reset && !changed.has(c.id)))
          continue;
        projects.push(dashboardRow(c, await this.app.team.read(c)));
        changed.delete(c.id);
      }
    }
    return {
      reset,
      projects,
      removed: [...changed],
      cursor: this.dashboardEpoch + "/" + version,
    };
  }

  async timeline(id: string, before?: number, limit?: number) {
    const c = await this.app.sessions.conversation(id),
      p = await this.app.team.read(c);
    return readPosts(
      this.app.harness,
      c.piId,
      p.lastPost?.id ?? 0,
      before,
      limit,
    );
  }

  async reference(id: string, entryId: number, offset: number) {
    const conversation = await this.app.sessions.conversation(id);
    if (!conversation.managedProject)
      throw new AppError(404, "プロジェクトがありません");
    return browseProjectSources(
      await this.app.sessions.pi(conversation),
      { entryId, offset },
      (text) => this.app.redact(text),
    );
  }

  async deliveries(id: string, before?: number) {
    const c = await this.app.sessions.conversation(id),
      p = await this.app.team.read(c);
    return readDeliveries(
      this.app.harness,
      c.piId,
      p.lastPost?.id ?? 0,
      before,
    );
  }

  async recentPosts() {
    const owners = (await this.app.sessions.records()).filter(
      (c) => !c.deletedAt && c.managedProject && !c.archived,
    );
    const projects = await Promise.all(
      owners.map(async (c) => ({
        c,
        last: (await this.app.team.read(c)).lastPost,
      })),
    );
    const limit = 12,
      newest: PortfolioPost[] = [];
    for (const { c, last } of projects.sort(
      (a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0),
    )) {
      if (
        !last ||
        (newest.length === limit && last.at < newest[limit - 1]!.post.at)
      )
        break;
      const page = await readPosts(
        this.app.harness,
        c.piId,
        last.id,
        undefined,
        limit,
      );
      newest.push(
        ...page.posts.map((post) => ({ session: c.id, title: c.title, post })),
      );
      newest.sort(
        (a, b) =>
          b.post.at - a.post.at ||
          a.session.localeCompare(b.session) ||
          b.post.id - a.post.id,
      );
      newest.splice(limit);
    }
    return newest;
  }

  private async withProjectDispatch<T>(
    piId: ConversationId,
    signal: AbortSignal,
    run: (
      owner: Conversation,
      active: Active,
      signal: AbortSignal,
    ) => Promise<T>,
  ) {
    const owner = await this.owner(piId),
      active = this.app.runs.get(owner.id)!;
    if (active.projectDispatch) throw new AppError(409, "担当が実行中です");
    const controller = new AbortController();
    active.projectDispatch = controller;
    try {
      return await run(
        owner,
        active,
        AbortSignal.any([signal, active.controller.signal, controller.signal]),
      );
    } finally {
      if (active.projectDispatch === controller) delete active.projectDispatch;
    }
  }

  async delegate(piId: ConversationId, input: TeamInput, signal: AbortSignal) {
    return this.withProjectDispatch(piId, signal, (owner, active, bounded) =>
      this.app.team.run(
        owner,
        input,
        bounded,
        active.limits.commandSeconds,
        active.model.specialist,
      ),
    );
  }

  async sources(piId: ConversationId, query: z.infer<typeof sourceQuery>) {
    const owner = await this.owner(piId);
    return browseProjectSources(await this.app.sessions.pi(owner), query, (s) =>
      this.app.redact(s),
    );
  }

  async report(
    piId: ConversationId,
    input: z.infer<typeof projectReportInput>,
    signal: AbortSignal,
  ) {
    return this.withProjectDispatch(
      piId,
      signal,
      async (owner, active, bounded) => {
        if (input.stage === "working")
          return this.app.team.progress(owner, input);
        const pi = await this.app.sessions.pi(owner);
        const records = await projectReviewSources(
          pi,
          input.sources ?? [],
          (s) => this.app.redact(s),
        );
        const files: ResultFile[] = [];
        for (const path of new Set(input.files ?? [])) {
          if (!path.startsWith("outputs/") || this.app.redact(path) !== path)
            throw new AppError(
              400,
              "この依頼で作成した出力ファイルを指定してください",
            );
          bounded.throwIfAborted();
          const bytes = await this.app.files.download(owner.id, path);
          files.push({ path, sha256: byteHash(bytes) });
        }
        return this.app.team.assess(
          owner,
          input,
          records,
          bounded,
          active.model.specialist,
          files,
        );
      },
    );
  }

  async adopt(
    piId: ConversationId,
    input: z.infer<typeof adoptInput>,
    signal: AbortSignal,
  ) {
    return this.app.exclusive(async () =>
      this.app.team.adopt(await this.owner(piId), input, signal),
    );
  }
}
