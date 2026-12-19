# Dedicated OpenMausBot builders

This Kustomize package is the declarative owner of the two OpenMausBot BuildKit
Deployments and their dedicated ServiceAccount. It does not own or modify the
shared `kube-builder0` or `kube-builder-arm640` workloads.

**This package is intentionally not build- or apply-ready.** The ECR helper
checksums and the derived builder image digest are independent release gates.
Do not build, publish, or apply these resources while either gate is blocked.

## Identity boundary

- Namespace and ServiceAccount: `jacopo-binosi` /
  `mxm-tf-syst-openmausbot-builder-dev`.
- IRSA role: `arn:aws:iam::620712484131:role/mxm-tf-syst-openmausbot-builder-dev`.
- Exact OIDC subject:
  `system:serviceaccount:jacopo-binosi:mxm-tf-syst-openmausbot-builder-dev`.
- No Role, RoleBinding, ClusterRole, or ClusterRoleBinding is created. BuildKit
  needs AWS ECR access through IRSA, not Kubernetes API permissions.
- The IAM policy, role trust, and centrally managed ServiceAccount annotation
  are owned and reviewed in the IAM repositories. This package only records
  the expected workload identity.

The builder identity is separate from runtime, backup, legacy, and per-Computer
identities. No static AWS keys, ECR passwords, or client-side `docker login`
credentials belong in this package or its build evidence.

## Image supply-chain gate

`image/Containerfile` pins the approved multi-architecture BuildKit digest and
`amazon-ecr-credential-helper` 0.12.0. The amd64 and arm64 checksum arguments
are deliberate placeholders. Before any image build, a supply-chain reviewer
must obtain both SHA256 values from the signed/checksummed upstream v0.12.0
release, verify their provenance, replace the placeholders, and retain the
release/checksum evidence. Do not derive a checksum solely from an unverified
binary download.

Run the offline gate after filling those values:

```sh
node deploy/kubernetes/builders/validate-pins.mjs
```

A successful gate means only that the pins are complete and unchanged, not
that upstream provenance has been reviewed. Publish the reviewed image as
`buildkit-v0.35.2-ecr-helper-0.12.0-<full-build-commit>` in
`syst/openmausbot`, scan it, record its full digest, and deploy only by digest.
The existing authenticated builder path is the one transitional bootstrap
exception; it is not permission to use `mxm-engineers-admin` for later builds.

## Local render

The renderer uses local `kubectl kustomize` only; it does not contact a
cluster. It runs the supply-chain gate first and refuses to emit manifests
while either helper checksum is a placeholder. A complete lowercase SHA256
deployment digest is also mandatory:

```sh
BUILDER_IMAGE_DIGEST="sha256:<64-lowercase-hex-characters>" \
  node deploy/kubernetes/builders/render.mjs > /tmp/openmausbot-builders.yaml
```

Do not apply the output until every owner gate below is recorded. The source
Deployment image is deliberately replaced by Kustomize; applying
`deployments.yaml` directly would bypass the derived-image requirement and is
forbidden.

## Exact owner-review gate

Rollout requires all of the following as separate, recorded approvals:

1. **Identity and Access / `@Musixmatchdev/system-team-admin`:** review the IAM
   policy and exact single-subject IRSA trust, then the central ServiceAccount
   ARN binding. Reject wildcards, additional subjects/namespaces, shared-role
   inheritance, and any Kubernetes RBAC binding for this ServiceAccount.
2. **Infrastructure Resources / ECR owners, including
   `@Musixmatchdev/devops` and `@Musixmatchdev/system-team-admin`:** review the
   opt-in module change, repository import/exclusion decision, and a
   non-replacing plan before immutability and scanning are enabled.
3. **Platform/security owner:** approve privileged BuildKit on `app-batch`, the
   2 CPU/4 GiB requests and 4 CPU/8 GiB limits, both architectures, and every
   principal allowed to create or mutate Pods in `jacopo-binosi`. Require a
   dedicated namespace/admission control if that writer set is not acceptable.
   `network.host` remains forbidden without a separate security exception.
4. **Supply-chain reviewer:** approve the upstream helper checksum evidence,
   the pinned Containerfile, the resulting image digest, both architectures,
   and an owner-acceptable vulnerability scan.
5. **OpenMausBot owner:** approve this Kustomize package as the builder owner,
   the rendered digest-only manifests, and the isolated-fixture validation
   evidence before any rollout. Existing shared builders remain unchanged for
   rollback.

These local files do not satisfy IAM, ECR, platform, supply-chain, scan,
CloudTrail, immutable-tag, or isolated-fixture runtime gates.

## Offline verification

```sh
node --test deploy/kubernetes/builders/pins.test.mjs
node deploy/kubernetes/builders/verify.mjs
```

The tests parse/render only local files. They verify the identity boundary,
lack of RBAC and static credentials, resource and scheduling declarations,
digest-only rendering, and expected rejection of incomplete supply-chain pins.
They never start a build, release, deployment, or infrastructure workflow.
