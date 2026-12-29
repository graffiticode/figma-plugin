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
