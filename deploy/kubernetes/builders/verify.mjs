#!/usr/bin/env node
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  if (condition) passed++;
  else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}

const serviceAccount = readFileSync(join(builderDir, "serviceaccount.yaml"), "utf8");
const deployments = readFileSync(join(builderDir, "deployments.yaml"), "utf8");
const services = readFileSync(join(builderDir, "services.yaml"), "utf8");
const kustomization = readFileSync(join(builderDir, "kustomization.yaml.tmpl"), "utf8");
const containerfile = readFileSync(join(builderDir, "image", "Containerfile"), "utf8");
const invocation = readFileSync(join(builderDir, "../../../packages/computer-gateway/image/remote-buildx.sh"), "utf8");
const allManifests = `${serviceAccount}\n${deployments}\n${services}\n${kustomization}`;

assert(serviceAccount.includes("name: mxm-tf-syst-openmausbot-builder-dev"), "dedicated ServiceAccount name");
assert(serviceAccount.includes("namespace: delorean"), "dedicated namespace");
assert(serviceAccount.includes("eks.amazonaws.com/role-arn: arn:aws:iam::620712484131:role/mxm-tf-syst-openmausbot-builder-dev"), "exact IRSA role annotation");
assert(!/kind: (Cluster)?Role(Binding)?\b/.test(allManifests), "no Kubernetes RBAC for builders");
assert(!/(kind: Secret|stringData:|secretKeyRef|AWS_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|docker login)/.test(allManifests), "no inline or static credentials");

for (const architecture of ["amd64", "arm64"]) {
  assert(deployments.includes(`name: openmausbot-builder-${architecture}`), `${architecture} Deployment`);
  assert(services.includes(`name: openmausbot-builder-${architecture}`), `${architecture} Service`);
  assert(deployments.includes(`mxm.kubernetes/node-arch: ${architecture}`), `${architecture} node annotation`);
  assert(deployments.includes(`secretName: openmausbot-buildkit-${architecture}-server-tls`), `${architecture} server credential Secret reference`);
}
assert((deployments.match(/kind: Deployment/g) || []).length === 2, "exactly two dedicated Deployments");
assert((services.match(/kind: Service/g) || []).length === 2, "exactly two dedicated Services");
assert((services.match(/type: ClusterIP/g) || []).length === 2, "both Services are ClusterIP");
assert((services.match(/port: 1234/g) || []).length === 2, "both Services expose BuildKit TLS port 1234");
assert((deployments.match(/serviceAccountName: mxm-tf-syst-openmausbot-builder-dev/g) || []).length === 2, "both builders use the dedicated ServiceAccount");
assert((deployments.match(/cpu: "4"/g) || []).length === 2 && (deployments.match(/memory: 8Gi/g) || []).length === 2, "both builders have CPU and memory limits");
assert((deployments.match(/unix:\/\/\/run\/buildkit\/buildkitd\.sock/g) || []).length === 2, "local readiness socket remains available");
assert((deployments.match(/--tlscacert/g) || []).length === 2, "both builders require a client CA");
assert((deployments.match(/--tlscert/g) || []).length === 2 && (deployments.match(/--tlskey/g) || []).length === 2, "both builders have server TLS credentials");
assert(!/network\.host|allow-insecure-entitlement|hostNetwork|mxm-engineers-admin|kube-builder/.test(allManifests), "no insecure entitlement or shared builder mutation");

assert(containerfile.startsWith("FROM moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c\n"), "BuildKit base is digest pinned");
assert(containerfile.includes("ARG ECR_HELPER_VERSION=0.12.0"), "ECR helper version is pinned");
assert(containerfile.includes("sha256sum -c"), "downloaded helper is checksum verified");
assert(containerfile.includes('{"credsStore":"ecr-login"}'), "Docker config uses only the ECR credential helper");
assert(invocation.includes("--driver remote"), "Buildx invocation uses the remote driver");
assert(!invocation.includes("--driver kubernetes"), "Buildx cannot create Kubernetes workloads");
assert(invocation.includes('DOCKER_CONFIG="$config_dir"') && invocation.includes("mktemp"), "Buildx client state is temporary and outside the workspace");
assert(!/set -x|cat .*tls\.key|echo .*tls\.key/.test(invocation), "invocation does not log private keys");

const renderFixture = mkdtempSync(join(tmpdir(), "openmausbot-builder-verify-"));
let rendered;
try {
  for (const file of ["serviceaccount.yaml", "deployments.yaml", "services.yaml", "kustomization.yaml.tmpl"]) {
    cpSync(join(builderDir, file), join(renderFixture, file));
  }
  cpSync(join(builderDir, "image"), join(renderFixture, "image"), { recursive: true });
  rendered = renderBuilders(digest, renderFixture);
} finally {
  rmSync(renderFixture, { recursive: true, force: true });
}
assert(!rendered.includes("${BUILDER_IMAGE_DIGEST}"), "render leaves no image digest placeholder");
assert((rendered.match(new RegExp(`image: 620712484131\\.dkr\\.ecr\\.us-east-1\\.amazonaws\\.com/syst/openmausbot@${digest}`, "g")) || []).length === 2, "both rendered builders use the exact ECR image digest");
assert(!rendered.includes("image: moby/buildkit"), "render cannot deploy the stock BuildKit image");
assert(rendered.includes("kind: ServiceAccount") && rendered.includes("kind: Service"), "render includes identity and Services");
assert(!/kind: (Cluster)?Role(Binding)?\b/.test(rendered), "render contains no builder Kubernetes permissions");

const invalidRender = spawnSync(process.execPath, [join(builderDir, "render.mjs")], {
  env: { ...process.env, BUILDER_IMAGE_DIGEST: "latest" },
  encoding: "utf8",
});
assert(invalidRender.status !== 0 && invalidRender.stderr.includes("tags and placeholders are forbidden"), "renderer rejects tags and placeholders");
const supplyChainGate = spawnSync(process.execPath, [join(builderDir, "validate-pins.mjs")], { encoding: "utf8" });
assert(supplyChainGate.status === 0, "committed supply-chain pins pass the offline gate");

console.log(`=== Builder verification: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exitCode = 1;
