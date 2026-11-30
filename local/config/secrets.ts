import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CONFIG_DIR } from "../paths.js";

/**
 * Secret names: `forge:<host>` (git token), `llm:<profile>` (LLM key), `jev` (typesafe.ai).
 *
 * Backend: the OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret
 * Service) when it works; otherwise ~/.config/yolont/credentials.json, mode 0600.
 * That file is AES-256-GCM encrypted when YOLONT_PASSPHRASE is set. Without a passphrase it
 * stays plaintext: a key kept on the same disk would be obfuscation, not protection.
 * Reads check the keychain, then the file, so a secret saved while the keychain was
 * unavailable (e.g. over SSH) is still found later.
 */
const SERVICE = "yolont";
/** Keychain service from before the rename: read once and copied over. */
const OLD_SERVICE = "ethos";
export const CREDENTIALS_PATH = join(CONFIG_DIR, "credentials.json");

interface KeyringEntry {
  getPassword(): string | null | undefined;
  setPassword(v: string): void;
  deletePassword(): boolean | void;
}
type EntryCtor = new (service: string, account: string) => KeyringEntry;

let keyringCtor: EntryCtor | null | undefined;
/** null when the native module is missing or there's no keychain service (headless Linux, WSL, CI). */
function keyring(): EntryCtor | null {
  if (keyringCtor !== undefined) return keyringCtor;
  keyringCtor = null;
  if (process.env.YOLONT_NO_KEYCHAIN === "1") return null;
  try {
    const { Entry } = createRequire(import.meta.url)("@napi-rs/keyring") as { Entry: EntryCtor };
    new Entry(SERVICE, "__probe__").getPassword(); // throws when no Secret Service is running
    keyringCtor = Entry;
  } catch {
    /* fall back to file */
  }
  return keyringCtor;
}

export function secretBackend(): "keychain" | "file (encrypted)" | "file (plaintext 0600)" {
  if (keyring()) return "keychain";
  return process.env.YOLONT_PASSPHRASE ? "file (encrypted)" : "file (plaintext 0600)";
}

// ---- file backend ----

type FileShape = { v: 1; secrets: Record<string, string> } | { v: 1; enc: { salt: string; iv: string; tag: string; data: string } };

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32);
}

function readFileSecrets(): Record<string, string> {
  if (!existsSync(CREDENTIALS_PATH)) return {};
  const raw = JSON.parse(readFileSync(CREDENTIALS_PATH, "utf8")) as FileShape;
  if ("secrets" in raw) return raw.secrets;
  const passphrase = process.env.YOLONT_PASSPHRASE;
  if (!passphrase) throw new Error(`${CREDENTIALS_PATH} is encrypted — set YOLONT_PASSPHRASE to read it.`);
  const d = createDecipheriv("aes-256-gcm", deriveKey(passphrase, Buffer.from(raw.enc.salt, "base64")), Buffer.from(raw.enc.iv, "base64"));
  d.setAuthTag(Buffer.from(raw.enc.tag, "base64"));
  try {
    return JSON.parse(Buffer.concat([d.update(Buffer.from(raw.enc.data, "base64")), d.final()]).toString("utf8"));
  } catch {
    throw new Error(`Could not decrypt ${CREDENTIALS_PATH} — wrong YOLONT_PASSPHRASE?`);
  }
}

function writeFileSecrets(secrets: Record<string, string>): void {
  mkdirSync(dirname(CREDENTIALS_PATH), { recursive: true });
  let body: FileShape = { v: 1, secrets };
  const passphrase = process.env.YOLONT_PASSPHRASE;
  if (passphrase) {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
    const data = Buffer.concat([c.update(JSON.stringify(secrets), "utf8"), c.final()]);
    body = { v: 1, enc: { salt: salt.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") } };
  }
  writeFileSync(CREDENTIALS_PATH, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  chmodSync(CREDENTIALS_PATH, 0o600); // mode only applies on create
}

// ---- public API ----

export function getSecret(name: string): string | undefined {
  const Entry = keyring();
  if (Entry) {
    const v = new Entry(SERVICE, name).getPassword();
    if (v) return v;
    const old = (() => {
      try {
        return new Entry(OLD_SERVICE, name).getPassword();
      } catch {
        return null;
      }
    })();
    if (old) {
      new Entry(SERVICE, name).setPassword(old);
      return old;
    }
  }
  return readFileSecrets()[name];
}

export function setSecret(name: string, value: string): void {
  const Entry = keyring();
  if (Entry) {
    new Entry(SERVICE, name).setPassword(value);
    // Don't leave an older copy behind in the file that a later read could shadow.
    const file = readFileSecrets();
    if (name in file) {
      delete file[name];
      writeFileSecrets(file);
    }
    return;
  }
  writeFileSecrets({ ...readFileSecrets(), [name]: value });
}

export function deleteSecret(name: string): void {
  const Entry = keyring();
  if (Entry) {
    for (const service of [SERVICE, OLD_SERVICE]) {
      try {
        new Entry(service, name).deletePassword();
      } catch {
        /* not there */
      }
    }
  }
  const file = readFileSecrets();
  if (name in file) {
    delete file[name];
    writeFileSecrets(file);
  }
}

/** "glpat-abc…3f2a" -> "glpa••••3f2a" — for display only. */
export function maskSecret(v: string | undefined): string {
  if (!v) return "(not set)";
  return v.length <= 8 ? "••••" : `${v.slice(0, 4)}••••${v.slice(-4)}`;
}
