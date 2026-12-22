import * as k8s from '@kubernetes/client-node';
import {
  type Action,
  type K8sClient,
  type ObservedState,
  reconcile,
} from './reconciler.js';
import {
  type Computer,
  type ComputerClass,
  type PersistenceMode,
  API_VERSION,
  FINALIZER,
} from './types.js';

export interface ControllerOptions {
  namespace: string;
  resyncIntervalMs: number;
}

export class Controller {
  private kc: k8s.KubeConfig;
  private client: K8sClient;
  private namespace: string;
  private resyncIntervalMs: number;

  private computerInformer?: k8s.Informer<Computer> & k8s.ObjectCache<Computer>;
  private classInformer?: k8s.Informer<ComputerClass> & k8s.ObjectCache<ComputerClass>;

  private queue = new Map<string, (() => void)[]>();
  private processing = new Set<string>();
  private stopped = false;
  private resyncTimer?: ReturnType<typeof setInterval>;

  constructor(kc: k8s.KubeConfig, client: K8sClient, opts: ControllerOptions) {
    this.kc = kc;
    this.client = client;
    this.namespace = opts.namespace;
    this.resyncIntervalMs = opts.resyncIntervalMs;
  }

  async start(): Promise<void> {
    const computerPath = `/apis/${API_VERSION}/namespaces/${this.namespace}/computers`;
    const classPath = `/apis/${API_VERSION}/namespaces/${this.namespace}/computerclasses`;

    const customObjects = this.kc.makeApiClient(k8s.CustomObjectsApi);

    const computerListFn = (): Promise<k8s.KubernetesListObject<Computer>> =>
      customObjects.listNamespacedCustomObject({
        group: 'mausbot.io',
        version: 'v1alpha1',
        namespace: this.namespace,
        plural: 'computers',
      }) as Promise<k8s.KubernetesListObject<Computer>>;

    const classListFn = (): Promise<k8s.KubernetesListObject<ComputerClass>> =>
      customObjects.listNamespacedCustomObject({
        group: 'mausbot.io',
        version: 'v1alpha1',
        namespace: this.namespace,
        plural: 'computerclasses',
      }) as Promise<k8s.KubernetesListObject<ComputerClass>>;

    this.computerInformer = k8s.makeInformer<Computer>(
      this.kc,
      computerPath,
      computerListFn,
    );

    this.classInformer = k8s.makeInformer<ComputerClass>(
      this.kc,
      classPath,
      classListFn,
    );

    this.computerInformer.on('add', (obj: Computer) => this.enqueue(obj));
    this.computerInformer.on('update', (obj: Computer) => this.enqueue(obj));
    this.computerInformer.on('delete', (obj: Computer) => this.enqueue(obj));

    this.classInformer.on('add', () => this.resyncAll());
    this.classInformer.on('update', () => this.resyncAll());
    this.classInformer.on('delete', () => this.resyncAll());

    await Promise.all([
      this.computerInformer.start(),
      this.classInformer.start(),
    ]);

    // makeInformer starts listing before event handlers are attached. Replay the
    // initial list so pre-existing Computers are reconciled on controller start.
    const [computers] = await Promise.all([computerListFn(), classListFn()]);
    for (const computer of computers.items) this.enqueue(computer);

    this.resyncTimer = setInterval(() => {
      if (!this.stopped) this.resyncAll();
    }, this.resyncIntervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.resyncTimer) clearInterval(this.resyncTimer);
    if (this.computerInformer) await this.computerInformer.stop();
    if (this.classInformer) await this.classInformer.stop();
  }

  private enqueue(computer: Computer): void {
    const key = computerKey(computer);
    if (this.processing.has(key)) {
      if (!this.queue.has(key)) this.queue.set(key, []);
      this.queue.get(key)!.push(() => this.process(key));
    } else {
      this.process(key);
    }
  }

  private async process(key: string): Promise<void> {
    if (this.stopped || this.processing.has(key)) return;
    this.processing.add(key);

    try {
      await this.reconcileOne(key);
    } catch (err) {
      console.error(`[computer-controller] reconcile error for ${key}:`, err);
    } finally {
      this.processing.delete(key);
      const pending = this.queue.get(key);
      if (pending && pending.length > 0) {
        pending.shift();
        if (pending.length === 0) this.queue.delete(key);
        this.process(key);
      } else {
        this.queue.delete(key);
      }
    }
  }

  private async reconcileOne(key: string): Promise<void> {
    const [namespace, name] = key.split('/');
    const computer = this.computerInformer?.get(name, namespace) as Computer | undefined;
    if (!computer) return;

    const classRef = computer.spec?.classRef ?? '';
    const computerClass = this.classInformer?.get(classRef, namespace) as ComputerClass | undefined;

    const uid = computer.metadata?.uid ?? '';
    const childName = `computer-${uid}`;
    const claimName = computer.spec?.persistence?.claimName ?? '';

    const core = this.kc.makeApiClient(k8s.CoreV1Api);
    const customObjects = this.kc.makeApiClient(k8s.CustomObjectsApi);
    const credentialName = `${childName}-buildx`;

    const pod = await readPodOrAbsent(core, childName, namespace);
    const service = await readServiceOrAbsent(core, childName, namespace);
    const pvc = await readPvcOrAbsent(core, claimName, namespace, uid);
    const certificate = await readCertificateOrAbsent(customObjects, credentialName, namespace);
    const secret = await readSecretOrAbsent(core, credentialName, namespace);

    const state: ObservedState = {
      computer,
      computerClass: computerClass ?? null,
      pod: {
        exists: pod.exists,
        controllerOwnerUid: pod.controllerOwnerUid,
        phase: pod.phase,
        readyConditionStatus: pod.readyConditionStatus,
        deletionTimestamp: pod.deletionTimestamp,
        image: pod.image,
        resources: pod.resources,
        runtimeClassName: pod.runtimeClassName,
        gatewayTokenHash: pod.gatewayTokenHash,
        claimName: pod.claimName,
        serviceAccountName: pod.serviceAccountName,
        automountServiceAccountToken: pod.automountServiceAccountToken,
        s3EnvBucket: pod.s3EnvBucket,
        s3EnvPrefix: pod.s3EnvPrefix,
        s3EnvRegion: pod.s3EnvRegion,
        s3EnvSyncIntervalSeconds: pod.s3EnvSyncIntervalSeconds,
        s3EnvSnapshotRetention: pod.s3EnvSnapshotRetention,
        s3EnvMaxArchiveBytes: pod.s3EnvMaxArchiveBytes,
        s3EnvComputerUid: pod.s3EnvComputerUid,
        persistenceMode: pod.persistenceMode,
        buildxSecretName: pod.buildxSecretName,
        buildxEndpointAmd64: pod.buildxEndpointAmd64,
        buildxEndpointArm64: pod.buildxEndpointArm64,
      },
      service: {
        exists: service.exists,
        controllerOwnerUid: service.controllerOwnerUid,
        selector: service.selector,
        port: service.port,
      },
      pvc: {
        exists: pvc.exists,
        controllerOwnerUid: pvc.controllerOwnerUid,
        hasOurOwnerRef: pvc.hasOurOwnerRef,
      },
      certificate,
      secret,
    };

    const result = reconcile(state);

    for (const action of result.actions) {
      if (action.kind === 'patch-status') {
        if (isNoOpStatusPatch(action.status, computer.status)) {
          continue;
        }
      }
      if (action.kind === 'add-finalizer') {
        if (hasFinalizer(computer)) {
          continue;
        }
      }
      await this.executeAction(action, computer, namespace);
    }
  }

  private async executeAction(
    action: Action,
    computer: Computer,
    namespace: string,
  ): Promise<void> {
    const uid = computer.metadata?.uid ?? '';
    const name = computer.metadata?.name ?? '';
    const childName = `computer-${uid}`;

    switch (action.kind) {
      case 'create-pvc':
        await this.client.createPvc(action.pvc);
        break;
      case 'create-service':
        await this.client.createService(action.service);
        break;
      case 'create-pod':
        await this.client.createPod(action.pod);
        break;
      case 'create-certificate':
        await this.client.createCertificate(action.certificate);
        break;
      case 'patch-certificate-identity':
        await this.client.patchCertificateIdentity(`${childName}-buildx`, namespace, uid, action.certificateUid);
        break;
      case 'delete-certificate':
        await this.client.deleteCertificate(`${childName}-buildx`, namespace);
        break;
      case 'delete-secret':
        await this.client.deleteSecret(`${childName}-buildx`, namespace);
        break;
      case 'delete-pod':
        await this.client.deletePod(childName, namespace);
        break;
      case 'delete-service':
        await this.client.deleteService(childName, namespace);
        break;
      case 'delete-pvc':
        await this.client.deletePvc(
          computer.spec?.persistence?.claimName ?? '',
          namespace,
        );
        break;
      case 'patch-pvc-owner-ref':
        await this.client.patchPvcOwnerRef(
          computer.spec?.persistence?.claimName ?? '',
          namespace,
          action.ownerRef,
        );
        break;
      case 'remove-pvc-owner-ref':
        await this.client.removePvcOwnerRef(
          computer.spec?.persistence?.claimName ?? '',
          namespace,
          action.ownerRef,
        );
        break;
      case 'patch-status':
        await this.client.patchComputerStatus(name, namespace, action.status);
        break;
      case 'add-finalizer':
        await this.client.addFinalizer(name, namespace, FINALIZER);
        break;
      case 'remove-finalizer':
        await this.client.removeFinalizer(name, namespace, FINALIZER);
        break;
    }
  }

  private resyncAll(): void {
    const computers = this.computerInformer?.list(this.namespace) ?? [];
    for (const c of computers) {
      this.enqueue(c);
    }
  }
}

function computerKey(computer: Computer): string {
  return `${computer.metadata?.namespace ?? 'default'}/${computer.metadata?.name ?? ''}`;
}

function hasFinalizer(computer: Computer): boolean {
  return (computer.metadata?.finalizers ?? []).includes(FINALIZER);
}

function isNoOpStatusPatch(desired: { phase?: string; observedGeneration?: number; podName?: string; endpoint?: string; conditions?: Array<{ type: string; status: string; reason: string; message: string; observedGeneration?: number }> }, current?: { phase?: string; observedGeneration?: number; podName?: string; endpoint?: string; conditions?: Array<{ type: string; status: string; reason: string; message: string; observedGeneration?: number; lastTransitionTime?: string }> }): boolean {
  if (!current) return false;
  if (desired.phase !== current.phase) return false;
  if (desired.observedGeneration !== current.observedGeneration) return false;
  if (desired.podName !== current.podName) return false;
  if (desired.endpoint !== current.endpoint) return false;

  const dc = desired.conditions ?? [];
  const cc = current.conditions ?? [];
  if (dc.length !== cc.length) return false;
  for (let i = 0; i < dc.length; i++) {
    if (dc[i].type !== cc[i].type) return false;
    if (dc[i].status !== cc[i].status) return false;
    if (dc[i].reason !== cc[i].reason) return false;
    if (dc[i].message !== cc[i].message) return false;
    if (dc[i].observedGeneration !== cc[i].observedGeneration) return false;
  }
  return true;
}

export async function readPodOrAbsent(
  core: k8s.CoreV1Api,
  name: string,
  namespace: string,
): Promise<{
  exists: boolean;
  controllerOwnerUid?: string;
  phase?: string;
  readyConditionStatus?: string;
  deletionTimestamp?: string;
  image?: string;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  runtimeClassName?: string;
  gatewayTokenHash?: string;
  claimName?: string;
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
  s3EnvBucket?: string;
  s3EnvPrefix?: string;
  s3EnvRegion?: string;
  s3EnvSyncIntervalSeconds?: number;
  s3EnvSnapshotRetention?: number;
  s3EnvMaxArchiveBytes?: number;
  s3EnvComputerUid?: string;
  persistenceMode?: PersistenceMode;
  buildxSecretName?: string;
  buildxEndpointAmd64?: string;
  buildxEndpointArm64?: string;
}> {
  try {
    const resp = await core.readNamespacedPod({ name, namespace });
    const pod = resp;
    const meta = pod.metadata;
    const status = pod.status;

    const ownerRefs = meta?.ownerReferences ?? [];
    const controllerRef = ownerRefs.find((or: { controller?: boolean }) => or.controller === true);

    let image: string | undefined;
    let resources: { requests?: Record<string, string>; limits?: Record<string, string> } | undefined;
    let runtimeClassName: string | undefined;
    let gatewayTokenHash: string | undefined;
    let claimName: string | undefined;
    let serviceAccountName: string | undefined;
    let automountServiceAccountToken: boolean | undefined;
    let s3EnvBucket: string | undefined;
    let s3EnvPrefix: string | undefined;
    let s3EnvRegion: string | undefined;
    let s3EnvSyncIntervalSeconds: number | undefined;
    let s3EnvSnapshotRetention: number | undefined;
    let s3EnvMaxArchiveBytes: number | undefined;
    let s3EnvComputerUid: string | undefined;
    let buildxEndpointAmd64: string | undefined;
    let buildxEndpointArm64: string | undefined;

    if (pod.spec?.containers && pod.spec.containers.length > 0) {
      const c = pod.spec.containers[0];
      image = c.image;
      resources = c.resources as { requests?: Record<string, string>; limits?: Record<string, string> } | undefined;
      const env = c.env ?? [];
      const tokenEnv = env.find((e: { name: string }) => e.name === 'OMB_COMPUTER_GATEWAY_TOKEN_SHA256');
      gatewayTokenHash = tokenEnv?.value;

      const bucketEnv = env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_BUCKET');
      s3EnvBucket = bucketEnv?.value;
      const prefixEnv = env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_PREFIX');
      s3EnvPrefix = prefixEnv?.value;
      const regionEnv = env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_REGION');
      s3EnvRegion = regionEnv?.value;
      const syncEnv = env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_SYNC_INTERVAL_SECONDS');
      s3EnvSyncIntervalSeconds = syncEnv?.value ? Number(syncEnv.value) : undefined;
      const retentionEnv = env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_SNAPSHOT_RETENTION');
      s3EnvSnapshotRetention = retentionEnv?.value ? Number(retentionEnv.value) : undefined;
      const archiveEnv = env.find((e: { name: string }) => e.name === 'OMB_WORKSPACE_S3_MAX_ARCHIVE_BYTES');
      s3EnvMaxArchiveBytes = archiveEnv?.value ? Number(archiveEnv.value) : undefined;
      const uidEnv = env.find((e: { name: string; value?: string; valueFrom?: { fieldRef?: { fieldPath?: string } } }) => e.name === 'OMB_WORKSPACE_S3_COMPUTER_UID');
      s3EnvComputerUid = uidEnv?.value ?? (uidEnv?.valueFrom?.fieldRef?.fieldPath === 'metadata.uid' ? meta?.uid : undefined);
      buildxEndpointAmd64 = env.find((e: { name: string }) => e.name === 'OMB_BUILDX_AMD64_ENDPOINT')?.value;
      buildxEndpointArm64 = env.find((e: { name: string }) => e.name === 'OMB_BUILDX_ARM64_ENDPOINT')?.value;
    }
    runtimeClassName = pod.spec?.runtimeClassName;
    serviceAccountName = pod.spec?.serviceAccountName;
    automountServiceAccountToken = pod.spec?.automountServiceAccountToken;

    const volumes = pod.spec?.volumes ?? [];
    const wsVol = volumes.find((v: { name: string }) => v.name === 'workspace');
    if (wsVol?.persistentVolumeClaim?.claimName) {
      claimName = wsVol.persistentVolumeClaim.claimName;
    }

    const buildxVolume = volumes.find((v: { name: string }) => v.name === 'buildx-client');
    const buildxSecretName = buildxVolume?.secret?.secretName;

    let persistenceMode: PersistenceMode | undefined;
    if (wsVol?.emptyDir) {
      persistenceMode = 'S3';
    } else if (wsVol?.persistentVolumeClaim) {
      persistenceMode = 'PVC';
    }

    const readyCond = status?.conditions?.find(
      (c: { type: string }) => c.type === 'Ready',
    );

    return {
      exists: true,
      controllerOwnerUid: controllerRef?.uid,
      phase: status?.phase,
      readyConditionStatus: readyCond?.status,
      deletionTimestamp: meta?.deletionTimestamp?.toISOString(),
      image,
      resources,
      runtimeClassName,
      gatewayTokenHash,
      claimName,
      serviceAccountName,
      automountServiceAccountToken,
      s3EnvBucket,
      s3EnvPrefix,
      s3EnvRegion,
      s3EnvSyncIntervalSeconds,
      s3EnvSnapshotRetention,
      s3EnvMaxArchiveBytes,
      s3EnvComputerUid,
      persistenceMode,
      buildxSecretName,
      buildxEndpointAmd64,
      buildxEndpointArm64,
    };
  } catch (err: unknown) {
    if (is404Error(err)) {
      return { exists: false };
    }
    throw err;
  }
}

export async function readCertificateOrAbsent(
  customObjects: k8s.CustomObjectsApi,
  name: string,
  namespace: string,
): Promise<{
  exists: boolean;
  uid?: string;
  controllerOwnerUid?: string;
  ready?: boolean;
  secretName?: string;
  commonName?: string;
  issuerName?: string;
  issuerKind?: string;
  issuerGroup?: string;
  secretIdentityUid?: string;
}> {
  try {
    const certificate = await customObjects.getNamespacedCustomObject({
      group: 'cert-manager.io',
      version: 'v1',
      namespace,
      plural: 'certificates',
      name,
    }) as {
      metadata?: { uid?: string; ownerReferences?: Array<{ controller?: boolean; uid?: string }> };
      spec?: {
        secretName?: string;
        commonName?: string;
        issuerRef?: { name?: string; kind?: string; group?: string };
        secretTemplate?: { annotations?: Record<string, string> };
      };
      status?: { conditions?: Array<{ type?: string; status?: string }> };
    };
    const controllerRef = certificate.metadata?.ownerReferences?.find((ref) => ref.controller === true);
    const ready = certificate.status?.conditions?.find((condition) => condition.type === 'Ready')?.status === 'True';
    return {
      exists: true,
      uid: certificate.metadata?.uid,
      controllerOwnerUid: controllerRef?.uid,
      ready,
      secretName: certificate.spec?.secretName,
      commonName: certificate.spec?.commonName,
      issuerName: certificate.spec?.issuerRef?.name,
      issuerKind: certificate.spec?.issuerRef?.kind,
      issuerGroup: certificate.spec?.issuerRef?.group,
      secretIdentityUid: certificate.spec?.secretTemplate?.annotations?.['mausbot.io/certificate-uid'],
    };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

export async function readSecretOrAbsent(
  core: k8s.CoreV1Api,
  name: string,
  namespace: string,
): Promise<{
  exists: boolean;
  certificateName?: string;
  certificateOwnerName?: string;
  certificateOwnerUid?: string;
  certificateUid?: string;
  computerUid?: string;
}> {
  try {
    const secret = await core.readNamespacedSecret({ name, namespace });
    const certificateOwner = secret.metadata?.ownerReferences?.find((ref) =>
      ref.apiVersion === 'cert-manager.io/v1' && ref.kind === 'Certificate' && ref.controller === true,
    );
    return {
      exists: true,
      certificateName: secret.metadata?.annotations?.['cert-manager.io/certificate-name'],
      certificateOwnerName: certificateOwner?.name,
      certificateOwnerUid: certificateOwner?.uid,
      certificateUid: secret.metadata?.annotations?.['mausbot.io/certificate-uid'],
      computerUid: secret.metadata?.annotations?.['mausbot.io/computer-uid'],
    };
  } catch (err: unknown) {
    if (is404Error(err)) return { exists: false };
    throw err;
  }
}

async function readServiceOrAbsent(
  core: k8s.CoreV1Api,
  name: string,
  namespace: string,
): Promise<{
  exists: boolean;
  controllerOwnerUid?: string;
  selector?: Record<string, string>;
  port?: number;
}> {
  try {
    const resp = await core.readNamespacedService({ name, namespace });
    const svc = resp;
    const meta = svc.metadata;
    const ownerRefs = meta?.ownerReferences ?? [];
    const controllerRef = ownerRefs.find((or: { controller?: boolean }) => or.controller === true);

    let port: number | undefined;
    if (svc.spec?.ports && svc.spec.ports.length > 0) {
      port = svc.spec.ports[0].port;
    }

    return {
      exists: true,
      controllerOwnerUid: controllerRef?.uid,
      selector: svc.spec?.selector as Record<string, string> | undefined,
      port,
    };
  } catch (err: unknown) {
    if (is404Error(err)) {
      return { exists: false };
    }
    throw err;
  }
}

async function readPvcOrAbsent(
  core: k8s.CoreV1Api,
  name: string,
  namespace: string,
  computerUid: string,
): Promise<{
  exists: boolean;
  controllerOwnerUid?: string;
  hasOurOwnerRef?: boolean;
}> {
  try {
    const resp = await core.readNamespacedPersistentVolumeClaim({ name, namespace });
    const pvc = resp;
    const meta = pvc.metadata;
    const ownerRefs = meta?.ownerReferences ?? [];

    const controllerRef = ownerRefs.find((or: { controller?: boolean }) => or.controller === true);
    const hasOurRef = ownerRefs.some(
      (or: { uid?: string; kind?: string; apiVersion?: string }) =>
        or.uid === computerUid &&
        or.kind === 'Computer' &&
        or.apiVersion === 'mausbot.io/v1alpha1',
    );

    return {
      exists: true,
      controllerOwnerUid: controllerRef?.uid,
      hasOurOwnerRef: hasOurRef,
    };
  } catch (err: unknown) {
    if (is404Error(err)) {
      return { exists: false };
    }
    throw err;
  }
}

function is404Error(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const e = err as { code?: number; statusCode?: number; response?: { statusCode?: number }; body?: { code?: number } };
    if (e.code === 404) return true;
    if (e.statusCode === 404) return true;
    if (e.response?.statusCode === 404) return true;
    if (e.body?.code === 404) return true;
  }
  return false;
}