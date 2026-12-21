import { describe, expect, it } from "vitest";
import { normalizeSqlParams } from "./db";

describe("normalizeSqlParams", () => {
  it("converts undefined values to explicit SQL null", () => {
    expect(normalizeSqlParams({ id: "1", optional: undefined })).toEqual({
      id: "1",
      optional: null,
    });
  });

  it("returns the original object when no conversion is needed", () => {
    const params = { id: "1", empty: null, count: 0 };
    expect(normalizeSqlParams(params)).toBe(params);
  });
});
