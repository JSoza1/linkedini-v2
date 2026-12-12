import { Module } from '@nestjs/common';
import { FilterModule } from '../filter/filter.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { FormReasonerService } from './form-reasoner.service.js';
import { JobEvaluatorService } from './job-evaluator.service.js';
import { LlmClient } from './llm.client.js';

@Module({
  imports: [StorageModule, FilterModule],
  providers: [LlmClient, JobEvaluatorService, FormReasonerService],
  exports: [LlmClient, JobEvaluatorService, FormReasonerService],
})
export class AiModule {}
