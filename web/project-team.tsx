import type { ProjectRow } from "../src/projects.js";
import { Icon } from "./icons.js";

const memberLabels = {
  queued: "待機中",
  running: "作業中",
  reported: "報告済み",
  failed: "実行失敗",
  interrupted: "中断",
};
export function ProjectTeamStatus({
  project: p,
  showSummary = true,
}: {
  project: ProjectRow;
  showSummary?: boolean;
}) {
  const hasReview = !!(p.evidence || p.assessment);
  if (!p.members.length && !hasReview && !(showSummary && p.summary))
    return null;
  return (
    <details className="project-team-detail">
      <summary>
        <span>
          {p.members.length
            ? `作業の内訳（${p.members.length}件）`
            : hasReview
              ? "検証記録"
              : "進捗"}
        </span>
        <Icon name="chevron" />
      </summary>
      {p.assessment && (
        <p>
          <strong>検証結果 </strong>
          {p.assessment.verdict === "checking"
            ? "確認中"
            : p.assessment.verdict === "revise"
              ? "修正が必要"
              : "確認済み"}
          {p.assessment.reason && " · " + p.assessment.reason}
        </p>
      )}
      {p.assessment &&
        "sources" in p.assessment &&
        p.assessment.sources?.map(({ label, quote }) => (
          <blockquote className="work-source" key={quote}>
            <strong>{label}</strong>
            {quote}
          </blockquote>
        ))}
      {showSummary && p.summary && <p>{p.summary}</p>}
      {p.evidence && (
        <p>
          <strong>根拠 </strong>
          {p.evidence}
        </p>
      )}
      {p.members.length > 0 && (
        <ul>
          {p.members.map((m) => (
            <li key={m.id}>
              <strong>{m.task}</strong>
              <small className="work-contributor">
                担当：{m.role} · {memberLabels[m.status]}
              </small>
              {m.status === "running" && <div>{m.activity}</div>}
              {m.report && <p>{m.report}</p>}
              {m.check && (
                <details>
                  <summary>テスト{m.check.passed ? "成功" : "失敗"}</summary>
                  <pre>
                    {m.check.command && "$ " + m.check.command + "\n"}
                    {m.check.output || "出力なし"}
                  </pre>
                </details>
              )}
              {m.file && (
                <a
                  href={`/api/conversations/${p.id}/download?path=${encodeURIComponent(m.file)}`}
                >
                  パッチを保存
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
