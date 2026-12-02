import assert from "node:assert/strict";
import test from "node:test";
import { compareSemver } from "../src/semver.js";

test("compares minor and patch versions numerically rather than lexicographically", () => {
  assert.equal(compareSemver("1.10.0", "1.2.0"), 1);
  assert.equal(compareSemver("1.2.0", "1.10.0"), -1);
  assert.equal(compareSemver("2.1.10", "2.1.2"), 1);
  assert.equal(compareSemver("1.2.3+build.1", "1.2.3+build.99"), 0);
});

test("gives normal releases higher precedence than prereleases", () => {
  assert.equal(compareSemver("1.0.0-alpha", "1.0.0"), -1);
  assert.equal(compareSemver("1.0.0", "1.0.0-alpha"), 1);
  assert.equal(compareSemver("1.0.0-rc.1", "1.0.0"), -1);
});

test("orders prerelease numeric and alphanumeric identifiers per SemVer 2.0.0", () => {
  assert.equal(compareSemver("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
  assert.equal(compareSemver("1.0.0-1", "1.0.0-alpha"), -1);
  assert.equal(compareSemver("1.0.0-alpha.1", "1.0.0-beta"), -1);
});
