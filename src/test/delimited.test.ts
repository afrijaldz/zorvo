import { describe, expect, it } from "vitest";
import { parseDelimited } from "../lib/delimited";

describe("parseDelimited", () => {
  it("splits rows and cells, with CRLF or LF", () => {
    expect(parseDelimited("a,b\r\n1,2\r\n", ",")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseDelimited("a\tb\n1\t2", "\t")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("keeps a delimiter, a doubled quote and a line break inside a quoted cell", () => {
    expect(parseDelimited('a,b\n"x, y","he said ""hi"""\n', ",")).toEqual([
      ["a", "b"],
      ["x, y", 'he said "hi"'],
    ]);
    expect(parseDelimited('a\n"one\ntwo"\n', ",")).toEqual([["a"], ["one\ntwo"]]);
  });

  it("keeps an empty trailing cell and starts no row after a last newline", () => {
    expect(parseDelimited("a,b,\n", ",")).toEqual([["a", "b", ""]]);
    expect(parseDelimited("", ",")).toEqual([]);
  });
});
