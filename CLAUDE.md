# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build

```bash
npm run build          # Full build (TypeScript + copy UI)
npm run build:code     # TypeScript only → dist/code.js
npm run build:ui       # dist/ui.html: src/ui.html with src/watch.js inlined, fixture loader removed
npm run build:dev      # the same, keeping the dev-only fixture loader
```

npm test               # build, then node:test on test/*.test.mjs
```

The tests run the built `dist/code.js` in a VM against an in-memory `figma` (`test/figma-mock.mjs`)
and draw compiled L0187 boards from `test/fixtures/` (see its README to refresh them). No linter is
configured. TypeScript strict mode is enabled via `tsconfig.json`.

## Architecture

This plugin runs in FigJam (boards) and Figma Design (L0189 software views): `editorType: ["figjam", "figma"]` in manifest.json. Boards are refused outside FigJam and software views outside Design. It has the standard Figma plugin two-process architecture:

- **Sandbox** (`src/code.ts` → `dist/code.js`): Runs in Figma's plugin sandbox with access to the Figma document API. Contains color utilities, renderer functions, and the message handler entry point. TypeScript compiles with `module: "none"` (no bundler, single output file).
- **UI** (`src/ui.html` → `dist/ui.html`): Runs in an iframe. Handles user input (API key, item IDs), fetches each item's compiled data through the console GraphQL `itemData(id)` query, polls for changes, and sends it to the sandbox via `postMessage`.

Communication flow: UI fetches JSON from Graffiticode API → sends `{type: 'draw', data}` message to sandbox → sandbox selects a renderer via `getRenderer()` and creates FigJam nodes → posts `draw-complete` or `error` back to UI.

## Auth / fetch chain (UI side)

1. `auth.graffiticode.org/authenticate/api-key` — exchange the API key for a Firebase custom token, then `identitytoolkit.googleapis.com` for an ID token (cached 55 min).
2. `console.graffiticode.org/api` — GraphQL `itemData(id)` returns the item's compiled JSON. `{data, errors}` and `_` wrappers are peeled off in any order; errors stop the watch.

## The board contract

`getRenderer()` matches `data.type === 'board'` → `drawBoard`. Two producers:

- **L0186** (`graffiticode/languages/l0186`): `{type: "board", pages: [{name, background?, nodes}], fileKey?}`. FigJam's plugin API cannot create pages, so `pickPage` draws the page named like `figma.currentPage`, else the first. `fileKey` (from `save-to-figjam`) must match `figma.fileKey` when the plugin can read it (`wrongFile`).
- **L0172** (legacy): `{type: "board", nodes, fileKey?}`.
- **L0187** (`graffiticode/languages/l0187`): `{type: "board", positioned: 1, pages: [{id, name, nodes, …}], …}`.
  The compiler has measured, sized, placed and routed everything, so a positioned board is drawn
  exactly as given (`isPositioned`, every difference gated on it):
  - connector ends are stickies, shapes and textboxes **by id only** (no text fallback; sections
    and stamps are never ends); an unknown id is an error and the item's nodes are removed;
  - self-loops are drawn (as their waypoint legs); every connector is straight legs between the
    compiled `fromSide`/`toSide` magnets and `waypoints`;
  - text gets its compiled `width` (`textAutoResize = "HEIGHT"`), stickies `isWideWidth` from `wide`,
    shapes keep FigJam's stroke colour unless `stroke` is given;
  - sections keep their compiled box, members their absolute places (no auto-fit, no re-centring);
  - `route`, `lines`, `labelBox`, `content` are for the preview and ignored;
  - pages are chosen **by id**: the FigJam page's plugin data `gc-page-ids` maps each item to its
    board page (`{itemId: pageId}`), defaulting to the first; the UI shows a picker per item for
    multi-page boards (`pages` / `bind-page` messages). A binding to a page id the board no longer
    has is reported and dropped, never redirected. Positioned nodes carry `pluginData('nodeId')`.
  The compiler models the plugin's label leg (`floor((legs − 1) / 2)`) and corner rounding — change
  them only together with `languages/l0187/crates/core/src/route.rs`.

Nodes: `sticky`, `shape`, `text`, `section` (children drawn first, section fitted to them + 24px and children centred), `stamp` (a 40px circle + emoji), `connector` (ends by `primaryKey`: id else text, a section's name, a stamp's reaction; lists and `"*"` fan out). L0186's SVG preview mirrors these placement rules in `languages/l0186/packages/view/src/lib/layout.ts` — **change both together**, or the preview stops matching what the plugin draws.

All nodes are tagged `pluginData('source', 'graffiticode')` and `('itemId', …)`; a redraw clears the item's nodes on the current page only, so each FigJam page can hold a different board page.

## Network

The plugin can only reach hosts listed in `manifest.json` → `networkAccess.allowedDomains` (currently: api, auth, console graffiticode.org + identitytoolkit.googleapis.com). Any new backend call requires adding the host here. All fetches run in the UI iframe (sandbox has no network access).

## Reloading after changes

Rebuild with `npm run build`, then in Figma use **Plugins → Development → Graffiticode** again — Figma reloads `dist/` each run. No hot reload.

## Software views (L0189)

`isSoftwareView(data)` (`type: "software-view"`, `version: 1`) → `drawSoftwareView(itemId, data, seq)`, outside `getRenderer`/`draw`, which stay the FigJam path. One top-level frame per item (plugin data `kind: "software-view"`), found again by `itemId`; children are frames per laid-out box (`nodeId`, `kind` module/function) and vectors per route (`nodeId` = drawn edge id, `calls`). Boxes and routes are the compiler's `layout` (`languages/l0189/crates/core/src/layout.rs`), drawn as given.

- The replacement is built beside the current frame and swapped in only when complete; any error deletes every node the draw made and keeps the current frame.
- `latestSeq[itemId]`: a draw older than the newest started is discarded (`draw-superseded`), checked after the font wait and again before the swap.
- Fonts (Inter Regular, Medium, Semi Bold) load together before anything is created; one that fails fails the draw.
- The sandbox answers every numbered draw with `drawn`, `draw-failed` or `draw-superseded`; `src/watch.js` records a payload as drawn only on `drawn`, retries a failed one with backoff (3s doubling to 60s), and keeps errors per item (`watch.test.mjs`).
- Fixtures: `test/fixtures/software/*.json`, `/compile` answers from `cargo run -q --example fixtures` in `languages/l0189/crates/core`.
