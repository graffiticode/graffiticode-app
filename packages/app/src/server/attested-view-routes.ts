// I4: the app's attesting relay for its previews (core lib/attested-view.ts),
// as App Router handlers: the app opens its previews (components/FormHarness)
// through itself, so the View's loads and recompiles reach the api with the
// app's identity, never a service token in the browser.
import { NextRequest, NextResponse } from "next/server";
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import {
  attestedCompile, attestedData, attestedFormRedirect, attestedSign, readBounded,
  ATTESTED_COMPILE_CORS, ATTESTED_COMPILE_LIMIT_BYTES, ATTESTED_SIGN_CORS, ATTESTED_SIGN_LIMIT_BYTES,
  ATTESTED_VIEW_CORS, type RelayAnswer,
} from "@graffiticode-app/core/lib/attested-view";
import { relayOrigin } from "@graffiticode-app/core/lib/relay-origin";

const queryOf = (req: NextRequest) => {
  const query: Record<string, string | string[]> = {};
  for (const name of new Set(req.nextUrl.searchParams.keys())) {
    const all = req.nextUrl.searchParams.getAll(name);
    query[name] = all.length > 1 ? all : all[0];
  }
  return query;
};

const answer = ({ status, headers, body }: RelayAnswer, extra: Record<string, string> = {}) =>
  new NextResponse(status === 204 || body === "" ? null : body, { status, headers: { ...extra, ...headers } });

const failed = (message: string, extra: Record<string, string> = {}) =>
  NextResponse.json({ status: "error", error: { code: 502, message }, data: null }, { status: 502, headers: { ...extra, "Cache-Control": "no-store" } });

const authorizationOf = (req: NextRequest) => req.headers.get("authorization") ?? undefined;

export async function formGET(req: NextRequest) {
  try {
    return answer(await attestedFormRedirect({ query: queryOf(req), consoleUrl: relayOrigin({ canonical: installationHosts().app, requestHost: req.headers.get("host") }), authorization: authorizationOf(req) }));
  } catch {
    return failed("the view could not be opened");
  }
}

export async function dataGET(req: NextRequest) {
  try {
    return answer(await attestedData({ query: queryOf(req), authorization: authorizationOf(req) }), ATTESTED_VIEW_CORS);
  } catch {
    return failed("the view's data could not be read", ATTESTED_VIEW_CORS);
  }
}

export const dataOPTIONS = () => new NextResponse(null, { status: 204, headers: ATTESTED_VIEW_CORS });

// The body, read only up to `limit` (core readBounded): null as soon as it
// passes it, declared Content-Length or not (a chunked body included), and
// the stream is then cancelled, never read further.
const boundedBody = async (req: NextRequest, limit: number): Promise<string | null> => {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > limit) {
    await req.body?.cancel().catch(() => {});
    return null;
  }
  if (!req.body) return "";
  return readBounded(req.body as unknown as AsyncIterable<Uint8Array>, limit);
};

const tooLarge = (message: string, cors: Record<string, string>) =>
  NextResponse.json({ status: "error", error: { code: 413, message }, data: null }, { status: 413, headers: { ...cors, "Cache-Control": "no-store", Connection: "close" } });

export async function compilePOST(req: NextRequest) {
  try {
    const rawBody = await boundedBody(req, ATTESTED_COMPILE_LIMIT_BYTES);
    if (rawBody === null) return tooLarge("the recompile is too large", ATTESTED_COMPILE_CORS);
    return answer(await attestedCompile({
      rawBody,
      contentType: req.headers.get("content-type") ?? undefined,
      authorization: authorizationOf(req),
      storageType: req.headers.get("x-graffiticode-storage-type") ?? undefined,
    }), ATTESTED_COMPILE_CORS);
  } catch {
    return failed("the recompile could not be sent", ATTESTED_COMPILE_CORS);
  }
}

export const compileOPTIONS = () => new NextResponse(null, { status: 204, headers: ATTESTED_COMPILE_CORS });

// L0176's Form signing an activity (l0176-view sign.ts), to the api's
// stateless POST /preview/sign, attested (core attestedSign).
export async function signPOST(req: NextRequest) {
  try {
    const rawBody = await boundedBody(req, ATTESTED_SIGN_LIMIT_BYTES);
    if (rawBody === null) return tooLarge("the activity is too large", ATTESTED_SIGN_CORS);
    return answer(await attestedSign({
      rawBody,
      contentType: req.headers.get("content-type") ?? undefined,
      authorization: authorizationOf(req),
    }), ATTESTED_SIGN_CORS);
  } catch {
    return failed("the activity could not be signed", ATTESTED_SIGN_CORS);
  }
}

export const signOPTIONS = () => new NextResponse(null, { status: 204, headers: ATTESTED_SIGN_CORS });
