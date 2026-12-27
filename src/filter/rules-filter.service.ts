import { Injectable } from '@nestjs/common';

export interface LanguageFilterResult {
  passed: boolean;
  blockedBy?: string;
}

/**
 * Motor de utilidades de URL y filtrado rápido local de idioma (sin consumo de tokens IA).
 * Realiza extracción canónica de IDs de LinkedIn y detección rápida de descripciones en idiomas excluidos.
 */
@Injectable()
export class RulesFilterService {
  /**
   * Extrae el identificador numérico único de una oferta de LinkedIn
   * a partir de URLs /jobs/view/<id>, query params currentJobId o enlaces relativos.
   */
  extractLinkedInJobId(rawUrl: string): string | null {
    const viewPathMatch = rawUrl.match(/\/jobs\/view\/(\d+)/);
    if (viewPathMatch?.[1]) {
      return viewPathMatch[1];
    }
    try {
      const parsedUrl = new URL(rawUrl);
      const currentJobId = parsedUrl.searchParams.get('currentJobId');
      if (currentJobId && /^\d+$/.test(currentJobId)) {
        return currentJobId;
      }
    } catch {
      // Puede ser una URL relativa; continuamos con el fallback por dígitos
    }
    const trailingDigitsMatch = rawUrl.match(/(\d{7,15})/);
    return trailingDigitsMatch?.[1] ?? null;
  }

  /**
   * Devuelve una URL limpia y estable de la oferta sin parámetros de tracking.
   */
  cleanJobUrl(rawUrl: string): string {
    const jobId = this.extractLinkedInJobId(rawUrl);
    if (jobId) {
      return `https://www.linkedin.com/jobs/view/${jobId}/`;
    }
    return rawUrl.split('?')[0] ?? rawUrl;
  }

  /**
   * Limpia saltos de línea, espacios múltiples y etiquetas visuales del título.
   */
  normalizeTitle(rawTitle: string): string {
    return rawTitle
      .replace(/\s+/g, ' ')
      .replace(/\(\s*empleo verificado\s*\)/gi, '')
      .replace(/\(\s*verified job\s*\)/gi, '')
      .replace(/solicitud sencilla/gi, '')
      .replace(/easy apply/gi, '')
      .trim();
  }

  /**
   * Descarta ofertas cuya descripción contiene frases características de idiomas no deseados.
   */
  evaluateLanguage(
    description: string,
    languageNegativePhrases: readonly string[],
  ): LanguageFilterResult {
    const normalizedDescription = description.toLowerCase();
    for (const phrase of languageNegativePhrases) {
      const normalizedPhrase = phrase.trim().toLowerCase();
      if (normalizedPhrase && normalizedDescription.includes(normalizedPhrase)) {
        return { passed: false, blockedBy: phrase };
      }
    }
    return { passed: true };
  }

  /**
   * Normaliza la etiqueta de un campo de formulario (sin tildes ni símbolos)
   * para usarla como clave estable en el caché local de respuestas.
   */
  normalizeFieldLabel(label: string): string {
    return label
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
}
