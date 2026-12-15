// Opt in with node --import ./test/sandbox-process.ts --test … on macOS
// sandboxes that deny ps. For fake workers only: kill(0) cannot detect PID
// reuse or zombies. Never use this preload to verify process identity.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

if (process.platform === "darwin") {
  const probe = childProcess.spawnSync("/bin/ps", ["-p", String(process.pid)]);
  const code = (probe.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") {
    process.env.CASM_TEST_PS = "1";
    // Bind before tests run so their mocks of process.kill do not see these probes.
    const kill = process.kill.bind(process);
    childProcess.spawnSync = new Proxy(childProcess.spawnSync, {
      apply(spawn, self, args) {
        const [command, argv] = args;
        if (!Array.isArray(argv)) return Reflect.apply(spawn, self, args);
        const flags = argv.slice(0, -1).join(" ");
        const birth = command === "/bin/ps" && flags === "-o lstart= -o stat= -p";
        const status = command === "ps" && flags === "-o stat= -p";
        if (!birth && !status) return Reflect.apply(spawn, self, args);
        const pid = Number(argv.at(-1));
        try {
          kill(pid, 0);
          return { status: 0, stdout: birth ? `test-pid-${pid} S\n` : "S\n", stderr: "" };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          return { status: 1, stdout: "", stderr: "" };
        }
      },
    });
    syncBuiltinESMExports();
  }
}
