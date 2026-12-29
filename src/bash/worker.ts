import { CommandIndex, createHighlighter } from "./vite";

let index: CommandIndex;
let parser: ReturnType<typeof createHighlighter>;

// Ordered messages from a single editor. Only one analysis can be pending.
self.onmessage = async ({ data }: MessageEvent<boolean | string[] | string | null>) => {
  if (typeof data === "boolean") {
    index = new CommandIndex([], data);
    parser = createHighlighter(index);
  } else if (Array.isArray(data)) {
    index.replace(data);
  } else if (data === null) {
    (await parser).dispose();
    self.close();
  } else {
    const spans = (await parser).highlight(data);
    self.postMessage(spans.filter(span => span.kind !== "argument" && span.kind !== "command"));
  }
};
