/** Explicit development command. Forward only the local HTTP port and keep ngrok's request inspector off so it does not retain copies of live speech. */
import { publicHttpsUrl } from "../src/config.ts";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

const file = existsSync(".env") ? parseEnv(readFileSync(".env", "utf8")) : {};
const port = Number(process.env.PORT ?? file.PORT ?? 3000);
const token = process.env.NGROK_AUTHTOKEN || file.NGROK_AUTHTOKEN;
const origin = process.env.PUBLIC_API_BASE_URL || file.PUBLIC_API_BASE_URL;
const local = resolve(".local/tools", process.platform === "win32" ? "ngrok.exe" : "ngrok");
const args = ["http", `http://127.0.0.1:${port}`, "--inspect=false"];
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
if (port === Number(process.env.CRM_PORT ?? file.CRM_PORT ?? 3100)) {
  throw new Error("Keep the CRM private. Set PORT and CRM_PORT to different ports.");
}
if (origin) {
  const url = publicHttpsUrl(origin);
  if (!url || url.href !== url.origin + "/") {
    throw new Error("Set PUBLIC_API_BASE_URL to an HTTPS origin without a path.");
  }
  args.push("--url", url.origin);
}

// Pass only the tunnel credential from .env. Never put it in command arguments.
const env = { ...process.env };
for (const name of Object.keys(env)) if (name.startsWith("RECALL_")) delete env[name];
if (token) env.NGROK_AUTHTOKEN = token;
const tunnel = spawn(existsSync(local) ? local : "ngrok", args, { env, stdio: "inherit" });
tunnel.on("error", () => {
  console.error("Cannot start ngrok. Install it on PATH or in .local/tools/.");
  process.exitCode = 1;
});
tunnel.on("exit", code => { process.exitCode = code ?? 0; });