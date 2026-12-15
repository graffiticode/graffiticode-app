// Public pricing page. An API route rather than a page under src/pages/:
// _app.tsx renders nothing until the browser has loaded the installation's
// configuration and wraps routes in AuthWrapper, so a page there would reach
// crawlers and signed-out visitors as a spinner. next.config.mjs rewrites
// /pricing here. The HTML is built from the installation's billing plans on
// each request (src/lib/pricing-page.ts).
import type { NextApiRequest, NextApiResponse } from "next";
import { buildPublicConfig } from "@graffiticode-app/core/profile/public-config-server";
import { withInstallation } from "../../lib/with-installation";
import { renderPricingPage } from "../../lib/pricing-page";

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return res.status(405).send("Method not allowed");
  }
  let html: string;
  try {
    html = renderPricingPage(buildPublicConfig());
  } catch (err) {
    console.error(`[installation] ${(err as Error).message}`);
    return res.status(503).send("Pricing is unavailable right now.");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // Short cache so a plan change shows up within minutes.
  res.setHeader("Cache-Control", "public, max-age=300");
  return res.status(200).send(html);
}

export default withInstallation(handler);
