import test from "node:test";
import assert from "node:assert/strict";
import { parseMacResources } from "./lib/system-resources.mjs";

test("Mac memory samples use the host page size and preserve zero pressure availability", () => {
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 2.\nPages active: 10.\nPages wired down: 4.\nPages occupied by compressor: 3.\nPages inactive: 5.\n';
  const result = parseMacResources(vm, "System-wide memory free percentage: 0%", "total = 2.00G used = 128.50M free = 1.87G", "2", 1024 ** 3);
  assert.equal(result.usedBytes, 17 * 16384);
  assert.equal(result.headroomEstimateBytes, 1024 ** 3 - 17 * 16384);
  assert.equal(result.swapUsedBytes, 128.5 * 1024 ** 2);
  assert.equal(result.pressureFreePercent, 0);
  assert.equal(result.pressureLevel, "warning");
});
test("unavailable counters stay missing instead of appearing as zero usage", () => {
  const result = parseMacResources("", "", "", "", 1024);
  for (const key of ["usedBytes", "headroomEstimateBytes", "swapUsedBytes", "pressureFreePercent", "pressureLevel"]) {
    assert.equal(result[key], null);
  }
});
