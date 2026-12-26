#!/usr/bin/env node
'use strict';

const fs    = require('fs');
const path  = require('path');
const http  = require('http');
const https = require('https');

const VERSION = '1.0.1';

// ─── ANSI ─────────────────────────────────────────────────────────────────────
const isTTY  = process.stdout.isTTY;
const c      = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold   = t => c('1',  t);
const dim    = t => c('2',  t);
const red    = t => c('31', t);
const green  = t => c('32', t);
const yellow = t => c('33', t);
const cyan   = t => c('36', t);

// ─── Link extraction ──────────────────────────────────────────────────────────
function stripCodeBlocks(content) {
  // Replace fenced code blocks with blank lines (preserve line count)
  let out = content.replace(/^```[\s\S]*?^```/gm, m => m.split('\n').map(() => '').join('\n'));
  // Replace indented code blocks (4 spaces / tab prefix)
  out = out.replace(/^(?: {4}|\t).*/gm, '');
  // Replace inline code spans
  out = out.replace(/`[^`\n]+`/g, m => ' '.repeat(m.length));
  return out;
}

function extractLinks(content, filePath) {
  const stripped = stripCodeBlocks(content);
  const links = [];

  // Markdown links: [text](url) and [text](url "title")
  const mdLink = /\[([^\]]*)\]\(([^)]+)\)/g;
  let m;
  while ((m = mdLink.exec(stripped)) !== null) {
    const rawHref = m[2].split(/\s+"/)[0].trim();  // strip optional title
    const lineNum = stripped.slice(0, m.index).split('\n').length;
    links.push({ href: rawHref, text: m[1], line: lineNum, file: filePath });
  }

  // Reference-style link definitions: [id]: url
  const refDef = /^\s*\[([^\]]+)\]:\s*(\S+)/gm;
  while ((m = refDef.exec(stripped)) !== null) {
    const lineNum = stripped.slice(0, m.index).split('\n').length;
    links.push({ href: m[2], text: m[1], line: lineNum, file: filePath });
  }

  // HTML anchor hrefs: href="..." or href='...'
  const htmlHref = /href=["']([^"']+)["']/gi;
  while ((m = htmlHref.exec(stripped)) !== null) {
    const lineNum = stripped.slice(0, m.index).split('\n').length;
    links.push({ href: m[1], text: '(html)', line: lineNum, file: filePath });
  }

  return links;
}

// ─── File discovery ───────────────────────────────────────────────────────────
function findMarkdownFiles(dir, pattern) {
  const results = [];
  if (pattern) {
    // treat pattern as a list of explicit files
    return pattern.filter(p => fs.existsSync(p));
  }
  function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!['node_modules', '.git', 'dist', 'build', 'coverage'].includes(e.name)) walk(full);
      } else if (e.isFile() && /\.mdx?$/i.test(e.name)) {
        results.push(full);
      }
    }
  }
  walk(dir);
  return results;
}

// ─── HTTP/HTTPS checker ───────────────────────────────────────────────────────
function checkHTTP(href, timeout) {
  return new Promise(resolve => {
    const parsed = new URL(href);
    const mod    = parsed.protocol === 'https:' ? https : http;
    const opts   = { hostname: parsed.hostname, path: parsed.pathname + (parsed.search || '') || '/', method: 'HEAD', timeout };

    const req = mod.request(opts, res => {
      const status = res.statusCode;
      // Follow redirects
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        const redirectTo = res.headers.location.startsWith('http')
          ? res.headers.location
          : `${parsed.protocol}//${parsed.hostname}${res.headers.location}`;
        checkHTTP(redirectTo, timeout).then(resolve);
        return;
      }
      resolve({ ok: status < 400, status, msg: `HTTP ${status}` });
    });

    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, msg: 'timeout' }); });
    req.on('error', e => resolve({ ok: false, status: 0, msg: e.code || e.message }));
    req.end();
  });
}

// ─── Local file checker ───────────────────────────────────────────────────────
function checkLocal(href, fromFile) {
  const [filePart, anchor] = href.split('#');
  const base  = path.dirname(fromFile);
  const resolved = path.resolve(base, filePart || '');

  if (!fs.existsSync(resolved)) {
    return { ok: false, msg: 'file not found' };
  }

  if (anchor && filePart.match(/\.mdx?$/i)) {
    // Check if anchor exists in target md file
    const content = fs.readFileSync(resolved, 'utf8');
    const headings = content.match(/^#{1,6}\s+(.+)/gm) || [];
    const anchors  = headings.map(h => {
      return h.replace(/^#+\s+/, '')
              .toLowerCase()
              .replace(/[^\w\s-]/g, '')
              .replace(/\s+/g, '-')
              .replace(/-+/g, '-');
    });
    if (!anchors.includes(anchor.toLowerCase())) {
      return { ok: false, msg: `anchor #${anchor} not found` };
    }
  } else if (anchor && !filePart) {
    // Self-referencing anchor: #section
    const content = fs.readFileSync(fromFile, 'utf8');
    const headings = content.match(/^#{1,6}\s+(.+)/gm) || [];
    const anchors  = headings.map(h => {
      return h.replace(/^#+\s+/, '')
              .toLowerCase()
              .replace(/[^\w\s-]/g, '')
              .replace(/\s+/g, '-')
              .replace(/-+/g, '-');
    });
    if (!anchors.includes(anchor.toLowerCase())) {
      return { ok: false, msg: `anchor #${anchor} not found` };
    }
  }

  return { ok: true, msg: 'ok' };
}

// ─── Concurrent task runner ───────────────────────────────────────────────────
async function runConcurrent(tasks, concurrency) {
  const results = new Array(tasks.length);
  let idx = 0;

  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      results[i] = await tasks[i]();
    }
  }

  const workers = Array.from({ length: concurrency }, worker);
  await Promise.all(workers);
  return results;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args        = process.argv.slice(2);
const VALUE_FLAGS  = new Set(['--concurrency', '--timeout']);
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) { if (VALUE_FLAGS.has(args[i])) i++; }
  else positional.push(args[i]);
}

function getFlag(f) {
  const i = args.indexOf(f);
  return i !== -1 ? args[i + 1] : null;
}
function hasFlag(f) { return args.includes(f); }

if (hasFlag('--version') || hasFlag('-v')) {
  console.log(`md-check v${VERSION}`); process.exit(0);
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`
${bold('md-check')} — Markdown link checker, zero dependencies

${bold('USAGE')}
  md-check [dir|file...] [options]

${bold('OPTIONS')}
  --no-external    Skip HTTP/HTTPS links (only check local files)
  --no-local       Skip local file/anchor links
  --concurrency N  Max parallel HTTP requests (default: 8)
  --timeout N      HTTP timeout in ms (default: 10000)
  --strict         Exit 1 on warnings too (e.g. HEAD not supported)
  --quiet          Only show failures
  --version        Show version

${bold('EXAMPLES')}
  md-check                      # Check all .md files in current directory
  md-check README.md            # Check a single file
  md-check docs/ --no-external  # Check docs folder, local links only
  md-check . --concurrency 4
`);
  process.exit(0);
}

const rootDir      = positional.length ? null : process.cwd();
const inputPaths   = positional.length ? positional.map(p => path.resolve(p)) : [];
const noExternal   = hasFlag('--no-external');
const noLocal      = hasFlag('--no-local');
const concurrency  = parseInt(getFlag('--concurrency') || '8', 10);
const timeout      = parseInt(getFlag('--timeout') || '10000', 10);
const strict       = hasFlag('--strict');
const quiet        = hasFlag('--quiet');

// Gather all markdown files
let mdFiles = [];
if (inputPaths.length) {
  for (const p of inputPaths) {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      mdFiles.push(...findMarkdownFiles(p));
    } else if (fs.existsSync(p) && /\.mdx?$/i.test(p)) {
      mdFiles.push(p);
    } else if (!fs.existsSync(p)) {
      console.error(red(`Not found: ${p}`)); process.exit(1);
    }
  }
} else {
  mdFiles = findMarkdownFiles(rootDir);
}

if (!mdFiles.length) {
  console.log(yellow('\nNo Markdown files found.\n')); process.exit(0);
}

console.log(`\n${bold('md-check')}  ${cyan(rootDir || inputPaths[0])}`);
console.log(dim(`  Scanning ${mdFiles.length} file(s)...\n`));

// Collect all links
const allLinks = [];
for (const f of mdFiles) {
  const content = fs.readFileSync(f, 'utf8');
  allLinks.push(...extractLinks(content, f));
}

// Categorize
const httpLinks  = allLinks.filter(l => /^https?:\/\//i.test(l.href));
const localLinks = allLinks.filter(l => !l.href.startsWith('http') && !l.href.startsWith('mailto:') && !l.href.startsWith('ftp:'));
const skipLinks  = allLinks.filter(l => l.href.startsWith('mailto:') || l.href.startsWith('ftp:'));

// Build check tasks
const tasks = [];

if (!noLocal) {
  for (const link of localLinks) {
    tasks.push(() => {
      const result = checkLocal(link.href, link.file);
      return Promise.resolve({ ...link, ...result, type: 'local' });
    });
  }
}

if (!noExternal) {
  for (const link of httpLinks) {
    tasks.push(async () => {
      const result = await checkHTTP(link.href, timeout);
      return { ...link, ...result, type: 'http' };
    });
  }
}

(async () => {
  const results = await runConcurrent(tasks, concurrency);

  // Group by file
  const byFile = {};
  for (const r of results) {
    const rel = path.relative(rootDir || process.cwd(), r.file);
    if (!byFile[rel]) byFile[rel] = [];
    byFile[rel].push(r);
  }

  let totalLinks = results.length + skipLinks.length;
  let broken = 0;
  let warnings = 0;

  for (const [file, links] of Object.entries(byFile)) {
    const failures = links.filter(l => !l.ok);
    if (quiet && !failures.length) continue;

    const allOk = failures.length === 0;
    console.log(`  ${allOk ? green('✓') : red('✗')} ${bold(file)}`);

    for (const l of links) {
      if (l.ok) {
        if (!quiet) {
          const typeTag = l.type === 'http' ? dim(`[${l.status}]`) : dim('[local]');
          console.log(`      ${green('✓')} ${dim(l.href.slice(0, 60))} ${typeTag} ${dim(`line ${l.line}`)}`);
        }
      } else {
        const typeTag = l.type === 'http' ? `[HTTP ${l.status || '?'}]` : '[local]';
        console.log(`      ${red('✗')} ${l.href.slice(0, 60)} ${yellow(typeTag)} ${dim(`line ${l.line}`)} — ${red(l.msg)}`);
        broken++;
      }
    }
    console.log();
  }

  // Summary
  const skippedMsg = skipLinks.length ? dim(` · ${skipLinks.length} skipped (mailto/ftp)`) : '';
  if (broken === 0) {
    console.log(`  ${green('All links OK')} — ${totalLinks} checked${skippedMsg}\n`);
  } else {
    console.log(`  ${red(`${broken} broken link${broken > 1 ? 's' : ''}`)} of ${totalLinks} checked${skippedMsg}\n`);
  }

  process.exit(broken > 0 || (strict && warnings > 0) ? 1 : 0);
})().catch(err => {
  console.error(red(`
md-check: ${err && err.message ? err.message : err}
`));
  process.exit(1);
});
