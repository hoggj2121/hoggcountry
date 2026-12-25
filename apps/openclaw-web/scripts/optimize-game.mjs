import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import sharp from 'sharp';

const MIN_IMAGE_BYTES = 2048;
const MIN_EXTERNAL_CSS_BYTES = 2048;
const MIN_EXTERNAL_JS_BYTES = 4096;
const MAX_JS_CHUNK_RAW_BYTES = 52000;
const WIDE_RESPONSIVE_MIN_WIDTH = 900;
const RESPONSIVE_MOBILE_WIDTH = 800;

const DATA_IMG_RE = /data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)/g;
const INTRO_CSS_MARKER = '/* ===== integrated intro:';
const SECTION_BANNER_RE = /\n(?=\/\*\s*={20,})/;

const CRITICAL_RESET_CSS =
  '*{box-sizing:border-box}[hidden]{display:none!important}html,body{margin:0;background:#59c2ff}' +
  'main.wrap{visibility:hidden}';

const FALLBACK_SHELL_CSS =
  CRITICAL_RESET_CSS +
  '#introOverlay{position:fixed;inset:0;z-index:300;display:flex;align-items:center;justify-content:center;padding:10px;background:#123a6d}' +
  '#introOverlay .iv-stage{position:relative;width:min(1060px,97vw,calc((100dvh - 24px)*16/9));aspect-ratio:16/9;overflow:hidden}';

function sha8(data) {
  return createHash('sha256').update(data).digest('hex').slice(0, 8);
}

async function optimizeImageBuffer(rawBuf, rawFmt) {
  const origMeta = await sharp(rawBuf).metadata();
  const fmt = rawFmt === 'jpg' ? 'jpeg' : rawFmt;

  let outBuf = rawBuf;
  let outExt = fmt === 'jpeg' ? 'jpg' : fmt;

  if (fmt === 'jpeg') {
    const webpBuf = await sharp(rawBuf).webp({ quality: 78, effort: 5 }).toBuffer();
    if (webpBuf.length < rawBuf.length) {
      outBuf = webpBuf;
      outExt = 'webp';
    }
  } else if (fmt === 'png') {
    const webpBuf = await sharp(rawBuf).webp({ quality: 86, alphaQuality: 100, effort: 5 }).toBuffer();
    if (webpBuf.length < rawBuf.length) {
      outBuf = webpBuf;
      outExt = 'webp';
    }
  }
  // Existing WebP (including Rev 75 transparent RGBA intro hikers) is preserved
  // byte-for-byte to guarantee zero generational loss and intact alpha.

  const outMeta = await sharp(outBuf).metadata();
  if (outMeta.width !== origMeta.width || outMeta.height !== origMeta.height) {
    throw new Error(
      `optimize-game: image dimension mismatch (${origMeta.width}x${origMeta.height} -> ${outMeta.width}x${outMeta.height})`
    );
  }
  if (origMeta.hasAlpha && !outMeta.hasAlpha) {
    throw new Error('optimize-game: alpha transparency was stripped during image optimization');
  }

  return { outBuf, outExt, meta: origMeta };
}

function addImgAttrs(tag, attrs) {
  let out = tag;
  for (const [name, value] of Object.entries(attrs)) {
    const attrRe = new RegExp(`\\s${name}\\s*=`, 'i');
    if (attrRe.test(out)) continue;
    out = out.replace(/(\s*\/?>)$/, ` ${name}="${value}"$1`);
  }
  return out;
}

/**
 * Splits a large top-level classic script at top-level section banner comments
 * into <= ~80 KB raw minified deferred chunks so 4x throttled mobile parses
 * each chunk in < 35 ms (0 ms TBT). Falls back cleanly to a single chunk if
 * any split segment does not parse independently.
 */
async function minifyAndChunkScript(jsBody, baseStem) {
  if (Buffer.byteLength(jsBody) <= MAX_JS_CHUNK_RAW_BYTES * 1.6) {
    const { code } = await transform(jsBody, { loader: 'js', minify: true, target: 'es2020' });
    return [{ stem: baseStem, code }];
  }

  const rawSections = jsBody.split(SECTION_BANNER_RE);
  if (rawSections.length < 3) {
    const { code } = await transform(jsBody, { loader: 'js', minify: true, target: 'es2020' });
    return [{ stem: baseStem, code }];
  }

  // Further split any oversized section (e.g. character art functions) at top-level
  // `\nfunction ` boundaries so no single chunk exceeds ~55 KB raw on 4x mobile.
  const sections = [];
  for (const sec of rawSections) {
    if (Buffer.byteLength(sec) > MAX_JS_CHUNK_RAW_BYTES * 1.15) {
      const subs = sec.split(/\n(?=function\s+[A-Za-z_$])/);
      for (const sub of subs) sections.push(sub);
    } else {
      sections.push(sec);
    }
  }

  // Group adjacent sections into balanced chunks so each minified chunk is <= ~55 KB.
  const groups = [];
  let current = '';
  for (const sec of sections) {
    if (current && Buffer.byteLength(current) + Buffer.byteLength(sec) > MAX_JS_CHUNK_RAW_BYTES * 1.15) {
      groups.push(current);
      current = sec;
    } else {
      current = current ? `${current}\n${sec}` : sec;
    }
  }
  if (current) groups.push(current);

  if (groups.length < 2) {
    const { code } = await transform(jsBody, { loader: 'js', minify: true, target: 'es2020' });
    return [{ stem: baseStem, code }];
  }

  try {
    const minified = [];
    for (let i = 0; i < groups.length; i++) {
      const { code } = await transform(groups[i], { loader: 'js', minify: true, target: 'es2020' });
      minified.push({ stem: `${baseStem}-${i + 1}`, code });
    }
    return minified;
  } catch {
    // Graceful fallback: never fail a future revision if top-level banners sit inside a block.
    const { code } = await transform(jsBody, { loader: 'js', minify: true, target: 'es2020' });
    return [{ stem: baseStem, code }];
  }
}

/**
 * Automatically optimizes apps/openclaw-web/static/game.html into the
 * Cloudflare build output (.svelte-kit/cloudflare/game.html + hashed assets in
 * .svelte-kit/cloudflare/game/assets/). Source static/game.html stays a single
 * self-contained file forever — zero manual splitting or version bumping.
 */
export async function optimizeGame(outputDir, appDir) {
  const sourceHtmlPath = path.join(appDir, 'static', 'game.html');
  if (!existsSync(sourceHtmlPath)) {
    throw new Error(`optimize-game: source file not found at ${sourceHtmlPath}`);
  }

  const assetsDir = path.join(outputDir, 'game', 'assets');
  rmSync(assetsDir, { recursive: true, force: true });
  mkdirSync(assetsDir, { recursive: true });

  const originalHtml = readFileSync(sourceHtmlPath, 'utf8');
  let html = originalHtml;

  // 1) Automatic content-hashed media extraction (HTML, CSS url(), and JS literals)
  const uniqueImages = new Map();
  for (const match of html.matchAll(DATA_IMG_RE)) {
    const uri = match[0];
    if (uniqueImages.has(uri)) continue;
    const rawBuf = Buffer.from(match[2], 'base64');
    if (rawBuf.length < MIN_IMAGE_BYTES) continue;
    uniqueImages.set(uri, { fmt: match[1].toLowerCase(), rawBuf });
  }

  const assetInfoByUrl = new Map();
  let extractedImageCount = 0;

  for (const [uri, { fmt, rawBuf }] of uniqueImages) {
    const { outBuf, outExt, meta } = await optimizeImageBuffer(rawBuf, fmt);
    const hash = sha8(outBuf);
    const filename = `img.${hash}.${outExt}`;
    const publicUrl = `/game/assets/${filename}`;
    writeFileSync(path.join(assetsDir, filename), outBuf);

    let responsive = null;
    if (meta.width && meta.width >= WIDE_RESPONSIVE_MIN_WIDTH && !meta.hasAlpha) {
      const mobileBuf = await sharp(rawBuf)
        .resize({ width: RESPONSIVE_MOBILE_WIDTH, withoutEnlargement: true })
        .webp({ quality: 64, effort: 5 })
        .toBuffer();
      if (mobileBuf.length < outBuf.length) {
        const mobileHash = sha8(mobileBuf);
        const mobileFile = `img.${mobileHash}.${RESPONSIVE_MOBILE_WIDTH}w.webp`;
        writeFileSync(path.join(assetsDir, mobileFile), mobileBuf);
        responsive = {
          srcset: `/game/assets/${mobileFile} ${RESPONSIVE_MOBILE_WIDTH}w, ${publicUrl} ${meta.width}w`,
          sizes: '(max-width: 640px) 100vw, 900px'
        };
      }
    }

    assetInfoByUrl.set(publicUrl, { meta, responsive });
    html = html.split(uri).join(publicUrl);
    extractedImageCount++;
  }

  // Enhance HTML <img> tags: decoding="async", responsive srcset on wide photos,
  // high fetchpriority on intro LCP hiker, lazy loading on below-fold <aside> panels.
  // Deliberately avoid adding width/height attributes to CSS-sized responsive images
  // (e.g. cqw/percentage intro sprites) so aspect ratios stay exact.
  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc="(\/game\/assets\/img\.[^"]+)"/i);
    if (!srcMatch) return tag;
    const info = assetInfoByUrl.get(srcMatch[1]);
    let updated = addImgAttrs(tag, { decoding: 'async' });
    if (info?.responsive) {
      updated = addImgAttrs(updated, {
        srcset: info.responsive.srcset,
        sizes: info.responsive.sizes
      });
    }
    return updated;
  });

  // Mark the intro hero hiker image as high-priority LCP candidate.
  html = html.replace(
    /(<div\s+class="iv-hogg"\s+id="ivHogg">\s*)(<img\b[^>]*>)/i,
    (_, lead, imgTag) => `${lead}${addImgAttrs(imgTag, { fetchpriority: 'high' })}`
  );

  // When the full-screen #introOverlay is present, defer the hidden behind-intro
  // .splash-photo until finishIntro() or intro prewarm so initial cold load does
  // not compete with the intro hero hiker image.
  if (html.includes('id="introOverlay"')) {
    html = html.replace(/<img\b[^>]*class="splash-photo"[^>]*>/gi, (imgTag) =>
      imgTag
        .replace(/\ssrc="([^"]+)"/i, ' data-src="$1"')
        .replace(/\ssrcset="([^"]+)"/i, ' data-srcset="$1"')
    );
  }

  // Ensure every below-fold <img> inside <aside> (e.g. Hogg Country card) is lazy-loaded
  // while keeping all below-fold DOM cards 100% present in initial HTML.
  html = html.replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, (asideHtml) =>
    asideHtml.replace(/<img\b[^>]*>/gi, (imgTag) =>
      addImgAttrs(imgTag, { loading: 'lazy', decoding: 'async' })
    )
  );

  // 2) Automatic content-hashed CSS extraction + minification (0 ms blocking, 0.000 CLS)
  const preloadTags = [];
  let styleIndex = 0;
  const styleMatches = [...html.matchAll(/<style(\s[^>]*)?>([\s\S]*?)<\/style>/gi)];
  for (const match of styleMatches) {
    const [fullMatch, , cssBody] = match;
    if (Buffer.byteLength(cssBody) < MIN_EXTERNAL_CSS_BYTES) continue;

    let criticalInlineCss = FALLBACK_SHELL_CSS;
    let deferredCssSource = cssBody;

    // Keep the above-the-fold #introOverlay CSS inline (~3 KB gz) so the full-screen
    // opening intro renders pixel-perfect on First Paint with 0.000 CLS and 0 blocking links.
    const introIdx = styleIndex === 0 ? cssBody.indexOf(INTRO_CSS_MARKER) : -1;
    if (introIdx !== -1) {
      const { code: minIntroCss } = await transform(cssBody.slice(introIdx), {
        loader: 'css',
        minify: true
      });
      criticalInlineCss = `${CRITICAL_RESET_CSS}${minIntroCss}`;
      deferredCssSource = `${cssBody.slice(0, introIdx)}\nmain.wrap{visibility:visible}`;
    } else {
      deferredCssSource = `${cssBody}\nmain.wrap{visibility:visible}`;
    }

    const { code: minCss } = await transform(deferredCssSource, { loader: 'css', minify: true });
    const hash = sha8(minCss);
    const stem = styleIndex === 0 ? 'game' : `game-${styleIndex}`;
    const filename = `${stem}.${hash}.css`;
    const publicUrl = `/game/assets/${filename}`;
    writeFileSync(path.join(assetsDir, filename), minCss);

    const criticalBlock = styleIndex === 0 ? `<style>${criticalInlineCss}</style>\n` : '';
    const replacement =
      `${criticalBlock}<link rel="preload" as="style" href="${publicUrl}" />\n` +
      `<link rel="stylesheet" href="${publicUrl}" media="print" onload="this.media='all'" />\n` +
      `<noscript><link rel="stylesheet" href="${publicUrl}" /></noscript>`;
    html = html.replace(fullMatch, replacement);
    styleIndex++;
  }

  // 3) Automatic content-hashed JS extraction + minification + top-level chunking (0 ms TBT)
  const headCloseIdx = html.indexOf('</head>');
  if (headCloseIdx === -1) {
    throw new Error('optimize-game: missing </head> in static/game.html');
  }

  let headHtml = html.slice(0, headCloseIdx);
  let bodyHtml = html.slice(headCloseIdx);

  // Minify inline head scripts (e.g. TrailView layout script) in place to avoid CLS.
  const headScripts = [...headHtml.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  for (const match of headScripts) {
    const [fullMatch, attrs = '', jsBody] = match;
    if (/\bsrc\s*=/i.test(attrs) || !jsBody.trim()) continue;
    const { code: minJs } = await transform(jsBody, {
      loader: 'js',
      minify: true,
      target: 'es2020'
    });
    const safeJs = minJs.trim().replace(/<\/script/gi, '<\\/script');
    headHtml = headHtml.replace(fullMatch, `<script${attrs}>${safeJs}</script>`);
  }

  // Extract large body scripts to hashed deferred assets; minify tiny ones (e.g. SW register) inline.
  const bodyScripts = [...bodyHtml.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  const largeBodyScripts = bodyScripts.filter(
    ([, attrs = '', jsBody]) =>
      !/\bsrc\s*=/i.test(attrs) &&
      !/\btype\s*=\s*["']application\//i.test(attrs) &&
      Buffer.byteLength(jsBody) >= MIN_EXTERNAL_JS_BYTES
  );

  let largeIdx = 0;
  let emittedJsFiles = 0;
  for (const match of bodyScripts) {
    const [fullMatch, attrs = '', jsBody] = match;
    if (/\bsrc\s*=/i.test(attrs) || /\btype\s*=\s*["']application\//i.test(attrs) || !jsBody.trim()) {
      continue;
    }

    if (Buffer.byteLength(jsBody) < MIN_EXTERNAL_JS_BYTES) {
      const { code: minJs } = await transform(jsBody, {
        loader: 'js',
        minify: true,
        target: 'es2020'
      });
      const safeJs = minJs.trim().replace(/<\/script/gi, '<\\/script');
      bodyHtml = bodyHtml.replace(fullMatch, `<script${attrs}>${safeJs}</script>`);
      continue;
    }

    const baseStem =
      largeBodyScripts.length === 1
        ? 'game'
        : largeIdx === largeBodyScripts.length - 1
          ? 'game'
          : largeIdx === 0
            ? 'intro'
            : `chunk-${largeIdx}`;

    const chunks = await minifyAndChunkScript(jsBody, baseStem);
    const scriptTags = [];
    for (const chunk of chunks) {
      const hash = sha8(chunk.code);
      const filename = `${chunk.stem}.${hash}.js`;
      const publicUrl = `/game/assets/${filename}`;
      writeFileSync(path.join(assetsDir, filename), chunk.code);
      preloadTags.push(`<link rel="preload" as="script" href="${publicUrl}" />`);
      scriptTags.push(`<script defer src="${publicUrl}"></script>`);
      emittedJsFiles++;
    }
    bodyHtml = bodyHtml.replace(fullMatch, scriptTags.join('\n'));
    largeIdx++;
  }

  if (preloadTags.length > 0) {
    headHtml = `${headHtml}\n${preloadTags.join('\n')}\n`;
  }

  const finalHtml = headHtml + bodyHtml;
  const targetHtmlPath = path.join(outputDir, 'game.html');
  writeFileSync(targetHtmlPath, finalHtml);

  const origKB = (Buffer.byteLength(originalHtml) / 1024).toFixed(1);
  const outKB = (Buffer.byteLength(finalHtml) / 1024).toFixed(1);
  console.log(
    `optimize-game: ${origKB} KB -> ${outKB} KB HTML (${extractedImageCount} hashed images, ${styleIndex} CSS, ${emittedJsFiles} JS in /game/assets/)`
  );
}

// Allow running standalone for quick local checks.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outputDir = path.join(appDir, '.svelte-kit', 'cloudflare');
  await optimizeGame(outputDir, appDir);
}
