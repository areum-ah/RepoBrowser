import test from "node:test";
import assert from "node:assert/strict";
import { extractJsonArray, extractJsonArrayWithStats } from "./llm.js";

test("a clean array is returned as is, with nothing dropped", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1},{"a":2}]');
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 0);
});

test("an empty array and a reply with no JSON both give no items", () => {
  assert.deepEqual(extractJsonArrayWithStats("[]"), { items: [], dropped: 0 });
  assert.deepEqual(extractJsonArrayWithStats("Nothing to report."), { items: [], dropped: 0 });
});

test("(c) prose before and after a fenced block still returns every object", () => {
  const reply = 'Here you go:\n```json\n[{"a":1},{"a":2}]\n```\nHope that helps! [see above]';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }, { a: 2 }]);
});

test("(c) prose before and after an unfenced array", () => {
  const reply = 'Sure. [{"a":1},{"a":2}] Let me know if you want more [1].';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 0);
});

test("(b) objects whose text contains braces and quotes are kept whole", () => {
  // The trailing comma makes the whole reply invalid JSON, so the scanner runs.
  const reply = '[{"annotation":"returns {} when empty"},{"annotation":"says \\"hi\\" and uses }{"},]';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [
    { annotation: "returns {} when empty" },
    { annotation: 'says "hi" and uses }{' },
  ]);
  assert.equal(dropped, 0);
});

test("(b) a single unbalanced brace inside a string does not hide the object", () => {
  const reply = '[{"a":"closes with }"},{"a":"opens with {"},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: "closes with }" }, { a: "opens with {" }]);
});

test("(b) a brace between escaped quotes stays inside the string", () => {
  const reply = '[{"a":"he said \\"}\\" and left"},{"a":2},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: 'he said "}" and left' }, { a: 2 }]);
});

test("an escaped backslash before the closing quote ends the string", () => {
  const reply = '[{"path":"C:\\\\"},{"path":"D:\\\\"},]';
  assert.deepEqual(extractJsonArray(reply), [{ path: "C:\\" }, { path: "D:\\" }]);
});

test("(a) an array cut off mid-object returns every complete object", () => {
  const reply = '[{"a":1},{"a":2},{"a":"this one is cut o';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 1);
});

test("(a) a fenced reply that never closes the fence still recovers objects", () => {
  const reply = '```json\n[{"a":1},{"a":2},{"a":3,"b":{"c"';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 1);
});

test("an array cut off right after a complete object drops nothing", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1},{"a":2},');
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 0);
});

test("an object that is balanced but not valid JSON is counted as dropped", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1}, {a:2}, {"a":3}]');
  assert.deepEqual(items, [{ a: 1 }, { a: 3 }]);
  assert.equal(dropped, 1);
});

test("nested objects stay inside their parent", () => {
  const reply = '[{"a":{"b":{"c":1}}},{"a":2},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: { b: { c: 1 } } }, { a: 2 }]);
});

test("objects with no surrounding array are still found", () => {
  const reply = 'First {"a":1} then {"a":2}.';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }, { a: 2 }]);
});

test("extractJsonArray returns the same items as extractJsonArrayWithStats", () => {
  const reply = '[{"a":1},{"a":"cut';
  assert.deepEqual(extractJsonArray(reply), extractJsonArrayWithStats(reply).items);
});

test("a code fence quoted inside an annotation does not cut the reply short", () => {
  const reply = '```json\n[{"annotation":"Use ```js fences in docs"},{"annotation":"```sh\\nnpm i\\n```"},{"annotation":"third"}]\n```';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items.map((i) => i.annotation), ["Use ```js fences in docs", "```sh\nnpm i\n```", "third"]);
  assert.equal(dropped, 0);
});

test("a stray [bracket] in the prose is not mistaken for the array", () => {
  const reply = 'Found [2] issues:\n[{"a":1},{"a":2},{"a":"cut';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 1);
});

test("objects that come before any bracket in the prose are still found", () => {
  assert.deepEqual(extractJsonArray('{"a":1} {"a":2} (see [note])'), [{ a: 1 }, { a: 2 }]);
});

test("braces in the prose before the array do not swallow it", () => {
  assert.deepEqual(extractJsonArray('Here are the {annotations}:\n[{"a":1},{"a":2}]'), [{ a: 1 }, { a: 2 }]);
});

test("one badly quoted object does not drop the objects after it", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":"5" pipe"},{"a":2},{"a":3}]');
  assert.deepEqual(items, [{ a: 2 }, { a: 3 }]);
  assert.equal(dropped, 1);
});

test("a missing brace in a middle object does not drop the objects after it", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1},{"a":2,{"a":3},{"a":4}]');
  assert.deepEqual(items, [{ a: 1 }, { a: 3 }, { a: 4 }]);
  assert.equal(dropped, 1);
});

test("a draft array before the fenced answer is not mixed into it", () => {
  const reply = 'Draft: [{"a":1}]\n\nFinal:\n```json\n[{"a":2},{"a":3}]\n```';
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: [{ a: 2 }, { a: 3 }], dropped: 0 });
});

test("a literal [{ in the text before the fence does not hide the answer", () => {
  const reply = 'Each reply starts with [{ like this.\n```json\n[{"a":1}]\n```';
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: [{ a: 1 }], dropped: 0 });
});

test("a literal [{ inside a string does not hide the objects before it", () => {
  const reply = 'Here [1] you go:\n{"a":1},{"a":"[{ literal"}]';
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: [{ a: 1 }, { a: "[{ literal" }], dropped: 0 });
});

test("an object wrapping a list of objects is unwrapped", () => {
  const reply = '{"findings":[{"path":"a.js","title":"x"}],"notes":["y"]}';
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: [{ path: "a.js", title: "x" }], dropped: 0 });
});

test("an item with its own list of objects is kept whole", () => {
  const reply = '[{"a":1,"related":[{"line":3}]},{"a":2},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1, related: [{ line: 3 }] }, { a: 2 }]);
});

test("a broken fenced answer is read before the draft outside it", () => {
  const reply = 'Draft: [{"a":1}]\n```json\n[{"a":2},{"a":3},]\n```';
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: [{ a: 2 }, { a: 3 }], dropped: 0 });
});

test("an empty array inside an object's text is not taken as the answer", () => {
  const reply = 'Found [1] issue:\n{"path":"a.js","title":"t","fix":"return [] instead"}';
  assert.deepEqual(extractJsonArray(reply), [{ path: "a.js", title: "t", fix: "return [] instead" }]);
});

test("a list of numbers inside an object's text is not taken as the answer", () => {
  const reply = '{"path":"a.js","title":"t","fix":"use args[0] instead"}';
  assert.deepEqual(extractJsonArray(reply), [{ path: "a.js", title: "t", fix: "use args[0] instead" }]);
});

test("an empty answer stays empty when an example object follows it", () => {
  assert.deepEqual(extractJsonArray('[]\nThe format would be {"path":"x"}.'), []);
});

test("a number in brackets in the text does not replace the fenced object", () => {
  const reply = 'Found [1] issue:\n```json\n{"path":"a.js","title":"t"}\n```';
  assert.deepEqual(extractJsonArray(reply), [{ path: "a.js", title: "t" }]);
});

test("objects with no array around them keep their own lists", () => {
  const first = { path: "a.js", related: [{ line: 3 }] };
  const reply = `${JSON.stringify(first)}\n{"path":"b.js"}\nSee [2].`;
  assert.deepEqual(extractJsonArray(reply), [first, { path: "b.js" }]);
});

test("an empty list in the text does not replace the fenced object", () => {
  const reply = 'Returns [] by default.\n```json\n{"path":"a.js","title":"t"}\n```';
  assert.deepEqual(extractJsonArray(reply), [{ path: "a.js", title: "t" }]);
});

test("fenced objects with no array around them keep their own lists", () => {
  const first = { path: "a.js", related: [{ line: 3 }] };
  const reply = `\`\`\`json\n${JSON.stringify(first)}\n{"path":"b.js"}\n\`\`\``;
  assert.deepEqual(extractJsonArray(reply), [first, { path: "b.js" }]);
});

test("a wrapper around an empty list gives no items", () => {
  assert.deepEqual(extractJsonArrayWithStats('{"findings":[]}'), { items: [], dropped: 0 });
  assert.deepEqual(extractJsonArrayWithStats('```json\n{"findings":[]}\n```'), { items: [], dropped: 0 });
});

test("a fence that opens after words on the same line is still read first", () => {
  const reply = 'Sure, ```json\n[{"a":1},]\n```\nFormat: {"a":"example"}';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }]);
});

test("a list inside the first object does not replace the objects around it", () => {
  const first = { path: "a.js", related: [{ line: 3 }] };
  const reply = `Found [1] issue:\n${JSON.stringify(first)}\n{"path":"b.js"}`;
  assert.deepEqual(extractJsonArray(reply), [first, { path: "b.js" }]);
});

test("comments between the items of a broken list do not drop any", () => {
  const reply = '[{"a":1},\n// second\n{"a":2}, // third\n{"a":3}, /* fourth */ {"a":4},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }]);
});

test("a second wrapper introduced by words is still read", () => {
  const reply = '{"bugs":[{"a":1}]}\nAlso:\n{"notes":[{"a":2}]}';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }, { a: 2 }]);
});

test("a long run of spaces after an object does not stall the parser", () => {
  const started = performance.now();
  assert.deepEqual(extractJsonArray(`[{"a":1}]}${" ".repeat(100000)}x`), [{ a: 1 }]);
  assert.ok(performance.now() - started < 1000);
});

test("very deeply nested JSON does not crash the parser", () => {
  const deep = `${'{"a":'.repeat(50000)}[{"b":1}]${"}".repeat(50000)}`;
  assert.ok(Array.isArray(extractJsonArray(`\`\`\`json\n${deep}\n\`\`\``)));
});

test("an object introduced by other words is still read", () => {
  assert.deepEqual(extractJsonArray('[{"a":1},]\nOne more: {"a":2}'), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(extractJsonArray('Draft: [{"a":1}]\nFinal: {"a":2}\nSee [2].'), [{ a: 1 }, { a: 2 }]);
});

test("an object labelled as an example is returned when it is the only one", () => {
  assert.deepEqual(extractJsonArray('For example: {"a":1}'), [{ a: 1 }]);
});

test("a lone finding with its own list is not replaced by that list", () => {
  const finding = { path: "a.js", title: "t", related: [{ line: 3 }] };
  for (const reply of [JSON.stringify(finding), `Here: ${JSON.stringify(finding)}\nSee [2].`, `\`\`\`json\n${JSON.stringify(finding)}\n\`\`\``]) {
    assert.deepEqual(extractJsonArray(reply), [finding], reply);
  }
});

test("a lone annotation with its own list is not replaced by that list", () => {
  const annotation = { lineStart: 1, annotation: "x", refs: [{ line: 3 }] };
  assert.deepEqual(extractJsonArray(JSON.stringify(annotation)), [annotation]);
});

const found = [{ path: "a.js", title: "A" }, { path: "b.js", title: "B" }];

test("one code block per finding returns every finding", () => {
  const reply = found.map((f, i) => `${i + 1}.\n\`\`\`json\n${JSON.stringify(f)}\n\`\`\``).join("\n");
  assert.deepEqual(extractJsonArray(reply), found);
});

test("words like format or example before an object do not drop it", () => {
  const lines = found.map((f) => JSON.stringify(f));
  for (const reply of [
    `Here are the findings in JSON format:\n${lines.join("\n")}`,
    `1. Wrong date format: ${lines[0]}\n2. Missing null check: ${lines[1]}`,
  ]) assert.deepEqual(extractJsonArray(reply), found, reply);
});

test("findings keyed by number are unwrapped", () => {
  const reply = JSON.stringify({ 1: found[0], 2: found[1] });
  assert.deepEqual(extractJsonArray(reply), found);
  assert.deepEqual(extractJsonArray(JSON.stringify({ findings: { a: found[0], b: found[1] } })), found);
});

test("two wrappers with the same key are both unwrapped", () => {
  const reply = found.map((f) => JSON.stringify({ findings: [f] })).join("\n");
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: found, dropped: 0 });
});

test("two wrappers with different keys are both unwrapped", () => {
  const reply = `${JSON.stringify({ bugs: [found[0]] })}\n${JSON.stringify({ security: [found[1]] })}`;
  assert.deepEqual(extractJsonArrayWithStats(reply), { items: found, dropped: 0 });
});

test("many fences that never close do not stall the parser", () => {
  const started = performance.now();
  assert.deepEqual(extractJsonArray(`${"x ```\n".repeat(60000)}[{"a":1}]`), [{ a: 1 }]);
  assert.ok(performance.now() - started < 1000);
});
