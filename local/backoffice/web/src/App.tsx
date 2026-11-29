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
  useEffect(() => {
    api.sources().then(setSources, () => {});
  }, []);
  useEffect(() => {
    const on = () => setUnauthorized(true);
    window.addEventListener("ethos-unauthorized", on);
    return () => window.removeEventListener("ethos-unauthorized", on);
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
        <h1>Ethos</h1>
        {sources.length > 0 && (
          <select
            aria-label="Team data source"
            value={source}
            onChange={(e) => {
              setActiveSource(e.target.value);
              setSource(e.target.value);
            }}
          >
            <option value="">All data</option>
            {sources.map((s) => (
              <option key={s.name} value={s.name} title={s.url}>
                {s.name}
              </option>
            ))}
            <option value="_local">Not shared</option>
          </select>
        )}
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
      <main className="main" key={source}>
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
    </div>
  );
}
