// Routes the MO graph's reference / reservedBy links off the main thread (see MoGraphLayout place / finish).
import { runJob, RouteJob } from './MoGraphLayout'

self.onmessage = (e: MessageEvent<{ id: number; job: RouteJob }>) => {
  const { id, job } = e.data
  try {
    ;(self as unknown as Worker).postMessage({ id, res: runJob(job) })
  } catch (err) {
    ;(self as unknown as Worker).postMessage({ id, error: String(err) })
  }
}
