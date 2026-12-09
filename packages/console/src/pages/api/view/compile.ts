// I4: a preview's recompile after an edit, through this server's attestation
// (core lib/attested-view.ts). The View, on the language's origin, posts here
// when it was opened through /api/view/form (l0000-view >= 0.6.2).
import { attestedCompile, ATTESTED_COMPILE_CORS, ATTESTED_COMPILE_LIMIT_BYTES } from "@graffiticode-app/core/lib/attested-view";

// The body is read raw, so its size is checked before it is parsed.
export const config = { api: { bodyParser: false } };

const readBody = (req, limit: number): Promise<string | null> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let size = 0;
  // Past the limit nothing more is kept; the rest is read and dropped, so the
  // 413 reaches the caller (Cloud Run bounds a request's size).
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  });
  req.on("end", () => resolve(size > limit ? null : Buffer.concat(chunks).toString("utf8")));
  req.on("error", reject);
});

export default async function handler(req, res) {
  for (const [name, value] of Object.entries(ATTESTED_COMPILE_CORS)) res.setHeader(name, value);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).end();
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  try {
    const rawBody = await readBody(req, ATTESTED_COMPILE_LIMIT_BYTES);
    if (rawBody === null) {
      res.status(413).json({ status: "error", error: { code: 413, message: "the recompile is too large" }, data: null });
      return;
    }
    const header = name => (typeof req.headers[name] === "string" ? req.headers[name] : undefined);
    const answer = await attestedCompile({
      rawBody,
      contentType: header("content-type"),
      authorization: header("authorization"),
      storageType: header("x-graffiticode-storage-type"),
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.status(502).json({ status: "error", error: { code: 502, message: "the recompile could not be sent" }, data: null });
  }
}
