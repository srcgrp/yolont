import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type AuthorKey, type AuthorSummary, type ProjectEntry, type QueryFindingEntry } from "../api.js";
import {
  IconAlertTriangle,
  IconChevronRight,
  IconMessage,
  IconSearch,
  IconTag,
  IconThumbDown,
  IconThumbUp,
  IconX,
} from "../components/Icons.js";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  FilterBar,
  LoadingSkeleton,
  PageHeader,
  SeverityBadge,
  StatCard,
  StatGrid,
} from "../components/Ui.js";
import { FINDING_TAGS } from "../tags.js";

type SeverityFilter = "all" | "critical" | "major" | "minor";
type VoteFilter = "all" | "up" | "down" | "unvoted";

export function FindingsPage({ onSelectReview }: { onSelectReview: (mergeRequestId: number) => void }) {
  const [projects, setProjects] = useState<ProjectEntry[]>([]);
  const [authors, setAuthors] = useState<AuthorSummary[]>([]);
  const [project, setProject] = useState("");
  const [author, setAuthor] = useState("");
  const [tag, setTag] = useState("");
  const [severity, setSeverity] = useState<SeverityFilter>("all");
  const [tier, setTier] = useState<"all" | "important" | "nit">("all");
  const [voteFilter, setVoteFilter] = useState<VoteFilter>("all");
  const [query, setQuery] = useState("");
  const [findings, setFindings] = useState<QueryFindingEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.projects().then(setProjects).catch((err) => setError(err instanceof Error ? err.message : String(err)));
    api.authors().then(setAuthors).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const loadFindings = useCallback(() => {
    setError(null);
    return api.findings({
      project: project ? Number(project) : undefined,
      author: author ? (JSON.parse(author) as AuthorKey) : undefined,
      tag: tag || undefined,
    });
  }, [project, author, tag]);

  useEffect(() => {
    let cancelled = false;
    setFindings(null);
    loadFindings()
      .then((list) => {
        if (!cancelled) setFindings(list);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [loadFindings]);

  const shown = useMemo(() => {
    if (!findings) return [];
    const q = query.trim().toLowerCase();
    return findings.filter((f) => {
      if (severity !== "all" && f.severity !== severity) return false;
      if (tier !== "all" && f.tier !== tier) return false;
      if (voteFilter === "up" && f.vote !== "up") return false;
      if (voteFilter === "down" && f.vote !== "down") return false;
      if (voteFilter === "unvoted" && f.vote !== null) return false;
      if (!q) return true;
      const haystack = `${f.project_path ?? f.project_id} !${f.mr_iid} ${f.author_username} ${f.file ?? ""} ${f.category ?? ""} ${f.issue} ${f.tags.join(" ")}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [findings, severity, tier, voteFilter, query]);

  const counts = useMemo(() => {
    const src = findings ?? [];
    let critical = 0;
    let major = 0;
    let minor = 0;
    let up = 0;
    let down = 0;
    for (const f of src) {
      if (f.severity === "critical") critical++;
      else if (f.severity === "major") major++;
      else minor++;
      if (f.vote === "up") up++;
      else if (f.vote === "down") down++;
    }
    return { total: src.length, critical, major, minor, up, down, voted: up + down };
  }, [findings]);

  const hasAnyFilter = Boolean(project || author || tag || severity !== "all" || tier !== "all" || voteFilter !== "all" || query.trim());

  function clearFilters() {
    setProject("");
    setAuthor("");
    setTag("");
    setSeverity("all");
    setTier("all");
    setVoteFilter("all");
    setQuery("");
  }

  return (
    <div>
      <PageHeader
        title="Findings"
        badge={
          findings ? (
            <Badge tone="accent" mono>
              {shown.length === findings.length ? findings.length : `${shown.length}/${findings.length}`}
            </Badge>
          ) : undefined
        }
        subtitle="Browse, filter, and audit findings across all reviewed merge requests. Click any finding to vote or tag it on its review."
      />

      {error && (
        <ErrorBanner
          message={error}
          onRetry={() => {
            setFindings(null);
            loadFindings()
              .then(setFindings)
              .catch((err) => setError(err instanceof Error ? err.message : String(err)));
          }}
        />
      )}

      {findings && (
        <StatGrid>
          <StatCard
            label="Matching findings"
            value={shown.length}
            tone="accent"
            hint={shown.length !== counts.total ? `of ${counts.total} loaded` : `${counts.minor} minor`}
          />
          <StatCard
            label="Critical"
            value={counts.critical}
            tone={counts.critical > 0 ? "red" : "default"}
            hint="Highest-severity issues"
          />
          <StatCard
            label="Major"
            value={counts.major}
            tone={counts.major > 0 ? "amber" : "default"}
            hint="Substantive review findings"
          />
          <StatCard
            label="Reviewed votes"
            value={counts.voted}
            tone={counts.voted > 0 ? "green" : "default"}
            hint={`${counts.up} confirmed · ${counts.down} false positive`}
          />
        </StatGrid>
      )}

      <FilterBar
        right={
          <div className="row">
            {(["all", "critical", "major", "minor"] as const).map((sev) => (
              <button
                key={sev}
                type="button"
                className={`chip-btn ${severity === sev ? "active" : ""}`}
                onClick={() => setSeverity(sev)}
              >
                {sev === "all" ? "All severities" : sev}
              </button>
            ))}
            <select aria-label="Filter by verification tier" value={tier} onChange={(e) => setTier(e.target.value as typeof tier)}>
              <option value="all">All tiers</option>
              <option value="important">Important</option>
              <option value="nit">Nits</option>
            </select>
            {hasAnyFilter && (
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
            aria-label="Search findings"
            placeholder="Search issue, file, MR…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ width: 210 }}
          />
        </div>
        <select aria-label="Filter by project" value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.path_with_namespace}
            </option>
          ))}
        </select>
        <select aria-label="Filter by author" value={author} onChange={(e) => setAuthor(e.target.value)}>
          <option value="">All authors</option>
          {authors.map((a) => {
            const value = JSON.stringify({ host: a.host, username: a.username });
            return (
              <option key={value} value={value}>
                {a.username} ({a.host})
              </option>
            );
          })}
        </select>
        <select aria-label="Filter by tag" value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">All tags</option>
          {FINDING_TAGS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select aria-label="Filter by vote" value={voteFilter} onChange={(e) => setVoteFilter(e.target.value as VoteFilter)}>
          <option value="all">All votes</option>
          <option value="up">Confirmed (up)</option>
          <option value="down">False positive (down)</option>
          <option value="unvoted">Unvoted</option>
        </select>
      </FilterBar>

      {!findings ? (
        <LoadingSkeleton variant="cards" rows={5} />
      ) : shown.length === 0 ? (
        <EmptyState
          icon={<IconAlertTriangle size={20} />}
          title="No findings match these filters."
          description={hasAnyFilter ? "Try widening or clearing one of your active filters." : "Findings will appear here once reviews are recorded."}
          action={
            hasAnyFilter ? (
              <Button variant="secondary" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Card padded={false}>
          <div className="list-divided">
            {shown.map((f) => {
              const replyTotal = f.replies.length + f.nearby.length;
              return (
                <div
                  key={f.id}
                  className="finding-row card-interactive"
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectReview(f.merge_request_id)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectReview(f.merge_request_id);
                    }
                  }}
                >
                  <div className="row-between" style={{ marginBottom: 6 }}>
                    <div className="row">
                      <SeverityBadge severity={f.severity} />
                      {f.tier === "nit" && <Badge tone="neutral">nit</Badge>}
                      <Badge tone="accent" mono>
                        {f.project_path ?? f.project_id} · !{f.mr_iid}
                      </Badge>
                      <span className="secondary" style={{ fontSize: 12.5 }}>
                        {f.author_username}
                      </span>
                      {f.category && <Badge tone="neutral">{f.category}</Badge>}
                      {f.file && (
                        <code className="file-chip">
                          {f.file}
                          {f.line ? `:${f.line}` : ""}
                        </code>
                      )}
                    </div>

                    <div className="row">
                      {replyTotal > 0 && (
                        <Badge tone="neutral" mono title="Thread replies (+ nearby mined comments)">
                          <IconMessage size={12} />
                          {f.replies.length}
                          {f.nearby.length > 0 ? ` (+${f.nearby.length})` : ""}
                        </Badge>
                      )}
                      {f.vote === "up" && (
                        <Badge tone="green" title={f.note ?? "Finding confirmed"}>
                          <IconThumbUp size={12} /> Confirmed
                        </Badge>
                      )}
                      {f.vote === "down" && (
                        <Badge tone="red" title={f.note ?? "Marked false positive"}>
                          <IconThumbDown size={12} /> False positive
                        </Badge>
                      )}
                      <IconChevronRight size={15} className="muted" />
                    </div>
                  </div>

                  <div style={{ lineHeight: 1.5 }}>{f.issue}</div>

                  {f.note && (
                    <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
                      Vote note: {f.note}
                    </div>
                  )}

                  {f.tags.length > 0 && (
                    <div className="row" style={{ marginTop: 8 }}>
                      {f.tags.map((t) => (
                        <button
                          key={t}
                          type="button"
                          className={`chip-btn ${tag === t ? "active" : ""}`}
                          title={tag === t ? "Clear tag filter" : `Filter by ${t}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setTag(tag === t ? "" : t);
                          }}
                          style={{ padding: "2px 8px", fontSize: 11.5 }}
                        >
                          <IconTag size={11} />
                          <span className="mono">{t}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
}
