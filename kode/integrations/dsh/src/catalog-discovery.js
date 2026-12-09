/** Broad native catalog hydration is not a user-selected model probe. Limit its
 * process fan-out without sharing a queue with explicit session/Agent reads. */
export class CatalogDiscovery {
  constructor(limit = 3) { this.limit = limit; this.active = 0; this.queue = [] }
  run(task, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return }
      const job = { task, resolve, reject, signal, abort: () => {
        const index = this.queue.indexOf(job)
        if (index >= 0) { this.queue.splice(index, 1); reject(signal.reason) }
      } }
      signal.addEventListener('abort', job.abort, { once: true })
      this.queue.push(job)
      this.drain()
    })
  }
  drain() {
    while (this.active < this.limit && this.queue.length) {
      const job = this.queue.shift()
      job.signal.removeEventListener('abort', job.abort)
      if (job.signal.aborted) { job.reject(job.signal.reason); continue }
      this.active++
      void Promise.resolve().then(() => { job.signal.throwIfAborted(); return job.task() })
        .then(job.resolve, job.reject).finally(() => { this.active--; this.drain() })
    }
  }
}
