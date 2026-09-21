import { useEffect, useState } from "react";
import { api, type CorrectionEntry, type ReviewDetail, type ScoreEntry } from "../api.js";

export function ReviewDetailPage({ mergeRequestId, onBack }: { mergeRequestId: number; onBack: () => void }) {
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  function load() {
    api.reviewDetail(mergeRequestId).then(setDetail).catch((err) => setError(String(err)));
  }

  useEffect(load, [mergeRequestId]);

  if (error) return <p>Error: {error}</p>;
  if (!detail) return <p>Loading…</p>;

  async function handleDeleteReview() {
    if (!confirm(`Delete this whole review — MR !${detail!.mr.mr_iid}? This removes its score(s), corrections, and mined comments.`)) return;
    await api.deleteReview(mergeRequestId);
    onBack();
  }

  async function handleDeleteScore(scoreId: number) {
    if (!confirm("Delete this score entry?")) return;
    await api.deleteScore(scoreId);
    load();
  }

  return (
    <div>
      <button className="link-btn" onClick={onBack}>
        ← Review history
      </button>
      <h2>
        {detail.mr.project_path ?? detail.mr.project_id} · MR !{detail.mr.mr_iid} — {detail.mr.title}
      </h2>
      <p style={{ color: "#8b8f98", fontSize: 13 }}>
        Author: {detail.mr.author_username} · sha {detail.mr.sha.slice(0, 8)}
        {detail.mr.merged_at ? ` · merged ${new Date(detail.mr.merged_at).toLocaleString()}` : ""}
      </p>
      <button className="btn danger" onClick={handleDeleteReview}>
        Delete entire review
      </button>

      <h3 style={{ marginTop: 24 }}>Scores ({detail.scores.length})</h3>
      {detail.scores.map((s) => (
        <ScoreCard key={s.id} score={s} onDelete={() => handleDeleteScore(s.id)} />
      ))}

      <h3 style={{ marginTop: 24 }}>Corrections ({detail.corrections.length})</h3>
      {detail.corrections.length === 0 ? (
        <p>None — score was accepted as-is.</p>
      ) : (
        detail.corrections.map((c) => <CorrectionCard key={c.id} correction={c} onChanged={load} />)
      )}

      <h3 style={{ marginTop: 24 }}>Mined human comments ({detail.comments.length})</h3>
      {detail.comments.length === 0 ? (
        <p>None mined for this MR.</p>
      ) : (
        detail.comments.map((c) => (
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
  );
}

function ScoreCard({ score, onDelete }: { score: ScoreEntry; onDelete: () => void }) {
  return (
    <div className="card">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <strong>
          {score.source} — {score.final_score}/100
        </strong>
        <button className="link-btn danger" onClick={onDelete}>
          Delete score
        </button>
      </div>
      <div style={{ color: "#8b8f98", fontSize: 12, marginBottom: 8 }}>
        {new Date(score.scored_at).toLocaleString()}
        {score.model_used ? ` · ${score.model_used}` : ""}
      </div>
      <div style={{ fontSize: 13, marginBottom: 8 }}>
        {Object.entries(score.category_scores).map(([name, val]) => (
          <span key={name} style={{ marginRight: 12 }}>
            {name}: {val}
          </span>
        ))}
      </div>
      {score.findings.slice(0, 20).map((f, i) => (
        <div key={i} className="finding">
          <span className={`sev-${f.severity}`}>[{f.severity}]</span> {f.issue}
        </div>
      ))}
    </div>
  );
}

function CorrectionCard({ correction, onChanged }: { correction: CorrectionEntry; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [category, setCategory] = useState(correction.category ?? "");
  const [correctedScore, setCorrectedScore] = useState(String(correction.corrected_score));
  const [correctedNote, setCorrectedNote] = useState(correction.corrected_note ?? "");
  const [reason, setReason] = useState(correction.reason);

  async function save() {
    const n = Number(correctedScore);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      alert("Corrected score must be 0-100");
      return;
    }
    if (!reason.trim()) {
      alert("Reason is required — it's what feeds future review memory");
      return;
    }
    await api.updateCorrection(correction.id, {
      category: category.trim() || null,
      correctedScore: n,
      correctedNote: correctedNote.trim() || null,
      reason: reason.trim(),
    });
    setEditing(false);
    onChanged();
  }

  async function remove() {
    if (!confirm("Delete this correction? It will stop feeding future review memory for this author.")) return;
    await api.deleteCorrection(correction.id);
    onChanged();
  }

  if (!editing) {
    return (
      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <strong>{correction.category ?? "overall"}</strong>
          <span>
            <button className="link-btn" onClick={() => setEditing(true)}>
              Edit
            </button>{" "}
            <button className="link-btn danger" onClick={remove}>
              Delete
            </button>
          </span>
        </div>
        <div>
          {correction.original_score} → {correction.corrected_score}
        </div>
        <div style={{ fontSize: 13, marginTop: 4 }}>{correction.reason}</div>
        <div style={{ color: "#6b7280", fontSize: 12, marginTop: 4 }}>{new Date(correction.created_at).toLocaleString()}</div>
      </div>
    );
  }

  return (
    <div className="card">
      <label>
        Category (blank = overall)
        <input value={category} onChange={(e) => setCategory(e.target.value)} />
      </label>
      <label>
        Corrected score
        <input value={correctedScore} onChange={(e) => setCorrectedScore(e.target.value)} />
      </label>
      <label>
        Corrected description
        <textarea value={correctedNote} onChange={(e) => setCorrectedNote(e.target.value)} rows={2} />
      </label>
      <label>
        Why (feeds memory)
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} />
      </label>
      <button className="btn" onClick={save}>
        Save
      </button>{" "}
      <button className="link-btn" onClick={() => setEditing(false)}>
        Cancel
      </button>
    </div>
  );
}
