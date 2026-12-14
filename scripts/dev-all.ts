import { spawn } from "node:child_process";

const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";

function startProcess(label: string, scriptName: string) {
  const child = spawn(npmCmd, ["run", scriptName], {
    stdio: "inherit",
    shell: isWin,
    env: process.env,
  });

  child.on("exit", (code) => {
    if (code && code !== 0) {
      console.error(`[${label}] exited with code ${code}`);
    }
  });

  return child;
}

const web = startProcess("web", "dev");
const worker = startProcess("worker", "worker");

function shutdown() {
  web.kill("SIGINT");
  worker.kill("SIGINT");
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
