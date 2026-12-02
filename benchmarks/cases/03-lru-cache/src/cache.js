/**
 * Fixed-capacity Least Recently Used (LRU) cache.
 */
export class LRUCache {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.entries = new Map();
  }

  get(key) {
    if (!this.entries.has(key)) {
      return undefined;
    }
    return this.entries.get(key);
  }

  put(key, value) {
    if (this.entries.has(key)) {
      this.entries.set(key, value);
      return;
    }

    if (this.entries.size > this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }

    this.entries.set(key, value);
  }

  get size() {
    return this.entries.size;
  }
}
