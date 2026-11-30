import { useEffect, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api, type AuthorDetail, type AuthorKey } from "../api.js";

export function AuthorDetailPage({ author, onBack }: { author: AuthorKey; onBack: () => void }) {
  const { username, host } = author;
  const [detail, setDetail] = useState<AuthorDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDetail(null);
    api.authorDetail({ host, username }).then(setDetail).catch((err) => setError(String(err)));
  }, [host, username]);

  if (error) return <p>Error: {error}</p>;
  if (!detail) return <p>Loading…</p>;

  const chartData = detail.scores.map((s, i) => ({ index: i, mr: `!${s.mr_iid}`, score: s.final_score }));

  return (
    <div>
      <button className="link-btn" onClick={onBack}>
        ← Authors
      </button>
      <h2>
        {username} <small style={{ opacity: 0.6 }}>{host}</small>
      </h2>

      <div className="card">
        <h3>Score history</h3>
        {chartData.length < 2 ? (
          <p>Not enough scores yet for a trend chart ({chartData.length}).</p>
        ) : (
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="#262a33" />
              <XAxis dataKey="mr" stroke="#8b8f98" fontSize={12} />
              <YAxis domain={[0, 100]} stroke="#8b8f98" fontSize={12} />
              <Tooltip contentStyle={{ background: "#171a20", border: "1px solid #262a33" }} />
              <Line type="monotone" dataKey="score" stroke="#6ea8fe" strokeWidth={2} dot={{ r: 3 }} />
            </LineChart>
          </ResponsiveContainer>
        )}
        <p>
          Trend: <span className={`badge ${detail.trend.label}`}>{detail.trend.label}</span>{" "}
          {detail.trend.projectedNextScore != null && <>— projected next: {detail.trend.projectedNextScore}/100</>}
        </p>
      </div>

      <div className="card">
        <h3>Corrections ({detail.corrections.length})</h3>
        {detail.corrections.length === 0 ? (
          <p>None yet.</p>
        ) : (
          detail.corrections.map((c) => (
            <div key={c.id} className="finding">
              <strong>{c.category ?? "overall"}</strong>: {c.original_score} → {c.corrected_score} — {c.reason}
              <div style={{ color: "#6b7280", fontSize: 12 }}>
                {c.project_path} · MR !{c.mr_iid} · {new Date(c.created_at).toLocaleString()}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="card">
        <h3>Insights ({detail.insights.length})</h3>
        {detail.insights.length === 0 ? (
          <p>None yet — run `yolont distill --author {username} --host {host}` once corrections exist.</p>
        ) : (
          detail.insights.map((i) => (
            <div key={i.id} className="finding">
              {i.insight_text}
              <div style={{ color: "#6b7280", fontSize: 12 }}>{i.project_path ?? "all repos"}</div>
            </div>
          ))
        )}
      </div>

      <div className="card">
        <h3>Human review comments ({detail.comments.length})</h3>
        {detail.comments.length === 0 ? (
          <p>None mined yet.</p>
        ) : (
          detail.comments.slice(0, 30).map((c) => (
            <div key={c.id} className="finding">
              {c.file && (
                <span style={{ color: "#8b8f98" }}>
                  {c.file}
                  {c.line ? `:${c.line}` : ""}{" "}
                </span>
              )}
              {c.body}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
