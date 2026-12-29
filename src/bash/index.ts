import { Edit, Language, Parser, type Tree } from "web-tree-sitter";

export type Kind = "available" | "command" | "argument" | "keyword" |
  "string" | "variable" | "operator" | "number" | "comment";

/** Half-open UTF-16 offsets, directly usable with source.slice(start, end). */
export interface Span { start: number; end: number; kind: Kind }

// Bash 5.2: compgen -b and compgen -k. Builtins, unlike Windows files, are case-sensitive.
const builtins = new Set(`. : [ alias bg bind break builtin caller cd command compgen complete
  compopt continue declare dirs disown echo enable eval exec exit export false fc fg getopts
  hash help history jobs kill let local logout mapfile popd printf pushd pwd read readarray
  readonly return set shift shopt source suspend test times trap true type typeset ulimit
  umask unalias unset wait`.split(/\s+/));
const keywords = new Set("if then else elif fi case esac for select while until do done in function time { } ! [[ ]] coproc".split(" "));

export class CommandIndex {
  private names = new Set<string>();
  private windows: boolean;

  constructor(files: Iterable<string> = [], windows = true) {
    this.windows = windows;
    this.replace(files);
  }

  replace(files: Iterable<string>) {
    this.names.clear();
    for (const file of files) {
      const name = this.windows ? file.toLowerCase() : file;
      this.names.add(name);
      if (this.windows && name.endsWith(".exe") && name.length > 4) {
        this.names.add(name.slice(0, -4));
      }
    }
  }

  resolve(name: string): "available" | "keyword" | "command" {
    if (keywords.has(name)) return "keyword";
    return builtins.has(name) || this.names.has(this.windows ? name.toLowerCase() : name)
      ? "available" : "command";
  }
}

let language: Promise<Language> | undefined;

/** Initialize the shared WASM runtime once. Create one highlighter per editing session. */
export async function createBashHighlighter(
  commands: CommandIndex, grammar: string | Uint8Array, runtimeUrl?: string,
) {
  language ??= Parser.init(runtimeUrl ? { locateFile: () => runtimeUrl } : undefined)
    .then(() => Language.load(grammar))
    .catch(error => { language = undefined; throw error; });
  const bash = await language;
  const parser = new Parser();
  parser.setLanguage(bash);
  let tree: Tree | undefined;
  let previous = "";
  let disposed = false;

  return {
    highlight(source: string): Span[] {
      if (disposed) throw new Error("Bash highlighter disposed");
      if (!tree || source !== previous) {
        if (tree) tree.edit(diff(previous, source));
        const old = tree;
        tree = undefined;
        try {
          tree = parser.parse(source, old) ?? undefined;
          previous = source;
        } finally {
          old?.delete();
        }
      }
      return tree ? spans(tree, source, commands) : [];
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      tree?.delete();
      tree = undefined;
      previous = "";
      parser.delete();
    },
  };
}

function point(text: string, end: number) {
  let row = 0, start = 0;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) { row++; start = i + 1; }
  }
  return { row, column: end - start };
}

function diff(before: string, after: string) {
  let start = 0, a = before.length, b = after.length;
  while (start < a && start < b && before[start] === after[start]) start++;
  // Don't split a surrogate pair at either boundary of the change.
  if (start && /[\uD800-\uDBFF]/.test(before[start - 1])) start--;
  while (a > start && b > start && before[a - 1] === after[b - 1]) { a--; b--; }
  if (a < before.length && /[\uDC00-\uDFFF]/.test(before[a])) { a++; b++; }
  return new Edit({
    startIndex: start, oldEndIndex: a, newEndIndex: b,
    startPosition: point(before, start), oldEndPosition: point(before, a),
    newEndPosition: point(after, b),
  });
}

function spans(tree: Tree, source: string, commands: CommandIndex) {
  const result: Span[] = [];
  const parents: string[] = [];
  const cursor = tree.walk();
  let previousType = "";
  try {
    // Iterate leaves, not overlapping captures. Quoted substitutions keep their own commands.
    for (;;) {
      const type = cursor.nodeType;
      if (type !== "simple_expansion" && cursor.gotoFirstChild()) {
        parents.push(type);
        continue;
      }
      const start = cursor.startIndex, end = cursor.endIndex;
      if (end > start) {
        const parent = parents[parents.length - 1];
        let kind: Kind | undefined;
        // With both a substitution and a quote still open, the grammar may
        // leave the first word directly under ERROR rather than command_name.
        const recovered = parent === "ERROR" &&
          (previousType === "$(" || previousType === "then" || previousType === "do" || previousType === "else");
        if ((parent === "command_name" || recovered) && (type === "word" || type === "number")) {
          kind = commands.resolve(source.slice(start, end).replace(/\\(.)/g, "$1"));
        } else if (type === "comment") kind = "comment";
        else if (type === "variable_name" || type === "special_variable_name" || type === "simple_expansion"
          || type === "$" || type === "${" || (type === "}" && parent === "expansion")) kind = "variable";
        else if (type === "string_content" || type === "raw_string" || type === "ansi_c_string"
          || type === '"' || type.startsWith("heredoc_")
          || (type === "ERROR" && source[start] === "'")) kind = "string";
        else if (type === "number" || type === "file_descriptor") kind = "number";
        else if (type === "word") kind = "argument";
        else if (type === "test_operator") kind = "operator";
        else if (!cursor.nodeIsNamed) {
          if (parent === "declaration_command" || parent === "unset_command" ||
              (parent === "test_command" && type === "[")) kind = commands.resolve(type);
          else kind = keywords.has(type) ? "keyword" : "operator";
        }
        if (kind) {
          const last = result[result.length - 1];
          if (last?.kind === kind && last.end === start && (kind === "string" || kind === "variable")) {
            last.end = end;
          } else result.push({ start, end, kind });
        }
      }
      previousType = type;
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return result;
        parents.pop();
      }
    }
  } finally {
    cursor.delete();
  }
}
