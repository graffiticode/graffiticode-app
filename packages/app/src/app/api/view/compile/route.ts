import { compilePOST, compileOPTIONS } from "@/server/attested-view-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = compilePOST;
export const OPTIONS = compileOPTIONS;
