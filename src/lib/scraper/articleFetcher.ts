import * as cheerio from "cheerio";
import { DESKTOP_HEADERS } from "./feedDetector";

const ARTICLE_FETCH_TIMEOUT_MS = 5000;
const MAX_ARTICLE_CHARS = 3200;

/**
 * Remove ruídos comuns de portais brasileiros (chamadas de WhatsApp, notícias relacionadas, créditos soltos).
 */
export function sanitizeEditorialText(raw: string): string {
  if (!raw) return "";

  let text = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\u00a0/g, " ");

  // Remove blocos de "Notícias relacionadas:" e chamadas de canal de WhatsApp/Telegram
  text = text
    .replace(/not[ií]cias relacionadas\s*:[\s\S]*?(?=\n{2,}|$)/gi, " ")
    .replace(/✅\s*clique aqui para seguir[\s\S]*?(?=\.|\n|$)/gi, " ")
    .replace(/clique aqui para seguir o canal[\s\S]*?(?=\.|\n|$)/gi, " ")
    .replace(/siga o canal d[aoe]\s+[^.\n]+/gi, " ")
    .replace(/receba as not[ií]cias[^.\n]+whatsapp[^.\n]*/gi, " ")
    .replace(/leia tamb[eé]m\s*:[\s\S]*?(?=\n{2,}|$)/gi, " ")
    .replace(/assista tamb[eé]m\s*:[\s\S]*?(?=\n{2,}|$)/gi, " ")
    .replace(/veja tamb[eé]m\s*:[\s\S]*?(?=\n{2,}|$)/gi, " ");

  return text.replace(/\s+/g, " ").trim();
}

/**
 * Função pura que extrai o corpo principal da matéria a partir do HTML da página do artigo.
 */
export function extractArticleBodyFromHtml(html: string): string {
  if (!html) return "";

  const $ = cheerio.load(html);

  // Remove elementos que não fazem parte do texto jornalístico
  $(
    "script, style, noscript, iframe, nav, header, footer, aside, form, button, figure figcaption, .related, .related-news, .noticias-relacionadas, .leia-tambem, .share, .social, .comments, .ad, .advertisement, [aria-hidden='true']"
  ).remove();

  // Seletores prioritários usados em G1, Agência Brasil, Gov.br, USP, UFRJ, iFronteira e WordPress
  const containerSelectors = [
    ".mc-article-body p",
    ".content-text__container",
    ".conteudo-noticia p",
    "#content-core p",
    ".entry-content p",
    ".post-content p",
    ".article-body p",
    "article p",
    "main p",
  ];

  const paragraphs: string[] = [];
  const seen = new Set<string>();

  for (const selector of containerSelectors) {
    $(selector).each((_, el) => {
      const cleaned = sanitizeEditorialText($(el).text());
      if (cleaned.length < 40) return;
      if (/^(foto|cr[eé]dito|reprodu[cç][aã]o|divulga[cç][aã]o|leia tamb[eé]m|veja tamb[eé]m|not[ií]cias relacionadas)\b/i.test(cleaned)) {
        return;
      }
      if (seen.has(cleaned)) return;
      seen.add(cleaned);
      paragraphs.push(cleaned);
    });

    if (paragraphs.length >= 4) {
      break;
    }
  }

  const combined = paragraphs.join(" ").trim();
  if (combined.length > MAX_ARTICLE_CHARS) {
    return combined.slice(0, MAX_ARTICLE_CHARS);
  }
  return combined;
}

/**
 * Busca e lê o conteúdo completo da matéria na URL original com timeout seguro de 5s.
 * Se falhar, retorna o snippet sanitizado como fallback.
 */
export async function fetchFullArticleText(
  articleUrl: string,
  fallbackSnippet: string
): Promise<string> {
  const cleanFallback = sanitizeEditorialText(fallbackSnippet);

  if (!articleUrl || !articleUrl.startsWith("http")) {
    return cleanFallback;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    ARTICLE_FETCH_TIMEOUT_MS
  );

  try {
    const response = await fetch(articleUrl, {
      headers: DESKTOP_HEADERS,
      signal: controller.signal,
      redirect: "follow",
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      return cleanFallback;
    }

    const html = await response.text();
    const extracted = extractArticleBodyFromHtml(html);

    if (extracted.length >= 140) {
      return extracted;
    }

    return cleanFallback;
  } catch {
    clearTimeout(timeoutId);
    return cleanFallback;
  }
}
