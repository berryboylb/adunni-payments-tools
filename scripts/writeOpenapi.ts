// npm run openapi                      -> openapi.json for the deployed Worker (the file imported into Chord)
// npm run openapi -- http://localhost:8787   -> for another host, e.g. local dev
import { writeFileSync } from "node:fs";
import app from "../src/index";
import { openApiDocument } from "../src/openapi";

/** Where `npm run deploy` publishes this Worker. */
const DEPLOYED_URL = "https://adunni-payments-tools.phemmynesce4life.workers.dev";

const serverUrl = (process.argv[2] ?? DEPLOYED_URL).replace(/\/+$/, "");
writeFileSync("openapi.json", `${JSON.stringify(openApiDocument(app, serverUrl), null, 2)}\n`);
console.log(`Wrote openapi.json for ${serverUrl}`);
