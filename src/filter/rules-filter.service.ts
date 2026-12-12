import { Injectable } from '@nestjs/common';

export interface TitleFilterResult {
  passed: boolean;
  matchedKeyword?: string;
  rejectedBy?: string;
}

export interface LanguageFilterResult {
  passed: boolean;
  blockedBy?: string;
}

/**
 * Motor de filtrado local (sin consumo de tokens IA).
 * Realiza extracción canónica de IDs de LinkedIn, filtrado exacto de títulos
 * y detección rápida de descripciones en idiomas excluidos.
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
   * Evalúa el título contra palabras negativas (prioridad de descarte) y positivas.
   */
  evaluateTitle(
    rawTitle: string,
    positiveKeywords: readonly string[],
    negativeKeywords: readonly string[],
  ): TitleFilterResult {
    const normalizedTitle = this.normalizeTitle(rawTitle).toLowerCase();
    if (normalizedTitle.length < 3) {
      return { passed: false, rejectedBy: 'title_too_short' };
    }

    for (const negativeKeyword of negativeKeywords) {
      if (this.containsExactTerm(negativeKeyword.toLowerCase(), normalizedTitle)) {
        return { passed: false, rejectedBy: negativeKeyword };
      }
    }

    if (positiveKeywords.length === 0) {
      return { passed: true };
    }

    for (const positiveKeyword of positiveKeywords) {
      if (this.containsExactTerm(positiveKeyword.toLowerCase(), normalizedTitle)) {
        return { passed: true, matchedKeyword: positiveKeyword };
      }
    }

    return { passed: false, rejectedBy: 'no_positive_keyword' };
  }

  /**
   * Filtra localmente por modalidad y ubicación usando el texto de la tarjeta
   * antes de abrir el detalle o llamar a la IA (ahorra clics y tokens).
   */
  evaluateLocationAndMode(
    locationText: string | null,
    preferredWorkModes: readonly ('remote' | 'hybrid' | 'onsite')[],
    allowedHybridLocations: readonly string[],
    candidateCountry: string,
  ): { passed: boolean; rejectedBy?: string } {
    if (!locationText || locationText.trim().length === 0) {
      return { passed: true };
    }

    const normalizedLocation = this.normalizeFieldLabel(locationText);
    const isRemote = /\b(remoto|remote)\b/.test(normalizedLocation);
    const isHybrid = /\b(hibrido|hybrid)\b/.test(normalizedLocation);
    const isOnsite = /\b(presencial|on site|onsite)\b/.test(normalizedLocation);

    if (isRemote) {
      return preferredWorkModes.includes('remote')
        ? { passed: true }
        : { passed: false, rejectedBy: `remote_not_preferred: ${locationText}` };
    }

    if (isOnsite && !preferredWorkModes.includes('onsite')) {
      return { passed: false, rejectedBy: `onsite_rejected: ${locationText}` };
    }

    if (isHybrid) {
      if (!preferredWorkModes.includes('hybrid')) {
        return { passed: false, rejectedBy: `hybrid_not_preferred: ${locationText}` };
      }

      if (allowedHybridLocations.length > 0) {
        // Si menciona explícitamente otro país distinto al del candidato, descartar aunque coincida el nombre de ciudad (ej. "San Isidro, Perú")
        const normalizedCountry = this.normalizeFieldLabel(candidateCountry);
        const otherCountries = [
          'mexico',
          'cdmx',
          'ciudad de mexico',
          'colombia',
          'medellin',
          'bogota',
          'peru',
          'lima',
          'chile',
          'santiago',
          'brasil',
          'brazil',
          'sao paulo',
          'espana',
          'spain',
          'madrid',
          'barcelona',
          'uruguay',
          'montevideo',
          'ecuador',
          'costa rica',
          'panama',
          'guatemala',
          'paraguay',
          'bolivia',
          'venezuela',
          'estados unidos',
          'united states',
        ].filter((countryTerm) => countryTerm !== normalizedCountry);

        if (otherCountries.some((countryTerm) => normalizedLocation.includes(countryTerm))) {
          return { passed: false, rejectedBy: `hybrid_foreign_location: ${locationText}` };
        }

        const matchesAllowedArea = allowedHybridLocations.some((allowedArea) =>
          normalizedLocation.includes(this.normalizeFieldLabel(allowedArea)),
        );
        if (!matchesAllowedArea) {
          return { passed: false, rejectedBy: `hybrid_outside_area: ${locationText}` };
        }
      }
    }

    return { passed: true };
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

  /**
   * Verifica coincidencia de término completo respetando límites Unicode.
   * Evita falsos positivos (ej. que "java" bloquee "javascript") y soporta
   * símbolos técnicos como ".net", "c#", "c++", "ux/ui" o "front-end".
   */
  private containsExactTerm(term: string, text: string): boolean {
    const trimmedTerm = term.trim();
    if (!trimmedTerm) return false;
    const escapedTerm = trimmedTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundaryPattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapedTerm}(?![\\p{L}\\p{N}_])`, 'iu');
    return boundaryPattern.test(text);
  }
}
