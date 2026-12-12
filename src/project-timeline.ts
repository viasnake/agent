import {
  defineDocFamily,
  type Tx,
  type ConversationId,
  type Harness,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Project, ProjectInput, ResultFile } from "./projects.js";

export type PostKind =
  | "directive"
  | "assignment"
  | "start"
  | "progress"
  | "report"
  | "passed"
  | "failed"
  | "artifact"
  | "review"
  | "revision"
  | "question"
  | "decision"
  | "delivery"
  | "interrupted"
  | "resume";
export type PostContent = {
  kind: PostKind;
  requestPost?: number;
  intent?: ProjectInput["intent"];
  files?: ResultFile[];
  actor: "user" | "lead" | "member" | "reviewer" | "system";
  text: string;
  name?: string;
  memberId?: string;
  detail?: string;
  deliverable?: string;
  review?: {
    evidence: string;
    reason: string;
    sources: {
      label: string;
      quote: string;
      entryId?: number;
      postId?: number;
    }[];
  };
  file?: string;
  questionId?: number;
};
export type ProjectPost = PostContent & {
  id: number;
  at: number;
  revision: number;
};
export type TimelinePage = { posts: ProjectPost[]; before: number | null };
export type DeliveryPage = {
  deliveries: Pick<ProjectPost, "id" | "at" | "revision" | "text">[];
  before: number | null;
};
export type PortfolioPost = {
  session: string;
  title: string;
  post: ProjectPost;
};
export type HistoryFilter = "requests" | "decisions" | "results" | "trail";
export const timelinePageSize = 24;
const TimelineDoc = defineDocFamily<{ posts: ProjectPost[] }, null>({
  kind: "agent.project-timeline",
  version: 1,
  family: true,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ posts: [] }),
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= timelinePageSize,
});
const pageKey = (id: number) => String(Math.floor((id - 1) / timelinePageSize));

// Append on the same transaction as the transition. Each project's sequence spans directive revisions.
export async function appendPost(
  tx: Tx,
  piId: ConversationId,
  p: Project,
  content: PostContent,
) {
  const id = (p.lastPost?.id ?? 0) + 1,
    at = Math.max(Date.now(), p.lastPost?.at ?? 0);
  const page = await tx.doc(TimelineDoc, piId, pageKey(id), null);
  if (
    content.kind === "directive" &&
    (content.intent === "new" ||
      (!p.requestPost && id === 1 && p.revision <= 1))
  )
    p.requestPost = id;
  page.posts.push({
    ...content,
    ...(p.requestPost && { requestPost: p.requestPost }),
    id,
    at,
    revision: p.revision,
  });
  if (content.kind === "delivery") {
    p.completedAt = at;
    p.resultPost = id;
    if (content.deliverable) p.deliveryPost = id;
    else delete p.deliveryPost;
  }
  p.lastPost = { id, at };
}
export async function readPosts(
  harness: Harness,
  piId: ConversationId,
  count: number,
  before = count + 1,
  limit = timelinePageSize,
): Promise<TimelinePage> {
  const end = Math.min(count, before - 1);
  if (end < 1) return { posts: [], before: null };
  const start = Math.max(1, end - limit + 1);
  const keys = [...new Set([pageKey(start), pageKey(end)])];
  const pages = await Promise.all(
    keys.map((key) => harness.snapshot(TimelineDoc, piId, key, ctx)),
  );
  if (pages.some((p) => !p)) throw new Error("Missing project timeline page");
  return {
    posts: pages
      .flatMap((p) =>
        p!.posts.filter((row) => row.id >= start && row.id <= end),
      )
      .map((post) => {
        if (!post.review || post.detail !== undefined) return post;
        // Keep the plain-text representation available to older timeline clients.
        const { evidence, reason, sources } = post.review;
        const detail = [
          evidence,
          reason,
          ...sources.map((s) => s.label + " · " + s.quote),
        ].join("\n");
        return { ...post, detail };
      }),
    before: start > 1 ? start : null,
  };
}

// A project can have many more activity posts than written deliveries. Cap both
// the storage pages scanned and the summaries returned per history request.
export async function readDeliveries(
  harness: Harness,
  piId: ConversationId,
  count: number,
  before = count + 1,
): Promise<DeliveryPage> {
  const deliveries: DeliveryPage["deliveries"] = [];
  let end = Math.min(count, before - 1);
  for (let pages = 0; end > 0 && pages < 4; pages++) {
    const page = await harness.snapshot(TimelineDoc, piId, pageKey(end), ctx);
    if (!page) throw new Error("Missing project timeline page");
    for (let i = page.posts.length - 1; i >= 0; i--) {
      const { id, at, revision, text, kind, deliverable } = page.posts[i]!;
      if (id > end || kind !== "delivery" || !deliverable) continue;
      deliveries.push({ id, at, revision, text });
      if (deliveries.length === 8)
        return { deliveries, before: id > 1 ? id : null };
    }
    end -= ((end - 1) % timelinePageSize) + 1;
  }
  return { deliveries, before: end > 0 ? end + 1 : null };
}

// Bound the number of storage pages even for a sparse filter.
export async function filteredPosts(
  harness: Harness,
  piId: ConversationId,
  count: number,
  category: HistoryFilter,
  before = count + 1,
  requestPost?: number,
): Promise<TimelinePage> {
  const posts: ProjectPost[] = [];
  let end = Math.min(count, before - 1);
  const first = requestPost ?? 1;
  for (let pages = 0; pages < 8 && end >= first; pages++) {
    const page = await harness.snapshot(TimelineDoc, piId, pageKey(end), ctx);
    if (!page) throw new Error("Missing project timeline page");
    for (let i = page.posts.length - 1; i >= 0; i--) {
      const post = page.posts[i]!;
      if (
        post.id > end ||
        post.id < first ||
        (requestPost && post.requestPost !== requestPost)
      )
        continue;
      const decision = post.kind === "decision" || post.kind === "question";
      const request = post.kind === "directive";
      const result = post.kind === "delivery" || post.kind === "artifact";
      if (
        (category === "requests" && request) ||
        (category === "decisions" && decision) ||
        (category === "results" && result) ||
        (category === "trail" && (request || decision))
      ) {
        posts.unshift(post);
        if (posts.length === timelinePageSize)
          return { posts, before: post.id > first ? post.id : null };
      }
    }
    end -= ((end - 1) % timelinePageSize) + 1;
  }
  return { posts, before: end >= first ? end + 1 : null };
}
