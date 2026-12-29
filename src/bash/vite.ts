import runtime from "web-tree-sitter/web-tree-sitter.wasm?url";
import grammar from "tree-sitter-bash/tree-sitter-bash.wasm?url";
import { CommandIndex, createBashHighlighter } from "./index";

export { CommandIndex };
export const createHighlighter = (commands: CommandIndex) =>
  createBashHighlighter(commands, grammar, runtime);
