import { Controller, Get, Param, ParseUUIDPipe, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiProduces,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import type { Response } from 'express';
import { ProcessingStreamService } from './processing-stream.service.js';

@ApiTags('processing')
@Controller('workspaces/:workspaceId/processing')
export class ProcessingStreamController {
  constructor(private readonly streams: ProcessingStreamService) {}

  @Get('events')
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'Authenticated processing notification stream',
    schema: {
      type: 'string',
    },
  })
  @ApiBadRequestResponse()
  @ApiUnauthorizedResponse()
  @ApiForbiddenResponse()
  @ApiResponse({
    status: 429,
    description: 'Stream connection limit reached',
  })
  @ApiResponse({
    status: 503,
    description: 'Stream authorization unavailable',
  })
  async events(
    @Param('workspaceId', new ParseUUIDPipe())
    workspaceId: string,
    @Session() session: UserSession,
    @Res() response: Response,
  ): Promise<void> {
    await this.streams.open(
      {
        workspaceId: workspaceId.toLowerCase(),
        userId: session.user.id,
        sessionId: session.session.id,
      },
      response,
    );
  }
}
