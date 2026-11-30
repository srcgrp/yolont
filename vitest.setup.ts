import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs before each test file is imported: every file gets its own config/data dirs (paths.ts
// reads them at load), so one file's credentials.json can't leak into another, and no test
// ever touches the real ~/.config/yolont, ~/.local/share/yolont or OS keychain.
const sandbox = mkdtempSync(join(tmpdir(), "yolont-test-"));
process.env.YOLONT_CONFIG_DIR = join(sandbox, "config");
process.env.YOLONT_DATA_DIR = join(sandbox, "data");
process.env.YOLONT_NO_KEYCHAIN = "1";
