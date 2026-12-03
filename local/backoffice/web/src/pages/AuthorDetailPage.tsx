import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type AuthorDetail, type AuthorKey } from "../api.js";
import { ScoreLineChart } from "../components/Charts.js";
import { IconBrain, IconMessage, IconSliders } from "../components/Icons.js";
import { Badge, Card, ErrorBanner, LoadingSkeleton, PageHeader, ScoreBadge, scoreTone, StatCard, StatGrid, TrendBadge } from "../components/Ui.js";

function statTone(score: number | null): "default" | "green" | "amber" | "red" {
  if (score == null) return "default";
  const t = scoreTone(score);
  return t === "green" || t === "amber" || t === "red" ? t : "default";
}

export function AuthorDetailPage({ author, onBack }: { author: AuthorKey; onBack: () => void }) {
  const { username, host } = author;
  const [detail, setDetail] = useState<AuthorDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);

  const load = useCallback(() => {
    const id = ++reqId.current;
    setDetail(null);
    setError(null);
    api
      .authorDetail({ host, username })
      .then((d) => {
        if (reqId.current === id) setDetail(d);
      })
      .catch((err) => {
        if (reqId.current === id) setError(String(err));
      });
  }, [host, username]);

  useEffect(() => {
    load();
    return () => {
      reqId.current++;
    };
  }, [load]);

  const chartData = useMemo(() => {
    if (!detail) return [];
    return detail.scores.map((s) => ({
      label: `!${s.mr_iid}`,
      score: s.final_score,
      meta: [new Date(s.scored_at).toLocaleDateString(), s.source, s.model_used].filter(Boolean).join(" · "),
    }));
  }, [detail]);

  const metrics = useMemo(() => {
    if (!detail) return null;
    const scores = detail.scores;
    const latest = scores.length > 0 ? scores[scores.length - 1]! : null;
    const avg = scores.length > 0 ? Math.round(scores.reduce((sum, s) => sum + s.final_score, 0) / scores.length) : null;
    return { latest, avg };
  }, [detail]);

  if (error) {
    return (
      <div>
        <PageHeader
          back={{ label: "Authors", onClick: onBack }}
          title={username}
          badge={<Badge tone="neutral" mono>{host}</Badge>}
        />
        <ErrorBanner message={`Error: ${error}`} onRetry={load} />
      </div>
    );
  }

  if (!detail || !metrics) {
    return (
      <div>
        <PageHeader
          back={{ label: "Authors", onClick: onBack }}
          title={username}
          badge={<Badge tone="neutral" mono>{host}</Badge>}
        />
        <LoadingSkeleton variant="detail" />
      </div>
    );
  }

  const recentScores = [...detail.scores].reverse();
  const visibleComments = detail.comments.slice(0, 30);
  const slopeStr = `${detail.trend.slope >= 0 ? "+" : ""}${detail.trend.slope.toFixed(1)} pts/MR`;

  return (
    <div>
      <PageHeader
        back={{ label: "Authors", onClick: onBack }}
        title={username}
        badge={
          <>
            <Badge tone="neutral" mono>
              {host}
            </Badge>
            <TrendBadge label={detail.trend.label} />
          </>
        }
        subtitle={
          detail.scores.length >= 2
            ? `${detail.scores.length} scored reviews · trend slope ${slopeStr}`
            : `${detail.scores.length} scored review${detail.scores.length === 1 ? "" : "s"}`
        }
      />

      <StatGrid>
        <StatCard
          label="Latest score"
          value={metrics.latest ? `${metrics.latest.final_score}/100` : "—"}
          tone={statTone(metrics.latest?.final_score ?? null)}
          hint={metrics.latest ? `MR !${metrics.latest.mr_iid} · ${new Date(metrics.latest.scored_at).toLocaleDateString()}` : "No scores yet"}
        />
        <StatCard
          label="Average score"
          value={metrics.avg != null ? `${metrics.avg}/100` : "—"}
          tone={statTone(metrics.avg)}
          hint={`across ${detail.scores.length} review(s)`}
        />
        <StatCard
          label="Projected next"
          value={detail.trend.projectedNextScore != null ? `${detail.trend.projectedNextScore}/100` : "—"}
          tone={statTone(detail.trend.projectedNextScore)}
          hint={detail.scores.length >= 2 ? `slope ${slopeStr}` : "needs 2+ scores"}
        />
        <StatCard
          label="Total reviews"
          value={detail.scores.length}
          hint={`${detail.corrections.length} correction(s)`}
        />
        <StatCard
          label="Distilled insights"
          value={detail.insights.length}
          tone={detail.insights.length > 0 ? "accent" : "default"}
          hint={`${detail.comments.length} human comment(s)`}
        />
      </StatGrid>

      <Card
        title="Score history"
        subtitle={
          detail.scores.length >= 2
            ? `Dashed green line marks 80/100 target${detail.trend.projectedNextScore != null ? ` · projected next: ${detail.trend.projectedNextScore}/100` : ""}`
            : undefined
        }
        actions={
          <div className="row">
            <TrendBadge label={detail.trend.label} />
            {detail.trend.projectedNextScore != null && (
              <Badge tone={scoreTone(detail.trend.projectedNextScore)} className="tabular">
                Projected: {detail.trend.projectedNextScore}/100
              </Badge>
            )}
          </div>
        }
      >
        {chartData.length < 2 ? (
          <p className="muted" style={{ margin: 0 }}>
            Not enough scores yet for a trend chart ({chartData.length}).
          </p>
        ) : (
          <ScoreLineChart data={chartData} threshold={80} projectedNext={detail.trend.projectedNextScore} />
        )}
      </Card>

      {recentScores.length > 0 && (
        <Card title={`Recent reviews (${recentScores.length})`} padded={false}>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>MR</th>
                  <th className="num">Score</th>
                  <th>Source</th>
                  <th>Model</th>
                  <th className="num">Scored at</th>
                </tr>
              </thead>
              <tbody>
                {recentScores.slice(0, 15).map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Badge tone="accent" mono>
                        !{s.mr_iid}
                      </Badge>
                    </td>
                    <td className="num">
                      <ScoreBadge score={s.final_score} size="sm" />
                    </td>
                    <td>
                      <Badge tone="neutral" mono>
                        {s.source}
                      </Badge>
                    </td>
                    <td className="mono muted" style={{ fontSize: 12 }}>
                      {s.model_used ?? "—"}
                    </td>
                    <td className="num muted tabular" style={{ whiteSpace: "nowrap" }}>
                      {new Date(s.scored_at).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card
        title={
          <span className="row" style={{ gap: 7 }}>
            <IconBrain size={15} className="muted" />
            <span>Insights ({detail.insights.length})</span>
          </span>
        }
        padded={detail.insights.length === 0}
      >
        {detail.insights.length === 0 ? (
          <p className="secondary" style={{ margin: 0 }}>
            None yet — run <code>{`yolont distill --author ${username} --host ${host}`}</code> once corrections exist.
          </p>
        ) : (
          <div className="list-divided">
            {detail.insights.map((i) => (
              <div key={i.id} className="finding-row">
                <div style={{ marginBottom: 6 }}>{i.insight_text}</div>
                <div className="row" style={{ gap: 6 }}>
                  <Badge tone="neutral" mono>
                    {i.project_path ?? "all repos"}
                  </Badge>
                  {i.category && <Badge tone="purple">{i.category}</Badge>}
                  <span className="muted tabular" style={{ fontSize: 12 }}>
                    {new Date(i.created_at).toLocaleDateString()}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card
        title={
          <span className="row" style={{ gap: 7 }}>
            <IconSliders size={15} className="muted" />
            <span>Corrections ({detail.corrections.length})</span>
          </span>
        }
        padded={detail.corrections.length === 0}
      >
        {detail.corrections.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            None yet.
          </p>
        ) : (
          <div className="list-divided">
            {detail.corrections.map((c) => {
              const delta = c.corrected_score - c.original_score;
              return (
                <div key={c.id} className="finding-row">
                  <div className="row-between" style={{ marginBottom: 6 }}>
                    <div className="row">
                      <Badge tone="neutral" mono>
                        {c.category ?? "overall"}
                      </Badge>
                      <span className="row tabular" style={{ gap: 5, fontSize: 12.5 }}>
                        <ScoreBadge score={c.original_score} size="sm" showTotal={false} />
                        <span className="muted">→</span>
                        <ScoreBadge score={c.corrected_score} size="sm" showTotal={false} />
                        <span className={delta > 0 ? "text-green" : delta < 0 ? "text-red" : "muted"} style={{ fontWeight: 600 }}>
                          {delta > 0 ? `+${delta}` : delta}
                        </span>
                      </span>
                    </div>
                    <span className="muted tabular" style={{ fontSize: 12 }}>
                      {c.project_path} · MR !{c.mr_iid} · {new Date(c.created_at).toLocaleString()}
                    </span>
                  </div>
                  <div>{c.reason}</div>
                  {c.corrected_note && (
                    <div className="secondary" style={{ fontSize: 12.5, marginTop: 4 }}>
                      {c.corrected_note}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card
        title={
          <span className="row" style={{ gap: 7 }}>
            <IconMessage size={15} className="muted" />
            <span>Human review comments ({detail.comments.length})</span>
          </span>
        }
        subtitle={detail.comments.length > 30 ? `Showing first 30 of ${detail.comments.length} mined comments` : undefined}
        padded={detail.comments.length === 0}
      >
        {detail.comments.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            None mined yet.
          </p>
        ) : (
          <div className="list-divided">
            {visibleComments.map((c) => (
              <div key={c.id} className="finding-row">
                {c.file && (
                  <div style={{ marginBottom: 5 }}>
                    <code style={{ fontSize: 12 }}>
                      {c.file}
                      {c.line ? `:${c.line}` : ""}
                    </code>
                  </div>
                )}
                <div style={{ whiteSpace: "pre-wrap" }}>{c.body}</div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
