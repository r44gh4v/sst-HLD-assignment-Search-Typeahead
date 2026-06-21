// Consistent hash ring.
//
// Each physical node (a Redis instance) is placed on a 32-bit ring at many
// "virtual node" positions so keys spread evenly even with only a few nodes.
// To find the owner of a key we hash the key to a point and walk clockwise
// to the next virtual node.
//
// Why consistent hashing: adding or removing a node only remaps ~1/N of the
// key space instead of reshuffling everything (which a plain `hash % N` does).
import crypto from 'node:crypto';

// Hash an arbitrary string to a 32-bit unsigned integer (a point on the ring).
export function hash32(key) {
    return crypto.createHash('md5').update(key).digest().readUInt32BE(0);
}

export class HashRing {
    constructor(nodeIds, virtualNodes = 150) {
        this.virtualNodes = virtualNodes;
        this.ring = []; // [{ point, nodeId, vnode }] sorted ascending by point
        for (const nodeId of nodeIds) this._addNode(nodeId);
        this.ring.sort((a, b) => a.point - b.point);
    }

    _addNode(nodeId) {
        for (let i = 0; i < this.virtualNodes; i++) {
            this.ring.push({ point: hash32(`${nodeId}:${i}`), nodeId, vnode: i });
        }
    }

    // Return { nodeId, point, vnode, keyHash } for the node that owns this key.
    locate(key) {
        const h = hash32(key);
        const ring = this.ring;

        // Binary search for the first ring point >= h.
        let ans;
        if (h > ring[ring.length - 1].point) {
            ans = 0; // past the last point -> wrap around to the first
        } else {
            let lo = 0;
            let hi = ring.length - 1;
            ans = 0;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (ring[mid].point >= h) {
                    ans = mid;
                    hi = mid - 1;
                } else {
                    lo = mid + 1;
                }
            }
        }

        const slot = ring[ans];
        return { nodeId: slot.nodeId, point: slot.point, vnode: slot.vnode, keyHash: h };
    }
}
