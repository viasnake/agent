import type { ProjectRow } from "../src/projects.js";
import { Icon } from "./icons.js";
import { ReportNotes } from "./project-response.js";

const memberLabels = {
  queued: "待機中",
  running: "作業中",
  reported: "報告済み",
  failed: "失敗",
  interrupted: "中断",
};
export function ProjectTeamStatus({
  project: p,
  showSummary = true,
}: {
  project: ProjectRow;
  showSummary?: boolean;
}) {
  const summary = showSummary && p.summary;
  const review = p.assessment;
  const sources = review && "sources" in review ? review.sources : undefined;
  const hasReport =
    (showSummary || p.status !== "delivered" || !p.deliveryPost) &&
    !!(summary || review?.reason || sources?.length || p.evidence);
  const reportLabel =
    review?.verdict === "revise"
      ? "修正の依頼"
      : review?.verdict === "checking"
        ? "完了報告を確認中"
        : p.status === "delivered"
          ? "完了報告の詳細"
          : "進捗報告の詳細";
  const report = hasReport && (
    <div className="team-report">
      {summary && <p>{summary}</p>}
      <ReportNotes
        evidence={p.evidence}
        reason={review?.reason}
        sources={sources}
        reasonLabel={
          review?.verdict === "accept" ? "完了と判断した理由" : "理由"
        }
      />
    </div>
  );
  if (!p.members.length && !hasReport) return null;
  return (
    <details className="project-team-detail">
      <summary>
        <span>
          {p.members.length
            ? `作業の内訳（${p.members.length}件）`
            : reportLabel}
        </span>
        <Icon name="chevron" />
      </summary>
      {p.members.length > 0 && (
        <ul>
          {p.members.map((m) => (
            <li key={m.id}>
              <details className="team-task">
                <summary>
                  <strong>{m.task}</strong>{" "}
                  <small>{memberLabels[m.status]}</small>
                </summary>
                <div className="team-task-content">
                  <small className="work-contributor">担当：{m.role}</small>
                  {m.activity && m.activity !== memberLabels[m.status] && (
                    <p>{m.activity}</p>
                  )}
                  {m.report && (
                    <div>
                      <strong>報告の原文</strong>
                      <p>{m.report}</p>
                    </div>
                  )}
                  {m.check && (
                    <details className="team-test">
                      <summary>
                        テスト{m.check.passed ? "成功" : "失敗"}
                        （実行コマンドと出力）
                      </summary>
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
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}
      {report &&
        (p.members.length ? (
          <details className="team-report-detail">
            <summary>{reportLabel}</summary>
            {report}
          </details>
        ) : (
          report
        ))}
    </details>
  );
}
