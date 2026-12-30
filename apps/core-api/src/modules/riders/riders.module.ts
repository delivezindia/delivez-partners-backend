import { Module } from '@nestjs/common';
import { AdminGuard } from '../admin/admin.guard';
import { AdminFleetController } from './admin-fleet.controller';
import { AdminFleetService } from './admin-fleet.service';
import { AdminRidersController } from './admin-riders.controller';
import { AdminRidersService } from './admin-riders.service';
import { RiderAttendanceController } from './rider-attendance.controller';
import { RiderAttendanceService } from './rider-attendance.service';
import { RiderRegistrationService } from './rider-registration.service';
import { RidersController } from './riders.controller';
import { RiderBankService } from './rider-bank.service';

/** Delivery partner (rider) app: sign-up and its review by ops, attendance (punch in / out) and company vehicles. Login is /v1/auth with app RIDER. */
@Module({
  controllers: [RidersController, AdminRidersController, RiderAttendanceController, AdminFleetController],
  providers: [RiderRegistrationService, AdminRidersService, RiderAttendanceService, AdminFleetService, RiderBankService, AdminGuard],
})
export class RidersModule {}
