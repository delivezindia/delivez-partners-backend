# API access matrix

Generated from the route decorators by `apps/core-api/src/common/access-matrix.spec.ts`; do not edit by hand.
After changing who can call a route, run `UPDATE_ACCESS_MATRIX=1 pnpm --filter @delivez/core-api test` and commit this file.

368 routes: 26 public, 148 admin console, 115 shop (checked per shop and role), the rest for one signed-in app (customer, rider, partner) or any signed-in user.

## Admin role groups

| Group | What it allows | FOUNDER | HEAD_OF_OPS | REGIONAL_HEAD | CITY_OPS | COMPLIANCE | FINANCE | LEGAL | SUPPORT | SALES_AGENT | AUDITOR | ACCOUNT_MANAGER | DISPATCHER | ZONE_HEAD | STATE_HEAD | DISTRICT_MANAGER | AREA_MANAGER | PINCODE_EXECUTIVE |
|---|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| READ | See stores, orders, riders, reports | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |  | ✓ |  |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| VERIFY_DOCUMENTS | Verify shop documents | ✓ | ✓ |  |  | ✓ |  |  |  |  |  |  |  | ✓ | ✓ |  |  |  |
| APPROVE_STORES | Approve shops to go live | ✓ | ✓ | ✓ | ✓ | ✓ |  |  |  |  |  |  |  | ✓ | ✓ | ✓ |  |  |
| SUSPEND_STORES | Suspend shops | ✓ | ✓ | ✓ |  | ✓ |  |  |  |  |  |  |  | ✓ | ✓ |  |  |  |
| REINSTATE_STORES | Reinstate suspended shops | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |  |  | ✓ |  |  |  |  |
| OPERATE_STORES | Pause / resume shops, send notices, cancel orders | ✓ | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| MANAGE_PARTNER_USERS | Switch shop staff logins on / off | ✓ | ✓ | ✓ | ✓ |  |  |  | ✓ |  |  |  |  | ✓ | ✓ | ✓ | ✓ |  |
| MANAGE_TEAM | Add / edit team members | ✓ | ✓ |  |  |  |  |  |  |  |  |  |  | ✓ | ✓ | ✓ | ✓ |  |
| MANAGE_GEO | Add / switch off places on the map | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |  |  | ✓ | ✓ | ✓ | ✓ |  |
| MANAGE_LEGAL | Publish legal documents | ✓ |  |  |  |  |  | ✓ |  |  |  |  |  |  |  |  |  |  |
| MANAGE_COUPONS | Create customer coupons | ✓ | ✓ |  |  |  | ✓ |  |  |  |  |  |  |  |  |  |  |  |
| VIEW_AUDIT | Read the audit log | ✓ | ✓ |  |  | ✓ |  | ✓ |  |  | ✓ |  |  |  |  |  |  |  |
| MANAGE_RIDERS | Approve, suspend riders; vehicles and attendance | ✓ | ✓ | ✓ | ✓ | ✓ |  |  |  |  |  |  |  | ✓ | ✓ | ✓ |  |  |
| VERIFY_BANK | Check shop bank accounts before payouts | ✓ | ✓ |  |  |  | ✓ |  |  |  |  |  |  |  |  |  |  |  |
| CANCEL_BANK_CHANGE | Stop a shop's change of payout account | ✓ | ✓ |  |  |  | ✓ |  | ✓ |  |  |  |  |  |  |  |  |  |
| VIEW_PAYOUTS | See a shop's payouts and statements | ✓ | ✓ | ✓ |  |  | ✓ |  | ✓ |  | ✓ |  |  |  |  |  |  |  |
| VIEW_REFUNDS | See customer refunds that failed or are stuck | ✓ | ✓ | ✓ |  |  | ✓ |  | ✓ |  | ✓ |  |  |  |  |  |  |  |
| RETRY_REFUNDS | Send a failed customer refund again | ✓ | ✓ |  |  |  | ✓ |  |  |  |  |  |  |  |  |  |  |  |
| DISPATCH_READ | See driver assignment | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |  | ✓ |  | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| DISPATCH | Assign / change / remove drivers | ✓ | ✓ | ✓ | ✓ |  |  |  |  |  |  |  | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| SUPPORT | Handle support tickets | ✓ | ✓ | ✓ | ✓ |  |  |  | ✓ |  |  |  |  | ✓ | ✓ | ✓ | ✓ | ✓ |

## Admin console routes each role can reach

| Role | Read (GET) | Change |
|---|--:|--:|
| FOUNDER | 53 | 82 |
| HEAD_OF_OPS | 53 | 79 |
| REGIONAL_HEAD | 44 | 64 |
| CITY_OPS | 41 | 51 |
| COMPLIANCE | 44 | 24 |
| FINANCE | 46 | 8 |
| LEGAL | 41 | 2 |
| SUPPORT | 45 | 12 |
| SALES_AGENT | 0 | 0 |
| AUDITOR | 46 | 0 |
| ACCOUNT_MANAGER | 6 | 8 |
| DISPATCHER | 8 | 3 |
| ZONE_HEAD | 44 | 72 |
| STATE_HEAD | 44 | 71 |
| DISTRICT_MANAGER | 44 | 68 |
| AREA_MANAGER | 43 | 47 |
| PINCODE_EXECUTIVE | 40 | 29 |

## Every route

| Method | Path | Who | Handler |
|---|---|---|---|
| GET | `/v1/admin/account-managers` | ADMIN: **READ** (default) | AmAssignController.managers |
| POST | `/v1/admin/am/dev/health-check` | ADMIN: **OPERATE_STORES** | AmAssignController.healthCheck |
| GET | `/v1/admin/am/home` | ADMIN: ACCOUNT_MANAGER | AmController.home |
| GET | `/v1/admin/am/issues` | ADMIN: ACCOUNT_MANAGER | AmController.issues |
| POST | `/v1/admin/am/issues/:id/escalate` | ADMIN: ACCOUNT_MANAGER | AmController.escalate |
| POST | `/v1/admin/am/issues/:id/resolve` | ADMIN: ACCOUNT_MANAGER | AmController.resolve |
| GET | `/v1/admin/am/stores` | ADMIN: ACCOUNT_MANAGER | AmController.stores |
| GET | `/v1/admin/am/stores/:storeId` | ADMIN: ACCOUNT_MANAGER | AmController.store |
| POST | `/v1/admin/am/stores/:storeId/apply` | ADMIN: ACCOUNT_MANAGER | AmController.apply |
| POST | `/v1/admin/am/stores/:storeId/log` | ADMIN: ACCOUNT_MANAGER | AmController.log |
| PUT | `/v1/admin/am/stores/:storeId/prep` | ADMIN: ACCOUNT_MANAGER | AmController.prep |
| POST | `/v1/admin/am/stores/:storeId/test-order` | ADMIN: ACCOUNT_MANAGER | AmController.testOrder |
| GET | `/v1/admin/am/tasks` | ADMIN: ACCOUNT_MANAGER | AmController.tasks |
| POST | `/v1/admin/am/tasks` | ADMIN: ACCOUNT_MANAGER | AmController.addTask |
| POST | `/v1/admin/am/tasks/:id/done` | ADMIN: ACCOUNT_MANAGER | AmController.done |
| GET | `/v1/admin/attendance` | ADMIN: **READ** (default) | AdminFleetController.attendance |
| GET | `/v1/admin/attendance/:shiftId` | ADMIN: **READ** (default) | AdminFleetController.shift |
| POST | `/v1/admin/attendance/:shiftId/end` | ADMIN: **APPROVE_STORES** | AdminFleetController.end |
| GET | `/v1/admin/audit` | ADMIN: **VIEW_AUDIT** | AdminPlatformController.audit |
| GET | `/v1/admin/cities` | ADMIN: **READ** (default) | AdminPlatformController.cities |
| POST | `/v1/admin/cities` | ADMIN: **MANAGE_GEO** | AdminPlatformController.addCity |
| PATCH | `/v1/admin/cities/:id` | ADMIN: **MANAGE_GEO** | AdminPlatformController.updateCity |
| GET | `/v1/admin/cities/:id/pincodes` | ADMIN: **READ** (default) | AdminPlatformController.pincodes |
| POST | `/v1/admin/cities/:id/pincodes` | ADMIN: **MANAGE_GEO** | AdminPlatformController.upsertPincodes |
| POST | `/v1/admin/cities/:id/zones` | ADMIN: **MANAGE_GEO** | AdminPlatformController.addZone |
| GET | `/v1/admin/coupons` | ADMIN: **READ** | AdminCouponsController.list |
| POST | `/v1/admin/coupons` | ADMIN: **MANAGE_COUPONS** | AdminCouponsController.create |
| PATCH | `/v1/admin/coupons/:id` | ADMIN: **MANAGE_COUPONS** | AdminCouponsController.update |
| GET | `/v1/admin/coupons/:id/redemptions` | ADMIN: **READ** | AdminCouponsController.redemptions |
| GET | `/v1/admin/dashboard` | ADMIN: **READ** (default) | AdminController.dashboard |
| GET | `/v1/admin/dev/messages` | ADMIN: **READ** | DevMessagesController.list |
| GET | `/v1/admin/dispatch/cities` | ADMIN: **DISPATCH_READ** | DriverAssignmentController.cities |
| GET | `/v1/admin/dispatch/drivers` | ADMIN: **DISPATCH_READ** | DriverAssignmentController.drivers |
| GET | `/v1/admin/dispatch/summary` | ADMIN: **DISPATCH_READ** | DriverAssignmentController.summary |
| GET | `/v1/admin/dispatch/tasks` | ADMIN: **DISPATCH_READ** | DriverAssignmentController.tasks |
| GET | `/v1/admin/dispatch/tasks/:taskId` | ADMIN: **DISPATCH_READ** | DriverAssignmentController.task |
| POST | `/v1/admin/dispatch/tasks/:taskId/assign` | ADMIN: **DISPATCH** | DriverAssignmentController.assign |
| POST | `/v1/admin/dispatch/tasks/:taskId/reassign` | ADMIN: **DISPATCH** | DriverAssignmentController.reassign |
| POST | `/v1/admin/dispatch/tasks/:taskId/unassign` | ADMIN: **DISPATCH** | DriverAssignmentController.unassign |
| GET | `/v1/admin/dispatch/test-mode` | ADMIN: **DISPATCH_READ** | DriverAssignmentController.testMode |
| POST | `/v1/admin/dispatch/test-mode` | ADMIN: **MANAGE_TEAM** | DriverAssignmentController.setTestMode |
| GET | `/v1/admin/documents` | ADMIN: **READ** (default) | AdminController.documents |
| POST | `/v1/admin/documents/:id/reject` | ADMIN: **VERIFY_DOCUMENTS** | AdminController.reject |
| POST | `/v1/admin/documents/:id/verify` | ADMIN: **VERIFY_DOCUMENTS** | AdminController.verify |
| GET | `/v1/admin/documents/by-store` | ADMIN: **READ** (default) | AdminController.documentsByStore |
| GET | `/v1/admin/fleet/vehicles` | ADMIN: **READ** (default) | AdminFleetController.list |
| POST | `/v1/admin/fleet/vehicles` | ADMIN: **APPROVE_STORES** | AdminFleetController.create |
| PATCH | `/v1/admin/fleet/vehicles/:id` | ADMIN: **APPROVE_STORES** | AdminFleetController.update |
| POST | `/v1/admin/fleet/vehicles/:id/assign` | ADMIN: **APPROVE_STORES** | AdminFleetController.assign |
| POST | `/v1/admin/fleet/vehicles/:id/unassign` | ADMIN: **APPROVE_STORES** | AdminFleetController.unassign |
| POST | `/v1/admin/geo/districts` | ADMIN: **MANAGE_GEO** | AdminGeoController.addDistrict |
| PATCH | `/v1/admin/geo/districts/:id` | ADMIN: **MANAGE_GEO** | AdminGeoController.updateDistrict |
| GET | `/v1/admin/geo/permissions` | ADMIN: **DISPATCH_READ** | AdminGeoController.permissions |
| POST | `/v1/admin/geo/states` | ADMIN: **MANAGE_GEO** | AdminGeoController.addState |
| PATCH | `/v1/admin/geo/states/:id` | ADMIN: **MANAGE_GEO** | AdminGeoController.updateState |
| GET | `/v1/admin/geo/tree` | ADMIN: **READ** (default) | AdminGeoController.tree |
| POST | `/v1/admin/geo/zones` | ADMIN: **MANAGE_GEO** | AdminGeoController.addZone |
| PATCH | `/v1/admin/geo/zones/:id` | ADMIN: **MANAGE_GEO** | AdminGeoController.updateZone |
| GET | `/v1/admin/lab-bookings` | ADMIN: **READ** (default) | AdminLabBookingsController.list |
| GET | `/v1/admin/lab-bookings/:id` | ADMIN: **READ** (default) | AdminLabBookingsController.detail |
| POST | `/v1/admin/lab-bookings/:id/cancel` | ADMIN: **SUPPORT** | AdminLabBookingsController.cancel |
| GET | `/v1/admin/lab-bookings/:id/report-access` | ADMIN: AUDITOR, COMPLIANCE, FOUNDER, HEAD_OF_OPS | AdminLabBookingsController.accessLog |
| GET | `/v1/admin/lab-bookings/:id/reports/:reportId/file` | ADMIN: COMPLIANCE, FOUNDER, HEAD_OF_OPS, SUPPORT | AdminLabBookingsController.reportFile |
| GET | `/v1/admin/legal` | ADMIN: **READ** (default) | AdminPlatformController.legal |
| POST | `/v1/admin/legal` | ADMIN: **MANAGE_LEGAL** | AdminPlatformController.publishLegal |
| PATCH | `/v1/admin/legal/:id` | ADMIN: **MANAGE_LEGAL** | AdminPlatformController.setLegalActive |
| GET | `/v1/admin/me` | ADMIN: ACCOUNT_MANAGER, AREA_MANAGER, AUDITOR, CITY_OPS, COMPLIANCE, DISPATCHER, DISTRICT_MANAGER, FINANCE, FOUNDER, HEAD_OF_OPS, LEGAL, PINCODE_EXECUTIVE, REGIONAL_HEAD, STATE_HEAD, SUPPORT, ZONE_HEAD | AdminController.me |
| GET | `/v1/admin/onboarding/pipeline` | ADMIN: **READ** (default) | AdminController.pipeline |
| POST | `/v1/admin/ops/alerts/:id/ack` | ADMIN: **SUPPORT** | OpsAlertsController.ack |
| POST | `/v1/admin/ops/alerts/:id/resolve` | ADMIN: **SUPPORT** | OpsAlertsController.resolve |
| POST | `/v1/admin/ops/alerts/ack-all` | ADMIN: **SUPPORT** | OpsAlertsController.ackAll |
| GET | `/v1/admin/ops/alerts/log` | ADMIN: **READ** (default) | OpsAlertsController.log |
| GET | `/v1/admin/ops/board` | ADMIN: **READ** (default) | OpsAlertsController.board |
| POST | `/v1/admin/ops/orders/:id/apology` | ADMIN: **SUPPORT** | OpsAlertsController.apology |
| POST | `/v1/admin/ops/orders/:id/escalate` | ADMIN: **SUPPORT** | OpsAlertsController.escalate |
| POST | `/v1/admin/ops/orders/:id/prep` | ADMIN: **OPERATE_STORES** | OpsAlertsController.prep |
| GET | `/v1/admin/ops/riders` | ADMIN: **READ** (default) | OpsAlertsController.riders |
| POST | `/v1/admin/ops/riders/:id/pause` | ADMIN: **OPERATE_STORES** | OpsAlertsController.pause |
| POST | `/v1/admin/ops/riders/:id/reassign` | ADMIN: **OPERATE_STORES** | OpsAlertsController.reassign |
| POST | `/v1/admin/ops/riders/:id/resume` | ADMIN: **OPERATE_STORES** | OpsAlertsController.resume |
| POST | `/v1/admin/ops/tasks/:id/release` | ADMIN: **OPERATE_STORES** | OpsAlertsController.release |
| GET | `/v1/admin/orders` | ADMIN: **READ** (default) | AdminOrdersController.list |
| GET | `/v1/admin/orders/:id` | ADMIN: **READ** (default) | AdminOrdersController.detail |
| POST | `/v1/admin/orders/:id/cancel` | ADMIN: **SUPPORT** | AdminOrdersController.cancel |
| POST | `/v1/admin/orders/:id/return-window/close` | ADMIN: **OPERATE_STORES** | AdminOrdersController.closeWindow |
| POST | `/v1/admin/orders/:id/returns` | ADMIN: **OPERATE_STORES** | AdminOrdersController.doorReturn |
| POST | `/v1/admin/refunds/:refundId/paid-manually` | ADMIN: **MANAGE_COUPONS** | AdminController.refundPaidManually |
| POST | `/v1/admin/refunds/:refundId/retry` | ADMIN: **MANAGE_COUPONS** | AdminController.retryRefund |
| GET | `/v1/admin/refunds/attention` | ADMIN: **VIEW_PAYOUTS** | AdminController.refundsAttention |
| GET | `/v1/admin/reports/cities` | ADMIN: **READ** | AdminReportsController.cities |
| GET | `/v1/admin/reports/cities.csv` | ADMIN: **READ** | AdminReportsController.citiesCsv |
| GET | `/v1/admin/reports/store-health` | ADMIN: **READ** | AdminReportsController.health |
| POST | `/v1/admin/riders/:riderId/module` | ADMIN: **APPROVE_STORES** | AdminRidersController.switchModule |
| GET | `/v1/admin/riders/:riderId/payout-account` | ADMIN: **APPROVE_STORES** | AdminRidersController.payoutAccount |
| POST | `/v1/admin/riders/:riderId/payout-account/reject` | ADMIN: **APPROVE_STORES** | AdminRidersController.rejectPayoutAccount |
| POST | `/v1/admin/riders/:riderId/payout-account/verify` | ADMIN: **APPROVE_STORES** | AdminRidersController.verifyPayoutAccount |
| POST | `/v1/admin/riders/:riderId/reinstate` | ADMIN: **APPROVE_STORES** | AdminRidersController.reinstate |
| POST | `/v1/admin/riders/:riderId/suspend` | ADMIN: **APPROVE_STORES** | AdminRidersController.suspend |
| GET | `/v1/admin/riders/applications` | ADMIN: **READ** (default) | AdminRidersController.list |
| GET | `/v1/admin/riders/applications/:id` | ADMIN: **READ** (default) | AdminRidersController.get |
| POST | `/v1/admin/riders/applications/:id/approve` | ADMIN: **APPROVE_STORES** | AdminRidersController.approve |
| POST | `/v1/admin/riders/applications/:id/documents/:docId/reject` | ADMIN: **APPROVE_STORES** | AdminRidersController.rejectDoc |
| POST | `/v1/admin/riders/applications/:id/documents/:docId/verify` | ADMIN: **APPROVE_STORES** | AdminRidersController.verifyDoc |
| POST | `/v1/admin/riders/applications/:id/reject` | ADMIN: **APPROVE_STORES** | AdminRidersController.reject |
| POST | `/v1/admin/riders/applications/:id/request-changes` | ADMIN: **APPROVE_STORES** | AdminRidersController.requestChanges |
| POST | `/v1/admin/riders/applications/:id/start-review` | ADMIN: **APPROVE_STORES** | AdminRidersController.startReview |
| GET | `/v1/admin/riders/payout-accounts` | ADMIN: **READ** (default) | AdminRidersController.payoutAccounts |
| GET | `/v1/admin/shop-bank-accounts` | ADMIN: **READ** (default) | AdminController.shopBankAccounts |
| GET | `/v1/admin/shop-bank-changes` | ADMIN: **CANCEL_BANK_CHANGE** | AdminController.shopBankChanges |
| GET | `/v1/admin/stores/:storeId` | ADMIN: **READ** (default) | AdminController.store |
| PUT | `/v1/admin/stores/:storeId/account-manager` | ADMIN: **OPERATE_STORES** | AmAssignController.assign |
| POST | `/v1/admin/stores/:storeId/approve-limited` | ADMIN: **APPROVE_STORES** | AdminController.approveLimited |
| POST | `/v1/admin/stores/:storeId/approve-live` | ADMIN: **APPROVE_STORES** | AdminController.approveLive |
| GET | `/v1/admin/stores/:storeId/bank-account` | ADMIN: **MANAGE_COUPONS** | AdminController.storeBankAccount |
| POST | `/v1/admin/stores/:storeId/bank-account/cancel-change` | ADMIN: **CANCEL_BANK_CHANGE** | AdminController.cancelStoreBankChange |
| POST | `/v1/admin/stores/:storeId/bank-account/reject` | ADMIN: **MANAGE_COUPONS** | AdminController.rejectStoreBank |
| POST | `/v1/admin/stores/:storeId/bank-account/verify` | ADMIN: **MANAGE_COUPONS** | AdminController.verifyStoreBank |
| POST | `/v1/admin/stores/:storeId/members/:memberId/access` | ADMIN: **MANAGE_PARTNER_USERS** | AdminController.memberAccess |
| POST | `/v1/admin/stores/:storeId/notices` | ADMIN: **OPERATE_STORES** | AdminController.notice |
| POST | `/v1/admin/stores/:storeId/pause` | ADMIN: **OPERATE_STORES** | AdminController.pause |
| GET | `/v1/admin/stores/:storeId/payouts` | ADMIN: **VIEW_PAYOUTS** | AdminController.storePayouts |
| GET | `/v1/admin/stores/:storeId/payouts/:payoutId/statement.csv` | ADMIN: **VIEW_PAYOUTS** | AdminController.storePayoutStatement |
| POST | `/v1/admin/stores/:storeId/reinstate` | ADMIN: **REINSTATE_STORES** | AdminController.reinstate |
| POST | `/v1/admin/stores/:storeId/reject` | ADMIN: **APPROVE_STORES** | AdminController.rejectStore |
| POST | `/v1/admin/stores/:storeId/request-changes` | ADMIN: **APPROVE_STORES** | AdminController.requestChanges |
| POST | `/v1/admin/stores/:storeId/resume` | ADMIN: **OPERATE_STORES** | AdminController.resume |
| POST | `/v1/admin/stores/:storeId/start-review` | ADMIN: **APPROVE_STORES** | AdminController.startReview |
| POST | `/v1/admin/stores/:storeId/suspend` | ADMIN: **SUSPEND_STORES** | AdminController.suspend |
| GET | `/v1/admin/support/tickets` | ADMIN: **READ** | AdminSupportController.list |
| GET | `/v1/admin/support/tickets/:id` | ADMIN: **READ** | AdminSupportController.get |
| POST | `/v1/admin/support/tickets/:id/assign` | ADMIN: **SUPPORT** | AdminSupportController.assign |
| POST | `/v1/admin/support/tickets/:id/messages` | ADMIN: **SUPPORT** | AdminSupportController.reply |
| POST | `/v1/admin/support/tickets/:id/status` | ADMIN: **SUPPORT** | AdminSupportController.status |
| GET | `/v1/admin/system/errors` | ADMIN: **MANAGE_TEAM** | AdminErrorsController.list |
| POST | `/v1/admin/system/errors/:id/reopen` | ADMIN: **MANAGE_TEAM** | AdminErrorsController.reopen |
| POST | `/v1/admin/system/errors/:id/resolve` | ADMIN: **MANAGE_TEAM** | AdminErrorsController.resolve |
| POST | `/v1/admin/system/push-check` | ADMIN: **MANAGE_TEAM** | SystemController.pushCheck |
| GET | `/v1/admin/system/status` | ADMIN: **MANAGE_TEAM** | SystemController.status |
| POST | `/v1/admin/tasks/:id/assign` | ADMIN: **OPERATE_STORES** | AdminOrdersController.assign |
| POST | `/v1/admin/tasks/:id/status` | ADMIN: **OPERATE_STORES** | AdminOrdersController.step |
| GET | `/v1/admin/team` | ADMIN: **MANAGE_TEAM** | AdminPlatformController.team |
| POST | `/v1/admin/team` | ADMIN: **MANAGE_TEAM** | AdminPlatformController.addAdmin |
| PATCH | `/v1/admin/team/:id` | ADMIN: **MANAGE_TEAM** | AdminPlatformController.updateAdmin |
| GET | `/v1/admin/vault-sync` | ADMIN: AUDITOR, FINANCE, FOUNDER, HEAD_OF_OPS | VaultController.summary |
| POST | `/v1/admin/vault-sync/retry-failed` | ADMIN: FINANCE, FOUNDER | VaultController.retryFailed |
| PATCH | `/v1/admin/zones/:id` | ADMIN: **MANAGE_GEO** | AdminPlatformController.updateZone |
| POST | `/v1/auth/logout` | Any signed-in app | AuthController.logout |
| POST | `/v1/auth/logout-all` | Any signed-in app | AuthController.logoutAll |
| POST | `/v1/auth/otp/request` | Public | AuthController.requestOtp |
| POST | `/v1/auth/otp/verify` | Public | AuthController.verifyOtp |
| POST | `/v1/auth/refresh` | Public | AuthController.refresh |
| POST | `/v1/client-errors` | Public | ClientErrorsController.report |
| POST | `/v1/dev/dispatch/riders` | ADMIN: **OPERATE_STORES** | DevDispatchController.riders |
| POST | `/v1/dev/dispatch/tick` | ADMIN: **OPERATE_STORES** | DevDispatchController.tick |
| POST | `/v1/dev/stores/:storeId/digests/run` | PARTNERS: MANAGER, OWNER | DevDigestsController.run |
| POST | `/v1/dev/stores/:storeId/lab-bookings/simulate` | PARTNERS: MANAGER, OWNER | DevLabBookingsController.simulate |
| POST | `/v1/dev/stores/:storeId/orders/:orderId/substitutions/:subId/respond` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | DevOrdersController.respond |
| POST | `/v1/dev/stores/:storeId/orders/simulate` | PARTNERS: MANAGER, OWNER | DevOrdersController.simulate |
| GET | `/v1/files/public/stores/:storeId/products/:file` | Public | FilesController.publicImage |
| GET | `/v1/files/raw` | Public | FilesController.raw |
| PUT | `/v1/files/upload` | Public | FilesController.upload |
| GET | `/v1/geo/cities` | Public | GeoController.cities |
| GET | `/v1/geo/pincodes/:code` | Public | GeoController.pincode |
| GET | `/v1/geo/reverse` | Public | GeoController.reverse |
| GET | `/v1/geo/search` | Public | GeoController.search |
| GET | `/v1/health` | Public | HealthController.check |
| GET | `/v1/i18n/:code` | Public | I18nController.bundle |
| GET | `/v1/i18n/languages` | Public | I18nController.languages |
| POST | `/v1/integrations/one/jobs` | Public, checked by OneBridgeGuard | OneIntegrationController.create |
| GET | `/v1/integrations/one/jobs/:service/:bookingId` | Public, checked by OneBridgeGuard | OneIntegrationController.status |
| POST | `/v1/integrations/one/jobs/:service/:bookingId/cancel` | Public, checked by OneBridgeGuard | OneIntegrationController.cancel |
| POST | `/v1/local/cart/quote` | LOCAL | LocalOrdersController.quote |
| GET | `/v1/local/lab-bookings` | LOCAL | LocalLabsController.list |
| POST | `/v1/local/lab-bookings` | LOCAL | LocalLabsController.book |
| GET | `/v1/local/lab-bookings/:id` | LOCAL | LocalLabsController.detail |
| POST | `/v1/local/lab-bookings/:id/cancel` | LOCAL | LocalLabsController.cancel |
| GET | `/v1/local/lab-bookings/:id/reports/:reportId` | LOCAL | LocalLabsController.report |
| POST | `/v1/local/lab-bookings/:id/reschedule` | LOCAL | LocalLabsController.reschedule |
| POST | `/v1/local/lab-bookings/payments/:paymentId/abandon` | LOCAL | LocalLabsController.abandonLabPayment |
| POST | `/v1/local/lab-bookings/payments/:paymentId/verify` | LOCAL | LocalLabsController.verifyLabPayment |
| POST | `/v1/local/labs/:storeId/rx-upload` | LOCAL | LocalLabsController.rxUpload |
| GET | `/v1/local/me` | LOCAL | LocalAccountController.me |
| PATCH | `/v1/local/me` | LOCAL | LocalAccountController.update |
| GET | `/v1/local/me/addresses` | LOCAL | LocalAccountController.addresses |
| POST | `/v1/local/me/addresses` | LOCAL | LocalAccountController.add |
| DELETE | `/v1/local/me/addresses/:id` | LOCAL | LocalAccountController.remove |
| PUT | `/v1/local/me/addresses/:id` | LOCAL | LocalAccountController.update2 |
| GET | `/v1/local/me/consent` | LOCAL | LocalAccountController.consent |
| PUT | `/v1/local/me/consent` | LOCAL | LocalAccountController.saveConsent |
| GET | `/v1/local/offers` | Public | LocalOffersController.list |
| GET | `/v1/local/orders` | LOCAL | LocalOrdersController.list |
| POST | `/v1/local/orders` | LOCAL | LocalOrdersController.place |
| GET | `/v1/local/orders/:id` | LOCAL | LocalOrdersController.detail |
| POST | `/v1/local/orders/:id/cancel` | LOCAL | LocalOrdersController.cancel |
| POST | `/v1/local/orders/:id/payment` | LOCAL | LocalOrdersController.payment |
| POST | `/v1/local/orders/:id/payment/verify` | LOCAL | LocalOrdersController.verify |
| POST | `/v1/local/orders/:id/returns` | LOCAL | LocalOrdersController.returnItems |
| POST | `/v1/local/orders/:id/returns/keep` | LOCAL | LocalOrdersController.keepAll |
| POST | `/v1/local/orders/:id/review` | LOCAL | LocalOrdersController.review |
| POST | `/v1/local/orders/:id/substitutions/:subId` | LOCAL | LocalOrdersController.substitution |
| GET | `/v1/local/overview` | Public | LocalOverviewController.get |
| POST | `/v1/local/pharmacies/:storeId/rx-upload` | LOCAL | LocalOrdersController.rxUpload |
| GET | `/v1/local/serviceable/:pincode` | Public | LocalOverviewController.serviceable |
| GET | `/v1/local/stores` | Public | LocalStoresController.nearby |
| GET | `/v1/local/stores/:idOrSlug` | Public | LocalStoresController.menu |
| GET | `/v1/local/stores/:idOrSlug/lab-slots` | Public | LocalStoresController.labSlots |
| GET | `/v1/local/support` | LOCAL | LocalSupportController.list |
| POST | `/v1/local/support` | LOCAL | LocalSupportController.create |
| GET | `/v1/local/support/:id` | LOCAL | LocalSupportController.get |
| POST | `/v1/local/support/:id/reply` | LOCAL | LocalSupportController.reply |
| POST | `/v1/local/support/:id/resolve` | LOCAL | LocalSupportController.resolve |
| PUT | `/v1/me/language` | Any signed-in app | I18nController.setLanguage |
| GET | `/v1/me/notifications` | Any signed-in app | NotificationsController.list |
| POST | `/v1/me/notifications/:id/read` | Any signed-in app | NotificationsController.read |
| POST | `/v1/me/notifications/read-all` | Any signed-in app | NotificationsController.readAll |
| POST | `/v1/me/notifications/test` | Any signed-in app | NotificationsController.test |
| GET | `/v1/me/notifications/unread-count` | Any signed-in app | NotificationsController.unread |
| DELETE | `/v1/me/push-tokens` | Any signed-in app | NotificationsController.remove |
| POST | `/v1/me/push-tokens` | Any signed-in app | NotificationsController.register |
| GET | `/v1/partners/me` | PARTNERS: any member of the shop | PartnersController.me |
| POST | `/v1/partners/onboarding` | PARTNERS: any member of the shop | OnboardingController.start |
| GET | `/v1/partners/stores/:storeId` | PARTNERS: any member of the shop | PartnersController.store |
| GET | `/v1/partners/stores/:storeId/bank-account` | PARTNERS: ACCOUNTANT, OWNER | StoresController.bank |
| PUT | `/v1/partners/stores/:storeId/bank-account` | PARTNERS: OWNER | OnboardingController.saveBank |
| DELETE | `/v1/partners/stores/:storeId/bank-account/change` | PARTNERS: OWNER | OnboardingController.cancelBankChange |
| POST | `/v1/partners/stores/:storeId/bank-account/change` | PARTNERS: OWNER | OnboardingController.requestBankChange |
| POST | `/v1/partners/stores/:storeId/bank-account/change/otp` | PARTNERS: OWNER | OnboardingController.bankChangeOtp |
| GET | `/v1/partners/stores/:storeId/categories` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | CatalogController.categories |
| POST | `/v1/partners/stores/:storeId/categories` | PARTNERS: MANAGER, OWNER | CatalogController.createCategory |
| DELETE | `/v1/partners/stores/:storeId/categories/:id` | PARTNERS: MANAGER, OWNER | CatalogController.deleteCategory |
| PATCH | `/v1/partners/stores/:storeId/categories/:id` | PARTNERS: MANAGER, OWNER | CatalogController.updateCategory |
| PUT | `/v1/partners/stores/:storeId/categories/order` | PARTNERS: MANAGER, OWNER | CatalogController.reorderCategories |
| GET | `/v1/partners/stores/:storeId/documents` | PARTNERS: ACCOUNTANT, MANAGER, OWNER | OnboardingController.listDocuments |
| POST | `/v1/partners/stores/:storeId/documents` | PARTNERS: MANAGER, OWNER | OnboardingController.registerDocument |
| POST | `/v1/partners/stores/:storeId/holidays` | PARTNERS: MANAGER, OWNER | StoresController.addHoliday |
| DELETE | `/v1/partners/stores/:storeId/holidays/:holidayId` | PARTNERS: MANAGER, OWNER | StoresController.removeHoliday |
| GET | `/v1/partners/stores/:storeId/ifsc/:code` | PARTNERS: ACCOUNTANT, MANAGER, OWNER | OnboardingController.ifscLookup |
| GET | `/v1/partners/stores/:storeId/insights` | PARTNERS: ACCOUNTANT, MANAGER, OWNER | InsightsController.insights |
| GET | `/v1/partners/stores/:storeId/inventory` | PARTNERS: MANAGER, OWNER, PHARMACIST | CatalogController.inventoryList |
| GET | `/v1/partners/stores/:storeId/inventory/expiry.csv` | PARTNERS: MANAGER, OWNER, PHARMACIST | CatalogController.expiryCsv |
| GET | `/v1/partners/stores/:storeId/lab-bookings` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.list |
| POST | `/v1/partners/stores/:storeId/lab-bookings` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.create |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/collect` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.collect |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/collector` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.collector |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/confirm` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.confirm |
| GET | `/v1/partners/stores/:storeId/lab-bookings/:id/prescription` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.prescription |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/processing` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.processing |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/reject` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.reject |
| GET | `/v1/partners/stores/:storeId/lab-bookings/:id/report-access` | PARTNERS: MANAGER, OWNER | PartnerLabBookingsController.accessLog |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/report-uploads` | PARTNERS: MANAGER, OWNER | PartnerLabBookingsController.reportUpload |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/reports` | PARTNERS: MANAGER, OWNER | PartnerLabBookingsController.release |
| GET | `/v1/partners/stores/:storeId/lab-bookings/:id/reports/:reportId/file` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.reportFile |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/reschedule` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.reschedule |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/rx-approve` | PARTNERS: MANAGER, OWNER | PartnerLabBookingsController.approveRx |
| POST | `/v1/partners/stores/:storeId/lab-bookings/:id/rx-reject` | PARTNERS: MANAGER, OWNER | PartnerLabBookingsController.rejectRx |
| GET | `/v1/partners/stores/:storeId/lab-bookings/:idOrNumber` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.detail |
| GET | `/v1/partners/stores/:storeId/lab-pathologists` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.pathologists |
| POST | `/v1/partners/stores/:storeId/lab-rx-uploads` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.rxUpload |
| GET | `/v1/partners/stores/:storeId/lab-slots` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerLabBookingsController.slots |
| GET | `/v1/partners/stores/:storeId/legal` | PARTNERS: any member of the shop | StoresController.legal |
| POST | `/v1/partners/stores/:storeId/legal/accept` | PARTNERS: OWNER | StoresController.acceptLegal |
| GET | `/v1/partners/stores/:storeId/onboarding` | PARTNERS: MANAGER, OWNER | OnboardingController.view |
| DELETE | `/v1/partners/stores/:storeId/onboarding/products/:productId` | PARTNERS: MANAGER, OWNER | OnboardingController.removeProduct |
| PATCH | `/v1/partners/stores/:storeId/onboarding/steps/:step` | PARTNERS: MANAGER, OWNER | OnboardingController.saveStep |
| POST | `/v1/partners/stores/:storeId/onboarding/steps/:step/skip` | PARTNERS: MANAGER, OWNER | OnboardingController.skipStep |
| POST | `/v1/partners/stores/:storeId/onboarding/submit` | PARTNERS: OWNER | OnboardingController.submit |
| PUT | `/v1/partners/stores/:storeId/open-state` | PARTNERS: KITCHEN_LEAD, MANAGER, OWNER | PartnersController.setOpenState |
| GET | `/v1/partners/stores/:storeId/orders` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.list |
| POST | `/v1/partners/stores/:storeId/orders` | PARTNERS: COUNTER_STAFF, MANAGER, OWNER | PartnerOrdersController.create |
| GET | `/v1/partners/stores/:storeId/orders/:idOrNumber` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.detail |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/accept` | PARTNERS: KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.accept |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/delay` | PARTNERS: KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.delay |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/handover` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.handover |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/items/:itemId/substitute` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.substitute |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/items/:itemId/unavailable` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.unavailable |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/pickup-complete` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.pickup |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/preparing` | PARTNERS: KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.preparing |
| GET | `/v1/partners/stores/:storeId/orders/:orderId/prescription` | PARTNERS: MANAGER, OWNER, PHARMACIST | PharmacyController.files |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/ready` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.ready |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/ready-soon` | PARTNERS: KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.readySoon |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/reject` | PARTNERS: KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.reject |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/returns/:returnId/receive` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerOrdersController.receive |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/rx-approve` | PARTNERS: MANAGER, OWNER, PHARMACIST | PharmacyController.approve |
| POST | `/v1/partners/stores/:storeId/orders/:orderId/rx-reject` | PARTNERS: MANAGER, OWNER, PHARMACIST | PharmacyController.reject |
| GET | `/v1/partners/stores/:storeId/payouts` | PARTNERS: ACCOUNTANT, OWNER | StoresController.payouts |
| GET | `/v1/partners/stores/:storeId/payouts/:payoutId/statement.csv` | PARTNERS: ACCOUNTANT, OWNER | StoresController.payoutStatement |
| GET | `/v1/partners/stores/:storeId/payouts/next` | PARTNERS: ACCOUNTANT, OWNER | StoresController.nextPayout |
| GET | `/v1/partners/stores/:storeId/pharmacists` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PharmacyController.list |
| POST | `/v1/partners/stores/:storeId/pharmacists` | PARTNERS: MANAGER, OWNER | PharmacyController.add |
| DELETE | `/v1/partners/stores/:storeId/pharmacists/:id` | PARTNERS: OWNER | PharmacyController.remove |
| POST | `/v1/partners/stores/:storeId/pharmacists/:id/duty` | PARTNERS: MANAGER, OWNER, PHARMACIST | PharmacyController.duty |
| PUT | `/v1/partners/stores/:storeId/pharmacists/:id/login` | PARTNERS: MANAGER, OWNER | PharmacyController.login |
| PUT | `/v1/partners/stores/:storeId/pharmacists/:id/shifts` | PARTNERS: MANAGER, OWNER | PharmacyController.shifts |
| GET | `/v1/partners/stores/:storeId/pin-switch` | PARTNERS: any member of the shop | StoresController.switchable |
| POST | `/v1/partners/stores/:storeId/pin-switch` | PARTNERS: any member of the shop | StoresController.pinSwitch |
| GET | `/v1/partners/stores/:storeId/products` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | CatalogController.products |
| POST | `/v1/partners/stores/:storeId/products` | PARTNERS: MANAGER, OWNER | CatalogController.create |
| DELETE | `/v1/partners/stores/:storeId/products/:id` | PARTNERS: MANAGER, OWNER | CatalogController.remove |
| GET | `/v1/partners/stores/:storeId/products/:id` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | CatalogController.product |
| PATCH | `/v1/partners/stores/:storeId/products/:id` | PARTNERS: MANAGER, OWNER | CatalogController.update |
| PUT | `/v1/partners/stores/:storeId/products/:id/availability` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | CatalogController.availability |
| PUT | `/v1/partners/stores/:storeId/products/:id/pause` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | CatalogController.pause |
| POST | `/v1/partners/stores/:storeId/products/:id/stock` | PARTNERS: MANAGER, OWNER, PHARMACIST | CatalogController.stock |
| GET | `/v1/partners/stores/:storeId/products/:id/stock/movements` | PARTNERS: MANAGER, OWNER, PHARMACIST | CatalogController.movements |
| POST | `/v1/partners/stores/:storeId/products/bulk` | PARTNERS: MANAGER, OWNER | CatalogController.bulk |
| POST | `/v1/partners/stores/:storeId/products/import` | PARTNERS: MANAGER, OWNER | CatalogController.importRun |
| POST | `/v1/partners/stores/:storeId/products/import/preview` | PARTNERS: MANAGER, OWNER | CatalogController.importPreview |
| GET | `/v1/partners/stores/:storeId/products/import/template.csv` | PARTNERS: MANAGER, OWNER | CatalogController.template |
| PUT | `/v1/partners/stores/:storeId/products/order` | PARTNERS: MANAGER, OWNER | CatalogController.reorderProducts |
| POST | `/v1/partners/stores/:storeId/products/uploads` | PARTNERS: MANAGER, OWNER | CatalogController.presignImage |
| GET | `/v1/partners/stores/:storeId/reports/gst.csv` | PARTNERS: ACCOUNTANT, MANAGER, OWNER | OrderReportsController.gst |
| GET | `/v1/partners/stores/:storeId/reports/invoice/:orderId` | PARTNERS: ACCOUNTANT, COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | OrderReportsController.invoice |
| GET | `/v1/partners/stores/:storeId/reports/orders.csv` | PARTNERS: ACCOUNTANT, MANAGER, OWNER | OrderReportsController.csv |
| GET | `/v1/partners/stores/:storeId/reports/summary` | PARTNERS: ACCOUNTANT, MANAGER, OWNER | OrderReportsController.summary |
| GET | `/v1/partners/stores/:storeId/reviews` | PARTNERS: COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | StoresController.listReviews |
| POST | `/v1/partners/stores/:storeId/reviews/:reviewId/reply` | PARTNERS: MANAGER, OWNER | StoresController.replyReview |
| GET | `/v1/partners/stores/:storeId/settings` | PARTNERS: MANAGER, OWNER | StoresController.getSettings |
| PATCH | `/v1/partners/stores/:storeId/settings` | PARTNERS: MANAGER, OWNER | StoresController.updateSettings |
| GET | `/v1/partners/stores/:storeId/staff` | PARTNERS: MANAGER, OWNER | StoresController.listStaff |
| POST | `/v1/partners/stores/:storeId/staff` | PARTNERS: MANAGER, OWNER | StoresController.invite |
| DELETE | `/v1/partners/stores/:storeId/staff/:memberId` | PARTNERS: MANAGER, OWNER | StoresController.removeMember |
| PATCH | `/v1/partners/stores/:storeId/staff/:memberId` | PARTNERS: MANAGER, OWNER | StoresController.updateMember |
| PUT | `/v1/partners/stores/:storeId/staff/me/pin` | PARTNERS: any member of the shop | StoresController.setPin |
| GET | `/v1/partners/stores/:storeId/support/tickets` | PARTNERS: ACCOUNTANT, COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerSupportController.list |
| POST | `/v1/partners/stores/:storeId/support/tickets` | PARTNERS: ACCOUNTANT, COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerSupportController.create |
| GET | `/v1/partners/stores/:storeId/support/tickets/:id` | PARTNERS: ACCOUNTANT, COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerSupportController.get |
| POST | `/v1/partners/stores/:storeId/support/tickets/:id/messages` | PARTNERS: ACCOUNTANT, COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerSupportController.reply |
| POST | `/v1/partners/stores/:storeId/support/tickets/:id/resolve` | PARTNERS: ACCOUNTANT, COUNTER_STAFF, KITCHEN_LEAD, MANAGER, OWNER, PHARMACIST | PartnerSupportController.resolve |
| PUT | `/v1/partners/stores/:storeId/timings` | PARTNERS: MANAGER, OWNER | StoresController.timings |
| POST | `/v1/partners/stores/:storeId/uploads` | PARTNERS: MANAGER, OWNER | OnboardingController.presign |
| POST | `/v1/payments/razorpay/webhook` | Public | PaymentsWebhookController.webhook |
| GET | `/v1/push/config` | Public | NotificationsController.config |
| GET | `/v1/rider/attendance` | RIDER | RiderAttendanceController.status |
| POST | `/v1/rider/attendance/breaks/end` | RIDER | RiderAttendanceController.endBreak |
| POST | `/v1/rider/attendance/breaks/start` | RIDER | RiderAttendanceController.startBreak |
| POST | `/v1/rider/attendance/photos/presign` | RIDER | RiderAttendanceController.presign |
| POST | `/v1/rider/attendance/punch-in` | RIDER | RiderAttendanceController.punchIn |
| POST | `/v1/rider/attendance/punch-out` | RIDER | RiderAttendanceController.punchOut |
| GET | `/v1/rider/attendance/shifts` | RIDER | RiderAttendanceController.history |
| GET | `/v1/rider/duty` | RIDER | RiderWorkController.duty |
| PUT | `/v1/rider/duty` | RIDER | RiderWorkController.setDuty |
| GET | `/v1/rider/earnings` | RIDER | RiderWorkController.earnings |
| POST | `/v1/rider/location` | RIDER | RiderWorkController.location |
| GET | `/v1/rider/me` | RIDER | RidersController.me |
| POST | `/v1/rider/offers/:offerId/accept` | RIDER | RiderWorkController.accept |
| POST | `/v1/rider/offers/:offerId/decline` | RIDER | RiderWorkController.decline |
| GET | `/v1/rider/offers/current` | RIDER | RiderWorkController.offer |
| GET | `/v1/rider/payout-account` | RIDER | RidersController.payoutAccount |
| PUT | `/v1/rider/payout-account` | RIDER | RidersController.savePayoutAccount |
| GET | `/v1/rider/registration` | RIDER | RidersController.get |
| POST | `/v1/rider/registration` | RIDER | RidersController.start |
| POST | `/v1/rider/registration/documents` | RIDER | RidersController.attach |
| DELETE | `/v1/rider/registration/documents/:type` | RIDER | RidersController.remove |
| POST | `/v1/rider/registration/documents/presign` | RIDER | RidersController.presign |
| GET | `/v1/rider/registration/options` | Public | RidersController.options |
| GET | `/v1/rider/registration/status` | RIDER | RidersController.status |
| PUT | `/v1/rider/registration/steps/:step` | RIDER | RidersController.saveStep |
| POST | `/v1/rider/registration/submit` | RIDER | RidersController.submit |
| GET | `/v1/rider/tasks` | RIDER | RiderWorkController.tasks |
| GET | `/v1/rider/tasks/:taskId` | RIDER | RiderWorkController.task |
| POST | `/v1/rider/tasks/:taskId/items-check` | RIDER | RiderWorkController.itemsCheck |
| POST | `/v1/rider/tasks/:taskId/one-pickup` | RIDER | RiderWorkController.onePickup |
| POST | `/v1/rider/tasks/:taskId/packaging-check` | RIDER | RiderWorkController.packagingCheck |
| POST | `/v1/rider/tasks/:taskId/prep-delay` | RIDER | RiderWorkController.prepDelay |
| POST | `/v1/rider/tasks/:taskId/proof/presign` | RIDER | RiderWorkController.proofPresign |
| POST | `/v1/rider/tasks/:taskId/status` | RIDER | RiderWorkController.step |
| GET | `/v1/rider/tasks/history` | RIDER | RiderWorkController.history |
| GET | `/v1/rider/vehicle` | RIDER | RiderAttendanceController.vehicle |
