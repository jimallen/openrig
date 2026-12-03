import { expect, it } from "vitest";
import { requestAction } from "../src/middleware/auth-bearer-token.js";

const routes = [
  "/api/activity/pi-usage",
  "/api/activity/pi-usage-charges",
  "/api/activity/native-endpoint",
  "/api/activity/native-ack",
  "/api/activity/question-wait",
  "/api/activity/hooks",
] as const;

it.each(routes)("classifies the hook route %s and a near miss", (route) => {
  expect(requestAction("POST", route)).toBe("hook-checked-write");
  expect(requestAction("post", `${route}/`)).toBe("hook-checked-write");
  expect(requestAction("PUT", route)).toBe("write");
  expect(requestAction("POST", `${route}/extra`)).toBe("write");
});
