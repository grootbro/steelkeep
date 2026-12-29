export const checkLabels={postgres:'PostgreSQL',mysql:'MySQL',mongodb:'MongoDB','restic-tar':'Server folders','disk-image':'Disk images'} as const
export type CheckEngine=keyof typeof checkLabels
export type CheckBlock='ARCHIVE_KEY_REQUIRED'|'SANDBOX_UNAVAILABLE'|'VERSION_MISMATCH'|'ARCHIVE_TOO_LARGE'|'SNAPSHOT_UNAVAILABLE'
export type CheckSettings={enabled:boolean;revision:number;frequency:'daily'|'weekly';weekday:number;hour:number}
export type CheckResult={sha256:string;size:number;tables:number;rows:number}|{error:string}
export type CheckJob={
 id:string;planId:string;artifactId:string|null;status:'queued'|'running'|'succeeded'|'failed'
 createdAt:string;startedAt:string|null;finishedAt:string|null;error:string|null
 sha256:string|null;size:string|null;tables:number|null;rows:number|null
}
export type CheckPlan=CheckSettings & {
 engine:CheckEngine;blocked:CheckBlock|null;planId:string;name:string;sourceName:string;nextDue:string|null
 artifactId:string|null;artifactAt:string|null;latest:CheckJob|null
}
export type CheckReport={online:boolean;heartbeatAt:string|null;plans:CheckPlan[];history:CheckJob[]}
