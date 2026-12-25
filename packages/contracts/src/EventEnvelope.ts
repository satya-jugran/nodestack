/**
 * CloudEvents 1.0 compliant envelope for asynchronous NodeStack domain events.
 */
export interface EventEnvelope<T = unknown> {
  readonly specversion: '1.0';
  readonly id: string;
  readonly source: string; // ResourceName (NRN)
  readonly type: string;   // e.g. 'nodestack.datastore.record.created'
  readonly tenantId: string;
  readonly region: string;
  readonly time: string;   // ISO-8601
  readonly traceId?: string;
  readonly actorId?: string;
  readonly subject?: string;
  readonly data: T;
}

export type EventEnvelopeHandler<T = unknown> = (event: EventEnvelope<T>) => Promise<void> | void;

export const DomainEventTypes = {
  // Datastore
  RECORD_CREATED: 'nodestack.datastore.record.created',
  RECORD_UPDATED: 'nodestack.datastore.record.updated',
  RECORD_DELETED: 'nodestack.datastore.record.deleted',
  COLLECTION_CREATED: 'nodestack.datastore.collection.created',
  COLLECTION_UPDATED: 'nodestack.datastore.collection.updated',
  COLLECTION_DELETED: 'nodestack.datastore.collection.deleted',
  COLLECTION_RENAMED: 'nodestack.datastore.collection.renamed',
  COLLECTION_RLS_CHANGED: 'nodestack.datastore.collection.rls_changed',
  SNAPSHOT_CREATED: 'nodestack.datastore.snapshot.created',
  SNAPSHOT_RESTORED: 'nodestack.datastore.snapshot.restored',
  SNAPSHOT_DELETED: 'nodestack.datastore.snapshot.deleted',
  BACKUP_CREATED: 'nodestack.datastore.backup.created',
  BACKUP_RESTORED: 'nodestack.datastore.backup.restored',
  BACKUP_DELETED: 'nodestack.datastore.backup.deleted',
  COMPLIANCE_ERASURE_RECORDED: 'nodestack.compliance.erasure.recorded',

  // IAM
  POLICY_CHANGED: 'nodestack.iam.policy.changed',
  USER_AUTHENTICATED: 'nodestack.iam.user.authenticated',
  USER_REVOKED: 'nodestack.iam.user.revoked',

  // Storage
  OBJECT_UPLOADED: 'nodestack.storage.object.uploaded',
  OBJECT_DELETED: 'nodestack.storage.object.deleted',

  // Compute & Workflows
  FUNCTION_INVOKED: 'nodestack.compute.function.invoked',
  FLOW_STARTED: 'nodestack.workflows.flow.started',
  FLOW_COMPLETED: 'nodestack.workflows.flow.completed',
  FLOW_FAILED: 'nodestack.workflows.flow.failed',

  // Lifecycle
  HOST_BEFORE_SERVE: 'nodestack.host.before_serve',
  HOST_AFTER_SERVE: 'nodestack.host.after_serve',
} as const;
