import { Module } from '@nestjs/common';
import { SqliteService } from './sqlite.service.js';
import { StorageRepository } from './storage.repository.js';

@Module({
  providers: [SqliteService, StorageRepository],
  exports: [SqliteService, StorageRepository],
})
export class StorageModule {}
