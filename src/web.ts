import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.ts';

interface Asset {
  url: string;
  type: string;
  body: Buffer;
  /** Text can be compressed; images already are. */
  compress: boolean;
}

/** Pages may be framed only by the listed origins (a portfolio, say); by default by nobody. */
export function contentSecurityPolicy(embedOrigins: string[]): string {
  return [
    "default-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'self'",
    `frame-ancestors ${embedOrigins.length ? embedOrigins.join(' ') : "'none'"}`,
  ].join('; ');
}

/**
 * Does the browser's If-None-Match header name this ETag? Weak comparison, as HTTP defines
 * it for this header: proxies such as Cloudflare turn "x" into W/"x" on the way, and a
 * strict match would then never succeed.
 */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag);
}

/** Paths that are for the page's own use. Search engines should stay out of them. */
const PRIVATE_PATHS = ['/api/', '/events/', '/holds/', '/demo/', '/webhooks/'];

function loadAssets(config: Config): Asset[] {
  const read = (file: string) => readFileSync(new URL(`../public/${file}`, import.meta.url));
  // The only template: addresses in the page head must be absolute, and are only known here.
  const html = read('index.html').toString('utf8').replaceAll('%PUBLIC_URL%', config.publicUrl);

  const robots = [
    'User-agent: *',
    'Allow: /',
    ...PRIVATE_PATHS.map((path) => `Disallow: ${path}`),
    '',
    `Sitemap: ${config.publicUrl}/sitemap.xml`,
    '',
  ].join('\n');
  const sitemap =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    `  <url><loc>${config.publicUrl}/</loc><changefreq>monthly</changefreq></url>\n` +
    '</urlset>\n';

  const text = (url: string, type: string, body: string | Buffer): Asset => ({
    url,
    type,
    body: Buffer.from(body),
    compress: true,
  });
  return [
    text('/', 'text/html; charset=utf-8', html),
    text('/styles.css', 'text/css; charset=utf-8', read('styles.css')),
    text('/app.js', 'text/javascript; charset=utf-8', read('app.js')),
    text('/guide.js', 'text/javascript; charset=utf-8', read('guide.js')),
    text('/favicon.svg', 'image/svg+xml', read('favicon.svg')),
    text('/robots.txt', 'text/plain; charset=utf-8', robots),
    text('/sitemap.xml', 'application/xml; charset=utf-8', sitemap),
    { url: '/og-image.png', type: 'image/png', body: read('og-image.png'), compress: false },
  ];
}

/**
 * Serves the page from a fixed list: no path comes from the user. Each file is compressed
 * once at startup and carries an ETag, so a returning visitor downloads nothing new.
 */
export function registerWebPage(app: FastifyInstance, config: Config): void {
  const policy = contentSecurityPolicy(config.embedOrigins);
  for (const { url, type, body, compress } of loadAssets(config)) {
    const etag = `"${createHash('sha1').update(body).digest('base64url').slice(0, 16)}"`;
    const variants = compress
      ? {
          br: brotliCompressSync(body, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: 11,
              [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
            },
          }),
          gzip: gzipSync(body, { level: 9 }),
        }
      : null;

    app.get(url, (request, reply) => {
      reply
        .header('content-type', type)
        .header('cache-control', 'no-cache') // always ask, but a 304 costs almost nothing
        .header('etag', etag)
        .header('vary', 'accept-encoding')
        .header('content-security-policy', policy)
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'same-origin');

      if (etagMatches(request.headers['if-none-match'], etag)) return reply.status(304).send();

      const accepted = String(request.headers['accept-encoding'] ?? '');
      if (variants && body.length > 512) {
        if (/\bbr\b/.test(accepted)) return reply.header('content-encoding', 'br').send(variants.br);
        if (/\bgzip\b/.test(accepted)) {
          return reply.header('content-encoding', 'gzip').send(variants.gzip);
        }
      }
      return reply.send(body);
    });
  }

  app.addHook('onSend', async (request, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (!type.startsWith('application/json')) return payload;

    // Answers for the page's own use should never appear in search results.
    reply.header('x-robots-tag', 'noindex');

    // Seat maps and similar answers compress to a tenth of their size.
    const eligible =
      typeof payload === 'string' &&
      payload.length > 1024 &&
      !reply.getHeader('content-encoding') &&
      /\bgzip\b/.test(String(request.headers['accept-encoding'] ?? ''));
    if (!eligible) return payload;
    reply.header('content-encoding', 'gzip').header('vary', 'accept-encoding');
    reply.removeHeader('content-length');
    return gzipSync(payload, { level: 6 });
  });
}
