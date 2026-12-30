import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));
const summary = id => ({ id, participant_code: id, started_at: "2026-12-01T00:00:00Z", utterance_count: 1 });
const detail = (id, text = `log-${id}`) => ({
  session: summary(id), utterances: [{ id: `u-${id}`, speaker: "elder", text, created_at: "2026-12-01T00:00:00Z" }],
  slot_states: [], final_minutes: [],
});

// Exercise the page's handlers and effect cleanup with deliberately out-of-order responses.
function fixture() {
  const hooks = [], effects = [], requests = [];
  let cursor = 0, tree;
  const react = {
    useState(initial) {
      const index = cursor++;
      hooks[index] ??= { value: initial };
      return [hooks[index].value, value => {
        hooks[index].value = typeof value === "function" ? value(hooks[index].value) : value;
      }];
    },
    useMemo: factory => factory(),
    useEffect(effect, deps) {
      const index = cursor++, previous = hooks[index];
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        const hook = { deps, cleanup: previous?.cleanup };
        hooks[index] = hook;
        effects.push(() => { hook.cleanup?.(); hook.cleanup = effect(); });
      }
    },
  };
  const Page = tsLoader({ react })("app/admin/page.tsx").default;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    requests.push({ url, signal: options.signal, resolve: value => resolve(Response.json(value)), reject });
  });
  function render() {
    cursor = 0;
    tree = Page();
    while (effects.length) effects.shift()();
    return tree;
  }
  const nodes = node => !node || typeof node !== "object" ? [] : Array.isArray(node)
    ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
  const text = node => !node || typeof node !== "object" ? String(node ?? "") : Array.isArray(node)
    ? node.map(text).join("") : text(node.props?.children);
  return {
    requests, render,
    click(label) {
      const button = nodes(tree).find(node => node.type === "button" && text(node).includes(label));
      assert.ok(button, label); button.props.onClick(); render(); render();
    },
    shownDetail() {
      return nodes(tree).find(node => typeof node.type === "function" && node.props.title === "セッション")
        ?.props.children[0].props.href;
    },
    shownLogs() {
      return nodes(tree).filter(node => typeof node.type === "function" && node.props.body !== undefined)
        .map(node => node.props.body);
    },
    error() { return text(tree).includes("セッション詳細を取得できません"); },
    async start() {
      render(); requests[0].resolve({ sessions: [summary("a"), summary("b")] });
      await tick(); render();
    },
    close() { hooks.forEach(hook => hook?.cleanup?.()); globalThis.fetch = originalFetch; },
  };
}

test("admin refresh reloads the selected detail as well as the list", async () => {
  const f = fixture();
  try {
    await f.start(); f.requests[1].resolve(detail("a")); await tick(); f.render();
    assert.equal(f.shownDetail(), "/admin/nonverbal/a");
    f.click("更新");
    assert.deepEqual(f.requests.slice(2).map(r => r.url), ["/api/admin/sessions", "/api/admin/session/a"]);
    assert.equal(f.shownDetail(), undefined);
    f.requests[2].resolve({ sessions: [summary("a"), summary("b")] });
    f.requests[3].resolve(detail("a", "new log")); await tick(); f.render();
    assert.equal(f.shownDetail(), "/admin/nonverbal/a");
    assert.deepEqual(f.shownLogs(), ["new log"]);
  } finally { f.close(); }
});

for (const staleResult of ["success", "failure"]) {
  test(`old admin detail ${staleResult} cannot replace a newer selection`, async () => {
    const f = fixture();
    try {
      await f.start();
      const old = f.requests[1];
      f.click("b");
      assert.equal(old.signal.aborted, true);
      f.requests[2].resolve(detail("b")); await tick(); f.render();
      assert.equal(f.shownDetail(), "/admin/nonverbal/b");
      if (staleResult === "success") old.resolve(detail("a")); else old.reject(Error("late failure"));
      await tick(); f.render();
      assert.equal(f.shownDetail(), "/admin/nonverbal/b");
      assert.equal(f.error(), false);
    } finally { f.close(); }
  });
}

test("an older list response cannot undo a refresh", async () => {
  const f = fixture();
  try {
    f.render(); const old = f.requests[0]; f.click("更新");
    f.requests[1].resolve({ sessions: [summary("b")] }); await tick(); f.render();
    old.resolve({ sessions: [summary("a")] }); await tick(); f.render();
    assert.equal(old.signal.aborted, true);
    assert.equal(f.requests.at(-1).url, "/api/admin/session/b");
  } finally { f.close(); }
});

test("an empty refreshed list clears the selected record and cancels its request", async () => {
  const f = fixture();
  try {
    await f.start(); f.click("更新");
    const pendingDetail = f.requests.at(-1);
    f.requests[2].resolve({ sessions: [] }); await tick(); f.render();
    assert.equal(pendingDetail.signal.aborted, true);
    pendingDetail.resolve(detail("a")); await tick(); f.render();
    assert.equal(f.shownDetail(), undefined);
  } finally { f.close(); }
});
