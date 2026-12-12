import { Module } from '@nestjs/common';
import { RulesFilterService } from './rules-filter.service.js';

@Module({
  providers: [RulesFilterService],
  exports: [RulesFilterService],
})
export class FilterModule {}
