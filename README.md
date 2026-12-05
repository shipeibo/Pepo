# Pepo

A fast, AI-powered desktop image viewer, asset library, and inspiration board built with Electron.

## Key Features

- **Fast Image & Media Viewing**: Smooth viewing experience for images, PSDs, videos, GIFs (including frame-by-frame inspection), and 3D previews.
- **Inspiration Board / Canvas**: Infinite canvas with sticky notes, frames, freehand drawing, connectors, guide lines, eyedropper, screenshots, templates, presentation mode, and multi-format export (PNG 1x–4x, transparent/white background, Word).
- **AI Smart Tagging & Search**: Local & remote AI-assisted image classification, captioning, and semantic search.
- **Folder Sync & Asset Library**: Real-time folder synchronization, duplicate detection, and color/source-based filtering.
- **Productivity Tools**: Screen-pinned screenshots, quick send-to-design-software shortcuts, and channel crop preflight.

## Tech Stack

- **Desktop Shell**: Electron (`main.js`, `preload.js`)
- **Frontend**: HTML/CSS/JavaScript (`ImageViewer.html`, `ui/`)
- **Core Modules**: Local host & file operations (`libhost.js`, `fsops.js`, `psdfast.js`, `ai.js`, `lib/`)

## Getting Started

```bash
npm install
npx electron .
```
