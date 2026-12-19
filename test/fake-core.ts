import { vi } from "vitest";

/** Stands in for `@actions/core`, so a test reads what a logger would write to the workflow log. */
export function fakeCore() {
  return {
    info: vi.fn(),
    notice: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    isDebug: vi.fn(() => false),
    startGroup: vi.fn(),
    endGroup: vi.fn(),
    setSecret: vi.fn(),
  };
}
