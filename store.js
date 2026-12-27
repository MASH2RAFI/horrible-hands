// Room storage: Upstash Redis when its variables are set (Vercel), otherwise memory (local play, tests).
// swap() writes only if the value is still what the caller read, so concurrent moves cannot overwrite each other.

export function memoryStore() {
  const data = new Map(); // key -> { value, until }
  const read = (key) => {
    const hit = data.get(key);
    if (hit && hit.until < Date.now()) data.delete(key);
    return data.get(key)?.value ?? null;
  };
  const put = (key, value, ttl) => data.set(key, { value, until: Date.now() + ttl * 1000 });
  return {
    data,
    async get(key) { return read(key); },
    async swap(key, old, next, ttl) {
      if (read(key) !== old) return false;
      if (next === null) data.delete(key); else put(key, next, ttl);
      return true;
    },
    async incr(key, ttl) {
      const n = Number(read(key) ?? 0) + 1;
      if (n === 1) put(key, '1', ttl); else data.get(key).value = String(n);
      return n;
    },
  };
}

const SWAP = `local c = redis.call('GET', KEYS[1])
if (c or '') ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[1]) else redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) end
return 1`;

export function redisStore(url, token) {
  const run = async (...command) => {
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(command) });
    const { result, error } = await res.json();
    if (error) throw new Error(`Redis: ${error}`);
    return result;
  };
  return {
    get: (key) => run('GET', key),
    swap: async (key, old, next, ttl) => await run('EVAL', SWAP, 1, key, old ?? '', next ?? '', ttl) === 1,
    async incr(key, ttl) {
      const n = await run('INCR', key);
      if (n === 1) await run('EXPIRE', key, ttl);
      return n;
    },
  };
}
