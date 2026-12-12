import { Injectable } from '@nestjs/common';

export type LogLevel = 'info' | 'warn' | 'error' | 'success' | 'debug';

/**
 * Logger de consola con marca de hora e iconos visuales por severidad.
 */
@Injectable()
export class ConsoleLoggerService {
  private timestamp(): string {
    return new Date().toLocaleTimeString('es-AR', { hour12: false });
  }

  info(scope: string, message: string): void {
    console.log(`[${this.timestamp()}] ℹ️  [${scope}] ${message}`);
  }

  success(scope: string, message: string): void {
    console.log(`[${this.timestamp()}] ✅ [${scope}] ${message}`);
  }

  warn(scope: string, message: string): void {
    console.warn(`[${this.timestamp()}] ⚠️  [${scope}] ${message}`);
  }

  error(scope: string, message: string, code?: string): void {
    const codePart = code ? ` (${code})` : '';
    console.error(`[${this.timestamp()}] ❌ [${scope}]${codePart} ${message}`);
  }

  debug(scope: string, message: string): void {
    if (process.env.DEBUG === 'true') {
      console.log(`[${this.timestamp()}] 🐛 [${scope}] ${message}`);
    }
  }
}
