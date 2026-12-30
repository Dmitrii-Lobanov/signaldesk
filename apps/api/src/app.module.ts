import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { FeedbackModule } from './feedback/feedback.module.js';
import { AuthModule } from '@thallesp/nestjs-better-auth';
import { WorkspaceMembership } from './workspaces/workspace-membership.entity.js';
import { auth } from './auth/auth.js';
import { HealthController } from './operations/health.controller.js';
import { ProcessingNotificationsModule } from './processing/processing-notifications.module.js';
import { IntegrationsModule } from './integrations/integrations.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['../../.env', '.env'],
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres',
        url: configService.getOrThrow<string>('DATABASE_URL'),
        autoLoadEntities: true,
        synchronize: false,
        retryAttempts: 3,
        retryDelay: 1000,
      }),
    }),
    TypeOrmModule.forFeature([WorkspaceMembership]),
    AuthModule.forRoot({
      auth,
      bodyParser: {
        json: {
          rawBody: true,
          limit: '32kb',
        },
        urlencoded: {
          enabled: false,
        },
      },
    }),
    ProcessingNotificationsModule,
    FeedbackModule,
    IntegrationsModule,
  ],
  controllers: [AppController, HealthController],
  providers: [AppService],
})
export class AppModule {}
