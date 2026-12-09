// I4 relays (pages/api/view/compile.ts, sign.ts): a request body read only up
// to a limit. Reading stops as soon as the running total passes it, before
// anything past it is kept: a chunked body with no Content-Length is held to
// the same limit as a declared one. The caller answers 413 with
// `refuseOversized`, which closes the connection once the answer is sent, so
// the rest of the body is never read.
import type { IncomingMessage, ServerResponse } from "node:http";

export function readBoundedRequest(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        req.off("data", onData);
        req.off("end", onEnd);
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => resolve(Buffer.concat(chunks).toString("utf8"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", reject);
  });
}

// 413, then the connection closed: the unread rest of the body is dropped
// with it rather than read.
export function refuseOversized(req: IncomingMessage, res: ServerResponse & { status: (code: number) => any }, message: string) {
  res.setHeader("Connection", "close");
  res.on("finish", () => req.socket?.destroy());
  res.status(413).json({ status: "error", error: { code: 413, message }, data: null });
}
