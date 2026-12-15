import { gunzipSync } from "node:zlib";

/** The text of a request a fake platform received (`theme dev` sends its render body gzipped). */
export function bodyText(req, chunks) {
  const raw = Buffer.concat(chunks);
  return (req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
}
