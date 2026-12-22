import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

const builderDir = dirname(fileURLToPath(import.meta.url));
const script = join(builderDir, "image", "restart-buildkitd-on-tls-change.sh");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("timed out waiting for buildkitd restart signal");
}

test("mounted TLS changes restart buildkitd on every renewal", { timeout: 10000 }, async () => {
  const fixture = mkdtempSync(join(tmpdir(), "openmausbot-renewal-test-"));
  const tlsDir = join(fixture, "tls");
  const fakeBin = join(fixture, "bin");
  const signalLog = join(fixture, "signals.log");
  mkdirSync(tlsDir);
  mkdirSync(fakeBin);
  for (const file of ["ca.crt", "tls.crt", "tls.key"]) writeFileSync(join(tlsDir, file), `initial-${file}\n`);
  const fakePkill = join(fakeBin, "pkill");
  writeFileSync(fakePkill, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${signalLog}"\n`);
  chmodSync(fakePkill, 0o755);

  const child = spawn("sh", [script], {
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      BUILDKIT_TLS_DIR: tlsDir,
      BUILDKIT_TLS_WATCH_INTERVAL_SECONDS: "0.05",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  try {
    await delay(150);
    assert.equal(existsSync(signalLog), false, "no restart before credentials change");
    writeFileSync(join(tlsDir, "tls.crt"), "renewed-server-certificate\n");
    await waitFor(() => existsSync(signalLog) && readFileSync(signalLog, "utf8").includes("-x buildkitd"));
    writeFileSync(join(tlsDir, "ca.crt"), "renewed-ca-certificate\n");
    await waitFor(() => existsSync(signalLog) && readFileSync(signalLog, "utf8").trim().split("\n").length === 2);
    assert.deepEqual(readFileSync(signalLog, "utf8").trim().split("\n"), ["-x buildkitd", "-x buildkitd"]);
    assert.equal(stderr, "");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, delay(2000)]);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(fixture, { recursive: true, force: true });
  }
});
