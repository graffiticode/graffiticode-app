import { NextRequest, NextResponse } from "next/server";
import { getFirestore } from "@/server/db";
import { authFromRequest } from "@/server/request-auth";

export const runtime = "nodejs";

// Fields a user may set on their own users/{uid} doc, as in the console's
// user API (console/src/pages/api/user/[name].ts). Everything else (Stripe
// customer, subscription and access state, billing.comped, ...) is written only
// by the server paths that own it, so a PUT body can't forge a paid plan.
const SELF_EDITABLE = [
  "name",
  "notificationEmail",
  "notificationPhone",
  "notifyByEmail",
  "notifyByPhone",
  "profileImageUrl",
  "uid",
  "created",
] as const;

function pickEditable(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SELF_EDITABLE) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ uid: string }> }) {
  const { uid } = await params;
  const auth = await authFromRequest(req);
  if (!auth || auth.uid !== uid) {
    return new NextResponse(null, { status: 403 });
  }
  try {
    const db = getFirestore();
    const doc = await db.collection("users").doc(uid).get();
    if (!doc.exists) {
      return new NextResponse(null, { status: 404 });
    }
    return NextResponse.json(doc.data());
  } catch (err) {
    console.error("GET /api/user error:", err);
    return new NextResponse(null, { status: 400 });
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ uid: string }> }) {
  const { uid } = await params;
  const auth = await authFromRequest(req);
  if (!auth || auth.uid !== uid) {
    return new NextResponse(null, { status: 403 });
  }
  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return new NextResponse(null, { status: 400 });
    }
    const db = getFirestore();
    await db.collection("users").doc(uid).set(
      {
        ...pickEditable(body),
        updated: new Date().toISOString(),
      },
      { merge: true },
    );
    return new NextResponse(null, { status: 200 });
  } catch (err) {
    console.error("PUT /api/user error:", err);
    return new NextResponse(null, { status: 400 });
  }
}
