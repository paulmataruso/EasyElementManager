// One routing worker for the page: a newer job replaces an older one still running (its result would be
// thrown away anyway). Without workers the job runs here, with the short main-thread budget.
import { RouteJob, RouteResult, runJob } from './MoGraphLayout'

let worker: Worker | null = null
let seq = 0
let busy: { id: number; resolve: (r: RouteResult) => void; reject: (e: unknown) => void } | null = null
let broken = false

function spawn(): Worker | null {
  if (broken || typeof Worker === 'undefined') return null
  try {
    const w = new Worker(new URL('./MoGraphRoute.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e: MessageEvent<{ id: number; res?: RouteResult; error?: string }>) => {
      if (!busy || e.data.id !== busy.id) return
      const b = busy
      busy = null
      if (e.data.res) b.resolve(e.data.res)
      else b.reject(new Error(e.data.error || 'routing failed'))
    }
    w.onerror = (ev) => {
      ev.preventDefault()
      broken = true            // e.g. workers blocked: route on the main thread from now on
      const b = busy
      busy = null
      worker?.terminate()
      worker = null
      if (b) b.reject(new Error('worker failed'))
    }
    return w
  } catch {
    broken = true
    return null
  }
}

export function route(job: RouteJob): Promise<RouteResult> {
  if (busy) {                  // superseded: stop it
    worker?.terminate()
    worker = null
    busy.reject(new Error('superseded'))
    busy = null
  }
  if (!worker) worker = spawn()
  if (!worker) return Promise.resolve(runJob({ ...job, budget: Math.min(job.budget, 600) }))
  const id = ++seq
  return new Promise<RouteResult>((resolve, reject) => {
    busy = { id, resolve, reject }
    worker!.postMessage({ id, job })
  }).catch((e) => {
    if (e instanceof Error && e.message === 'superseded') throw e
    return runJob({ ...job, budget: Math.min(job.budget, 600) })    // the worker failed: do it here
  })
}
