// The access decision for an account with none stored, for MCP and OpenAPI
// (which hold no Stripe key): resolves it from Stripe and stores it, then
// answers with it. Called with the INTERNAL_API_KEY those services already
// carry. Answers only the decision ({ tier, reason, until, ... }), never
// subscription or customer details.
import type { NextApiRequest, NextApiResponse } from "next";
import { timingSafeEqual } from "node:crypto";
import { syncAccountFromStripe } from "@graffiticode-app/core/lib/subscription-sync";
import { readAccess } from "@graffiticode-app/core/lib/account-access";
import { withInstallation } from "../../../lib/with-installation";

const sameKey = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const key = process.env.INTERNAL_API_KEY || "";
  const given = req.headers["x-internal-api-key"];
  if (!key || typeof given !== "string" || !sameKey(given, key)) return res.status(401).json({ error: "Unauthorized" });
  const uid = req.body?.uid;
  if (typeof uid !== "string" || !uid || uid.length > 128 || uid.includes("/")) return res.status(400).json({ error: "uid required" });
  try {
    await syncAccountFromStripe(uid);
    return res.status(200).json({ access: await readAccess(uid) });
  } catch (err: any) {
    console.error(`[verify-access] could not verify: ${err?.message ?? err}`);
    return res.status(503).json({ error: "access_unverified" });
  }
}

export default withInstallation(handler);
