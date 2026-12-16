import { ApiProperty } from '@nestjs/swagger';

export class ProcessingAttemptResponseDto {
  @ApiProperty()
  attempt!: number;

  @ApiProperty()
  errorCode!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
  })
  failedAt!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
  })
  retryAt!: string | null;
}

export const PROCESSING_HISTORY_STATUSES = [
  'pending',
  'processing',
  'retrying',
  'completed',
  'failed',
  'superseded',
] as const;

export type ProcessingHistoryStatus =
  (typeof PROCESSING_HISTORY_STATUSES)[number];

export class ProcessingHistoryResponseDto {
  @ApiProperty()
  contentRevision!: number;

  @ApiProperty({
    enum: [...PROCESSING_HISTORY_STATUSES],
  })
  status!: ProcessingHistoryStatus;

  @ApiProperty()
  attempt!: number;

  @ApiProperty()
  isReplay!: boolean;

  @ApiProperty({
    type: String,
    format: 'date-time',
  })
  createdAt!: string;

  @ApiProperty({
    type: () => ProcessingAttemptResponseDto,
    isArray: true,
  })
  failedAttempts!: ProcessingAttemptResponseDto[];
}
