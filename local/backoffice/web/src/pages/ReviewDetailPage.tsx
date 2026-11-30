import { useEffect, useState } from "react";
import { api, type CorrectionEntry, type Finding, type ReviewDetail, type ScoreEntry, type SyncResult } from "../api.js";
import { FINDING_TAGS } from "../tags.js";
import { ZoneHitsCard } from "./ZonesPage.js";

function findingKey(f: { file?: string; line?: number; issue: string }): string {
  return `${f.file ?? ""}|${f.line ?? ""}|${f.issue}`;
}

export function ReviewDetailPage({ mergeRequestId, onBack }: { mergeRequestId: number; onBack: () => void }) {
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  // On by default: a finding only has a GitLab thread because someone chose to post it.
  const [syncToGitlab, setSyncToGitlab] = useState(true);
  const [replySync, setReplySync] = useState<{ busy: boolean; message?: string; error?: boolean }>({ busy: false });

  function load() {
    api.reviewDetail(mergeRequestId).then(setDetail).catch((err) => setError(String(err)));
  }

  useEffect(load, [mergeRequestId]);

  if (error) return <p>Error: {error}</p>;
  if (!detail) return <p>Loading…</p>;
  const hasThreads = detail.findings.some((f) => f.has_thread);

  async function handleDeleteReview() {
    if (!confirm(`Delete this whole review — MR !${detail!.mr.mr_iid}? This removes its score(s), corrections, and mined comments.`)) return;
    await api.deleteReview(mergeRequestId);
    onBack();
  }

  async function handleSyncReplies() {
    setReplySync({ busy: true });
    try {
      const r = await api.syncReplies(mergeRequestId);
      setReplySync({ busy: false, message: r.summary });
      load();
    } catch (err) {
      setReplySync({ busy: false, message: err instanceof Error ? err.message : String(err), error: true });
    }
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
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {hasThreads && (
          <button className="btn" onClick={handleSyncReplies} disabled={replySync.busy} title="Get the authors' new and edited replies on the findings you posted">
            {replySync.busy ? "Getting replies…" : "Get latest replies"}
          </button>
        )}
        <button className="btn danger" onClick={handleDeleteReview}>
          Delete entire review
        </button>
      </div>
      {replySync.message && <p style={{ fontSize: 13, color: replySync.error ? "#e57373" : "#8b8f98" }}>{replySync.message}</p>}

      <h3 style={{ marginTop: 24 }}>Scores ({detail.scores.length})</h3>
      {hasThreads && (
        <label style={{ display: "block", fontSize: 13, marginBottom: 8 }}>
          <input type="checkbox" checked={syncToGitlab} onChange={(e) => setSyncToGitlab(e.target.checked)} /> Post votes & tags to the
          finding's GitLab thread{detail.mr.merged_at ? " (MR is merged — participants will be notified)" : ""}
        </label>
      )}
      {detail.scores.map((s) => (
        <ScoreCard
          key={s.id}
          score={s}
          findings={detail.findings}
          syncToGitlab={syncToGitlab}
          onDelete={() => handleDeleteScore(s.id)}
          onFindingChanged={load}
        />
      ))}

      {detail.zoneHits.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>Zones ({detail.zoneHits.length})</h3>
          <ZoneHitsCard hits={detail.zoneHits} onChanged={load} />
        </>
      )}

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

function ScoreCard({
  score,
  findings,
  syncToGitlab,
  onDelete,
  onFindingChanged,
}: {
  score: ScoreEntry;
  findings: Finding[];
  syncToGitlab: boolean;
  onDelete: () => void;
  onFindingChanged: () => void;
}) {
  const findingsByKey = new Map(findings.map((f) => [findingKey(f), f]));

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
      {score.findings.slice(0, 20).map((f, i) => {
        const matched = findingsByKey.get(findingKey(f));
        return (
          <div key={i} className="finding">
            <span className={`sev-${f.severity}`}>[{f.severity}]</span> {f.issue}
            {matched && <FindingThread finding={matched} />}
            {matched && <FindingControls finding={matched} syncToGitlab={syncToGitlab} onChanged={onFindingChanged} />}
          </div>
        );
      })}
    </div>
  );
}

function FindingThread({ finding }: { finding: Finding }) {
  if (finding.replies.length === 0 && finding.nearby.length === 0) return null;
  return (
    <div className="thread">
      {finding.replies.map((r, i) => (
        <div key={`r${i}`} className="thread-note">
          <strong>{r.author_username}</strong>: {r.body}
        </div>
      ))}
      {finding.nearby.map((c, i) => (
        <div key={`n${i}`} className="thread-note nearby" title="Mined human comment near this line — matched by file/line, may be unrelated">
          <strong>{c.author_username}</strong> (nearby): {c.body}
        </div>
      ))}
    </div>
  );
}

function FindingControls({ finding, syncToGitlab, onChanged }: { finding: Finding; syncToGitlab: boolean; onChanged: () => void }) {
  const sync = syncToGitlab && !!finding.has_thread;

  function done(result: SyncResult) {
    if (result.error) alert(`Saved locally, but posting to GitLab failed: ${result.error}`);
    else if (sync && result.synced === undefined) alert("Saved locally, but the dashboard server didn't post to GitLab — restart it (`pnpm dashboard`) to pick up the sync code.");
    onChanged();
  }

  const [voting, setVoting] = useState<"up" | "down" | null>(null);
  const [note, setNote] = useState("");
  const [adjustScore, setAdjustScore] = useState(false);
  const [category, setCategory] = useState(finding.category ?? "");
  const [correctedScore, setCorrectedScore] = useState("");

  async function submitVote() {
    if (!voting) return;
    if (!note.trim()) {
      alert("Note is required");
      return;
    }
    // Blank on a 👎 = server gives back the finding's severity penalty.
    const score = adjustScore && correctedScore.trim() ? Number(correctedScore) : undefined;
    if (adjustScore && voting === "up" && score === undefined) {
      alert("Corrected score is required");
      return;
    }
    if (score !== undefined && (!Number.isFinite(score) || score < 0 || score > 100)) {
      alert("Corrected score must be 0-100");
      return;
    }
    const result = await api.voteFinding(
      finding.id,
      {
        vote: voting,
        note: note.trim(),
        adjustScore,
        category: adjustScore ? category.trim() || null : undefined,
        correctedScore: score,
      },
      sync,
    );
    setVoting(null);
    setNote("");
    setAdjustScore(false);
    setCorrectedScore("");
    done(result);
  }

  async function undoVote() {
    if (!confirm("Undo this vote? Any linked correction/insight will be removed too.")) return;
    done(await api.unvoteFinding(finding.id, sync));
  }

  async function addTag(tag: string) {
    if (!tag) return;
    done(await api.addFindingTag(finding.id, tag, sync));
  }

  async function removeTag(tag: string) {
    done(await api.removeFindingTag(finding.id, tag, sync));
  }

  return (
    <div style={{ marginTop: 4, fontSize: 12 }}>
      {finding.has_thread && !finding.sync_error && (
        <div style={{ color: "#8b8f98" }}>
          {finding.posted ? (
            "✓ decision posted on GitLab thread"
          ) : (
            <>
              GitLab thread — no decision posted yet
              {(finding.vote || finding.tags.length > 0) && (
                <>
                  {" "}
                  <button className="link-btn" onClick={async () => done(await api.resyncFinding(finding.id))}>
                    Post now
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
      {finding.sync_error && (
        <div style={{ color: "#f87171" }}>
          ⚠ Not synced to GitLab: {finding.sync_error}{" "}
          <button className="link-btn" onClick={async () => done(await api.resyncFinding(finding.id))}>
            Retry
          </button>
        </div>
      )}
      {finding.vote ? (
        <div style={{ color: "#8b8f98" }}>
          {finding.vote === "up" ? "👍" : "👎"} {finding.note}{" "}
          <button className="link-btn" onClick={undoVote}>
            Undo
          </button>
        </div>
      ) : voting ? (
        <div style={{ marginTop: 4 }}>
          <div>
            {voting === "up"
              ? "👍 Finding is correct — stays on the author's score and in their memory"
              : "👎 False positive — contributor was right; the reviewer learns to stop flagging this"}
          </div>
          <textarea placeholder={sync ? "Note (required) — posted to the GitLab thread" : "Note (required)"} value={note} onChange={(e) => setNote(e.target.value)} rows={2} style={{ width: "100%" }} />
          <label style={{ display: "block" }}>
            <input type="checkbox" checked={adjustScore} onChange={(e) => setAdjustScore(e.target.checked)} /> adjust contributor's score for
            this MR
          </label>
          {adjustScore && (
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <input placeholder="category" value={category} onChange={(e) => setCategory(e.target.value)} />
              <input
                placeholder={voting === "down" ? "corrected score (blank = refund penalty)" : "corrected score"}
                value={correctedScore}
                onChange={(e) => setCorrectedScore(e.target.value)}
              />
            </div>
          )}
          <button className="btn" onClick={submitVote}>
            Submit
          </button>{" "}
          <button className="link-btn" onClick={() => setVoting(null)}>
            Cancel
          </button>
        </div>
      ) : (
        <span style={{ display: "inline-flex", gap: 6 }}>
          <button className="vote-btn" title="Finding is correct" onClick={() => { setVoting("up"); setAdjustScore(false); }}>
            👍
          </button>
          <button className="vote-btn" title="False positive — contributor was right" onClick={() => { setVoting("down"); setAdjustScore(true); }}>
            👎
          </button>
        </span>
      )}
      <div style={{ marginTop: 4 }}>
        {finding.tags.map((tag) => (
          <span key={tag} className="tag-chip">
            {tag}{" "}
            <button className="link-btn" onClick={() => removeTag(tag)}>
              ×
            </button>
          </span>
        ))}
        <select value="" onChange={(e) => addTag(e.target.value)}>
          <option value="">+ tag</option>
          {FINDING_TAGS.filter((t) => !finding.tags.includes(t)).map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </div>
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
