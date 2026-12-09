import { signPOST, signOPTIONS } from "@/server/attested-view-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = signPOST;
export const OPTIONS = signOPTIONS;
