import type {SourceKind} from '../shared/connections'
import type {Plan} from './state'

export type PlanOrder='newest'|'oldest'|'name_asc'|'name_desc'|'next_due'
export type PlanEvidence={
  latest_snapshot:{created_at:string;availability:string}|null
  latest_occurrence:{due_at:string;outcome:string;run_id:string|null;status:string|null}|null
}
export type BrowsedPlan=Plan&PlanEvidence&{source_name:string;storage_name:string;source_kind:SourceKind}
export type PlanPage={items:BrowsedPlan[];nextCursor:string|null;total:number;limit:number;order:PlanOrder;summary:{scope:'all-recorded-plans';total:number;enabled:number;paused:number;scheduled:number;manual:number}}
