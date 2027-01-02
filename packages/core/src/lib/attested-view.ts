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
import { installedProfile } from "../profile/current.js";
import { correlatedApiFetch, type Correlation } from "./relay-correlation.js";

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

// I4 compatibility (owner decisions 2026-12-18; graffiticode#537): the legacy
// renderers whose Views predate the relay, catalogued or not (catalog
// membership is not a reachability boundary). Their Views, served from outside
// this monorepo and not l0000-view, load and recompile from the browser at the
// api, and none is known to follow a rewritten `url`, so the relay could cost
// them their data, generations or recompiles. While identity leniency is on
// (I4), their previews keep the direct path they had before the relay: the form
// is still fetched here, attested, but the api's redirect is passed on
// unrewritten, so the View gets the api's own /data, with every generation and
// generations value the api put on it.
//
// A Graffiticode policy, not a general one: it applies only to the Graffiticode
// installation (no installation profile, which is its built-in behavior, or a
// profile whose installation id is "graffiticode"). Every other installation
// relays every View unless its own exception is separately reviewed.
//
// Matched by exact origin, as the server resolves the renderer: the origin the
// api's own /form redirect names (after its overrides and generation switches,
// so an L0158 item renders in L0176's View, which follows the relay). The `lang`
// a client sends selects nothing; no other language, host, candidate tag or
// lookalike is exempt, and there is no wildcard. L0165, L0167 and L0168 are
// served from the Cloud Run hosts graffiticode packages/api/config/config.json
// names for them (reviewed 2026-12-18); recheck them before a flip. Retiring an
// entry (a View that follows the relay, or the language's retirement) is a
// reviewed change to this table. I6 (strict identity) and a second
// installation need these direct callers resolved first.
export const GRAFFITICODE_INSTALLATION_ID = "graffiticode";
export const LEGACY_DIRECT_RENDERERS: Readonly<Record<string, string>> = Object.freeze({
  // Catalogued (approved first).
  "0152": "https://l0152.graffiticode.org",
  "0153": "https://l0153.graffiticode.org",
  "0154": "https://l0154.graffiticode.org",
  "0159": "https://l0159.graffiticode.org",
  "0166": "https://l0166.graffiticode.org",
  "0169": "https://l0169.graffiticode.org",
  "0170": "https://l0170.graffiticode.org",
  "0171": "https://l0171.graffiticode.org",
  "0172": "https://l0172.graffiticode.org",
  "0173": "https://l0173.graffiticode.org",
  // Uncatalogued, still reachable (approved with the review of 5267db12).
  "0001": "https://l0001.graffiticode.org",
  "0002": "https://l0002.graffiticode.org",
  "0011": "https://l0011.graffiticode.org",
  "0012": "https://l0012.graffiticode.org",
  "0137": "https://l0137.graffiticode.org",
  "0151": "https://l0151.graffiticode.org",
  "0157": "https://l0157.graffiticode.org",
  "0161": "https://l0161.graffiticode.org",
  "0165": "https://l0165-656973052505.us-central1.run.app",
  "0167": "https://l0167-656973052505.us-central1.run.app",
  "0168": "https://l0168-656973052505.us-central1.run.app",
});

const currentInstallationId = (): string => installedProfile()?.profile.installation.id ?? GRAFFITICODE_INSTALLATION_ID;

// The legacy renderer (its id) whose /form `form` is, for the Graffiticode
// installation; null for every other URL, and always for another installation.
export function legacyDirectRenderer(form: URL, installationId: string = currentInstallationId()): string | null {
  if (installationId !== GRAFFITICODE_INSTALLATION_ID) return null;
  if (form.pathname !== "/form") return null;
  for (const [id, origin] of Object.entries(LEGACY_DIRECT_RENDERERS)) {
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
// `?origin=`. `correlation` (B1, relay-correlation.ts), when given, sends the
// api attempt with its own attempt key and writes its relay-attempt line;
// without it the relay is exactly as before.
export async function attestedFormRedirect({ query, consoleUrl, authorization, correlation }: {
  query: Query;
  consoleUrl: string;
  authorization?: string;
  correlation?: Correlation;
}): Promise<RelayAnswer> {
  const params = pick(query, FORM_PARAMS);
  if (!params) return refusal(400, "repeated parameter");
  if (!params.get("id")) return refusal(400, "a view needs an id");
  if (!attestedViewsEnabled()) {
    // Off: the api's own /form, as the browser opened it before the relay.
    return { status: 302, headers: { Location: `${coreConfig().apiUrl}/form?${params.toString()}`, "Cache-Control": "no-store" }, body: "" };
  }
  const formUrl = `${coreConfig().apiUrl}/form?${params.toString()}`;
  const formHeaders = await withApiIdentity(authorization ? { Authorization: authorization } : {}, { path: "/form" });
  let res: Response;
  let refusalBody: string | null = null;
  if (correlation) {
    const answer = await correlatedApiFetch({ url: formUrl, headers: formHeaders, route: "form", correlation, expectRedirect: true });
    if (answer.kind !== "answered") return refusal(502, "the view could not be opened");
    res = answer.res;
    refusalBody = answer.body;
  } else {
    res = await fetch(formUrl, {
      headers: formHeaders,
      redirect: "manual",
      cache: "no-store",
    });
  }
  if (res.status < 300 || res.status >= 400) {
    // The api's refusal, as it gave it.
    return { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json", "Cache-Control": "no-store" }, body: refusalBody ?? await res.text() };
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
// With `correlation` (B1) the api's answer is never followed: a redirect is
// refused (502), not relayed, so the attempt key reaches no other origin.
// Without it the relay is exactly as before.
export async function attestedData({ query, authorization, correlation }: {
  query: Query;
  authorization?: string;
  correlation?: Correlation;
}): Promise<RelayAnswer> {
  const params = pick(query, DATA_PARAMS);
  if (!params) return refusal(400, "repeated parameter");
  if (!params.get("id")) return refusal(400, "a view needs an id");
  if (correlation) {
    const answer = await correlatedApiFetch({
      url: `${coreConfig().apiUrl}/data?${params.toString()}`,
      headers: await withApiIdentity(authorization ? { Authorization: authorization } : {}, { path: "/data" }),
      route: "data",
      correlation,
      expectRedirect: false,
    });
    if (answer.kind === "redirect-refused") return refusal(502, "the api's data answer was a redirect");
    if (answer.kind !== "answered") return refusal(502, "the view's data could not be read");
    return relayedText(answer.res, answer.body);
  }
  const res = await fetch(`${coreConfig().apiUrl}/data?${params.toString()}`, {
    headers: await withApiIdentity(authorization ? { Authorization: authorization } : {}, { path: "/data" }),
    cache: "no-store",
  });
  return relayed(res);
}

// The api's answer, relayed: its status, type and Retry-After, never kept by
// anything between (a read through a connection is the user's own, and a
// preview's signature is short-lived).
const relayed = async (res: Response): Promise<RelayAnswer> => relayedText(res, await res.text());

// The same, for an answer whose body has been read.
const relayedText = (res: Response, body: string): RelayAnswer => {
  const headers: Record<string, string> = {
    "Content-Type": res.headers.get("content-type") ?? "application/json",
    "Cache-Control": "no-store",
  };
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) headers["Retry-After"] = retryAfter;
  return { status: res.status, headers, body };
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
