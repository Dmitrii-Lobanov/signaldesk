import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ProcessingNotificationListenerService } from './processing-notification-listener.service.js';
import { ProcessingStreamAccessService } from './processing-stream-access.service.js';
import { ProcessingStreamController } from './processing-stream.controller.js';
import { ProcessingStreamService } from './processing-stream.service.js';

@Module({
  imports: [ConfigModule],
  controllers: [ProcessingStreamController],
  providers: [
    ProcessingNotificationListenerService,
    ProcessingStreamAccessService,
    ProcessingStreamService,
  ],
  exports: [ProcessingNotificationListenerService, ProcessingStreamService],
})
export class ProcessingNotificationsModule {}
