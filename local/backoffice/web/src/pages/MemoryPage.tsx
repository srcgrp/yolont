import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type InsightEntry } from "../api.js";
import { IconBrain, IconFolder, IconSearch, IconSparkles, IconTrash, IconUsers, IconX } from "../components/Icons.js";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  FilterBar,
  LoadingSkeleton,
  PageHeader,
  StatCard,
  StatGrid,
  useToast,
} from "../components/Ui.js";

type ScopeFilter = "all" | "team" | "author";

function parseEvidenceCount(raw: string): number {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

export function MemoryPage() {
  const toast = useToast();
  const [insights, setInsights] = useState<InsightEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [projectFilter, setProjectFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [query, setQuery] = useState("");
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .insights()
      .then(setInsights)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(load, [load]);

  const stats = useMemo(() => {
    const list = insights ?? [];
    const teamWide = list.filter((i) => !i.author_username).length;
    const perAuthor = list.length - teamWide;
    const authors = new Set(list.map((i) => (i.author_username ? `${i.host ?? ""}\n${i.author_username}` : null)).filter(Boolean));
    const repos = new Set(list.map((i) => i.project_path).filter((p): p is string => Boolean(p)));
    const categories = new Set(list.map((i) => i.category).filter((c): c is string => Boolean(c)));
    return {
      total: list.length,
      teamWide,
      perAuthor,
      uniqueAuthors: authors.size,
      repoList: [...repos].sort(),
      categoryList: [...categories].sort(),
    };
  }, [insights]);

  const shown = useMemo(() => {
    if (!insights) return [];
    const q = query.trim().toLowerCase();
    return insights.filter((i) => {
      if (scope === "team" && i.author_username) return false;
      if (scope === "author" && !i.author_username) return false;
      if (projectFilter === "__all_repos__" && i.project_path !== null) return false;
      if (projectFilter && projectFilter !== "__all_repos__" && i.project_path !== projectFilter) return false;
      if (categoryFilter && i.category !== categoryFilter) return false;
      if (!q) return true;
      const haystack = `${i.insight_text} ${i.author_username ?? "team-wide"} ${i.host ?? ""} ${i.project_path ?? "all repos"} ${i.category ?? ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [insights, scope, projectFilter, categoryFilter, query]);

  const hasFilters = Boolean(scope !== "all" || projectFilter || categoryFilter || query.trim());

  function clearFilters() {
    setScope("all");
    setProjectFilter("");
    setCategoryFilter("");
    setQuery("");
  }

  async function handleDelete(id: number) {
    if (!confirm("Delete this insight? It will stop feeding future reviews.")) return;
    setDeletingId(id);
    try {
      await api.deleteInsight(id);
      setInsights((prev) => (prev ? prev.filter((i) => i.id !== id) : prev));
      toast.push("Insight deleted", "info");
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="Memory"
        badge={
          insights ? (
            <Badge tone="accent" mono>
              {insights.length} {insights.length === 1 ? "insight" : "insights"}
            </Badge>
          ) : undefined
        }
        subtitle="Distilled team and per-author review lessons automatically fed into future MR reviews."
      />

      {error && <ErrorBanner message={error} onRetry={load} />}

      {!insights && !error ? (
        <LoadingSkeleton variant="cards" rows={4} />
      ) : insights && insights.length === 0 ? (
        <EmptyState
          icon={<IconBrain size={20} />}
          title="No distilled insights yet"
          description={
            <>
              Run <code>yolont distill</code> once you have corrections recorded.
            </>
          }
        />
      ) : insights ? (
        <>
          <StatGrid>
            <StatCard label="Total insights" value={stats.total} tone="accent" hint="Active lessons in memory" />
            <StatCard label="Team-wide" value={stats.teamWide} tone="default" hint="Applied to every contributor" />
            <StatCard
              label="Per-author"
              value={stats.perAuthor}
              tone="green"
              hint={`Across ${stats.uniqueAuthors} ${stats.uniqueAuthors === 1 ? "author" : "authors"}`}
            />
            <StatCard
              label="Scoped repos"
              value={stats.repoList.length}
              hint={`${insights.filter((i) => !i.project_path).length} spanning all repos`}
            />
          </StatGrid>

          <FilterBar
            right={
              <div className="row">
                {(
                  [
                    { id: "all", label: "All" },
                    { id: "team", label: `Team-wide (${stats.teamWide})` },
                    { id: "author", label: `Per-author (${stats.perAuthor})` },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`chip-btn ${scope === item.id ? "active" : ""}`}
                    onClick={() => setScope(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
                {hasFilters && (
                  <Button variant="ghost" size="sm" onClick={clearFilters}>
                    <IconX size={13} /> Clear
                  </Button>
                )}
              </div>
            }
          >
            <div className="search-wrap">
              <IconSearch size={14} />
              <input
                type="search"
                aria-label="Search memory insights"
                placeholder="Search insights, author, repo…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={{ width: 230 }}
              />
            </div>
            {stats.repoList.length > 0 && (
              <select aria-label="Filter by repository" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
                <option value="">All repositories</option>
                <option value="__all_repos__">Global (all repos)</option>
                {stats.repoList.map((repo) => (
                  <option key={repo} value={repo}>
                    {repo}
                  </option>
                ))}
              </select>
            )}
            {stats.categoryList.length > 0 && (
              <select aria-label="Filter by category" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                <option value="">All categories</option>
                {stats.categoryList.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}
          </FilterBar>

          {shown.length === 0 ? (
            <EmptyState
              icon={<IconBrain size={20} />}
              title="No insights match your filter"
              description="Try clearing or adjusting your search or scope filters."
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <div>
              {shown.map((i) => {
                const evidenceCount = parseEvidenceCount(i.evidence_mr_ids_json);
                return (
                  <Card key={i.id}>
                    <div className="row-between" style={{ marginBottom: 10 }}>
                      <div className="row">
                        {i.author_username ? (
                          <Badge tone="accent">
                            <IconUsers size={12} /> {i.author_username}
                          </Badge>
                        ) : (
                          <Badge tone="purple">
                            <IconSparkles size={12} /> team-wide
                          </Badge>
                        )}
                        <Badge tone="neutral" mono>
                          {i.host ?? "unknown host"}
                        </Badge>
                        <Badge tone="neutral" mono>
                          <IconFolder size={12} /> {i.project_path ?? "all repos"}
                        </Badge>
                        {i.category && <Badge tone="amber">{i.category}</Badge>}
                        {evidenceCount > 0 && (
                          <Badge tone="neutral" mono>
                            {evidenceCount} evidence {evidenceCount === 1 ? "MR" : "MRs"}
                          </Badge>
                        )}
                      </div>
                      <div className="row">
                        <span className="muted tabular" style={{ fontSize: 12 }}>
                          {new Date(i.created_at).toLocaleString()}
                        </span>
                        <Button
                          variant="danger"
                          size="sm"
                          loading={deletingId === i.id}
                          onClick={() => handleDelete(i.id)}
                        >
                          <IconTrash size={13} /> Delete
                        </Button>
                      </div>
                    </div>
                    <div style={{ lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{i.insight_text}</div>
                  </Card>
                );
              })}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
