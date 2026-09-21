import { useEffect, useState } from "react";
import { api, type AuthorSummary, type CommentVolumeEntry } from "../api.js";

export function AuthorsPage({ onSelectAuthor }: { onSelectAuthor: (username: string) => void }) {
  const [authors, setAuthors] = useState<AuthorSummary[] | null>(null);
  const [volume, setVolume] = useState<CommentVolumeEntry[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api.authors(), api.commentVolume()])
      .then(([a, v]) => {
        setAuthors(a);
        setVolume(v);
      })
      .catch((err) => setError(String(err)));
  }, []);

  if (error) return <p>Error loading authors: {error}</p>;
  if (!authors) return <p>Loading…</p>;
  if (authors.length === 0) {
    return (
      <div>
        <h2>Authors</h2>
        <p>No authors yet. Run a backfill or review first: see local/README.md.</p>
      </div>
    );
  }

  const volumeByAuthor = new Map(volume.map((v) => [v.author_username, v]));

  return (
    <div>
      <h2>Authors</h2>
      <table>
        <thead>
          <tr>
            <th>Author</th>
            <th>Trend</th>
            <th>Last scores</th>
            <th>Projected next</th>
            <th>Human comments</th>
          </tr>
        </thead>
        <tbody>
          {authors.map((a) => {
            const v = volumeByAuthor.get(a.username);
            return (
              <tr key={a.username}>
                <td>
                  <button className="link-btn" onClick={() => onSelectAuthor(a.username)}>
                    {a.username}
                  </button>
                </td>
                <td>
                  <span className={`badge ${a.trend.label}`}>{a.trend.label}</span>
                </td>
                <td>{a.trend.recentScores.join(", ") || "—"}</td>
                <td>{a.trend.projectedNextScore ?? "—"}</td>
                <td>
                  {v ? `${v.comment_count} across ${v.mr_count} MR(s)` : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
