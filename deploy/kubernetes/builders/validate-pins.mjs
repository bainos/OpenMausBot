#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const builderDir = dirname(fileURLToPath(import.meta.url));
const expectedBase = "moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";
const checksumPattern = /^[0-9a-f]{64}$/;

export function validateImagePins(containerfile) {
  const errors = [];
  if (!containerfile.includes(`FROM ${expectedBase}\n`)) {
    errors.push("BuildKit base must remain pinned to the approved multi-architecture digest");
  }
  if (!/^ARG ECR_HELPER_VERSION=0\.12\.0$/m.test(containerfile)) {
    errors.push("ECR helper version must remain 0.12.0");
  }
  for (const architecture of ["AMD64", "ARM64"]) {
    const match = containerfile.match(new RegExp(`^ARG ECR_HELPER_SHA256_${architecture}=(.+)$`, "m"));
    if (!match || !checksumPattern.test(match[1])) {
      errors.push(`ECR_HELPER_SHA256_${architecture} must be filled from the signed/checksummed upstream v0.12.0 release`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`builder supply-chain gate blocked:\n- ${errors.join("\n- ")}`);
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    validateImagePins(readFileSync(join(builderDir, "image", "Containerfile"), "utf8"));
    console.log("Builder supply-chain pins are complete; retain the upstream verification evidence with the release record.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
