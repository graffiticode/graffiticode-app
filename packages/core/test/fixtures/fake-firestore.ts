// An in-memory stand-in for the parts of Firestore the access resolver uses:
// documents with dotted-path updates, transactions (run inline), single-field
// where/orderBy/limit/startAfter queries, and the three FieldValue sentinels.
type Doc = Record<string, any>;

const OP = Symbol("fieldValueOp");
export const FakeFieldValue = {
  arrayUnion: (...xs: any[]) => ({ [OP]: "union", xs }),
  arrayRemove: (...xs: any[]) => ({ [OP]: "remove", xs }),
  delete: () => ({ [OP]: "delete" }),
};

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

function getPath(obj: Doc, path: string): any {
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj as any);
}

function setPath(obj: Doc, path: string, value: any) {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = (o[k] ??= {});
  const last = keys[keys.length - 1];
  const op = value && typeof value === "object" ? value[OP] : undefined;
  if (op === "delete") delete o[last];
  else if (op === "union") o[last] = [...(o[last] ?? []), ...value.xs.filter((x: any) => !(o[last] ?? []).includes(x))];
  else if (op === "remove") o[last] = (o[last] ?? []).filter((x: any) => !value.xs.includes(x));
  else o[last] = clone(value);
}

function merge(target: Doc, src: Doc) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === "object" && !Array.isArray(v) && !(OP in v) && target[k] && typeof target[k] === "object") merge(target[k], v);
    else setPath(target, k, v);
  }
}

export class FakeFirestore {
  data = new Map<string, Map<string, Doc>>();
  writes = 0;

  coll(name: string) {
    if (!this.data.has(name)) this.data.set(name, new Map());
    return this.data.get(name)!;
  }
  /** Seed or read a document directly. */
  put(collection: string, id: string, doc: Doc) { this.coll(collection).set(id, clone(doc)); }
  read(collection: string, id: string): Doc | undefined { return clone(this.coll(collection).get(id)); }

  collection(name: string) { return new FakeQuery(this, name); }
  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: (ref: FakeDocRef) => ref.get(),
      update: (ref: FakeDocRef, u: Doc) => { ref.applyUpdate(u); },
      set: (ref: FakeDocRef, d: Doc, opts?: { merge?: boolean }) => { ref.applySet(d, opts); },
    };
    return fn(tx);
  }
}

class FakeDocRef {
  constructor(private db: FakeFirestore, private collection: string, readonly id: string) {}
  async get() {
    const d = this.db.coll(this.collection).get(this.id);
    return { id: this.id, exists: !!d, data: () => clone(d) };
  }
  applyUpdate(u: Doc) {
    const d = this.db.coll(this.collection).get(this.id);
    if (!d) throw new Error(`NOT_FOUND: ${this.collection}/${this.id}`);
    for (const [k, v] of Object.entries(u)) setPath(d, k, v);
    this.db.writes++;
  }
  applySet(doc: Doc, opts?: { merge?: boolean }) {
    const coll = this.db.coll(this.collection);
    if (!opts?.merge || !coll.has(this.id)) coll.set(this.id, {});
    merge(coll.get(this.id)!, doc);
    this.db.writes++;
  }
  async update(u: Doc) { this.applyUpdate(u); }
  async set(d: Doc, opts?: { merge?: boolean }) { this.applySet(d, opts); }
}

class FakeQuery {
  private filters: Array<[string, string, any]> = [];
  private order: string | null = null;
  private max = Infinity;
  private after: any = undefined;
  constructor(private db: FakeFirestore, private name: string) {}
  private copy() {
    const q = new FakeQuery(this.db, this.name);
    q.filters = [...this.filters]; q.order = this.order; q.max = this.max; q.after = this.after;
    return q;
  }
  doc(id: string) { return new FakeDocRef(this.db, this.name, id); }
  where(path: string, op: string, value: any) { const q = this.copy(); q.filters.push([path, op, value]); return q; }
  orderBy(path: string) { const q = this.copy(); q.order = path; return q; }
  limit(n: number) { const q = this.copy(); q.max = n; return q; }
  startAfter(v: any) { const q = this.copy(); q.after = v; return q; }
  async get() {
    const cmp: Record<string, (a: any, b: any) => boolean> = {
      "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "==": (a, b) => a === b,
    };
    let rows = [...this.db.coll(this.name).entries()].filter(([, d]) =>
      this.filters.every(([p, op, v]) => { const x = getPath(d, p); return x !== undefined && x !== null && cmp[op](x, v); }));
    const key = this.order ?? this.filters[0]?.[0];
    if (key) rows.sort(([, a], [, b]) => (getPath(a, key) < getPath(b, key) ? -1 : getPath(a, key) > getPath(b, key) ? 1 : 0));
    if (this.after !== undefined && key) rows = rows.filter(([, d]) => getPath(d, key) > this.after);
    rows = rows.slice(0, this.max);
    return { docs: rows.map(([id, d]) => ({ id, data: () => clone(d) })), size: rows.length };
  }
}
