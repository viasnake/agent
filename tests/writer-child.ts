import { mock } from "node:test";
import * as os from "node:os";
import * as config from "../src/config.js";

// Only the installed account and guest mount require a privileged fixture.
mock.module("node:os", {
  exports: { ...os, userInfo: () => ({ username: "agent-control" }) },
});
mock.module("../src/config.js", {
  exports: { ...config, checkDataRoot: async () => {} },
});
await import("../src/main.js");
