import { useEffect, useState } from "react";
import { setupApi, type ForgeType, type ProfileInput, type Settings } from "../api.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconExternalLink,
  IconKey,
  IconLock,
  IconPlus,
  IconTrash,
} from "../components/Icons.js";
import { Badge, Button, Card, ErrorBanner, LoadingSkeleton, PageHeader, useToast } from "../components/Ui.js";

const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SettingsPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = () => {
    setError(null);
    setupApi.settings().then(setS).catch((e) => setError(err(e)));
  };

  useEffect(() => {
    reload();
  }, []);

  return (
    <div>
      <PageHeader
        title="Settings"
        subtitle="Manage Git host connections and LLM provider profiles used by local reviews."
      />

      {error && <ErrorBanner message={error} onRetry={reload} />}
      {!error && !s && <LoadingSkeleton rows={2} variant="cards" />}

      {s && (
        <>
          <div className="alert alert-info">
            <IconLock size={15} />
            <span className="alert-text">
              Secrets are stored in <strong>{s.secretBackend}</strong> and never shown here again — only masked.
            </span>
          </div>
          <Connections s={s} reload={reload} />
          <LlmProfiles s={s} reload={reload} />
        </>
      )}
    </div>
  );
}

// ---- connections ----

function Connections({ s, reload }: { s: Settings; reload: () => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<Record<string, { text: string; tone: "muted" | "green" | "red" }>>({});
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [replacing, setReplacing] = useState<string | null>(null);
  const [newToken, setNewToken] = useState("");
  const [savingHost, setSavingHost] = useState<string | null>(null);

  async function test(host: string, type: ForgeType) {
    setTesting((x) => ({ ...x, [host]: true }));
    setStatus((x) => ({ ...x, [host]: { text: "Testing…", tone: "muted" } }));
    const r = await setupApi.testForge({ host, type }).catch((e) => ({ ok: false, error: err(e) }) as const);
    setTesting((x) => ({ ...x, [host]: false }));
    if (r.ok) {
      const text = `✓ signed in as ${"username" in r ? r.username : ""}`;
      setStatus((x) => ({ ...x, [host]: { text, tone: "green" } }));
      toast.push(`${host}: ${text}`, "success");
    } else {
      const text = `✗ ${r.error}`;
      setStatus((x) => ({ ...x, [host]: { text, tone: "red" } }));
      toast.push(`${host}: ${r.error}`, "error");
    }
  }

  async function replace(host: string, type: ForgeType) {
    setSavingHost(host);
    try {
      const r = await setupApi.testForge({ host, type, token: newToken });
      if (!r.ok && !confirm(`Test failed: ${r.error}\nSave this token anyway?`)) return;
      await setupApi.saveForge({ host, type, token: newToken });
      setReplacing(null);
      setNewToken("");
      toast.push(`Token updated for ${host}`, "success");
      reload();
    } catch (e) {
      toast.push(err(e), "error");
    } finally {
      setSavingHost(null);
    }
  }

  return (
    <Card
      title="Git hosts"
      subtitle="Tokens are only sent to their own host."
      actions={<Badge>{s.forges.length} connected</Badge>}
      padded={false}
    >
      <div className="list-divided">
        {s.forges.length === 0 && (
          <div style={{ padding: "16px 18px" }} className="muted">
            No git hosts configured yet. Add one below.
          </div>
        )}
        {s.forges.map((f) => {
          const st = status[f.host];
          return (
            <div key={f.host} style={{ padding: "14px 18px" }}>
              <div className="row-between">
                <div className="row">
                  <strong className="mono">{f.host}</strong>
                  <Badge>{f.type === "github" ? "GitHub" : "GitLab"}</Badge>
                  {f.host === s.defaultForge && <Badge tone="accent">default</Badge>}
                  {f.token ? (
                    <code title="Masked token">{f.token}</code>
                  ) : (
                    <Badge tone="red" dot>
                      no token
                    </Badge>
                  )}
                  {f.tokenSource === "env" && <span className="muted" style={{ fontSize: 12 }}>(from the environment)</span>}
                </div>
                <div className="row">
                  <Button size="sm" loading={!!testing[f.host]} disabled={!f.token} onClick={() => test(f.host, f.type)}>
                    Test
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      setReplacing(replacing === f.host ? null : f.host);
                      setNewToken("");
                    }}
                  >
                    <IconKey size={13} /> {f.token ? "Replace token" : "Add token"}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      if (!confirm(`Remove ${f.host} and its saved token?`)) return;
                      try {
                        await setupApi.removeForge(f.host);
                        toast.push(`Removed ${f.host}`, "info");
                        reload();
                      } catch (e) {
                        toast.push(err(e), "error");
                      }
                    }}
                  >
                    <IconTrash size={13} /> Remove
                  </Button>
                </div>
              </div>

              {st && (
                <div
                  style={{ marginTop: 6, fontSize: 12.5 }}
                  className={st.tone === "green" ? "text-green" : st.tone === "red" ? "text-red" : "muted"}
                >
                  {st.text}
                </div>
              )}

              {replacing === f.host && (
                <div className="inline-drawer">
                  <div className="row">
                    <a href={f.tokenHelp} target="_blank" rel="noreferrer" className="row" style={{ gap: 4, fontSize: 12.5 }}>
                      <span>Create a token</span>
                      <IconExternalLink size={12} />
                    </a>
                    <input
                      type="password"
                      style={{ flex: 1, minWidth: 220 }}
                      value={newToken}
                      onChange={(e) => setNewToken(e.target.value)}
                      placeholder="New token"
                      autoComplete="off"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      loading={savingHost === f.host}
                      disabled={!newToken.trim()}
                      onClick={() => replace(f.host, f.type)}
                    >
                      Test & save
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setReplacing(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        <div style={{ padding: "14px 18px" }}>
          <AddForge reload={reload} />
        </div>
      </div>
    </Card>
  );
}

function AddForge({ reload }: { reload: () => void }) {
  const toast = useToast();
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<{ host: string; projectPath: string; type: ForgeType | null; tokenHelp: string | null } | null>(null);
  const [type, setType] = useState<ForgeType>("gitlab");
  const [token, setToken] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function detect() {
    if (!address.trim()) return;
    setBusy(true);
    setMsg("Detecting…");
    try {
      const d = await setupApi.detect(address);
      setFound(d);
      if (d.type) setType(d.type);
      setMsg(d.type ? `${d.host} is ${d.type === "github" ? "GitHub" : "GitLab"}` : `Couldn't tell what ${d.host} is — pick one.`);
    } catch (e) {
      setMsg(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!found) return;
    setBusy(true);
    setMsg("Checking access…");
    try {
      const r = await setupApi.testForge({ host: found.host, type, token, projectPath: found.projectPath });
      if (!r.ok && !confirm(`Check failed: ${r.error}\nSave anyway (e.g. VPN is down)?`)) {
        setMsg(`✗ ${r.error}`);
        return;
      }
      await setupApi.saveForge({ host: found.host, type, token });
      const host = found.host;
      setFound(null);
      setAddress("");
      setToken("");
      setMsg(r.ok ? `✓ Saved — signed in as ${r.username}` : "Saved without a working check.");
      toast.push(`Connected ${host}`, "success");
      reload();
    } catch (e) {
      setMsg(err(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack-sm">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void detect();
        }}
      >
        <input
          style={{ flex: 1, minWidth: 260 }}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="Git address or MR/PR URL, e.g. git@gitlab.com:group/project.git"
        />
        <Button type="submit" size="sm" loading={busy && !found} disabled={!address.trim()}>
          <IconPlus size={14} /> Add git host
        </Button>
      </form>

      {found && (
        <div className="inline-drawer">
          <div className="row">
            <select aria-label="Forge type" value={type} onChange={(e) => setType(e.target.value as ForgeType)}>
              <option value="gitlab">GitLab</option>
              <option value="github">GitHub</option>
            </select>
            <a href={found.tokenHelp ?? "#"} target="_blank" rel="noreferrer" className="row" style={{ gap: 4, fontSize: 12.5 }}>
              <span>Create a token</span>
              <IconExternalLink size={12} />
            </a>
            <Badge mono>{type === "github" ? "scope: repo" : "scope: api"}</Badge>
            <input
              type="password"
              style={{ flex: 1, minWidth: 200 }}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={`Token for ${found.host}`}
              autoComplete="off"
            />
            <Button size="sm" variant="primary" loading={busy} disabled={!token.trim()} onClick={save}>
              Test & save
            </Button>
          </div>
        </div>
      )}

      {msg && (
        <span className="muted" style={{ fontSize: 12.5 }}>
          {msg}
        </span>
      )}
    </div>
  );
}

// ---- LLM profiles ----

function LlmProfiles({ s, reload }: { s: Settings; reload: () => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<Record<string, { text: string; tone: "muted" | "green" | "red" }>>({});
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [savingKey, setSavingKey] = useState<string | null>(null);

  async function test(p: ProfileInput & { name: string }) {
    setTesting((x) => ({ ...x, [p.name]: true }));
    setStatus((x) => ({ ...x, [p.name]: { text: "Test call…", tone: "muted" } }));
    const r = await setupApi.testLlm(p).catch((e) => ({ ok: false, ms: 0, error: err(e) }));
    setTesting((x) => ({ ...x, [p.name]: false }));
    if (r.ok) {
      const text = `✓ answered in the review format (${(r.ms / 1000).toFixed(1)}s)`;
      setStatus((x) => ({ ...x, [p.name]: { text, tone: "green" } }));
      toast.push(`${p.name}: ${text}`, "success");
    } else {
      const text = `✗ ${r.error}`;
      setStatus((x) => ({ ...x, [p.name]: { text, tone: "red" } }));
      toast.push(`${p.name}: ${r.error}`, "error");
    }
  }

  return (
    <Card
      title="LLM profiles"
      subtitle="Choose which model reviews pull requests and test live responses."
      actions={<Badge>{s.llmProfiles.length} profile(s)</Badge>}
      padded={false}
    >
      {s.shellOverride && (
        <div style={{ padding: "12px 18px 0" }}>
          <div className="alert alert-warning" style={{ marginBottom: 0 }}>
            <IconAlertTriangle size={15} />
            <span className="alert-text">
              <code>{s.shellOverride}</code> is set in the environment that started the panel — it overrides the default profile.
            </span>
          </div>
        </div>
      )}

      <div className="list-divided">
        {s.llmProfiles.length === 0 && (
          <div style={{ padding: "16px 18px" }} className="muted">
            No LLM profiles configured yet. Pick a provider preset below.
          </div>
        )}

        {s.llmProfiles.map((p) => {
          const st = status[p.name];
          const isDefault = p.name === s.defaultLlmProfile;
          return (
            <div key={p.name} style={{ padding: "14px 18px" }}>
              <div className="row-between">
                <div className="row">
                  <strong>{p.name}</strong>
                  <Badge>{p.provider}</Badge>
                  <code>{p.model}</code>
                  {p.baseUrl && (
                    <span className="muted mono" style={{ fontSize: 12 }}>
                      {p.baseUrl}
                    </span>
                  )}
                  {p.provider !== "ollama" &&
                    (p.key ? (
                      <code title="Masked API key">{p.key}</code>
                    ) : (
                      <Badge tone="red" dot>
                        no key!
                      </Badge>
                    ))}
                  {isDefault && (
                    <Badge tone="green" dot>
                      default
                    </Badge>
                  )}
                </div>

                <div className="row">
                  {!isDefault && (
                    <Button
                      size="sm"
                      onClick={() =>
                        setupApi
                          .defaultLlm(p.name)
                          .then(() => {
                            toast.push(`'${p.name}' set as default LLM`, "success");
                            reload();
                          })
                          .catch((e) => toast.push(err(e), "error"))
                      }
                    >
                      <IconCheck size={13} /> Make default
                    </Button>
                  )}
                  <Button
                    size="sm"
                    loading={!!testing[p.name]}
                    onClick={() => test({ name: p.name, provider: p.provider, model: p.model, baseUrl: p.baseUrl })}
                  >
                    Test
                  </Button>
                  {p.provider !== "ollama" && (
                    <Button
                      size="sm"
                      onClick={() => {
                        setKeyFor(keyFor === p.name ? null : p.name);
                        setKey("");
                      }}
                    >
                      <IconKey size={13} /> Replace key
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      if (!confirm(`Remove profile '${p.name}' and its key?`)) return;
                      try {
                        await setupApi.removeLlm(p.name);
                        toast.push(`Removed profile '${p.name}'`, "info");
                        reload();
                      } catch (e) {
                        toast.push(err(e), "error");
                      }
                    }}
                  >
                    <IconTrash size={13} /> Remove
                  </Button>
                </div>
              </div>

              {st && (
                <div
                  style={{ marginTop: 6, fontSize: 12.5 }}
                  className={st.tone === "green" ? "text-green" : st.tone === "red" ? "text-red" : "muted"}
                >
                  {st.text}
                </div>
              )}

              {keyFor === p.name && (
                <div className="inline-drawer">
                  <div className="row">
                    <input
                      type="password"
                      style={{ flex: 1, minWidth: 220 }}
                      value={key}
                      onChange={(e) => setKey(e.target.value)}
                      placeholder="New API key"
                      autoComplete="off"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      loading={savingKey === p.name}
                      disabled={!key.trim()}
                      onClick={async () => {
                        setSavingKey(p.name);
                        try {
                          const profile = { name: p.name, provider: p.provider, model: p.model, baseUrl: p.baseUrl };
                          const r = await setupApi.testLlm({ ...profile, key });
                          if (!r.ok && !confirm(`Test failed: ${r.error}\nSave this key anyway?`)) return;
                          await setupApi.saveLlm({ ...profile, key, makeDefault: p.name === s.defaultLlmProfile });
                          setKeyFor(null);
                          setKey("");
                          toast.push(`API key updated for '${p.name}'`, "success");
                          reload();
                        } catch (e) {
                          toast.push(err(e), "error");
                        } finally {
                          setSavingKey(null);
                        }
                      }}
                    >
                      Test & save
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setKeyFor(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        <div style={{ padding: "14px 18px" }}>
          <AddProfile s={s} reload={reload} />
        </div>
      </div>
    </Card>
  );
}

function AddProfile({ s, reload }: { s: Settings; reload: () => void }) {
  const toast = useToast();
  const [presetIdx, setPresetIdx] = useState<number | null>(null);
  const [form, setForm] = useState<ProfileInput & { name: string }>({ name: "", provider: "anthropic", model: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const preset = presetIdx === null ? null : s.providerPresets[presetIdx]!;

  function pick(i: number) {
    const p = s.providerPresets[i]!;
    const taken = new Set(s.llmProfiles.map((x) => x.name));
    setPresetIdx(i);
    setForm({
      name: taken.has(p.name) ? `${p.name}-2` : p.name,
      provider: p.provider,
      model: p.model ?? "",
      baseUrl: p.baseUrl,
      key: "",
    });
    setMsg(p.hint ?? null);
  }

  async function save() {
    setBusy(true);
    setMsg("Test call…");
    try {
      const r = await setupApi.testLlm(form);
      if (!r.ok && !confirm(`Test failed: ${r.error}\nSave anyway?`)) {
        setMsg(`✗ ${r.error}`);
        return;
      }
      await setupApi.saveLlm({ ...form, makeDefault: true });
      const savedName = form.name;
      setPresetIdx(null);
      setMsg(`✓ '${savedName}' saved as the default${r.ok ? ` (${(r.ms / 1000).toFixed(1)}s)` : ""}`);
      toast.push(`Saved '${savedName}' as default LLM`, "success");
      reload();
    } catch (e) {
      setMsg(err(e));
    } finally {
      setBusy(false);
    }
  }

  const needsUrl = form.provider !== "anthropic";
  const canSave = !!(form.name && form.model && (!needsUrl || form.baseUrl) && (form.provider === "ollama" || form.key));

  return (
    <div className="stack-sm">
      <div className="row">
        <select aria-label="Add an LLM profile" value={presetIdx ?? ""} onChange={(e) => pick(Number(e.target.value))}>
          <option value="" disabled>
            Add a profile…
          </option>
          {s.providerPresets.map((p, i) => (
            <option key={p.label} value={i}>
              {p.label}
            </option>
          ))}
        </select>
        {preset && (
          <Button size="sm" variant="ghost" onClick={() => setPresetIdx(null)}>
            Cancel
          </Button>
        )}
      </div>

      {preset && (
        <div className="inline-drawer">
          <div className="field-grid">
            <label className="field">
              Profile name
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Profile name" />
            </label>
            {needsUrl && (
              <label className="field">
                Base URL
                <input
                  value={form.baseUrl ?? ""}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                  placeholder="Base URL (…/v1)"
                />
              </label>
            )}
            <label className="field">
              Model ID
              <input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="Model id" />
            </label>
            {form.provider !== "ollama" && (
              <label className="field">
                API key
                <input
                  type="password"
                  value={form.key ?? ""}
                  onChange={(e) => setForm({ ...form, key: e.target.value })}
                  placeholder="API key"
                  autoComplete="off"
                />
              </label>
            )}
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <Button size="sm" variant="primary" loading={busy} disabled={!canSave} onClick={save}>
              Test & save
            </Button>
          </div>
        </div>
      )}

      {msg && (
        <span className="muted" style={{ fontSize: 12.5 }}>
          {msg}
        </span>
      )}
    </div>
  );
}
