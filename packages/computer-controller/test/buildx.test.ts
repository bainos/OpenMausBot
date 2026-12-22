import { describe, expect, it } from 'vitest';
import {
  reconcileLegacy as reconcile,
  type LegacyAction as Action,
  type LegacyObservedState as ObservedState,
} from '../src/legacy-reconciler.js';
import { makeClass, makeComputer, makeObservedState } from './legacy-helpers.js';

const UID = 'comp-uid-1';
const CREDENTIAL_NAME = `computer-${UID}-buildx`;
const endpoints = {
  amd64: 'tcp://openmausbot-builder-amd64.delorean.svc.cluster.local:1234',
  arm64: 'tcp://openmausbot-builder-arm64.delorean.svc.cluster.local:1234',
};

function buildxClass() {
  return makeClass({
    spec: {
      ...makeClass().spec!,
      buildx: {
        endpoints: { ...endpoints },
        certificateIssuerRef: { name: 'openmausbot-buildkit-ca', kind: 'Issuer' },
      },
    },
  });
}

function readyCredential(): Pick<ObservedState, 'certificate' | 'secret'> {
  return {
    certificate: {
      exists: true,
      uid: 'certificate-uid-1',
      controllerOwnerUid: UID,
      ready: true,
      secretName: CREDENTIAL_NAME,
      commonName: `computer-${UID}.buildx.mausbot.io`,
      issuerName: 'openmausbot-buildkit-ca',
      issuerKind: 'Issuer',
      issuerGroup: 'cert-manager.io',
      secretIdentityUid: 'certificate-uid-1',
    },
    secret: {
      exists: true,
      certificateName: CREDENTIAL_NAME,
      certificateUid: 'certificate-uid-1',
      computerUid: UID,
    },
  };
}

function action(result: { actions: Action[] }, kind: Action['kind']): Action | undefined {
  return result.actions.find((candidate) => candidate.kind === kind);
}

describe('per-Computer Buildx credentials', () => {
  it('requests a cert-manager client certificate before creating a pod', () => {
    const result = reconcile(makeObservedState({ computerClass: buildxClass() }));
    const create = action(result, 'create-certificate');
    expect(create).toMatchObject({
      kind: 'create-certificate',
      certificate: {
        name: CREDENTIAL_NAME,
        secretName: CREDENTIAL_NAME,
        issuerRef: { name: 'openmausbot-buildkit-ca', kind: 'Issuer', group: 'cert-manager.io' },
        ownerRef: { uid: UID, controller: true },
      },
    });
    expect(action(result, 'create-pod')).toBeUndefined();
    expect(JSON.stringify(result.actions)).not.toContain('tls.key');
  });

  it('waits for issuance and the cert-manager Secret without reading secret data', () => {
    const pending = readyCredential();
    pending.certificate.ready = false;
    const result = reconcile(makeObservedState({ computerClass: buildxClass(), ...pending }));
    expect(action(result, 'create-pod')).toBeUndefined();
    expect(action(result, 'patch-status')).toMatchObject({ status: { phase: 'Pending' } });
  });

  it('binds the Secret to the Certificate UID before using it', () => {
    const credential = readyCredential();
    credential.certificate.secretIdentityUid = undefined;
    const result = reconcile(makeObservedState({ computerClass: buildxClass(), ...credential }));
    expect(action(result, 'patch-certificate-identity')).toMatchObject({ certificateUid: 'certificate-uid-1' });
    expect(action(result, 'create-pod')).toBeUndefined();
  });

  it('uses the default cert-manager Secret without a Certificate ownerReference', () => {
    const credential = readyCredential();
    expect(credential.secret.certificateOwnerName).toBeUndefined();
    expect(credential.secret.certificateOwnerUid).toBeUndefined();
    const result = reconcile(makeObservedState({ computerClass: buildxClass(), ...credential }));
    expect(action(result, 'create-pod')).toBeDefined();
    expect(action(result, 'patch-status')).toMatchObject({ status: { phase: 'Pending' } });
  });

  it('accepts an optional matching Certificate ownerReference', () => {
    const credential = readyCredential();
    credential.secret.certificateOwnerName = CREDENTIAL_NAME;
    credential.secret.certificateOwnerUid = 'certificate-uid-1';
    const result = reconcile(makeObservedState({ computerClass: buildxClass(), ...credential }));
    expect(action(result, 'create-pod')).toBeDefined();
  });

  it('mounts only the issued credential and non-secret endpoints once ready', () => {
    const result = reconcile(makeObservedState({ computerClass: buildxClass(), ...readyCredential() }));
    const create = action(result, 'create-pod');
    expect(create).toMatchObject({
      kind: 'create-pod',
      pod: {
        buildx: { secretName: CREDENTIAL_NAME, endpoints },
      },
    });
    expect(JSON.stringify(result.actions)).not.toMatch(/BEGIN (RSA |EC )?PRIVATE KEY/);
  });

  it('rejects an unrelated Secret instead of mounting it', () => {
    const credential = readyCredential();
    credential.secret.certificateName = 'another-certificate';
    const result = reconcile(makeObservedState({ computerClass: buildxClass(), ...credential }));
    expect(action(result, 'create-pod')).toBeUndefined();
    expect(action(result, 'patch-status')).toMatchObject({
      status: { phase: 'Failed', conditions: [{ reason: 'OwnerConflict' }] },
    });
  });

  it('rejects non-TCP endpoints and credential-bearing URLs', () => {
    for (const endpoint of ['http://builder.delorean:1234', 'tcp://user:password@builder.delorean:1234']) {
      const cls = buildxClass();
      cls.spec!.buildx!.endpoints.amd64 = endpoint;
      const result = reconcile(makeObservedState({ computerClass: cls }));
      expect(action(result, 'create-certificate')).toBeUndefined();
      expect(action(result, 'patch-status')).toMatchObject({
        status: { phase: 'Failed', conditions: [{ reason: 'InvalidBuildxConfig' }] },
      });
    }
  });

  it('recreates a pod when an endpoint changes', () => {
    const result = reconcile(makeObservedState({
      computerClass: buildxClass(),
      ...readyCredential(),
      pvc: { exists: true, controllerOwnerUid: UID },
      service: { exists: true, controllerOwnerUid: UID },
      pod: {
        exists: true,
        controllerOwnerUid: UID,
        image: 'ghcr.io/openmausbot/desktop:latest',
        resources: makeClass().spec!.resources,
        gatewayTokenHash: makeComputer().spec!.gatewayTokenHash,
        claimName: 'data-pvc',
        buildxSecretName: CREDENTIAL_NAME,
        buildxEndpointAmd64: 'tcp://old-builder.delorean:1234',
        buildxEndpointArm64: endpoints.arm64,
      },
    }));
    expect(action(result, 'delete-pod')).toBeDefined();
  });

  it('deletes only a cert-manager-owned stale Secret when the Certificate is absent', () => {
    const credential = readyCredential();
    credential.certificate = { exists: false };
    const managed = reconcile(makeObservedState({ computerClass: buildxClass(), ...credential }));
    expect(action(managed, 'delete-secret')).toBeDefined();
    credential.secret.certificateOwnerName = 'another-certificate';
    const unrelated = reconcile(makeObservedState({ computerClass: buildxClass(), ...credential }));
    expect(action(unrelated, 'delete-secret')).toBeUndefined();
  });

  it('refuses to delete a same-named Secret without cert-manager ownership and annotation', () => {
    for (const mutate of [
      (credential: ReturnType<typeof readyCredential>) => { credential.secret.certificateName = 'another-certificate'; },
      (credential: ReturnType<typeof readyCredential>) => { credential.secret.computerUid = 'another-computer-uid'; },
      (credential: ReturnType<typeof readyCredential>) => { credential.secret.certificateUid = 'another-certificate-uid'; },
      (credential: ReturnType<typeof readyCredential>) => {
        credential.secret.certificateOwnerName = CREDENTIAL_NAME;
        credential.secret.certificateOwnerUid = 'another-certificate-uid';
      },
    ]) {
      const credential = readyCredential();
      mutate(credential);
      const computer = makeComputer({ metadata: { ...makeComputer().metadata, deletionTimestamp: new Date(), finalizers: ['mausbot.io/computer-cleanup'] } });
      const result = reconcile(makeObservedState({ computer, computerClass: buildxClass(), ...credential }));
      expect(action(result, 'delete-secret')).toBeUndefined();
    }
  });

  it('deletes the Certificate and its Secret during Computer cleanup', () => {
    const computer = makeComputer({ metadata: { ...makeComputer().metadata, deletionTimestamp: new Date(), finalizers: ['mausbot.io/computer-cleanup'] } });
    const result = reconcile(makeObservedState({ computer, computerClass: buildxClass(), ...readyCredential() }));
    expect(action(result, 'delete-certificate')).toBeDefined();
    expect(action(result, 'delete-secret')).toBeDefined();
    expect(action(result, 'remove-finalizer')).toBeUndefined();
  });
});
