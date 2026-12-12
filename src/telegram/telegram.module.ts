import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { TelegramAgentService } from './telegram-agent.service.js';
import { TelegramBotService } from './telegram-bot.service.js';
import { TelegramClient } from './telegram.client.js';
import { TelegramScheduleService } from './telegram-schedule.service.js';

@Module({
  imports: [StorageModule, AiModule],
  providers: [TelegramClient, TelegramScheduleService, TelegramAgentService, TelegramBotService],
  exports: [TelegramClient, TelegramScheduleService, TelegramAgentService, TelegramBotService],
})
export class TelegramModule {}
