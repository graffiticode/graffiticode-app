// I4: a preview, opened in a browser, through this frontend's attestation.
//
// A browser has no service identity. Once the api runs strict (I6), every
// Policy call made for a request without one is refused (`caller-rejected`),
// and an L0176 compile without one goes to the language without the gateway's
// identity or an I3p preview context, so it is never system-signed. That
// covers a view through a connection (its read is Policy's), a system-signed
// preview's load and every recompile of it, and compiles that allocate
// through Policy. So a frontend (the console, the app) opens its previews
// through itself, and never hands a browser a service token:
//
//   browser  GET <frontend>/api/view/form?id&lang[&connection][&origin][&access_token]
//   frontend GET <api>/form (same query) with X-Caller-Identity, redirect: manual
//            → the language's /form URL, whose `url` names the api's /data;
//            that `url` is rewritten to <frontend>/api/view/data (same query,
//            the token removed)
//   browser  302 to the language's /form; its View (l0000-view >= 0.6.2,
//            lib/api.ts dataSourceFor) trusts `url` when it is this relay on
//            its `?origin=` host, for its id (and connection, if any):
//   view     GET <frontend>/api/view/data?id[&connection][&generation][&generations]
//   view     POST <frontend>/api/view/compile { id, data[, generation] }, each
//            recompile after an edit, the user's token as Authorization
//            (CORS preflight: OPTIONS)
//   form     POST <frontend>/api/view/sign { activity }, L0176's Form signing
//            an activity it resolved (l0176-view sign.ts), the user's token as
//            Authorization so the api's per-client signing limit keys the user,
//            not this frontend's address
//   frontend GET <api>/data, POST <api>/compile, POST <api>/preview/sign
//            (allowed parameters and fields only) with X-Caller-Identity
//
// The user's own token still authorizes every read and compile; the
// attestation only says which installation's frontend the request came
// through, which the api tells Policy (and, through the I3p preview context,
// L0176's system session). Only the api's own /data is ever rewritten, and
// only the api's /form, /data and /compile are fetched.
//
// Attestation off (GC_API_ATTESTATION unset, coreConfig().apiIdentity): the
// form relay is not a relay. It redirects the browser to the api's own /form
// with the same query, so the language's form gets the api's /data as its
// `url`, unrewritten, exactly as before the relay: the View loads, recompiles
// and signs from the browser at the api, and an older View (l0000-view 0.6.0,
// which reads `generation` and `generations` only from a `url` whose path is
// /data) keeps the item's compile store and immutability. The decision is
// the server's, made per request; browser code always opens
// /api/view/form. The data, compile and sign relays are reached only through
// a rewritten `url` or an attested View; called while off they pass the
// request on with no identity, which is what the browser at the api would do.
import { coreConfig } from "../config.js";
import { withApiIdentity } from "./api-identity.js";
import { installationHosts } from "../profile/runtime.js";
import { languageServerOrigin, type InstallationHosts } from "../profile/hosts.js";

export const ATTESTED_VIEW_FORM_PATH = "/api/view/form";
export const ATTESTED_VIEW_DATA_PATH = "/api/view/data";
export const ATTESTED_VIEW_COMPILE_PATH = "/api/view/compile";
export const ATTESTED_VIEW_SIGN_PATH = "/api/view/sign";

// Whether this server's previews open through its attesting relay: only when
// it attests itself to the api (GC_API_ATTESTATION=on). Read per request.
export const attestedViewsEnabled = (): boolean => coreConfig().apiIdentity.enabled;

// The api's own cap on POST /preview/sign (routes/preview.js
// PREVIEW_SIGN_LIMIT_BYTES): nothing larger could be signed.
export const ATTESTED_SIGN_LIMIT_BYTES = 256 * 1024;

// A recompile's body: the View's form state can be large (a sheet), well under
// the api's own limit.
export const ATTESTED_COMPILE_LIMIT_BYTES = 4 * 1024 * 1024;
const STORAGE_TYPES = new Set(["ephemeral", "persistent"]);

// What each relay passes on; everything else is dropped.
const FORM_PARAMS = ["id", "lang", "connection", "origin", "access_token"] as const;
const DATA_PARAMS = ["id", "connection", "access_token", "generation", "generations"] as const;

export type RelayAnswer = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

type Query = Record<string, string | string[] | undefined>;

const one = (value: string | string[] | undefined): string | undefined =>
  (Array.isArray(value) ? undefined : typeof value === "string" && value !== "" ? value : undefined);

const pick = (query: Query, names: readonly string[]): URLSearchParams | null => {
  const out = new URLSearchParams();
  for (const name of names) {
    const raw = query[name];
    // A repeated parameter is ambiguous: refuse it rather than choose.
    if (Array.isArray(raw)) return null;
    const value = one(raw);
    if (value !== undefined) out.set(name, value);
  }
  return out;
};

const refusal = (status: number, message: string): RelayAnswer => ({
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify({ status: "error", error: { code: status, message }, data: null }),
});

const apiOrigin = () => new URL(coreConfig().apiUrl).origin;

// The api's own /data, parsed; null for any other URL.
const apiDataUrl = (url: string): URL | null => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.origin === apiOrigin() && parsed.pathname === "/data" ? parsed : null;
};

// I4 compatibility (owner decision 2026-12-18; graffiticode#537): the legacy
// renderers whose Views predate the relay. Their Views (served from outside
// this monorepo, not l0000-view) load and recompile from the browser at the
// api, and none is known to follow a rewritten `url`, so the relay would cost
// them their data, generation or recompiles. While identity leniency is on
// (I4), their previews keep the direct path they had before the relay: the
// form is still fetched here, attested, but the api's redirect is passed on
// unrewritten, so the View gets the api's own /data, with every generation
// and generations value the api put on it.
//
// Exactly these languages, and only as the server resolves them: the renderer
// is the origin the api's own /form redirect names (after its overrides and
// generation switches, e.g. an L0158 item renders in L0176's View, which
// follows the relay), matched exactly against this installation's language
// server for each id. The `lang` a client sends selects nothing, and no other
// language, unknown host or lookalike is ever exempt. Retiring the exception
// (a View that follows the relay, or retirement) is a reviewed change to this
// list. I6 (strict identity) needs these direct callers resolved first.
export const LEGACY_DIRECT_RENDERERS = ["0152", "0153", "0154", "0159", "0166", "0169", "0170", "0171", "0172", "0173"] as const;

// The legacy renderer (its id) whose /form `form` is, on this installation's
// language servers; null for every other URL.
export function legacyDirectRenderer(form: URL, hosts: InstallationHosts = installationHosts()): string | null {
  if (form.pathname !== "/form") return null;
  for (const id of LEGACY_DIRECT_RENDERERS) {
    let origin: string;
    try {
      origin = new URL(languageServerOrigin(hosts, id)).origin;
    } catch {
      continue;
    }
    if (form.origin === origin) return id;
  }
  return null;
}

// The frontend URL a view's data is loaded from, for the api's data URL `url`;
// null unless `url` is the api's own /data.
export function rewriteDataUrl(url: string, consoleUrl: string): string | null {
  const parsed = apiDataUrl(url);
  if (!parsed) return null;
  // The View sends the user's token as Authorization (l0000-view lib/api.ts);
  // it is never copied into the relay's URL.
  const params = new URLSearchParams();
  for (const [name, value] of parsed.searchParams) if (name !== "access_token") params.append(name, value);
  return `${new URL(consoleUrl).origin}${ATTESTED_VIEW_DATA_PATH}?${params.toString()}`;
}

// GET <frontend>/api/view/form: the redirect to the language's form, with its
// data URL pointing back at this server. `consoleUrl` is this frontend's
// public origin (the console's, or the app's), which the View must see as its
// `?origin=`.
export async function attestedFormRedirect({ query, consoleUrl, authorization }: {
  query: Query;
  consoleUrl: string;
  authorization?: string;
}): Promise<RelayAnswer> {
  const params = pick(query, FORM_PARAMS);
  if (!params) return refusal(400, "repeated parameter");
  if (!params.get("id")) return refusal(400, "a view needs an id");
  if (!attestedViewsEnabled()) {
    // Off: the api's own /form, as the browser opened it before the relay.
    return { status: 302, headers: { Location: `${coreConfig().apiUrl}/form?${params.toString()}`, "Cache-Control": "no-store" }, body: "" };
  }
  const res = await fetch(`${coreConfig().apiUrl}/form?${params.toString()}`, {
    headers: await withApiIdentity(authorization ? { Authorization: authorization } : {}, { path: "/form" }),
    redirect: "manual",
    cache: "no-store",
  });
  if (res.status < 300 || res.status >= 400) {
    // The api's refusal, as it gave it.
    return { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json", "Cache-Control": "no-store" }, body: await res.text() };
  }
  const location = res.headers.get("location");
  let target: URL;
  try {
    target = new URL(location ?? "");
  } catch {
    return refusal(502, "the api named no form");
  }
  const legacy = legacyDirectRenderer(target);
  if (legacy) {
    // A legacy renderer: the api's redirect as it gave it (above), still only
    // when its data URL is the api's own /data.
    if (!apiDataUrl(target.searchParams.get("url") ?? "")) return refusal(502, "the api's form named an unexpected data URL");
    // Counted, so the direct path's use is visible until it is retired.
    console.log(JSON.stringify({ event: "attested-view", route: "form", outcome: "legacy-direct", renderer: `L${legacy}` }));
    return { status: 302, headers: { Location: target.toString(), "Cache-Control": "no-store" }, body: "" };
  }
  const data = rewriteDataUrl(target.searchParams.get("url") ?? "", consoleUrl);
  if (!data) return refusal(502, "the api's form named an unexpected data URL");
  target.searchParams.set("url", data);
  return { status: 302, headers: { Location: target.toString(), "Cache-Control": "no-store" }, body: "" };
}

// GET <frontend>/api/view/data: the api's /data for the view, attested.
export async function attestedData({ query, authorization }: {
  query: Query;
  authorization?: string;
}): Promise<RelayAnswer> {
  const params = pick(query, DATA_PARAMS);
  if (!params) return refusal(400, "repeated parameter");
  if (!params.get("id")) return refusal(400, "a view needs an id");
  const res = await fetch(`${coreConfig().apiUrl}/data?${params.toString()}`, {
    headers: await withApiIdentity(authorization ? { Authorization: authorization } : {}, { path: "/data" }),
    cache: "no-store",
  });
  return relayed(res);
}

// The api's answer, relayed: its status, type and Retry-After, never kept by
// anything between (a read through a connection is the user's own, and a
// preview's signature is short-lived).
const relayed = async (res: Response): Promise<RelayAnswer> => {
  const headers: Record<string, string> = {
    "Content-Type": res.headers.get("content-type") ?? "application/json",
    "Cache-Control": "no-store",
  };
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) headers["Retry-After"] = retryAfter;
  return { status: res.status, headers, body: await res.text() };
};

// POST <frontend>/api/view/compile: a View's recompile after an edit, to the
// api's POST /compile, attested. `rawBody` is the request's body as sent (its
// size is checked before it is parsed). Only { id, data, generation } pass:
// a recompile never runs through a connection (l0000-view view.tsx), and
// nothing else in the body is the View's.
export async function attestedCompile({ rawBody, contentType, authorization, storageType }: {
  rawBody: string;
  contentType?: string;
  authorization?: string;
  storageType?: string;
}): Promise<RelayAnswer> {
  if (!/^application\/json(\s*;|$)/i.test(contentType ?? "")) return refusal(415, "a recompile is JSON");
  if (Buffer.byteLength(rawBody, "utf8") > ATTESTED_COMPILE_LIMIT_BYTES) return refusal(413, "the recompile is too large");
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return refusal(400, "the recompile isn't JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.id !== "string" || !body.id) {
    return refusal(400, "a recompile needs an id");
  }
  if (body.data !== undefined && (body.data === null || typeof body.data !== "object")) return refusal(400, "a recompile's data is an object");
  if (body.generation !== undefined && typeof body.generation !== "string") return refusal(400, "a recompile's generation is a string");
  const forwarded = { id: body.id, data: body.data ?? {}, ...(body.generation ? { generation: body.generation } : {}) };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authorization) headers.Authorization = authorization;
  if (storageType && STORAGE_TYPES.has(storageType)) headers["x-graffiticode-storage-type"] = storageType;
  const res = await fetch(`${coreConfig().apiUrl}/compile`, {
    method: "POST",
    headers: await withApiIdentity(headers, { path: "/compile" }),
    body: JSON.stringify(forwarded),
    cache: "no-store",
  });
  return relayed(res);
}

// POST <frontend>/api/view/sign: L0176's Form signing an activity, to the
// api's stateless POST /preview/sign, attested. Stateless here too: nothing
// is kept, and only { activity: { type, data } } passes (the api reduces the
// activity to those and ignores everything else; its type and content are
// the api's and L0176's to check). The user's token goes as Authorization:
// the api never forwards it to L0176 (the signing compile has no user), but
// its per-client signing limit keys a verified user on its own bucket, so the
// users of this frontend don't share one (signing-limit.js).
export async function attestedSign({ rawBody, contentType, authorization }: {
  rawBody: string;
  contentType?: string;
  authorization?: string;
}): Promise<RelayAnswer> {
  if (!/^application\/json(\s*;|$)/i.test(contentType ?? "")) return refusal(415, "a signing request is JSON");
  if (Buffer.byteLength(rawBody, "utf8") > ATTESTED_SIGN_LIMIT_BYTES) return refusal(413, "the activity is too large");
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return refusal(400, "the signing request isn't JSON");
  }
  const activity = body && typeof body === "object" && !Array.isArray(body) ? body.activity : undefined;
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) return refusal(400, "activity must be an object");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authorization) headers.Authorization = authorization;
  const res = await fetch(`${coreConfig().apiUrl}/preview/sign`, {
    method: "POST",
    headers: await withApiIdentity(headers, { path: "/preview/sign" }),
    body: JSON.stringify({ activity: { type: activity.type, data: activity.data } }),
    cache: "no-store",
  });
  return relayed(res);
}

// A request body, read only up to `limit` bytes: null as soon as the running
// total passes it, and the source is then abandoned (a for-await loop left
// early cancels a web ReadableStream), so an oversized body (a chunked one
// with no Content-Length included) is never read, let alone kept, past the
// limit plus the chunk that crossed it.
export async function readBounded(source: AsyncIterable<Uint8Array | string>, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The View runs on the language's origin: like the api, answer any origin,
// without credentials (the user's token is in Authorization).
export const ATTESTED_VIEW_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After",
};

export const ATTESTED_SIGN_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After",
};

export const ATTESTED_COMPILE_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, x-graffiticode-storage-type",
  "Access-Control-Expose-Headers": "Retry-After",
};
