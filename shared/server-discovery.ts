import type {DatabaseKind} from './engines'

export const folderKinds=['uploads','config','compose','database'] as const
export type Discovery={
 observedAt:string
 engines:DatabaseKind[]
 containers:number
 folders:{root:string;kinds:(typeof folderKinds[number])[]}[]
 partial:boolean
}
