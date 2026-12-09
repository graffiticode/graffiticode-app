// I4: a protected view, opened in a browser, through this server's attestation.
//
// A view through a connection reads the user's stored result through Policy
// (the api's GET /data with `connection`). A browser has no service identity,
// so once the api runs strict (I6) it refuses that read (`caller-rejected`):
// no identity, no installation. The console therefore opens such a view
// through itself, and never hands a browser a service token:
//
//   browser  GET <console>/api/view/form?id&lang&connection[&origin][&access_token]
//   console  GET <api>/form (same query) with X-Caller-Identity, redirect: manual
//            → the language's /form URL, whose `url` names the api's /data;
//            that `url` is rewritten to <console>/api/view/data (same query)
//   browser  302 to the language's /form; its View (l0000-view >= 0.6.1,
//            lib/api.ts dataSourceFor) loads its data from `url` when `url` is
//            this relay on its `?origin=` host, for its id and connection:
//   view     GET <console>/api/view/data?id&connection[&generation][&generations],
//            the user's token as Authorization (CORS preflight: OPTIONS)
//   console  GET <api>/data (allowed parameters only) with X-Caller-Identity
//
// The user's own token still authorizes every read; the attestation only says
// which installation's frontend the request came through. Both routes relay
// only views through a connection, the one protected view a console browser
// opens; anything else keeps going to the api directly. Only the api's own
// /data is ever rewritten or fetched.
import { coreConfig } from "../config.js";
import { withApiIdentity } from "./api-identity.js";

export const ATTESTED_VIEW_FORM_PATH = "/api/view/form";
export const ATTESTED_VIEW_DATA_PATH = "/api/view/data";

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

// The console URL a view's data is loaded from, for the api's data URL `url`;
// null unless `url` is the api's own /data.
export function rewriteDataUrl(url: string, consoleUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== apiOrigin() || parsed.pathname !== "/data") return null;
  // The View sends the user's token as Authorization (l0000-view lib/api.ts);
  // it is never copied into the relay's URL.
  const params = new URLSearchParams();
  for (const [name, value] of parsed.searchParams) if (name !== "access_token") params.append(name, value);
  return `${new URL(consoleUrl).origin}${ATTESTED_VIEW_DATA_PATH}?${params.toString()}`;
}

// GET <console>/api/view/form: the redirect to the language's form, with its
// data URL pointing back at this server.
export async function attestedFormRedirect({ query, consoleUrl, authorization }: {
  query: Query;
  consoleUrl: string;
  authorization?: string;
}): Promise<RelayAnswer> {
  const params = pick(query, FORM_PARAMS);
  if (!params) return refusal(400, "repeated parameter");
  if (!params.get("id") || !params.get("connection")) return refusal(400, "a view through a connection needs id and connection");
  const res = await fetch(`${coreConfig().apiUrl}/form?${params.toString()}`, {
    headers: await withApiIdentity(authorization ? { Authorization: authorization } : {}),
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
  const data = rewriteDataUrl(target.searchParams.get("url") ?? "", consoleUrl);
  if (!data) return refusal(502, "the api's form named an unexpected data URL");
  target.searchParams.set("url", data);
  return { status: 302, headers: { Location: target.toString(), "Cache-Control": "no-store" }, body: "" };
}

// GET <console>/api/view/data: the api's /data for the view, attested.
export async function attestedData({ query, authorization }: {
  query: Query;
  authorization?: string;
}): Promise<RelayAnswer> {
  const params = pick(query, DATA_PARAMS);
  if (!params) return refusal(400, "repeated parameter");
  if (!params.get("id") || !params.get("connection")) return refusal(400, "a view through a connection needs id and connection");
  const res = await fetch(`${coreConfig().apiUrl}/data?${params.toString()}`, {
    headers: await withApiIdentity(authorization ? { Authorization: authorization } : {}),
    cache: "no-store",
  });
  const headers: Record<string, string> = {
    "Content-Type": res.headers.get("content-type") ?? "application/json",
    // A connection's read is the user's own: never kept by anything between.
    "Cache-Control": "no-store",
  };
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) headers["Retry-After"] = retryAfter;
  return { status: res.status, headers, body: await res.text() };
}

// The View runs on the language's origin: like the api, answer any origin,
// without credentials (the user's token is in the URL or Authorization).
export const ATTESTED_VIEW_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After",
};
