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
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import { attestedFormRedirect } from "@graffiticode-app/core/lib/attested-view";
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
    const consoleUrl = installationHosts().console;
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
