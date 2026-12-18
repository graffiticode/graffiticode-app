// GET /api/form/<id>?token=: a task's form view, for links that open it
// outside a console page.
//
// It used to redirect the browser to the api's /form, so the View then loaded,
// recompiled and signed from the browser with no frontend identity: under a
// strict api (I6) an L0176 preview opened this way is never system-signed.
// It now opens through this console's attesting relay, as every console
// preview does (pages/api/view/form.ts, core lib/attested-view.ts), with this
// console as the View's `?origin=` so the View (l0000-view >= 0.6.2) and the
// L0176 Form (l0176-view >= 0.1.1) load, recompile and sign through it.
//
// Only while this console attests itself (GC_API_ATTESTATION=on). Off, it
// redirects to the api's /form as it always did, so the View gets the api's
// own /data, with its generation and generations, as its `url`.
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import { getBaseUrlForApi } from "@graffiticode-app/core/lib/api";
import { attestedFormRedirect, attestedViewsEnabled } from "@graffiticode-app/core/lib/attested-view";
import { relayOrigin } from "@graffiticode-app/core/lib/relay-origin";
import { isNonEmptyString } from "../../../utils";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).end();
    return;
  }
  const { token, id } = req.query;
  if (!isNonEmptyString(id)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(400).send("must provide a task id");
    return;
  }
  try {
    if (!attestedViewsEnabled()) {
      const qs = new URLSearchParams();
      qs.set("id", id);
      if (isNonEmptyString(token)) qs.set("access_token", token);
      res.setHeader("Cache-Control", "no-store");
      res.redirect(`${getBaseUrlForApi()}/form?${qs.toString()}`);
      return;
    }
    const consoleUrl = relayOrigin({ canonical: installationHosts().console, requestHost: req.headers.host });
    const answer = await attestedFormRedirect({
      query: {
        id,
        origin: new URL(consoleUrl).origin,
        ...(isNonEmptyString(token) ? { access_token: token } : {}),
      },
      consoleUrl,
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ status: "error", error: { code: 502, message: "the view could not be opened" }, data: null });
  }
}
