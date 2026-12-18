// Run under the same Seatbelt profile as agy. Return only an exit code to the host.
const fs = require("node:fs");
const { join } = require("node:path");
const [id, command] = process.argv.slice(1);
const home = process.env.HOME;
function verify() {
  let code = 10;
  for (const app of ["antigravity-cli", "antigravity"]) {
    const logs = join(home, ".gemini", app, "brain", id, ".system_generated", "logs");
    for (const file of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const path = join(logs, file);
      try {
        if (!fs.existsSync(path)) continue;
        if (fs.realpathSync(path) !== path || !fs.lstatSync(path).isFile()) return 11;
        const lines = fs.readFileSync(path, "utf8").split("\n");
        let matches = 0;
        for (const line of lines) {
          if (!line.trim()) continue;
          for (const call of JSON.parse(line).tool_calls ?? []) {
            if (call.name !== "run_command" || call.args?.CommandLine !== command) continue;
            matches++;
            if (call.args.BypassSandbox !== true) return 13;
          }
        }
        if (matches > 1) return 14;
        if (matches === 1) return 0;
        code = 12;
        break;
      } catch {
        return 11;
      }
    }
  }
  return code;
}
process.exit(verify());
