import { useState } from "react";
import { AuthorDetailPage } from "./pages/AuthorDetailPage.js";
import { AuthorsPage } from "./pages/AuthorsPage.js";
import { FindingsPage } from "./pages/FindingsPage.js";
import { MemoryPage } from "./pages/MemoryPage.js";
import { ReviewDetailPage } from "./pages/ReviewDetailPage.js";
import { ReviewsPage } from "./pages/ReviewsPage.js";
import { ZonesPage } from "./pages/ZonesPage.js";

type View =
  | { name: "authors" }
  | { name: "author"; username: string }
  | { name: "memory" }
  | { name: "reviews" }
  | { name: "review"; mergeRequestId: number }
  | { name: "findings" }
  | { name: "zones" };

export function App() {
  const [view, setView] = useState<View>({ name: "authors" });

  return (
    <div className="app">
      <nav className="nav">
        <h1>PR-Score</h1>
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
      </nav>
      <main className="main">
        {view.name === "authors" && <AuthorsPage onSelectAuthor={(username) => setView({ name: "author", username })} />}
        {view.name === "author" && <AuthorDetailPage username={view.username} onBack={() => setView({ name: "authors" })} />}
        {view.name === "reviews" && <ReviewsPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
        {view.name === "review" && (
          <ReviewDetailPage mergeRequestId={view.mergeRequestId} onBack={() => setView({ name: "reviews" })} />
        )}
        {view.name === "memory" && <MemoryPage />}
        {view.name === "zones" && <ZonesPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
        {view.name === "findings" && <FindingsPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
      </main>
    </div>
  );
}
