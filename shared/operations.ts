export const operationKinds=['all','database','server'] as const
export const operationStates=['all','running','queued','cancelling','failed','interrupted','skipped','cancelled','succeeded'] as const
export type OperationRow={
 id:string; server:boolean; type:'backup'|'restore'|'folder'|'image'; name:string; destination:string
 status:string; phase:string; created:string; started:string|null; finished:string|null; error:string|null
 uploaded:string|null; size:string|null
}
export type OperationPage={rows:OperationRow[];total:number;offset:number;limit:number}
