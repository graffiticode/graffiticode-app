// The graffiticode api's REAL continuation routes and store (fixtures/c4-api: a test-only
// snapshot of graffiticode at 2d80020b, files and checksums in its MANIFEST.json), served on
// loopback over the Firestore emulator in a project of its own, separate from the console's.
// Only the external identity services are stubbed: Google's ID-token verifier (the calling
// service's X-Caller-Identity) and the auth service's validateToken (the respondent's Bearer
// token). The transactions, refusals and response envelopes are the api's own code.
//
// Refuses to start unless the emulator host is loopback and both projects are demo-* projects,
// and unless every snapshot file matches its recorded checksum.

import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/c4-api");
export const API_PROJECT = "demo-c4-api";
export const AUDIENCE = "urn:graffiticode:continuations:test";
export const CONSOLE_SA = "console-run@graffiticode-app.iam.gserviceaccount.com";
export const RECOVERY_SA = "recovery-run@graffiticode-app.iam.gserviceaccount.com";

// A stubbed Google ID token: `svc|<email>|<audience>`.
export const serviceToken = (email: string, audience = AUDIENCE) => `svc|${email}|${audience}`;
// A stubbed Graffiticode access token for a uid.
export const accessToken = (uid: string) => `user:${uid}`;

export const assertLoopbackEmulator = (projects: string[]) => {
  const host = process.env.FIRESTORE_EMULATOR_HOST ?? "";
  const hostname = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0];
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) {
    throw new Error(`c4-api: FIRESTORE_EMULATOR_HOST must be a loopback emulator, not ${JSON.stringify(host)}`);
  }
  for (const p of projects) if (!/^demo-/.test(p)) throw new Error(`c4-api: ${p} is not a demo project`);
};

export const verifySnapshot = () => {
  const manifest = JSON.parse(readFileSync(path.join(SNAPSHOT, "MANIFEST.json"), "utf8"));
  if (manifest.commit !== "2d80020b5b6e700f54848b9b64175669e45caa0d") throw new Error("c4-api: snapshot is not pinned to 2d80020b");
  for (const f of manifest.files) {
    const bytes = readFileSync(path.join(SNAPSHOT, f.path));
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== f.sha256 || bytes.length !== f.bytes) throw new Error(`c4-api: ${f.path} differs from its recorded checksum`);
  }
  return manifest;
};

// The api imports its shared failure table as a package; the snapshot carries that file.
let hooked = false;
const hookCommon = () => {
  if (hooked) return;
  hooked = true;
  const target = pathToFileURL(path.join(SNAPSHOT, "packages/common/src/failures.ts")).href;
  const source = `export async function resolve(specifier, context, next) {
    if (specifier === "@graffiticode/common/failures") return { url: ${JSON.stringify(target)}, shortCircuit: true };
    return next(specifier, context);
  }`;
  register(`data:text/javascript,${encodeURIComponent(source)}`);
};

export type C4Api = {
  origin: string;
  db: FirebaseFirestore.Firestore;
  store: any;
  // Calls into the store's module, for checks against the api's own encoding.
  modules: { continuations: any; assignments: any };
  setBarrier(namespace: "production" | "canary", state: "open" | "closed"): Promise<void>;
  reset(): Promise<void>;
  stop(): Promise<void>;
};

export async function startC4Api({ freePlanUid, canarySessions = [], canaryPrincipals = [], callers, now }: {
  freePlanUid: string;
  canarySessions?: string[];
  canaryPrincipals?: unknown[];
  callers?: Map<string, string>;
  // The store's clock (operation and settlement createdAt), for tests that need old records.
  now?: () => number;
}): Promise<C4Api> {
  assertLoopbackEmulator([API_PROJECT, process.env.GCLOUD_PROJECT ?? "demo-baseline"]);
  verifySnapshot();
  hookCommon();
  const mod = (p: string) => import(pathToFileURL(path.join(SNAPSHOT, p)).href);
  const { admin } = await mod("packages/api/src/storage/firebase.js");
  const continuations = await mod("packages/api/src/continuations.js");
  const assignments = await mod("packages/api/src/assignments.js");
  const { buildContinuationRouter } = await mod("packages/api/src/routes/continuations.js");
  const { UnavailableError } = await mod("packages/api/src/errors/http.js");
  const express = (await import("express")).default;

  const app = admin.apps.find((a: any) => a?.name === "c4-api") ?? admin.initializeApp({ projectId: API_PROJECT }, "c4-api");
  const db: FirebaseFirestore.Firestore = app.firestore();
  const store = continuations.buildContinuationStore({ db, canarySessions, canaryPrincipals, ...(now ? { now } : {}) });

  // Google's verifier, stubbed: the token names its email and audience.
  const verifyIdToken = async (idToken: string, audience: string) => {
    const [kind, email, aud] = String(idToken).split("|");
    if (kind !== "svc") throw new Error("malformed token");
    if (aud !== audience) throw new Error("Wrong recipient, payload audience != requiredAudience");
    return { email, email_verified: true, aud };
  };
  // The auth service, stubbed.
  const validateToken = async (token: string) => {
    if (token === "auth-unavailable") throw new UnavailableError("auth unavailable");
    if (!token.startsWith("user:")) throw new Error("invalid token");
    return { uid: token.slice("user:".length) };
  };
  const router = buildContinuationRouter({
    store,
    verifyIdToken,
    audience: AUDIENCE,
    callers: callers ?? new Map([[CONSOLE_SA, "console"], [RECOVERY_SA, "recovery"]]),
    validateToken,
    freePlanUid,
    log: () => {},
  });
  const server = express();
  server.use("/internal/continuations", router);
  const listener = await new Promise<http.Server>(resolve => {
    const s = http.createServer(server);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = listener.address() as { port: number };
  const host = process.env.FIRESTORE_EMULATOR_HOST;

  return {
    origin: `http://127.0.0.1:${port}`,
    db,
    store,
    modules: { continuations, assignments },
    async setBarrier(namespace, state) {
      await db.doc(`${namespace === "canary" ? "canary-" : ""}l0182-continuation-barrier/state`).set({ state, epoch: Date.now() });
    },
    async reset() {
      await fetch(`http://${host}/emulator/v1/projects/${API_PROJECT}/databases/(default)/documents`, { method: "DELETE" });
    },
    async stop() {
      await new Promise(resolve => listener.close(resolve));
    },
  };
}
