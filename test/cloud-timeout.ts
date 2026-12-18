// Only the first spawn of the late-file test loads this clock. Keep startup,
// termination and the cloud subprocess on real time.
if (process.argv[2] === "_worker") {
  const { readRecord } = await import("../src/state.ts");
  const [, , , dir, id] = process.argv;
  globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
    apply(schedule, self, args) {
      if (args[1] !== 20_000) return Reflect.apply(schedule, self, args);
      // Keep the real deadline as a bound if the session never appears.
      const deadline = Reflect.apply(schedule, self, args);
      const poll = setInterval(() => {
        if (readRecord(dir!, id!).nativeId === null) return;
        clearInterval(poll);
        clearTimeout(deadline);
        args[0]();
      }, 25);
      poll.unref();
      return deadline;
    },
  });
}
