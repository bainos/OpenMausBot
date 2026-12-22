import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { renderKustomization, validateBuilderImageDigest, validateControllerImageDigest } from "./render.mjs";
import { validateImagePins } from "./validate-pins.mjs";

const builderDir = dirname(fileURLToPath(import.meta.url));
const containerfile = readFileSync(join(builderDir, "image", "Containerfile"), "utf8");
const template = readFileSync(join(builderDir, "kustomization.yaml.tmpl"), "utf8");
const digest = `sha256:${"a".repeat(64)}`;
const controllerDigest = `sha256:${"b".repeat(64)}`;

test("builder image digest requires a complete lowercase SHA256", () => {
  assert.equal(validateBuilderImageDigest(digest), digest);
  for (const invalid of ["", "latest", "${BUILDER_IMAGE_DIGEST}", "sha256:abc", `sha256:${"A".repeat(64)}`]) {
    assert.throws(() => validateBuilderImageDigest(invalid), /complete lowercase sha256 digest/);
  }
});

test("kustomization rendering substitutes only a validated digest", () => {
  const rendered = renderKustomization(template, digest, controllerDigest);
  assert.match(rendered, new RegExp(`digest: ${digest}`));
  assert.match(rendered, new RegExp(`digest: ${controllerDigest}`));
  assert.doesNotMatch(rendered, /\$\{(BUILDER|CONTROLLER)_IMAGE_DIGEST\}/);
  assert.throws(() => renderKustomization("digest: fixed", digest, controllerDigest), /missing BUILDER_IMAGE_DIGEST/);
  assert.throws(() => renderKustomization(template, digest, "latest"), /CONTROLLER_IMAGE_DIGEST/);
  assert.equal(validateControllerImageDigest(controllerDigest), controllerDigest);
});

test("committed BuildKit and ECR helper pins pass offline validation", () => {
  assert.equal(validateImagePins(containerfile), true);
  assert.match(containerfile, /ECR_HELPER_SHA256_AMD64=a22ab6d59dbac777b8fb31984709461da00a4c778b6ae14c8d3729e8d5ded1a6/);
  assert.match(containerfile, /ECR_HELPER_SHA256_ARM64=5bdd30fb6c7a92462f5b454cce1aa906ca7926a6c2e39efad9613a7bf7661fac/);
});

test("base image, helper version, and checksums cannot drift silently", () => {
  const wrongBase = containerfile.replace("806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c", "0".repeat(64));
  assert.throws(() => validateImagePins(wrongBase), /base must remain pinned/);
  const wrongVersion = containerfile.replace("ARG ECR_HELPER_VERSION=0.12.0", "ARG ECR_HELPER_VERSION=0.11.0");
  assert.throws(() => validateImagePins(wrongVersion), /version must remain 0.12.0/);
  const wrongChecksum = containerfile.replace("a22ab6d59dbac777b8fb31984709461da00a4c778b6ae14c8d3729e8d5ded1a6", "0".repeat(64));
  assert.throws(() => validateImagePins(wrongChecksum), /ECR_HELPER_SHA256_AMD64/);
});
