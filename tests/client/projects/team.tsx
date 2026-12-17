import type { ProjectRow } from "../../../src/api/contracts.js";

import { Disclosure, ProjectFiles, ReportNotes } from "./response.js";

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
        session={p.id}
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
    <div className="accordion accordion-sm mt-4 project-team-detail">
      <Disclosure
        label={
          p.members.length
            ? "作業の内訳（" + p.members.length + "件）"
            : reportLabel
        }
      >
        {p.members.length > 0 && (
          <ul className="list-unstyled accordion accordion-flush mb-0">
            {p.members.map((m) => (
              <li key={m.id}>
                <Disclosure
                  className="team-task"
                  label={
                    <>
                      <strong>{m.task}</strong>{" "}
                      <span className="badge">{memberLabels[m.status]}</span>
                    </>
                  }
                >
                  <div className="team-task-content">
                    <small className="d-block fg-2 mb-3">担当：{m.role}</small>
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
                      <Disclosure
                        label={
                          <>
                            テスト{m.check.passed ? "成功" : "失敗"}
                            （実行コマンドと出力）
                          </>
                        }
                      >
                        <pre>
                          {m.check.command && "$ " + m.check.command + "\n"}
                          {m.check.output || "出力なし"}
                        </pre>
                      </Disclosure>
                    )}
                    {m.patch && (
                      <ProjectFiles session={p.id} files={[m.patch]} />
                    )}
                  </div>
                </Disclosure>
              </li>
            ))}
          </ul>
        )}
        {report &&
          (p.members.length ? (
            <Disclosure label={reportLabel}>{report}</Disclosure>
          ) : (
            report
          ))}
      </Disclosure>
    </div>
  );
}
