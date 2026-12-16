/**
 * Firestore stand-in: serialized transactions over a map (as the Admin SDK's
 * runTransaction behaves for these single-document updates), plus the small
 * query surface the reconcile queue uses and `add` for append-only logs.
 */
export function fakeFirestore() {
  const docs = new Map<string, any>();
  const added: Array<{ collection: string; value: any }> = [];
  let queue = Promise.resolve();
  const query = (c: string, filters: Array<[string, string, unknown]>, order: string | null, max: number) => ({
    where: (f: string, op: string, v: unknown) => query(c, [...filters, [f, op, v]], order, max),
    orderBy: (f: string) => query(c, filters, f, max),
    limit: (n: number) => query(c, filters, order, n),
    get: async () => {
      let rows = [...docs.entries()].filter(([k]) => k.startsWith(`${c}/`)).map(([k, v]) => ({ ...structuredClone(v), __id: k.slice(c.length + 1) }));
      for (const [f, op, v] of filters) {
        rows = rows.filter((r) => (op === '<=' ? r[f] <= (v as any) : op === '==' ? r[f] === v : true));
      }
      if (order) rows.sort((a, b) => a[order] - b[order]);
      return { docs: rows.slice(0, max).map(({ __id, ...r }) => ({ id: __id, data: () => r })), get empty() { return rows.length === 0; } };
    },
  });
  return {
    docs,
    added,
    collection: (c: string) => ({
      doc: (id: string) => {
        const path = `${c}/${id}`;
        return {
          path,
          // A plain (non-transactional) dotted-path update of an existing document.
          update: async (u: Record<string, any>) => {
            const base = docs.get(path);
            if (!base) throw new Error(`NOT_FOUND: ${path}`);
            for (const [p, v] of Object.entries(u)) {
              const keys = p.split('.');
              let o = base;
              for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
              o[keys[keys.length - 1]] = structuredClone(v);
            }
          },
        };
      },
      add: async (value: any) => { added.push({ collection: c, value }); return { id: `added_${added.length}` }; },
      where: (f: string, op: string, v: unknown) => query(c, [[f, op, v]], null, Infinity),
    }),
    runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = queue.then(async () => {
        const writes = new Map<string, any>();
        const tx = {
          get: async (ref: any) => ({ exists: docs.has(ref.path), data: () => structuredClone(docs.get(ref.path)) }),
          set: (ref: any, v: any) => { writes.set(ref.path, structuredClone(v)); },
          delete: (ref: any) => { writes.set(ref.path, undefined); },
          // Dotted-path update of an existing document (plain values only).
          update: (ref: any, u: Record<string, any>) => {
            const base = writes.has(ref.path) ? writes.get(ref.path) : structuredClone(docs.get(ref.path));
            if (!base) throw new Error(`NOT_FOUND: ${ref.path}`);
            for (const [path, v] of Object.entries(u)) {
              const keys = path.split('.');
              let o = base;
              for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
              o[keys[keys.length - 1]] = structuredClone(v);
            }
            writes.set(ref.path, base);
          },
        };
        const out = await fn(tx);
        for (const [k, v] of writes) { if (v === undefined) docs.delete(k); else docs.set(k, v); }
        return out;
      });
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}
