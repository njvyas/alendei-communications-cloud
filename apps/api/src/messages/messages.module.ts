import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { AppConfigService } from '../config/app-config.service';
import { ProviderAdaptersModule } from '../provider-adapters/provider-adapters.module';
import { ProvidersModule } from '../providers/providers.module';
import { DispatchWorker } from './dispatch/dispatch.worker';
import { DispatcherService } from './dispatch/dispatcher.service';
import { SMS_SEGMENT_CEILING } from './dispatch/submission-mapping';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';
import { MessageSubmissionCore } from './submission/message-submission.core';
import { MessageUsageController } from './usage/message-usage.controller';
import { MessageUsageService } from './usage/message-usage.service';

@Module({
  imports: [ProvidersModule, ProviderAdaptersModule, BillingModule],
  controllers: [MessagesController, MessageUsageController],
  providers: [
    MessagesService,
    MessageSubmissionCore,
    MessageUsageService,
    DispatcherService,
    DispatchWorker,
    // D5/E: the dispatch re-check uses the same SMS segment ceiling as submission.
    {
      provide: SMS_SEGMENT_CEILING,
      useFactory: (config: AppConfigService) => config.sms.maxSegments,
      inject: [AppConfigService],
    },
  ],
  // Phase 8B PR 8B-3b: the shared core is exported for its one admitted second consumer, the
  // campaign executor, which reaches it only with an automation-capability proof
  // (message-submission.architecture.spec.ts pins that no other module uses it).
  exports: [MessagesService, DispatcherService, MessageSubmissionCore],
})
export class MessagesModule {}
