/**
 * Zero-RAM Blob Web Worker Pool for IPvGO MCTS (`go-engine.js`).
 *
 * Architecture (adapted from SphyxOS "Jump3rs Ghost"):
 *  1) Bundles `go-engine.js` source into an in-memory `Blob` + `URL.createObjectURL(blob)`
 *     (or `worker_threads` automatically when running in Node.js benchmarks/dojo) and spawns
 *     `navigator.hardwareConcurrency` parallel workers at **0 GB Bitburner RAM cost**.
 *  2) Partitions root candidates & disjoint opponent response lanes (`buildRootWorkPlan`)
 *     so workers never duplicate identical top-of-tree work and never sit idle on small/cramped boards.
 *  3) Synchronizes the winning branch's `MCTSSession` across turns using compact binary snapshots
 *     (`36B/node` + LGRF tables) and byte-range diffs (`GODL` delta sync) transferred zero-copy
 *     via `Transferable` `ArrayBuffer`.
 */

import {
    BLACK,
    MCTSSession,
    selectBestMove,
    prepareRootSearch,
    buildRootWorkPlan,
    mergeParallelResults,
} from './go-engine.js';

function buildWorkerSource(engineSource) {
    // Strip `export ` modifiers on top-level declarations so `go-engine.js` executes cleanly as a classic worker script
    const stripped = engineSource.replace(/^export\s+(?=(?:const|let|var|function|class)\s)/gm, '');
    return `${stripped}
const __workerSession = new MCTSSession();
let __searchSeq = 0;

const __isNodeWorker = typeof process !== 'undefined' && !!process.versions?.node && typeof self === 'undefined';

function __handleRequest(req, reply) {
    try {
        if (req.type === 'search') {
            const seq = ++__searchSeq;
            const res = selectBestMove(req.boardStrings, {
                moveHistory: req.moveHistory,
                komi: req.komi,
                previousMove: req.previousMove,
                opponentPassed: req.opponentPassed,
                timeBudgetMs: req.timeBudgetMs,
                maxIterations: req.maxIterations,
                color: req.color,
                precomputedCandidates: req.candidates,
                rootTasks: req.rootTasks,
                workerIndex: req.workerIndex,
                rngSeed: (req.turnSeed ^ Math.imul(seq, 0x85ebca6b)) >>> 0,
                returnChildren: true,
                session: __workerSession,
            });
            reply({ id: req.id, ok: true, value: res }, []);
        } else if (req.type === 'exportTree') {
            const update = __workerSession.exportSubtreeUpdate(
                req.chosenMove,
                req.oppMove,
                req.oppPassed,
                req.allowDelta,
                req.maxNodes || 16384
            );
            const transfer = update && update.buffer instanceof ArrayBuffer && update.buffer.byteLength > 0
                ? [update.buffer]
                : [];
            reply({ id: req.id, ok: true, value: update }, transfer);
        } else if (req.type === 'importTree') {
            const count = __workerSession.importSubtreeUpdate(req.update);
            reply({ id: req.id, ok: true, value: count }, []);
        } else if (req.type === 'reset') {
            __workerSession.reset();
            reply({ id: req.id, ok: true, value: true }, []);
        } else {
            reply({ id: req.id, ok: false, error: 'Unknown worker request: ' + req.type }, []);
        }
    } catch (err) {
        reply({ id: req.id, ok: false, error: String(err?.stack || err) }, []);
    }
}

if (__isNodeWorker) {
    const { parentPort } = require('worker_threads');
    parentPort.on('message', (req) => {
        __handleRequest(req, (msg, transfer) => parentPort.postMessage(msg, transfer));
    });
} else {
    self.onmessage = (ev) => {
        __handleRequest(ev.data, (msg, transfer) => self.postMessage(msg, transfer));
    };
}
`;
}

/**
 * Detects sensible default worker thread count from browser `navigator.hardwareConcurrency` (or Node `os.cpus()`).
 */
export function getDefaultThreadCount() {
    const hw = Number(globalThis.navigator?.hardwareConcurrency) || 0;
    if (hw > 0) return Math.max(1, Math.min(16, hw));
    return 4;
}

export class GoWorkerPool {
    /**
     * @param {object} [options]
     * @param {number} [options.threads] - Number of workers (0 or omitted = auto hardwareConcurrency)
     * @param {string} [options.engineSource] - Raw source text of `go-engine.js` (e.g. `ns.read('go-engine.js')`)
     * @param {'lanes'|'root'} [options.mode='lanes'] - 'lanes' (partitioned + response lanes) or 'root' (pure root parallel)
     * @param {number} [options.maxSyncNodes=16384] - Max MCTS nodes retained per binary cross-turn sync
     */
    constructor(options = {}) {
        this.desiredThreads = (options.threads && options.threads > 0)
            ? Math.max(1, Math.floor(options.threads))
            : getDefaultThreadCount();
        this.engineSource = options.engineSource || null;
        this.mode = options.mode || 'lanes';
        this.maxSyncNodes = options.maxSyncNodes || 16384;

        this.workers = [];
        this.blobUrl = null;
        this._nodeCreateWorker = null;
        this._reqId = 1;
        this._fallbackSession = new MCTSSession();

        // Cross-turn tree ownership state
        this._treeOwnerWorker = null;
        this._lastChosenMove = -2;
        this._lastSize = 0;
        this._lastColor = 0;
        this._responseOwners = null;
        this._pendingSyncAfterOpp = false;
        this._disposed = false;
    }

    async _ensureInitialized() {
        if (this._disposed || this.desiredThreads <= 1) return false;
        if (this.workers.length === this.desiredThreads) return true;

        // Browser / Bitburner path: Blob + URL.createObjectURL + Web Worker
        if (typeof globalThis.Worker === 'function' && typeof globalThis.Blob === 'function' && typeof URL?.createObjectURL === 'function') {
            if (!this.engineSource) return false;
            if (!this.blobUrl) {
                const code = buildWorkerSource(this.engineSource);
                const blob = new Blob([code], { type: 'text/javascript' });
                this.blobUrl = URL.createObjectURL(blob);
            }
            this._resizeWorkers(() => new Worker(this.blobUrl));
            return this.workers.length > 0;
        }

        // Node.js CLI / Dojo benchmark path: dynamic import of worker_threads + fs (never triggered in browser)
        if (typeof globalThis.process !== 'undefined' && globalThis.process.versions?.node) {
            if (!this._nodeCreateWorker) {
                const dynamicImport = new Function('spec', 'return import(spec)');
                const [wt, fsMod, urlMod] = await Promise.all([
                    dynamicImport('node:worker_threads'),
                    dynamicImport('node:fs'),
                    dynamicImport('node:url'),
                ]);
                if (!this.engineSource) {
                    const enginePath = new URL('./go-engine.js', import.meta.url);
                    this.engineSource = fsMod.readFileSync(urlMod.fileURLToPath(enginePath), 'utf8');
                }
                if (!globalThis.navigator?.hardwareConcurrency && !optionsHasExplicitThreads(this)) {
                    const osMod = await dynamicImport('node:os');
                    this.desiredThreads = Math.max(1, Math.min(16, osMod.cpus()?.length || 4));
                }
                const workerCode = buildWorkerSource(this.engineSource);
                this._nodeCreateWorker = () => {
                    const nw = new wt.Worker(workerCode, { eval: true });
                    return wrapNodeWorker(nw);
                };
            }
            this._resizeWorkers(this._nodeCreateWorker);
            return this.workers.length > 0;
        }

        return false;
    }

    _resizeWorkers(factory) {
        while (this.workers.length < this.desiredThreads) {
            const w = factory();
            w._snapshotReady = false;
            w._quarantined = false;
            this.workers.push(w);
        }
        if (this.workers.length > this.desiredThreads && this._treeOwnerWorker != null && this._treeOwnerWorker >= this.desiredThreads) {
            const keepIdx = this.desiredThreads - 1;
            const tmp = this.workers[keepIdx];
            this.workers[keepIdx] = this.workers[this._treeOwnerWorker];
            this.workers[this._treeOwnerWorker] = tmp;
            this._treeOwnerWorker = keepIdx;
        }
        while (this.workers.length > this.desiredThreads) {
            const w = this.workers.pop();
            try { w.terminate(); } catch { /* ignore */ }
        }
    }

    _request(workerIdx, payload, transfer = [], timeoutMs = 5000) {
        const worker = this.workers[workerIdx];
        const id = this._reqId++;
        payload.id = id;

        return new Promise((resolve, reject) => {
            let timer = null;
            const cleanup = () => {
                if (timer !== null) clearTimeout(timer);
                worker.onmessage = null;
                worker.onerror = null;
            };
            timer = setTimeout(() => {
                cleanup();
                worker._quarantined = true;
                reject(new Error(`Worker ${workerIdx} timed out`));
            }, Math.max(200, timeoutMs));

            worker.onmessage = (ev) => {
                const msg = ev.data;
                if (!msg || msg.id !== id) return; // Ignore stale frame if any
                cleanup();
                if (!msg.ok) reject(new Error(msg.error || `Worker ${workerIdx} error`));
                else resolve(msg.value);
            };
            worker.onerror = (err) => {
                cleanup();
                worker._quarantined = true;
                reject(err?.error || new Error(err?.message || `Worker ${workerIdx} crashed`));
            };

            worker.postMessage(payload, transfer);
        });
    }

    _replaceQuarantinedWorkers() {
        const factory = this._nodeCreateWorker || (this.blobUrl ? () => new Worker(this.blobUrl) : null);
        if (!factory) return;
        for (let i = 0; i < this.workers.length; i++) {
            if (this.workers[i]._quarantined) {
                try { this.workers[i].terminate(); } catch { /* ignore */ }
                const nw = factory();
                nw._snapshotReady = false;
                nw._quarantined = false;
                this.workers[i] = nw;
                if (this._treeOwnerWorker === i) this._treeOwnerWorker = null;
            }
        }
    }

    /**
     * Synchronizes the winning worker's retained MCTS subtree + LGRF tables across all workers
     * via zero-copy Transferable binary snapshot / byte-range delta (`GODL`).
     */
    async _synchronizeTrees(size, color, oppMove, oppPassed) {
        if (!this._pendingSyncAfterOpp || this._treeOwnerWorker == null) return;
        this._pendingSyncAfterOpp = false;

        if (size !== this._lastSize || color !== this._lastColor || this.workers.length <= 1) {
            await this.reset();
            return;
        }

        // Pick exact lane owner if opponent's reply belonged to a partitioned response lane
        let owner = this._treeOwnerWorker;
        const oppKey = oppPassed ? -1 : oppMove;
        if (this._responseOwners && this._responseOwners.has(oppKey)) {
            owner = this._responseOwners.get(oppKey);
        }
        if (owner < 0 || owner >= this.workers.length || this.workers[owner]._quarantined) {
            this._treeOwnerWorker = null;
            return;
        }

        const publish = async (allowDelta, chosenMoveArg) => {
            const update = await this._request(owner, {
                type: 'exportTree',
                chosenMove: chosenMoveArg,
                oppMove,
                oppPassed,
                allowDelta,
                maxNodes: this.maxSyncNodes,
            });
            if (!update || update.type === 'reset') {
                await Promise.all(this.workers.map((w, idx) => {
                    w._snapshotReady = false;
                    return idx === owner ? Promise.resolve(true) : this._request(idx, { type: 'reset' });
                }));
                return { ok: true, ready: false };
            }

            // Broadcast buffer to all non-owner workers (transfer zero-copy to last recipient, slice for others)
            const others = [];
            for (let i = 0; i < this.workers.length; i++) if (i !== owner) others.push(i);
            const counts = await Promise.all(others.map((idx, pos) => {
                const isLast = pos === others.length - 1;
                const buf = isLast ? update.buffer : update.buffer.slice(0);
                return this._request(idx, {
                    type: 'importTree',
                    update: { type: update.type, buffer: buf },
                }, [buf]);
            }));

            if (counts.some(c => c < 0)) return { ok: false, ready: false };
            return { ok: true, ready: true };
        };

        try {
            const canDelta = this.workers.every(w => w._snapshotReady);
            let res = await publish(canDelta, this._lastChosenMove);
            if (!res.ok && canDelta) {
                // Owner already advanced to target root during first publish; pass chosenMove = -2 for full snapshot retry!
                res = await publish(false, -2);
            }
            for (let i = 0; i < this.workers.length; i++) {
                this.workers[i]._snapshotReady = Boolean(res.ok && res.ready);
            }
        } catch {
            this._replaceQuarantinedWorkers();
            this._treeOwnerWorker = null;
        }
    }

    /**
     * Parallel MCTS move selection across the Web Worker pool (automatically falls back to
     * single-threaded `selectBestMove` if workers are disabled or unavailable).
     */
    async selectBestMove(boardStrings, options = {}) {
        const ready = await this._ensureInitialized();
        if (!ready || this.workers.length <= 1) {
            const res = selectBestMove(boardStrings, { ...options, session: options.session ?? this._fallbackSession });
            return { ...res, workers: 1 };
        }

        this._replaceQuarantinedWorkers();

        const {
            moveHistory = null,
            komi = 5.5,
            previousMove = null,
            opponentPassed = false,
            timeBudgetMs = 200,
            maxIterations = 12000,
            color = BLACK,
            analysis = null,
        } = options;

        // 1. Fast host pre-check (smart pass, opening star, forced move, root candidate scoring + ladders)
        const prep = prepareRootSearch(boardStrings, {
            moveHistory,
            komi,
            previousMove,
            opponentPassed,
            color,
            analysis,
        });
        if (prep.immediate) {
            await this.reset();
            return prep.immediate;
        }

        const size = prep.size;
        const oppMove = previousMove ? previousMove[0] * size + previousMove[1] : -1;

        // 2. Synchronize retained subtree from last turn's winning worker via binary delta
        await this._synchronizeTrees(size, color, oppMove, opponentPassed);

        // 3. Build Root Action + Disjoint Response Lane work plan
        const W = this.workers.length;
        const plan = buildRootWorkPlan(prep.candidates, W, this.mode);
        const turnSeed = (Date.now() ^ Math.imul(size, 2654435761)) >>> 0;
        const timeoutMs = Math.max(1500, timeBudgetMs * 6 + 1000);

        // 4. Fan out search across all workers simultaneously (0 UI thread blocking!)
        // Note: `prep.candidates` already passed exact superko validation on the host, so we omit
        // `moveHistory` (which grows to ~300 string[][] boards on 13x13/19x19) from worker IPC payloads!
        const jobs = this.workers.map((_, w) =>
            this._request(w, {
                type: 'search',
                boardStrings,
                moveHistory: null,
                komi,
                previousMove,
                opponentPassed,
                timeBudgetMs,
                maxIterations,
                color,
                candidates: prep.candidates,
                rootTasks: plan.tasks ? plan.tasks[w] : null,
                workerIndex: w,
                turnSeed,
            }, [], timeoutMs).catch(() => null)
        );

        const workerResults = await Promise.all(jobs);
        if (workerResults.every(r => r === null)) {
            this._replaceQuarantinedWorkers();
            const res = selectBestMove(boardStrings, { ...options, session: this._fallbackSession });
            return { ...res, workers: 1 };
        }

        // 5. Merge worker statistics & record winning subtree/lane owner for next turn's binary delta sync
        const merged = mergeParallelResults(workerResults, size, color, plan.ownerByMove);
        this._treeOwnerWorker = merged.defaultOwner;
        this._responseOwners = merged.responseOwners;
        this._lastChosenMove = merged.chosenMove;
        this._lastSize = size;
        this._lastColor = color;
        this._pendingSyncAfterOpp = true;

        return merged;
    }

    /**
     * Resets all worker sessions (call on new game or after a 2-move SnakeEyes cheat mutates the board).
     */
    async reset() {
        this._fallbackSession.reset();
        this._treeOwnerWorker = null;
        this._responseOwners = null;
        this._lastChosenMove = -2;
        this._pendingSyncAfterOpp = false;
        if (!this.workers.length) return;
        this._replaceQuarantinedWorkers();
        await Promise.all(this.workers.map((w, i) => {
            w._snapshotReady = false;
            return this._request(i, { type: 'reset' }).catch(() => null);
        }));
    }

    /**
     * Terminates all Web Workers and revokes the Blob URL (register in `ns.atExit(() => pool.terminate())`).
     */
    terminate() {
        this._disposed = true;
        while (this.workers.length > 0) {
            const w = this.workers.pop();
            try { w.terminate(); } catch { /* ignore */ }
        }
        if (this.blobUrl && typeof URL?.revokeObjectURL === 'function') {
            try { URL.revokeObjectURL(this.blobUrl); } catch { /* ignore */ }
            this.blobUrl = null;
        }
    }
}

function optionsHasExplicitThreads(pool) {
    return pool.desiredThreads > 0 && globalThis.navigator?.hardwareConcurrency == null;
}

function wrapNodeWorker(nw) {
    const wrapper = {
        onmessage: null,
        onerror: null,
        _snapshotReady: false,
        _quarantined: false,
        postMessage(data, transfer) {
            nw.postMessage(data, transfer);
        },
        terminate() {
            return nw.terminate();
        },
    };
    nw.on('message', (data) => {
        if (wrapper.onmessage) wrapper.onmessage({ data });
    });
    nw.on('error', (error) => {
        if (wrapper.onerror) wrapper.onerror({ error, message: error?.message });
    });
    return wrapper;
}
