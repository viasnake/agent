import { PostTime } from "./workspace-list.js";

export function PostByline({
  author,
  model,
  kind,
  number,
  at,
}: {
  author: string;
  model?: string;
  kind?: string;
  number?: number;
  at?: number;
}) {
  return (
    <span className="forum-byline" data-aui-quote-selectable="false">
      {number !== undefined && <span className="forum-number">#{number}</span>}
      <strong>{author}</strong>
      {kind && <span className="post-kind">{kind}</span>}
      {model && <span className="post-model">{model}</span>}
      {at !== undefined && <PostTime at={at} />}
    </span>
  );
}
