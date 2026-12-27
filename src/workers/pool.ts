import type { tasks } from './tasks';
type T = typeof tasks;
type Job = { task: string; data: unknown; transfer: Transferable[]; ok: (v: any) => void; fail: (e: any) => void };

class Pool {
  private idle: Worker[] = [];
  private queue: Job[] = [];
  private size: number;
  private initialized = false;

  constructor(size = 8) {
    this.size = size;
  }

  private spawnWorker(): Worker {
    return new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  }

  private ensureWorkers() {
    if (!this.initialized && typeof Worker !== 'undefined') {
      this.initialized = true;
      this.idle = Array.from({ length: this.size }, () => this.spawnWorker());
    }
  }

  dispatch<K extends keyof T>(task: K, data: Parameters<T[K]>[0], transfer: Transferable[] = []) {
    return new Promise<Awaited<ReturnType<T[K]>>>((ok, fail) => {
      this.queue.push({ task, data, transfer, ok, fail });
      this.next();
    });
  }

  private next() {
    this.ensureWorkers();
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!, job = this.queue.shift()!;
      let settled = false;
      const cleanup = () => {
        w.onmessage = null;
        w.onerror = null;
        w.onmessageerror = null;
      };
      const recoverBrokenWorker = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { w.terminate(); } catch {}
        try {
          this.idle.push(this.spawnWorker());
        } catch {
          // ignore if environment cannot respawn worker
        }
        job.fail(err);
        this.next();
      };
      w.onmessage = ({ data }) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.idle.push(w);
        if (data?.err) job.fail(data.err);
        else job.ok(data?.out);
        this.next();
      };
      w.onerror = (ev) => {
        recoverBrokenWorker(new Error(ev?.message || 'Worker execution error'));
      };
      w.onmessageerror = () => {
        recoverBrokenWorker(new Error('Worker message serialization error'));
      };
      try {
        w.postMessage({ task: job.task, data: job.data }, job.transfer);
      } catch (postErr) {
        recoverBrokenWorker(postErr);
      }
    }
  }
}

const pool = new Pool(typeof navigator !== 'undefined' && navigator.hardwareConcurrency
  ? Math.min(8, navigator.hardwareConcurrency)
  : 8);
export const getPool = () => pool;   