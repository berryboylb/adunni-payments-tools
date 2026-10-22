/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../skill/${path}`, import.meta.url), "utf8");
const emails = (text: string) => [...new Set(text.match(/[\w.]+@example\.com/g) ?? [])].sort();

describe("skill files", () => {
  it("SKILL.md's regular customers match business.md", () => {
    expect(emails(read("SKILL.md"))).toEqual(emails(read("references/business.md")));
  });

  it("SKILL.md frontmatter has only name and description", () => {
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(read("SKILL.md"))![1]!;
    expect(frontmatter.split("\n").map((line) => line.split(":")[0])).toEqual(["name", "description"]);
    expect(frontmatter).toMatch(/^name: [a-z0-9]+(-[a-z0-9]+)*$/m);
  });
});
