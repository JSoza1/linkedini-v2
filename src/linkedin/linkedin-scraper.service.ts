import { Inject, Injectable } from '@nestjs/common';
import type { Page } from 'playwright';
import { BrowserService } from '../browser/browser.service.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { RulesFilterService } from '../filter/rules-filter.service.js';
import { LINKEDIN_SELECTORS } from './linkedin.selectors.js';

export interface ScrapedJobCard {
  /** ID de LinkedIn si está disponible antes del clic; en el layout nuevo se resuelve al abrir el detalle. */
  linkedinJobId: string | null;
  /** Índice temporal inyectado en el DOM (data-linkedini-card-index) para hacer clic exacto. */
  domIndex: number;
  url: string | null;
  title: string;
  company: string | null;
  location: string | null;
  hasEasyApplyBadge: boolean;
}

export interface ScrapedJobDetail {
  linkedinJobId: string | null;
  url: string;
  description: string;
  isEasyApply: boolean;
}

export type AuthCheckState = 'authenticated' | 'auth_required' | 'challenge';

/**
 * Servicio de navegación y scraping para LinkedIn Empleos.
 * Soporta el layout actual con LazyColumn (/jobs/search-results/) y el clásico.
 */
@Injectable()
export class LinkedInScraperService {
  constructor(
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /**
   * Comprueba si la sesión de LinkedIn sigue activa o si apareció login / CAPTCHA.
   */
  async checkAuthState(page: Page): Promise<AuthCheckState> {
    const currentUrl = page.url().toLowerCase();

    if (LINKEDIN_SELECTORS.challengeUrlFragments.some((fragment) => currentUrl.includes(fragment))) {
      return 'challenge';
    }
    if (LINKEDIN_SELECTORS.authUrlFragments.some((fragment) => currentUrl.includes(fragment))) {
      return 'auth_required';
    }

    for (const iframeSelector of LINKEDIN_SELECTORS.captchaIframes) {
      if ((await page.locator(iframeSelector).count()) > 0) {
        return 'challenge';
      }
    }

    // Verificación principal: cookie de sesión oficial de LinkedIn (inmune a rediseños de CSS)
    const cookies = await page.context().cookies('https://www.linkedin.com').catch(() => []);
    const hasSessionCookie = cookies.some(
      (cookie) => cookie.name === 'li_at' && cookie.value.trim().length > 10,
    );
    if (hasSessionCookie) {
      return 'authenticated';
    }

    for (const marker of LINKEDIN_SELECTORS.loggedInMarkers) {
      if ((await page.locator(marker).first().isVisible().catch(() => false)) === true) {
        return 'authenticated';
      }
    }

    return 'auth_required';
  }

  async ensureSession(page: Page): Promise<AuthCheckState> {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
    await this.browser.humanDelay(1800, 3000);
    return this.checkAuthState(page);
  }

  async openSearchUrl(page: Page, searchUrl: string): Promise<AuthCheckState> {
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
    await this.browser.humanDelay(2500, 3800);
    return this.checkAuthState(page);
  }

  /**
   * Detecta bloqueos silenciosos o avisos de límite diario de LinkedIn en la página actual.
   */
  async detectSoftBlock(page: Page): Promise<string | null> {
    return page
      .evaluate(() => {
        const bodyText = (document.body?.innerText || '').toLowerCase();
        const blockSignals: Array<{ pattern: RegExp; reason: string }> = [
          {
            pattern: /has alcanzado el límite|reached the daily.*limit|limit.*easy apply/i,
            reason: 'LinkedIn informó que alcanzaste el límite diario de solicitudes.',
          },
          {
            pattern: /demasiadas solicitudes|too many requests|unusual activity|actividad inusual/i,
            reason: 'LinkedIn detectó actividad inusual o demasiadas solicitudes (rate limit).',
          },
          {
            pattern: /verificación de seguridad|security verification|let's do a quick security check/i,
            reason: 'LinkedIn solicita una verificación de seguridad manual.',
          },
        ];

        for (const signal of blockSignals) {
          if (signal.pattern.test(bodyText)) {
            return signal.reason;
          }
        }
        return null;
      })
      .catch(() => null);
  }

  /**
   * Scrollea progresivamente la columna izquierda (LazyColumn) hasta el final para
   * cargar todas las tarjetas de la página, vuelve arriba y extrae cada tarjeta.
   */
  async scrollAndExtractCards(page: Page): Promise<ScrapedJobCard[]> {
    // 1. Scroll progresivo sobre el primer LazyColumn (panel izquierdo de resultados)
    const maxScrollSteps = 12;
    let reachedBottomCount = 0;

    for (let step = 0; step < maxScrollSteps; step++) {
      const scrollState = await page.evaluate((listSelector) => {
        const container = document.querySelector<HTMLElement>(listSelector);
        if (!container) {
          window.scrollBy({ top: 600, behavior: 'smooth' });
          return { atBottom: false };
        }
        const beforeTop = container.scrollTop;
        container.scrollBy({ top: 650, behavior: 'smooth' });
        const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 30;
        const didNotMove = container.scrollTop === beforeTop && beforeTop > 0;
        return { atBottom: atBottom || didNotMove };
      }, LINKEDIN_SELECTORS.resultsListContainer);

      await this.browser.humanDelay(500, 1000);

      if (scrollState.atBottom) {
        reachedBottomCount += 1;
        if (reachedBottomCount >= 2) {
          break;
        }
      } else {
        reachedBottomCount = 0;
      }
    }

    // Volver al inicio de la lista izquierda para empezar desde la primera tarjeta
    await page.evaluate((listSelector) => {
      const container = document.querySelector<HTMLElement>(listSelector);
      if (container) {
        container.scrollTo({ top: 0, behavior: 'instant' });
      }
    }, LINKEDIN_SELECTORS.resultsListContainer);
    await this.browser.humanDelay(400, 800);

    // 2. Extraer tarjetas y etiquetarlas con data-linkedini-card-index
    const rawCards = await page.evaluate(
      ({ lazyColSel, dismissSel, classicCardsSel, titleSel, companySel, locationSel }) => {
        document.querySelectorAll('[data-linkedini-card-index]').forEach((element) => {
          element.removeAttribute('data-linkedini-card-index');
        });

        const leftColumn = document.querySelector<HTMLElement>(lazyColSel);
        if (leftColumn) {
          // Layout nuevo (/jobs/search-results/): tarjetas son <div role="button"> dentro del LazyColumn izquierdo
          const buttonCards = Array.from(
            leftColumn.querySelectorAll<HTMLElement>('div[role="button"]'),
          ).filter((cardElement) => {
            const viewName = cardElement.getAttribute('data-view-name') || '';
            if (viewName.includes('location-picker')) return false;
            const hasDismissButton = Boolean(cardElement.querySelector(dismissSel));
            const lines = (cardElement.innerText || '')
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean);
            return hasDismissButton || lines.length >= 3;
          });

          if (buttonCards.length > 0) {
            return buttonCards.map((cardElement, domIndex) => {
              cardElement.setAttribute('data-linkedini-card-index', String(domIndex));

              // El botón "Descartar empleo «Título»" contiene el título limpio sin duplicados sr-only
              const dismissBtn = cardElement.querySelector<HTMLElement>(dismissSel);
              const dismissLabel = dismissBtn?.getAttribute('aria-label') || '';
              const titleFromDismiss =
                dismissLabel.match(/[«"](.+?)[»"]/)?.[1]?.trim() || null;

              const lines = (cardElement.innerText || '')
                .split('\n')
                .map((line) =>
                  line
                    .replace(/\(\s*empleo verificado\s*\)/gi, '')
                    .replace(/\(\s*verified job\s*\)/gi, '')
                    .trim(),
                )
                .filter(Boolean);

              // Eliminar duplicados consecutivos (LinkedIn duplica el título por accesibilidad)
              const distinctLines = lines.filter(
                (line, idx) => idx === 0 || line.toLowerCase() !== lines[idx - 1]?.toLowerCase(),
              );

              // Detectar la línea de ubicación (suele contener "(En remoto)", "(Híbrido)" o "(Presencial)")
              const modeLine =
                distinctLines.find((line) =>
                  /\((en remoto|remoto|remote|híbrido|hibrido|hybrid|presencial|on-site)\)/i.test(
                    line,
                  ),
                ) ??
                distinctLines[2] ??
                null;

              const linkEl = cardElement.querySelector<HTMLAnchorElement>(
                'a[href*="/jobs/view/"], a[href*="currentJobId="]',
              );
              const cardText = (cardElement.innerText || '').toLowerCase();

              return {
                domIndex,
                idAttr: cardElement.getAttribute('data-job-id') || '',
                href: linkEl?.href || '',
                title: titleFromDismiss || distinctLines[0] || '',
                company: distinctLines[1] ?? null,
                location: modeLine,
                hasEasyApplyBadge:
                  cardText.includes('solicitud sencilla') || cardText.includes('easy apply'),
              };
            });
          }
        }

        // Fallback: layout clásico
        const classicCards = Array.from(document.querySelectorAll<HTMLElement>(classicCardsSel));
        return classicCards.map((cardElement, domIndex) => {
          cardElement.setAttribute('data-linkedini-card-index', String(domIndex));
          const idAttr =
            cardElement.getAttribute('data-occludable-job-id') ||
            cardElement.getAttribute('data-job-id') ||
            '';
          const linkEl = cardElement.querySelector<HTMLAnchorElement>(titleSel);
          const companyEl = cardElement.querySelector<HTMLElement>(companySel);
          const locationEl = cardElement.querySelector<HTMLElement>(locationSel);
          const cardText = (cardElement.textContent || '').toLowerCase();

          return {
            domIndex,
            idAttr,
            href: linkEl?.href || '',
            title: (linkEl?.innerText || linkEl?.textContent || '').trim(),
            company: companyEl?.innerText?.trim() || null,
            location: locationEl?.innerText?.trim() || null,
            hasEasyApplyBadge:
              cardText.includes('solicitud sencilla') || cardText.includes('easy apply'),
          };
        });
      },
      {
        lazyColSel: LINKEDIN_SELECTORS.lazyColumn,
        dismissSel: LINKEDIN_SELECTORS.dismissJobButton,
        classicCardsSel: LINKEDIN_SELECTORS.jobCards,
        titleSel: LINKEDIN_SELECTORS.cardTitleLink,
        companySel: LINKEDIN_SELECTORS.cardCompany,
        locationSel: LINKEDIN_SELECTORS.cardLocation,
      },
    );

    const results: ScrapedJobCard[] = [];
    for (const rawCard of rawCards) {
      const cleanTitle = this.rules
        .normalizeTitle(rawCard.title)
        .replace(/^(seleccionado|selected),\s*/i, '')
        .trim();
      if (cleanTitle.length < 3) {
        continue;
      }

      const jobId =
        (/^\d+$/.test(rawCard.idAttr) ? rawCard.idAttr : null) ??
        (rawCard.href ? this.rules.extractLinkedInJobId(rawCard.href) : null);

      results.push({
        linkedinJobId: jobId,
        domIndex: rawCard.domIndex,
        url: jobId ? this.rules.cleanJobUrl(`https://www.linkedin.com/jobs/view/${jobId}/`) : null,
        title: cleanTitle,
        company: rawCard.company,
        location: rawCard.location,
        hasEasyApplyBadge: rawCard.hasEasyApplyBadge,
      });
    }

    return results;
  }

  /**
   * Hace clic en la tarjeta seleccionada para cargar el panel derecho,
   * resuelve el linkedin_job_id real desde la URL (currentJobId) y lee la descripción.
   */
  async openJobDetail(page: Page, card: ScrapedJobCard): Promise<ScrapedJobDetail> {
    const previousJobId = this.rules.extractLinkedInJobId(page.url());
    const cardLocator = page.locator(`[data-linkedini-card-index="${card.domIndex}"]`).first();

    if ((await cardLocator.count()) > 0) {
      try {
        await cardLocator.scrollIntoViewIfNeeded();
        await this.browser.humanDelay(350, 750);
        await cardLocator.click({ timeout: 5000 });
      } catch (error) {
        this.logger.debug(
          'Scraper',
          `No se pudo hacer clic en tarjeta #${card.domIndex}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (card.url) {
      await page.goto(card.url, { waitUntil: 'domcontentloaded' });
    }

    // Esperar a que cambie currentJobId en la URL o se refresque el panel derecho
    await this.browser.humanDelay(1400, 2400);

    const resolvedJobId =
      this.rules.extractLinkedInJobId(page.url()) ?? card.linkedinJobId ?? previousJobId;
    const resolvedUrl = resolvedJobId
      ? `https://www.linkedin.com/jobs/view/${resolvedJobId}/`
      : page.url();

    // Leer descripción: esperar brevemente (hasta ~5s) a que el panel derecho termine de cargar
    let description = '';
    const lazyColumnsCount = await page.locator(LINKEDIN_SELECTORS.lazyColumn).count();
    if (lazyColumnsCount >= 2) {
      const rightColumn = page.locator(LINKEDIN_SELECTORS.lazyColumn).nth(1);
      for (let attempt = 0; attempt < 8; attempt++) {
        description = (await rightColumn.innerText({ timeout: 2000 }).catch(() => '')).trim();
        if (description.length >= 50) {
          break;
        }
        await this.browser.humanDelay(500, 750);
      }
    }

    // Fallback para layout clásico con timeout corto (evita esperar 30s cuando no existe en UI 2026)
    if (description.length < 50) {
      const classicDesc = page.locator(LINKEDIN_SELECTORS.detailDescription).first();
      description = (await classicDesc.innerText({ timeout: 2000 }).catch(() => '')).trim();
    }

    const isEasyApply = await page
      .locator(LINKEDIN_SELECTORS.easyApplyButton)
      .first()
      .isVisible()
      .catch(() => false);

    return {
      linkedinJobId: resolvedJobId,
      url: resolvedUrl,
      description,
      isEasyApply,
    };
  }

  /**
   * Abre una oferta puntual directamente por su URL (/jobs/view/<id>/) y extrae
   * sus metadatos, descripción y disponibilidad de Solicitud Sencilla.
   */
  async openDirectJobUrl(
    page: Page,
    rawUrl: string,
  ): Promise<{
    linkedinJobId: string;
    url: string;
    title: string;
    company: string | null;
    location: string | null;
    description: string;
    isEasyApply: boolean;
  } | null> {
    const jobId = this.rules.extractLinkedInJobId(rawUrl);
    if (!jobId) {
      return null;
    }

    const cleanUrl = this.rules.cleanJobUrl(rawUrl);
    await page.goto(cleanUrl, { waitUntil: 'domcontentloaded' });
    await this.browser.humanDelay(2000, 3200);

    const metadata = await page.evaluate(() => {
      const heading = document.querySelector<HTMLElement>('h1');
      const companyLink = document.querySelector<HTMLElement>(
        'a[href*="/company/"], .job-details-jobs-unified-top-card__company-name',
      );
      const descriptionEl = document.querySelector<HTMLElement>(
        '.jobs-description__content, .jobs-description-content__text, #job-details, .jobs-box__html-content, main',
      );

      const rawTitle = (heading?.innerText || document.title || '').trim();
      const company = companyLink?.innerText?.trim() || null;
      const description = (descriptionEl?.innerText || '').trim();

      return { rawTitle, company, description };
    });

    const isEasyApply = await page
      .locator(LINKEDIN_SELECTORS.easyApplyButton)
      .first()
      .isVisible()
      .catch(() => false);

    return {
      linkedinJobId: jobId,
      url: cleanUrl,
      title: this.rules.normalizeTitle(metadata.rawTitle) || `Oferta ${jobId}`,
      company: metadata.company,
      location: null,
      description: metadata.description,
      isEasyApply,
    };
  }

  /**
   * Avanza a la siguiente página de resultados haciendo scroll al fondo del panel izquierdo
   * y clic en el botón "Siguiente" / "Next".
   */
  async goToNextPage(page: Page): Promise<boolean> {
    // Asegurar que el botón de paginación al fondo del LazyColumn izquierdo esté en vista
    await page.evaluate((listSelector) => {
      const container = document.querySelector<HTMLElement>(listSelector);
      if (container) {
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
      }
    }, LINKEDIN_SELECTORS.resultsListContainer);
    await this.browser.humanDelay(600, 1200);

    const nextBtn = page.locator(LINKEDIN_SELECTORS.nextPageButton).first();
    const visible = await nextBtn.isVisible().catch(() => false);
    if (!visible) {
      return false;
    }
    const disabled = await nextBtn.isDisabled().catch(() => true);
    if (disabled) {
      return false;
    }

    await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
    await this.browser.humanDelay(800, 1500);
    await nextBtn.click();
    await this.browser.humanDelay(2200, 3500);
    return true;
  }
}
