export class TTLCache<K, V> {
  private readonly cache = new Map<K, { value: V, expiresAt: number }>()

  constructor(private readonly defaultTtl = 60_000, private readonly maxSize = 500) {}

  set(key: K, value: V, ttl = this.defaultTtl) {
    if (this.cache.has(key)) {
      this.cache.delete(key)
    }
    else if (this.maxSize > 0 && this.cache.size >= this.maxSize) {
      const now = Date.now()
      for (const [k, entry] of this.cache) {
        if (entry.expiresAt < now)
          this.cache.delete(k)
      }
      while (this.cache.size >= this.maxSize) {
        const oldestKey = this.cache.keys().next().value
        if (oldestKey === undefined)
          break
        this.cache.delete(oldestKey)
      }
    }
    this.cache.set(key, { value, expiresAt: Date.now() + ttl })
  }

  get(key: K): V | undefined {
    const entry = this.cache.get(key)
    if (!entry)
      return undefined
    if (entry.expiresAt < Date.now()) {
      this.cache.delete(key)
      return undefined
    }
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry.value
  }

  delete(key: K) {
    return this.cache.delete(key)
  }

  clear() {
    this.cache.clear()
  }

  size() {
    return this.cache.size
  }

  getStats() {
    return {
      size: this.cache.size,
      maxSize: this.maxSize,
      totalHits: 0,
      expiredCount: 0,
      utilization: this.maxSize > 0 ? this.cache.size / this.maxSize : 0,
    }
  }
}

export const groupInfoCache = new TTLCache<string, any>(300_000)
export const configCache = new TTLCache<string, any>(300_000)
export const mediaCache = new TTLCache<string, any>(300_000)
export const userInfoCache = new TTLCache<string, any>(300_000)
