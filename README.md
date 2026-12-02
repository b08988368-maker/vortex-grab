# VortexGrab

Desktop video/audio grabber. Electron front end, Node/TypeScript backend, browser extension for link capture.

## Layout

```
backend/      Express API + aria2 download engine (TypeScript)
desktop/      Electron shell + renderer (TypeScript, Vite/Tailwind)
extension/    Browser extension that hands links to the backend
scripts/      Build and packaging helpers
_pack/        Packaging config
```

## Requirements

- Node.js 20+
- Windows 10/11 for the packaged installer (the backend shells out to `aria2c.exe`)

## Install

```
npm install
npm --prefix backend install
npm --prefix desktop install
```

## Run in development

```
npm start
```

That builds the backend, then launches the Electron app pointed at it.

Or run the two halves separately:

```
npm --prefix backend run build && npm --prefix backend start
npm --prefix desktop run dev
```

## Build the Windows installer

```
npm --prefix desktop run build
npm --prefix desktop run dist
```

Artefacts land in `desktop/release/`:

- `VortexGrab-Setup-1.0.0.exe` — NSIS installer
- `VortexGrab-Portable-1.0.0.exe` — single-file portable build

The packaged builds are attached to this repo's **Releases** page rather than committed, because each is ~160 MB and GitHub rejects any single file over 100 MB.

## Configuration

Settings live in the app, backed by `settingsStore`. The aria2 binary is resolved at runtime; `binaryVerifier` checks it before launching.

## Notes

- Downloads are written through aria2, so resume and multi-connection work the same as the CLI.
- `directProber` falls back to a plain HTTPS stream for hosts aria2 cannot handle.
- Cookies are pulled from the browser for authenticated sources (`utils/cookies.ts`).
