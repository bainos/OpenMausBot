#!/usr/bin/env node
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { renderBuilders } from "./render.mjs";

const builderDir = dirname(fileURLToPath(import.meta.url));
const digest = `sha256:${"a".repeat(64)}`;
let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}

const serviceAccount = readFileSync(join(builderDir, "serviceaccount.yaml"), "utf8");
const deployments = readFileSync(join(builderDir, "deployments.yaml"), "utf8");
const kustomization = readFileSync(join(builderDir, "kustomization.yaml.tmpl"), "utf8");
const containerfile = readFileSync(join(builderDir, "image", "Containerfile"), "utf8");

assert(serviceAccount.includes("name: mxm-tf-syst-openmausbot-builder-dev"), "dedicated ServiceAccount name");
assert(serviceAccount.includes("namespace: jacopo-binosi"), "dedicated namespace");
assert(serviceAccount.includes("eks.amazonaws.com/role-arn: arn:aws:iam::620712484131:role/mxm-tf-syst-openmausbot-builder-dev"), "exact IRSA role annotation");
assert(serviceAccount.includes("automountServiceAccountToken: true"), "IRSA token automount enabled");
assert(!/kind: (Cluster)?Role(Binding)?\b/.test(`${serviceAccount}\n${deployments}\n${kustomization}`), "no Kubernetes Role, RoleBinding, ClusterRole, or ClusterRoleBinding");
assert(!kustomization.includes("serviceaccount-arns"), "IAM-owned ServiceAccount values are not duplicated");

for (const architecture of ["amd64", "arm64"]) {
  assert(deployments.includes(`name: openmausbot-builder-${architecture}`), `${architecture} Deployment has declarative owner`);
  assert(deployments.includes(`mxm.buildkit/arch: ${architecture}`), `${architecture} architecture labels`);
  assert(deployments.includes(`mxm.kubernetes/node-arch: ${architecture}`), `${architecture} node annotation`);
}
assert((deployments.match(/kind: Deployment/g) || []).length === 2, "exactly two dedicated Deployments");
assert((deployments.match(/serviceAccountName: mxm-tf-syst-openmausbot-builder-dev/g) || []).length === 2, "both builders use only the dedicated ServiceAccount");
assert((deployments.match(/mxm.owner: jacopo.binosi_musixmatch.com/g) || []).length === 2, "both builders declare the same owner");
assert((deployments.match(/mxm.kubernetes\/node-pool: app-batch/g) || []).length === 2, "both builders target app-batch");
assert((deployments.match(/command: \["buildctl", "debug", "workers"\]/g) || []).length === 2, "both readiness probes preserve buildctl workers");
assert(!/network\.host|allow-insecure-entitlement|hostNetwork|mxm-engineers-admin/.test(deployments), "no host networking entitlement or shared builder identity");
assert(!/(kind: Secret|secretKeyRef|AWS_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|docker login)/.test(`${serviceAccount}\n${deployments}`), "no static registry or cloud credentials");

assert(containerfile.startsWith("FROM moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c\n"), "BuildKit base is digest pinned");
assert(containerfile.includes("ARG ECR_HELPER_VERSION=0.12.0"), "ECR helper version is pinned");
assert(containerfile.includes("REQUIRED_UPSTREAM_AMD64_SHA256"), "amd64 checksum remains an explicit supply-chain placeholder");
assert(containerfile.includes("REQUIRED_UPSTREAM_ARM64_SHA256"), "arm64 checksum remains an explicit supply-chain placeholder");
assert(containerfile.includes("sha256sum -c"), "downloaded helper is checksum verified");
assert(containerfile.includes('{"credsStore":"ecr-login"}'), "in-Pod Docker config uses only the ECR credential helper");

const blockedRender = spawnSync(process.execPath, [join(builderDir, "render.mjs")], {
  env: { ...process.env, BUILDER_IMAGE_DIGEST: digest },
  encoding: "utf8",
});
assert(blockedRender.status !== 0 && blockedRender.stderr.includes("builder supply-chain gate blocked"), "renderer refuses to emit rollout manifests while supply-chain pins are incomplete");

const renderFixture = mkdtempSync(join(tmpdir(), "openmausbot-builder-verify-"));
let rendered;
try {
  for (const file of ["serviceaccount.yaml", "deployments.yaml", "kustomization.yaml.tmpl"]) {
    cpSync(join(builderDir, file), join(renderFixture, file));
  }
  cpSync(join(builderDir, "image"), join(renderFixture, "image"), { recursive: true });
  writeFileSync(join(renderFixture, "image", "Containerfile"), containerfile
    .replace("REQUIRED_UPSTREAM_AMD64_SHA256", "1".repeat(64))
    .replace("REQUIRED_UPSTREAM_ARM64_SHA256", "2".repeat(64)));
  rendered = renderBuilders(digest, renderFixture);
} finally {
  rmSync(renderFixture, { recursive: true, force: true });
}
assert(!rendered.includes("${BUILDER_IMAGE_DIGEST}"), "render leaves no image digest placeholder");
assert((rendered.match(new RegExp(`image: 620712484131\\.dkr\\.ecr\\.us-east-1\\.amazonaws\\.com/syst/openmausbot@${digest}`, "g")) || []).length === 2, "both rendered builders use the exact ECR image digest");
assert(!rendered.includes("image: moby/buildkit"), "render cannot deploy the stock BuildKit image");
assert(rendered.includes("kind: ServiceAccount"), "render includes the dedicated ServiceAccount");
assert(!/kind: (Cluster)?Role(Binding)?\b/.test(rendered), "render contains no broad Kubernetes permissions");

const invalidRender = spawnSync(process.execPath, [join(builderDir, "render.mjs")], {
  env: { ...process.env, BUILDER_IMAGE_DIGEST: "latest" },
  encoding: "utf8",
});
assert(invalidRender.status !== 0 && invalidRender.stderr.includes("tags and placeholders are forbidden"), "renderer rejects tags and placeholders");

const supplyChainGate = spawnSync(process.execPath, [join(builderDir, "validate-pins.mjs")], { encoding: "utf8" });
assert(supplyChainGate.status !== 0 && supplyChainGate.stderr.includes("builder supply-chain gate blocked"), "release gate fails while upstream checksums are placeholders");

console.log(`=== Builder verification: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exitCode = 1;
