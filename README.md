# Graffiticode Figma Plugin

A FigJam and Figma Design plugin that renders Graffiticode content. It fetches compiled data from the Graffiticode API and creates native nodes.

In **Figma Design** it draws **software views** compiled by L0189: a snapshot of a codebase's modules, functions (with `path:line`) and calls, in one frame per item.

It draws **FigJam boards** compiled by L0186 (and by its predecessor L0172): sticky notes, text, shapes with text, sections, stamps and connectors. An L0186 program that starts with `save-to-figjam "<FigJam link>"` names the file this plugin draws it into.

## Setup

```bash
npm install
npm run build
```

## Loading the plugin in Figma

1. Open a FigJam board (boards) or a Figma Design file (software views) in the Figma desktop app
2. Go to **Plugins > Development > Import plugin from manifest...**
3. Select the `manifest.json` file from this repo
4. The plugin appears under **Plugins > Development > Graffiticode**

## Using the plugin

1. Run the plugin from **Plugins > Development > Graffiticode**
2. Enter your Graffiticode **API Key**
3. Add one or more Graffiticode **Item IDs** (e.g. `2FGK3MRsba`)
4. Click **Watch**: the plugin draws each checked item and redraws it whenever it changes (polling every 3s)

The API key is exchanged (via `auth.graffiticode.org`) for a Firebase ID token, cached for 55 minutes. Each item's compiled data comes from the console GraphQL query `itemData(id)`; `{data, errors}` and `_` wrappers are peeled off, and compile errors are shown instead of drawing.

### What happens on a draw

- The item's previously drawn nodes on the current FigJam page are removed (they are tagged with plugin data `source` and `itemId`)
- New nodes are created from the compiled board, and the viewport frames them
- If the board was saved to a different FigJam file (`fileKey`), nothing is drawn and the plugin says which file it belongs to (when the plugin can read the current file's key)

### Pages

An L0186 board has one or more pages. The plugin API cannot create pages in FigJam, so the plugin draws one page into the current FigJam page: the board page with the same name, or else the first. To draw another page, switch to (or rename) a FigJam page with that page's name and draw again; the status line lists the board's other pages.

### Software views (Figma Design)

A `software-view` (L0189) is drawn into one top-level frame per item: a header (scope, repository, revision, read time, item id), a frame per laid-out module and function (nested as compiled, each tagged with plugin data `nodeId`), and a vector per drawn call, dashed when inferred. The compiler lays out everything; the plugin draws the boxes and routes as given.

- **Frames are bound.** Each frame has its own id (kept in the frame), and the Graffiticode console keeps its view, pins and what the plugin last drew. A duplicated frame gets its own id and is watched on its own.
- **Redraws update in place.** Boxes and calls are matched by id: ones that remain are updated, new ones added, and only the plugin's own layers that are gone are removed. Your notes and drawings are never touched; a note inside a box that goes away is moved into the frame, where it was. If drawing fails (a font that won't load, anything else), nothing the draw made is left and the frame stays as it was.
- **Moved modules stay put.** Drag a top-level module and the plugin reports its place; the next display lays out around it.
- **Newest draw wins.** Each draw has a sequence number; an older draw finishing late is discarded.
- **Failures are retried.** A display counts as drawn only when the sandbox says so. After a failure the same display is retried on later polls, backing off from 3s to once a minute, with the error and the try count shown. What was drawn (or the error) is reported to the console after each draw.
- **Errors are per item.** A failed fetch for one item is shown for that item, its drawing is kept, and every item keeps being watched.
- **Refresh** fetches and draws every checked item once, whether or not you are watching.

### Dev builds and fixtures

`npm run build:dev` adds a **Load fixture** control to the UI: a compiled response (`{data}` or `{data, errors}`), chosen as a file or pasted, is handled exactly like a fetched one, under the item id in the control (default `fixture:demo`). Load an error envelope and then a valid fixture under the same id to see recovery without restarting Watch. Compile fixtures with the local L0189 server (`POST /compile`) or `cargo run -q --example fixtures` in `graffiticode/languages/l0189/crates/core`. The release build (`npm run build`) leaves the control out, and a test checks it.

## The board contract

| Data shape | Language | Renderer |
|-----------|----------|----------|
| `{ type: "board", pages: [{ name, background?, nodes }], fileKey? }` | L0186 | `drawBoard`, one page |
| `{ type: "board", nodes: [...], fileKey? }` | L0172 | `drawBoard` |
| `{ type: "software-view", version: 1, snapshot, scope?, nodes, edges, view, layout }` | L0189 | `drawSoftwareView` (Design only) |

Nodes are `sticky`, `shape` (`shapeType` in Figma's enum spelling), `text`, `section` (with nested `nodes`), `stamp` and `connector` (`from`/`to` naming a node's id, text, a section's name or a stamp; a list; or `"*"`). L0186's SVG preview (`graffiticode/languages/l0186/packages/view/src/lib/layout.ts`) mirrors this file's placement rules — change them together.

## Adding a new renderer

1. Add a draw function in `src/code.ts` that accepts the compiled data and returns the number of items created
2. Register it in `getRenderer()` by matching the data shape
3. Rebuild with `npm run build`

## Project structure

```
manifest.json         -- Figma plugin manifest (FigJam and Figma Design)
src/code.ts           -- Plugin sandbox: color utils, renderers, entry point
src/ui.html           -- Plugin UI: item ID input, fetch, status display
src/watch.js          -- the UI's watch loop (per-item state, numbered draws, retries), inlined into ui.html
scripts/build-ui.mjs  -- builds dist/ui.html (inlines watch.js; --dev keeps the fixture loader)
```

## License

MIT
