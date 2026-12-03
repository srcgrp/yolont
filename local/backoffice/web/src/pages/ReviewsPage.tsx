import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type ReviewSummary } from "../api.js";
import { IconGitPullRequest, IconSearch, IconTrash } from "../components/Icons.js";
import {
  Badge,
  type BadgeTone,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  FilterBar,
  LoadingSkeleton,
  PageHeader,
  ScoreBadge,
  scoreTone,
  StatCard,
  StatGrid,
  useToast,
} from "../components/Ui.js";

type ScoreBand = "all" | "pass" | "below";

function changeTypeTone(changeType: string): BadgeTone {
  const t = changeType.toLowerCase();
  if (t.includes("bug") || t.includes("fix") || t.includes("hotfix")) return "red";
  if (t.includes("feat")) return "accent";
  if (t.includes("refactor") || t.includes("perf")) return "purple";
  if (t.includes("sec")) return "amber";
  return "neutral";
}

function statTone(score: number): "green" | "amber" | "red" | "default" {
  const t = scoreTone(score);
  return t === "green" || t === "amber" || t === "red" ? t : "default";
}

export function ReviewsPage({ onSelectReview }: { onSelectReview: (mergeRequestId: number) => void }) {
  const [reviews, setReviews] = useState<ReviewSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [type, setType] = useState("");
  const [query, setQuery] = useState("");
  const [scoreBand, setScoreBand] = useState<ScoreBand>("all");
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const toast = useToast();

  const load = useCallback(() => {
    setError(null);
    api
      .reviews()
      .then(setReviews)
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleDelete(r: ReviewSummary, e: React.MouseEvent) {
    e.stopPropagation();
    if (!confirm(`Delete this whole review — MR !${r.mr_iid} (${r.source})? This removes its score(s), corrections, and mined comments.`)) return;
    setDeletingId(r.merge_request_id);
    try {
      await api.deleteReview(r.merge_request_id);
      toast.push(`Deleted review for MR !${r.mr_iid}`, "success");
      load();
    } catch (err) {
      toast.push(`Delete failed: ${String(err)}`, "error");
    } finally {
      setDeletingId(null);
    }
  }

  const types = useMemo(() => {
    if (!reviews) return [];
    return [...new Set(reviews.map((r) => r.change_type ?? "unclassified"))].sort();
  }, [reviews]);

  const shown = useMemo(() => {
    if (!reviews) return [];
    const q = query.trim().toLowerCase();
    return reviews.filter((r) => {
      if (type && (r.change_type ?? "unclassified") !== type) return false;
      if (scoreBand === "pass" && r.final_score < 80) return false;
      if (scoreBand === "below" && r.final_score >= 80) return false;
      if (q) {
        const hay = `${r.project_path ?? r.project_id} !${r.mr_iid} ${r.title} ${r.author_username} ${r.source} ${r.change_type ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [reviews, type, scoreBand, query]);

  const stats = useMemo(() => {
    const count = shown.length;
    const avg = count ? Math.round(shown.reduce((n, r) => n + r.final_score, 0) / count) : 0;
    let pass = 0;
    let corrections = 0;
    let correctedReviews = 0;
    for (const r of shown) {
      if (r.final_score >= 80) pass++;
      corrections += r.correction_count;
      if (r.correction_count > 0) correctedReviews++;
    }
    const fail = count - pass;
    const passPct = count ? Math.round((pass / count) * 100) : 0;
    return { count, avg, pass, fail, passPct, corrections, correctedReviews };
  }, [shown]);

  const hasFilters = Boolean(type || query.trim() || scoreBand !== "all");

  function clearFilters() {
    setType("");
    setQuery("");
    setScoreBand("all");
  }

  if (error) {
    return (
      <div>
        <PageHeader title="Review history" subtitle="Scored merge requests, change types, and human corrections." />
        <ErrorBanner message={`Error: ${error}`} onRetry={load} />
      </div>
    );
  }

  if (!reviews) {
    return (
      <div>
        <PageHeader title="Review history" subtitle="Scored merge requests, change types, and human corrections." />
        <LoadingSkeleton rows={7} variant="table" />
      </div>
    );
  }

  if (reviews.length === 0) {
    return (
      <div>
        <PageHeader title="Review history" subtitle="Scored merge requests, change types, and human corrections." />
        <EmptyState
          icon={<IconGitPullRequest size={20} />}
          title="No reviews scored yet"
          description={
            <>
              Run <code>yolont review</code> or <code>yolont backfill --with-llm</code> first.
            </>
          }
        />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Review history"
        subtitle="Click any review to inspect category scores, findings, threads, and corrections."
        badge={<Badge tone="neutral" className="tabular">{shown.length}</Badge>}
      />

      <StatGrid>
        <StatCard
          label="Reviews shown"
          value={stats.count}
          hint={hasFilters ? `of ${reviews.length} total` : "all scored reviews"}
        />
        <StatCard
          label="Average score"
          value={stats.count ? `${stats.avg}/100` : "—"}
          tone={stats.count ? statTone(stats.avg) : "default"}
          hint={type ? `for ${type} changes` : "across shown reviews"}
        />
        <StatCard
          label="Pass / below 80"
          value={
            <span>
              <span className="text-green">{stats.pass}</span>
              <span className="muted"> / </span>
              <span className={stats.fail > 0 ? "text-amber" : "muted"}>{stats.fail}</span>
            </span>
          }
          hint={stats.count ? `${stats.passPct}% at or above 80` : "no reviews in filter"}
        />
        <StatCard
          label="Corrections"
          value={stats.corrections}
          tone={stats.corrections > 0 ? "accent" : "default"}
          hint={stats.correctedReviews > 0 ? `across ${stats.correctedReviews} review(s)` : "all scores accepted as-is"}
        />
      </StatGrid>

      <FilterBar
        right={
          <div className="row">
            {type && stats.count > 0 && (
              <Badge tone={scoreTone(stats.avg)} className="tabular">
                average score {stats.avg}/100
              </Badge>
            )}
            {hasFilters && (
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                Reset
              </Button>
            )}
          </div>
        }
      >
        <div className="search-wrap">
          <IconSearch size={14} />
          <input
            type="search"
            aria-label="Search reviews"
            placeholder="Search title, MR, author, project…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ width: 240 }}
          />
        </div>

        <label className="row" style={{ gap: 6, fontSize: 12.5, color: "var(--text-secondary)" }}>
          <span>Change type</span>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>

        <div className="row" style={{ gap: 5 }} role="group" aria-label="Filter by score">
          <button type="button" className={`chip-btn ${scoreBand === "all" ? "active" : ""}`} onClick={() => setScoreBand("all")}>
            All scores
          </button>
          <button type="button" className={`chip-btn ${scoreBand === "pass" ? "active" : ""}`} onClick={() => setScoreBand("pass")}>
            ≥ 80
          </button>
          <button type="button" className={`chip-btn ${scoreBand === "below" ? "active" : ""}`} onClick={() => setScoreBand("below")}>
            &lt; 80
          </button>
        </div>
      </FilterBar>

      {shown.length === 0 ? (
        <EmptyState
          icon={<IconSearch size={20} />}
          title="No reviews match these filters"
          description="Try clearing the search term, change type, or score filter."
          action={
            <Button size="sm" onClick={clearFilters}>
              Clear filters
            </Button>
          }
        />
      ) : (
        <Card padded={false}>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Project</th>
                  <th>MR</th>
                  <th>Author</th>
                  <th>Type</th>
                  <th>Source</th>
                  <th className="num">Score</th>
                  <th className="num">Corrections</th>
                  <th className="num">Scored at</th>
                  <th className="num"></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.score_id} className="row-clickable" onClick={() => onSelectReview(r.merge_request_id)}>
                    <td className="mono secondary" style={{ fontSize: 12 }}>
                      {r.project_path ?? r.project_id}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-btn"
                        style={{ textAlign: "left", color: "var(--text)", fontWeight: 550 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectReview(r.merge_request_id);
                        }}
                      >
                        <span className="mono" style={{ color: "var(--accent)", marginRight: 6 }}>
                          !{r.mr_iid}
                        </span>
                        {r.title}
                      </button>
                    </td>
                    <td>{r.author_username}</td>
                    <td>
                      {r.change_type ? (
                        <Badge tone={changeTypeTone(r.change_type)}>{r.change_type}</Badge>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      <Badge tone="neutral" mono>
                        {r.source}
                      </Badge>
                    </td>
                    <td className="num">
                      <ScoreBadge score={r.final_score} size="sm" />
                    </td>
                    <td className="num tabular">
                      {r.correction_count > 0 ? (
                        <Badge tone="amber">{r.correction_count}</Badge>
                      ) : (
                        <span className="muted">0</span>
                      )}
                    </td>
                    <td className="num muted tabular" style={{ whiteSpace: "nowrap", fontSize: 12 }}>
                      {new Date(r.scored_at).toLocaleString()}
                    </td>
                    <td className="num">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red"
                        loading={deletingId === r.merge_request_id}
                        onClick={(e) => handleDelete(r, e)}
                        aria-label={`Delete review for MR !${r.mr_iid}`}
                        title="Delete review"
                      >
                        <IconTrash size={13} />
                        <span>Delete</span>
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
