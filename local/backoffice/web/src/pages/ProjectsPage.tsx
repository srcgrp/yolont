import { useEffect, useMemo, useState } from "react";
import { ApiError, setupApi, type ProjectSetup, type ReplayRow, type Settings, type Step } from "../api.js";

type P = { host: string; path: string };
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const muted = { color: "#8b8f98", fontSize: 12 } as const;
const row = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } as const;
const mono = { width: "100%", minHeight: 360, fontFamily: "ui-monospace, monospace", fontSize: 13 } as const;
const lines = (t: string) => (t.trimEnd() ? t.trimEnd().split("\n").length : 0);

export function ProjectsPage({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [list, setList] = useState<{ id: number; host: string; path: string }[] | null>(null);
  const [open, setOpen] = useState<P | null>(null);
  const [address, setAddress] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    setupApi.projects().then(setList).catch((e) => setMsg(err(e)));
  }, []);

  if (open) return <ProjectPage p={open} onBack={() => setOpen(null)} onOpenSettings={onOpenSettings} />;
  return (
    <div>
      <h2>Projects</h2>
      <div className="card inline" style={row}>
        <input style={{ minWidth: 380 }} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Open by git address or MR/PR URL" />
        <button
          className="btn"
          disabled={!address.trim()}
          onClick={() =>
            setupApi
              .detect(address)
              .then((d) => setOpen({ host: d.host, path: d.projectPath }))
              .catch((e) => setMsg(err(e)))
          }
        >
          Open
        </button>
        {msg && <span style={muted}>{msg}</span>}
      </div>
      {list?.length === 0 && <p style={muted}>No reviewed projects yet — open one by address.</p>}
      {list?.map((p) => (
        <div key={p.id} className="card" style={{ cursor: "pointer" }} onClick={() => setOpen(p)}>
          <strong>{p.path}</strong> <span style={muted}>{p.host}</span>
        </div>
      ))}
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
  const reload = () => setupApi.project(p).then(setS).catch((e) => setError(err(e)));
  useEffect(() => {
    reload();
  }, [p.host, p.path]);

  if (error) return <p>Error: {error}</p>;
  if (!s) return <p>Loading…</p>;
  return (
    <div>
      <button className="link-btn" onClick={onBack}>
        ← Projects
      </button>
      <h2>
        {s.path} <span style={muted}>{s.host}</span>
      </h2>
      <div className="card inline" style={row}>
        {STEPS.map(([id, label]) => {
          const ok = !s.missing.includes(id);
          const go = () => (id === "forge" || id === "llm" ? onOpenSettings() : setTab(id as typeof tab));
          return (
            <button key={id} className="link-btn" onClick={go} style={{ color: ok ? "#4caf50" : "#e57373" }}>
              {ok ? "✓" : "✗"} {label}
            </button>
          );
        })}
      </div>
      <div className="inline" style={{ ...row, marginBottom: 12 }}>
        {(["conventions", "zones", "weights"] as const).map((t) => (
          <button key={t} className={`btn ${tab === t ? "active" : ""}`} onClick={() => setTab(t)}>
            {t === "weights" ? "Scoring" : t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      {tab === "conventions" && <ConventionsTab p={p} s={s} reload={reload} />}
      {tab === "zones" && <ZonesTab p={p} s={s} reload={reload} />}
      {tab === "weights" && <ScoringTab p={p} s={s} reload={reload} />}
    </div>
  );
}

function FromRepo({ what, path }: { what: string; path: string | null }) {
  return (
    <p style={muted}>
      {what} come from the repo's committed file <code>{path}</code> — edit it there (it's what CI uses too).
    </p>
  );
}

// ---- conventions ----

function ConventionsTab({ p, s, reload }: { p: P; s: ProjectSetup; reload: () => void }) {
  const [text, setText] = useState(s.conventions.text ?? "");
  const [summary, setSummary] = useState<string | null>(null);
  const [plan, setPlan] = useState<{ source: string; stack: string[]; files: string[] } | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const n = lines(text);
  const max = s.conventions.maxLines;

  if (s.conventions.fromRepo) return <FromRepo what="Conventions" path={s.conventions.path} />;

  async function run<T>(label: string, f: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setMsg(label);
    try {
      return await f();
    } catch (e) {
      setMsg(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function generate(allowUnscanned = false) {
    const out = await run("Scanning and generating… (can take a minute)", async () => {
      try {
        return await setupApi.generateConventions(p, [...chosen], allowUnscanned);
      } catch (e) {
        if (e instanceof ApiError && e.body.scannerFailed && confirm(`${e.message}\nSend without a secrets scan?`)) return setupApi.generateConventions(p, [...chosen], true);
        throw e;
      }
    });
    if (!out) return;
    setText(out.conventions);
    setSummary(out.summary);
    setPlan(null);
    setMsg(`Draft ready from ${out.sent.length} files.${out.dropped.length ? ` Left out (gitleaks flagged them): ${out.dropped.join(", ")}` : ""} Review it, then save.`);
  }

  return (
    <div>
      <div className="inline" style={row}>
        <button
          className="btn"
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
          Generate from repo…
        </button>
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            const r = await run("Finding the closest match…", () => setupApi.suggestConventions(p));
            if (r) {
              setText(r.text);
              setMsg(`Started from ${r.file.split("/").slice(-2).join("/")} (stack: ${r.stack.join(", ") || "not detected"}).`);
            }
          }}
        >
          Suggest closest
        </button>
        <span style={{ color: n > max ? "#e57373" : "#8b8f98" }}>
          {n}/{max} lines
        </span>
        <button
          className="btn"
          disabled={busy || n === 0 || n > max}
          onClick={async () => {
            const r = await run("Saving…", () => setupApi.saveConventions(p, text));
            if (r) {
              setMsg(`Saved ${r.path}. Commit it as .yolont/conventions.md to share it with the team and CI.`);
              reload();
            }
          }}
        >
          Save
        </button>
      </div>
      {msg && <p style={muted}>{msg}</p>}
      {plan && (
        <div className="card">
          <p>
            Files to send from <code>{plan.source}</code> (plus the folder tree). Untick anything you don't want sent. The exact prompt is scanned with gitleaks before anything leaves.
          </p>
          {plan.files.map((f) => (
            <label key={f} style={{ display: "block" }}>
              <input
                type="checkbox"
                checked={chosen.has(f)}
                onChange={(e) => {
                  const next = new Set(chosen);
                  if (e.target.checked) next.add(f);
                  else next.delete(f);
                  setChosen(next);
                }}
              />{" "}
              {f}
            </label>
          ))}
          <div className="inline" style={{ ...row, marginTop: 8 }}>
            <button className="btn" disabled={busy || chosen.size === 0} onClick={() => generate()}>
              Send {chosen.size} files to the LLM
            </button>
            <button className="link-btn" onClick={() => setPlan(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {summary && (
        <div className="card">
          <strong>What Yolont understood</strong>
          <pre style={{ whiteSpace: "pre-wrap" }}>{summary}</pre>
        </div>
      )}
      <textarea style={mono} value={text} onChange={(e) => setText(e.target.value)} placeholder="# Team Conventions — write or paste them here" />
    </div>
  );
}

// ---- zones ----

function ZonesTab({ p, s, reload }: { p: P; s: ProjectSetup; reload: () => void }) {
  const [text, setText] = useState(s.zones.text ?? "");
  const [msg, setMsg] = useState<string | null>(s.zones.skipped ? "Zones are off for this project (skipped). Draft or write some to turn them on." : null);
  if (s.zones.fromRepo) return <FromRepo what="Zones" path={s.zones.path} />;

  return (
    <div>
      <p style={muted}>Zones mark where a mistake costs more (red = runs on every start/request/render or is hard to undo; amber = widely shared; green = rarely runs), so reviews call them out. Optional.</p>
      <div className="inline" style={row}>
        <button
          className="btn"
          onClick={async () => {
            setMsg("Drafting from the file tree…");
            try {
              const d = await setupApi.draftZones(p);
              setText(d.yaml);
              setMsg(`Drafted from ${d.templates.join(" + ")} — ${Object.entries(d.matched).map(([id, n]) => `${id}: ${n} files`).join(", ") || "no template zone matched"}.`);
            } catch (e) {
              setMsg(err(e));
            }
          }}
        >
          Generate from template
        </button>
        <button
          className="btn"
          onClick={async () => {
            try {
              const r = await setupApi.saveZones(p, text);
              setMsg(r.skipped ? "No zones defined — saved as skipped." : `Saved ${r.path}. Commit it as .yolont/zones.yaml to share it.${s.zones.graph ? " Rebuild zones.graph.json with `yolont zones graph`." : ""}`);
              reload();
            } catch (e) {
              setMsg(err(e));
            }
          }}
        >
          Save
        </button>
        <button
          className="link-btn"
          onClick={async () => {
            await setupApi.skipZones(p);
            setMsg("Zones skipped for this project — won't be asked again.");
            reload();
          }}
        >
          No zones for this project
        </button>
      </div>
      {msg && <pre style={{ ...muted, whiteSpace: "pre-wrap" }}>{msg}</pre>}
      <textarea style={mono} value={text} onChange={(e) => setText(e.target.value)} placeholder="zones:\n  - id: startup\n    level: red\n    paths: ['src/server.*']\n    why: Runs at boot" />
    </div>
  );
}

// ---- scoring ----

const COLORS = ["#5b8def", "#e0a040", "#4caf50", "#e57373", "#ab7df0", "#4dd0e1", "#ffb74d"];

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
  const [w, setW] = useState(s.weights.weights);
  const [threshold, setThreshold] = useState(s.weights.threshold);
  const [presets, setPresets] = useState<Settings["weightPresets"]>({});
  const [replay, setReplay] = useState<{ rows: ReplayRow[]; skipped: number } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const names = Object.keys(w);
  const total = names.reduce((a, n) => a + w[n]!, 0);
  const flips = useMemo(() => replay?.rows.filter((r) => r.oldPass !== r.newPass).length ?? 0, [replay]);

  useEffect(() => {
    setupApi.settings().then((x) => setPresets(x.weightPresets)).catch(() => {});
  }, []);
  // Live replay as the sliders move (debounced).
  useEffect(() => {
    const t = setTimeout(() => setupApi.replay(p, w, threshold).then(setReplay).catch(() => setReplay(null)), 300);
    return () => clearTimeout(t);
  }, [JSON.stringify(w), threshold]);

  if (s.weights.fromRepo) return <FromRepo what="Weights" path={s.weights.rubricPath} />;
  const fits = Object.entries(presets).filter(([, pr]) => Object.keys(pr.weights).length === names.length && names.every((n) => n in pr.weights));

  return (
    <div>
      <div className="card">
        <div style={{ display: "flex", height: 22, borderRadius: 4, overflow: "hidden", marginBottom: 12 }}>
          {names.map((n, i) => (
            <div key={n} title={`${n}: ${w[n]}`} style={{ width: `${total ? (w[n]! / total) * 100 : 0}%`, background: COLORS[i % COLORS.length], fontSize: 11, color: "#000", textAlign: "center", overflow: "hidden" }}>
              {w[n]! >= 8 ? n : ""}
            </div>
          ))}
        </div>
        {names.map((n, i) => (
          <div key={n} className="inline" style={row}>
            <span style={{ width: 160 }}>
              <span style={{ color: COLORS[i % COLORS.length] }}>■</span> {n}
            </span>
            <input type="range" min={0} max={100} value={w[n]} onChange={(e) => setW({ ...w, [n]: Number(e.target.value) })} />
            <span style={{ width: 32, textAlign: "right" }}>{w[n]}</span>
          </div>
        ))}
        <div className="inline" style={{ ...row, marginTop: 8 }}>
          <strong style={{ color: total === 100 ? undefined : "#e57373" }}>Total {total}/100</strong>
          {total !== 100 && (
            <button className="btn" onClick={() => setW(scaleTo100(w))}>
              Scale to 100
            </button>
          )}
          {fits.map(([id, pr]) => (
            <button key={id} className="link-btn" onClick={() => setW({ ...pr.weights })}>
              {pr.label}
            </button>
          ))}
        </div>
        <div className="inline" style={{ ...row, marginTop: 8 }}>
          <span style={{ width: 160 }}>Pass threshold</span>
          <input type="range" min={0} max={100} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} />
          <span>{threshold}</span>
        </div>
        <div className="inline" style={{ ...row, marginTop: 12 }}>
          <button
            className="btn"
            disabled={total !== 100}
            onClick={async () => {
              try {
                await setupApi.saveWeights(p, w, threshold);
                setMsg("Saved as this project's rubric.yml. Commit it as .yolont/rubric.yml to share it.");
                reload();
              } catch (e) {
                setMsg(err(e));
              }
            }}
          >
            Save weights
          </button>
          {s.weights.rubricPath.includes(".pr-reviewer") && (
            <button
              className="link-btn"
              onClick={async () => {
                await setupApi.saveWeights(p, null);
                setMsg("Keeping the built-in weights.");
                reload();
              }}
            >
              Keep the built-in weights
            </button>
          )}
          {msg && <span style={muted}>{msg}</span>}
        </div>
      </div>
      <div className="card">
        <h3>
          Replay: last {replay?.rows.length ?? 0} reviews with these weights {flips > 0 && <span style={{ color: "#e0a040" }}>· {flips} pass/fail flip(s)</span>}
        </h3>
        {replay && replay.skipped > 0 && <p style={muted}>{replay.skipped} older review(s) have no score snapshot and can't be replayed.</p>}
        {replay?.rows.length === 0 && <p style={muted}>No reviews with score snapshots for this project yet.</p>}
        {replay && replay.rows.length > 0 && (
          <table style={{ width: "100%" }}>
            <thead>
              <tr>
                <th align="left">MR/PR</th>
                <th align="right">Now</th>
                <th align="right">With these weights</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {replay.rows.map((r) => (
                <tr key={`${r.mergeRequestId}-${r.scoredAt}`}>
                  <td>
                    #{r.mrIid} {r.title}
                  </td>
                  <td align="right">
                    {r.oldScore} {r.oldPass ? "✓" : "✗"}
                  </td>
                  <td align="right" style={{ color: r.newScore > r.oldScore ? "#4caf50" : r.newScore < r.oldScore ? "#e57373" : undefined }}>
                    {r.newScore} {r.newPass ? "✓" : "✗"}
                  </td>
                  <td style={muted}>{r.overridden ? "total overridden by a correction" : r.oldPass !== r.newPass ? "flips" : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
