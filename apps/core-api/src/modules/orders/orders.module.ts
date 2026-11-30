import { DispatchEngineService } from './dispatch-engine.service';
import { DevDispatchController, RiderWorkController } from './rider-work.controller';
import { RiderWorkService } from './rider-work.service';
import { Module } from '@nestjs/common';
import { AdminGuard } from '../admin/admin.guard';
import { FilesModule } from '../files/files.module';
import { PartnersModule } from '../partners/partners.module';
import { DispatchService } from './dispatch.service';
import { DriverAssignmentController } from './driver-assignment.controller';
import { DriverAssignmentService } from './driver-assignment.service';
import { OrderJobsScheduler } from './order-jobs.scheduler';
import { OrderStateService } from './order-state.service';
import { AdminOrdersController, DevOrdersController, PartnerOrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { OrderReportsController } from './order-reports.controller';
import { OrderReportsService } from './order-reports.service';
import { SimulatorService } from './simulator.service';
import { SubstitutionsService } from './substitutions.service';
import { ReturnsService } from './returns.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { CouponsModule } from '../coupons/coupons.module';
import { OpsAlertsController } from './ops-alerts.controller';
import { OpsAlertsService } from './ops-alerts.service';
import { OneIntegrationController } from './one-integration.controller';
import { OneJobsService } from './one-jobs.service';

@Module({
  imports: [PartnersModule, FilesModule, NotificationsModule, CouponsModule],
  controllers: [PartnerOrdersController, DevOrdersController, AdminOrdersController, OrderReportsController, OpsAlertsController, DriverAssignmentController, RiderWorkController, DevDispatchController, OneIntegrationController],
  providers: [OrderStateService, OrdersService, DispatchService, DriverAssignmentService, SimulatorService, SubstitutionsService, ReturnsService, OpsAlertsService, OrderJobsScheduler, OrderReportsService, DispatchEngineService, RiderWorkService, OneJobsService, AdminGuard],
  exports: [OrderStateService, OrdersService, OrderReportsService, SimulatorService, SubstitutionsService, ReturnsService],
})
export class OrdersModule {}
