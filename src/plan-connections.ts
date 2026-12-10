import {isSourceKind,isStorageKind} from '../shared/connections'
import type {Connection} from './state'

export const isBackupPlanSource=({kind,config}:Connection)=>
  isSourceKind(kind)&&!config.restoreTarget&&!config.importedArchive

export const isBackupPlanStorage=({kind,config}:Connection)=>
  isStorageKind(kind)&&!config.readOnly
