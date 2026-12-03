import { useEffect, useRef, useState } from "react";
import { api, type ProjectEntry, type ProjectZones, type ZoneLevel } from "../api.js";
import { ZoneTreemap } from "../components/Charts.js";
import { IconGitBranch, IconShieldAlert, IconThumbDown, IconThumbUp, IconX } from "../components/Icons.js";
import { Badge, Button, Card, EmptyState, ErrorBanner, LoadingSkeleton, PageHeader, StatCard, StatGrid, ZoneLevelBadge } from "../components/Ui.js";
export { ZoneHitsCard } from "../components/ZoneHitsCard.js";

export const LEVEL_FILL: Record<ZoneLevel, string> = { red: "#7f1d1d", amber: "#78350f", green: "#14532d" };

interface ZoneAggregate {
  zone_id: string;
  level: ZoneLevel;
  hits: number;
  files: number;
  high: number;
  confirmed: number;
  rejected: number;
  lastHitAt: string;
}

/** Hits arrive newest first, so the first row seen per zone carries its current level. */
function aggregate(hits: ProjectZones["hits"]): ZoneAggregate[] {
  const byZone = new Map<string, ZoneAggregate & { fileSet: Set<string> }>();
  for (const h of hits) {
    const a = byZone.get(h.zone_id) ?? {
      zone_id: h.zone_id,
      level: h.level,
      hits: 0,
      files: 0,
      high: 0,
      confirmed: 0,
      rejected: 0,
      lastHitAt: h.created_at,
      fileSet: new Set<string>(),
    };
    a.hits++;
    h.files.forEach((f) => a.fileSet.add(f));
    a.files = a.fileSet.size;
    if (h.impact === "high") a.high++;
    if (h.vote === "up") a.confirmed++;
    if (h.vote === "down") a.rejected++;
    byZone.set(h.zone_id, a);
  }
  return [...byZone.values()].sort((x, y) => y.hits - x.hits);
}

// ponytail: naive danger score; replace with a weighted/decayed one once there are months of hits to tune against.
const dangerScore = (a: ZoneAggregate) => a.hits + 2 * a.high + a.confirmed - 2 * a.rejected;

export function ZonesPage({ onSelectReview }: { onSelectReview: (mergeRequestId: number) => void }) {
  const [projects, setProjects] = useState<ProjectEntry[] | null>(null);
  const [project, setProject] = useState("");
  const [data, setData] = useState<ProjectZones | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoneFilter, setZoneFilter] = useState<string | null>(null);
  const zonesReqId = useRef(0);

  function loadProjects() {
    setError(null);
    api
      .projects()
      .then((ps) => {
        setProjects(ps);
        if (ps[0]) setProject(String(ps[0].id));
      })
      .catch((err) => setError(String(err)));
  }

  function loadZones(projectId: string) {
    if (!projectId) return;
    const reqId = ++zonesReqId.current;
    setError(null);
    setData(null);
    setZoneFilter(null);
    api
      .zones(Number(projectId))
      .then((res) => {
        if (zonesReqId.current === reqId) setData(res);
      })
      .catch((err) => {
        if (zonesReqId.current === reqId) setError(String(err));
      });
  }

  useEffect(loadProjects, []);
  useEffect(() => {
    loadZones(project);
  }, [project]);

  const aggregates = data ? aggregate(data.hits) : [];
  const danger = aggregates.filter((a) => a.level === "red").sort((x, y) => dangerScore(y) - dangerScore(x));
  const maxDanger = Math.max(1, ...danger.map(dangerScore));
  const redHits = data?.hits.filter((h) => h.level === "red") ?? [];
  const filteredRedHits = zoneFilter ? redHits.filter((h) => h.zone_id === zoneFilter) : redHits;
  const highImpactCount = data?.hits.filter((h) => h.impact === "high").length ?? 0;

  return (
    <div>
      <PageHeader
        title="Zones"
        subtitle="Risk map showing where pull requests land and which sensitive areas trigger high-impact flags."
        actions={
          projects && projects.length > 0 ? (
            <select aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.path_with_namespace}
                </option>
              ))}
            </select>
          ) : undefined
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => (project ? loadZones(project) : loadProjects())} />}

      {!error && projects === null ? (
        <LoadingSkeleton variant="detail" />
      ) : !error && projects && projects.length === 0 ? (
        <EmptyState
          icon={<IconGitBranch size={20} />}
          title="No projects yet"
          description="Run a review or configure a project first to track zone hits."
        />
      ) : !error && !data ? (
        <LoadingSkeleton variant="detail" />
      ) : data ? (
        <>
          {(aggregates.length > 0 || data.flagged.length > 0) && (
            <StatGrid>
              <StatCard label="Zones touched" value={aggregates.length} hint={`${data.hits.length} total hit(s)`} />
              <StatCard label="Red-zone hits" value={redHits.length} tone={redHits.length > 0 ? "red" : "default"} hint={`${danger.length} red zone(s)`} />
              <StatCard label="High impact" value={highImpactCount} tone={highImpactCount > 0 ? "amber" : "default"} hint="Across all zone levels" />
              <StatCard label="Tagged danger-zone" value={data.flagged.length} tone={data.flagged.length > 0 ? "red" : "default"} hint="Human-taught files" />
            </StatGrid>
          )}

          {aggregates.length === 0 ? (
            <EmptyState
              icon={<IconGitBranch size={20} />}
              title="No zone hits recorded for this project yet"
              description={
                <>
                  Run a review with a <code>zones/&lt;slug&gt;.yaml</code> or <code>danger-zone</code> tags in place.
                </>
              }
            />
          ) : (
            <>
              <Card
                title="Where PRs land"
                subtitle="Box size = reviewed MRs touching the zone · color = zone level (click a red zone to filter the log)"
                actions={
                  zoneFilter ? (
                    <Button size="sm" variant="ghost" onClick={() => setZoneFilter(null)}>
                      <IconX size={13} /> Clear filter: <span className="mono">{zoneFilter}</span>
                    </Button>
                  ) : undefined
                }
              >
                <ZoneTreemap
                  items={aggregates.map((a) => ({
                    id: a.zone_id,
                    value: a.hits,
                    level: a.level,
                    meta: `${a.files} file(s)${a.high ? ` · ${a.high} high-impact` : ""}${a.confirmed || a.rejected ? ` · ${a.confirmed}↑/${a.rejected}↓` : ""}`,
                  }))}
                  onSelect={(id) => {
                    const hit = aggregates.find((a) => a.zone_id === id);
                    if (hit?.level === "red") setZoneFilter((prev) => (prev === id ? null : id));
                  }}
                />
              </Card>

              <Card
                title="Danger zones"
                subtitle="Red zones ranked by hits + 2×high-impact + confirmed − 2×rejected flags"
                padded={danger.length === 0}
              >
                {danger.length === 0 ? (
                  <p className="muted" style={{ margin: 0 }}>
                    No red-zone hits yet.
                  </p>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Zone</th>
                          <th className="num">MRs</th>
                          <th className="num">Files</th>
                          <th className="num">High impact</th>
                          <th className="num">Votes</th>
                          <th style={{ width: 150 }}>Danger score</th>
                          <th className="num">Last hit</th>
                        </tr>
                      </thead>
                      <tbody>
                        {danger.map((a) => {
                          const score = dangerScore(a);
                          const pct = Math.max(6, Math.min(100, (Math.max(0, score) / maxDanger) * 100));
                          return (
                            <tr
                              key={a.zone_id}
                              className="row-clickable"
                              onClick={() => setZoneFilter((prev) => (prev === a.zone_id ? null : a.zone_id))}
                              title="Click to filter red-zone log"
                            >
                              <td>
                                <span className="row">
                                  <ZoneLevelBadge level="red" />
                                  <strong className="mono">{a.zone_id}</strong>
                                  {zoneFilter === a.zone_id && <Badge tone="accent">filtered</Badge>}
                                </span>
                              </td>
                              <td className="num">{a.hits}</td>
                              <td className="num">{a.files}</td>
                              <td className="num">
                                {a.high > 0 ? <Badge tone="amber">{a.high}</Badge> : <span className="muted">0</span>}
                              </td>
                              <td className="num">
                                <span className="tabular">
                                  <span className="text-green">{a.confirmed}</span>
                                  <span className="muted"> / </span>
                                  <span className="text-red">{a.rejected}</span>
                                </span>
                              </td>
                              <td>
                                <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
                                  <div className="progress-bar" style={{ flex: 1 }}>
                                    <div className="progress-fill is-over" style={{ width: `${pct}%` }} />
                                  </div>
                                  <span className="tabular mono" style={{ fontSize: 12, minWidth: 24, textAlign: "right" }}>
                                    {score}
                                  </span>
                                </div>
                              </td>
                              <td className="num muted">{new Date(a.lastHitAt).toLocaleDateString()}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>

              <Card
                title={`Red-zone log (${filteredRedHits.length}${zoneFilter ? ` of ${redHits.length}` : ""})`}
                subtitle="Click any review row to inspect findings and vote on the zone verdict"
                padded={filteredRedHits.length === 0}
                actions={
                  zoneFilter ? (
                    <Button size="sm" variant="ghost" onClick={() => setZoneFilter(null)}>
                      <IconX size={13} /> Show all red zones
                    </Button>
                  ) : undefined
                }
              >
                {filteredRedHits.length === 0 ? (
                  <p className="muted" style={{ margin: 0 }}>
                    No red-zone entries{zoneFilter ? ` for ${zoneFilter}` : ""}.
                  </p>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>MR</th>
                          <th>Author</th>
                          <th>Zone</th>
                          <th>Impact</th>
                          <th>Verdict</th>
                          <th className="num">Vote</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredRedHits.map((h) => {
                          const impactTone = h.impact === "high" ? "red" : h.impact === "low" ? "amber" : "neutral";
                          return (
                            <tr key={h.id} className="row-clickable" onClick={() => onSelectReview(h.merge_request_id)}>
                              <td>
                                <span className="mono muted" style={{ marginRight: 6 }}>
                                  !{h.mr_iid}
                                </span>
                                <span>{h.title}</span>
                              </td>
                              <td className="secondary">{h.author_username}</td>
                              <td>
                                <Badge tone="red" mono>
                                  {h.zone_id}
                                </Badge>
                              </td>
                              <td>{h.impact ? <Badge tone={impactTone}>{h.impact}</Badge> : <span className="muted">—</span>}</td>
                              <td className="secondary">{h.verdict ?? "—"}</td>
                              <td className="num">
                                {h.vote === "up" ? (
                                  <span className="text-green" title="Confirmed">
                                    <IconThumbUp size={14} />
                                  </span>
                                ) : h.vote === "down" ? (
                                  <span className="text-red" title="Rejected">
                                    <IconThumbDown size={14} />
                                  </span>
                                ) : (
                                  <span className="muted">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </>
          )}

          {data.flagged.length > 0 && (
            <Card
              title={
                <span className="row">
                  <IconShieldAlert size={15} className="text-red" />
                  <span>Tagged danger-zone ({data.flagged.length})</span>
                </span>
              }
              subtitle={
                <>
                  Findings tagged <code>danger-zone</code>. A future review of this project that changes one of these files treats it as a red zone.
                </>
              }
              padded={false}
            >
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>MR</th>
                      <th>File</th>
                      <th>Issue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.flagged.map((f, i) => (
                      <tr key={`${f.merge_request_id}-${f.file}-${i}`} className="row-clickable" onClick={() => onSelectReview(f.merge_request_id)}>
                        <td className="mono">!{f.mr_iid}</td>
                        <td>
                          <code>{f.file}</code>
                        </td>
                        <td>{f.issue}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      ) : null}
    </div>
  );
}
