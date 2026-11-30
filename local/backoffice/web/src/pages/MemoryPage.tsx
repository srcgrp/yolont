import { useEffect, useState } from "react";
import { api, type InsightEntry } from "../api.js";

export function MemoryPage() {
  const [insights, setInsights] = useState<InsightEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.insights().then(setInsights).catch((err) => setError(String(err)));
  }, []);

  if (error) return <p>Error: {error}</p>;
  if (!insights) return <p>Loading…</p>;
  if (insights.length === 0) {
    return (
      <div>
        <h2>Memory</h2>
        <p>No distilled insights yet. Run `yolont distill` once you have corrections recorded.</p>
      </div>
    );
  }

  async function handleDelete(id: number) {
    if (!confirm("Delete this insight? It will stop feeding future reviews.")) return;
    await api.deleteInsight(id);
    setInsights((prev) => prev!.filter((i) => i.id !== id));
  }

  return (
    <div>
      <h2>Memory ({insights.length} insight(s))</h2>
      {insights.map((i) => (
        <div key={i.id} className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <div style={{ color: "#8b8f98", fontSize: 12, marginBottom: 6 }}>
              {i.author_username ?? "team-wide"} · {i.host ?? "unknown host"} · {i.project_path ?? "all repos"} · {new Date(i.created_at).toLocaleString()}
            </div>
            <button className="link-btn danger" onClick={() => handleDelete(i.id)}>
              Delete
            </button>
          </div>
          {i.insight_text}
        </div>
      ))}
    </div>
  );
}
