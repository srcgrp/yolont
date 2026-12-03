import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type AuthorKey, type AuthorSummary, type AuthorTrend, type CommentVolumeEntry } from "../api.js";
import { ScoreSparkline } from "../components/Charts.js";
import { IconChevronRight, IconSearch, IconUsers } from "../components/Icons.js";
import { Badge, Button, Card, EmptyState, ErrorBanner, FilterBar, LoadingSkeleton, PageHeader, ScoreBadge, StatCard, StatGrid, TrendBadge } from "../components/Ui.js";

type SortKey = "default" | "projected-desc" | "projected-asc" | "comments-desc" | "name-asc";
type TrendFilter = "" | AuthorTrend["label"];

const TREND_OPTIONS: { value: TrendFilter; label: string }[] = [
  { value: "", label: "All trends" },
  { value: "improving", label: "Improving" },
  { value: "declining", label: "Declining" },
  { value: "stable", label: "Stable" },
  { value: "insufficient-data", label: "Insufficient data" },
];

const authorKey = (host: string | null, username: string) => `${host}\n${username}`;

export function AuthorsPage({ onSelectAuthor }: { onSelectAuthor: (author: AuthorKey) => void }) {
  const [authors, setAuthors] = useState<AuthorSummary[] | null>(null);
  const [volume, setVolume] = useState<CommentVolumeEntry[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [hostFilter, setHostFilter] = useState("");
  const [trendFilter, setTrendFilter] = useState<TrendFilter>("");
  const [sortBy, setSortBy] = useState<SortKey>("default");

  const load = useCallback(() => {
    setError(null);
    Promise.all([api.authors(), api.commentVolume()])
      .then(([a, v]) => {
        setAuthors(a);
        setVolume(v);
      })
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const volumeByAuthor = useMemo(() => new Map(volume.map((v) => [authorKey(v.host, v.author_username), v])), [volume]);

  const hosts = useMemo(() => {
    if (!authors) return [];
    return [...new Set(authors.map((a) => a.host))].sort();
  }, [authors]);

  const stats = useMemo(() => {
    const list = authors ?? [];
    let improving = 0;
    let declining = 0;
    let stable = 0;
    for (const a of list) {
      if (a.trend.label === "improving") improving++;
      else if (a.trend.label === "declining") declining++;
      else if (a.trend.label === "stable") stable++;
    }
    const totalComments = volume.reduce((sum, v) => sum + v.comment_count, 0);
    const totalMrs = volume.reduce((sum, v) => sum + v.mr_count, 0);
    return { total: list.length, improving, declining, stable, totalComments, totalMrs };
  }, [authors, volume]);

  const filtered = useMemo(() => {
    if (!authors) return [];
    const q = query.trim().toLowerCase();
    const list = authors.filter((a) => {
      if (hostFilter && a.host !== hostFilter) return false;
      if (trendFilter && a.trend.label !== trendFilter) return false;
      if (q && !a.username.toLowerCase().includes(q) && !a.host.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sortBy === "default") return list;
    return [...list].sort((a, b) => {
      if (sortBy === "name-asc") return a.username.localeCompare(b.username) || a.host.localeCompare(b.host);
      if (sortBy === "projected-desc") return (b.trend.projectedNextScore ?? -1) - (a.trend.projectedNextScore ?? -1);
      if (sortBy === "projected-asc") return (a.trend.projectedNextScore ?? 999) - (b.trend.projectedNextScore ?? 999);
      const va = volumeByAuthor.get(authorKey(a.host, a.username))?.comment_count ?? -1;
      const vb = volumeByAuthor.get(authorKey(b.host, b.username))?.comment_count ?? -1;
      return vb - va;
    });
  }, [authors, hostFilter, query, sortBy, trendFilter, volumeByAuthor]);

  const hasFilters = Boolean(query.trim() || hostFilter || trendFilter || sortBy !== "default");

  function clearFilters() {
    setQuery("");
    setHostFilter("");
    setTrendFilter("");
    setSortBy("default");
  }

  if (error) {
    return (
      <div>
        <PageHeader title="Authors" subtitle="Score trajectories, projections, and mined human review activity per author." />
        <ErrorBanner message={`Error loading authors: ${error}`} onRetry={load} />
      </div>
    );
  }

  if (!authors) {
    return (
      <div>
        <PageHeader title="Authors" subtitle="Score trajectories, projections, and mined human review activity per author." />
        <LoadingSkeleton rows={6} variant="table" />
      </div>
    );
  }

  if (authors.length === 0) {
    return (
      <div>
        <PageHeader title="Authors" subtitle="Score trajectories, projections, and mined human review activity per author." />
        <EmptyState
          icon={<IconUsers size={20} />}
          title="No authors yet"
          description={
            <>
              Run a backfill or review first: see <code>local/README.md</code>.
            </>
          }
        />
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Authors"
        subtitle="Score trajectories, projections, and mined human review activity per (host, username)."
        badge={<Badge tone="neutral" className="tabular">{authors.length}</Badge>}
      />

      <StatGrid>
        <StatCard
          label="Total authors"
          value={stats.total}
          hint={hosts.length === 1 ? hosts[0] : `across ${hosts.length} git hosts`}
        />
        <StatCard
          label="Improving"
          value={stats.improving}
          tone={stats.improving > 0 ? "green" : "default"}
          hint={stats.stable > 0 ? `${stats.stable} stable` : "positive score trend"}
        />
        <StatCard
          label="Declining"
          value={stats.declining}
          tone={stats.declining > 0 ? "red" : "default"}
          hint={stats.declining > 0 ? "needs closer review" : "none trending down"}
        />
        <StatCard
          label="Human comments"
          value={stats.totalComments}
          tone="accent"
          hint={stats.totalMrs > 0 ? `across ${stats.totalMrs} MR(s)` : "none mined yet"}
        />
      </StatGrid>

      <FilterBar
        right={
          <div className="row">
            <span className="muted tabular" style={{ fontSize: 12.5 }}>
              Showing {filtered.length} of {authors.length}
            </span>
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
            aria-label="Search authors"
            placeholder="Search author or host…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ width: 210 }}
          />
        </div>

        <select aria-label="Filter by trend" value={trendFilter} onChange={(e) => setTrendFilter(e.target.value as TrendFilter)}>
          {TREND_OPTIONS.map((o) => (
            <option key={o.value || "all"} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>

        {hosts.length > 1 && (
          <select aria-label="Filter by host" value={hostFilter} onChange={(e) => setHostFilter(e.target.value)}>
            <option value="">All hosts</option>
            {hosts.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        )}

        <select aria-label="Sort authors" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)}>
          <option value="default">Sort: Default</option>
          <option value="projected-desc">Sort: Projected (high → low)</option>
          <option value="projected-asc">Sort: Projected (low → high)</option>
          <option value="comments-desc">Sort: Human comments</option>
          <option value="name-asc">Sort: Name (A → Z)</option>
        </select>
      </FilterBar>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<IconSearch size={20} />}
          title="No matching authors"
          description="Try broadening your search or clearing the active trend/host filters."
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
                  <th>Author</th>
                  <th>Host</th>
                  <th>Trend</th>
                  <th>Last scores</th>
                  <th className="num">Projected next</th>
                  <th className="num">Human comments</th>
                  <th style={{ width: 28 }}></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => {
                  const id = authorKey(a.host, a.username);
                  const v = volumeByAuthor.get(id);
                  return (
                    <tr key={id} className="row-clickable" onClick={() => onSelectAuthor(a)}>
                      <td>
                        <button
                          type="button"
                          className="link-btn"
                          style={{ fontWeight: 600 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectAuthor(a);
                          }}
                        >
                          {a.username}
                        </button>
                      </td>
                      <td>
                        <Badge tone="neutral" mono>
                          {a.host}
                        </Badge>
                      </td>
                      <td title={a.trend.recentScores.length >= 2 ? `Slope: ${a.trend.slope >= 0 ? "+" : ""}${a.trend.slope.toFixed(1)} pts/MR` : undefined}>
                        <TrendBadge label={a.trend.label} />
                      </td>
                      <td>
                        {a.trend.recentScores.length > 0 ? (
                          <div className="row" style={{ gap: 10, flexWrap: "nowrap" }}>
                            <ScoreSparkline scores={a.trend.recentScores} />
                            <span className="mono muted tabular" style={{ fontSize: 12 }}>
                              {a.trend.recentScores.join(", ")}
                            </span>
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="num">
                        {a.trend.projectedNextScore != null ? (
                          <ScoreBadge score={a.trend.projectedNextScore} size="sm" />
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="num tabular">
                        {v ? (
                          <span>
                            <strong>{v.comment_count}</strong>{" "}
                            <span className="muted">across {v.mr_count} MR(s)</span>
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="num">
                        <IconChevronRight size={14} className="muted" />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
