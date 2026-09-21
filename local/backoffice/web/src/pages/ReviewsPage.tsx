import { useEffect, useState } from "react";
import { api, type ReviewSummary } from "../api.js";

export function ReviewsPage({ onSelectReview }: { onSelectReview: (mergeRequestId: number) => void }) {
  const [reviews, setReviews] = useState<ReviewSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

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
        <p>No reviews scored yet. Run `cli.ts review` or `cli.ts backfill --with-llm` first.</p>
      </div>
    );
  }

  return (
    <div>
      <h2>Review history ({reviews.length})</h2>
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>MR</th>
            <th>Author</th>
            <th>Source</th>
            <th>Score</th>
            <th>Corrections</th>
            <th>Scored at</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {reviews.map((r) => (
            <tr key={r.score_id} onClick={() => onSelectReview(r.merge_request_id)} style={{ cursor: "pointer" }}>
              <td>{r.project_path ?? r.project_id}</td>
              <td>
                !{r.mr_iid} — {r.title}
              </td>
              <td>{r.author_username}</td>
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
