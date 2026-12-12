import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { BrowserModule } from '../browser/browser.module.js';
import { FilterModule } from '../filter/filter.module.js';
import { LinkedInModule } from '../linkedin/linkedin.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { OrchestratorService } from './orchestrator.service.js';

@Module({
  imports: [BrowserModule, LinkedInModule, FilterModule, AiModule, StorageModule, TelegramModule],
  providers: [OrchestratorService],
  exports: [OrchestratorService],
})
export class OrchestratorModule {}
