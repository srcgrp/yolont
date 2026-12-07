import { useEffect, useState, type ReactNode } from "react";
import { api, setActiveSource, type AuthorKey } from "./api.js";
import {
  IconBrain,
  IconChevronRight,
  IconFolder,
  IconGitBranch,
  IconGitPullRequest,
  IconLock,
  IconMenu,
  IconMoon,
  IconRefresh,
  IconSettings,
  IconShieldAlert,
  IconSun,
  IconUsers,
  IconX,
  YolontLogo,
} from "./components/Icons.js";
import { Badge, LoadingSkeleton, ToastProvider, useToast } from "./components/Ui.js";
import { AuthorDetailPage } from "./pages/AuthorDetailPage.js";
import { AuthorsPage } from "./pages/AuthorsPage.js";
import { FindingsPage } from "./pages/FindingsPage.js";
import { MemoryPage } from "./pages/MemoryPage.js";
import { ProjectsPage } from "./pages/ProjectsPage.js";
import { ReviewDetailPage } from "./pages/ReviewDetailPage.js";
import { ReviewsPage } from "./pages/ReviewsPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { ZonesPage } from "./pages/ZonesPage.js";

type TopViewName = "authors" | "reviews" | "findings" | "zones" | "memory" | "projects" | "settings";

type View =
  | { name: TopViewName }
  | { name: "author"; author: AuthorKey }
  | { name: "review"; mergeRequestId: number };

interface NavItem {
  id: TopViewName;
  label: string;
  keyHint: string;
  icon: ReactNode;
}

const REVIEW_NAV: NavItem[] = [
  { id: "authors", label: "Authors", keyHint: "1", icon: <IconUsers size={16} /> },
  { id: "reviews", label: "Reviews", keyHint: "2", icon: <IconGitPullRequest size={16} /> },
  { id: "findings", label: "Findings", keyHint: "3", icon: <IconShieldAlert size={16} /> },
  { id: "zones", label: "Zones", keyHint: "4", icon: <IconGitBranch size={16} /> },
  { id: "memory", label: "Memory", keyHint: "5", icon: <IconBrain size={16} /> },
];

const CONFIG_NAV: NavItem[] = [
  { id: "projects", label: "Projects", keyHint: "6", icon: <IconFolder size={16} /> },
  { id: "settings", label: "Settings", keyHint: "7", icon: <IconSettings size={16} /> },
];

const ALL_NAV = [...REVIEW_NAV, ...CONFIG_NAV];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function getInitialTheme(): "dark" | "light" {
  const attr = document.documentElement.dataset.theme;
  if (attr === "light" || attr === "dark") return attr;
  try {
    const saved = localStorage.getItem("yolont-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* ignore storage failures */
  }
  return "dark";
}

function viewBreadcrumb(view: View): { section: string; detail?: string } {
  switch (view.name) {
    case "authors":
      return { section: "Authors" };
    case "author":
      return { section: "Authors", detail: `${view.author.username} · ${view.author.host}` };
    case "reviews":
      return { section: "Reviews" };
    case "review":
      return { section: "Reviews", detail: "Review detail" };
    case "findings":
      return { section: "Findings" };
    case "zones":
      return { section: "Zones" };
    case "memory":
      return { section: "Memory" };
    case "projects":
      return { section: "Projects" };
    case "settings":
      return { section: "Settings" };
  }
}

export function App() {
  return (
    <ToastProvider>
      <AppShell />
    </ToastProvider>
  );
}

function AppShell() {
  const [view, setView] = useState<View>({ name: "authors" });
  const [unauthorized, setUnauthorized] = useState(false);
  const [sources, setSources] = useState<{ name: string; url: string }[]>([]);
  const [source, setSource] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(getInitialTheme);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Memory repos switch, they don't mix: the panel shows one at a time (first by default).
  useEffect(() => {
    api
      .sources()
      .then(
        (list) => {
          setSources(list);
          if (list[0]) {
            setActiveSource(list[0].name);
            setSource(list[0].name);
          }
        },
        () => {},
      )
      .finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    const on = () => setUnauthorized(true);
    window.addEventListener("yolont-unauthorized", on);
    return () => window.removeEventListener("yolont-unauthorized", on);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("yolont-theme", theme);
    } catch {
      /* ignore storage failures */
    }
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      if (e.key === "Escape") {
        if (drawerOpen) {
          setDrawerOpen(false);
        } else if (view.name === "author") {
          setView({ name: "authors" });
        } else if (view.name === "review") {
          setView({ name: "reviews" });
        }
        return;
      }
      const match = ALL_NAV.find((n) => n.keyHint === e.key);
      if (match) {
        setView({ name: match.id });
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, view.name]);

  if (unauthorized) {
    return (
      <div className="auth-gate">
        <div className="auth-card">
          <div className="auth-icon">
            <IconLock size={22} />
          </div>
          <h1>Access token needed</h1>
          <p>Open the panel with the URL printed in the terminal (it carries a token that changes on every start).</p>
          <code className="auth-cmd">yolont panel</code>
        </div>
      </div>
    );
  }

  function isActive(id: TopViewName) {
    if (id === "authors") return view.name === "authors" || view.name === "author";
    if (id === "reviews") return view.name === "reviews" || view.name === "review";
    return view.name === id;
  }

  function navigate(id: TopViewName) {
    setView({ name: id });
    setDrawerOpen(false);
  }

  const crumb = viewBreadcrumb(view);
  const activeSourceLabel = source === "_local" ? "Mine only (local)" : source;

  return (
    <div className="app">
      {drawerOpen && <div className="sidebar-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />}

      <aside className={`sidebar ${drawerOpen ? "sidebar-open" : ""}`} aria-label="Primary navigation">
        <div className="sidebar-brand">
          <button type="button" className="brand-btn" onClick={() => navigate("authors")}>
            <YolontLogo size={24} />
            <span className="brand-name">Yolont</span>
            <span className="brand-pill">local</span>
          </button>
          <button type="button" className="icon-btn mobile-only" aria-label="Close navigation" onClick={() => setDrawerOpen(false)}>
            <IconX size={16} />
          </button>
        </div>

        {sources.length > 0 && (
          <div className="sidebar-workspace">
            <label className="workspace-label" htmlFor="memory-repo-select">
              Memory repo
            </label>
            <select
              id="memory-repo-select"
              aria-label="Memory repo"
              className="workspace-select"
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
            <TeamSyncButton onSynced={() => setRefresh((n) => n + 1)} />
          </div>
        )}

        <nav className="sidebar-nav">
          <div className="nav-group">
            <div className="nav-group-label">Reviewing</div>
            {REVIEW_NAV.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${isActive(item.id) ? "active" : ""}`}
                aria-current={isActive(item.id) ? "page" : undefined}
                onClick={() => navigate(item.id)}
              >
                <span className="nav-item-icon">{item.icon}</span>
                <span className="nav-item-label">{item.label}</span>
                <kbd className="nav-kbd">{item.keyHint}</kbd>
              </button>
            ))}
          </div>

          <div className="nav-group">
            <div className="nav-group-label">Configure</div>
            {CONFIG_NAV.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${isActive(item.id) ? "active" : ""}`}
                aria-current={isActive(item.id) ? "page" : undefined}
                onClick={() => navigate(item.id)}
              >
                <span className="nav-item-icon">{item.icon}</span>
                <span className="nav-item-label">{item.label}</span>
                <kbd className="nav-kbd">{item.keyHint}</kbd>
              </button>
            ))}
          </div>
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          >
            {theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
            <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
          </button>
        </div>
      </aside>

      <div className="content-col">
        <div className="topbar">
          <div className="topbar-left">
            <button type="button" className="icon-btn mobile-only" aria-label="Open navigation" onClick={() => setDrawerOpen(true)}>
              <IconMenu size={18} />
            </button>
            <div className="breadcrumb">
              <span className={crumb.detail ? "breadcrumb-parent" : "breadcrumb-current"}>{crumb.section}</span>
              {crumb.detail && (
                <>
                  <IconChevronRight size={14} className="breadcrumb-sep" />
                  <span className="breadcrumb-current mono">{crumb.detail}</span>
                </>
              )}
            </div>
          </div>
          <div className="topbar-right">
            {sources.length > 0 && activeSourceLabel && (
              <Badge tone={source === "_local" ? "neutral" : "accent"} dot>
                {activeSourceLabel}
              </Badge>
            )}
          </div>
        </div>

        <main className="main" key={`${source}:${refresh}`}>
          <div className="main-inner">
            {!loaded ? (
              <LoadingSkeleton rows={6} variant="table" />
            ) : (
              <>
                {view.name === "authors" && <AuthorsPage onSelectAuthor={(author) => setView({ name: "author", author })} />}
                {view.name === "author" && <AuthorDetailPage author={view.author} onBack={() => setView({ name: "authors" })} />}
                {view.name === "reviews" && <ReviewsPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
                {view.name === "review" && <ReviewDetailPage mergeRequestId={view.mergeRequestId} onBack={() => setView({ name: "reviews" })} />}
                {view.name === "memory" && <MemoryPage />}
                {view.name === "zones" && <ZonesPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
                {view.name === "projects" && <ProjectsPage onOpenSettings={() => setView({ name: "settings" })} />}
                {view.name === "settings" && <SettingsPage />}
                {view.name === "findings" && <FindingsPage onSelectReview={(mergeRequestId) => setView({ name: "review", mergeRequestId })} />}
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

/** "Sync memory repos · 3 to send": counted locally (refreshed every 30 s); a click sends and gets every repo. */
function TeamSyncButton({ onSynced }: { onSynced: () => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.syncStatus>>>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  const load = () => api.syncStatus().then(setStatus, () => {});
  useEffect(() => {
    void load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, []);

  const toSend = status.reduce((n, s) => n + (s.toSend ?? 0), 0);
  const waiting = status.reduce((n, s) => n + (s.waiting ?? 0), 0);
  const last = status.map((s) => s.last).filter((l) => l !== null);
  const label = busy
    ? "Syncing…"
    : `Sync memory repos${toSend ? ` · ${toSend} to send` : waiting ? ` · ${waiting} waiting for merge` : ""}`;

  return (
    <div className="sync-box">
      <button
        type="button"
        className={`sync-btn ${toSend > 0 ? "sync-pending" : waiting > 0 ? "sync-waiting" : ""}`}
        disabled={busy}
        title={last.map((l) => `${new Date(l.at).toLocaleTimeString()} ${l.summary}`).join("\n") || undefined}
        onClick={async () => {
          setBusy(true);
          setMessage(null);
          setIsError(false);
          try {
            const runs = await api.syncNow();
            const failed = runs.filter((r) => r.error);
            if (failed.length) {
              const summary = failed.map((r) => r.summary).join("\n");
              setMessage(summary);
              setIsError(true);
              toast.push(`Sync completed with issues: ${summary}`, "warning");
            } else {
              setMessage("Synced");
              toast.push("Memory repos synced", "success");
            }
            onSynced();
          } catch (err) {
            const msg = (err as Error).message;
            setMessage(msg);
            setIsError(true);
            toast.push(`Sync failed: ${msg}`, "error");
          } finally {
            setBusy(false);
            void load();
          }
        }}
      >
        <IconRefresh size={14} className={busy ? "spin" : ""} />
        <span className="sync-label">{label}</span>
      </button>
      {(toSend > 0 || waiting > 0) && !busy && (
        <button
          type="button"
          className="sync-reset"
          title="Throw away your memory changes that main doesn't have, and go back to the team's main"
          onClick={async () => {
            const what = status
              .filter((s) => s.toSend || s.waiting)
              .map((s) => `${s.name}: ${[s.toSend ? `${s.toSend} unsent` : "", s.waiting ? `${s.waiting} waiting for merge` : ""].filter(Boolean).join(", ")}`)
              .join("\n");
            if (!window.confirm(`Discard your changes?\n${what}\n\nYour reviews, corrections, insights, votes, tags and convention/zone edits that the memory repo's main doesn't have are deleted from this machine, and you get main's latest. Nothing is sent; a waiting merge request's branch is emptied (close it). This can't be undone.`)) return;
            setBusy(true);
            setMessage(null);
            setIsError(false);
            try {
              const runs = await api.resetToMain();
              const failed = runs.filter((r) => r.error);
              const summary = runs.map((r) => r.summary).join("\n");
              setMessage(summary);
              setIsError(failed.length > 0);
              toast.push(failed.length ? `Reset completed with issues: ${summary}` : "Back to the team's main", failed.length ? "warning" : "success");
              onSynced();
            } catch (err) {
              const msg = (err as Error).message;
              setMessage(msg);
              setIsError(true);
              toast.push(`Reset failed: ${msg}`, "error");
            } finally {
              setBusy(false);
              void load();
            }
          }}
        >
          Discard my unsent changes
        </button>
      )}
      {message && <small className={`sync-msg ${isError ? "text-amber" : "muted"}`}>{message}</small>}
    </div>
  );
}
