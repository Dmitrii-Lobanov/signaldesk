import { ApiProperty } from '@nestjs/swagger';

export const PROCESSING_STATUSES = [
  'not_started',
  'pending',
  'processing',
  'retrying',
  'completed',
  'failed',
] as const;

export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

export class ProcessingStatusResponseDto {
  @ApiProperty({ format: 'uuid' })
  feedbackId!: string;

  @ApiProperty()
  contentRevision!: number;

  @ApiProperty({
    enum: [...PROCESSING_STATUSES],
  })
  status!: ProcessingStatus;

  @ApiProperty({ type: Number, nullable: true })
  attempt!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  wordCount!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  characterCount!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: 0,
    description:
      'Number of other current feedback records with identical normalized text in this workspace.',
  })
  duplicateCandidateCount!: number | null;

  @ApiProperty({ type: String, nullable: true })
  errorCode!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
  })
  retryAt!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
  })
  failureId!: string | null;

  @ApiProperty()
  canReplay!: boolean;
}
