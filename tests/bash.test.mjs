import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CommandIndex, createBashHighlighter } from "../src/bash/index.ts";

const grammar = readFileSync(new URL("../node_modules/tree-sitter-bash/tree-sitter-bash.wasm", import.meta.url));
const files = ["git.exe", "ls.EXE", "grep.exe", "cat.exe", "my script.sh", "ação.sh"];

async function fixture(t) {
  const commands = new CommandIndex(files);
  const highlighter = await createBashHighlighter(commands, grammar);
  t.after(() => highlighter.dispose());
  const tokens = source => {
    let end = 0;
    return highlighter.highlight(source).map(span => {
      assert.ok(span.start >= end && span.start < span.end && span.end <= source.length);
      end = span.end;
      return [source.slice(span.start, span.end), span.kind];
    });
  };
  const green = source => tokens(source).filter(([, k]) => k === "available").map(([s]) => s);
  return { commands, highlighter, tokens, green };
}

test("Git Bash folds file case and only omits .exe; builtins and keywords stay distinct", () => {
  const commands = new CommandIndex(["foo.v1.EXE", "bar.cmd", "baz.bat", "qux.com", "run.sh", "run2.bash", "shim", "if.exe"]);
  for (const name of ["FOO.v1", "foo.V1.exe", "BAR.CMD", "baz.bat", "qux.com", "Run.sh", "run2.bash", "SHIM", "cd", "echo"]) {
    assert.equal(commands.resolve(name), "available", name);
  }
  for (const name of ["foo", "bar", "baz", "qux", "run", "run2", "shim.exe", "CD", "unknown"]) {
    assert.equal(commands.resolve(name), "command", name);
  }
  for (const name of ["if", "else", "then", "fi", "time", "for", "[["]) {
    assert.equal(commands.resolve(name), "keyword", name);
  }
  const unix = new CommandIndex(["Foo.exe"], false);
  assert.equal(unix.resolve("Foo.exe"), "available");
  assert.equal(unix.resolve("foo.exe"), "command");
  assert.equal(unix.resolve("Foo"), "command");
});

test("real Bash grammar: assignment, pipeline, list, redirect, argument and comment", async t => {
  const { tokens } = await fixture(t);
  assert.deepEqual(tokens("A=git git ls | grep 'git' && nope > ls # git"), [
    ["A", "variable"], ["=", "operator"], ["git", "argument"],
    ["git", "available"], ["ls", "argument"], ["|", "operator"],
    ["grep", "available"], ["'git'", "string"], ["&&", "operator"],
    ["nope", "command"], [">", "operator"], ["ls", "argument"], ["# git", "comment"],
  ]);
});

test("command positions inside substitutions, not literals, expansions or definitions", async t => {
  const { green, tokens } = await fixture(t);
  assert.deepEqual(green('echo "git $(git ls | grep git) $x" || (cd git; ls)'), ["echo", "git", "grep", "cd", "ls"]);
  assert.deepEqual(green("echo '$(git)' git > ls; ls | cat < git"), ["echo", "ls", "cat"]);
  assert.deepEqual(green('git() { echo git; }; "$git" git; $cmd ls'), ["echo"]);
  assert.deepEqual(green("export X=git; unset X; if cd; then echo ${x:1:2}; fi"), ["export", "unset", "cd", "echo"]);
  assert.deepEqual(green("cat <<EOF\ngit $USER $(ls)\nEOF"), ["cat", "ls"]);
  assert.deepEqual(green("My\\ Script.sh git; git.exe ls; GIT"), ["My\\ Script.sh", "git.exe", "GIT"]);
  assert.deepEqual(tokens("if echo $x; then cd; fi").filter(([,k]) => k === "keyword").map(([s]) => s), ["if", "then", "fi"]);
  assert.deepEqual(tokens("echo ${HOME} $x").slice(1), [["${HOME}", "variable"], ["$x", "variable"]]);
});

test("incomplete and multiline input is useful before Enter", async t => {
  const { tokens, green } = await fixture(t);
  assert.deepEqual(tokens(""), []);
  assert.deepEqual(tokens("git |"), [["git", "available"], ["|", "operator"]]);
  assert.deepEqual(green("git &&\nls | grep git"), ["git", "ls", "grep"]);
  assert.deepEqual(green("echo $(git | grep"), ["echo", "git", "grep"]);
  assert.deepEqual(green('echo "$(git'), ["echo", "git"]);
  assert.deepEqual(green("if git; then ls"), ["git", "ls"]);
  for (const quote of ["'", '"']) {
    assert.deepEqual(green("echo " + quote + "git | ls\ncd"), ["echo"]);
    assert.equal(tokens("echo " + quote + "git").at(-1)[1], "string");
  }
});

test("UTF-16 offsets stay aligned while replacing emoji, inserting lines and deleting in the middle", async t => {
  const { highlighter, green } = await fixture(t);
  for (const s of ["echo 🦊 | git", "echo 🐱 | git", "echo '漢é'\n ação.sh | git", "echo 🐱\n git", "echo | git"]) {
    assert.deepEqual(highlighter.highlight(s).at(-1), { start: s.length - 3, end: s.length, kind: "available" });
    assert.deepEqual(green(s), s.includes("ação") ? ["echo", "ação.sh", "git"] : ["echo", "git"]);
  }
});

test("same tree can be reclassified; concurrent consumers own separate parsers", async t => {
  const [a, b] = await Promise.all([fixture(t), fixture(t)]);
  assert.deepEqual(a.green("ls; newtool"), ["ls"]);
  a.commands.replace(["newtool.exe"]);
  assert.deepEqual(a.green("ls; newtool"), ["newtool"]);
  assert.deepEqual(b.green("ls; newtool"), ["ls"]);
  a.highlighter.dispose();
  assert.throws(() => a.highlighter.highlight("ls"), /disposed/);
  assert.deepEqual(b.green("echo ls"), ["echo"]);
});

test("large paste and subsequent edit cross WASM input chunks", async t => {
  const { highlighter } = await fixture(t);
  const paste = "git status | grep 'hello' && echo $USER\n".repeat(2500);
  for (const s of [paste + "git", paste + "cat"]) {
    const spans = highlighter.highlight(s);
    assert.equal(spans.length, 20001);
    assert.deepEqual(spans.at(-1), { start: paste.length, end: s.length, kind: "available" });
  }
});
