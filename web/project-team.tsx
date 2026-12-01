import type { ProjectRow } from "../src/projects.js";
import { Icon } from "./icons.js";

export const projectRoles = { lead: "主担当", reviewer: "レビュアー" } as const;
const memberLabels = {
  queued: "待機中",
  running: "作業中",
  reported: "報告済み",
  failed: "実行失敗",
  interrupted: "中断",
};
const reviewLabels = {
  checking: "確認中",
  revise: "要修正",
  unavailable: "中断",
  accept: "確認済み",
};
export function ProjectTeamStatus({ project: p }: { project: ProjectRow }) {
  return (
    <details className="project-team-detail">
      <summary>
        <span>担当とモデル</span>
        <Icon name="chevron" />
      </summary>
      <dl className="team-roles">
        {(["lead", "reviewer"] as const).map((role) => (
          <div key={role}>
            <dt>{projectRoles[role]}</dt>
            <dd className="post-model">{p.models?.[role] || "記録なし"}</dd>
          </div>
        ))}
      </dl>
      {p.members.length > 0 && (
        <ul className="team-assignments">
          {p.members.map((m) => (
            <li key={m.id}>
              <b>{m.role}</b> · {memberLabels[m.status]}{" "}
              {m.model && <span className="post-model">{m.model}</span>}
              <div>{m.task}</div>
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

export function ProjectReviewRecord({ project: p }: { project: ProjectRow }) {
  if (!p.assessment && !p.evidence) return null;
  if (p.assessment?.verdict === "checking")
    return (
      <span className="review-running" role="status">
        レビュー中
      </span>
    );
  return (
    <details className="team-review-record">
      <summary>
        レビュー
        {p.assessment && <span> · {reviewLabels[p.assessment.verdict]}</span>}
        <Icon name="chevron" />
      </summary>
      {p.assessment?.reason && <p>{p.assessment.reason}</p>}
      {p.evidence && (
        <p>
          <strong>根拠 </strong>
          {p.evidence}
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
    </details>
  );
}

export function CurrentAssignments({ project }: { project: ProjectRow }) {
  if (project.status !== "working") return null;
  const current = project.members.filter(
    (m) => m.status === "running" || m.status === "queued",
  );
  if (!current.length) return null;
  return (
    <section className="current-assignments" aria-label="現在の分担">
      <h2>現在の分担</h2>
      <ul>
        {current.map((m) => (
          <li key={m.id}>
            <strong>{m.role}</strong>
            <span className="assignment-task">{m.task}</span>
            <span
              className="assignment-state"
              data-running={m.status === "running"}
            >
              {m.status === "running" && m.activity
                ? m.activity
                : memberLabels[m.status]}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
