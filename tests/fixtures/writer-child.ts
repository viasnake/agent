import { mock } from "node:test";
import { loadConfig } from "../../src/config/config.js";

// Only the installed account and guest mount require a privileged fixture.
mock.module("node:os", {
  exports: { userInfo: () => ({ username: "agent-control" }) },
});
mock.module("../../src/config/config.js", {
  exports: { loadConfig, checkDataRoot: async () => {} },
});
await import("../../src/main.js");
