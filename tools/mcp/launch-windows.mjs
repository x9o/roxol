import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";

const host = "127.0.0.1";
const watchLauncher = process.argv.includes("--watch-launcher");
const shutdown = new AbortController();
const { signal } = shutdown;
const processes = [];
let stopping = false;
let tunnelLog = "";
let ngrokHost;

function stop() {
  stopping = true;
  shutdown.abort();
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
if (watchLauncher) {
  process.stdin.once("end", stop);
  process.stdin.once("error", stop);
  process.stdout.on("error", stop);
  process.stderr.on("error", stop);
  process.stdin.resume();
}

function findCloudflared() {
  const directories = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    path.join(process.env.LOCALAPPDATA ?? "", "Roxol", "bin"),
    path.join(process.env.TEMP ?? "", "roxol-cloudflared"),
  ];
  return directories.map((directory) => path.join(directory.replace(/^"|"$/g, ""), "cloudflared.exe"))
    .find((file) => existsSync(file));
}

async function reviewerKey(settings) {
  const configured = process.env.ROXOL_PROOF_REVIEW_LINK_KEY ?? settings.ROXOL_PROOF_REVIEW_LINK_KEY;
  if (configured !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(configured)) throw new Error("Set ROXOL_PROOF_REVIEW_LINK_KEY to 64 lowercase hex digits.");
    return configured;
  }
  const storage = path.join(process.env.LOCALAPPDATA ?? homedir(), "Roxol");
  await mkdir(storage, { recursive: true });
  const file = path.join(storage, "review-link.key");
  try {
    await writeFile(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const key = (await readFile(file, "utf8")).trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Roxol's saved reviewer key is invalid.");
  return key;
}

function start(name, executable, args, options) {
  const child = spawn(executable, args, { cwd: import.meta.dirname, windowsHide: true, ...options });
  processes.push(child);
  child.once("error", (error) => shutdown.abort(new Error(`${name}: ${error.message}`)));
  child.once("exit", (code, childSignal) => {
    shutdown.abort(new Error(`${name} exited (${childSignal ?? code}).`));
  });
  return child;
}

async function waitFor(read, label, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const value = await read();
    if (value) return value;
    await delay(250, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function initialize(url) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "roxol-launcher", version: "1" } },
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    if (response.ok) return (await response.json()).result?.serverInfo?.name === "roxol-market-data";
    await response.body?.cancel();
  } catch {
    // The tunnel can take a few seconds to route to the server.
  }
  return false;
}

try {
  const envFile = path.join(import.meta.dirname, ".env");
  const settings = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  ngrokHost = (process.env.ROXOL_NGROK_HOST ?? settings.ROXOL_NGROK_HOST)?.trim();
  if (ngrokHost && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(ngrokHost)) {
    throw new Error("Set ROXOL_NGROK_HOST to the assigned ngrok hostname without https:// or /mcp.");
  }
  const port = Number(process.env.PORT ?? (ngrokHost ? settings.PORT : undefined) ?? 8788);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Set PORT to a number from 1 to 65535.");
  if (!existsSync(path.join(import.meta.dirname, "node_modules", "@modelcontextprotocol", "sdk"))) {
    throw new Error("Install the MCP dependencies with npm.cmd ci --prefix tools/mcp.");
  }
  const tunnelProgram = ngrokHost ? "ngrok.exe" : findCloudflared();
  if (!tunnelProgram) throw new Error("cloudflared.exe was not found. See the Windows launcher guide.");

  const portCheck = createServer().listen(port, host);
  try {
    await once(portCheck, "listening");
  } catch (error) {
    if (error.code === "EADDRINUSE") throw new Error(`Port ${port} is already in use. Close the existing Roxol server first.`);
    throw error;
  }
  await new Promise((resolve) => portCheck.close(resolve));
  signal.throwIfAborted();
  const reviewLinkKey = await reviewerKey(settings);

  const localUrl = `http://${host}:${port}`;
  const tunnelName = ngrokHost ? "ngrok" : "Cloudflare";
  const tunnelArgs = ngrokHost
    ? ["http", localUrl, "--url", `https://${ngrokHost}`, "--log", "stdout", "--inspect=false"]
    : ["tunnel", "--url", localUrl, "--protocol", "http2"];
  console.log(ngrokHost ? "Starting ngrok on the configured hostname..." : "Starting the Cloudflare Quick Tunnel...");
  const tunnel = start(tunnelName, tunnelProgram, tunnelArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tunnelAddress = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;
  for (const stream of [tunnel.stdout, tunnel.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      tunnelLog = (tunnelLog + chunk).slice(-6000);
    });
  }
  const publicUrl = ngrokHost ? `https://${ngrokHost}` :
    await waitFor(() => tunnelLog.match(tunnelAddress)?.[0], "a Cloudflare URL", 30_000);

  start("Roxol", process.execPath, ["server.mjs"], {
    env: { ...process.env, PORT: String(port), ROXOL_MCP_BIND: host,
      ROXOL_MCP_PUBLIC_HOST: new URL(publicUrl).hostname, ROXOL_PROOF_REVIEW_LINK_KEY: reviewLinkKey },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const mcpUrl = `${publicUrl}/mcp`;
  await waitFor(() => initialize(`${localUrl}/mcp`), "Roxol to answer locally", 10_000);
  if (!ngrokHost) {
    await waitFor(() => tunnelLog.includes("Registered tunnel connection"), "Cloudflare to connect", 30_000);
  }
  console.log(`\nChatGPT MCP URL\n${mcpUrl}\n\nKeep the launcher open while using Roxol. Close the launcher or press Ctrl+C to stop Roxol and ${tunnelName}.`);
  console.log(`\nPrivate ChatGPT reviewer URL (keep this private)\n${mcpUrl}/review/${reviewLinkKey}\n`);
  try {
    await waitFor(() => initialize(mcpUrl), `Roxol to answer through ${tunnelName}`, 10_000);
    console.log("Public MCP check passed.");
  } catch {
    signal.throwIfAborted();
    console.log("Roxol is ready locally. The public URL may take longer to become reachable.");
  }
  if (!signal.aborted) await once(signal, "abort");
  signal.throwIfAborted();
} catch (error) {
  if (!stopping) {
    console.error((signal.reason ?? error).message);
    const ngrokError = tunnelLog.match(/\bERR_NGROK_\d+\b/)?.[0];
    if (ngrokHost && ngrokError) console.error(`ngrok reported ${ngrokError}. Check the Windows launcher guide.`);
    if (!ngrokHost && tunnelLog) console.error(tunnelLog.trim());
    process.exitCode = 1;
  }
} finally {
  if (watchLauncher) process.stdin.pause();
  for (const child of processes.reverse()) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
