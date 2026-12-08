import { GoogleGenAI, Type, type Schema } from "@google/genai";
import { sanitizeEditorialText } from "@/lib/scraper/articleFetcher";
import type {
  EditorialCategory,
  GeminiRadioSynthesis,
  RawScrapedArticle,
} from "@/types";

const VALID_CATEGORIES: EditorialCategory[] = [
  "Educação",
  "Saúde",
  "Meio Ambiente",
  "Cultura",
  "Esporte",
];

const GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"] as const;

export const RADIO_SYSTEM_PROMPT = `Você é um jornalista profissional e Editor-Chefe de Radiojornalismo da Rádio 99.9 FM Educativa (Radar99).
Sua tarefa é LER atentamente a matéria completa fornecida, aplicar filtragem editorial rigorosa e redigir uma nota pronta para locução ao vivo na bancada.

REGRAS ESTRITAS DE FILTRAGEM TEMÁTICA:
1. Prioridade MÁXIMA:
   - "Educação": escolas, universidades, vestibulares, ENEM, MEC, professores, alunos, bolsas, pesquisa acadêmica e ensino público ou privado.
   - "Saúde": SUS, vacinação, hospitais, tratamentos, prevenção, pesquisas médicas, vigilância sanitária, epidemias e saúde pública.
2. Prioridade SECUNDÁRIA (também aprovadas):
   - "Meio Ambiente": preservação ambiental, clima, recursos hídricos, fauna, flora, sustentabilidade, parques e desastres climáticos.
   - "Cultura": música, teatro, cinema, literatura, museus, festivais, eventos culturais, patrimônio e arte.
   - "Esporte": competições esportivas, atletas, jogos escolares/universitários, esporte comunitário e olimpíadas.
3. DESCARTE OBRIGATÓRIO ("aprovado": false e "editoria": "Descartar"):
   - Matérias policiais cotidianas: prisões, operações policiais, tiroteios, homicídios, furtos, assaltos, tráfico, crimes sexuais, estelionato, violência urbana, boletins de ocorrência ou enterros de vítimas de crime — mesmo que mencionem hospital, criança ou "ambiente virtual".
   - Política partidária genérica: brigas entre partidos, declarações eleitorais, CPIs ou bastidores políticos que NÃO envolvam diretamente Educação, Saúde, Meio Ambiente, Cultura ou Esporte.
   - Fofocas, celebridades, economia especulativa ou temas fora das 5 editorias.

REGRAS DO LEAD RADIOFÔNICO ("lead_radiofonico"):
1. LEIA a matéria inteira e redija como um jornalista profissional de rádio — NUNCA apenas copie o título ou texto bruto do portal.
2. Tempo máximo de leitura: NO MÁXIMO 15 SEGUNDOS em voz alta — ou seja, 1 parágrafo curto de 2 a 3 linhas (entre 25 e 40 palavras, no máximo 230 caracteres, em 1 ou 2 frases curtas).
3. Responder obrigatoriamente O QUÊ aconteceu, QUANDO e ONDE (usando apenas informações presentes na matéria; se o texto não informar cidade ou data exata, use a referência real disponível sem inventar).
4. Fala radiofônica natural: frases curtas na ORDEM DIRETA (Sujeito + Verbo + Predicado), voz ativa, evitando termos truncados, jargões técnicos ou burocráticos excessivos, parênteses, hashtags ou chamadas de WhatsApp.
5. Converta números ordinais e cardinais complexos por extenso quando facilitar a locução (ex: "primeiro lugar", "cinquenta finalistas", "trezentas mil mudas").

REGRAS DO TÍTULO ("titulo_radio"):
1. Manchete jornalística curta, direta, forte, em voz ativa e sem clickbait ("veja quem são", "saiba mais"), pronta para destaque no card.`;

const RADIO_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    aprovado: {
      type: Type.BOOLEAN,
      description:
        "True somente se o tema principal for Educação, Saúde, Meio Ambiente, Cultura ou Esporte. False para notícias policiais cotidianas ou política partidária genérica.",
    },
    editoria: {
      type: Type.STRING,
      description:
        "Uma das opções: Educação, Saúde, Meio Ambiente, Cultura, Esporte, ou Descartar.",
    },
    titulo_radio: {
      type: Type.STRING,
      description:
        "Manchete curta, forte e direta para destaque no card do estúdio (sem clickbait).",
    },
    lead_radiofonico: {
      type: Type.STRING,
      description:
        "Lead radiofônico jornalístico para leitura em no máximo 15 segundos (2 a 3 linhas, 25 a 40 palavras, máx 230 caracteres), em ordem direta, trazendo o quê, quando e onde.",
    },
  },
  required: ["aprovado", "editoria", "titulo_radio", "lead_radiofonico"],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Garante que o lead tenha no máximo 2 a 3 linhas (~230 caracteres / até 15s de locução), preservando frases completas.
 */
export function trimToShortRadioLead(text: string, maxChars = 230): string {
  const normalized = sanitizeEditorialText(text);
  if (normalized.length <= maxChars) {
    return normalized;
  }

  const sentences = normalized.match(/[^.!?]+[.!?]+/g);
  if (sentences && sentences.length > 0) {
    let combined = "";
    for (const sentence of sentences) {
      const next = combined ? `${combined} ${sentence.trim()}` : sentence.trim();
      if (next.length <= maxChars) {
        combined = next;
      } else {
        break;
      }
    }
    if (combined.length >= 70) {
      return combined;
    }
  }

  const sliced = normalized.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cleanCut = lastSpace > 80 ? sliced.slice(0, lastSpace) : sliced;
  return `${cleanCut.replace(/[,;:\-–—]+$/, "").trim()}...`;
}

/**
 * Classificador heurístico estrito de contingência caso todos os modelos Gemini falhem por indisponibilidade de rede.
 */
export function classifyCategoryFallback(
  title: string,
  snippet: string,
  sourceName: string
): EditorialCategory | null {
  const titleLower = title.toLowerCase();
  const text = `${title} ${snippet} ${sourceName}`.toLowerCase();

  // Descarte rigoroso de matérias policiais cotidianas e política partidária genérica
  if (
    /\b(homic[ií]dio|assassinato|preso|prende|pris[aã]o|tr[aá]fico|assalto|roubo|furto|tiroteio|balead[oa]|opera[cç][aã]o\s+policial|pol[ií]cia\s+civil|pol[ií]cia\s+militar|crimes?\s+sexua|estupro|feminic[ií]dio|estelionato|fofoca|bbb)\b/i.test(
      text
    ) ||
    /\b(opera[cç][aã]o\s+[a-z0-9\s]+prende|suspeit[oa]\s+de\s+crime|investigado\s+por\s+crime)\b/i.test(
      titleLower
    )
  ) {
    return null;
  }

  if (
    /\b(educa[cç][aã]o|escola|mec|enem|ita|universidade|usp|ufrj|unb|estudante|aluno|professor|ensino|bolsa|vestibular|aula)\b/i.test(
      text
    )
  ) {
    return "Educação";
  }

  if (
    /\b(sa[uú]de|vacina|vacina[cç][aã]o|sus|m[eé]dico|dengue|c[aâ]ncer|doen[cç]a|tratamento|anvisa|quimioterapia|preven[cç][aã]o)\b/i.test(
      text
    )
  ) {
    return "Saúde";
  }

  if (
    /\b(meio\s+ambiente|mudan[cç]as?\s+clim[aá]ticas?|floresta|amaz[oô]nia|sustent[aá]vel|nascente|reciclagem|biodiversidade|desmatamento|energia\s+limpa|mma)\b/i.test(
      text
    )
  ) {
    return "Meio Ambiente";
  }

  if (
    /\b(cultura|teatro|m[uú]sica|cinema|exposi[cç][aã]o|museu|festival|arte|literatura|livro|orquestra|show|vila\s+natal)\b/i.test(
      text
    )
  ) {
    return "Cultura";
  }

  if (
    /\b(esporte|atleta|jogos\s+(escolares|universit[aá]rios|ol[ií]mpicos)|olimp[ií]ada|campeonato|futsal|v[oô]lei|nata[cç][aã]o|atletismo|torneio)\b/i.test(
      text
    )
  ) {
    return "Esporte";
  }

  return null;
}

export interface SynthesisResult {
  synthesis: GeminiRadioSynthesis;
  needsReview: boolean;
}

/**
 * Lê o conteúdo completo do artigo e processa usando Google Gemini (gemini-3.5-flash-lite com fallback para gemini-flash-latest)
 * com Structured JSON Output.
 */
export async function synthesizeArticleForRadio(
  article: RawScrapedArticle
): Promise<SynthesisResult> {
  const apiKey = process.env.GOOGLE_AI_API_KEY?.trim();
  const isKeyConfigured = Boolean(
    apiKey &&
      apiKey !== "sua-chave-api-gemini-aqui" &&
      apiKey.length > 10
  );

  const cleanContent = sanitizeEditorialText(article.contentSnippet);

  if (isKeyConfigured && apiKey) {
    const ai = new GoogleGenAI({ apiKey });

    for (let attempt = 0; attempt < GEMINI_MODELS.length; attempt++) {
      const modelName = GEMINI_MODELS[attempt];
      try {
        const userPrompt = `VEÍCULO / FONTE: ${article.sourceName}
DATA DE PUBLICAÇÃO: ${article.pubDate}
TÍTULO ORIGINAL: ${article.title}
TEXTO DA MATÉRIA:
${cleanContent}

Leia a matéria acima como um jornalista profissional de rádio.
1. Verifique se ela se enquadra estritamente em Educação, Saúde, Meio Ambiente, Cultura ou Esporte (descarte matérias policiais cotidianas ou política partidária genérica).
2. Se aprovada, redija o título direto para o card e o lead radiofônico de NO MÁXIMO 15 segundos (2 a 3 linhas, 25 a 40 palavras, ordem direta, trazendo o quê, quando e onde).
Retorne o JSON estruturado conforme o schema.`;

        const response = await ai.models.generateContent({
          model: modelName,
          contents: userPrompt,
          config: {
            systemInstruction: RADIO_SYSTEM_PROMPT,
            responseMimeType: "application/json",
            responseSchema: RADIO_RESPONSE_SCHEMA,
            temperature: 0.2,
          },
        });

        const rawJson = response.text;
        if (!rawJson) {
          throw new Error(`Resposta vazia do modelo ${modelName}`);
        }

        const parsed = JSON.parse(rawJson) as GeminiRadioSynthesis;
        const matchedCategory = VALID_CATEGORIES.find(
          (c) => c.toLowerCase() === (parsed.editoria || "").trim().toLowerCase()
        );

        if (!parsed.aprovado || !matchedCategory) {
          return {
            synthesis: {
              aprovado: false,
              editoria: "Descartar",
              titulo_radio: "",
              lead_radiofonico: "",
            },
            needsReview: false,
          };
        }

        const cleanHeadline = sanitizeEditorialText(
          parsed.titulo_radio || article.title
        );
        const cleanRadioLead = trimToShortRadioLead(
          parsed.lead_radiofonico || cleanContent
        );

        return {
          synthesis: {
            aprovado: true,
            editoria: matchedCategory,
            titulo_radio: cleanHeadline,
            lead_radiofonico: cleanRadioLead,
          },
          needsReview: false,
        };
      } catch (error) {
        console.warn(
          `[GeminiClient] Modelo ${modelName} falhou para "${article.title}":`,
          error
        );
        if (attempt < GEMINI_MODELS.length - 1) {
          await sleep(500);
        }
      }
    }
  }

  // Fallback estrito de resiliência caso nenhum modelo responda
  const fallbackCategory = classifyCategoryFallback(
    article.title,
    cleanContent,
    article.sourceName
  );

  if (!fallbackCategory) {
    return {
      synthesis: {
        aprovado: false,
        editoria: "Descartar",
        titulo_radio: "",
        lead_radiofonico: "",
      },
      needsReview: false,
    };
  }

  const rawFallbackLead =
    cleanContent && cleanContent.length > 35
      ? cleanContent
      : `${article.title}. Matéria capturada de ${article.sourceName} para conferência da bancada.`;

  return {
    synthesis: {
      aprovado: true,
      editoria: fallbackCategory,
      titulo_radio: sanitizeEditorialText(article.title),
      lead_radiofonico: trimToShortRadioLead(rawFallbackLead),
    },
    needsReview: true,
  };
}
