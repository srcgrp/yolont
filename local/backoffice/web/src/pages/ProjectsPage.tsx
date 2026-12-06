import { useEffect, useMemo, useState } from "react";
import { ApiError, setupApi, type ProjectSetup, type ReplayRow, type Settings, type Step } from "../api.js";
import { WEIGHT_PALETTE, WeightBar } from "../components/Charts.js";
import {
  IconCheck,
  IconChevronRight,
  IconFileText,
  IconFolder,
  IconGitBranch,
  IconInfo,
  IconSliders,
  IconSparkles,
  IconX,
} from "../components/Icons.js";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  PageHeader,
  ScoreBadge,
  Tabs,
  useToast,
} from "../components/Ui.js";

type P = { host: string; path: string };
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lines = (t: string) => (t.trimEnd() ? t.trimEnd().split("\n").length : 0);

export function ProjectsPage({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [list, setList] = useState<{ id: number; host: string; path: string }[] | null>(null);
  const [open, setOpen] = useState<P | null>(null);
  const [address, setAddress] = useState("");
  const [detecting, setDetecting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    setupApi.projects().then(setList).catch((e) => setMsg(err(e)));
  }, []);

  async function openByAddress() {
    if (!address.trim()) return;
    setDetecting(true);
    setMsg(null);
    try {
      const d = await setupApi.addProject(address); // the git host confirms it exists and you can see it
      setList((l) => (l && !l.some((x) => x.id === d.id) ? [...l, d] : l));
      setOpen({ host: d.host, path: d.path });
    } catch (e) {
      setMsg(err(e));
    } finally {
      setDetecting(false);
    }
  }

  if (open) return <ProjectPage p={open} onBack={() => setOpen(null)} onOpenSettings={onOpenSettings} />;

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle="Configure conventions, sensitive zones, and scoring rubrics per repository."
        badge={list ? <Badge>{list.length} project(s)</Badge> : undefined}
      />

      <Card title="Open repository" subtitle="Paste a git remote URL, SSH address, or MR/PR link to inspect or configure its setup">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void openByAddress();
          }}
        >
          <input
            style={{ flex: 1, minWidth: 260 }}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Open by git address or MR/PR URL (checked with its git host)"
          />
          <Button type="submit" variant="primary" loading={detecting} disabled={!address.trim()}>
            Open
          </Button>
        </form>
        {msg && (
          <div className="alert alert-error" style={{ marginTop: 12, marginBottom: 0 }}>
            <span className="alert-text">{msg}</span>
          </div>
        )}
      </Card>

      {list === null ? (
        <LoadingSkeleton rows={3} variant="cards" />
      ) : list.length === 0 ? (
        <EmptyState
          icon={<IconFolder size={20} />}
          title="No reviewed projects yet"
          description="Open one by address above, or run yolont in a repository to get started."
        />
      ) : (
        <Card title="Configured & reviewed projects" padded={false}>
          <div className="list-divided">
            {list.map((p) => (
              <div
                key={p.id}
                className="row-between card-interactive"
                style={{ padding: "13px 18px" }}
                role="button"
                tabIndex={0}
                onClick={() => setOpen(p)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setOpen(p);
                  }
                }}
              >
                <div className="row">
                  <IconFolder size={16} className="muted" />
                  <strong className="mono">{p.path}</strong>
                  <Badge mono>{p.host}</Badge>
                </div>
                <IconChevronRight size={15} className="muted" />
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

const STEPS: [Step, string][] = [
  ["forge", "Git host"],
  ["llm", "LLM"],
  ["conventions", "Conventions"],
  ["zones", "Zones"],
  ["weights", "Weights"],
];

function ProjectPage({ p, onBack, onOpenSettings }: { p: P; onBack: () => void; onOpenSettings: () => void }) {
  const [s, setS] = useState<ProjectSetup | null>(null);
  const [tab, setTab] = useState<"conventions" | "zones" | "weights">("conventions");
  const [error, setError] = useState<string | null>(null);

  const reload = () => {
    setError(null);
    setupApi.project(p).then(setS).catch((e) => setError(err(e)));
  };

  useEffect(() => {
    reload();
  }, [p.host, p.path]);

  if (error) {
    return (
      <div>
        <PageHeader title={p.path} back={{ label: "Projects", onClick: onBack }} />
        <ErrorBanner message={error} onRetry={reload} />
      </div>
    );
  }
  if (!s) {
    return (
      <div>
        <PageHeader title={p.path} back={{ label: "Projects", onClick: onBack }} />
        <LoadingSkeleton variant="detail" />
      </div>
    );
  }

  const readyCount = STEPS.length - s.missing.length;

  return (
    <div>
      <PageHeader
        title={<span className="mono">{s.path}</span>}
        back={{ label: "Projects", onClick: onBack }}
        badge={
          <span className="row">
            <Badge mono>{s.host}</Badge>
            <Badge tone={s.missing.length === 0 ? "green" : "amber"} dot>
              {readyCount}/{STEPS.length} ready
            </Badge>
          </span>
        }
      />

      <div className="stepper" aria-label="Setup readiness checklist">
        {STEPS.map(([id, label]) => {
          const ok = !s.missing.includes(id);
          const go = () => (id === "forge" || id === "llm" ? onOpenSettings() : setTab(id as typeof tab));
          return (
            <button key={id} type="button" className={`stepper-item ${ok ? "is-ok" : "is-missing"}`} onClick={go}>
              {ok ? <IconCheck size={14} /> : <IconX size={14} />}
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { id: "conventions", label: "Conventions", icon: <IconFileText size={14} /> },
          { id: "zones", label: "Zones", icon: <IconGitBranch size={14} /> },
          { id: "weights", label: "Scoring", icon: <IconSliders size={14} /> },
        ]}
      />

      {tab === "conventions" && <ConventionsTab p={p} s={s} reload={reload} />}
      {tab === "zones" && <ZonesTab p={p} s={s} reload={reload} />}
      {tab === "weights" && <ScoringTab p={p} s={s} reload={reload} />}
    </div>
  );
}

function FromRepo({ what, path }: { what: string; path: string | null }) {
  return (
    <div className="alert alert-info">
      <IconInfo size={16} />
      <span className="alert-text">
        {what} come from the repo's committed file <code>{path}</code> — edit it there (it's what CI uses too).
      </span>
    </div>
  );
}

// ---- conventions ----

function ConventionsTab({ p, s, reload }: { p: P; s: ProjectSetup; reload: () => void }) {
  const toast = useToast();
  const [text, setText] = useState(s.conventions.text ?? "");
  const [summary, setSummary] = useState<string | null>(null);
  const [plan, setPlan] = useState<{ source: string; stack: string[]; files: string[] } | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const n = lines(text);
  const max = s.conventions.maxLines;
  const pct = Math.min(100, Math.round((n / Math.max(1, max)) * 100));

  if (s.conventions.fromRepo) return <FromRepo what="Conventions" path={s.conventions.path} />;

  async function run<T>(label: string, f: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setMsg(label);
    try {
      return await f();
    } catch (e) {
      const m = err(e);
      setMsg(m);
      toast.push(m, "error");
    } finally {
      setBusy(false);
    }
  }

  async function generate(allowUnscanned = false) {
    const out = await run("Scanning and generating… (can take a minute)", async () => {
      try {
        return await setupApi.generateConventions(p, [...chosen], allowUnscanned);
      } catch (e) {
        if (e instanceof ApiError && e.body.scannerFailed && confirm(`${e.message}\nSend without a secrets scan?`)) {
          return setupApi.generateConventions(p, [...chosen], true);
        }
        throw e;
      }
    });
    if (!out) return;
    setText(out.conventions);
    setSummary(out.summary);
    setPlan(null);
    const status = `Draft ready from ${out.sent.length} files.${out.dropped.length ? ` Left out (gitleaks flagged them): ${out.dropped.join(", ")}` : ""} Review it, then save.`;
    setMsg(status);
    toast.push(`Draft generated from ${out.sent.length} files`, "success");
  }

  return (
    <div className="stack">
      <Card
        title="Team conventions"
        subtitle="Markdown rules checked rule-by-rule during every review."
        actions={
          <>
            <Button
              size="sm"
              disabled={busy || !s.llmReady}
              title={s.llmReady ? "" : "Add an LLM profile in Settings first"}
              onClick={async () => {
                const pl = await run("Listing files…", () => setupApi.planConventions(p));
                if (pl) {
                  setPlan(pl);
                  setChosen(new Set(pl.files));
                  setMsg(null);
                }
              }}
            >
              <IconSparkles size={14} /> Generate from repo…
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={async () => {
                const r = await run("Finding the closest match…", () => setupApi.suggestConventions(p));
                if (r) {
                  setText(r.text);
                  const status = `Started from ${r.file.split("/").slice(-2).join("/")} (stack: ${r.stack.join(", ") || "not detected"}).`;
                  setMsg(status);
                  toast.push("Loaded suggested conventions template", "info");
                }
              }}
            >
              Suggest closest
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || n === 0 || n > max}
              onClick={async () => {
                const r = await run("Saving…", () => setupApi.saveConventions(p, text));
                if (r) {
                  setMsg(`Saved ${r.path}. Commit it as .yolont/conventions.md to share it with the team and CI.`);
                  toast.push("Conventions saved", "success");
                  reload();
                }
              }}
            >
              Save
            </Button>
            {s.conventions.path && (
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={async () => {
                  if (!window.confirm(`Delete ${s.conventions.path}? If it's in a memory repo, the next sync removes it for the team.`)) return;
                  const r = await run("Deleting…", () => setupApi.deleteConventions(p));
                  if (r) {
                    setText("");
                    setMsg(r.removed.length ? `Deleted ${r.removed.join(", ")}.` : "Nothing to delete.");
                    toast.push("Conventions deleted", "success");
                    reload();
                  }
                }}
              >
                Delete
              </Button>
            )}
          </>
        }
      >
        <div className="stack-sm" style={{ marginBottom: 12 }}>
          <div className="row-between">
            <span className="muted" style={{ fontSize: 12 }}>
              Line budget (kept concise so rules fit cleanly in the review prompt)
            </span>
            <span className={`tabular mono ${n > max ? "text-red" : "muted"}`} style={{ fontSize: 12 }}>
              {n}/{max} lines
            </span>
          </div>
          <div className="progress-bar">
            <div className={`progress-fill ${n > max ? "is-over" : ""}`} style={{ width: `${pct}%` }} />
          </div>
        </div>

        {msg && (
          <div className="alert alert-info" style={{ marginBottom: 12 }}>
            <span className="alert-text">{msg}</span>
          </div>
        )}

        {plan && (
          <div className="inline-drawer" style={{ marginBottom: 14 }}>
            <div className="row-between" style={{ marginBottom: 8 }}>
              <p style={{ margin: 0, fontSize: 13 }}>
                Files to send from <code>{plan.source}</code> (plus the folder tree). Untick anything you don't want sent. The exact prompt is scanned with gitleaks before anything leaves.
              </p>
              <div className="row">
                <Button size="sm" variant="ghost" onClick={() => setChosen(new Set(plan.files))}>
                  Select all
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setChosen(new Set())}>
                  Clear
                </Button>
              </div>
            </div>
            <div className="stack-sm" style={{ maxHeight: 220, overflowY: "auto", padding: "4px 0" }}>
              {plan.files.map((f) => (
                <label key={f} className="row" style={{ fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={chosen.has(f)}
                    onChange={(e) => {
                      const next = new Set(chosen);
                      if (e.target.checked) next.add(f);
                      else next.delete(f);
                      setChosen(next);
                    }}
                  />
                  <span className="mono">{f}</span>
                </label>
              ))}
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <Button size="sm" variant="primary" loading={busy} disabled={chosen.size === 0} onClick={() => generate()}>
                Send {chosen.size} files to the LLM
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPlan(null)}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {summary && (
          <div className="inline-drawer" style={{ marginBottom: 14 }}>
            <strong style={{ display: "block", marginBottom: 6, fontSize: 13 }}>What Yolont understood</strong>
            <pre style={{ whiteSpace: "pre-wrap" }}>{summary}</pre>
          </div>
        )}

        <textarea
          className="code-editor"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="# Team Conventions — write or paste them here"
        />
      </Card>
    </div>
  );
}

// ---- zones ----

function ZonesTab({ p, s, reload }: { p: P; s: ProjectSetup; reload: () => void }) {
  const toast = useToast();
  const [text, setText] = useState(s.zones.text ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(
    s.zones.skipped ? "Zones are off for this project (skipped). Draft or write some to turn them on." : null,
  );

  if (s.zones.fromRepo) return <FromRepo what="Zones" path={s.zones.path} />;

  return (
    <Card
      title="Sensitive zones (YAML)"
      subtitle="Mark where a mistake costs more (red = runs on every start/request/render or hard to undo; amber = widely shared; green = rarely runs). Optional."
      actions={
        <>
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setMsg("Drafting from the file tree…");
              try {
                const d = await setupApi.draftZones(p);
                setText(d.yaml);
                setMsg(
                  `Drafted from ${d.templates.join(" + ")} — ${
                    Object.entries(d.matched)
                      .map(([id, n]) => `${id}: ${n} files`)
                      .join(", ") || "no template zone matched"
                  }.`,
                );
                toast.push("Drafted zones YAML from templates", "info");
              } catch (e) {
                const m = err(e);
                setMsg(m);
                toast.push(m, "error");
              } finally {
                setBusy(false);
              }
            }}
          >
            <IconSparkles size={14} /> Generate from template
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await setupApi.saveZones(p, text);
                setMsg(
                  r.skipped
                    ? "No zones defined — saved as skipped."
                    : `Saved ${r.path}. Commit it as .yolont/zones.yaml to share it.${s.zones.graph ? " Rebuild zones.graph.json with `yolont zones graph`." : ""}`,
                );
                toast.push(r.skipped ? "Zones saved as skipped" : "Zones saved", "success");
                reload();
              } catch (e) {
                const m = err(e);
                setMsg(m);
                toast.push(m, "error");
              } finally {
                setBusy(false);
              }
            }}
          >
            Save
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await setupApi.skipZones(p);
                setMsg("Zones skipped for this project — won't be asked again.");
                toast.push("Zones skipped for this project", "info");
                reload();
              } catch (e) {
                const m = err(e);
                setMsg(m);
                toast.push(m, "error");
              } finally {
                setBusy(false);
              }
            }}
          >
            No zones for this project
          </Button>
          {s.zones.path && (
            <Button
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={async () => {
                if (!window.confirm(`Delete ${s.zones.path}? If it's in a memory repo, the next sync removes it for the team.`)) return;
                setBusy(true);
                try {
                  const r = await setupApi.deleteZones(p);
                  setText("");
                  setMsg(r.removed.length ? `Deleted ${r.removed.join(", ")}.` : "Nothing to delete.");
                  toast.push("Zones deleted", "success");
                  reload();
                } catch (e) {
                  const m = err(e);
                  setMsg(m);
                  toast.push(m, "error");
                } finally {
                  setBusy(false);
                }
              }}
            >
              Delete
            </Button>
          )}
        </>
      }
    >
      {msg && (
        <div className="alert alert-info" style={{ marginBottom: 12 }}>
          <span className="alert-text" style={{ whiteSpace: "pre-wrap" }}>
            {msg}
          </span>
        </div>
      )}
      <textarea
        className="code-editor"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={"zones:\n  - id: startup\n    level: red\n    paths: ['src/server.*']\n    why: Runs at boot"}
      />
    </Card>
  );
}

// ---- scoring ----

/** Largest remainder, so the result always sums to exactly 100 (same as the TUI's normalize). */
function scaleTo100(w: Record<string, number>): Record<string, number> {
  const entries = Object.entries(w);
  const total = entries.reduce((a, [, v]) => a + v, 0) || 1;
  const exact = entries.map(([k, v]) => ({ k, v: (v / total) * 100, f: Math.floor((v / total) * 100) }));
  let rest = 100 - exact.reduce((a, e) => a + e.f, 0);
  for (const e of [...exact].sort((a, b) => b.v - b.f - (a.v - a.f))) if (rest-- > 0) e.f++;
  return Object.fromEntries(exact.map((e) => [e.k, e.f]));
}

function ScoringTab({ p, s, reload }: { p: P; s: ProjectSetup; reload: () => void }) {
  const toast = useToast();
  const [w, setW] = useState(s.weights.weights);
  const [threshold, setThreshold] = useState(s.weights.threshold);
  const [maxRounds, setMaxRounds] = useState(s.weights.maxRounds);
  const [presets, setPresets] = useState<Settings["weightPresets"]>({});
  const [replay, setReplay] = useState<{ rows: ReplayRow[]; skipped: number } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const names = Object.keys(w);
  const total = names.reduce((a, n) => a + w[n]!, 0);
  const flips = useMemo(() => replay?.rows.filter((r) => r.oldPass !== r.newPass).length ?? 0, [replay]);

  useEffect(() => {
    setupApi.settings().then((x) => setPresets(x.weightPresets)).catch(() => {});
  }, []);

  // Live replay as the sliders move (debounced).
  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(() => {
      setupApi
        .replay(p, w, threshold)
        .then((r) => {
          if (!cancelled) setReplay(r);
        })
        .catch(() => {
          if (!cancelled) setReplay(null);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [JSON.stringify(w), threshold]);

  if (s.weights.fromRepo) return <FromRepo what="Weights" path={s.weights.rubricPath} />;
  const fits = Object.entries(presets).filter(
    ([, pr]) => Object.keys(pr.weights).length === names.length && names.every((n) => n in pr.weights),
  );

  return (
    <div className="split-layout">
      <Card
        title="Category weights & threshold"
        subtitle="Adjust weights and preview the impact on recent reviews in real time."
        actions={
          <Badge tone={total === 100 ? "green" : "red"} dot>
            Total {total}/100
          </Badge>
        }
      >
        <div className="stack">
          <WeightBar weights={w} colors={WEIGHT_PALETTE} />

          <div className="stack-sm">
            {names.map((n, i) => (
              <div key={n} className="row" style={{ flexWrap: "nowrap" }}>
                <span style={{ width: 150, fontSize: 13, display: "inline-flex", alignItems: "center", gap: 7, flexShrink: 0 }}>
                  <span
                    style={{
                      width: 9,
                      height: 9,
                      borderRadius: 3,
                      background: WEIGHT_PALETTE[i % WEIGHT_PALETTE.length],
                      display: "inline-block",
                    }}
                  />
                  <span>{n.replace(/_/g, " ")}</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={w[n]}
                  aria-label={`${n} weight`}
                  style={{ flex: 1 }}
                  onChange={(e) => setW({ ...w, [n]: Number(e.target.value) })}
                />
                <span className="tabular mono" style={{ width: 38, textAlign: "right", fontSize: 12.5 }}>
                  {w[n]}%
                </span>
              </div>
            ))}
          </div>

          <div className="row">
            {total !== 100 && (
              <Button size="sm" onClick={() => setW(scaleTo100(w))}>
                Scale to 100
              </Button>
            )}
            {fits.map(([id, pr]) => (
              <button key={id} type="button" className="chip-btn" onClick={() => setW({ ...pr.weights })}>
                {pr.label}
              </button>
            ))}
          </div>

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <span style={{ width: 150, fontSize: 13, fontWeight: 500, flexShrink: 0 }}>Pass threshold</span>
              <input
                type="range"
                min={0}
                max={100}
                value={threshold}
                aria-label="Pass threshold"
                style={{ flex: 1 }}
                onChange={(e) => setThreshold(Number(e.target.value))}
              />
              <ScoreBadge score={threshold} threshold={threshold} size="sm" showTotal={false} />
            </div>
          </div>

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <label htmlFor="max-rounds" style={{ width: 150, fontSize: 13, fontWeight: 500, flexShrink: 0 }}>
                Re-reviews per PR
              </label>
              <select id="max-rounds" value={maxRounds} onChange={(e) => setMaxRounds(Number(e.target.value))}>
                {[...new Set([0, 3, 5, maxRounds])].map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? "No limit" : `${n} rounds${n === 3 ? " (recommended with coding agents)" : ""}`}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
              CI only: each push to a PR is a round. After the limit Yolont stops calling the LLM and keeps the last findings; the
              PR label <code>yolont-rereview</code> allows one more.
            </div>
          </div>

          <div className="row" style={{ paddingTop: 4 }}>
            <Button
              variant="primary"
              loading={saving}
              disabled={total !== 100}
              onClick={async () => {
                setSaving(true);
                try {
                  await setupApi.saveWeights(p, w, threshold, maxRounds);
                  setMsg("Saved as this project's rubric.yml. Commit it as .yolont/rubric.yml to share it.");
                  toast.push("Scoring weights saved", "success");
                  reload();
                } catch (e) {
                  const m = err(e);
                  setMsg(m);
                  toast.push(m, "error");
                } finally {
                  setSaving(false);
                }
              }}
            >
              Save weights
            </Button>
            {s.weights.rubricPath.includes(".pr-reviewer") && (
              <Button
                variant="ghost"
                disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  try {
                    await setupApi.saveWeights(p, null);
                    setMsg("Keeping the built-in weights.");
                    toast.push("Reset to built-in weights", "info");
                    reload();
                  } catch (e) {
                    const m = err(e);
                    setMsg(m);
                    toast.push(m, "error");
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                Keep the built-in weights
              </Button>
            )}
          </div>

          {msg && (
            <div className="alert alert-info" style={{ marginBottom: 0 }}>
              <span className="alert-text">{msg}</span>
            </div>
          )}
        </div>
      </Card>

      <Card
        title={`Replay: last ${replay?.rows.length ?? 0} reviews`}
        subtitle="Simulated scores using the sliders on the left"
        actions={
          flips > 0 ? (
            <Badge tone="amber" dot>
              {flips} pass/fail flip(s)
            </Badge>
          ) : replay && replay.rows.length > 0 ? (
            <Badge tone="green">0 flips</Badge>
          ) : undefined
        }
        padded={!replay || replay.rows.length === 0}
      >
        {replay && replay.skipped > 0 && (
          <div style={{ padding: "10px 16px", borderBottom: replay.rows.length ? "1px solid var(--border)" : undefined }}>
            <span className="muted" style={{ fontSize: 12 }}>
              {replay.skipped} older review(s) have no score snapshot and can't be replayed.
            </span>
          </div>
        )}
        {!replay ? (
          <p className="muted" style={{ margin: 0 }}>
            Calculating replay…
          </p>
        ) : replay.rows.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No reviews with score snapshots for this project yet.
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>MR/PR</th>
                  <th className="num">Now</th>
                  <th className="num">With weights</th>
                  <th>Impact</th>
                </tr>
              </thead>
              <tbody>
                {replay.rows.map((r) => {
                  const delta = r.newScore - r.oldScore;
                  const flipped = r.oldPass !== r.newPass;
                  return (
                    <tr
                      key={`${r.mergeRequestId}-${r.scoredAt}`}
                      style={flipped ? { background: "color-mix(in srgb, var(--amber) 7%, transparent)" } : undefined}
                    >
                      <td>
                        <span className="mono muted" style={{ marginRight: 6 }}>
                          #{r.mrIid}
                        </span>
                        <span>{r.title ?? "Untitled"}</span>
                      </td>
                      <td className="num">
                        <span className="tabular">
                          {r.oldScore}{" "}
                          <span className={r.oldPass ? "text-green" : "text-red"} aria-label={r.oldPass ? "pass" : "fail"}>
                            {r.oldPass ? "✓" : "✗"}
                          </span>
                        </span>
                      </td>
                      <td className="num">
                        <span className="row" style={{ justifyContent: "flex-end", gap: 6, flexWrap: "nowrap" }}>
                          <span className={delta > 0 ? "text-green" : delta < 0 ? "text-red" : undefined}>
                            <strong>{r.newScore}</strong> {r.newPass ? "✓" : "✗"}
                          </span>
                          {delta !== 0 && (
                            <Badge tone={delta > 0 ? "green" : "red"} mono>
                              {delta > 0 ? `+${delta}` : delta}
                            </Badge>
                          )}
                        </span>
                      </td>
                      <td>
                        {r.overridden ? (
                          <Badge title="total overridden by a correction">overridden</Badge>
                        ) : flipped ? (
                          <Badge tone="amber" dot>
                            flips
                          </Badge>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
