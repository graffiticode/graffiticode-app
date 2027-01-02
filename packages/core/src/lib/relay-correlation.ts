// B1 correlation (I4 attestation evidence; the B1 proposal and its addendum,
// 2026-12-30). A relay that opts in (attested-view.ts, `correlation`) answers
// each browser request with a fresh relay key R (X-Graffiticode-Relay-Id, set
// by the page) and sends each api attempt a fresh attempt key A
// (X-Graffiticode-Attempt-Id), which the api logs beside its own request id
// (graffiticode packages/api/src/request-lifecycle.js). For each attempt it
// writes one line, once the api's answer has been read to its end or failed:
//
//   { event: "relay-attempt", relay, attempt, route: "form" | "data",
//     identity: "attached" | "absent", apiRequestId,
//     status: "2xx" | "3xx" | "4xx" | "5xx" | "none",
//     outcome: "relayed" | "api-refused" | "redirect-refused" | "origin-refused"
//              | "network" | "timeout" | "body-failed" }
//
// One attempt is one HTTP request to the api's origin: the request is checked
// to be for exactly that origin before A is added, and it never follows a
// redirect (`redirect: "manual"`), so A reaches no other origin and no hop is
// unobserved. There is no retry here. Keys are 16 random bytes, base64url; if
// one cannot be made there is no correlation (the label "none"), never a
// fallback value, and the request still goes. Keys are evidence only: they
// authorize nothing, and a logging failure is never the request's failure.
import { randomBytes } from "node:crypto";
import { coreConfig } from "../config.js";
import { CALLER_IDENTITY_HEADER } from "./api-identity.js";

export const RELAY_ID_HEADER = "X-Graffiticode-Relay-Id";
export const ATTEMPT_ID_HEADER = "X-Graffiticode-Attempt-Id";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RelayRoute = "form" | "data";
export type Correlation = { relay: string | null };
export type RelayAttemptOutcome = "relayed" | "api-refused" | "redirect-refused" | "origin-refused" | "network" | "timeout" | "body-failed";
export type RelayAttemptLine = {
  event: "relay-attempt";
  relay: string;
  attempt: string;
  route: RelayRoute;
  identity: "attached" | "absent";
  apiRequestId: string;
  status: string;
  outcome: RelayAttemptOutcome;
};

let randomSource: (size: number) => Buffer = randomBytes;
let writeLine: (line: string) => void = line => console.log(line);

// Tests only: the random source and the log.
export function setCorrelationForTest({ random, log }: { random?: (size: number) => Buffer; log?: (line: string) => void } = {}) {
  randomSource = random ?? randomBytes;
  writeLine = log ?? (line => console.log(line));
}

// A fresh key, or null if none can be made.
export function newCorrelationKey(): string | null {
  try {
    const bytes = randomSource(16);
    if (!Buffer.isBuffer(bytes) || bytes.length !== 16) return null;
    return bytes.toString("base64url");
  } catch {
    return null;
  }
}

const statusClass = (code: number): string =>
  (Number.isInteger(code) && code >= 200 && code <= 599 ? `${Math.floor(code / 100)}xx` : "none");

const requestIdLabel = (value: string | null): string => {
  if (value === null) return "none";
  return UUID_RE.test(value) ? value : "malformed";
};

const hasCallerIdentity = (headers: Record<string, string>): boolean =>
  Object.keys(headers).some(name => name.toLowerCase() === CALLER_IDENTITY_HEADER.toLowerCase());

const log = (line: RelayAttemptLine) => {
  try {
    writeLine(JSON.stringify(line));
  } catch {
    // A logging failure is not the request's failure.
  }
};

export type CorrelatedAnswer =
  | { kind: "answered"; res: Response; body: string }
  | { kind: "redirect-refused" }
  | { kind: "origin-refused" };

// One correlated attempt at the api: `url` must be on the api's origin.
// `expectRedirect` is the form relay's (its 3xx is the expected answer); any
// other 3xx is refused, unfollowed. A transport failure or a failed body read
// is thrown, after its line is written, as an uncorrelated relay's would be.
export async function correlatedApiFetch({ url, headers, route, correlation, expectRedirect }: {
  url: string;
  headers: Record<string, string>;
  route: RelayRoute;
  correlation: Correlation;
  expectRedirect: boolean;
}): Promise<CorrelatedAnswer> {
  const attempt = newCorrelationKey();
  const base = {
    event: "relay-attempt" as const,
    relay: correlation.relay ?? "none",
    attempt: attempt ?? "none",
    route,
    identity: hasCallerIdentity(headers) ? "attached" as const : "absent" as const,
  };
  let target: URL | null = null;
  try {
    target = new URL(url);
  } catch {
    target = null;
  }
  if (!target || target.origin !== new URL(coreConfig().apiUrl).origin) {
    log({ ...base, apiRequestId: "none", status: "none", outcome: "origin-refused" });
    return { kind: "origin-refused" };
  }
  // Only this relay sets the attempt key: any value already given is dropped.
  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== ATTEMPT_ID_HEADER.toLowerCase()) sent[name] = value;
  }
  if (attempt) sent[ATTEMPT_ID_HEADER] = attempt;
  let res: Response;
  try {
    res = await fetch(target, { headers: sent, redirect: "manual", cache: "no-store" });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    log({ ...base, apiRequestId: "none", status: "none", outcome: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" });
    throw err;
  }
  const answered = { ...base, apiRequestId: requestIdLabel(res.headers.get("x-request-id")), status: statusClass(res.status) };
  const redirect = res.status >= 300 && res.status < 400;
  if (redirect && !expectRedirect) {
    await res.body?.cancel().catch(() => {});
    log({ ...answered, outcome: "redirect-refused" });
    return { kind: "redirect-refused" };
  }
  let body: string;
  try {
    body = await res.text();
  } catch (err) {
    log({ ...answered, outcome: "body-failed" });
    throw err;
  }
  log({ ...answered, outcome: res.ok || redirect ? "relayed" : "api-refused" });
  return { kind: "answered", res, body };
}
