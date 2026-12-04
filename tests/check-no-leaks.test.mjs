import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkTree, listFiles, forbiddenPath } from "../scripts/check-no-leaks.mjs";
import { fakeToken, fakeId } from "./fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts", "check-no-leaks.mjs");

function copyRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-"));
  for (const rel of listFiles(root)) {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.copyFileSync(path.join(root, rel), path.join(dir, rel));
  }
  return dir;
}

test("this repository is clean", () => {
  const r = checkTree(root);
  assert.deepEqual(r.problems, []);
  assert.ok(r.files > 5);
});

test("a clean temp copy passes; planted leaks fail without printing them", () => {
  const dir = copyRepo();
  try {
    let r = spawnSync(process.execPath, [script, "--root", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /leak-check: OK/);

    const tok = fakeToken("gh" + "p_");
    fs.writeFileSync(path.join(dir, "scripts", "planted.mjs"), `const t = "${tok}";\n`);
    r = spawnSync(process.execPath, [script, "--root", dir], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /scripts\/planted\.mjs: github-token/);
    assert.ok(!r.stdout.includes(tok), "token not printed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("each rule fires", () => {
  const dir = copyRepo();
  try {
    const plant = (name, text) => fs.writeFileSync(path.join(dir, name), text);
    plant("a.md", "Authorization: Bear" + "er " + "abcDEF0123456789abcdef\n");
    plant("b.md", "x " + "deadbeef".repeat(5) + "\n");
    plant("c.md", "cf " + fakeToken() + "\n");
    plant("d.md", "mail " + "someone" + "@" + "example.org\n");
    plant("e.md", "see /nb" + "a/" + fakeId(10000) + "/3\n");
    plant("f.md", "key " + fakeId(10000) + "|3|" + "PSR\n");
    plant("data.json", "{}\n");
    plant(".env.local", "X=1\n");
    fs.mkdirSync(path.join(dir, "site"));
    plant("site/x.txt", "x\n");
    plant("big.txt", "a".repeat(210 * 1024));
    const rules = checkTree(dir).problems.map((p) => `${p.file}:${p.rule}`).sort();
    for (const want of ["a.md:bearer-token", "b.md:long-hex", "c.md:long-base64", "d.md:email", "e.md:yahoo-id", "f.md:snapshot-key", "data.json:data-json", ".env.local:env-file", "site/x.txt:forbidden-dir", "big.txt:file-too-large"]) {
      assert.ok(rules.includes(want), `expected ${want} in ${rules.join(", ")}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bot noreply address and package.json are allowed", () => {
  assert.equal(forbiddenPath("package.json"), null);
  assert.equal(forbiddenPath("scripts/x.mjs"), null);
  assert.equal(forbiddenPath("public/trade_stats.json"), "forbidden-dir");
});
