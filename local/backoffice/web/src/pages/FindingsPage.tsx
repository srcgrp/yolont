import { useEffect, useState } from "react";
import { api, type AuthorKey, type AuthorSummary, type ProjectEntry, type QueryFindingEntry } from "../api.js";
import { FINDING_TAGS } from "../tags.js";

export function FindingsPage({ onSelectReview }: { onSelectReview: (mergeRequestId: number) => void }) {
  const [projects, setProjects] = useState<ProjectEntry[]>([]);
  const [authors, setAuthors] = useState<AuthorSummary[]>([]);
  const [project, setProject] = useState("");
  const [author, setAuthor] = useState("");
  const [tag, setTag] = useState("");
  const [findings, setFindings] = useState<QueryFindingEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.projects().then(setProjects).catch((err) => setError(String(err)));
    api.authors().then(setAuthors).catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    api
      .findings({ project: project ? Number(project) : undefined, author: author ? (JSON.parse(author) as AuthorKey) : undefined, tag: tag || undefined })
      .then(setFindings)
      .catch((err) => setError(String(err)));
  }, [project, author, tag]);

  if (error) return <p>Error: {error}</p>;

  return (
    <div>
      <h2>Findings</h2>
      <div style={{ display: "flex", gap: 12, marginBottom: 16 }}>
        <select value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.path_with_namespace}
            </option>
          ))}
        </select>
        <select value={author} onChange={(e) => setAuthor(e.target.value)}>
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
        <select value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">All tags</option>
          {FINDING_TAGS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </div>

      {!findings ? (
        <p>Loading…</p>
      ) : findings.length === 0 ? (
        <p>No findings match these filters.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>MR</th>
              <th>Author</th>
              <th>Location</th>
              <th>Severity</th>
              <th>Issue</th>
              <th title="Thread replies (+ nearby mined comments)">💬</th>
              <th>Vote</th>
              <th>Tags</th>
            </tr>
          </thead>
          <tbody>
            {findings.map((f) => (
              <tr key={f.id} onClick={() => onSelectReview(f.merge_request_id)} style={{ cursor: "pointer" }}>
                <td>{f.project_path ?? f.project_id}</td>
                <td>!{f.mr_iid}</td>
                <td>{f.author_username}</td>
                <td>
                  {f.file ?? "—"}
                  {f.line ? `:${f.line}` : ""}
                </td>
                <td className={`sev-${f.severity}`}>{f.severity}</td>
                <td>{f.issue}</td>
                <td>
                  {f.replies.length || f.nearby.length ? `${f.replies.length}${f.nearby.length ? ` (+${f.nearby.length})` : ""}` : "—"}
                </td>
                <td>{f.vote ? (f.vote === "up" ? "👍" : "👎") : "—"}</td>
                <td>{f.tags.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
