export type CheckSettings={enabled:boolean;revision:number;frequency:'daily'|'weekly';weekday:number;hour:number}
export type CheckResult={sha256:string;size:number;tables:number;rows:number}|{error:string}
export type CheckJob={
 id:string;planId:string;artifactId:string|null;status:'queued'|'running'|'succeeded'|'failed'
 createdAt:string;startedAt:string|null;finishedAt:string|null;error:string|null
 sha256:string|null;size:string|null;tables:number|null;rows:number|null
}
export type CheckPlan=CheckSettings & {
 planId:string;name:string;sourceName:string;nextDue:string|null
 artifactId:string|null;artifactAt:string|null;latest:CheckJob|null
}
export type CheckReport={online:boolean;heartbeatAt:string|null;plans:CheckPlan[];history:CheckJob[]}
