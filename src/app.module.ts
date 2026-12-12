import { Module } from '@nestjs/common';
import { AiModule } from './ai/ai.module.js';
import { BrowserModule } from './browser/browser.module.js';
import { CommonModule } from './common/common.module.js';
import { FilterModule } from './filter/filter.module.js';
import { LinkedInModule } from './linkedin/linkedin.module.js';
import { OrchestratorModule } from './orchestrator/orchestrator.module.js';
import { StorageModule } from './storage/storage.module.js';
import { TelegramModule } from './telegram/telegram.module.js';

@Module({
  imports: [
    CommonModule,
    StorageModule,
    FilterModule,
    AiModule,
    BrowserModule,
    LinkedInModule,
    TelegramModule,
    OrchestratorModule,
  ],
})
export class AppModule {}
