import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import { ConfigService } from '../common/config.service.js';
import { AppError } from '../common/errors.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmJsonOptions {
  temperature?: number;
  maxTokens?: number;
}

export type FetchLike = typeof fetch;

/**
 * Extrae el primer objeto JSON válido desde la salida cruda del modelo.
 * Limpia bloques <think>...</think> y fences markdown (```json) emitidos por
 * modelos de razonamiento antes de parsear.
 */
export function extractJsonText(rawContent: string): string {
  // 1. Elimina bloques <think>...</think> que emiten modelos de razonamiento (ej. Nemotron Super/Ultra)
  const withoutThink = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // 2. Si viene envuelto en ```json ... ``` o ``` ... ```
  const fenceMatch = withoutThink.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    return fenceMatch[1].trim();
  }

  // 3. Busca el primer objeto JSON balanceado { ... }
  const firstBrace = withoutThink.indexOf('{');
  const lastBrace = withoutThink.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return withoutThink.slice(firstBrace, lastBrace + 1).trim();
  }

  return withoutThink;
}

/**
 * Cliente HTTP genérico para proveedores LLM OpenAI-compatibles
 * (NVIDIA NIM / Nemotron, Ollama, LM Studio, OpenAI, Gemini, OpenRouter, etc.).
 */
@Injectable()
export class LlmClient {
  private readonly fetchFn: FetchLike;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Optional() fetchFn?: FetchLike,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  /**
   * Envía mensajes al endpoint /chat/completions y valida la respuesta JSON
   * contra un esquema Zod, clasificando errores de red, autenticación y formato.
   */
  async completeJson<TSchema extends z.ZodTypeAny>(
    messages: ChatMessage[],
    schema: TSchema,
    options: LlmJsonOptions = {},
  ): Promise<z.infer<TSchema>> {
    const apiKey = this.config.env.LLM_API_KEY.trim();
    const baseUrl = this.config.env.LLM_BASE_URL.replace(/\/+$/, '');
    const isLocal =
      baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.0.0.1');

    // Permitir proveedores locales (Ollama/LM Studio) sin API key; los remotos sí la exigen
    if (!apiKey && !isLocal) {
      throw new AppError(
        'LLM_AUTH_ERROR',
        'Falta LLM_API_KEY en .env para conectar con el proveedor remoto (ej. NVIDIA NIM).',
      );
    }

    const endpoint = `${baseUrl}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.env.LLM_MODEL,
      messages,
      temperature: options.temperature ?? this.config.env.LLM_TEMPERATURE,
      max_tokens: options.maxTokens ?? this.config.env.LLM_MAX_TOKENS,
    };

    // Modelos de razonamiento suelen funcionar mejor con LLM_USE_JSON_MODE=false
    if (this.config.env.LLM_USE_JSON_MODE) {
      body.response_format = { type: 'json_object' };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.env.LLM_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new AppError(
          'LLM_TIMEOUT',
          `El modelo ${this.config.env.LLM_MODEL} excedió el timeout de ${this.config.env.LLM_TIMEOUT_MS}ms.`,
        );
      }
      throw new AppError(
        'LLM_NETWORK_ERROR',
        `Error de red conectando a ${endpoint}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!response.ok) {
      const errorSnippet = (await response.text().catch(() => '')).slice(0, 300);
      if (response.status === 401 || response.status === 403) {
        throw new AppError(
          'LLM_AUTH_ERROR',
          `Autenticación rechazada por el proveedor LLM (HTTP ${response.status}). Verificá tu LLM_API_KEY.`,
        );
      }
      if (response.status === 429) {
        throw new AppError(
          'LLM_RATE_LIMIT',
          `Límite de tasa alcanzado en el proveedor LLM (HTTP 429). ${errorSnippet}`,
        );
      }
      throw new AppError(
        'LLM_API_ERROR',
        `Error HTTP ${response.status} del proveedor LLM: ${errorSnippet}`,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AppError('LLM_INVALID_JSON', 'La respuesta HTTP del proveedor LLM no es JSON válido.');
    }

    const choice = (
      payload as {
        choices?: Array<{
          finish_reason?: string | null;
          message?: { content?: string | null };
        }>;
      }
    )?.choices?.[0];

    const content = choice?.message?.content;
    const finishReason = choice?.finish_reason;

    if (!content || typeof content !== 'string') {
      if (finishReason === 'length') {
        throw new AppError(
          'LLM_INVALID_JSON',
          'El modelo agotó LLM_MAX_TOKENS durante el razonamiento interno sin emitir respuesta. Aumentá LLM_MAX_TOKENS en .env.',
        );
      }
      throw new AppError('LLM_INVALID_JSON', 'El proveedor LLM devolvió un mensaje vacío.');
    }

    const extracted = extractJsonText(content);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(extracted);
    } catch {
      if (finishReason === 'length') {
        throw new AppError(
          'LLM_INVALID_JSON',
          `La respuesta del modelo se truncó por límite de tokens (finish_reason=length). Aumentá LLM_MAX_TOKENS. Fragmento: ${extracted.slice(0, 200)}`,
        );
      }
      throw new AppError(
        'LLM_INVALID_JSON',
        `El modelo no devolvió JSON parseable. Fragmento: ${extracted.slice(0, 200)}`,
      );
    }

    const validated = schema.safeParse(parsedJson);
    if (!validated.success) {
      const schemaIssues = validated.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new AppError(
        'LLM_SCHEMA_MISMATCH',
        `El JSON del modelo no cumple el esquema esperado: ${schemaIssues}`,
      );
    }

    return validated.data;
  }

  /**
   * Envía un ping mínimo para comprobar conectividad, modelo activo y salida JSON.
   */
  async testConnection(): Promise<{ ok: true; model: string; reply: string }> {
    const PingSchema = z.object({
      status: z.string(),
      message: z.string(),
    });

    const result = await this.completeJson(
      [
        {
          role: 'system',
          content: 'Responde únicamente con un objeto JSON válido con las claves "status" y "message".',
        },
        {
          role: 'user',
          content: 'Devolvé {"status":"ok","message":"modelo listo"}',
        },
      ],
      PingSchema,
      { temperature: 0, maxTokens: 1024 },
    );

    return { ok: true, model: this.config.env.LLM_MODEL, reply: result.message };
  }
}
