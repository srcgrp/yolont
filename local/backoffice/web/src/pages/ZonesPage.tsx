import { useEffect, useState } from "react";
import { ResponsiveContainer, Tooltip, Treemap } from "recharts";
import { api, type ProjectEntry, type ProjectZones, type ZoneHit, type ZoneLevel } from "../api.js";

export const LEVEL_FILL: Record<ZoneLevel, string> = { red: "#7f1d1d", amber: "#78350f", green: "#14532d" };
const LEVEL_EMOJI: Record<ZoneLevel, string> = { red: "🔴", amber: "🟡", green: "🟢" };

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
  const [projects, setProjects] = useState<ProjectEntry[]>([]);
  const [project, setProject] = useState("");
  const [data, setData] = useState<ProjectZones | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .projects()
      .then((ps) => {
        setProjects(ps);
        if (ps[0]) setProject(String(ps[0].id));
      })
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    if (!project) return;
    setData(null);
    api.zones(Number(project)).then(setData).catch((err) => setError(String(err)));
  }, [project]);

  if (error) return <p>Error: {error}</p>;

  const aggregates = data ? aggregate(data.hits) : [];
  const danger = aggregates.filter((a) => a.level === "red").sort((x, y) => dangerScore(y) - dangerScore(x));
  const redHits = data?.hits.filter((h) => h.level === "red") ?? [];

  return (
    <div>
      <h2>Performance zones</h2>
      <select value={project} onChange={(e) => setProject(e.target.value)} style={{ marginBottom: 16 }}>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.path_with_namespace}
          </option>
        ))}
      </select>

      {!data ? (
        <p>{project ? "Loading…" : "No projects yet."}</p>
      ) : aggregates.length === 0 ? (
        <p>No zone hits recorded for this project yet — run a review with a zones/&lt;slug&gt;.yaml or danger-zone tags in place.</p>
      ) : (
        <>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Where PRs land</h3>
            <p style={{ color: "#8b8f98", fontSize: 13, marginTop: 0 }}>Box size = reviewed MRs touching the zone · color = zone level</p>
            <ResponsiveContainer width="100%" height={320}>
              <Treemap
                data={aggregates.map((a) => ({ name: a.zone_id, size: a.hits, level: a.level }))}
                dataKey="size"
                isAnimationActive={false}
                content={(node) => {
                  if (node.depth !== 1) return <g />;
                  return (
                    <g>
                      <rect x={node.x} y={node.y} width={node.width} height={node.height} fill={LEVEL_FILL[node.level as ZoneLevel]} stroke="#0f1115" strokeWidth={2} />
                      {node.width > 60 && node.height > 30 && (
                        <text x={node.x + 8} y={node.y + 20} fill="#e6e6e6" fontSize={13}>
                          {node.name} · {node.value}
                        </text>
                      )}
                    </g>
                  );
                }}
              >
                <Tooltip formatter={(value) => [`${value} MR(s)`, "hits"]} />
              </Treemap>
            </ResponsiveContainer>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>Danger zones</h3>
            <p style={{ color: "#8b8f98", fontSize: 13, marginTop: 0 }}>
              Red zones ranked by hits + 2×high-impact + confirmed − 2×rejected flags
            </p>
            {danger.length === 0 ? (
              <p>No red-zone hits yet.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Zone</th>
                    <th>MRs</th>
                    <th>Files</th>
                    <th>High impact</th>
                    <th>👍 / 👎</th>
                    <th>Last hit</th>
                  </tr>
                </thead>
                <tbody>
                  {danger.map((a) => (
                    <tr key={a.zone_id}>
                      <td>🔴 {a.zone_id}</td>
                      <td>{a.hits}</td>
                      <td>{a.files}</td>
                      <td>{a.high}</td>
                      <td>
                        {a.confirmed} / {a.rejected}
                      </td>
                      <td>{new Date(a.lastHitAt).toLocaleDateString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>Red-zone log ({redHits.length})</h3>
            <table>
              <thead>
                <tr>
                  <th>MR</th>
                  <th>Author</th>
                  <th>Zone</th>
                  <th>Impact</th>
                  <th>Verdict</th>
                  <th>Vote</th>
                </tr>
              </thead>
              <tbody>
                {redHits.map((h) => (
                  <tr key={h.id} onClick={() => onSelectReview(h.merge_request_id)} style={{ cursor: "pointer" }}>
                    <td>
                      !{h.mr_iid} {h.title}
                    </td>
                    <td>{h.author_username}</td>
                    <td>{h.zone_id}</td>
                    <td>{h.impact ?? "—"}</td>
                    <td>{h.verdict ?? "—"}</td>
                    <td>{h.vote ? (h.vote === "up" ? "👍" : "👎") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {data && data.flagged.length > 0 && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Tagged danger-zone ({data.flagged.length})</h3>
          <p style={{ color: "#8b8f98", fontSize: 13, marginTop: 0 }}>
            Findings tagged <code>danger-zone</code>. A future review of this project that changes one of these files treats it as a red zone.
          </p>
          <table>
            <tbody>
              {data.flagged.map((f, i) => (
                <tr key={i} onClick={() => onSelectReview(f.merge_request_id)} style={{ cursor: "pointer" }}>
                  <td>!{f.mr_iid}</td>
                  <td>
                    <code>{f.file}</code>
                  </td>
                  <td>{f.issue}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Per-review zone hits with a 👍/👎 on each verdict — votes feed the next review's prompt for that zone. */
export function ZoneHitsCard({ hits, onChanged }: { hits: ZoneHit[]; onChanged: () => void }) {
  async function vote(hit: ZoneHit, v: "up" | "down") {
    if (hit.vote === v) {
      await api.unvoteZoneHit(hit.id);
    } else {
      const note = prompt(v === "up" ? "Why is this flag right? (optional)" : "Why is this flag wrong? (optional — taught to the next review)");
      if (note === null) return;
      await api.voteZoneHit(hit.id, v, note);
    }
    onChanged();
  }

  return (
    <div className="card">
      {hits.map((h) => (
        <div key={h.id} style={{ marginBottom: 12 }}>
          <div>
            {LEVEL_EMOJI[h.level]} <strong>{h.zone_id}</strong> ({h.level}){h.impact ? ` — impact ${h.impact}` : ""}
            <button className="vote-btn" title="Flag is right" style={{ marginLeft: 8, opacity: h.vote === "down" ? 0.4 : 1 }} onClick={() => vote(h, "up")}>
              👍
            </button>
            <button className="vote-btn" title="Flag is wrong" style={{ opacity: h.vote === "up" ? 0.4 : 1 }} onClick={() => vote(h, "down")}>
              👎
            </button>
          </div>
          {h.verdict && <div style={{ fontSize: 14 }}>{h.verdict}</div>}
          {h.vote_note && <div style={{ fontSize: 13, color: "#8b8f98" }}>note: {h.vote_note}</div>}
          <div style={{ fontSize: 12, color: "#8b8f98" }}>{h.files.join(", ")}</div>
        </div>
      ))}
    </div>
  );
}
