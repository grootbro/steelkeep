import {t} from 'elysia'
import {planResponse} from './contracts'
const optionalEnum=<const T extends readonly [string,...string[]]>(values:T)=>{const schema=t.UnionEnum(values);delete schema.default;return t.Optional(schema)}
const id=t.Optional(t.String({format:'uuid'})),count=t.Integer({minimum:0})
export const planHistoryQuery=t.Object({limit:t.Optional(t.Numeric({minimum:1,maximum:100})),cursor:t.Optional(t.String({minLength:1,maxLength:4096})),order:optionalEnum(['newest','oldest','name_asc','name_desc','next_due']),id,sourceId:id,storageId:id,kind:optionalEnum(['postgres','mysql','mariadb','mongodb','sqlite','redis','clickhouse','mssql','google_drive']),status:optionalEnum(['enabled','paused']),schedule:optionalEnum(['scheduled','manual']),retentionMode:optionalEnum(['keep_all','days','gfs']),search:t.Optional(t.String({maxLength:100}))},{additionalProperties:false})
export const planHistoryResponse=t.Object({items:t.Array(t.Object({
 ...planResponse.properties,source_name:t.String(),storage_name:t.String(),source_kind:t.Union([t.Literal('postgres'),t.Literal('mysql'),t.Literal('mariadb'),t.Literal('mongodb'),t.Literal('sqlite'),t.Literal('redis'),t.Literal('clickhouse'),t.Literal('mssql'),t.Literal('google_drive')]),
 latest_snapshot:t.Nullable(t.Object({created_at:t.String(),availability:t.String()})),
 latest_occurrence:t.Nullable(t.Object({due_at:t.String(),outcome:t.String(),run_id:t.Nullable(t.String()),status:t.Nullable(t.String())})),
})),nextCursor:t.Nullable(t.String()),total:count,limit:t.Integer(),order:t.Union([t.Literal('newest'),t.Literal('oldest'),t.Literal('name_asc'),t.Literal('name_desc'),t.Literal('next_due')]),summary:t.Object({scope:t.Literal('all-recorded-plans'),total:count,enabled:count,paused:count,scheduled:count,manual:count})})
