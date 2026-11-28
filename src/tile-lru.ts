/** Byte and entry bounds apply together; oversized values are never retained. */
export class TileLru<T> {
  private values = new Map<string, { value: T; bytes: number }>();
  bytes = 0;
  constructor(private readonly maxEntries: number, private readonly maxBytes: number, private readonly sizeOf: (value: T) => number) {}
  get size(): number { return this.values.size; }
  get(key: string): T | undefined {
    const entry = this.values.get(key); if (!entry) return;
    this.values.delete(key); this.values.set(key, entry); return entry.value;
  }
  delete(key: string): void { const entry = this.values.get(key); if (entry) this.bytes -= entry.bytes; this.values.delete(key); }
  set(key: string, value: T): void {
    this.delete(key); const bytes = this.sizeOf(value);
    if (bytes > this.maxBytes) return;
    this.values.set(key, { value, bytes }); this.bytes += bytes;
    while (this.size > this.maxEntries || this.bytes > this.maxBytes) this.delete(this.values.keys().next().value!);
  }
}
