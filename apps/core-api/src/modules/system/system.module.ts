import { Module } from '@nestjs/common';
import { AdminGuard } from '../admin/admin.guard';
import { NotificationsModule } from '../notifications/notifications.module';
import { AdminErrorsController, ClientErrorsController } from './error-log.controller';
import { ErrorLogService } from './error-log.service';
import { SystemController } from './system.controller';

@Module({
  imports: [NotificationsModule],
  controllers: [SystemController, ClientErrorsController, AdminErrorsController],
  providers: [AdminGuard, ErrorLogService],
  exports: [ErrorLogService],
})
export class SystemModule {}
