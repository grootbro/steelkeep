import pg from 'pg'
import { Kysely, PostgresDialect, type Generated, type ColumnType } from 'kysely'
import { config } from './config'
import type {Scope} from './auth'
import type {RetentionPolicy} from './retention-policy'
import type {NotificationKind,NotificationConfig,NotificationEvents} from './notifications-config'

type DateTime = ColumnType<Date, Date | string | undefined, Date | string>
export const metadataSchemaVersion = 20
interface WorkerProbe {
  id:string;connection_id:string;revision:number;status:'queued'|'running'|'failed'|'available'
  requested_at:DateTime;expires_at:DateTime;started_at:DateTime|null;finished_at:DateTime|null
  worker_epoch:string|null;error_code:string|null
}
interface Connection {
  id: string; name: string; kind: 'postgres' | 'mysql' | 'mariadb' | 'mongodb' | 'sqlite' | 'redis' | 'clickhouse' | 'mssql' | 's3' | 'google_drive' | 'google_drive_storage'; config: Record<string, unknown>;
  secret: string; checked_at: DateTime | null; check_status: string; created_at: Generated<Date>; updated_at: Generated<Date>; revision:Generated<number>
}
interface Plan {
  id:string; name:string; source_id:string; storage_id:string; cron:string|null;
  timezone:string; enabled:boolean; next_due:DateTime|null; created_at:Generated<Date>;
  retention_policy:Generated<RetentionPolicy>;retention_enabled:Generated<boolean>;retention_revision:Generated<number>;
  retention_checked_at:DateTime|null;retention_error_code:Generated<string|null>;retention_error_message:Generated<string|null>
}
interface Run {
  id:string; plan_id:string|null; type:'backup'|'restore'; status:string; phase:string;
  idempotency_key:string; source_id:string; storage_id:string; target_id:string|null;
  artifact_id:string|null; created_at:Generated<Date>; started_at:DateTime|null;
  finished_at:DateTime|null; heartbeat_at:DateTime|null; error_code:string|null;
  error_message:string|null; validation:Record<string,unknown>|null; cancel_requested:boolean;
  attempt:number; execution_token:string|null; review_fingerprint?:string|null
}
interface Artifact {
  id:string; run_id:string; source_id:string; storage_id:string; object_key:string;
  size:string; sha256:string; engine:string; server_version:string; tool_version:string;
  created_at:Generated<Date>; availability:string; checked_at:DateTime|null; manifest?:Record<string,unknown>|null;
  retention_locked:Generated<boolean>;deletion_state:Generated<'active'|'queued'|'deleting'|'held'|'deleted'>;deleted_at:DateTime|null
  comment:Generated<string|null>;comment_revision:Generated<number>;commented_at:Generated<Date|null>
}
interface Event { id:Generated<string>; run_id:string; phase:string; message:string; created_at:Generated<Date> }
interface Outbox { run_id:string; dispatched_at:DateTime|null }
interface RestoreIntent {
  id:string;actor:string;artifact_id:string;target_id:string;review:Record<string,unknown>;fingerprint:string;
  expires_at:DateTime;created_at:Generated<Date>;consumed_run_id:string|null;idempotency_key:string|null
}
interface Occurrence {plan_id:string;due_at:DateTime;outcome:string;run_id:string|null;created_at:Generated<Date>}
interface TargetBlock {target_id:string;resource_key:string;run_id:string;reason:string;created_at:Generated<Date>}
interface SourceBlock {resource_key:string;server_identity:string;run_id:string;execution_token:string;owner_token:string;state:'acquiring'|'uncertain';reason_code:string|null;created_at:Generated<Date>;updated_at:Generated<Date>}
interface Agent {id:string;name:string;description:string;revoked_at:DateTime|null;created_at:Generated<Date>}
interface AgentToken {id:string;agent_id:string;name:string;token_hash:string;scopes:Scope[];expires_at:DateTime;revoked_at:DateTime|null;last_used_at:DateTime|null;issuer_actor:string;parent_token_id:string|null;created_at:Generated<Date>}
interface AuditEvent {id:Generated<string>;actor:string;action:string;subject_id:string|null;created_at:Generated<Date>}
interface OwnerAccount {singleton:boolean;id:string;name:string;email:string;password_hash:string;auth_version:number;created_at:Generated<Date>;updated_at:Generated<Date>}
interface BrowserSession {id:string;token_hash:string;owner_id:string|null;auth_version:number|null;issuer_kind:'owner'|'installation'|'legacy'|'agent';issuer_hash:string|null;agent_token_id:string|null;actor:string;scopes:Scope[];expires_at:DateTime;revoked_at:DateTime|null;created_at:Generated<Date>}
export interface RetentionJob {id:string;plan_id:string|null;kind:Generated<'policy'|'manual'>;manual_review_id:Generated<string|null>;manual_fingerprint:Generated<string|null>;artifact_id:string;policy_revision:number;storage_revision:number;status:'queued'|'deleting'|'retry_wait'|'held'|'cancelled'|'succeeded';attempt:Generated<number>;max_attempts:Generated<number>;next_attempt_at:DateTime|null;execution_token:string|null;worker_epoch:string|null;object_etag:string|null;object_version_id:string|null;error_code:string|null;error_message:string|null;actor:string;created_at:Generated<Date>;finished_at:DateTime|null}
export interface NotificationChannel {id:string;name:string;kind:NotificationKind;enabled:boolean;revision:Generated<number>;events:NotificationEvents;config:NotificationConfig;secret:string;deleted_at:DateTime|null;created_at:Generated<Date>;updated_at:Generated<Date>}
export interface NotificationDelivery {id:string;file_job_id:Generated<string|null>;channel_id:string;channel_revision:number;channel_name:string;kind:NotificationKind;run_id:string|null;event:'success'|'failure'|'test';payload:Record<string,unknown>;status:'queued'|'sending'|'retry_wait'|'succeeded'|'failed'|'uncertain'|'cancelled';attempt:Generated<number>;max_attempts:Generated<number>;execution_token:string|null;worker_epoch:string|null;next_attempt_at:DateTime|null;error_code:string|null;error_message:string|null;created_at:Generated<Date>;finished_at:DateTime|null}

export interface Schema {
  worker_probes:WorkerProbe
  owner_account:OwnerAccount;browser_sessions:BrowserSession;
  worker_state:{singleton:boolean;epoch:string;started_at:Generated<Date>;heartbeat_at:Generated<Date|null>};
  google_drive_folder_requests:{actor:string;idempotency_key:string;fingerprint:string;connection_id:string;folder_id:string;completed_at:DateTime|null};
  connections:Connection;plans:Plan;runs:Run;artifacts:Artifact;events:Event;outbox:Outbox;
  restore_intents:RestoreIntent;schedule_occurrences:Occurrence;target_blocks:TargetBlock;source_blocks:SourceBlock;agents:Agent;agent_tokens:AgentToken;audit_events:AuditEvent;
  retention_jobs:RetentionJob;retention_requests:{key:string;actor:string;plan_id:string;job_id:string|null;kind:'run'|'retry';revision:number;response:Record<string,unknown>;created_at:Generated<Date>}
  artifact_deletion_reviews:{id:string;actor:string;artifact_ids:string[];fingerprint:string;preview:Record<string,unknown>;expires_at:DateTime;idempotency_key:string|null;response:Record<string,unknown>|null;created_at:Generated<Date>}
  notification_attempts:{delivery_id:string;attempt:number;status:string;started_at:Generated<Date>;finished_at:DateTime|null;error_code:string|null;error_message:string|null}
  notification_channels:NotificationChannel;notification_deliveries:NotificationDelivery;notification_requests:{key:string;actor:string;kind:'test'|'retry';resource_id:string;revision:number|null;confirm_duplicate:boolean;response:Record<string,unknown>;created_at:Generated<Date>}
}
export function connectDb(options:{statementTimeoutMs?:number;queryTimeoutMs?:number}={}) {
  const pool = new pg.Pool({ connectionString:config.databaseUrl(),max:8,connectionTimeoutMillis:5000,statement_timeout:options.statementTimeoutMs??30000,query_timeout:options.queryTimeoutMs??35000 })
  pool.on('error',()=>{console.error('Steelkeep metadata connection was lost; requests will reconnect.')})
  return { pool, db:new Kysely<Schema>({ dialect:new PostgresDialect({pool}) }) }
}
