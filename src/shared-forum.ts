import { ScanError, type Reply, type Resource, type Session, type Transport } from './types.js';

interface Subscriber {
  signal: AbortSignal;
  finish(reply?: Reply, error?: unknown): void;
}
interface Flight {
  key?: string;
  resource: Resource;
  epoch: number;
  owner: AbortSignal;
  controller: AbortController;
  readers: Set<Subscriber>;
  started: boolean;
}

// 一个服务共享一个调度器。每个请求池的 signal 是独立的轮转队列标识。
export class SharedForum implements Transport {
  private queues = new Map<AbortSignal, Flight[]>();
  private flights = new Map<string, Flight>();
  private active = 0;
  private next = 0;
  private cooldown = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private epoch = 0;
  private requests = 0;
  private joined = 0;
  private peak = 0;
  private unsubscribe: () => void;

  constructor(private source: Transport, private concurrency = 20, private rate = 10) {
    if (!Number.isInteger(rate) || rate < 1 || rate > 50 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20)
      throw new Error('无效的全局请求预算');
    let previous = source.session();
    this.unsubscribe = source.onSession(session => {
      if (session !== previous) {
        this.epoch++;
        // 旧会话的排队请求应立即进入恢复流程，不必等限流冷却结束。
        const stale = new ScanError('DISCONNECTED', '论坛会话已变化', true);
        for (const queue of this.queues.values()) {
          for (const flight of queue) {
            this.forget(flight);
            for (const reader of flight.readers) reader.finish(undefined, stale);
          }
        }
        this.queues.clear();
        this.pump();
      }
      previous = session;
    });
  }

  session() { return this.source.session(); }
  onSession(listener: (session: Session | null) => void) { return this.source.onSession(listener); }
  close() { this.unsubscribe(); }
  stats() {
    return { active: this.active, peak: this.peak, concurrency: this.concurrency, rate: this.rate,
      requests: this.requests, joined: this.joined, cooldownMs: Math.max(0, this.cooldown - Date.now()) };
  }

  read(resource: Resource, signal = new AbortController().signal, fresh = false): Promise<Reply> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const session = this.session();
    if (!session) return Promise.reject(new ScanError('DISCONNECTED', '等待论坛重连', true));
    const key = fresh ? undefined : JSON.stringify([this.epoch, session.accountId, session.forumBase, resource]);
    const existing = key && this.flights.get(key);
    const flight: Flight = existing || { key, resource, epoch: this.epoch, owner: signal, controller: new AbortController(),
      readers: new Set(), started: false };
    return new Promise((resolve, reject) => {
      const reader: Subscriber = { signal, finish: (reply, error) => {
        signal.removeEventListener('abort', cancel);
        flight.readers.delete(reader);
        if (signal.aborted) reject(signal.reason);
        else if (!reply) reject(error);
        else resolve(structuredClone(reply));
      } };
      const cancel = () => {
        if (flight.readers.size === 1) {
          this.forget(flight);
          if (flight.started) {
            // 最后一个订阅者等待底层请求退出，确保暂停后没有遗留读取。
            flight.controller.abort();
            return;
          }
          this.dequeue(flight);
        }
        reader.finish();
        if (!flight.started && signal === flight.owner && flight.readers.size) {
          this.dequeue(flight);
          flight.owner = [...flight.readers][0]!.signal;
          this.enqueue(flight);
        }
        this.pump();
      };
      flight.readers.add(reader);
      signal.addEventListener('abort', cancel, { once: true });
      if (existing) { this.joined++; return; }
      if (key) this.flights.set(key, flight);
      this.enqueue(flight);
      this.pump();
    });
  }

  private enqueue(flight: Flight) {
    const queue = this.queues.get(flight.owner) ?? [];
    queue.push(flight);
    this.queues.set(flight.owner, queue);
  }

  private dequeue(flight: Flight) {
    const queue = this.queues.get(flight.owner)!;
    queue.splice(queue.indexOf(flight), 1);
    if (!queue.length) this.queues.delete(flight.owner);
  }

  private forget(flight: Flight) {
    if (flight.key && this.flights.get(flight.key) === flight) this.flights.delete(flight.key);
  }

  private pump() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.queues.size || this.active >= this.concurrency) return;
    const delay = Math.max(this.next, this.cooldown) - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(() => this.pump(), delay);
      return;
    }
    const [owner, queue] = this.queues.entries().next().value!;
    this.queues.delete(owner);
    const flight = queue.shift()!;
    if (queue.length) this.queues.set(owner, queue);
    flight.started = true;
    this.active++;
    void this.dispatch(flight);
    if (this.queues.size && !this.timer) queueMicrotask(() => this.pump());
  }

  private async dispatch(flight: Flight) {
    let reply: Reply | undefined, failure: unknown;
    try {
      if (flight.epoch !== this.epoch) throw new ScanError('DISCONNECTED', '论坛会话已变化', true);
      this.next = Date.now() + 1000 / this.rate;
      this.requests++;
      this.peak = Math.max(this.peak, this.active);
      reply = await this.source.read(flight.resource, flight.controller.signal);
      if (reply.status !== 401 && flight.epoch !== this.epoch) throw new ScanError('DISCONNECTED', '论坛会话已变化', true);
      if (reply.status === 429) {
        const ms = Math.max(1000, Math.min(reply.retryAfterMs ?? 2000, 300000));
        this.cooldown = Math.max(this.cooldown, Date.now() + ms);
      }
    } catch (error) {
      reply = undefined;
      failure = error;
    } finally {
      this.forget(flight);
      this.active--;
      for (const reader of flight.readers) reader.finish(reply, failure);
      queueMicrotask(() => this.pump());
    }
  }
}
