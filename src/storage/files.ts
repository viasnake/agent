import type { Files } from "../api/contracts.js";
import { recordedInput } from "../sessions/transcript.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  imageMime,
  validateImage,
  maxMessageImages,
  maxMessageImageBytes,
} from "./images.js";
import type { EntryId } from "@earendil-works/pi-durable";
import { ConversationsDoc } from "../sessions/state.js";
import { AppError, safeRelative } from "../security.js";
import { WorkerCleanupError } from "../execution/client.js";
import {
  gitIdentityInput,
  type GitIdentity,
} from "../execution/git-identity.js";
import type { GitReviewRequest, GitReviewResult } from "./git-review.js";
import type { AgentService } from "../app.js";

export class SessionFiles {
  constructor(
    private readonly app: Pick<
      AgentService,
      | "admission"
      | "assertHealthy"
      | "config"
      | "exclusive"
      | "fail"
      | "harness"
      | "notify"
      | "redact"
      | "runner"
      | "runs"
      | "sessions"
      | "terminalRun"
    >,
  ) {}

  private preparation?: Promise<void>;

  async gitIdentity(input?: unknown): Promise<GitIdentity> {
    this.app.assertHealthy();
    const change =
      input === undefined ? undefined : gitIdentityInput.parse(input);
    let result;
    try {
      await this.app.runner.ready();
      ({ gitIdentity: result } = await this.app.runner.call(
        randomUUID(),
        "git_identity",
        change ? { input: change } : {},
      ));
    } catch (error) {
      if (error instanceof WorkerCleanupError) this.app.fail();
      throw new AppError(
        503,
        "作業ユーザーの Git 設定を処理できません。ターミナルで設定ファイルを確認してください",
      );
    }
    if (!result) throw new Error("Missing Git identity");
    if ("conflict" in result)
      throw new AppError(409, "Git 設定が更新中か、変更されています");
    return result;
  }

  async workspace(id: string): Promise<void> {
    this.preparation ??= (async () => {
      try {
        await this.app.runner.ready();
        if (!(await this.app.runner.call(id, "cleanup", {})).cleanup)
          throw new Error("cleanup");
        await this.app.runner.call(id, "init", {});
      } catch {
        throw new AppError(
          503,
          "作業 UID・通信制限・子プロセスの回収を確認できません。安全性を確認してサービスを再起動してください",
        );
      }
    })();
    await this.preparation;
    await this.app.runner.call(id, "init", {});
    await this.app.harness.commit(async (tx) => {
      (await tx.doc(ConversationsDoc)).conversations.find(
        (item) => item.id === id,
      )!.workspaceCreated = true;
    }, ctx);
  }

  async list(id: string): Promise<Files> {
    const conversation = await this.app.sessions.conversation(id);
    if (!conversation.workspaceCreated) return { files: [], truncated: false };
    await this.app.runner.ready();
    const { files, truncated = false } = await this.app.runner.call(
      id,
      "list",
      {},
    );
    if (!files) throw new AppError(503, "ファイル一覧を取得できませんでした");
    return { files, truncated };
  }

  async gitReview(
    id: string,
    args: GitReviewRequest,
  ): Promise<GitReviewResult> {
    return this.app.exclusive(async () => {
      this.app.assertHealthy();
      const conversation = await this.app.sessions.conversation(id);
      if (
        this.app.terminalRun ||
        this.app.admission.preparing(id) ||
        this.app.runs.has(id) ||
        conversation.status === "running" ||
        conversation.status === "stopping"
      )
        throw new AppError(
          409,
          "このセッションの実行が終わり、ターミナルを閉じてから更新してください",
        );
      if (!conversation.workspaceCreated)
        return args.kind === "repositories"
          ? { kind: "repositories", repositories: [], limited: false }
          : { kind: "unavailable", reason: "repository" };
      const { gitReview } = await this.app.runner.call(
        id,
        "git_review",
        args,
        AbortSignal.timeout(7000),
      );
      if (!gitReview) throw new Error("Git review result missing");
      return gitReview;
    });
  }

  async download(id: string, path: string): Promise<Buffer> {
    await this.app.sessions.conversation(id);
    safeRelative(path);
    if (!path.startsWith("outputs/") && !path.startsWith("attachments/"))
      throw new AppError(
        400,
        "outputs/ または attachments/ 内のファイルを指定してください",
      );
    if (!(await this.app.sessions.conversation(id)).workspaceCreated)
      throw new AppError(404, "ファイルがありません");
    await this.app.runner.ready();
    const result = await this.app.runner.call(id, "download", { path });
    if (!result.data) {
      if (result.data === "") return Buffer.alloc(0);
      throw new AppError(404, "ファイルがありません");
    }
    const data = Buffer.from(result.data, "base64");
    if (data.length > this.app.config.limits.fileBytes)
      throw new AppError(413, "ファイルの上限を超えています");
    return data;
  }

  async fileImage(id: string, path: string) {
    const expectedMimeType = imageMime(path);
    if (!expectedMimeType)
      throw new AppError(415, "PNG・JPEG・WebP の静止画像を指定してください");
    const bytes = await this.download(id, path);
    const { mimeType } = await validateImage(bytes, expectedMimeType);
    return { bytes, mimeType };
  }

  async upload(
    id: string,
    requestId: string,
    name: string,
    data: Buffer,
  ): Promise<{ path: string }> {
    return this.app.exclusive(async () => {
      await this.app.sessions.conversation(id);
      if (data.length > this.app.config.limits.fileBytes)
        throw new AppError(413, "ファイルの上限を超えています");
      if (!this.app.runs.has(id)) await this.workspace(id);
      const path = `attachments/${requestId}-${safeRelative(name)}`;
      await this.app.runner.call(id, "upload", {
        path,
        data: data.toString("base64"),
      });
      this.app.notify(id);
      return { path };
    });
  }

  async inputAttachments(
    id: string,
    attachments: string[],
    sourceRef?: { sessionId: string; entryId: number },
  ) {
    const images: ImageContent[] = [];
    const paths: string[] = [];
    let imageBytes = 0;
    if (sourceRef) {
      const source = await this.app.sessions.pi(
        await this.app.sessions.conversation(sourceRef.sessionId),
      );
      const entry = (
        await source.entries(
          {
            minEntryId: sourceRef.entryId as EntryId,
            maxEntryId: sourceRef.entryId as EntryId,
          },
          1,
          undefined,
          ctx,
        )
      ).items[0];
      const original = entry && recordedInput(entry);
      if (!original) throw new AppError(400, "元の入力がありません");
      if (Array.isArray(original.content))
        for (const block of original.content)
          if (block.type === "image") {
            const bytes = Buffer.from(block.data, "base64");
            imageBytes += bytes.length;
            if (
              images.length >= maxMessageImages ||
              imageBytes > maxMessageImageBytes
            )
              throw new AppError(413, "画像の上限を超えています");
            await validateImage(bytes, block.mimeType);
            images.push({ ...block });
          }
    }
    for (const path of attachments) {
      if (!safeRelative(path).startsWith("attachments/"))
        throw new AppError(400, "添付ファイルを指定してください");
      const mimeType = imageMime(path);
      if (!mimeType && this.app.redact(path) !== path)
        throw new AppError(
          400,
          "秘密情報を含まないファイル名に変更してください",
        );
      if (mimeType && images.length >= maxMessageImages)
        throw new AppError(413, "画像は1回に8枚までです");
      const result = await this.app.runner.call(id, "read_attachment", {
        path,
        checkOnly: !mimeType,
      });
      if (!mimeType && result.path === path) {
        paths.push(path);
        continue;
      }
      if (!mimeType || result.data === undefined)
        throw new AppError(
          400,
          "添付ファイルがありません。一覧を確認してください",
        );
      const bytes = Buffer.from(result.data, "base64");
      imageBytes += bytes.length;
      if (imageBytes > maxMessageImageBytes)
        throw new AppError(413, "画像の合計は20 MBまでです");
      await validateImage(bytes, mimeType);
      images.push({
        type: "image",
        mimeType,
        data: bytes.toString("base64"),
      });
    }
    return { images, paths };
  }

  async image(
    id: string,
    entryId: number,
    messageIndex: number,
    blockIndex: number,
  ) {
    const pi = await this.app.sessions.pi(
      await this.app.sessions.conversation(id),
    );
    const entries = await pi.entries(
      { minEntryId: entryId as EntryId, maxEntryId: entryId as EntryId },
      1,
      undefined,
      ctx,
    );
    const content = entries.items[0]?.model?.[messageIndex]?.content;
    const block = Array.isArray(content) ? content[blockIndex] : undefined;
    if (block?.type !== "image") throw new AppError(404, "画像がありません");
    const bytes = Buffer.from(block.data, "base64");
    const { mimeType } = await validateImage(bytes, block.mimeType);
    return { bytes, mimeType };
  }
}
