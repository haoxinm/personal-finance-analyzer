import { describe, expect, it } from "vitest";

import { splitMatches } from "./highlight";

describe("splitMatches", () => {
  it("returns one plain run for an empty query", () => {
    expect(splitMatches("abc", "  ")).toEqual([{ text: "abc", match: false }]);
  });

  it("marks every case-insensitive occurrence and keeps the original casing", () => {
    expect(splitMatches("Coffee, more COFFEE", "coffee")).toEqual([
      { text: "Coffee", match: true },
      { text: ", more ", match: false },
      { text: "COFFEE", match: true },
    ]);
  });

  it("treats the query as a literal, not a pattern", () => {
    expect(splitMatches("a.b axb", ".")).toEqual([
      { text: "a", match: false },
      { text: ".", match: true },
      { text: "b axb", match: false },
    ]);
  });

  it("returns the text once when nothing matches", () => {
    expect(splitMatches("abc", "z")).toEqual([{ text: "abc", match: false }]);
  });
});
