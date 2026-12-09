// I4: the app's attesting relay for its previews (core lib/attested-view.ts),
// as App Router handlers: the app opens its previews (components/FormHarness)
// through itself, so the View's loads and recompiles reach the api with the
// app's identity, never a service token in the browser.
import { NextRequest, NextResponse } from "next/server";
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import {
  attestedCompile, attestedData, attestedFormRedirect,
  ATTESTED_COMPILE_CORS, ATTESTED_COMPILE_LIMIT_BYTES, ATTESTED_VIEW_CORS, type RelayAnswer,
} from "@graffiticode-app/core/lib/attested-view";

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
    return answer(await attestedFormRedirect({ query: queryOf(req), consoleUrl: installationHosts().app, authorization: authorizationOf(req) }));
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

export async function compilePOST(req: NextRequest) {
  try {
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > ATTESTED_COMPILE_LIMIT_BYTES) {
      return NextResponse.json({ status: "error", error: { code: 413, message: "the recompile is too large" }, data: null }, { status: 413, headers: { ...ATTESTED_COMPILE_CORS, "Cache-Control": "no-store" } });
    }
    return answer(await attestedCompile({
      rawBody: await req.text(),
      contentType: req.headers.get("content-type") ?? undefined,
      authorization: authorizationOf(req),
      storageType: req.headers.get("x-graffiticode-storage-type") ?? undefined,
    }), ATTESTED_COMPILE_CORS);
  } catch {
    return failed("the recompile could not be sent", ATTESTED_COMPILE_CORS);
  }
}

export const compileOPTIONS = () => new NextResponse(null, { status: 204, headers: ATTESTED_COMPILE_CORS });
