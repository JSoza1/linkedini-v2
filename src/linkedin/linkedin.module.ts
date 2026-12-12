import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { BrowserModule } from '../browser/browser.module.js';
import { FilterModule } from '../filter/filter.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { EasyApplyFillerService } from './easy-apply-filler.service.js';
import { EasyApplyInspectorService } from './easy-apply-inspector.service.js';
import { LinkedInScraperService } from './linkedin-scraper.service.js';

@Module({
  imports: [BrowserModule, FilterModule, AiModule, StorageModule, TelegramModule],
  providers: [LinkedInScraperService, EasyApplyInspectorService, EasyApplyFillerService],
  exports: [LinkedInScraperService, EasyApplyInspectorService, EasyApplyFillerService],
})
export class LinkedInModule {}
