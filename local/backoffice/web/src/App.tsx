import { useEffect, useState } from "react";
import { api, setActiveSource, type AuthorKey } from "./api.js";
import { AuthorDetailPage } from "./pages/AuthorDetailPage.js";
import { AuthorsPage } from "./pages/AuthorsPage.js";
import { FindingsPage } from "./pages/FindingsPage.js";
import { MemoryPage } from "./pages/MemoryPage.js";
import { ReviewDetailPage } from "./pages/ReviewDetailPage.js";
import { ReviewsPage } from "./pages/ReviewsPage.js";
import { ProjectsPage } from "./pages/ProjectsPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { ZonesPage } from "./pages/ZonesPage.js";

type View =
  | { name: "authors" }
  | { name: "author"; author: AuthorKey }
  | { name: "memory" }
  | { name: "reviews" }
  | { name: "review"; mergeRequestId: number }
  | { name: "findings" }
  | { name: "zones" }
  | { name: "projects" }
  | { name: "settings" };

export function App() {
  const [view, setView] = useState<View>({ name: "authors" });
  const [unauthorized, setUnauthorized] = useState(false);
  const [sources, setSources] = useState<{ name: string; url: string }[]>([]);
  const [source, setSource] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState(false);
  // Memory repos switch, they don't mix: the panel shows one at a time (first by default).
  useEffect(() => {
    api
      .sources()
      .then((list) => {
        setSources(list);
        if (list[0]) {
          setActiveSource(list[0].name);
          setSource(list[0].name);
        }
      }, () => {})
      .finally(() => setLoaded(true));
  }, []);
  useEffect(() => {
    const on = () => setUnauthorized(true);
    window.addEventListener("yolont-unauthorized", on);
    return () => window.removeEventListener("yolont-unauthorized", on);
  }, []);
  if (unauthorized) {
    return (
      <div className="main">
        <h2>Access token needed</h2>
        <p>Open the panel with the URL printed in the terminal (it carries a token that changes on every start).</p>
      </div>
    );
  }

  return (
    <div className="app">
      <nav className="nav">
        <h1>Yolont</h1>
        {sources.length > 0 && (
          <select
            aria-label="Memory repo"
            value={source}
            onChange={(e) => {
              setActiveSource(e.target.value);
              setSource(e.target.value);
            }}
          >
            {sources.map((s) => (
              <option key={s.name} value={s.name} title={s.url}>
                {s.name}
              </option>
            ))}
            <option value="_local">No memory repo (mine only)</option>
          </select>
        )}
        {sources.length > 0 && <TeamSyncButton onSynced={() => setRefresh((n) => n + 1)} />}
        <button className={view.name === "authors" || view.name === "author" ? "active" : ""} onClick={() => setView({ name: "authors" })}>
          Authors
        </button>
        <button className={view.name === "reviews" || view.name === "review" ? "active" : ""} onClick={() => setView({ name: "reviews" })}>
          Reviews
        </button>
        <button className={view.name === "memory" ? "active" : ""} onClick={() => setView({ name: "memory" })}>
          Memory
        </button>
        <button className={view.name === "findings" ? "active" : ""} onClick={() => setView({ name: "findings" })}>
          Findings
        </button>
        <button className={view.name === "zones" ? "active" : ""} onClick={() => setView({ name: "zones" })}>
          Zones
        </button>
        <hr style={{ borderColor: "#2a2d35", width: "100%" }} />
        <button className={view.name === "projects" ? "active" : ""} onClick={() => setView({ name: "projects" })}>
          Projects
        </button>
        <button className={view.name === "settings" ? "active" : ""} onClick={() => setView({ name: "settings" })}>
          Settings
        </button>
      </nav>
      {loaded && (
      <main className="main" key={`${source}:${refresh}`}>
        {view.name === "authors" && <AuthorsPage onSelectAuthor={(author) => setView({ name: "author", author })} />}
        {view.name === "author" && <AuthorDetailPage author={view.author} onBack={() => setView({ name: "authors" })} />}
        {view.name === "reviews" && <ReviewsPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
        {view.name === "review" && (
          <ReviewDetailPage mergeRequestId={view.mergeRequestId} onBack={() => setView({ name: "reviews" })} />
        )}
        {view.name === "memory" && <MemoryPage />}
        {view.name === "zones" && <ZonesPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
        {view.name === "projects" && <ProjectsPage onOpenSettings={() => setView({ name: "settings" })} />}
        {view.name === "settings" && <SettingsPage />}
        {view.name === "findings" && <FindingsPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
      </main>
      )}
    </div>
  );
}

/** "Sync team data · 3 to send": counted locally (refreshed every 30 s); a click sends and gets every repo. */
function TeamSyncButton({ onSynced }: { onSynced: () => void }) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.syncStatus>>>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const load = () => api.syncStatus().then(setStatus, () => {});
  useEffect(() => {
    void load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);
  const toSend = status.reduce((n, s) => n + (s.toSend ?? 0), 0);
  const waiting = status.reduce((n, s) => n + (s.waiting ?? 0), 0);
  const last = status.map((s) => s.last).filter((l) => l !== null);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <button
        disabled={busy}
        title={last.map((l) => `${new Date(l.at).toLocaleTimeString()} ${l.summary}`).join("\n") || undefined}
        onClick={async () => {
          setBusy(true);
          setMessage(null);
          try {
            const runs = await api.syncNow();
            const failed = runs.filter((r) => r.error);
            setMessage(failed.length ? failed.map((r) => r.summary).join("\n") : "Synced");
            onSynced();
          } catch (err) {
            setMessage((err as Error).message);
          } finally {
            setBusy(false);
            void load();
          }
        }}
      >
        {busy ? "Syncing…" : `Sync memory repos${toSend ? ` · ${toSend} to send` : waiting ? ` · ${waiting} waiting for merge` : ""}`}
      </button>
      {message && <small style={{ whiteSpace: "pre-wrap", color: message === "Synced" ? undefined : "#e5a50a" }}>{message}</small>}
    </div>
  );
}
