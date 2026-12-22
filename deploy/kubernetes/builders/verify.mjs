#!/usr/bin/env node
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { renderBuilders } from "./render.mjs";

const builderDir = dirname(fileURLToPath(import.meta.url));
const digest = `sha256:${"a".repeat(64)}`;
const controllerDigest = `sha256:${"b".repeat(64)}`;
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
const pki = readFileSync(join(builderDir, "pki.yaml"), "utf8");
const kustomization = readFileSync(join(builderDir, "kustomization.yaml.tmpl"), "utf8");
const containerfile = readFileSync(join(builderDir, "image", "Containerfile"), "utf8");
const invocation = readFileSync(join(builderDir, "../../../packages/computer-gateway/image/remote-buildx.sh"), "utf8");
const renewal = readFileSync(join(builderDir, "image", "restart-buildkitd-on-tls-change.sh"), "utf8");
const readme = readFileSync(join(builderDir, "README.md"), "utf8");
const builderManifests = `${serviceAccount}\n${deployments}\n${services}\n${pki}`;

assert(serviceAccount.includes("name: mxm-tf-syst-openmausbot-builder-dev"), "dedicated ServiceAccount name");
assert(serviceAccount.includes("namespace: delorean"), "dedicated namespace");
assert(serviceAccount.includes("eks.amazonaws.com/role-arn: arn:aws:iam::620712484131:role/mxm-tf-syst-openmausbot-builder-dev"), "exact IRSA role annotation");
assert(!/kind: (Cluster)?Role(Binding)?\b/.test(builderManifests), "no Kubernetes RBAC for the builder ServiceAccount");
assert(!/(kind: Secret|stringData:|secretKeyRef|AWS_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|docker login)/.test(builderManifests), "no inline or static credentials");

const builderLabels = {
  "mxm.team: core": 4,
  "mxm.context: delorean": 4,
  "mxm.app: openmausbot-builder": 4,
  "mxm.product: openmausbot": 4,
};
for (const [label, deploymentCount] of Object.entries(builderLabels)) {
  assert((deployments.match(new RegExp(label.replaceAll(".", "\\."), "g")) || []).length === deploymentCount, `${label} on both Deployments and both Pod templates`);
  assert((services.match(new RegExp(label.replaceAll(".", "\\."), "g")) || []).length === 2, `${label} on both Services`);
  assert((pki.match(new RegExp(label.replaceAll(".", "\\."), "g")) || []).length === 5, `${label} on all five PKI resources`);
}
assert((serviceAccount.match(/mxm.team: core/g) || []).length === 1, "ServiceAccount has mxm.team");
assert((serviceAccount.match(/mxm.context: delorean/g) || []).length === 1, "ServiceAccount has mxm.context");
assert((serviceAccount.match(/mxm.app: openmausbot-builder/g) || []).length === 1, "ServiceAccount has mxm.app");
assert((serviceAccount.match(/mxm.product: openmausbot/g) || []).length === 1, "ServiceAccount preserves mxm.product");
assert((deployments.match(/mxm.owner: jacopo.binosi_musixmatch.com/g) || []).length === 2, "existing owner labels are preserved");

for (const architecture of ["amd64", "arm64"]) {
  assert(deployments.includes(`name: openmausbot-builder-${architecture}`), `${architecture} Deployment`);
  assert(services.includes(`name: openmausbot-builder-${architecture}`), `${architecture} Service`);
  assert(deployments.includes(`mxm.kubernetes/node-arch: ${architecture}`), `${architecture} node annotation`);
  assert(deployments.includes(`secretName: openmausbot-buildkit-${architecture}-server-tls`), `${architecture} server credential Secret reference`);
  assert(pki.includes(`name: openmausbot-buildkit-${architecture}-server`), `${architecture} server Certificate`);
  assert(pki.includes(`- openmausbot-builder-${architecture}.delorean.svc.cluster.local`), `${architecture} full DNS SAN`);
  assert(pki.includes(`- openmausbot-builder-${architecture}.delorean.svc`), `${architecture} short DNS SAN`);
}
assert((deployments.match(/kind: Deployment/g) || []).length === 2, "exactly two dedicated builder Deployments");
assert((services.match(/kind: Service/g) || []).length === 2, "exactly two dedicated Services");
assert((services.match(/type: ClusterIP/g) || []).length === 2, "both Services are ClusterIP");
assert((services.match(/port: 1234/g) || []).length === 2, "both Services expose BuildKit TLS port 1234");
assert((deployments.match(/serviceAccountName: mxm-tf-syst-openmausbot-builder-dev/g) || []).length === 2, "both builders use the dedicated ServiceAccount");
assert((deployments.match(/cpu: "4"/g) || []).length === 2 && (deployments.match(/memory: 8Gi/g) || []).length === 2, "both builders have CPU and memory limits");
assert((deployments.match(/unix:\/\/\/run\/buildkit\/buildkitd\.sock/g) || []).length === 2, "local readiness socket remains available");
assert((deployments.match(/shareProcessNamespace: true/g) || []).length === 2, "TLS sidecars share the buildkitd process namespace");
assert((deployments.match(/restartPolicy: Always/g) || []).length === 2, "buildkitd restarts after a renewal signal");
assert((deployments.match(/name: tls-refresh/g) || []).length === 2, "each builder has its own renewal sidecar");
assert((deployments.match(/restart-buildkitd-on-tls-change\.sh/g) || []).length === 2, "renewal sidecars run the declared watcher");
assert((deployments.match(/memory: 128Mi/g) || []).length === 2, "renewal sidecars have resource limits");
assert((deployments.match(/--tlscacert/g) || []).length === 2, "both builders require a client CA");
assert((deployments.match(/--tlscert/g) || []).length === 2 && (deployments.match(/--tlskey/g) || []).length === 2, "both builders have server TLS credentials");
assert(!/network\.host|allow-insecure-entitlement|hostNetwork|mxm-engineers-admin|kube-builder/.test(builderManifests), "no insecure entitlement or shared builder mutation");

assert((pki.match(/^kind: Issuer$/gm) || []).length === 2, "self-signed bootstrap and CA Issuers are declared");
assert((pki.match(/kind: Certificate/g) || []).length === 3, "CA and both server Certificates are declared");
assert(pki.includes("selfSigned: {}") && pki.includes("isCA: true"), "CA bootstrap is fully declarative");
assert(pki.includes("ca:\n    secretName: openmausbot-buildkit-ca"), "server and client Issuer uses the declared CA");
assert((pki.match(/issuerRef:\n    name: openmausbot-buildkit-ca/g) || []).length === 2, "all server Certificates use the same CA Issuer");
assert((pki.match(/duration: 2160h/g) || []).length === 2 && (pki.match(/renewBefore: 720h/g) || []).length === 2, "server certificates renew before expiry");
assert(pki.includes("duration: 87600h") && pki.includes("renewBefore: 8760h"), "CA renewal is declared");
assert(pki.includes("rotationPolicy: Never"), "CA renewal preserves trust while server and client keys rotate");

assert(containerfile.startsWith("FROM moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c\n"), "BuildKit base is digest pinned");
assert(containerfile.includes("ARG ECR_HELPER_VERSION=0.12.0"), "ECR helper version is pinned");
assert(containerfile.includes("sha256sum -c"), "downloaded helper is checksum verified");
assert(containerfile.includes('{"credsStore":"ecr-login"}'), "Docker config uses only the ECR credential helper");
assert(containerfile.includes("COPY restart-buildkitd-on-tls-change.sh /usr/local/bin/restart-buildkitd-on-tls-change.sh"), "pinned builder image contains the renewal watcher");
assert(renewal.includes("sha256sum \"$tls_dir/ca.crt\" \"$tls_dir/tls.crt\" \"$tls_dir/tls.key\""), "watcher fingerprints CA and server credentials");
assert(renewal.includes("pkill -x buildkitd") && !renewal.includes("pkill -f"), "watcher terminates only buildkitd");
assert(renewal.includes('current="$next"'), "successful restart advances the renewal fingerprint");
assert(!/reloader|stakater/i.test(`${deployments}\n${renewal}\n${kustomization}`), "renewal needs no external Reloader");
assert(invocation.includes("--driver remote"), "Buildx invocation uses the remote driver");
assert(!invocation.includes("--driver kubernetes"), "Buildx cannot create Kubernetes workloads");
assert(invocation.includes('DOCKER_CONFIG="$config_dir"') && invocation.includes("mktemp"), "Buildx client state is temporary and outside the workspace");
assert(invocation.includes("create_builder --append") && invocation.includes("platform=linux/amd64,linux/arm64"), "one Buildx build uses both architecture endpoints");
assert(readme.includes("openmausbot-remote-buildx multi --push"), "documented publishing uses one multi-arch build");
assert(!/openmausbot-remote-buildx (amd64|arm64) --push/.test(readme), "documentation never overwrites one tag with separate architecture pushes");
assert(!/set -x|cat .*tls\.key|echo .*tls\.key/.test(invocation), "invocation does not log private keys");

const renderFixture = mkdtempSync(join(tmpdir(), "openmausbot-builder-verify-"));
let rendered;
try {
  for (const file of ["serviceaccount.yaml", "pki.yaml", "deployments.yaml", "services.yaml", "kustomization.yaml.tmpl"]) {
    cpSync(join(builderDir, file), join(renderFixture, file));
  }
  cpSync(join(builderDir, "image"), join(renderFixture, "image"), { recursive: true });
  rendered = renderBuilders(digest, controllerDigest, renderFixture);
} finally {
  rmSync(renderFixture, { recursive: true, force: true });
}
assert(!/\$\{(BUILDER|CONTROLLER)_IMAGE_DIGEST\}/.test(rendered), "render leaves no image digest placeholders");
for (const label of Object.keys(builderLabels)) {
  assert((rendered.match(new RegExp(label.replaceAll(".", "\\."), "g")) || []).length === 12, `${label} covers every builder Deployment, Pod template, Service, ServiceAccount, and PKI resource`);
}
assert((rendered.match(new RegExp(`image: 620712484131\\.dkr\\.ecr\\.us-east-1\\.amazonaws\\.com/syst/openmausbot@${digest}`, "g")) || []).length === 4, "builder and renewal sidecar images use the exact ECR digest");
assert(rendered.includes(`image: 620712484131.dkr.ecr.us-east-1.amazonaws.com/syst/openmausbot/controller@${controllerDigest}`), "controller uses its approved image digest");
assert(!rendered.includes("image: moby/buildkit"), "render cannot deploy the stock BuildKit image");
assert(rendered.includes("kind: ServiceAccount") && rendered.includes("kind: Service"), "render includes identity and Services");
assert(rendered.includes("kind: Role\n") && rendered.includes("kind: RoleBinding\n"), "render includes the namespaced computer controller RBAC");
assert(rendered.includes("name: projects.mausbot.io"), "render includes the Project CRD required by project mode");
assert(rendered.includes("kind: ServiceAccount\nmetadata:\n  name: legacy-computer-controller"), "render includes the legacy controller ServiceAccount");
assert(rendered.includes("kind: Role\nmetadata:\n  name: legacy-computer-controller"), "render includes the legacy controller Role");
assert(rendered.includes("kind: RoleBinding\nmetadata:\n  name: legacy-computer-controller"), "render includes the legacy controller RoleBinding");
assert(rendered.includes("kind: Deployment\nmetadata:\n  name: legacy-computer-controller"), "render includes the legacy controller Deployment");
assert(rendered.includes("kind: Deployment\nmetadata:\n  name: computer-controller"), "render includes the project controller Deployment");
assert(rendered.includes("name: CONTROLLER_MODE\n          value: legacy"), "legacy Deployment preserves legacy reconciliation mode");
assert(rendered.includes("name: CONTROLLER_MODE\n          value: project"), "project Deployment preserves project reconciliation mode");
const legacyRole = rendered.split("kind: Role\nmetadata:\n  name: legacy-computer-controller")[1]?.split("\n---\n")[0] ?? "";
assert(legacyRole.includes("cert-manager.io") && legacyRole.includes("resources:\n  - secrets"), "Buildx Certificate and Secret permissions remain on the legacy Role");
assert(!/kind: ClusterRole(Binding)?\b/.test(rendered), "render contains no cluster-wide RBAC");
const roleBinding = rendered.split("kind: RoleBinding\n")[1]?.split("\n---\n")[0] ?? "";
assert(roleBinding.includes("name: computer-controller") && roleBinding.includes("namespace: delorean"), "controller RoleBinding subject and watch namespace agree");
assert(!roleBinding.includes("mxm-tf-syst-openmausbot-builder-dev"), "builder ServiceAccount has no RoleBinding");
assert((rendered.match(/namespace: delorean/g) || []).length >= 10, "controller, PKI, builders, and RBAC are reconciled in delorean");
assert(rendered.includes("fieldPath: metadata.namespace"), "controller watch namespace follows its delorean Pod namespace");

const invalidRender = spawnSync(process.execPath, [join(builderDir, "render.mjs")], {
  env: { ...process.env, BUILDER_IMAGE_DIGEST: "latest", CONTROLLER_IMAGE_DIGEST: controllerDigest },
  encoding: "utf8",
});
assert(invalidRender.status !== 0 && invalidRender.stderr.includes("tags and placeholders are forbidden"), "renderer rejects tags and placeholders");
const supplyChainGate = spawnSync(process.execPath, [join(builderDir, "validate-pins.mjs")], { encoding: "utf8" });
assert(supplyChainGate.status === 0, "committed supply-chain pins pass the offline gate");

console.log(`=== Builder verification: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exitCode = 1;
