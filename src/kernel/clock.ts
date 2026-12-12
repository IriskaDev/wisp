/**
 * 时钟抽象（design.md §2.1）。
 *
 * - 生产额度时间用 `Date.now()` 的 UTC epoch 毫秒。
 * - TTL / 调用超时用进程内单调时钟。
 * - 测试注入固定时间 / 推进时间，重启复用同一绝对时间域。
 *
 * 注意：**不把新的 monotonic 起点用于跨重启的小时额度**，因此两者分开。
 */

export interface Clock {
  /** UTC epoch 毫秒。可能因系统时钟回拨而倒退，由上层 max() 兜住。 */
  wallNow(): number;
  /** 进程内单调递增毫秒，仅用于 TTL / 超时。 */
  monotonicNow(): number;
}

export class SystemClock implements Clock {
  readonly #origin = process.hrtime.bigint();

  wallNow(): number {
    return Date.now();
  }

  monotonicNow(): number {
    return Number(process.hrtime.bigint() - this.#origin) / 1e6;
  }
}

/** 测试时钟：可设定绝对时间、可推进，单调值与墙钟同步推进。 */
export class ManualClock implements Clock {
  #wall: number;
  #mono: number;

  constructor(startMs: number, monoStartMs = 0) {
    this.#wall = startMs;
    this.#mono = monoStartMs;
  }

  wallNow(): number {
    return this.#wall;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  /** 把绝对时间设为指定值（可用于模拟时钟回拨）。 */
  setWall(ms: number): void {
    this.#wall = ms;
  }

  /** 同时推进墙钟与单调钟。 */
  advance(ms: number): void {
    this.#wall += ms;
    this.#mono += ms;
  }
}

/** 让出事件循环，供恢复扫描等长循环使用。 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
