import { readFileSync } from "node:fs";
import { CommandIndex, createBashHighlighter } from "../src/bash/index.ts";

const grammar = readFileSync(new URL("../node_modules/tree-sitter-bash/tree-sitter-bash.wasm", import.meta.url));
const commands = new CommandIndex(["git.exe", "grep.exe"]);
const start = performance.now();
const h = await createBashHighlighter(commands, grammar);
console.log(process.version, "WASM init (ms)", (performance.now() - start).toFixed(2));

function measure(label, lines, runs) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const line = lines[i % lines.length];
    const before = performance.now();
    h.highlight(line);
    samples.push(performance.now() - before);
  }
  samples.sort((a, b) => a - b);
  const ms = p => samples[Math.floor(p * runs)].toFixed(3);
  console.log(label, runs, "samples (ms): median", ms(0.5), "p95", ms(0.95));
}

const line = "git status | grep 'hello' && echo $USER\n";
const typing = Array.from({ length: line.length }, (_, i) => line.slice(0, i));
for (let i = 0; i < 20; i++) for (const s of typing) h.highlight(s);
measure("typing 0..39", typing, 4000);
measure("middle edit", [line, line.replace("hello", "hell")], 2000);
const paste = line.repeat(2500);
measure("paste 100k", Array.from({ length: 20 }, (_, i) => line.replace("hello", String(i).padStart(5, "0")).repeat(2500)), 20);
measure("edit after paste", [paste, paste + "g"], 20);
h.dispose();
