// A least-recently-used cache with a budget in (approximate) bytes. An entry added without a size
// (e.g. a request still in flight) is never evicted until it is given one.

export class ByteLru<V> {
  readonly budget: number;
  private map = new Map<string, { value: V; size: number }>();
  private total = 0;

  constructor(budget: number) {
    this.budget = budget;
  }

  get size(): number {
    return this.total;
  }

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (e == null) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  set(key: string, value: V, size = 0): void {
    this.delete(key);
    this.map.set(key, { value, size });
    this.total += size;
    this.evict();
  }

  // sets the size of the entry for `key`, if it is still `value`
  resize(key: string, value: V, size: number): void {
    const e = this.map.get(key);
    if (e == null || e.value !== value) return;
    this.total += size - e.size;
    e.size = size;
    this.evict();
  }

  // deletes the entry for `key`, if it is `value` (or whatever it is, without one)
  delete(key: string, value?: V): void {
    const e = this.map.get(key);
    if (e == null || (value !== undefined && e.value !== value)) return;
    this.map.delete(key);
    this.total -= e.size;
  }

  deleteWhere(pred: (key: string) => boolean): void {
    for (const k of [...this.map.keys()]) if (pred(k)) this.delete(k);
  }

  private evict(): void {
    if (this.total <= this.budget) return;
    for (const [k, e] of this.map) {
      if (this.total <= this.budget) break;
      if (e.size > 0) this.delete(k);
    }
  }
}
