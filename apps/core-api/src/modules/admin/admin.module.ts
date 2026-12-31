import { Module } from '@nestjs/common';
import { OnboardingModule } from '../onboarding/onboarding.module';
import { StoresModule } from '../stores/stores.module';
import { VaultModule } from '../vault/vault.module';
import { AdminController } from './admin.controller';
import { AdminGeoController } from './admin-geo.controller';
import { AdminGeoService } from './admin-geo.service';
import { AdminPlatformController } from './admin-platform.controller';
import { AdminPlatformService } from './admin-platform.service';
import { AdminGuard } from './admin.guard';
import { AdminService } from './admin.service';
import { StoreLifecycleService } from './store-lifecycle.service';
import { ShopBankService } from './shop-bank.service';
import { RefundsService } from './refunds.service';
import { ShopPayoutsService } from './shop-payouts.service';

@Module({
  imports: [OnboardingModule, StoresModule, VaultModule],
  controllers: [AdminController, AdminPlatformController, AdminGeoController],
  providers: [AdminGuard, AdminService, AdminPlatformService, AdminGeoService, StoreLifecycleService, ShopBankService, ShopPayoutsService, RefundsService],
})
export class AdminModule {}
