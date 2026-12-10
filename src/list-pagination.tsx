import type {ReactNode} from 'react'
import {ChevronLeft,ChevronRight} from 'lucide-react'
import './list-browser.css'

type Props={
  label:string
  status:ReactNode
  canGoBack:boolean
  canGoForward:boolean
  onPrevious:()=>void
  onNext:()=>void
}

export function ListPagination({label,status,canGoBack,canGoForward,onPrevious,onNext}:Props){
  return <nav className="list-pagination" aria-label={label}>
    <span className="list-pagination-status" role="status">{status}</span>
    <div className="list-pagination-buttons">
      <button type="button" className="secondary small" disabled={!canGoBack} onClick={onPrevious}><ChevronLeft size={14} aria-hidden="true"/>Previous</button>
      <button type="button" className="secondary small" disabled={!canGoForward} onClick={onNext}>Next<ChevronRight size={14} aria-hidden="true"/></button>
    </div>
  </nav>
}
