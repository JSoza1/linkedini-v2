/**
 * Selectores centralizados de LinkedIn Empleos.
 * Soporta tanto el layout nuevo (/jobs/search-results/ con LazyColumn)
 * como el layout clásico (/jobs/search/).
 */
export const LINKEDIN_SELECTORS = {
  // Autenticación y bloqueos
  loggedInMarkers: [
    '#global-nav',
    'nav.global-nav',
    'a[href*="/feed"]',
    'a[href*="/messaging"]',
    'a[href*="/notifications"]',
    'a[href*="/mynetwork"]',
  ],
  authUrlFragments: ['/login', '/authwall', '/uas/login'],
  challengeUrlFragments: ['/checkpoint/challenge', '/checkpoint/lg/'],
  captchaIframes: [
    'iframe[src*="captcha"]',
    'iframe[src*="arkose"]',
    'iframe[title*="challenge" i]',
  ],

  // Columnas LazyColumn (layout nuevo: nth(0)=lista izquierda, nth(1)=detalle derecho)
  lazyColumn: 'div[data-testid="lazy-column"]',
  dismissJobButton: 'button[data-view-name="dismiss-job"]',

  // Listado de ofertas (fallback layout clásico)
  resultsListContainer:
    'div[data-testid="lazy-column"], .jobs-search-results-list, .scaffold-layout__list',
  jobCards: 'li[data-occludable-job-id], div.job-card-container, div[data-job-id]',
  cardTitleLink:
    'a.job-card-container__link, a.job-card-list__title--link, a[href*="/jobs/view/"]',
  cardCompany:
    '.artdeco-entity-lockup__subtitle, .job-card-container__primary-description, .job-card-container__company-name',
  cardLocation: '.artdeco-entity-lockup__caption, .job-card-container__metadata-wrapper',

  // Paginación (en el layout nuevo el botón "Siguiente" no tiene aria-label)
  nextPageButton:
    'button.jobs-search-pagination__button--next, button[aria-label="Siguiente"], button[aria-label="Next"], button:has-text("Siguiente"), button:has-text("Next")',

  // Panel de detalle
  detailDescription:
    '.jobs-description__content, .jobs-description-content__text, #job-details, .jobs-box__html-content, .jobs-description',
  easyApplyButton:
    'button[data-view-name="job-apply-button"][aria-label*="Solicitud sencilla"], button[data-view-name="job-apply-button"][aria-label*="Easy Apply"], button[data-view-name="job-apply-button"]:has-text("Solicitud sencilla"), button[data-view-name="job-apply-button"]:has-text("Easy Apply"), button.jobs-apply-button:has-text("Solicitud sencilla"), button.jobs-apply-button:has-text("Easy Apply"), button:has-text("Solicitud sencilla"), button:has-text("Easy Apply")',
  anyApplyButton: 'button[data-view-name="job-apply-button"], button.jobs-apply-button',

  // Modal de Solicitud Sencilla (Easy Apply) — CSS estándar válido para Playwright y querySelectorAll
  easyApplyModal:
    '[data-test-modal-id="easy-apply-modal"], .jobs-easy-apply-modal, dialog[open], [role="dialog"], [aria-modal="true"]',
  submitButton:
    'button[data-live-test-easy-apply-submit-button], button[aria-label*="Enviar solicitud"], button[aria-label*="Submit application"], button:has-text("Enviar solicitud"), button:has-text("Submit application")',
  reviewButton:
    'button[aria-label*="Revisar"], button[aria-label*="Review"], button:has-text("Revisar"), button:has-text("Review")',
  nextStepButton:
    'button[data-easy-apply-next-button], button[aria-label*="Siguiente"], button[aria-label*="Continue to next step"], button[aria-label*="Next"], button:has-text("Siguiente"), button:has-text("Next"), button:has-text("Continuar")',
  dismissModalButton:
    'button[aria-label="Descartar"], button[aria-label="Dismiss"], button.artdeco-modal__dismiss',
  confirmDiscardButton:
    'button[data-control-name="discard_application_confirm_btn"], button[data-test-dialog-secondary-btn], button:has-text("Descartar"), button:has-text("Discard")',
  validationError:
    '.artdeco-inline-feedback--error, [role="alert"], .fb-dash-form-element__error-field, [data-test-form-element-error-messages], [aria-live="assertive"]',
} as const;
