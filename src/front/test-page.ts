import type { RequestListener } from "node:http";

/** Proves the path works. Phase 2 replaces this. */
export const testPage: RequestListener = (request, response) => {
  request.resume();
  const found = request.url === "/" && request.method === "GET";
  response.writeHead(found ? 200 : 404, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(found ? "Hello from the Mac.\n" : "Not found\n");
};
