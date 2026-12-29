export const dashboardRecoveryPageSize=8

export type DashboardRecoveryPage={
 offset:number
 total:number
 rows:{
  sourceId:string
  sourceName:string
  sourceKind:string
  backup:{artifactId:string;jobId:string;createdAt:string;availability:string;checkedAt:string|null}|null
  verifiedRestore:{kind:'check'|'restore';planId?:string;artifactId:string;jobId:string;finishedAt:string;snapshotCreatedAt:string}|null
 }[]
}
