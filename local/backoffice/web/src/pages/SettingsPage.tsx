import { useEffect, useState } from "react";
import { setupApi, type ForgeType, type ProfileInput, type Settings } from "../api.js";

const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const muted = { color: "#8b8f98", fontSize: 12 } as const;
const row = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } as const;

export function SettingsPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = () => setupApi.settings().then(setS).catch((e) => setError(err(e)));
  useEffect(() => {
    reload();
  }, []);

  if (error) return <p>Error: {error}</p>;
  if (!s) return <p>Loading…</p>;
  return (
    <div>
      <h2>Settings</h2>
      <p style={muted}>Secrets are stored in {s.secretBackend} and never shown here again — only masked.</p>
      <Connections s={s} reload={reload} />
      <LlmProfiles s={s} reload={reload} />
    </div>
  );
}

// ---- connections ----

function Connections({ s, reload }: { s: Settings; reload: () => void }) {
  const [status, setStatus] = useState<Record<string, string>>({});
  const [replacing, setReplacing] = useState<string | null>(null);
  const [newToken, setNewToken] = useState("");

  async function test(host: string, type: ForgeType) {
    setStatus((x) => ({ ...x, [host]: "Testing…" }));
    const r = await setupApi.testForge({ host, type }).catch((e) => ({ ok: false, error: err(e) }) as const);
    setStatus((x) => ({ ...x, [host]: r.ok ? `✓ signed in as ${"username" in r ? r.username : ""}` : `✗ ${r.error}` }));
  }

  async function replace(host: string, type: ForgeType) {
    const r = await setupApi.testForge({ host, type, token: newToken });
    if (!r.ok && !confirm(`Test failed: ${r.error}\nSave this token anyway?`)) return;
    await setupApi.saveForge({ host, type, token: newToken });
    setReplacing(null);
    setNewToken("");
    reload();
  }

  return (
    <div className="card">
      <h3>Git hosts</h3>
      {s.forges.length === 0 && <p style={muted}>None yet.</p>}
      {s.forges.map((f) => (
        <div key={f.host} style={{ ...row, padding: "6px 0", borderBottom: "1px solid #2a2d35" }}>
          <strong>{f.host}</strong>
          <span className="badge">{f.type === "github" ? "GitHub" : "GitLab"}</span>
          {f.host === s.defaultForge && <span className="badge">default</span>}
          <code>{f.token ?? "no token"}</code>
          {f.tokenSource === "env" && <span style={muted}>(from the environment)</span>}
          <button className="btn" onClick={() => test(f.host, f.type)} disabled={!f.token}>
            Test
          </button>
          <button className="btn" onClick={() => setReplacing(replacing === f.host ? null : f.host)}>
            {f.token ? "Replace token" : "Add token"}
          </button>
          <button
            className="link-btn danger"
            onClick={async () => {
              if (!confirm(`Remove ${f.host} and its saved token?`)) return;
              await setupApi.removeForge(f.host);
              reload();
            }}
          >
            Remove
          </button>
          {status[f.host] && <span style={muted}>{status[f.host]}</span>}
          {replacing === f.host && (
            <div className="inline" style={{ ...row, width: "100%" }}>
              <a href={f.tokenHelp} target="_blank" rel="noreferrer">
                Create a token
              </a>
              <input type="password" value={newToken} onChange={(e) => setNewToken(e.target.value)} placeholder="New token" autoComplete="off" />
              <button className="btn" disabled={!newToken.trim()} onClick={() => replace(f.host, f.type)}>
                Test & save
              </button>
            </div>
          )}
        </div>
      ))}
      <AddForge reload={reload} />
    </div>
  );
}

function AddForge({ reload }: { reload: () => void }) {
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<{ host: string; projectPath: string; type: ForgeType | null; tokenHelp: string | null } | null>(null);
  const [type, setType] = useState<ForgeType>("gitlab");
  const [token, setToken] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  async function detect() {
    setMsg("Detecting…");
    try {
      const d = await setupApi.detect(address);
      setFound(d);
      if (d.type) setType(d.type);
      setMsg(d.type ? `${d.host} is ${d.type === "github" ? "GitHub" : "GitLab"}` : `Couldn't tell what ${d.host} is — pick one.`);
    } catch (e) {
      setMsg(err(e));
    }
  }

  async function save() {
    if (!found) return;
    setMsg("Checking access…");
    const r = await setupApi.testForge({ host: found.host, type, token, projectPath: found.projectPath });
    if (!r.ok && !confirm(`Check failed: ${r.error}\nSave anyway (e.g. VPN is down)?`)) return setMsg(`✗ ${r.error}`);
    await setupApi.saveForge({ host: found.host, type, token });
    setFound(null);
    setAddress("");
    setToken("");
    setMsg(r.ok ? `✓ Saved — signed in as ${r.username}` : "Saved without a working check.");
    reload();
  }

  return (
    <div style={{ marginTop: 12 }}>
      <div className="inline" style={row}>
        <input style={{ minWidth: 380 }} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Git address or MR/PR URL, e.g. git@gitlab.com:group/project.git" />
        <button className="btn" disabled={!address.trim()} onClick={detect}>
          Add git host
        </button>
      </div>
      {found && (
        <div className="inline" style={{ ...row, marginTop: 8 }}>
          <select value={type} onChange={(e) => setType(e.target.value as ForgeType)}>
            <option value="gitlab">GitLab</option>
            <option value="github">GitHub</option>
          </select>
          <a href={found.tokenHelp ?? "#"} target="_blank" rel="noreferrer">
            Create a token
          </a>
          <span style={muted}>{type === "github" ? "scope: repo" : "scope: api"}</span>
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={`Token for ${found.host}`} autoComplete="off" />
          <button className="btn" disabled={!token.trim()} onClick={save}>
            Test & save
          </button>
        </div>
      )}
      {msg && <p style={muted}>{msg}</p>}
    </div>
  );
}

// ---- LLM profiles ----

function LlmProfiles({ s, reload }: { s: Settings; reload: () => void }) {
  const [status, setStatus] = useState<Record<string, string>>({});
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [key, setKey] = useState("");

  async function test(p: ProfileInput & { name: string }) {
    setStatus((x) => ({ ...x, [p.name]: "Test call…" }));
    const r = await setupApi.testLlm(p).catch((e) => ({ ok: false, ms: 0, error: err(e) }));
    setStatus((x) => ({ ...x, [p.name]: r.ok ? `✓ answered in the review format (${(r.ms / 1000).toFixed(1)}s)` : `✗ ${r.error}` }));
  }

  return (
    <div className="card">
      <h3>LLM profiles</h3>
      {s.shellOverride && <p style={{ color: "#e0a040" }}>{s.shellOverride} is set in the environment that started the panel — it overrides the default profile.</p>}
      {s.llmProfiles.length === 0 && <p style={muted}>None yet.</p>}
      {s.llmProfiles.map((p) => (
        <div key={p.name} style={{ ...row, padding: "6px 0", borderBottom: "1px solid #2a2d35" }}>
          <strong>{p.name}</strong>
          <span className="badge">{p.provider}</span>
          <code>{p.model}</code>
          {p.baseUrl && <span style={muted}>{p.baseUrl}</span>}
          {p.provider !== "ollama" && <code>{p.key ?? "no key!"}</code>}
          {p.name === s.defaultLlmProfile ? (
            <span className="badge">default</span>
          ) : (
            <button className="btn" onClick={() => setupApi.defaultLlm(p.name).then(reload)}>
              Make default
            </button>
          )}
          <button className="btn" onClick={() => test({ name: p.name, provider: p.provider, model: p.model, baseUrl: p.baseUrl })}>
            Test
          </button>
          {p.provider !== "ollama" && (
            <button className="btn" onClick={() => setKeyFor(keyFor === p.name ? null : p.name)}>
              Replace key
            </button>
          )}
          <button
            className="link-btn danger"
            onClick={async () => {
              if (!confirm(`Remove profile '${p.name}' and its key?`)) return;
              await setupApi.removeLlm(p.name);
              reload();
            }}
          >
            Remove
          </button>
          {status[p.name] && <span style={muted}>{status[p.name]}</span>}
          {keyFor === p.name && (
            <div className="inline" style={{ ...row, width: "100%" }}>
              <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="New API key" autoComplete="off" />
              <button
                className="btn"
                disabled={!key.trim()}
                onClick={async () => {
                  const profile = { name: p.name, provider: p.provider, model: p.model, baseUrl: p.baseUrl };
                  const r = await setupApi.testLlm({ ...profile, key });
                  if (!r.ok && !confirm(`Test failed: ${r.error}\nSave this key anyway?`)) return;
                  await setupApi.saveLlm({ ...profile, key, makeDefault: p.name === s.defaultLlmProfile });
                  setKeyFor(null);
                  setKey("");
                  reload();
                }}
              >
                Test & save
              </button>
            </div>
          )}
        </div>
      ))}
      <AddProfile s={s} reload={reload} />
    </div>
  );
}

function AddProfile({ s, reload }: { s: Settings; reload: () => void }) {
  const [presetIdx, setPresetIdx] = useState<number | null>(null);
  const [form, setForm] = useState<ProfileInput & { name: string }>({ name: "", provider: "anthropic", model: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const preset = presetIdx === null ? null : s.providerPresets[presetIdx]!;

  function pick(i: number) {
    const p = s.providerPresets[i]!;
    const taken = new Set(s.llmProfiles.map((x) => x.name));
    setPresetIdx(i);
    setForm({ name: taken.has(p.name) ? `${p.name}-2` : p.name, provider: p.provider, model: p.model ?? "", baseUrl: p.baseUrl, key: "" });
    setMsg(p.hint ?? null);
  }

  async function save() {
    setMsg("Test call…");
    const r = await setupApi.testLlm(form);
    if (!r.ok && !confirm(`Test failed: ${r.error}\nSave anyway?`)) return setMsg(`✗ ${r.error}`);
    try {
      await setupApi.saveLlm({ ...form, makeDefault: true });
    } catch (e) {
      return setMsg(err(e));
    }
    setPresetIdx(null);
    setMsg(`✓ '${form.name}' saved as the default${r.ok ? ` (${(r.ms / 1000).toFixed(1)}s)` : ""}`);
    reload();
  }

  const needsUrl = form.provider !== "anthropic";
  return (
    <div style={{ marginTop: 12 }}>
      <div className="inline" style={row}>
        <select value={presetIdx ?? ""} onChange={(e) => pick(Number(e.target.value))}>
          <option value="" disabled>
            Add a profile…
          </option>
          {s.providerPresets.map((p, i) => (
            <option key={p.label} value={i}>
              {p.label}
            </option>
          ))}
        </select>
      </div>
      {preset && (
        <div className="inline" style={{ ...row, marginTop: 8 }}>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Profile name" />
          {needsUrl && <input style={{ minWidth: 260 }} value={form.baseUrl ?? ""} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} placeholder="Base URL (…/v1)" />}
          <input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="Model id" />
          {form.provider !== "ollama" && <input type="password" value={form.key ?? ""} onChange={(e) => setForm({ ...form, key: e.target.value })} placeholder="API key" autoComplete="off" />}
          <button className="btn" disabled={!form.name || !form.model || (needsUrl && !form.baseUrl) || (form.provider !== "ollama" && !form.key)} onClick={save}>
            Test & save
          </button>
        </div>
      )}
      {msg && <p style={muted}>{msg}</p>}
    </div>
  );
}
