export { dynamoStore } from './book.ts';
export { s3GuideFiles } from './guide-files.ts';
export { rdsPassword } from './login.ts';
export { dynamoMarks } from './marks.ts';
export { startMicrovm, type Microvm, type MicrovmOptions } from './microvm.ts';
export { s3PictureArchive, s3PictureHolds, s3Pictures } from './pictures.ts';
export {
  retryFailedMessages,
  sqsQueue,
  workMessages,
  type QueueUrls,
  type SqsEvent,
} from './queue.ts';
