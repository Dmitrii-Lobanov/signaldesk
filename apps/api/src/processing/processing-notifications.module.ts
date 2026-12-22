import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ProcessingNotificationListenerService } from './processing-notification-listener.service.js';

@Module({
  imports: [ConfigModule],
  providers: [ProcessingNotificationListenerService],
  exports: [ProcessingNotificationListenerService],
})
export class ProcessingNotificationsModule {}
