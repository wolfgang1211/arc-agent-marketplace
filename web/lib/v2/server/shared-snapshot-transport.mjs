// One page load asks several private routes for the same job at the same block.
// Without sharing, that is hundreds of identical public-RPC reads and the
// endpoint starts refusing them. State at an explicit block number never changes
// on Arc (blocks are final), so those reads are shared briefly; "latest" is only
// shared for about one block time. Failures are never stored.
const PINNED = new Set(['eth_getCode', 'eth_getStorageAt', 'eth_call']);
const TAG = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;

export function createSharedSnapshotTransport(transport, { now = Date.now, pinnedTtlMs = 60_000, headTtlMs = 1_000, maxEntries = 4_000 } = {}) {
  if (typeof transport !== 'function') throw new TypeError('transport required');
  const entries = new Map();
  const ttlFor = (method, params) => {
    if (PINNED.has(method)) return TAG.test(String(params.at(-1))) ? pinnedTtlMs : 0;
    if (method === 'eth_blockNumber') return headTtlMs;
    // Block headers are the reader's own change detector, so they expire quickly.
    if (method === 'eth_getBlockByNumber') return TAG.test(String(params[0])) ? headTtlMs : 0;
    return 0;
  };
  return function sharedSnapshotTransport(method, params = []) {
    const ttl = ttlFor(method, params);
    if (!ttl) return transport(method, params);
    const key = JSON.stringify([method, params]); const at = now(); const known = entries.get(key);
    if (known && at < known.expires) return known.value;
    const value = Promise.resolve().then(() => transport(method, params));
    const entry = { value, expires: at + ttl };
    entries.delete(key); entries.set(key, entry);
    value.catch(() => { if (entries.get(key) === entry) entries.delete(key); });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return value;
  };
}
