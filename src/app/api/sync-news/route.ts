import { NextResponse } from "next/server";
import {
  getSources,
  getNews,
  isArticleAlreadySaved,
  saveNewsItems,
  upsertNewsItem,
  deleteNewsItem,
  saveSyncLog,
  updateSourceStatus,
  createUrlHashId,
} from "@/services/newsService";
import { runResilientScraper } from "@/lib/scraper";
import { fetchFullArticleText } from "@/lib/scraper/articleFetcher";
import { isWithinLastFiveDays } from "@/lib/scraper/dateFilter";
import { synthesizeArticleForRadio } from "@/lib/ai/geminiClient";
import type {
  EditorialCategory,
  NewsItem,
  RawScrapedArticle,
  SyncLog,
} from "@/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST() {
  const startedAt = new Date().toISOString();

  try {
    const [allSources, existingNews] = await Promise.all([
      getSources(),
      getNews(),
    ]);
    const activeSources = allSources.filter((s) => s.active);

    const scrapeSummary = await runResilientScraper(activeSources);

    // Atualizar o status individual de cada fonte no banco em paralelo
    await Promise.allSettled(
      scrapeSummary.resultsBySource.map((res) => {
        if (res.error) {
          const status = res.error.is_login_wall ? "login_wall" : "error";
          return updateSourceStatus(res.source.id, status, res.error.message);
        }
        return updateSourceStatus(res.source.id, "ok", null);
      })
    );

    // 1. Reprocessar cards antigos marcados com needs_review: true usando leitura completa + Gemini real
    const staleReviewItems = existingNews
      .filter((item) => item.needs_review === true)
      .slice(0, 8);

    let reprocessedCount = 0;
    let removedOffTopicCount = 0;

    if (staleReviewItems.length > 0) {
      await Promise.allSettled(
        staleReviewItems.map(async (staleItem) => {
          const fullBody = await fetchFullArticleText(
            staleItem.source_url,
            staleItem.radio_lead || staleItem.title
          );

          const candidate: RawScrapedArticle = {
            title: staleItem.title,
            link: staleItem.source_url,
            pubDate: staleItem.published_at,
            contentSnippet: fullBody,
            sourceName: staleItem.source_name,
            sourceId: staleItem.id,
          };

          const { synthesis, needsReview } = await synthesizeArticleForRadio(
            candidate
          );

          if (!synthesis.aprovado || synthesis.editoria === "Descartar") {
            await deleteNewsItem(staleItem.id);
            removedOffTopicCount++;
            return;
          }

          if (!needsReview) {
            await upsertNewsItem({
              ...staleItem,
              radio_headline: synthesis.titulo_radio,
              radio_lead: synthesis.lead_radiofonico,
              category: synthesis.editoria as EditorialCategory,
              needs_review: false,
            });
            reprocessedCount++;
          }
        })
      );
    }

    // 2. Filtrar candidatos inéditos e dentro dos últimos 5 dias (AC 2.2 e AC 2.4)
    const unseenArticles: RawScrapedArticle[] = [];
    let discardedCount = removedOffTopicCount;

    for (const raw of scrapeSummary.articles) {
      if (!isWithinLastFiveDays(raw.pubDate)) {
        discardedCount++;
        continue;
      }

      const alreadySaved = await isArticleAlreadySaved(raw.link);
      if (alreadySaved) {
        continue;
      }

      unseenArticles.push(raw);
      // Limitar lote por sincronização para manter latência baixa no estúdio e serverless
      if (unseenArticles.length >= 10) {
        break;
      }
    }

    // 3. Ler o conteúdo completo de cada matéria nova e sintetizar com o Gemini em paralelo
    const approvedItems: NewsItem[] = [];
    const capturedAtIso = new Date().toISOString();

    const synthesisResults = await Promise.allSettled(
      unseenArticles.map(async (candidate) => {
        const fullArticleBody = await fetchFullArticleText(
          candidate.link,
          candidate.contentSnippet
        );
        const enrichedCandidate: RawScrapedArticle = {
          ...candidate,
          contentSnippet: fullArticleBody,
        };
        const result = await synthesizeArticleForRadio(enrichedCandidate);
        return { candidate: enrichedCandidate, ...result };
      })
    );

    for (const settled of synthesisResults) {
      if (settled.status !== "fulfilled") {
        discardedCount++;
        continue;
      }

      const { candidate, synthesis, needsReview } = settled.value;

      if (!synthesis.aprovado || synthesis.editoria === "Descartar") {
        discardedCount++;
        continue;
      }

      const newsItem: NewsItem = {
        id: createUrlHashId(candidate.link),
        title: candidate.title,
        radio_headline: synthesis.titulo_radio,
        radio_lead: synthesis.lead_radiofonico,
        source_name: candidate.sourceName,
        source_url: candidate.link,
        published_at: candidate.pubDate,
        captured_at: capturedAtIso,
        category: synthesis.editoria as EditorialCategory,
        is_read: false,
        read_at: null,
        needs_review: needsReview,
      };

      approvedItems.push(newsItem);
    }

    const addedCount = await saveNewsItems(approvedItems);
    const finishedAt = new Date().toISOString();

    const syncLog: SyncLog = {
      id: `sync-${Date.now()}`,
      started_at: startedAt,
      finished_at: finishedAt,
      total_sources_checked: activeSources.length,
      added_count: addedCount,
      discarded_count: discardedCount,
      failed_sources_count: scrapeSummary.errors.length,
      login_wall_sources: scrapeSummary.loginWallSources,
      errors: scrapeSummary.errors,
    };

    await saveSyncLog(syncLog);

    const updatedNews = await getNews();
    const updatedSources = await getSources();

    const extras: string[] = [];
    if (reprocessedCount > 0) extras.push(`${reprocessedCount} reescritas pela IA`);
    if (removedOffTopicCount > 0) extras.push(`${removedOffTopicCount} fora de pauta removidas`);
    const extraSuffix = extras.length > 0 ? ` • ${extras.join(", ")}` : "";

    const toastMessage = `Varredura concluída: ${addedCount} novas matérias adicionadas${extraSuffix} (${scrapeSummary.errors.length} fontes inacessíveis)`;

    return NextResponse.json({
      ok: true,
      message: toastMessage,
      syncLog,
      news: updatedNews,
      sources: updatedSources,
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error
        ? error.message
        : "Erro interno ao sincronizar notícias";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500 }
    );
  }
}
