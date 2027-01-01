# Fixtures

Compiled L0187 boards (reports removed), from the test programs in
`graffiticode/languages/l0187/crates/core/tests/programs/` of the same names. To refresh after a
compiler change, from `languages/l0187/crates/core`:

```bash
cargo run -q --example fixtures   # writes packages/view/embed/fixtures.json
```

then copy each fixture's `data` (without `report`) here.

`software/` holds compiled L0189 programs as the language server answers `/compile` (`{data}` or
`{data: null, errors}`), from `graffiticode/languages/l0189/crates/core/tests/programs/`. To
refresh, from `languages/l0189/crates/core`:

```bash
cargo run -q --example fixtures -- task-path task-path-moved function-level collapsed invalid-dangling-call
```

and write each entry to `software/<name>.json`.

Four of them are **displays**: a program compiled with an input (contract §10), as the api answers
`POST /compile {id, data: input}` for a frame, from the same test programs:

| fixture | program | input |
|---|---|---|
| `task-path-display` | `task-path` | `{"view": "default"}` |
| `task-path-open-storage` | `task-path` | `{"view": "default", "overrides": {"expand": ["lang", "storage"]}}` |
| `task-path-moved-display` | `task-path-moved` | `{"view": "default"}` |
| `task-path-pinned` | `task-path` | `{"view": "default", "pins": {"storage": [920, 400]}}` |

To refresh them, compile each program with its input through `graffiticode_l0000::Compiler::compile(ast, input, …)`
with `graffiticode_l0189::L0189` (as `examples/fixtures.rs` does with `{}`).
