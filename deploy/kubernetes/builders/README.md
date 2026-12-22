# Dedicated OpenMausBot builders

This Kustomize package declares two remote BuildKit builders in `delorean`:
`openmausbot-builder-amd64` and `openmausbot-builder-arm64`. Each has its own
Deployment and ClusterIP Service on TCP port 1234. The shared `kube-builder0`
and `kube-builder-arm640` workloads are not referenced or changed.

**The source is not apply-ready.** A reviewed multi-architecture builder image
and controller image must first be published to ECR, scanned, and supplied by
digest to the local renderer. This repository change does not build, publish,
deploy, or create infrastructure.

## Identity and API boundary

- Namespace and ServiceAccount: `delorean` /
  `mxm-tf-syst-openmausbot-builder-dev`.
- IRSA role: `arn:aws:iam::620712484131:role/mxm-tf-syst-openmausbot-builder-dev`.
- Exact OIDC subject:
  `system:serviceaccount:delorean:mxm-tf-syst-openmausbot-builder-dev`.
- The builder ServiceAccount has no Role, RoleBinding, ClusterRole, or
  ClusterRoleBinding. ECR access uses IRSA, not Kubernetes API permissions.
  The separate `computer-controller` Role is only for Computer reconciliation.
- Buildx clients use only the `remote` driver. Do not use the `kubernetes`
  driver, a Kubernetes driver option, or a setup action that creates builder
  Deployments. Buildx is never an owner or mutator of these Deployments.

The IAM policy, role trust, and ServiceAccount annotation remain subject to
the owning IAM repository's review. No static AWS keys, ECR passwords, or
client-side `docker login` credentials are accepted here.

## Image pins

`image/Containerfile` pins the multi-architecture BuildKit base as
`moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c`
and `amazon-ecr-credential-helper` 0.12.0. The architecture-specific binaries
use the versioned upstream S3 release URL and these upstream-published
SHA256 files:

- amd64: `a22ab6d59dbac777b8fb31984709461da00a4c778b6ae14c8d3729e8d5ded1a6`
  (`https://amazon-ecr-credential-helper-releases.s3.us-east-2.amazonaws.com/0.12.0/linux-amd64/docker-credential-ecr-login.sha256`)
- arm64: `5bdd30fb6c7a92462f5b454cce1aa906ca7926a6c2e39efad9613a7bf7661fac`
  (`https://amazon-ecr-credential-helper-releases.s3.us-east-2.amazonaws.com/0.12.0/linux-arm64/docker-credential-ecr-login.sha256`)

The image build context is `deploy/kubernetes/builders/image`, which also
contains the renewal watcher copied into the image. Run `node
deploy/kubernetes/builders/validate-pins.mjs` for the offline drift check.
This validates repository pins, not upstream signature provenance or the
derived image's vulnerability status.

## mTLS contract

`pki.yaml` declares the complete cert-manager PKI: a self-signed bootstrap
Issuer, a CA Certificate and Secret, a CA Issuer, and one server Certificate
per builder. The CA Certificate renews one year before its ten-year expiry
without rotating its key, preserving the trust anchor; server Certificates
renew after 60 days of their 90-day duration and rotate their ECDSA P-256 keys.
No manual PKI or pre-existing server Secret is required. cert-manager itself
remains a cluster prerequisite, but its nondefault certificate-owner-reference
flag is not required.

Each Deployment mounts its cert-manager-managed Secret, projects exactly
`ca.crt`, `tls.crt`, and `tls.key` read-only with mode 0400 for root-running
`buildkitd`, and starts with `--tlscacert`, `--tlscert`, and `--tlskey`.
Because `buildkitd` reads these files only at startup, each Pod also runs a
`tls-refresh` sidecar from the same pinned image. With the Pod's shared process
namespace, the sidecar fingerprints all three files every 30 seconds and, on a
change, terminates only the `buildkitd` process. The Deployment's
`restartPolicy: Always` starts it again with the renewed mounted credentials;
the sidecar retries until the termination signal succeeds. This requires no external
Reloader or annotation controller.

- `openmausbot-buildkit-amd64-server-tls`
- `openmausbot-buildkit-arm64-server-tls`

Each server Certificate includes the short, namespace-qualified, and full
cluster DNS SANs for its Service. Server and client Certificates use the same
`openmausbot-buildkit-ca` Issuer, so their `ca.crt` files agree. The endpoints
are:

```text
tcp://openmausbot-builder-amd64.delorean.svc.cluster.local:1234
tcp://openmausbot-builder-arm64.delorean.svc.cluster.local:1234
```

A ComputerClass opts into automatic client provisioning with cert-manager:

```yaml
apiVersion: mausbot.io/v1alpha1
kind: ComputerClass
metadata:
  name: linux-desktop-s3
  namespace: delorean
spec:
  # Keep the existing image, resources, and persistence fields unchanged.
  buildx:
    endpoints:
      amd64: tcp://openmausbot-builder-amd64.delorean.svc.cluster.local:1234
      arm64: tcp://openmausbot-builder-arm64.delorean.svc.cluster.local:1234
    certificateIssuerRef:
      name: openmausbot-buildkit-ca
      kind: Issuer
```

The rendered controller Deployment, ServiceAccount, Role, and RoleBinding are
in `delorean`; `POD_NAMESPACE` comes from that Pod's namespace, so the example
ComputerClass and its Computers are reconciled in `delorean`, not the default
`mausbot-system` watch namespace. The controller image is independently pinned
by `CONTROLLER_IMAGE_DIGEST`.

For each running Computer, the controller creates a cert-manager Certificate
named `computer-<uid>-buildx`, with ECDSA P-256 private-key rotation and only
the `client auth` usage. cert-manager generates and signs the key and writes
the same-named Secret. Client Certificates renew after 60 days of their
90-day duration and rotate their ECDSA P-256 keys. The controller reads only
Certificate status and Secret metadata, never Secret data. Once issuance is
Ready, it mounts only `ca.crt`, `tls.crt`, and `tls.key` at
`/var/run/secrets/openmausbot/buildx`, outside `/home/cua/workspace`, and adds
the two non-secret endpoint environment variables. The Secret files are
root-owned mode 0440 and the Pod uses `fsGroup: 1000`, allowing the `cua` user
and group to read them without world access. A new Computer therefore needs no
human certificate step.

The Certificate's `secretTemplate` adds `mausbot.io/computer-uid` and, once the
Certificate has a UID, `mausbot.io/certificate-uid` annotations to the native
cert-manager certificate-name annotation. Reconciliation requires all three
annotations and the Certificate's name and Computer ownership; when
cert-manager optionally supplies a Certificate ownerReference, its name and
Certificate UID must also match. No installation-wide ownerReference flag is
needed. Stopping a Computer retains its credential for restart. Deleting it
deletes the Certificate and credential Secret only after those checks; an
unrelated same-named Secret is left untouched. Removing `spec.buildx` also
removes the managed credential and recreates the Pod without access. The
controller cannot create Secrets and uses no Secret data.

## Developer and CI invocation

The gateway image includes `/usr/local/bin/openmausbot-remote-buildx`. From a
Computer using the class above, clone and edit normally, then run:

```sh
openmausbot-remote-buildx multi --push \
  -t 620712484131.dkr.ecr.us-east-1.amazonaws.com/syst/openmausbot:TAG .
```

CI uses the same command in a Computer Pod; do not copy a developer's
certificate into CI. The `multi` mode registers both mTLS remote endpoints on
one Buildx builder and performs one two-platform build, producing a manifest
index rather than overwriting one architecture with the other. Single-arch
`amd64` and `arm64` modes remain available for non-publishing diagnostics.
The wrapper verifies that all three mounted files are readable, uses `cacert`,
`cert`, and `key` driver options, and runs `docker buildx build`. Its
`DOCKER_CONFIG` is a private temporary directory removed on exit. It does not
print key contents, write client state into the checkout, or persist
certificates in an image. Build arguments and logs must likewise not contain
credentials.

For a checkout of this repository outside the image, invoke
`packages/computer-gateway/image/remote-buildx.sh` with the same mounted Secret
and environment contract.

## Offline verification

```sh
node --test deploy/kubernetes/builders/pins.test.mjs
node --test deploy/kubernetes/builders/renewal.test.mjs
node deploy/kubernetes/builders/verify.mjs
corepack pnpm --dir packages/computer-controller test
corepack pnpm --dir packages/computer-controller check
```

The builder tests use local `kubectl kustomize`; they do not contact a
cluster. Controller tests use fake Kubernetes clients.

## Render and live qualification gates

Render locally only after the derived image digest is approved:

```sh
BUILDER_IMAGE_DIGEST="sha256:<64-lowercase-hex-characters>" \
CONTROLLER_IMAGE_DIGEST="sha256:<64-lowercase-hex-characters>" \
  node deploy/kubernetes/builders/render.mjs > /tmp/openmausbot-builders.yaml
```

Do not apply `deployments.yaml` directly: its stock image name is a
Kustomize placeholder. Before any live apply or build qualification, record:

1. IAM approval for the exact single-subject IRSA trust and ECR-only policy;
   confirm the ServiceAccount has no Kubernetes RBAC binding.
2. Platform/security approval for privileged BuildKit on `app-batch`, both
   architectures, and the 2 CPU/4 GiB requests and 4 CPU/8 GiB limits.
3. Supply-chain approval of the upstream helper checksum evidence, derived
   multi-architecture builder and controller images, full digests, and scans.
4. cert-manager installation and CRD availability, CA/server/client issuance
   and renewal, DNS SANs, CA agreement, Secret modes, sidecar-driven buildkitd
   restart with renewed files before expiry, and rejection of a missing or
   wrong client certificate. Confirm no plaintext endpoint works.
5. An isolated Computer fixture proving automatic Certificate and Secret
   creation, clone/edit/amd64/arm64 builds, temporary Buildx state cleanup,
   and credential deletion with the Computer. Inspect logs and the workspace
   for credential absence.
6. `kubectl apply --dry-run=server` and admission/policy approval of the exact
   rendered manifests, followed by owner approval for the live apply.

No local test is evidence of ECR push authorization, scheduling, mTLS
handshake, build success, or production rollout.
