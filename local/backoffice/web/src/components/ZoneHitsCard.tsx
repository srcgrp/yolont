import { api, type ZoneHit } from "../api.js";
import { IconThumbDown, IconThumbUp } from "./Icons.js";
import { Badge, Card, ZoneLevelBadge, useToast } from "./Ui.js";

/** Per-review zone hits with 👍/👎 on each verdict — votes feed the next review's prompt for that zone. */
export function ZoneHitsCard({ hits, onChanged }: { hits: ZoneHit[]; onChanged: () => void }) {
  const toast = useToast();

  async function vote(hit: ZoneHit, v: "up" | "down") {
    try {
      if (hit.vote === v) {
        await api.unvoteZoneHit(hit.id);
        toast.push(`Vote cleared for ${hit.zone_id}`, "info");
      } else {
        const note = prompt(v === "up" ? "Why is this flag right? (optional)" : "Why is this flag wrong? (optional — taught to the next review)");
        if (note === null) return;
        await api.voteZoneHit(hit.id, v, note);
        toast.push(v === "up" ? `Confirmed ${hit.zone_id} zone flag` : `Marked ${hit.zone_id} flag wrong`, "success");
      }
      onChanged();
    } catch (err) {
      toast.push(err instanceof Error ? err.message : String(err), "error");
    }
  }

  return (
    <Card padded={false}>
      <div className="list-divided">
        {hits.map((h) => {
          const impactTone = h.impact === "high" ? "red" : h.impact === "low" ? "amber" : "neutral";
          return (
            <div key={h.id} className="zone-hit-row">
              <div className="zone-hit-top">
                <div className="zone-hit-meta">
                  <ZoneLevelBadge level={h.level} />
                  <strong className="mono">{h.zone_id}</strong>
                  {h.impact && <Badge tone={impactTone}>impact: {h.impact}</Badge>}
                </div>
                <div className="vote-group">
                  <button
                    type="button"
                    className={`vote-btn ${h.vote === "up" ? "vote-active-up" : ""}`}
                    title="Flag is right"
                    aria-label={`Confirm ${h.zone_id} flag`}
                    aria-pressed={h.vote === "up"}
                    onClick={() => vote(h, "up")}
                  >
                    <IconThumbUp size={14} />
                  </button>
                  <button
                    type="button"
                    className={`vote-btn ${h.vote === "down" ? "vote-active-down" : ""}`}
                    title="Flag is wrong"
                    aria-label={`Reject ${h.zone_id} flag`}
                    aria-pressed={h.vote === "down"}
                    onClick={() => vote(h, "down")}
                  >
                    <IconThumbDown size={14} />
                  </button>
                </div>
              </div>
              {h.verdict && <p className="zone-hit-verdict">{h.verdict}</p>}
              {h.vote_note && <p className="zone-hit-note">Note: {h.vote_note}</p>}
              {h.files.length > 0 && (
                <div className="file-chips">
                  {h.files.map((file) => (
                    <code key={file} className="file-chip">
                      {file}
                    </code>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}
