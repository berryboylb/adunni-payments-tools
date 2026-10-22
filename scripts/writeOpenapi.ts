// npm run openapi -- https://<worker>.workers.dev
// Writes openapi.json (the file imported into Chord) with the given server URL.
import { writeFileSync } from "node:fs";
import app from "../src/index";
import { openApiDocument } from "../src/openapi";

const serverUrl = process.argv[2] ?? "http://localhost:8787";
if (!process.argv[2]) console.warn(`No URL given; using ${serverUrl}. Pass the deployed Worker URL before importing into Chord.`);

writeFileSync("openapi.json", `${JSON.stringify(openApiDocument(app, serverUrl.replace(/\/+$/, "")), null, 2)}\n`);
console.log(`Wrote openapi.json for ${serverUrl}`);
