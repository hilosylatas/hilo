import { loadConfig } from "./config.ts";
import { type LogEntry, Relay } from "./relay.ts";

const config = loadConfig();
const log = (entry: LogEntry) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

const relay = new Relay({ ...config, log });
relay.publicServer.listen(config.publicPort);
relay.macServer.listen(config.macPort);
log({ event: "started", hosts: config.routes.size });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => relay.close());
}
