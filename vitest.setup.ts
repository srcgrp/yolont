import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs before each test file is imported: every file gets its own config/data dirs (paths.ts
// reads them at load), so one file's credentials.json can't leak into another, and no test
// ever touches the real ~/.config/ethos, ~/.local/share/ethos or OS keychain.
const sandbox = mkdtempSync(join(tmpdir(), "ethos-test-"));
process.env.ETHOS_CONFIG_DIR = join(sandbox, "config");
process.env.ETHOS_DATA_DIR = join(sandbox, "data");
process.env.ETHOS_NO_KEYCHAIN = "1";
