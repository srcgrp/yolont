import { useEffect, useState } from "react";
import { api, type ReviewSummary } from "../api.js";

export function ReviewsPage({ onSelectReview }: { onSelectReview: (mergeRequestId: number) => void }) {
  const [reviews, setReviews] = useState<ReviewSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [type, setType] = useState("");

  function load() {
    api.reviews().then(setReviews).catch((err) => setError(String(err)));
  }

  useEffect(load, []);

  async function handleDelete(r: ReviewSummary, e: React.MouseEvent) {
    e.stopPropagation();
    if (!confirm(`Delete this whole review — MR !${r.mr_iid} (${r.source})? This removes its score(s), corrections, and mined comments.`)) return;
    await api.deleteReview(r.merge_request_id);
    load();
  }

  if (error) return <p>Error: {error}</p>;
  if (!reviews) return <p>Loading…</p>;
  if (reviews.length === 0) {
    return (
      <div>
        <h2>Review history</h2>
        <p>No reviews scored yet. Run `yolont review` or `yolont backfill --with-llm` first.</p>
      </div>
    );
  }

  const types = [...new Set(reviews.map((r) => r.change_type ?? "unclassified"))].sort();
  const shown = type ? reviews.filter((r) => (r.change_type ?? "unclassified") === type) : reviews;
  const avg = shown.length ? Math.round(shown.reduce((n, r) => n + r.final_score, 0) / shown.length) : 0;

  return (
    <div>
      <h2>Review history ({shown.length})</h2>
      <p>
        <label>
          Change type{" "}
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>{" "}
        {type && <span>average score {avg}/100</span>}
      </p>
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>MR</th>
            <th>Author</th>
            <th>Type</th>
            <th>Source</th>
            <th>Score</th>
            <th>Corrections</th>
            <th>Scored at</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.score_id} onClick={() => onSelectReview(r.merge_request_id)} style={{ cursor: "pointer" }}>
              <td>{r.project_path ?? r.project_id}</td>
              <td>
                !{r.mr_iid} — {r.title}
              </td>
              <td>{r.author_username}</td>
              <td>{r.change_type ?? "—"}</td>
              <td>{r.source}</td>
              <td>{r.final_score}/100</td>
              <td>{r.correction_count}</td>
              <td>{new Date(r.scored_at).toLocaleString()}</td>
              <td>
                <button className="link-btn danger" onClick={(e) => handleDelete(r, e)}>
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
