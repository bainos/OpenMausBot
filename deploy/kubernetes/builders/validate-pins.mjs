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
  const expectedHelperChecksums = {
    AMD64: "a22ab6d59dbac777b8fb31984709461da00a4c778b6ae14c8d3729e8d5ded1a6",
    ARM64: "5bdd30fb6c7a92462f5b454cce1aa906ca7926a6c2e39efad9613a7bf7661fac",
  };
  for (const [architecture, expected] of Object.entries(expectedHelperChecksums)) {
    const match = containerfile.match(new RegExp(`^ARG ECR_HELPER_SHA256_${architecture}=(.+)$`, "m"));
    if (!match || !checksumPattern.test(match[1]) || match[1] !== expected) {
      errors.push(`ECR_HELPER_SHA256_${architecture} must remain the verified upstream v0.12.0 checksum`);
    }
  }
  if (!containerfile.includes("amazon-ecr-credential-helper-releases.s3.us-east-2.amazonaws.com/${ECR_HELPER_VERSION}/linux-${TARGETARCH}/docker-credential-ecr-login")) {
    errors.push("ECR helper must use the versioned upstream release URL");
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
