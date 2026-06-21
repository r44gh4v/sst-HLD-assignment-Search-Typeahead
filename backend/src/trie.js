// Prefix tree (Trie) for typeahead suggestions.
//
// For any prefix we must return the top-K completions ordered by count.
// Naively we'd walk the whole subtree and sort on every lookup - slow for
// short, popular prefixes like "g" that have thousands of descendants.
//
// Optimisation: each node keeps a small, pre-sorted list of its best K
// completions ("topK"). A lookup is then just: walk down to the prefix node
// and return its topK. The cost is paid at write time, which is rare
// compared to reads in a typeahead system.
//
// A separate `counts` map gives O(1) exact lookups (used by trending to read
// a query's base count).
import { config } from './config.js';

class TrieNode {
    constructor() {
        this.children = new Map(); // char -> TrieNode
        this.topK = [];            // [{ query, count }] sorted desc, length <= K
    }
}

export class Trie {
    constructor(k = config.suggestLimit) {
        this.root = new TrieNode();
        this.k = k;
        this.counts = new Map(); // query -> count (exact lookup)
    }

    get size() {
        return this.counts.size;
    }

    // Insert or refresh a (query, count).
    //
    // Safe to call repeatedly. Counts in this system only ever grow, so each
    // node's topK stays correct: when a query's count rises we remove its old
    // entry and re-insert at the new position, trimming back to K.
    upsert(query, count) {
        const q = query.toLowerCase();
        this.counts.set(q, count);

        let node = this.root;
        this._offer(node, q, count); // root = the empty prefix
        for (const ch of q) {
            let next = node.children.get(ch);
            if (!next) {
                next = new TrieNode();
                node.children.set(ch, next);
            }
            node = next;
            this._offer(node, q, count);
        }
    }

    // Place (query, count) into a node's topK list, keeping it sorted desc and
    // trimmed to K.
    _offer(node, query, count) {
        const list = node.topK;

        // Drop any stale entry for this query.
        const existing = list.findIndex((e) => e.query === query);
        if (existing !== -1) list.splice(existing, 1);

        // Insert at the correct sorted position (descending by count).
        let i = 0;
        while (i < list.length && list[i].count >= count) i++;
        list.splice(i, 0, { query, count });

        // Trim to K.
        if (list.length > this.k) list.length = this.k;
    }

    // Up to K completions for a prefix, sorted by count desc. Returns a copy.
    getTopK(prefix) {
        const p = prefix.toLowerCase();
        let node = this.root;
        for (const ch of p) {
            node = node.children.get(ch);
            if (!node) return []; // prefix not present -> no matches
        }
        return node.topK.map((e) => ({ query: e.query, count: e.count }));
    }

    // Exact count for a query (0 if unknown).
    getCount(query) {
        return this.counts.get(query.toLowerCase()) || 0;
    }
}
