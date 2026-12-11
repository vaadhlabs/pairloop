import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// No test may read the real personal rules folder: point it at an empty temp folder.
process.env.PAIRLOOP_CONFIG_DIR = mkdtempSync(join(tmpdir(), "pairloop-test-config-"));
