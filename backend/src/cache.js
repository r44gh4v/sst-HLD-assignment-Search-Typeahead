// Distributed cache.
//
// One Redis client per physical node, with a consistent hash ring deciding
// which node owns each key. This is the layer the assignment cares about:
// we route keys ourselves with the ring instead of letting a single Redis
// own everything.
import Redis from 'ioredis';
import { HashRing } from './hash-ring.js';
import { config } from './config.js';

export class DistributedCache {
    constructor(nodeAddrs = config.redisNodes) {
        this.clients = new Map(); // nodeId ("host:port") -> ioredis client
        for (const addr of nodeAddrs) {
            const [host, port] = addr.split(':');
            this.clients.set(addr, new Redis({ host, port: Number(port) }));
        }
        this.ring = new HashRing([...this.clients.keys()], config.virtualNodes);
    }

    // Which node owns this key (used for routing + the /cache/debug endpoint).
    locate(key) {
        return this.ring.locate(key);
    }

    _client(key) {
        return this.clients.get(this.locate(key).nodeId);
    }

    async get(key) {
        const raw = await this._client(key).get(key);
        return raw === null ? null : JSON.parse(raw);
    }

    async set(key, value, ttlSeconds) {
        await this._client(key).set(key, JSON.stringify(value), 'EX', ttlSeconds);
    }

    // Delete many keys. They may live on different nodes, so group by node first.
    async del(keys) {
        if (!keys.length) return;
        const byNode = new Map();
        for (const key of keys) {
            const nodeId = this.locate(key).nodeId;
            if (!byNode.has(nodeId)) byNode.set(nodeId, []);
            byNode.get(nodeId).push(key);
        }
        await Promise.all(
            [...byNode.entries()].map(([nodeId, ks]) => this.clients.get(nodeId).del(ks)),
        );
    }

    // The raw client owning a key (used by the trending module's bucket ops).
    client(key) {
        return this._client(key);
    }

    // For /cache/debug: which node owns the key, is it present, and its TTL.
    async inspect(key) {
        const loc = this.locate(key);
        const client = this.clients.get(loc.nodeId);
        const ttl = await client.ttl(key); // -2 = key missing, -1 = no expiry set
        return {
            key,
            keyHash: loc.keyHash,
            virtualNode: loc.vnode,
            physicalNode: loc.nodeId,
            cacheStatus: ttl === -2 ? 'MISS' : 'HIT',
            ttlRemaining: ttl >= 0 ? ttl : null,
        };
    }

    async quit() {
        await Promise.all([...this.clients.values()].map((c) => c.quit()));
    }
}
