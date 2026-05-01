# Markdown → Fancy PDF

This folder converts any Markdown file into a polished portrait PDF with rendered Mermaid diagrams.

## Usage

```bash
npm install
npm run pdf -- input.md
```

Output defaults to the same basename as the input:

- `input.pdf`
- `input.html`

Optional:

```bash
npm run pdf -- input.md output.pdf
npm run pdf:open
node scripts/build-pdf.js --help
```

## Implementation

- `scripts/build-pdf.js` renders Markdown with `markdown-it`.
- Mermaid blocks are rendered inside Chromium through `puppeteer`.
- The PDF uses A4 portrait with Mermaid diagrams scaled to the printable width.
