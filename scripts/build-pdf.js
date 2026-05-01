const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const MarkdownIt = require("markdown-it");
const markdownItAnchor = require("markdown-it-anchor");
const puppeteer = require("puppeteer");

const rootDir = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const shouldOpen = args.includes("--open");
const reportMode = args.includes("--report");
const shouldShowHelp = args.includes("--help") || args.includes("-h");
const explicitArgs = args.filter(
  (arg) => !["--open", "--report", "--help", "-h"].includes(arg),
);

const usage = `Usage:
  npm run pdf -- <input.md> [output.pdf]
  node scripts/build-pdf.js <input.md> [output.pdf] [--open] [--report]

Options:
  --open    Open the generated PDF after building.
  --report  Force formal report style (Times New Roman / Arial 12pt,
            line spacing 1.5, justified, 2.5 cm margins).

If <output.pdf> is omitted, the PDF is written next to the input file with the same basename.`;

const findDefaultInput = () => {
  const candidates = fs
    .readdirSync(rootDir)
    .filter((fileName) => {
      const lowerName = fileName.toLowerCase();
      return (
        lowerName.endsWith(".md") &&
        lowerName !== "readme.md" &&
        !lowerName.endsWith("-original.md")
      );
    })
    .sort();

  if (candidates.length === 1) {
    return path.join(rootDir, candidates[0]);
  }

  if (candidates.length === 0) {
    throw new Error(`No markdown input found.\n\n${usage}`);
  }

  throw new Error(
    `Multiple markdown files found: ${candidates.join(", ")}\nPass the input file explicitly.\n\n${usage}`,
  );
};

const normalizePdfPath = (filePath) =>
  path.extname(filePath).toLowerCase() === ".pdf" ? filePath : `${filePath}.pdf`;

if (shouldShowHelp) {
  console.log(usage);
  process.exit(0);
}

const inputPath = path.resolve(rootDir, explicitArgs[0] || findDefaultInput());
const outputPath = normalizePdfPath(
  path.resolve(
    rootDir,
    explicitArgs[1] || path.join(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}.pdf`),
  ),
);

const escapeHtml = (value) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const stripMarkdown = (value) =>
  value
    .replace(/<[^>]+>/g, "")
    .replace(/[*_`~>#-]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const findMetadata = (source, labels) => {
  for (const label of labels) {
    const pattern = new RegExp(
      `\\*\\*${escapeRegExp(label)}\\s*:\\*\\*\\s*([\\s\\S]*?)(?=\\s+\\*\\*[^:*\\n]+\\s*:\\*\\*|\\n\\s*\\n|$)`,
      "im",
    );
    const match = source.match(pattern);
    if (match?.[1]?.trim()) {
      return stripMarkdown(match[1]);
    }
  }

  return "";
};

const inferSubtitle = (source, metadata) => {
  if (metadata.project) return metadata.project;

  const firstParagraph = source
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .find((block) => block && !block.startsWith("#") && !block.startsWith("```") && !block.startsWith("|"));

  return firstParagraph ? stripMarkdown(firstParagraph).slice(0, 140) : "";
};

const slugify = (value) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const inlineMermaidIncludes = (source, baseDir) => {
  const includePattern = /^```mermaid([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;
  return source.replace(includePattern, (match, infoTail) => {
    const fileMatch = infoTail.match(/\bfile=(\S+)/);
    if (!fileMatch) return match;
    const filePath = fileMatch[1];
    const otherInfo = infoTail.replace(/\bfile=\S+/, "").replace(/\s+/g, " ").trim();
    const resolved = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(baseDir, filePath);
    try {
      const content = fs.readFileSync(resolved, "utf8").replace(/\s+$/, "");
      const newInfo = otherInfo ? "mermaid " + otherInfo : "mermaid";
      return "```" + newInfo + "\n" + content + "\n```";
    } catch (error) {
      const message = error.code === "ENOENT"
        ? "Mermaid include not found: " + filePath
        : "Mermaid include error (" + filePath + "): " + error.message;
      return "```\n" + message + "\n```";
    }
  });
};

const wrapLandscapeSections = (source) => {
  const lines = source.split("\n");
  const fenceWithLandscape = /^```mermaid\b[^\n]*\blandscape\b/;
  const closingFence = /^```[ \t]*$/;
  const headingLine = /^#{1,6}[ \t]/;
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!fenceWithLandscape.test(line)) {
      out.push(line);
      i += 1;
      continue;
    }
    let close = i + 1;
    while (close < lines.length && !closingFence.test(lines[close])) close += 1;
    if (close >= lines.length) {
      out.push(line);
      i += 1;
      continue;
    }
    let end = close + 1;
    while (end < lines.length) {
      if (headingLine.test(lines[end])) break;
      if (fenceWithLandscape.test(lines[end])) break;
      end += 1;
    }
    while (end > close + 1 && lines[end - 1].trim() === "") end -= 1;
    const cleanedFence = line.replace(/\s+\blandscape(?:=\w+)?\b/, "");
    out.push("");
    out.push('<div class="diagram-landscape-page">');
    out.push("");
    out.push(cleanedFence);
    for (let m = i + 1; m <= close; m += 1) out.push(lines[m]);
    for (let m = close + 1; m < end; m += 1) out.push(lines[m]);
    out.push("");
    out.push("</div>");
    out.push("");
    i = end;
  }
  return out.join("\n");
};

const readMermaidBundle = () => {
  const packagePath = require.resolve("mermaid/package.json");
  const bundlePath = path.join(path.dirname(packagePath), "dist", "mermaid.min.js");
  return fs.readFileSync(bundlePath, "utf8");
};

const collectHeadings = (tokens) => {
  const headings = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "heading_open") continue;

    const level = Number(token.tag.replace("h", ""));
    const inline = tokens[index + 1];
    if (!inline || inline.type !== "inline") continue;

    const title = inline.content.trim();
    if (!title || level > 3) continue;

    headings.push({
      level,
      title,
      id: slugify(title),
    });
  }

  return headings;
};

const buildToc = (headings) => {
  const tocItems = headings
    .filter((heading) => heading.level <= 2)
    .map(
      (heading) =>
        `<li class="toc-level-${heading.level}"><a href="#${heading.id}">${escapeHtml(
          heading.title,
        )}</a></li>`,
    )
    .join("");

  return `<section class="toc page-break-after">
    <h1>Sommaire</h1>
    <ol>${tocItems}</ol>
  </section>`;
};

const getDocumentInfo = (source, inputFilePath) => {
  const title = stripMarkdown(source.match(/^#\s+(.+)$/m)?.[1] || path.basename(inputFilePath, path.extname(inputFilePath)));
  const metadata = {
    project: findMetadata(source, ["Projet", "Project"]),
    client: findMetadata(source, ["Client", "Customer"]),
    author: findMetadata(source, ["Prestataire", "Auteur", "Author"]),
    date: findMetadata(source, ["Date"]),
    reference: findMetadata(source, ["Référence", "Reference", "Ref"]),
  };

  return {
    title,
    subtitle: inferSubtitle(source, metadata),
    metadata,
    sourceName: path.basename(inputFilePath),
  };
};

const buildCover = (documentInfo) => {
  const metadataRows = [
    ["Client", documentInfo.metadata.client],
    ["Auteur", documentInfo.metadata.author],
    ["Date", documentInfo.metadata.date],
    ["Référence", documentInfo.metadata.reference],
  ].filter(([, value]) => value);

  return `<section class="cover page-break-after">
    <div class="cover-grid">
      <div>
        <h1>${escapeHtml(documentInfo.title)}</h1>
        ${documentInfo.subtitle ? `<p class="subtitle">${escapeHtml(documentInfo.subtitle)}</p>` : ""}
      </div>
      <div class="cover-card">
        <dl>${metadataRows
          .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
          .join("")}</dl>
      </div>
    </div>
  </section>`;
};

const toFileUrl = (absolutePath) =>
  "file://" + absolutePath.replace(/\\/g, "/").replace(/ /g, "%20");

const isExternalUrl = (value) => /^([a-z][a-z0-9+.-]*:|\/\/|data:|#)/i.test(value);

const createMarkdownRenderer = (baseDir) => {
  const markdown = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: true,
    breaks: false,
  }).use(markdownItAnchor, {
    slugify,
    permalink: markdownItAnchor.permalink.linkInsideHeader({
      symbol: "#",
      class: "heading-anchor",
      placement: "after",
      ariaHidden: true,
    }),
  });

  if (baseDir) {
    markdown.renderer.rules.image = (tokens, idx, options, env, self) => {
      const token = tokens[idx];
      const src = token.attrGet("src");
      if (src && !isExternalUrl(src)) {
        token.attrSet("src", toFileUrl(path.resolve(baseDir, src)));
      }
      return self.renderToken(tokens, idx, options);
    };
  }

  const originalFence = markdown.renderer.rules.fence;
  markdown.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const language = token.info.trim().split(/\s+/)[0].toLowerCase();

    if (language === "mermaid") {
      const info = token.info.trim();
      const landscape = /\blandscape\b/.test(info);
      const cardClass = "diagram-card page-break-avoid" + (landscape ? " diagram-landscape-page" : "");
      return `<figure class="${cardClass}">
        <div class="diagram-toolbar">Diagramme Mermaid${landscape ? " — Page paysage" : ""}</div>
        <div class="mermaid">${escapeHtml(token.content)}</div>
      </figure>`;
    }

    return originalFence(tokens, index, options, env, self);
  };

  return markdown;
};

const reportStyles = `
    @page {
      size: A4 portrait;
      margin: 25mm;
    }

    @page diagram-landscape {
      size: A4 landscape;
      margin: 25mm;
    }

    html, body, .document, .document p, .document li, .document blockquote,
    .document td, .document th, .document dt, .document dd {
      font-family: "Times New Roman", Times, serif;
    }

    .document {
      font-size: 12pt;
      line-height: 1.5;
      text-align: justify;
    }

    .document p,
    .document li,
    .document blockquote,
    .document dd {
      text-align: justify;
    }

    .document h1,
    .document h2,
    .document h3,
    .document h4,
    .document h5,
    .document h6 {
      font-family: Arial, Helvetica, sans-serif;
      text-align: left;
    }

    .cover {
      min-height: 240mm;
    }
  `;

const buildHtml = (source, markdown, tokens, documentInfo, options = {}) => {
  const mermaidBundle = readMermaidBundle();
  const content = markdown.render(source);
  const extraStyles = options.reportMode ? reportStyles : "";

  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(documentInfo.title)}</title>
  <style>
    :root {
      --ink: #253044;
      --muted: #6e788a;
      --line: #e2e7ef;
      --paper: #ffffff;
      --soft: #f7f8fb;
      --brand: #6e86ad;
      --brand-dark: #425777;
      --accent: #6ca6a6;
      --warning: #d8b96b;
      --danger: #bd6f68;
      --shadow: 0 10px 24px rgba(37, 48, 68, 0.08);
    }

    @page {
      size: A4 portrait;
      margin: 14mm 13mm 15mm;
    }

    @page diagram-landscape {
      size: A4 landscape;
      margin: 13mm 14mm 15mm;
    }

    .diagram-landscape-page {
      page: diagram-landscape;
      page-break-before: always;
      page-break-after: always;
      margin: 0;
    }

    .diagram-landscape-page > .diagram-card {
      margin-top: 0;
    }

    .diagram-landscape-page .mermaid svg {
      max-height: 140mm !important;
    }

    .diagram-landscape-page > p,
    .diagram-landscape-page > p em,
    .diagram-landscape-page > p strong {
      font-size: 11px;
    }

    * {
      box-sizing: border-box;
    }

    html {
      font-size: 14px;
      color: var(--ink);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.48;
      background: var(--paper);
    }

    body {
      margin: 0;
      counter-reset: h2;
    }

    .cover {
      min-height: 257mm;
      display: flex;
      align-items: center;
      padding: 16mm;
      color: white;
      background:
        radial-gradient(circle at 85% 12%, rgba(108, 166, 166, 0.35), transparent 24%),
        linear-gradient(135deg, #26374f 0%, #3f5878 52%, #5f8388 100%);
      border-radius: 18px;
      overflow: hidden;
      position: relative;
    }

    .cover::after {
      content: "";
      position: absolute;
      inset: auto -40mm -58mm auto;
      width: 145mm;
      height: 145mm;
      border: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 50%;
    }

    .cover-grid {
      position: relative;
      z-index: 1;
      display: grid;
      grid-template-columns: 1fr;
      gap: 16mm;
      width: 100%;
      align-items: end;
    }

    .cover h1 {
      margin: 8mm 0 5mm;
      max-width: 760px;
      font-size: 42px;
      line-height: 1.05;
      letter-spacing: -0.04em;
      color: white;
    }

    .subtitle {
      max-width: 620px;
      font-size: 20px;
      color: rgba(255, 255, 255, 0.84);
    }

    .cover-card {
      max-width: 128mm;
      padding: 8mm;
      background: rgba(255, 255, 255, 0.12);
      border: 1px solid rgba(255, 255, 255, 0.22);
      border-radius: 18px;
      backdrop-filter: blur(10px);
    }

    .cover-card dl {
      margin: 0;
    }

    .cover-card dt {
      margin-top: 4mm;
      color: rgba(255, 255, 255, 0.62);
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.12em;
      text-transform: uppercase;
    }

    .cover-card dt:first-child {
      margin-top: 0;
    }

    .cover-card dd {
      margin: 1mm 0 0;
      font-weight: 700;
    }

    .eyebrow {
      font-size: 11px;
      font-weight: 900;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      color: var(--accent);
    }

    .page-break-after {
      page-break-after: always;
    }

    .page-break-avoid {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    .toc {
      padding: 7mm 3mm;
    }

    .toc h1 {
      margin: 3mm 0 7mm;
      padding: 0;
      border: 0;
      font-size: 34px;
      color: var(--brand-dark);
      page-break-before: auto;
    }

    .toc ol {
      margin: 0;
      padding: 0;
      column-count: 1;
      column-gap: 0;
      list-style: none;
    }

    .toc li {
      break-inside: avoid;
      margin: 0 0 3mm;
      border-bottom: 1px solid var(--line);
      padding-bottom: 2mm;
    }

    .toc a {
      color: var(--ink);
      text-decoration: none;
      font-weight: 750;
    }

    .toc-level-2 {
      padding-left: 6mm;
    }

    .document {
      padding: 0 1mm;
    }

    h1,
    h2,
    h3,
    h4 {
      color: var(--brand-dark);
      line-height: 1.16;
      letter-spacing: -0.02em;
    }

    h1 {
      margin: 12mm 0 5mm;
      padding-bottom: 3mm;
      border-bottom: 3px solid var(--brand);
      font-size: 30px;
      page-break-before: always;
    }

    .document > h1:first-child {
      page-break-before: auto;
    }

    h2 {
      margin: 9mm 0 4mm;
      font-size: 22px;
      counter-increment: h2;
    }

    h3 {
      margin: 6mm 0 3mm;
      font-size: 17px;
    }

    h4 {
      margin: 5mm 0 2mm;
      color: #243858;
      font-size: 14px;
    }

    .cover h1 {
      margin: 8mm 0 5mm;
      padding: 0;
      max-width: 760px;
      border: 0;
      color: white;
      font-size: 46px;
      line-height: 1.05;
      letter-spacing: -0.04em;
      page-break-before: auto;
    }

    .heading-anchor {
      display: none;
    }

    p {
      margin: 0 0 3.2mm;
    }

    strong {
      color: #102a56;
      font-weight: 800;
    }

    a {
      color: var(--brand);
    }

    hr {
      margin: 8mm 0;
      border: 0;
      height: 1px;
      background: linear-gradient(90deg, transparent, var(--line), transparent);
    }

    blockquote {
      margin: 5mm 0;
      padding: 4mm 5mm;
      background: #f2f8ff;
      border-left: 5px solid var(--brand);
      border-radius: 0 12px 12px 0;
      color: #213552;
    }

    ul,
    ol {
      margin: 0 0 4mm 6mm;
      padding-left: 5mm;
    }

    li {
      margin: 1.2mm 0;
    }

    code {
      padding: 0.25em 0.42em;
      color: #324b6f;
      background: #f3f6fa;
      border: 1px solid #dfe7f0;
      border-radius: 5px;
      font-size: 0.92em;
      font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
    }

    pre {
      margin: 4mm 0;
      padding: 3.2mm;
      max-width: 100%;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
      color: #344154;
      background: #f3f4f6;
      border: 1px solid #d9dee7;
      border-radius: 10px;
      box-shadow: none;
    }

    pre code {
      padding: 0;
      color: inherit;
      background: transparent;
      border: 0;
      font-size: 11px;
    }

    table {
      width: 100%;
      margin: 5mm 0 7mm;
      border-collapse: separate;
      border-spacing: 0;
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 14px;
      font-size: 9.7px;
      box-shadow: 0 6px 18px rgba(37, 48, 68, 0.05);
      page-break-inside: avoid;
    }

    thead th {
      color: #ffffff;
      background: linear-gradient(135deg, #536987, #7d91ad);
      font-weight: 850;
      text-transform: none;
    }

    th,
    td {
      padding: 1.8mm 2mm;
      vertical-align: top;
      border-right: 1px solid var(--line);
      border-bottom: 1px solid var(--line);
    }

    tr:last-child td {
      border-bottom: 0;
    }

    th:last-child,
    td:last-child {
      border-right: 0;
    }

    tbody tr:nth-child(even) {
      background: #fafbfc;
    }

    .diagram-card {
      margin: 7mm 0 9mm;
      padding: 4mm;
      border: 1px solid #dbe3ee;
      border-radius: 18px;
      background:
        linear-gradient(#ffffff, #ffffff) padding-box,
        linear-gradient(135deg, rgba(110, 134, 173, 0.18), rgba(108, 166, 166, 0.18)) border-box;
      box-shadow: var(--shadow);
    }

    .diagram-toolbar {
      display: inline-flex;
      align-items: center;
      gap: 2mm;
      margin-bottom: 3mm;
      padding: 1.4mm 2.5mm;
      color: #425777;
      background: #f4f7fb;
      border: 1px solid #dbe5f0;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 900;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    .diagram-toolbar::before {
      content: "";
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 0 4px rgba(108, 166, 166, 0.12);
    }

    .mermaid {
      display: flex;
      justify-content: center;
      width: 100%;
      min-height: 30mm;
      overflow: visible;
    }

    .mermaid svg {
      width: auto !important;
      max-width: 100% !important;
      max-height: 235mm !important;
      height: auto !important;
      font-family: Inter, ui-sans-serif, system-ui, sans-serif !important;
    }

    .mermaid svg text,
    .mermaid svg .nodeLabel,
    .mermaid svg .edgeLabel,
    .mermaid svg foreignObject div,
    .mermaid svg foreignObject span,
    .mermaid svg .label,
    .mermaid svg .cluster-label {
      font-size: 22px !important;
    }

    .mermaid svg .edgeLabel {
      font-size: 19px !important;
    }

    .mermaid svg .cluster-label,
    .mermaid svg .clusterLabel {
      font-weight: 800 !important;
      font-size: 24px !important;
    }

    .diagram-error {
      padding: 4mm;
      color: #7a271a;
      background: #fff4ed;
      border: 1px solid #ffcfb8;
      border-radius: 12px;
      font-family: "SFMono-Regular", Consolas, monospace;
      white-space: pre-wrap;
    }

    em {
      color: #44546f;
    }

    img {
      max-width: 100%;
    }

    .figure-title,
    p:has(+ .diagram-card) {
      color: var(--muted);
    }

    @media print {
      .diagram-card,
      table,
      blockquote {
        break-inside: avoid;
      }
    }
    ${extraStyles}
  </style>
</head>
<body>
  ${buildCover(documentInfo)}
  ${buildToc(collectHeadings(tokens))}
  <main class="document">
    ${content}
  </main>
  <script>${mermaidBundle}</script>
  <script>
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "loose",
      deterministicIds: true,
      theme: "base",
      flowchart: {
        useMaxWidth: false,
        htmlLabels: true,
        curve: "basis",
        nodeSpacing: 28,
        rankSpacing: 34,
        padding: 10
      },
      er: {
        useMaxWidth: false,
        layoutDirection: "TB",
        minEntityWidth: 110,
        minEntityHeight: 75,
        entityPadding: 12
      },
      class: {
        useMaxWidth: false
      },
      sequence: {
        useMaxWidth: false
      },
      themeVariables: {
        fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif",
        fontSize: "22px",
        primaryColor: "#f3f6fa",
        primaryTextColor: "#253044",
        primaryBorderColor: "#9cadc4",
        lineColor: "#7a8799",
        secondaryColor: "#f4f8f5",
        tertiaryColor: "#faf7ef",
        background: "#ffffff",
        mainBkg: "#ffffff",
        nodeBorder: "#9cadc4",
        clusterBkg: "#fafbfc",
        clusterBorder: "#d3dce8",
        edgeLabelBackground: "#ffffff",
        noteBkgColor: "#faf7ef",
        noteTextColor: "#253044",
        noteBorderColor: "#d8b96b",
        titleColor: "#425777",
        textColor: "#253044"
      }
    });

    (async () => {
      const diagrams = [...document.querySelectorAll(".mermaid")];
      for (let index = 0; index < diagrams.length; index += 1) {
        const diagram = diagrams[index];
        const source = diagram.textContent;
        try {
          const result = await mermaid.render("diagram-" + index, source);
          diagram.innerHTML = result.svg;
        } catch (error) {
          diagram.innerHTML = '<pre class="diagram-error">Mermaid render error\\n' +
            String(error.message || error).replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char])) +
            "</pre>";
          diagram.closest(".diagram-card")?.classList.add("has-error");
        }
      }
      window.__MERMAID_RENDERED__ = true;
    })();
  </script>
</body>
</html>`;
};

const main = async () => {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input markdown not found: ${inputPath}`);
  }

  const rawSource = fs.readFileSync(inputPath, "utf8");
  const includedSource = inlineMermaidIncludes(rawSource, path.dirname(inputPath));
  const source = wrapLandscapeSections(includedSource);
  const markdown = createMarkdownRenderer(path.dirname(inputPath));
  const tokens = markdown.parse(source, {});
  const documentInfo = getDocumentInfo(source, inputPath);
  const html = buildHtml(source, markdown, tokens, documentInfo, { reportMode });
  const htmlPath = outputPath.replace(/\.pdf$/i, ".html");

  fs.writeFileSync(htmlPath, html);

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      console.error(error);
    });

    await page.goto(toFileUrl(htmlPath), { waitUntil: ["domcontentloaded", "networkidle0"] });
    await page.waitForFunction("window.__MERMAID_RENDERED__ === true", { timeout: 30000 });

    const diagramErrors = await page.$$eval(".diagram-error", (nodes) => nodes.map((node) => node.textContent));
    if (diagramErrors.length > 0) {
      throw new Error(`Mermaid failed to render:\n${diagramErrors.join("\n\n")}`);
    }

    const pdfMargin = reportMode
      ? { top: "25mm", right: "25mm", bottom: "25mm", left: "25mm" }
      : { top: "14mm", right: "13mm", bottom: "15mm", left: "13mm" };
    const footerFont = reportMode
      ? "9px 'Times New Roman', Times, serif"
      : "9px Inter,Arial,sans-serif";

    await page.pdf({
      path: outputPath,
      format: "A4",
      landscape: false,
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      margin: pdfMargin,
      headerTemplate: `<div></div>`,
      footerTemplate: `<div style="width:100%;font:${footerFont};color:#667085;text-align:center;">
        <span class="pageNumber"></span>
      </div>`,
    });
  } finally {
    await browser.close();
  }

  console.log(`HTML written to ${path.relative(rootDir, htmlPath)}`);
  console.log(`PDF written to ${path.relative(rootDir, outputPath)}`);

  if (shouldOpen) {
    execFile("open", [outputPath]);
  }
};

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
