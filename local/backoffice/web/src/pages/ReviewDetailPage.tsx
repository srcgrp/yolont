import { useCallback, useEffect, useState } from "react";
import { api, type CommentEntry, type CorrectionEntry, type Finding, type ReviewDetail, type ScoreEntry, type SyncResult } from "../api.js";
import { CategoryBars } from "../components/Charts.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconEdit,
  IconGitBranch,
  IconMessage,
  IconRefresh,
  IconShieldAlert,
  IconTag,
  IconThumbDown,
  IconThumbUp,
  IconTrash,
  IconUsers,
  IconX,
} from "../components/Icons.js";
import {
  Badge,
  Button,
  Card,
  ErrorBanner,
  LoadingSkeleton,
  PageHeader,
  ScoreBadge,
  SeverityBadge,
  StatCard,
  StatGrid,
  scoreTone,
  useToast,
} from "../components/Ui.js";
import { ZoneHitsCard } from "../components/ZoneHitsCard.js";
import { FINDING_TAGS } from "../tags.js";

function findingKey(f: { file?: string; line?: number; issue: string }): string {
  return `${f.file ?? ""}|${f.line ?? ""}|${f.issue}`;
}

export function ReviewDetailPage({ mergeRequestId, onBack }: { mergeRequestId: number; onBack: () => void }) {
  const toast = useToast();
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  // On by default: a finding only has a GitLab thread because someone chose to post it.
  const [syncToGitlab, setSyncToGitlab] = useState(true);
  const [replySync, setReplySync] = useState<{ busy: boolean; message?: string; error?: boolean }>({ busy: false });
  const [deletingReview, setDeletingReview] = useState(false);

  const load = useCallback(() => {
    setError(null);
    api
      .reviewDetail(mergeRequestId)
      .then(setDetail)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [mergeRequestId]);

  useEffect(() => {
    setDetail(null);
    setReplySync({ busy: false });
    load();
  }, [mergeRequestId, load]);

  if (error) {
    return (
      <div>
        <PageHeader title="Review detail" back={{ label: "Review history", onClick: onBack }} />
        <ErrorBanner message={error} onRetry={load} />
      </div>
    );
  }
  if (!detail) {
    return (
      <div>
        <PageHeader title="Review detail" back={{ label: "Review history", onClick: onBack }} />
        <LoadingSkeleton variant="detail" />
      </div>
    );
  }

  const latestScore = detail.scores[0] ?? null;
  const criticalCount = detail.findings.filter((f) => f.severity === "critical").length;
  const majorCount = detail.findings.filter((f) => f.severity === "major").length;
  const minorCount = detail.findings.filter((f) => f.severity === "minor").length;
  const projectLabel = detail.mr.project_path ?? String(detail.mr.project_id);

  async function handleDeleteReview() {
    if (!confirm(`Delete this whole review — MR !${detail!.mr.mr_iid}? This removes its score(s), corrections, and mined comments.`)) return;
    setDeletingReview(true);
    try {
      await api.deleteReview(mergeRequestId);
      toast.push(`Deleted review for MR !${detail!.mr.mr_iid}`, "info");
      onBack();
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
      setDeletingReview(false);
    }
  }

  async function handleSyncReplies() {
    setReplySync({ busy: true });
    try {
      const r = await api.syncReplies(mergeRequestId);
      setReplySync({ busy: false, message: r.summary });
      toast.push(r.summary, "success");
      load();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setReplySync({ busy: false, message, error: true });
      toast.push(message, "error");
    }
  }

  async function handleDeleteScore(scoreId: number) {
    if (!confirm("Delete this score entry?")) return;
    try {
      await api.deleteScore(scoreId);
      toast.push("Score entry deleted", "info");
      load();
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    }
  }

  const latestTone = latestScore ? scoreTone(latestScore.final_score) : "default";
  const statScoreTone = latestTone === "green" || latestTone === "amber" || latestTone === "red" ? latestTone : "default";

  return (
    <div>
      <PageHeader
        back={{ label: "Review history", onClick: onBack }}
        title={detail.mr.title}
        badge={latestScore ? <ScoreBadge score={latestScore.final_score} size="lg" /> : undefined}
        subtitle={
          <div className="row" style={{ marginTop: 6 }}>
            <Badge tone="accent" mono>
              {projectLabel} · !{detail.mr.mr_iid}
            </Badge>
            <Badge tone="neutral">
              <IconUsers size={12} /> {detail.mr.author_username}
            </Badge>
            <Badge tone="neutral" mono>
              <IconGitBranch size={12} /> {detail.mr.sha.slice(0, 8)}
            </Badge>
            {detail.mr.merged_at && <Badge tone="purple">merged {new Date(detail.mr.merged_at).toLocaleString()}</Badge>}
          </div>
        }
        actions={
          <>
            <Button
              variant="secondary"
              loading={replySync.busy}
              onClick={handleSyncReplies}
              title="Get new and edited replies on Yolont's threads, and every reviewer comment on this MR"
            >
              {!replySync.busy && <IconRefresh size={14} />}
              {replySync.busy ? "Getting replies…" : "Get latest replies"}
            </Button>
            <Button variant="danger" loading={deletingReview} onClick={handleDeleteReview}>
              <IconTrash size={14} /> Delete entire review
            </Button>
          </>
        }
      />

      {replySync.message && (
        <div className={`alert ${replySync.error ? "alert-error" : "alert-info"}`} role={replySync.error ? "alert" : "status"}>
          {replySync.error ? <IconAlertTriangle size={15} /> : <IconCheck size={15} />}
          <span className="alert-text">{replySync.message}</span>
        </div>
      )}

      <StatGrid>
        <StatCard
          label="Latest score"
          value={latestScore ? `${latestScore.final_score}/100` : "—"}
          tone={statScoreTone}
          hint={
            latestScore
              ? `${detail.scores.length} ${detail.scores.length === 1 ? "run" : "runs"} · ${latestScore.source}`
              : "No score entries"
          }
        />
        <StatCard
          label="Findings"
          value={detail.findings.length}
          tone={criticalCount > 0 ? "red" : majorCount > 0 ? "amber" : "default"}
          hint={`${criticalCount} critical · ${majorCount} major · ${minorCount} minor`}
        />
        <StatCard
          label="Corrections"
          value={detail.corrections.length}
          tone={detail.corrections.length > 0 ? "amber" : "default"}
          hint={detail.corrections.length === 0 ? "Score accepted as-is" : "Feeding future review memory"}
        />
        <StatCard
          label="Human comments"
          value={detail.comments.length}
          hint={detail.zoneHits.length > 0 ? `${detail.zoneHits.length} zone ${detail.zoneHits.length === 1 ? "hit" : "hits"}` : "Mined from MR"}
        />
      </StatGrid>

      <div className="row-between" style={{ marginBottom: 10 }}>
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Scores ({detail.scores.length})</h2>
        {detail.findings.some((f) => f.own_thread) && (
          <label className="row" style={{ fontSize: 12.5, cursor: "pointer", color: "var(--text-secondary)" }}>
            <input type="checkbox" checked={syncToGitlab} onChange={(e) => setSyncToGitlab(e.target.checked)} />
            <span>
              Post votes &amp; tags to the finding&apos;s GitLab thread
              {detail.mr.merged_at && <span className="text-amber"> (MR is merged — participants will be notified)</span>}
            </span>
          </label>
        )}
      </div>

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

      <EarlierThreads detail={detail} syncToGitlab={syncToGitlab} onChanged={load} />

      {detail.zoneHits.length > 0 && (
        <div style={{ marginTop: 24 }}>
          <div className="row" style={{ marginBottom: 10 }}>
            <IconShieldAlert size={16} className="text-amber" />
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Zones ({detail.zoneHits.length})</h2>
          </div>
          <ZoneHitsCard hits={detail.zoneHits} onChanged={load} />
        </div>
      )}

      <div style={{ marginTop: 24 }}>
        <h2 style={{ margin: "0 0 10px", fontSize: 16, fontWeight: 600 }}>Corrections ({detail.corrections.length})</h2>
        {detail.corrections.length === 0 ? (
          <Card>
            <p className="muted" style={{ margin: 0 }}>
              None — score was accepted as-is.
            </p>
          </Card>
        ) : (
          detail.corrections.map((c) => <CorrectionCard key={c.id} correction={c} onChanged={load} />)
        )}
      </div>

      <div style={{ marginTop: 24 }}>
        <HumanComments comments={detail.comments} mrAuthor={detail.mr.author_username} onChanged={load} />
      </div>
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
  const [showAll, setShowAll] = useState(false);
  const findingsByKey = new Map(findings.map((f) => [findingKey(f), f]));
  const visibleFindings = showAll ? score.findings : score.findings.slice(0, 20);
  const hasCategories = Object.keys(score.category_scores).length > 0;

  return (
    <Card
      padded={false}
      title={
        <span className="row">
          <ScoreBadge score={score.final_score} size="md" />
          <span>{score.source}</span>
          {score.model_used && (
            <Badge tone="neutral" mono>
              {score.model_used}
            </Badge>
          )}
        </span>
      }
      subtitle={`${new Date(score.scored_at).toLocaleString()} · ${score.findings.length} ${score.findings.length === 1 ? "finding" : "findings"}`}
      actions={
        <Button variant="danger" size="sm" onClick={onDelete}>
          <IconTrash size={13} /> Delete score
        </Button>
      }
    >
      {hasCategories && (
        <div style={{ padding: "14px 18px", borderBottom: score.findings.length > 0 ? "1px solid var(--border)" : undefined }}>
          <CategoryBars scores={score.category_scores} />
        </div>
      )}

      {score.findings.length === 0 ? (
        <div style={{ padding: "14px 18px" }}>
          <p className="muted" style={{ margin: 0 }}>
            No findings recorded for this score entry.
          </p>
        </div>
      ) : (
        <div className="list-divided">
          {visibleFindings.map((f, i) => {
            const matched = findingsByKey.get(findingKey(f));
            const file = f.file ?? matched?.file;
            const line = f.line ?? matched?.line;
            const category = f.category ?? matched?.category;
            const suggestion = f.suggestion ?? matched?.suggestion;
            return (
              <div key={matched?.id ?? i} className="finding-row">
                <div className="row" style={{ marginBottom: 6 }}>
                  <SeverityBadge severity={f.severity} />
                  <TierBadge finding={f} />
                  {category && <Badge tone="neutral">{category}</Badge>}
                  {file && (
                    <code className="file-chip">
                      {file}
                      {line ? `:${line}` : ""}
                    </code>
                  )}
                </div>
                <div style={{ lineHeight: 1.5 }}>{f.issue}</div>
                {suggestion && (
                  <div className="inline-drawer" style={{ marginTop: 8, padding: "8px 12px", fontSize: 12.5 }}>
                    <span className="muted" style={{ fontWeight: 600, marginRight: 6 }}>
                      Suggestion:
                    </span>
                    <span className="secondary">{suggestion}</span>
                  </div>
                )}
                {matched && <FindingThread finding={matched} />}
                {matched && <FindingControls finding={matched} syncToGitlab={syncToGitlab} onChanged={onFindingChanged} />}
              </div>
            );
          })}
          {!showAll && score.findings.length > 20 && (
            <div style={{ padding: "10px 18px", textAlign: "center" }}>
              <Button variant="ghost" size="sm" onClick={() => setShowAll(true)}>
                Show all {score.findings.length} findings
              </Button>
            </div>
          )}
        </div>
      )}
      {score.rejected && score.rejected.length > 0 && (
        <details style={{ padding: "10px 18px", borderTop: "1px solid var(--border)" }}>
          <summary className="secondary" style={{ cursor: "pointer" }}>
            Rejected by verification ({score.rejected.length}) — not scored
          </summary>
          <div className="list-divided" style={{ marginTop: 8 }}>
            {score.rejected.map((r, i) => (
              <div key={i} className="finding-row muted">
                <div className="row" style={{ marginBottom: 4 }}>
                  <SeverityBadge severity={r.severity} />
                  <Badge tone="neutral">{r.category}</Badge>
                  {r.file && (
                    <code className="file-chip">
                      {r.file}
                      {r.line ? `:${r.line}` : ""}
                    </code>
                  )}
                </div>
                <div style={{ textDecoration: "line-through" }}>{r.issue}</div>
                {r.reasons.length > 0 && <div style={{ fontSize: 12.5, marginTop: 4 }}>{r.reasons.join(" · ")}</div>}
              </div>
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}

/** Verification tier: nits cost less; a disputed critical was kept only because it's critical. */
function TierBadge({ finding }: { finding: Pick<Finding, "tier" | "verification"> }) {
  if (finding.verification?.verdict === "disputed") return <Badge tone="red" title="Voters rejected it; kept because it's critical">disputed</Badge>;
  if (finding.tier === "nit") return <Badge tone="neutral" title="Real but minor style/cleanup; penalized less">nit</Badge>;
  return null;
}

/**
 * Comments people left on the MR outside Yolont's threads. A reviewer's (anyone but the MR's
 * author) is highlighted: it's usually something the review missed, so it's one click from memory.
 */
function HumanComments({ comments, mrAuthor, onChanged }: { comments: CommentEntry[]; mrAuthor: string; onChanged: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const missed = comments.filter((c) => c.author_username !== mrAuthor).length;

  async function save(c: CommentEntry) {
    setBusy(true);
    try {
      await api.commentToInsight(c.id, text);
      toast.push(`Added to ${mrAuthor}'s memory`, "success");
      setEditing(null);
      onChanged();
    } catch (e) {
      toast.push(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title={`Human review comments (${comments.length})`}
      subtitle={comments.length > 0 ? `${missed} from reviewers (highlighted): often what the review missed. Add one to ${mrAuthor}'s memory so future reviews look for it.` : undefined}
      padded={comments.length === 0}
    >
      {comments.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          None yet. Get latest replies fetches every comment on the MR.
        </p>
      ) : (
        <div className="list-divided">
          {comments.map((c) => {
            const reviewer = c.author_username !== mrAuthor;
            return (
              <div key={c.id} className={`finding-row${reviewer ? " reviewer-comment" : ""}`}>
                <div className="row-between" style={{ marginBottom: 6 }}>
                  <div className="row">
                    <Badge tone={reviewer ? "amber" : "neutral"}>
                      <IconMessage size={12} /> {c.author_username}
                    </Badge>
                    {reviewer && <Badge tone="amber">reviewer</Badge>}
                    {c.file && (
                      <code className="file-chip">
                        {c.file}
                        {c.line ? `:${c.line}` : ""}
                      </code>
                    )}
                    {c.insight_id && (
                      <Badge tone="green">
                        <IconCheck size={12} /> in memory
                      </Badge>
                    )}
                  </div>
                  <div className="row">
                    {c.created_at && (
                      <span className="muted tabular" style={{ fontSize: 12 }}>
                        {new Date(c.created_at).toLocaleString()}
                      </span>
                    )}
                    {!c.insight_id && editing !== c.id && (
                      <Button
                        size="sm"
                        variant={reviewer ? "primary" : "ghost"}
                        onClick={() => {
                          setEditing(c.id);
                          setText(`${c.file ? `${c.file}${c.line ? `:${c.line}` : ""}: ` : ""}${c.body}`.slice(0, 600));
                        }}
                      >
                        Add to memory
                      </Button>
                    )}
                  </div>
                </div>
                <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.5 }}>{c.body}</div>
                {editing === c.id && (
                  <div className="inline-drawer stack-sm" style={{ marginTop: 10, padding: 12 }}>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      Lesson for {mrAuthor}&apos;s future reviews. Say it as a rule; edit freely ({text.length}/600).
                    </span>
                    <textarea rows={3} value={text} maxLength={600} onChange={(e) => setText(e.target.value)} style={{ width: "100%" }} />
                    <div className="row">
                      <Button size="sm" variant="primary" loading={busy} disabled={!text.trim()} onClick={() => save(c)}>
                        Save to memory
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/** A re-review replaces the score, but threads posted on earlier rounds stay open on the MR and keep getting replies. */
function EarlierThreads({ detail, syncToGitlab, onChanged }: { detail: ReviewDetail; syncToGitlab: boolean; onChanged: () => void }) {
  const current = new Set(detail.scores.flatMap((s) => s.findings.map((f) => findingKey(f))));
  const earlier = detail.findings.filter((f) => f.has_thread && !current.has(findingKey(f)));
  if (earlier.length === 0) return null;
  return (
    <Card padded={false} title={`Threads from earlier rounds (${earlier.length})`} subtitle="Posted on a previous review of this MR; replies still arrive with Get latest replies">
      <div className="list-divided">
        {earlier.map((f) => (
          <div key={f.id} className="finding-row">
            <div className="row" style={{ marginBottom: 6 }}>
              <SeverityBadge severity={f.severity} />
              {f.category && <Badge tone="neutral">{f.category}</Badge>}
              {f.file && (
                <code className="file-chip">
                  {f.file}
                  {f.line ? `:${f.line}` : ""}
                </code>
              )}
            </div>
            <div style={{ lineHeight: 1.5 }}>{f.issue}</div>
            <FindingThread finding={f} />
            <FindingControls finding={f} syncToGitlab={syncToGitlab} onChanged={onChanged} />
          </div>
        ))}
      </div>
    </Card>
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
  const toast = useToast();
  const sync = syncToGitlab && !!finding.own_thread;

  const [voting, setVoting] = useState<"up" | "down" | null>(null);
  const [note, setNote] = useState("");
  const [adjustScore, setAdjustScore] = useState(false);
  const [category, setCategory] = useState(finding.category ?? "");
  const [correctedScore, setCorrectedScore] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function done(result: SyncResult, okMessage?: string) {
    if (result.error) {
      toast.push(`Saved locally, but posting to GitLab failed: ${result.error}`, "warning");
    } else if (sync && result.synced === undefined) {
      toast.push("Saved locally, but the dashboard server didn't post to GitLab — restart it (`pnpm dashboard`) to pick up the sync code.", "warning");
    } else if (okMessage) {
      toast.push(okMessage, "success");
    }
    onChanged();
  }

  function openVote(direction: "up" | "down") {
    setVoting(direction);
    setAdjustScore(direction === "down");
    setCategory(finding.category ?? "");
    setCorrectedScore("");
    setFormError(null);
  }

  async function submitVote() {
    if (!voting) return;
    setFormError(null);
    if (!note.trim()) {
      setFormError("Note is required.");
      return;
    }
    // Blank on a 👎 = server gives back the finding's severity penalty.
    const score = adjustScore && correctedScore.trim() ? Number(correctedScore) : undefined;
    if (adjustScore && voting === "up" && score === undefined) {
      setFormError("Corrected score is required.");
      return;
    }
    if (score !== undefined && (!Number.isFinite(score) || score < 0 || score > 100)) {
      setFormError("Corrected score must be 0-100.");
      return;
    }
    setBusy(true);
    try {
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
      done(result, voting === "up" ? "Confirmed finding" : "Marked finding as false positive");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFormError(message);
      toast.push(message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function undoVote() {
    if (!confirm("Undo this vote? Any linked correction/insight will be removed too.")) return;
    setBusy(true);
    try {
      done(await api.unvoteFinding(finding.id, sync), "Vote removed");
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  async function addTag(tag: string) {
    if (!tag) return;
    setBusy(true);
    try {
      done(await api.addFindingTag(finding.id, tag, sync), `Added tag ${tag}`);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  async function removeTag(tag: string) {
    setBusy(true);
    try {
      done(await api.removeFindingTag(finding.id, tag, sync), `Removed tag ${tag}`);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  async function resync() {
    setBusy(true);
    try {
      done(await api.resyncFinding(finding.id), "Posted decision to GitLab thread");
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  const availableTags = FINDING_TAGS.filter((t) => !finding.tags.includes(t));

  return (
    <div className="stack-sm" style={{ marginTop: 10 }}>
      {finding.own_thread && !finding.sync_error && (
        <div className="row" style={{ fontSize: 12 }}>
          {finding.posted ? (
            <Badge tone="green">
              <IconCheck size={12} /> decision posted on GitLab thread
            </Badge>
          ) : (
            <>
              <span className="muted">GitLab thread — no decision posted yet</span>
              {(finding.vote || finding.tags.length > 0) && (
                <button type="button" className="link-btn" disabled={busy} onClick={resync}>
                  Post now
                </button>
              )}
            </>
          )}
        </div>
      )}

      {finding.sync_error && (
        <div className="row text-red" style={{ fontSize: 12 }}>
          <IconAlertTriangle size={13} />
          <span>Not synced to GitLab: {finding.sync_error}</span>
          <button type="button" className="link-btn" disabled={busy} onClick={resync}>
            Retry
          </button>
        </div>
      )}

      <div className="row-between">
        <div className="row">
          {finding.vote ? (
            <>
              <Badge tone={finding.vote === "up" ? "green" : "red"}>
                {finding.vote === "up" ? <IconThumbUp size={12} /> : <IconThumbDown size={12} />}
                {finding.vote === "up" ? "Confirmed" : "False positive"}
              </Badge>
              {finding.note && (
                <span className="secondary" style={{ fontSize: 12.5 }}>
                  {finding.note}
                </span>
              )}
              <button type="button" className="link-btn" style={{ fontSize: 12 }} disabled={busy} onClick={undoVote}>
                Undo
              </button>
            </>
          ) : !voting ? (
            <div className="vote-group">
              <button
                type="button"
                className="vote-btn"
                title="Finding is correct"
                aria-label="Confirm finding is correct"
                disabled={busy}
                onClick={() => openVote("up")}
              >
                <IconThumbUp size={13} />
                <span>Correct</span>
              </button>
              <button
                type="button"
                className="vote-btn"
                title="False positive — contributor was right"
                aria-label="Mark finding as false positive"
                disabled={busy}
                onClick={() => openVote("down")}
              >
                <IconThumbDown size={13} />
                <span>False positive</span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="row">
          {finding.tags.map((tag) => (
            <span key={tag} className="tag-chip">
              <IconTag size={11} />
              <span>{tag}</span>
              <button
                type="button"
                className="link-btn"
                aria-label={`Remove tag ${tag}`}
                disabled={busy}
                onClick={() => removeTag(tag)}
                style={{ display: "inline-flex", color: "var(--text-muted)" }}
              >
                <IconX size={12} />
              </button>
            </span>
          ))}
          {availableTags.length > 0 && (
            <select
              aria-label="Add tag"
              value=""
              disabled={busy}
              onChange={(e) => addTag(e.target.value)}
              style={{ padding: "3px 8px", fontSize: 12 }}
            >
              <option value="">+ tag</option>
              {availableTags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {!finding.vote && voting && (
        <div className="inline-drawer stack-sm">
          <div className="row" style={{ fontSize: 12.5, fontWeight: 500 }}>
            {voting === "up" ? (
              <>
                <IconThumbUp size={14} className="text-green" />
                <span>Finding is correct — stays on the author&apos;s score and in their memory</span>
              </>
            ) : (
              <>
                <IconThumbDown size={14} className="text-red" />
                <span>False positive — contributor was right; the reviewer learns to stop flagging this</span>
              </>
            )}
          </div>
          <textarea
            placeholder={sync ? "Note (required) — posted to the GitLab thread" : "Note (required)"}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              if (formError) setFormError(null);
            }}
            rows={2}
            style={{ width: "100%" }}
          />
          <label className="row" style={{ fontSize: 12.5, cursor: "pointer", color: "var(--text-secondary)" }}>
            <input type="checkbox" checked={adjustScore} onChange={(e) => setAdjustScore(e.target.checked)} />
            <span>Adjust contributor&apos;s score for this MR</span>
          </label>
          {adjustScore && (
            <div className="field-grid">
              <label className="field">
                <span>Category</span>
                <input placeholder="category (blank = overall)" value={category} onChange={(e) => setCategory(e.target.value)} />
              </label>
              <label className="field">
                <span>Corrected score (0–100)</span>
                <input
                  placeholder={voting === "down" ? "blank = refund penalty" : "required (0-100)"}
                  value={correctedScore}
                  onChange={(e) => {
                    setCorrectedScore(e.target.value);
                    if (formError) setFormError(null);
                  }}
                />
              </label>
            </div>
          )}
          {formError && (
            <div className="row text-red" style={{ fontSize: 12.5 }} role="alert">
              <IconAlertTriangle size={13} />
              <span>{formError}</span>
            </div>
          )}
          <div className="row">
            <Button variant="primary" size="sm" loading={busy} onClick={submitVote}>
              Submit vote
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setVoting(null);
                setFormError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function CorrectionCard({ correction, onChanged }: { correction: CorrectionEntry; onChanged: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [category, setCategory] = useState(correction.category ?? "");
  const [correctedScore, setCorrectedScore] = useState(String(correction.corrected_score));
  const [correctedNote, setCorrectedNote] = useState(correction.corrected_note ?? "");
  const [reason, setReason] = useState(correction.reason);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function startEdit() {
    setCategory(correction.category ?? "");
    setCorrectedScore(String(correction.corrected_score));
    setCorrectedNote(correction.corrected_note ?? "");
    setReason(correction.reason);
    setFormError(null);
    setEditing(true);
  }

  async function save() {
    setFormError(null);
    const n = Number(correctedScore);
    if (!correctedScore.trim() || !Number.isFinite(n) || n < 0 || n > 100) {
      setFormError("Corrected score must be 0-100.");
      return;
    }
    if (!reason.trim()) {
      setFormError("Reason is required — it's what feeds future review memory.");
      return;
    }
    setBusy(true);
    try {
      await api.updateCorrection(correction.id, {
        category: category.trim() || null,
        correctedScore: n,
        correctedNote: correctedNote.trim() || null,
        reason: reason.trim(),
      });
      toast.push("Correction updated", "success");
      setEditing(false);
      onChanged();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFormError(message);
      toast.push(message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm("Delete this correction? It will stop feeding future review memory for this author.")) return;
    setBusy(true);
    try {
      await api.deleteCorrection(correction.id);
      toast.push("Correction deleted", "info");
      onChanged();
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  const delta = correction.corrected_score - correction.original_score;

  if (!editing) {
    return (
      <Card
        title={
          <span className="row">
            <Badge tone="accent">{correction.category ?? "overall"}</Badge>
            <span className="tabular" style={{ fontSize: 13.5 }}>
              {correction.original_score} → <strong>{correction.corrected_score}</strong>
            </span>
            <Badge tone={delta > 0 ? "green" : delta < 0 ? "red" : "neutral"} mono>
              {delta > 0 ? `+${delta}` : String(delta)}
            </Badge>
          </span>
        }
        subtitle={new Date(correction.created_at).toLocaleString()}
        actions={
          <>
            <Button variant="secondary" size="sm" disabled={busy} onClick={startEdit}>
              <IconEdit size={13} /> Edit
            </Button>
            <Button variant="danger" size="sm" loading={busy} onClick={remove}>
              <IconTrash size={13} /> Delete
            </Button>
          </>
        }
      >
        <div className="stack-sm">
          {correction.corrected_note && (
            <div className="inline-drawer" style={{ marginTop: 0, padding: "8px 12px", fontSize: 13 }}>
              <span className="muted" style={{ fontWeight: 600, marginRight: 6 }}>
                Note:
              </span>
              <span>{correction.corrected_note}</span>
            </div>
          )}
          <div style={{ lineHeight: 1.5 }}>{correction.reason}</div>
        </div>
      </Card>
    );
  }

  return (
    <Card title="Edit correction" subtitle={`Original score: ${correction.original_score}`}>
      <div className="stack-sm">
        <div className="field-grid">
          <label className="field">
            <span>Category (blank = overall)</span>
            <input value={category} onChange={(e) => setCategory(e.target.value)} />
          </label>
          <label className="field">
            <span>Corrected score (0–100)</span>
            <input
              value={correctedScore}
              onChange={(e) => {
                setCorrectedScore(e.target.value);
                if (formError) setFormError(null);
              }}
            />
          </label>
        </div>
        <label className="field">
          <span>Corrected description</span>
          <textarea value={correctedNote} onChange={(e) => setCorrectedNote(e.target.value)} rows={2} />
        </label>
        <label className="field">
          <span>Why (feeds memory)</span>
          <textarea
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              if (formError) setFormError(null);
            }}
            rows={2}
          />
        </label>
        {formError && (
          <div className="row text-red" style={{ fontSize: 12.5 }} role="alert">
            <IconAlertTriangle size={13} />
            <span>{formError}</span>
          </div>
        )}
        <div className="row">
          <Button variant="primary" size="sm" loading={busy} onClick={save}>
            Save
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </div>
    </Card>
  );
}
