/**
 * A counting semaphore with a FIFO wait. A batch call of a type that sets `batchConcurrency` holds
 * a slot for its whole run, so the memory of a large batch file stays one at a time (card S5-B5).
 */
export class BatchSlots {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    while (this.active >= this.limit)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}
