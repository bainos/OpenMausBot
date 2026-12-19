import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { renderKustomization, validateBuilderImageDigest } from "./render.mjs";
import { validateImagePins } from "./validate-pins.mjs";

const builderDir = dirname(fileURLToPath(import.meta.url));
const containerfile = readFileSync(join(builderDir, "image", "Containerfile"), "utf8");
const template = readFileSync(join(builderDir, "kustomization.yaml.tmpl"), "utf8");
const digest = `sha256:${"a".repeat(64)}`;

test("builder image digest requires a complete lowercase SHA256", () => {
  assert.equal(validateBuilderImageDigest(digest), digest);
  for (const invalid of ["", "latest", "${BUILDER_IMAGE_DIGEST}", "sha256:abc", `sha256:${"A".repeat(64)}`]) {
    assert.throws(() => validateBuilderImageDigest(invalid), /complete lowercase sha256 digest/);
  }
});

test("kustomization rendering substitutes only a validated digest", () => {
  const rendered = renderKustomization(template, digest);
  assert.match(rendered, new RegExp(`digest: ${digest}`));
  assert.doesNotMatch(rendered, /\$\{BUILDER_IMAGE_DIGEST\}/);
  assert.throws(() => renderKustomization("digest: fixed", digest), /missing BUILDER_IMAGE_DIGEST/);
});

test("committed supply-chain placeholders are blocked", () => {
  assert.throws(
    () => validateImagePins(containerfile),
    /ECR_HELPER_SHA256_AMD64[\s\S]*ECR_HELPER_SHA256_ARM64/,
  );
});

test("verified checksum values pass without changing the approved pins", () => {
  const pinned = containerfile
    .replace("REQUIRED_UPSTREAM_AMD64_SHA256", "1".repeat(64))
    .replace("REQUIRED_UPSTREAM_ARM64_SHA256", "2".repeat(64));
  assert.equal(validateImagePins(pinned), true);
});

test("base image and helper version cannot drift silently", () => {
  const wrongBase = containerfile.replace("806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c", "0".repeat(64));
  assert.throws(() => validateImagePins(wrongBase), /base must remain pinned/);
  const wrongVersion = containerfile.replace("ARG ECR_HELPER_VERSION=0.12.0", "ARG ECR_HELPER_VERSION=0.11.0");
  assert.throws(() => validateImagePins(wrongVersion), /version must remain 0.12.0/);
});
