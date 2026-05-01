const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const MarkdownIt = require("markdown-it");
const markdownItAnchor = require("markdown-it-anchor");
const puppeteer = require("puppeteer");

const rootDir = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const shouldOpen = args.includes("--open");
const shouldShowHelp = args.includes("--help") || args.includes("-h");
const explicitArgs = args.filter((arg) => !["--open", "--help", "-h"].includes(arg));

const usage = `Usage:
  npm run pdf -- <input.md> [output.pdf]
  node scripts/build-pdf.js <input.md> [output.pdf] [--open]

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
    <div class="eyebrow">Navigation</div>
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
    ["Source", documentInfo.sourceName],
  ].filter(([, value]) => value);

  return `<section class="cover page-break-after">
    <div class="cover-grid">
      <div>
        <div class="eyebrow">Document</div>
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

const createMarkdownRenderer = () => {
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

  const originalFence = markdown.renderer.rules.fence;
  markdown.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const language = token.info.trim().split(/\s+/)[0].toLowerCase();

    if (language === "mermaid") {
      return `<figure class="diagram-card page-break-avoid">
        <div class="diagram-toolbar">Diagramme Mermaid</div>
        <div class="mermaid">${escapeHtml(token.content)}</div>
      </figure>`;
    }

    return originalFence(tokens, index, options, env, self);
  };

  return markdown;
};

const buildHtml = (source, markdown, tokens, documentInfo) => {
  const mermaidBundle = readMermaidBundle();
  const content = markdown.render(source);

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
      font-size: 34px;
      color: var(--brand-dark);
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
      width: 100% !important;
      max-width: 100% !important;
      max-height: 235mm !important;
      height: auto !important;
      font-family: Inter, ui-sans-serif, system-ui, sans-serif !important;
    }

    .mermaid svg text,
    .mermaid svg .nodeLabel,
    .mermaid svg .edgeLabel {
      font-size: 13px !important;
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
        useMaxWidth: true,
        htmlLabels: true,
        curve: "basis",
        nodeSpacing: 28,
        rankSpacing: 34,
        padding: 10
      },
      er: {
        useMaxWidth: true,
        layoutDirection: "TB",
        minEntityWidth: 110,
        minEntityHeight: 75,
        entityPadding: 12
      },
      themeVariables: {
        fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif",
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

  const source = fs.readFileSync(inputPath, "utf8");
  const markdown = createMarkdownRenderer();
  const tokens = markdown.parse(source, {});
  const documentInfo = getDocumentInfo(source, inputPath);
  const html = buildHtml(source, markdown, tokens, documentInfo);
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

    await page.setContent(html, { waitUntil: ["domcontentloaded", "networkidle0"] });
    await page.waitForFunction("window.__MERMAID_RENDERED__ === true", { timeout: 30000 });

    const diagramErrors = await page.$$eval(".diagram-error", (nodes) => nodes.map((node) => node.textContent));
    if (diagramErrors.length > 0) {
      throw new Error(`Mermaid failed to render:\n${diagramErrors.join("\n\n")}`);
    }

    await page.pdf({
      path: outputPath,
      format: "A4",
      landscape: false,
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      margin: {
        top: "14mm",
        right: "13mm",
        bottom: "15mm",
        left: "13mm",
      },
      headerTemplate: `<div style="width:100%;font:9px Inter,Arial,sans-serif;color:#667085;padding:0 13mm;display:flex;justify-content:space-between;">
        <span>${escapeHtml(documentInfo.title)}</span>
        <span>${escapeHtml(documentInfo.metadata.reference || documentInfo.sourceName)}</span>
      </div>`,
      footerTemplate: `<div style="width:100%;font:9px Inter,Arial,sans-serif;color:#667085;padding:0 13mm;display:flex;justify-content:space-between;">
        <span>Généré depuis ${escapeHtml(documentInfo.sourceName)}</span>
        <span>Page <span class="pageNumber"></span>/<span class="totalPages"></span></span>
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
