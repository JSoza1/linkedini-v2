import { z } from 'zod';

/**
 * Convierte valores booleanos o strings ("true"/"false") provenientes de .env.
 */
const BooleanStringSchema = z
  .union([z.boolean(), z.string()])
  .transform((rawValue) => {
    if (typeof rawValue === 'boolean') return rawValue;
    return rawValue.trim().toLowerCase() === 'true';
  });

/**
 * Modos progresivos de operación para postulaciones automáticas:
 * - dry-run: evalúa ofertas con IA sin abrir formularios.
 * - fill-and-pause: completa los campos con IA y pausa antes de enviar.
 * - auto-submit: envía automáticamente si hay alta confianza y no requiere intervención humana.
 */
export const ApplyModeSchema = z.enum(['dry-run', 'fill-and-pause', 'auto-submit']);
export type ApplyMode = z.infer<typeof ApplyModeSchema>;

/**
 * Esquema de validación para variables de entorno (.env).
 */
export const EnvConfigSchema = z.object({
  LLM_BASE_URL: z.string().url().default('https://integrate.api.nvidia.com/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().min(1).default('nvidia/nemotron-3.5-super-vl-120b-a12b'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(5000).max(300000).default(60000),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(1.5).default(0.2),
  LLM_MAX_TOKENS: z.coerce.number().int().min(256).max(32768).default(8192),
  LLM_USE_JSON_MODE: BooleanStringSchema.default(false),

  HEADLESS: BooleanStringSchema.default(false),
  APPLY_MODE: ApplyModeSchema.default('dry-run'),

  MAX_APPLICATIONS_PER_RUN: z.coerce.number().int().min(1).max(50).default(5),
  MAX_APPLICATIONS_PER_DAY: z.coerce.number().int().min(1).max(100).default(15),
  MIN_ACTION_DELAY_MS: z.coerce.number().int().min(200).max(15000).default(1200),
  MAX_ACTION_DELAY_MS: z.coerce.number().int().min(500).max(30000).default(3500),
  SEARCH_INTERVAL_MINUTES: z.coerce.number().int().min(10).max(1440).default(360),

  DATA_DIR: z.string().min(1).default('.data'),
  PRIVATE_DIR: z.string().min(1).default('private'),

  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_CHAT_ID: z.string().default(''),
  TELEGRAM_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).max(60000).default(5000),
});

export type EnvConfig = z.infer<typeof EnvConfigSchema>;

const SalaryRangeSchema = z.object({
  min: z.number().positive(),
  desired: z.number().positive(),
  period: z.enum(['monthly', 'annual']).default('monthly'),
});

/**
 * Esquema del perfil estructurado del candidato (private/profile.json).
 * Complementa el CV con datos concretos solicitados frecuentemente en formularios.
 */
export const CandidateProfileSchema = z.object({
  fullName: z.string().min(1),
  email: z.string().email(),
  phone: z.string().min(5),
  city: z.string().min(1),
  country: z.string().min(1),
  linkedinUrl: z.string().url().optional(),
  githubUrl: z.string().url().optional(),
  portfolioUrl: z.string().url().optional(),
  yearsOfExperienceTotal: z.number().min(0),
  experienceByTech: z.record(z.string(), z.number().min(0)).default({}),
  englishLevel: z.string().min(1),
  salaryExpectations: z.object({
    ARS: SalaryRangeSchema,
    USD: SalaryRangeSchema,
    EUR: SalaryRangeSchema,
  }),
  noticePeriodDays: z.number().int().min(0).default(0),
  workAuthorization: z.string().min(1),
  willingToRelocate: z.boolean().default(false),
  preferredWorkModes: z.array(z.enum(['remote', 'hybrid', 'onsite'])).min(1),
  allowedHybridLocations: z.array(z.string().min(1)).default([]),
  workModeRules: z.string().optional(),
  decisionRules: z.object({
    mustMatch: z.array(z.string()).default([]),
    dealBreakers: z.array(z.string()).default([]),
    minAiScore: z.number().int().min(0).max(100).default(70),
  }),
  extraFaq: z.record(z.string(), z.string()).default({}),
  cvPdfPath: z.string().optional(),
});

export type CandidateProfile = z.infer<typeof CandidateProfileSchema>;

/**
 * Esquema de cada búsqueda de LinkedIn configurada en private/searches.json.
 */
export const SearchEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z
    .string()
    .url()
    .refine((searchUrl) => searchUrl.startsWith('https://www.linkedin.com/jobs/'), {
      message: 'La URL debe empezar con https://www.linkedin.com/jobs/',
    }),
  enabled: z.boolean().default(true),
  maxPages: z.number().int().min(1).max(30).default(5),
  onlyEasyApply: z.boolean().default(true),
});

export const SearchesFileSchema = z.object({
  searches: z.array(SearchEntrySchema),
});

export type SearchEntry = z.infer<typeof SearchEntrySchema>;

/**
 * Esquema de listas de filtrado rápido (private/keywords.json).
 */
export const KeywordsFileSchema = z.object({
  positive: z.array(z.string().min(1)).default([]),
  negative: z.array(z.string().min(1)).default([]),
  language: z.array(z.string().min(1)).default([]),
});

export type KeywordsConfig = z.infer<typeof KeywordsFileSchema>;
