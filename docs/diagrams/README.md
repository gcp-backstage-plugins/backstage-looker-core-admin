# Diagram sources

The two diagrams of the [README](../../README.md#how-it-works), light and dark, are generated from code in Excalidraw
style, with their sources next to them.

| Diagram | Shows | Follows |
|---|---|---|
| `functional` | The path of a seat request, from the REST API to the Google Group | `router.ts`, `AccessService.ts` and `membershipWriter.ts` in `plugins/looker-core-admin-backend/src/service/`; `policy.ts` and `queue.ts` in `plugins/looker-core-admin-common/src/engine/` |
| `architecture` | The packages, what they talk to, the adopter kit, the CI | `plugins/*/src/`, `plugins/looker-core-admin-backend/src/plugin.ts`, `templates/`, `.github/workflows/` |

- `gen.py OUTDIR`: layout as code, writes the four `.excalidraw` scenes. Seeds are fixed: a second run gives the same
  files. Change `gen.py`, never a scene: the next run overwrites it.
- `render.py OUTDIR NAME...`: exports each scene to a self-contained `.svg` (Excalifont embedded) and a 2x `.png`
  preview through headless Chrome (`$CHROME`, default: the macOS location), then stamps the SVG with
  `.harness/scripts/diagrams-render.py --stamp`. CI runs the same script with `--check`: it fails when an SVG was not
  exported from the scene next to it.

`render.py` needs a tools folder that is not committed (`$EXCALIDRAW_TOOLS`): Excalidraw's `exportToSvg` bundled for
the browser, and the Excalifont files. Build it once, outside the repository (Node.js and npm):

```sh
tools=$HOME/.cache/excalidraw-tools && mkdir -p "$tools" && cd "$tools"
npm init -y >/dev/null
npm install --no-fund --no-audit --save-exact \
  @excalidraw/excalidraw@0.18.0 react@18.3.1 react-dom@18.3.1 esbuild@0.25.12
printf '%s\n' 'export { exportToSvg } from "@excalidraw/excalidraw";' >entry.js
npx esbuild entry.js --bundle --minify --format=iife --global-name=ExcalidrawLib \
  --define:process.env.NODE_ENV='"production"' --define:import.meta.env='{}' \
  --define:import.meta.url='"http://localhost/"' --loader:.css=empty \
  --outfile=excalidraw.bundle.js
mkdir -p fonts && cp -R node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont fonts/
```

Then, from the root of the repository:

```sh
python3 docs/diagrams/gen.py docs/diagrams
EXCALIDRAW_TOOLS=$HOME/.cache/excalidraw-tools python3 docs/diagrams/render.py docs/diagrams \
  functional functional-dark architecture architecture-dark
rm docs/diagrams/*.png   # previews: look at them, do not commit them
```

Update a diagram in the same PR as the change it describes.
